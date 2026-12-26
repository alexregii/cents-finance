//! Offline, restartable upgrade. Run before starting any SQLite clients.
use cents_storage as storage;
use rusqlite::Connection;
use std::{
    collections::HashSet,
    env, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn main() {
    if let Err(e) = run() {
        eprintln!(
            "Storage initialization failed. Preserve both volumes and verify the original key. {e}"
        );
        std::process::exit(1)
    }
}
fn write(path: &Path, bytes: &[u8], replace: bool) -> Result<()> {
    let parent = path.parent().ok_or("invalid path")?;
    let mut f = NamedTempFile::new_in(parent)?;
    f.write_all(bytes)?;
    f.as_file().sync_all()?;
    if replace {
        f.persist(path)?;
    } else {
        f.persist_noclobber(path)?;
    }
    fs::File::open(parent)?.sync_all()?;
    Ok(())
}
fn config(name: &str) -> Result<PathBuf> {
    Ok(env::var_os(name).ok_or("missing storage path")?.into())
}
fn run() -> Result<()> {
    let key = storage::key_path().ok_or("CENTS_KEY_FILE required")?;
    if let Some(path) = env::args_os().nth(1) {
        if path != "unseal-legacy" {
            return Err("unknown command".into());
        }
        let input = env::args_os()
            .nth(2)
            .ok_or("supply the sealed legacy archive")?;
        let meta = fs::symlink_metadata(&input)?;
        if !meta.is_file() || meta.len() > 256 * 1024 * 1024 + storage::OVERHEAD {
            return Err("invalid sealed legacy archive".into());
        }
        io::stdout().write_all(&storage::decode(storage::LEGACY, fs::read(input)?)?)?;
        return Ok(());
    }
    let base = config("APP_BASE_DIR")?;
    let db = config("DATABASE_PATH")?;
    let marker = base.join(".cents-encrypted");
    let started = base.join(".cents-upgrade");
    let state = ledger_state(&db)?;
    if marker.try_exists()? {
        if storage::read(b"storage", &marker)? != b"v1" || state != LedgerState::Encrypted {
            return Err("encrypted ledger missing or replaced".into());
        }
        storage::open_with_flags(&db, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        return Ok(());
    }
    // A restored encrypted ZIP has no marker. Validate the extracted files
    // before treating this as an installation or sealing anything in place.
    if state == LedgerState::Encrypted && !started.try_exists()? {
        let snapshot = storage::open_with_flags(&db, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        storage::verify_media(&snapshot, &config("MEDIA_ROOT")?)
            .map_err(|_| "incomplete restore: missing or unreadable attachment")?;
    }
    // No writers are running. Check every source and destination first so a
    // bad archive cannot leave an otherwise healthy legacy ledger converted.
    visit_files(&base, check_file)?;
    start_upgrade(&key, &started, state)?;
    prepare_database(&db, state)?;
    visit_files(&base, seal)?;
    fs::rename(started, marker)?;
    fs::File::open(base)?.sync_all()?;
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LedgerState {
    Empty,
    Plain,
    Encrypted,
}

fn ledger_state(db: &Path) -> Result<LedgerState> {
    let meta = match db.symlink_metadata() {
        Ok(meta) if meta.is_file() => meta,
        Ok(_) => return Err("unsafe ledger path".into()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(LedgerState::Empty),
        Err(err) => return Err(err.into()),
    };
    if meta.len() == 0 {
        return Ok(LedgerState::Empty);
    }
    let mut header = [0; 16];
    fs::File::open(db)?.read_exact(&mut header)?;
    Ok(if header == *b"SQLite format 3\0" {
        LedgerState::Plain
    } else {
        LedgerState::Encrypted
    })
}

fn start_upgrade(key: &Path, started: &Path, state: LedgerState) -> Result<()> {
    if !key.try_exists()? {
        if started.try_exists()? || state == LedgerState::Encrypted {
            return Err("original key required".into());
        }
        write(key, &storage::random::<64>()?, false)?;
    }
    if started.try_exists()? {
        if storage::read(b"storage", started)? != b"v1" {
            return Err("invalid marker".into());
        }
    } else {
        write(started, &storage::encode(b"storage", b"v1")?, false)?;
    }
    Ok(())
}

fn prepare_database(db: &Path, state: LedgerState) -> Result<()> {
    if state == LedgerState::Plain {
        migrate(db)?;
    }
    let check = storage::open(db)?;
    // Export needs rollback mode to replace just the main file. Restore WAL
    // before marking the upgrade complete, including on an interrupted retry.
    if env::var("SQLITE_JOURNAL_MODE").map_or(true, |v| v.eq_ignore_ascii_case("WAL")) {
        let journal: String = check.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
        if journal != "wal" {
            return Err("cannot enable WAL after encryption".into());
        }
    }
    if check.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))? != "ok" {
        return Err("integrity check failed".into());
    }
    // Materialize a new encrypted file even if the first migration is interrupted.
    if db.metadata()?.len() == 0 {
        check.execute_batch("VACUUM")?;
    }
    Ok(())
}
type Visitor = fn(&Path, &[u8]) -> Result<()>;

fn visit_files(base: &Path, visit: Visitor) -> Result<()> {
    visit_tree(&config("MEDIA_ROOT")?, storage::MEDIA, visit)?;
    visit_tree(&config("BACKUP_DESTINATION")?, storage::LEGACY, visit)?;
    let bank = base.join("banking");
    if bank.try_exists()? {
        if !bank.symlink_metadata()?.is_dir() {
            return Err("unsafe banking directory".into());
        }
        for (name, kind) in [
            ("private.pem", storage::BANK),
            ("application", storage::REGISTRATION),
        ] {
            let path = bank.join(name);
            if path.try_exists()? {
                visit(&path, kind)?;
            }
        }
    }
    Ok(())
}

fn visit_tree(root: &Path, kind: &[u8], visit: Visitor) -> Result<()> {
    if !root.symlink_metadata()?.is_dir() {
        return Err("unsafe storage directory".into());
    }
    let mut destinations = HashSet::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let path = entry.path();
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            visit_tree(&path, kind, visit)?;
            continue;
        }
        if !file_type.is_file() {
            return Err("move links and special files out of storage before upgrading".into());
        }
        if kind == storage::LEGACY {
            if path
                .extension()
                .is_none_or(|e| !e.eq_ignore_ascii_case("zip"))
            {
                continue;
            }
            // Case-sensitive directories may contain both a.zip and a.ZIP.
            if !destinations.insert(legacy_destination(&path)?) {
                return Err("conflicting legacy archive destination".into());
            }
        }
        visit(&path, kind)?;
    }
    Ok(())
}

fn legacy_destination(path: &Path) -> Result<PathBuf> {
    let dest = path.with_extension("zip.cents");
    match dest.symlink_metadata() {
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(dest),
        Err(err) => Err(err.into()),
        Ok(_) => Err("conflicting legacy archive destination".into()),
    }
}

fn check_file(path: &Path, kind: &[u8]) -> Result<()> {
    let meta = path.symlink_metadata()?;
    if !meta.is_file() {
        return Err("unsafe storage file".into());
    }
    let limit = if kind == storage::LEGACY {
        256 * 1024 * 1024
    } else {
        storage::MAX_SEALED_FILE - storage::OVERHEAD
    };
    let mut prefix = [0; storage::MAGIC.len()];
    let sealed = meta.len() >= prefix.len() as u64 && {
        fs::File::open(path)?.read_exact(&mut prefix)?;
        prefix == storage::MAGIC
    };
    if meta.len() > limit + if sealed { storage::OVERHEAD } else { 0 } {
        return Err("move oversized files to secure offline storage first".into());
    }
    if sealed {
        storage::decode(kind, fs::read(path)?)?;
    }
    Ok(())
}

fn seal(path: &Path, kind: &[u8]) -> Result<()> {
    let data = fs::read(path)?;
    if data.starts_with(storage::MAGIC) {
        storage::decode(kind, data)?;
    } else {
        write(path, &storage::encode(kind, &data)?, true)?;
    }
    if kind == storage::LEGACY {
        let dest = legacy_destination(path)?;
        fs::rename(path, dest)?;
        fs::File::open(path.parent().ok_or("invalid archive path")?)?.sync_all()?;
    }
    Ok(())
}
fn migrate(path: &Path) -> Result<()> {
    let dir = path.parent().ok_or("invalid ledger path")?;
    if !path.symlink_metadata()?.is_file() {
        return Err("unsafe ledger path".into());
    }
    let out = NamedTempFile::new_in(dir)?;
    let source = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    storage::category::register(&source)?;
    source.execute_batch("PRAGMA temp_store=MEMORY; PRAGMA wal_checkpoint(TRUNCATE);")?;
    let journal: String = source.query_row("PRAGMA journal_mode=DELETE", [], |r| r.get(0))?;
    if journal != "delete"
        || source.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))? != "ok"
    {
        return Err("stop writers and check the legacy ledger".into());
    }
    let version: i64 = source.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    let app: i64 = source.query_row("PRAGMA application_id", [], |r| r.get(0))?;
    source.execute(
        "ATTACH DATABASE ?1 AS encrypted KEY ?2",
        [
            out.path().to_str().ok_or("invalid ledger path")?,
            &storage::raw_key()?,
        ],
    )?;
    source.execute_batch("SELECT sqlcipher_export('encrypted');")?;
    source.execute_batch(&format!("PRAGMA encrypted.user_version={version}; PRAGMA encrypted.application_id={app}; DETACH DATABASE encrypted;"))?;
    let target = storage::open(out.path())?;
    if target.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))? != "ok" {
        return Err("encrypted ledger failed integrity check".into());
    }
    for row in source
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")?
        .query_map([], |r| r.get::<_, String>(0))?
    {
        let sql = format!("SELECT COUNT(*) FROM \"{}\"", row?.replace('"', "\"\""));
        let count = |db: &Connection| db.query_row(&sql, [], |r| r.get::<_, i64>(0));
        if count(&source)? != count(&target)? {
            return Err("incomplete encrypted ledger".into());
        }
    }
    drop(target);
    drop(source);
    out.as_file().sync_all()?;
    out.persist(path)?;
    fs::File::open(dir)?.sync_all()?;
    Ok(())
}
