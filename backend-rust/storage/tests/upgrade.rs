use rusqlite::Connection;
use std::{
    fs,
    path::Path,
    process::{Command, Output},
};
fn run(root: &Path, extra: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_cents-storage"))
        .env("APP_BASE_DIR", root)
        .env("DATABASE_PATH", root.join("db.sqlite3"))
        .env("MEDIA_ROOT", root.join("media"))
        .env("BACKUP_DESTINATION", root.join("backups"))
        .env("CENTS_KEY_FILE", root.join("separate/storage.key"))
        .args(extra)
        .output()
        .unwrap()
}
fn fixture() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    for child in ["media", "banking", "backups", "separate"] {
        fs::create_dir(dir.path().join(child)).unwrap();
    }
    dir
}
#[test]
fn legacy_upgrade_preserves_sequences_seals_files_and_refuses_wrong_key() {
    let dir = fixture();
    let root = dir.path();
    let path = root.join("db.sqlite3");
    let plain = Connection::open(&path).unwrap();
    plain
        .execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA user_version=9;
        CREATE TABLE auth_user(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
        INSERT INTO auth_user(name) VALUES ('private owner'),('removed');
        DELETE FROM auth_user WHERE id=2;",
        )
        .unwrap();
    drop(plain);
    for f in [
        "media/a.pdf",
        "banking/private.pem",
        "banking/application",
        "backups/manual.zip",
    ] {
        fs::write(root.join(f), b"private sample").unwrap();
    }
    let output = run(root, &[]);
    assert!(output.status.success(), "{:?}", output.stderr);
    assert!(run(root, &[]).status.success());
    for f in [
        "media/a.pdf",
        "banking/private.pem",
        "banking/application",
        "backups/manual.zip.cents",
    ] {
        let bytes = fs::read(root.join(f)).unwrap();
        assert!(bytes.starts_with(cents_storage::MAGIC));
        assert!(!bytes.windows(7).any(|s| s == b"private"));
    }
    let archive = root.join("backups/manual.zip.cents");
    let args = ["unseal-legacy", archive.to_str().unwrap()];
    assert_eq!(run(root, &args).stdout, b"private sample");
    let mut damaged = fs::read(&archive).unwrap();
    *damaged.last_mut().unwrap() ^= 1;
    fs::write(&archive, damaged).unwrap();
    let rejected = run(root, &args);
    assert!(!rejected.status.success() && rejected.stdout.is_empty());
    let saved = fs::read(&path).unwrap();
    assert!(!saved.starts_with(b"SQLite format"));
    let db = Connection::open(&path).unwrap();
    assert!(
        db.query_row("SELECT * FROM auth_user", [], |_| Ok(()))
            .is_err()
    );
    drop(db);
    let key = root.join("separate/storage.key");
    let bytes = fs::read(&key).unwrap();
    let db = Connection::open(&path).unwrap();
    let hex = bytes[..32]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    db.pragma_update(None, "key", format!("x'{hex}'")).unwrap();
    assert_eq!(
        db.query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "wal"
    );
    assert_eq!(
        db.query_row("SELECT name FROM auth_user", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "private owner"
    );
    assert_eq!(
        db.query_row(
            "SELECT seq FROM sqlite_sequence WHERE name='auth_user'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        2
    );
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        9
    );
    drop(db);
    fs::write(&key, [0; 64]).unwrap();
    assert!(!run(root, &[]).status.success());
    fs::remove_file(&key).unwrap();
    assert!(!run(root, &[]).status.success());
    assert!(!key.exists());
    assert_eq!(fs::read(path).unwrap(), saved);
}
#[test]
fn missing_ledger_never_reopens_setup() {
    let dir = fixture();
    let root = dir.path();
    assert!(run(root, &[]).status.success());
    fs::remove_file(root.join("db.sqlite3")).unwrap();
    assert!(!run(root, &[]).status.success());
    assert!(!root.join("db.sqlite3").exists());
}

#[test]
fn invalid_archives_are_rejected_before_touching_plaintext() {
    for case in ["collision", "case_collision", "oversize", "link"] {
        let dir = fixture();
        let root = dir.path();
        let path = root.join("db.sqlite3");
        Connection::open(&path)
            .unwrap()
            .execute_batch("CREATE TABLE example(x);")
            .unwrap();
        let ledger = fs::read(&path).unwrap();
        fs::write(root.join("media/photo"), b"keep").unwrap();
        let archive = root.join("backups/old.zip");
        match case {
            "collision" => {
                fs::write(&archive, b"private").unwrap();
                fs::write(root.join("backups/old.zip.cents"), b"collision").unwrap();
            }
            "case_collision" => {
                fs::write(&archive, b"first").unwrap();
                let upper = root.join("backups/old.ZIP");
                if upper.exists() {
                    continue; // Case-insensitive filesystem.
                }
                fs::write(upper, b"second").unwrap();
            }
            "oversize" => fs::File::create(&archive)
                .unwrap()
                .set_len(256 * 1024 * 1024 + 1)
                .unwrap(),
            #[cfg(unix)]
            "link" => std::os::unix::fs::symlink(&path, &archive).unwrap(),
            _ => continue,
        }
        assert!(!run(root, &[]).status.success(), "{case}");
        assert_eq!(fs::read(path).unwrap(), ledger);
        if case == "case_collision" {
            assert_eq!(fs::read(&archive).unwrap(), b"first");
            assert_eq!(fs::read(root.join("backups/old.ZIP")).unwrap(), b"second");
            assert!(!root.join("backups/old.zip.cents").exists());
        }
        assert_eq!(fs::read(root.join("media/photo")).unwrap(), b"keep");
        for name in [".cents-upgrade", ".cents-encrypted", "separate/storage.key"] {
            assert!(!root.join(name).exists());
        }
    }
}

#[test]
fn encrypted_restore_requires_every_attachment_but_a_legacy_upgrade_can_resume() {
    let dir = fixture();
    let root = dir.path();
    let file = root.join("media/a.pdf");
    Connection::open(root.join("db.sqlite3"))
        .unwrap()
        .execute_batch(
            "CREATE TABLE ledger_attachment(file TEXT);
         INSERT INTO ledger_attachment VALUES ('a.pdf');",
        )
        .unwrap();
    fs::write(&file, b"original").unwrap();
    assert!(run(root, &[]).status.success());
    let marker = root.join(".cents-encrypted");
    let started = root.join(".cents-upgrade");
    let encrypted = fs::read(&file).unwrap();
    fs::rename(&marker, &started).unwrap();
    fs::write(&file, b"original").unwrap();
    assert!(run(root, &[]).status.success());
    assert!(fs::read(&file).unwrap().starts_with(b"CENTS\x01"));
    fs::remove_file(&marker).unwrap();
    fs::remove_file(&file).unwrap();
    for content in [None, Some(b"original".as_slice()), Some(&encrypted[1..])] {
        if let Some(content) = content {
            fs::write(&file, content).unwrap();
        }
        let result = run(root, &[]);
        assert!(!result.status.success());
        assert!(String::from_utf8_lossy(&result.stderr).contains("incomplete restore"));
        assert!(!marker.exists() && !started.exists());
        assert_eq!(fs::read(&file).ok().as_deref(), content);
    }
    fs::write(&file, encrypted).unwrap();
    assert!(run(root, &[]).status.success());
    assert!(marker.is_file());
}
