use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Deserialize)]
struct ModelSchema {
    table: String,
    columns: Vec<String>,
}

static NEXT: AtomicU64 = AtomicU64::new(0);

fn temp_dir() -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "restore-rust-cli-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir_all(path.join("data/media")).unwrap();
    path
}

fn command(base: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_backend-rust"))
        .arg("verify_restore_database")
        .args(args)
        .current_dir(base)
        .env("APP_BASE_DIR", base)
        .env("DATABASE_PATH", base.join("data/db.sqlite3"))
        .env("MEDIA_ROOT", base.join("data/media"))
        .env("DATABASE_ENGINE", "django.db.backends.sqlite3")
        .output()
        .unwrap()
}

fn create_complete_schema(path: &Path) {
    let database = Connection::open(path).unwrap();
    let models: Vec<ModelSchema> =
        serde_json::from_str(include_str!("../src/schema.json")).unwrap();
    for model in models {
        let columns = model
            .columns
            .iter()
            .map(|column| format!("\"{}\" TEXT", column.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(", ");
        database
            .execute_batch(&format!(
                "CREATE TABLE \"{}\" ({columns});",
                model.table.replace('"', "\"\"")
            ))
            .unwrap();
    }
}

#[test]
fn cli_modes_keep_outputs_and_checkpoint_requires_restore_lock() {
    let base = temp_dir();
    let database = base.join("data/db.sqlite3");
    create_complete_schema(&database);

    let layout = command(&base, &["--layout-only"]);
    assert!(layout.status.success());
    assert_eq!(
        String::from_utf8(layout.stdout).unwrap(),
        "Rutas de restauración soportadas.\n"
    );

    let schema = command(&base, &[]);
    assert!(schema.status.success());
    let models: Vec<ModelSchema> =
        serde_json::from_str(include_str!("../src/schema.json")).unwrap();
    assert_eq!(
        String::from_utf8(schema.stdout).unwrap(),
        format!(
            "Esquema financiero SQLite verificado ({} modelos).\n",
            models.len()
        )
    );

    let rejected_checkpoint = command(&base, &["--checkpoint"]);
    assert!(!rejected_checkpoint.status.success());
    assert!(
        String::from_utf8(rejected_checkpoint.stderr)
            .unwrap()
            .contains("solo se permite durante una restauración protegida")
    );
    assert!(base.join("data/recovery").is_dir());

    let lock = base.join("data/recovery/operation.lock");
    fs::create_dir_all(&lock).unwrap();
    fs::write(
        lock.join("operation.json"),
        r#"{"operation":"restore","message":"busy"}"#,
    )
    .unwrap();
    let checkpoint = command(&base, &["--checkpoint"]);
    assert!(checkpoint.status.success());
    assert_eq!(
        String::from_utf8(checkpoint.stdout).unwrap(),
        "WAL checkpoint verificado.\n"
    );

    let conflict = command(&base, &["--layout-only", "--checkpoint"]);
    assert!(!conflict.status.success());
    assert!(
        String::from_utf8(conflict.stderr)
            .unwrap()
            .contains("mutuamente excluyentes")
    );
    fs::remove_dir_all(base).unwrap();
}

// Keep committed frames in the WAL when the last connection closes.
// The CLI must be able to checkpoint them even after the writer is gone.
fn wal_write(database: &Path, sql: &str) {
    use rusqlite::config::DbConfig;
    let writer = Connection::open(database).unwrap();
    writer
        .set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
        .unwrap();
    writer
        .execute_batch("PRAGMA wal_autocheckpoint=0;")
        .unwrap();
    writer.execute_batch(sql).unwrap();
}

fn create_wal_sample(database: &Path) {
    wal_write(
        database,
        "PRAGMA journal_mode=WAL;
        CREATE TABLE sample(value TEXT NOT NULL);
        INSERT INTO sample VALUES ('before');",
    );
}

#[test]
fn protected_cli_checkpoint_moves_pending_wal_rows_into_main_file() {
    let base = temp_dir();
    let database = base.join("data/db.sqlite3");
    create_wal_sample(&database);

    wal_write(&database, "INSERT INTO sample VALUES ('committed-in-wal')");

    let mut wal_name = database.as_os_str().to_os_string();
    wal_name.push("-wal");
    let wal = PathBuf::from(wal_name);
    assert!(
        fs::metadata(&wal).unwrap().len() > 32,
        "WAL must contain committed pending frames before checkpoint"
    );

    let lock = base.join("data/recovery/operation.lock");
    fs::create_dir_all(&lock).unwrap();
    fs::write(
        lock.join("operation.json"),
        r#"{"operation":"restore","message":"busy"}"#,
    )
    .unwrap();
    let output = command(&base, &["--checkpoint"]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8(output.stdout).unwrap(),
        "WAL checkpoint verificado.\n"
    );
    assert!(
        fs::metadata(&wal)
            .map(|metadata| metadata.len() <= 32)
            .unwrap_or(true)
    );

    let main_only = base.join("main-only.sqlite3");
    fs::copy(&database, &main_only).unwrap();
    let restored =
        Connection::open_with_flags(&main_only, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let rows = restored
        .prepare("SELECT value FROM sample ORDER BY rowid")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(rows, ["before", "committed-in-wal"]);
    drop(restored);
    fs::remove_dir_all(base).unwrap();
}

#[test]
#[ignore = "waits for five real SQLite timeouts during restore"]
fn protected_cli_checkpoint_retries_after_active_wal_reader_releases_snapshot() {
    let base = temp_dir();
    let database = base.join("data/db.sqlite3");
    create_wal_sample(&database);

    let reader = Connection::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    reader.execute_batch("BEGIN DEFERRED TRANSACTION").unwrap();
    let initial_rows = reader
        .prepare("SELECT value FROM sample ORDER BY rowid")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(initial_rows, ["before"]);

    wal_write(&database, "INSERT INTO sample VALUES ('committed-in-wal')");

    let mut wal_name = database.as_os_str().to_os_string();
    wal_name.push("-wal");
    let wal = PathBuf::from(wal_name);
    assert!(fs::metadata(&wal).unwrap().len() > 32);
    let lock = base.join("data/recovery/operation.lock");
    fs::create_dir_all(&lock).unwrap();
    fs::write(
        lock.join("operation.json"),
        r#"{"operation":"restore","message":"busy"}"#,
    )
    .unwrap();

    let blocked = command(&base, &["--checkpoint"]);
    assert!(!blocked.status.success());
    assert!(
        String::from_utf8_lossy(&blocked.stderr)
            .contains("No se pudieron checkpointar todas las páginas del WAL.")
    );
    assert!(fs::metadata(&wal).unwrap().len() > 32);
    let visible = Connection::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let rows = visible
        .prepare("SELECT value FROM sample ORDER BY rowid")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(rows, ["before", "committed-in-wal"]);
    drop(visible);

    reader.execute_batch("ROLLBACK").unwrap();
    drop(reader);
    let completed = command(&base, &["--checkpoint"]);
    assert!(
        completed.status.success(),
        "{}",
        String::from_utf8_lossy(&completed.stderr)
    );
    assert_eq!(
        String::from_utf8(completed.stdout).unwrap(),
        "WAL checkpoint verificado.\n"
    );
    assert!(
        fs::metadata(&wal)
            .map(|metadata| metadata.len() <= 32)
            .unwrap_or(true)
    );

    let main_only = base.join("main-only.sqlite3");
    fs::copy(&database, &main_only).unwrap();
    let restored =
        Connection::open_with_flags(&main_only, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let rows = restored
        .prepare("SELECT value FROM sample ORDER BY rowid")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(rows, ["before", "committed-in-wal"]);
    drop(restored);
    fs::remove_dir_all(base).unwrap();
}

#[test]
fn cli_rejects_corrupt_database_and_orphaned_foreign_key() {
    let corrupt_base = temp_dir();
    let corrupt = corrupt_base.join("data/db.sqlite3");
    fs::write(&corrupt, b"this is not a sqlite database").unwrap();
    let original = fs::read(&corrupt).unwrap();
    let output = command(&corrupt_base, &[]);
    assert!(!output.status.success());
    assert_eq!(fs::read(&corrupt).unwrap(), original);
    fs::remove_dir_all(corrupt_base).unwrap();

    let foreign_key_base = temp_dir();
    let database = foreign_key_base.join("data/db.sqlite3");
    let connection = Connection::open(&database).unwrap();
    connection
        .execute_batch(
            "PRAGMA foreign_keys=OFF; CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(parent_id INTEGER REFERENCES parent(id)); INSERT INTO child VALUES (404);",
        )
        .unwrap();
    drop(connection);
    let output = command(&foreign_key_base, &[]);
    assert!(!output.status.success());
    assert!(
        String::from_utf8(output.stderr)
            .unwrap()
            .contains("referencias financieras inconsistentes")
    );
    let connection =
        Connection::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    assert_eq!(
        connection
            .query_row("SELECT parent_id FROM child", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        404
    );
    drop(connection);
    fs::remove_dir_all(foreign_key_base).unwrap();
}

#[test]
fn cli_rejects_missing_database_and_custom_layout() {
    let base = temp_dir();
    let missing = command(&base, &["--layout-only"]);
    assert!(!missing.status.success());
    assert!(
        String::from_utf8(missing.stderr)
            .unwrap()
            .contains("No están presentes")
    );

    fs::write(base.join("data/db.sqlite3"), b"not sqlite").unwrap();
    let media = base.join("data/media");
    let custom = base.join("custom.sqlite3");
    let output = Command::new(env!("CARGO_BIN_EXE_backend-rust"))
        .args(["verify_restore_database", "--layout-only"])
        .current_dir(&base)
        .env("APP_BASE_DIR", &base)
        .env("DATABASE_PATH", &custom)
        .env("MEDIA_ROOT", &media)
        .env("DATABASE_ENGINE", "django.db.backends.sqlite3")
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(
        String::from_utf8(output.stderr)
            .unwrap()
            .contains("solo admite /app/data")
    );
    fs::remove_dir_all(base).unwrap();
}
