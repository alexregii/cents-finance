//! SQLCipher for the ledger, and authenticated encryption for files outside it.
//! The operator keeps the key volume separate from snapshots of the data volume.
pub mod category;
pub mod schema;
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use rusqlite::{Connection, OpenFlags};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
};

pub const MAGIC: &[u8] = b"CENTS\x01";
pub const OVERHEAD: u64 = MAGIC.len() as u64 + 12 + 16;
pub const MAX_SEALED_FILE: u64 = 32 * 1024 * 1024;
pub const MEDIA: &[u8] = b"attachment";
pub const BANK: &[u8] = b"bank-private-key";
pub const REGISTRATION: &[u8] = b"bank-registration";
pub const LEGACY: &[u8] = b"legacy-archive";

pub fn key_path() -> Option<PathBuf> {
    env::var_os("CENTS_KEY_FILE").map(PathBuf::from)
}
fn invalid() -> io::Error {
    io::Error::other("Cents cannot authenticate stored data. Check the original key volume.")
}
fn key() -> io::Result<[u8; 64]> {
    let path = key_path().ok_or_else(invalid)?;
    let meta = path.symlink_metadata()?;
    if !meta.is_file() || meta.len() != 64 {
        return Err(invalid());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            return Err(invalid());
        }
    }
    fs::read(path)?.try_into().map_err(|_| invalid())
}

pub fn raw_key() -> io::Result<String> {
    use std::fmt::Write;
    let mut s = String::from("x'");
    for b in &key()?[..32] {
        write!(s, "{b:02x}").unwrap();
    }
    s.push('\'');
    Ok(s)
}
pub fn open(path: impl AsRef<Path>) -> rusqlite::Result<Connection> {
    open_with_flags(path, OpenFlags::default())
}
pub fn open_with_flags(path: impl AsRef<Path>, flags: OpenFlags) -> rusqlite::Result<Connection> {
    let secret = key_path()
        .map(|_| raw_key())
        .transpose()
        .map_err(|_| rusqlite::Error::InvalidQuery)?;
    let db = Connection::open_with_flags(path, flags)?;
    if let Some(secret) = secret {
        db.pragma_update(None, "key", secret)
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        let busy_ms = env::var("SQLITE_BUSY_TIMEOUT_MS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(20_000);
        db.busy_timeout(std::time::Duration::from_millis(busy_ms))?;
        db.query_row("PRAGMA cipher_version", [], |r| r.get::<_, String>(0))?;
        db.execute_batch("PRAGMA temp_store=MEMORY;")?;
        db.query_row("SELECT count(*) FROM sqlite_schema", [], |_| Ok(()))?;
    }
    category::register(&db)?;
    Ok(db)
}

fn file_key() -> io::Result<aead::LessSafeKey> {
    Ok(aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, &key()?[32..]).map_err(|_| invalid())?,
    ))
}
pub fn random<const N: usize>() -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| invalid())?;
    Ok(bytes)
}
pub fn encode(kind: &[u8], bytes: &[u8]) -> io::Result<Vec<u8>> {
    if key_path().is_none() {
        return Ok(bytes.to_vec());
    }
    let nonce = random::<12>()?;
    let mut out = Vec::with_capacity(MAGIC.len() + 12 + bytes.len() + 16);
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&nonce);
    let offset = out.len();
    out.extend_from_slice(bytes);
    let tag = file_key()?
        .seal_in_place_separate_tag(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::from(kind),
            &mut out[offset..],
        )
        .map_err(|_| invalid())?;
    out.extend_from_slice(tag.as_ref());
    Ok(out)
}
pub fn decode(kind: &[u8], mut bytes: Vec<u8>) -> io::Result<Vec<u8>> {
    if key_path().is_none() {
        return Ok(bytes);
    }
    let start = MAGIC.len() + 12;
    if !bytes.starts_with(MAGIC) || bytes.len() < start + 16 {
        return Err(invalid());
    }
    let nonce = bytes[MAGIC.len()..start]
        .try_into()
        .map_err(|_| invalid())?;
    let len = file_key()?
        .open_within(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::from(kind),
            &mut bytes,
            start..,
        )
        .map_err(|_| invalid())?
        .len();
    bytes.truncate(len);
    Ok(bytes)
}
pub fn read(kind: &[u8], path: impl AsRef<Path>) -> io::Result<Vec<u8>> {
    let path = path.as_ref();
    if path.metadata()?.len() > MAX_SEALED_FILE {
        return Err(invalid());
    }
    decode(kind, fs::read(path)?)
}

/// Walk the database snapshot, including archived transactions. Filenames on
/// disk alone cannot establish that a backup contains all referenced files.
pub fn verify_attachments(
    db: &Connection,
    mut check: impl FnMut(&str) -> io::Result<()>,
) -> io::Result<()> {
    // Pre-install snapshots and tools may back up a database with no ledger yet.
    if !db
        .table_exists(None, "ledger_attachment")
        .map_err(io::Error::other)?
    {
        return if db
            .table_exists(None, "ledger_transaction")
            .map_err(io::Error::other)?
        {
            Err(invalid())
        } else {
            Ok(())
        };
    }
    let mut statement = db
        .prepare("SELECT DISTINCT file FROM ledger_attachment")
        .map_err(io::Error::other)?;
    let names = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(io::Error::other)?;
    for item in names {
        let name = item.map_err(io::Error::other)?;
        if name.contains(['\\', '\0'])
            || name.split('/').any(|s| matches!(s, "" | "." | ".."))
            || !Path::new(&name)
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_)))
        {
            return Err(invalid());
        }
        check(&name)?;
    }
    Ok(())
}

/// Consume through EOF to verify the ZIP CRC as well as the declared length.
/// In an encrypted installation, authenticate the actual payload with its key.
pub fn check_attachment(reader: impl io::Read, size: u64) -> io::Result<()> {
    use io::Read;
    if size == 0 || size > MAX_SEALED_FILE {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    reader.take(size + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != size || decode(MEDIA, bytes)?.is_empty() {
        return Err(invalid());
    }
    Ok(())
}

pub fn verify_media(db: &Connection, media: &Path) -> io::Result<()> {
    verify_attachments(db, |relative| {
        let mut path = media.to_path_buf();
        if !path.symlink_metadata()?.is_dir() {
            return Err(invalid());
        }
        for part in relative.split('/') {
            path.push(part);
            if path.symlink_metadata()?.is_symlink() {
                return Err(invalid());
            }
        }
        if !path.symlink_metadata()?.is_file() {
            return Err(invalid());
        }
        let input = fs::File::open(path)?;
        let size = input.metadata()?.len();
        check_attachment(input, size)
    })
}
