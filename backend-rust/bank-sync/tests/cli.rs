use rusqlite::Connection;
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Output},
    sync::atomic::{AtomicU64, Ordering},
};

const CONFIG_VARS: [&str; 3] = [
    "ENABLE_BANKING_APP_ID",
    "ENABLE_BANKING_REDIRECT_URL",
    "ENABLE_BANKING_PRIVATE_KEY_PATH",
];
type QueueRow = (i64, i64, String, String, Option<String>, String, i64, i64);

#[test]
fn unconfigured_commands_match_django_noop_output_and_leave_existing_queue_untouched() {
    let path = db_path();
    seed_database(&path);
    let before = queue_state(&path);

    let sync = run(&["sync-banks", path.to_str().unwrap()]);
    assert_eq!(sync.status.code(), Some(0));
    assert_eq!(
        String::from_utf8(sync.stdout).unwrap(),
        "Enable Banking no está configurado; no se sincroniza.\n"
    );
    assert!(sync.stderr.is_empty());

    let process = run(&["process-bank-sync", path.to_str().unwrap(), "--limit", "4"]);
    assert_eq!(process.status.code(), Some(0));
    assert_eq!(
        String::from_utf8(process.stdout).unwrap(),
        "Enable Banking no está configurado; no se procesa la cola.\n"
    );
    assert!(process.stderr.is_empty());
    assert_eq!(queue_state(&path), before);

    let mut partial = Command::new(env!("CARGO_BIN_EXE_bank-sync"));
    partial
        .args(["sync-banks", path.to_str().unwrap()])
        .env("ENABLE_BANKING_APP_ID", "synthetic-app-id")
        .env_remove("ENABLE_BANKING_REDIRECT_URL")
        .env_remove("ENABLE_BANKING_PRIVATE_KEY_PATH");
    let partial = partial.output().unwrap();
    assert_eq!(partial.status.code(), Some(0));
    assert_eq!(
        String::from_utf8(partial.stdout).unwrap(),
        "Enable Banking no está configurado; no se sincroniza.\n"
    );
    assert!(partial.stderr.is_empty());
    assert_eq!(queue_state(&path), before);
    remove_database(&path);
}

#[test]
fn unconfigured_and_unknown_commands_do_not_create_database_files() {
    let path = db_path();
    assert!(!path.exists());
    for command in ["sync-banks", "process-bank-sync"] {
        let output = run(&[command, path.to_str().unwrap()]);
        assert_eq!(output.status.code(), Some(0));
        assert!(!path.exists());
    }
    let output = run(&["unknown", path.to_str().unwrap()]);
    assert_eq!(output.status.code(), Some(2));
    assert!(!path.exists());
}

#[test]
fn configured_worker_rejects_invalid_key_without_claiming_the_queue() {
    let path = db_path();
    seed_database(&path);
    let key_path = path.with_extension("key-placeholder");
    fs::write(&key_path, "invalid synthetic key").unwrap();
    let before = queue_state(&path);
    let mut command = Command::new(env!("CARGO_BIN_EXE_bank-sync"));
    command
        .args(["process-bank-sync", path.to_str().unwrap()])
        .env("ENABLE_BANKING_APP_ID", "synthetic-app-id")
        .env("ENABLE_BANKING_REDIRECT_URL", "http://localhost/callback")
        .env("ENABLE_BANKING_PRIVATE_KEY_PATH", &key_path);
    let output = command.output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert_eq!(
        String::from_utf8(output.stderr).unwrap(),
        "No se pudo preparar la autenticación bancaria.\n"
    );
    assert_eq!(queue_state(&path), before);
    remove_database(&path);
    let _ = fs::remove_file(key_path);
}

fn run(args: &[&str]) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_bank-sync"));
    command.args(args);
    for name in CONFIG_VARS {
        command.env_remove(name);
    }
    command.output().unwrap()
}

fn seed_database(path: &Path) {
    let db = Connection::open(path).unwrap();
    db.execute_batch("CREATE TABLE ledger_banksyncrun(id INTEGER PRIMARY KEY, connection_id INTEGER, status TEXT, started_at TEXT, finished_at TEXT, error TEXT, imported_count INTEGER, pending_count INTEGER);
        INSERT INTO ledger_banksyncrun VALUES (41, 5, 'queued', '2026-12-09 11:00:00.000000', NULL, '', 0, 0);")
        .unwrap();
}

fn queue_state(path: &Path) -> Vec<QueueRow> {
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let mut statement = db.prepare("SELECT id, connection_id, status, started_at, finished_at, error, imported_count, pending_count FROM ledger_banksyncrun ORDER BY id").unwrap();
    statement
        .query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
                row.get(7)?,
            ))
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

fn db_path() -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    std::env::temp_dir().join(format!(
        "bank-sync-cli-{}-{}.sqlite3",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ))
}

fn remove_database(path: &Path) {
    let _ = fs::remove_file(path);
    let _ = fs::remove_file(path.with_extension("sqlite3-wal"));
    let _ = fs::remove_file(path.with_extension("sqlite3-shm"));
}

#[test]
fn personal_jobs_require_the_original_sole_owner_before_using_the_key() {
    let path = db_path();
    let base = path.with_extension("state");
    let dir = base.join("banking");
    fs::create_dir(&base).unwrap();
    fs::create_dir(&dir).unwrap();
    fs::write(dir.join("private.pem"), "invalid test key").unwrap();
    fs::write(
        dir.join("application"),
        "example\nhttps://cents.example.com/bancos/enable-banking/callback/\n1",
    )
    .unwrap();
    seed_database(&path);
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "CREATE TABLE auth_user(id INTEGER PRIMARY KEY,is_active INTEGER,is_superuser INTEGER);
        INSERT INTO auth_user VALUES(1,1,1),(2,1,1)",
    )
    .unwrap();
    let before = queue_state(&path);
    let run_personal = |command: &str| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_bank-sync"));
        cmd.arg(command)
            .arg(&path)
            .env("APP_BASE_DIR", &base)
            .env("APP_ORIGIN", "https://cents.example.com:443")
            .env("CENTS_STANDALONE", "1")
            .env_remove("DEMO_MODE");
        for name in CONFIG_VARS
            .into_iter()
            .chain(["ENABLE_BANKING_RETURN_ORIGIN", "ENABLE_BANKING_API_URL"])
        {
            cmd.env_remove(name);
        }
        cmd.output().unwrap()
    };
    for command in ["sync-banks", "process-bank-sync"] {
        let result = run_personal(command);
        assert!(result.status.success() && result.stdout.is_empty());
    }
    db.execute_batch("UPDATE auth_user SET is_active=0 WHERE id=1")
        .unwrap();
    assert!(run_personal("process-bank-sync").status.success());
    db.execute_batch("UPDATE auth_user SET is_active=(id=1)")
        .unwrap();
    // Only the original sole owner reaches validation of the deliberately invalid key.
    assert!(!run_personal("process-bank-sync").status.success());
    assert_eq!(queue_state(&path), before);
    drop(db);
    remove_database(&path);
    fs::remove_dir_all(base).unwrap();
}
