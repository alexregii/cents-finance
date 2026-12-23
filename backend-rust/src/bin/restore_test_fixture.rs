use rusqlite::{Connection, OpenFlags, params};
use std::error::Error;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::{env, io, process::Command, time::Duration};
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

type Result<T> = std::result::Result<T, Box<dyn Error>>;
const A: &str = "A_RESTORE_ATTACHMENT";
const B: &str = "B_TEMPORAL_ATTACHMENT";
const ATTACHMENT: &str = "restore-test.pdf";

fn main() -> Result<()> {
    if env::var("RESTORE_TEST_FIXTURE").as_deref() != Ok("1") {
        return Err("RESTORE_TEST_FIXTURE=1 is required".into());
    }
    let args: Vec<_> = env::args().skip(1).collect();
    if let [mode, input, output] = args.as_slice()
        && mode == "invalid-archive"
    {
        return invalid_archive(Path::new(input), Path::new(output));
    }
    let base = env::var_os("APP_BASE_DIR")
        .map(PathBuf::from)
        .unwrap_or(env::current_dir()?);
    let attachment = base.join("data/media").join(ATTACHMENT);
    let sql = base.join("data/db.sqlite3");
    let reading = matches!(args.as_slice(), [mode, ..] if mode == "assert");
    let flags = if reading {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    };
    let mut db = Connection::open_with_flags(sql, flags)?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.pragma_update(None, "foreign_keys", true)?;
    match args.as_slice() {
        [mode] if mode == "prepare" => {
            let tx = db.transaction()?;
            if tx.query_row("SELECT EXISTS(SELECT 1 FROM ledger_account)", [], |r| r.get::<_, bool>(0))? {
                return Err("Restore fixture requires an empty ledger.".into());
            }
            let account = add_account(&tx, "A restore")?;
            let fingerprint = backend_rust::transaction_commands::transaction_fingerprint(
                account, "2026-07-14", "restore ledger sentinel", 1200, "expense",
            );
            tx.execute("INSERT INTO ledger_transaction
                (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,account_id,allocation_revision)
                VALUES('expense',12,'2026-07-14','restore ledger sentinel','','manual',?1,0,datetime('now'),datetime('now'),?2,0)",
                params![fingerprint, account])?;
            tx.execute("INSERT INTO ledger_attachment (file,original_name,content_type,uploaded_at,transaction_id)
                VALUES(?1,'restore.pdf','application/pdf',datetime('now'),?2)", params![ATTACHMENT, tx.last_insert_rowid()])?;
            fs::write(attachment, A)?;
            tx.commit()?;
        }
        [mode] if mode == "diverge" => {
            check(&db, &attachment, A, 0)?;
            add_account(&db, "B temporal")?;
            fs::write(attachment, B)?;
        }
        [mode, expected, count] if mode == "assert" => check(&db, &attachment, expected, count.parse()?)?,
        _ => return Err("Uso: restore-test-fixture prepare|diverge|assert PAYLOAD COUNT|invalid-archive INPUT OUTPUT".into()),
    }
    Ok(())
}

fn add_account(db: &Connection, name: &str) -> rusqlite::Result<i64> {
    db.execute(
        "INSERT INTO ledger_account (name,kind,opening_balance,active,color,created_at)
        VALUES(?1,'checking',0,1,'',datetime('now'))",
        [name],
    )?;
    Ok(db.last_insert_rowid())
}

fn check(db: &Connection, attachment: &Path, expected: &str, count: i64) -> Result<()> {
    let actual: (i64, i64, i64, i64) = db.query_row(
        "SELECT
            (SELECT count(*) FROM ledger_account WHERE name='A restore'),
            (SELECT count(*) FROM ledger_account WHERE name='B temporal'),
            (SELECT count(*) FROM ledger_transaction WHERE description='restore ledger sentinel' AND amount=12),
            (SELECT count(*) FROM ledger_attachment a JOIN ledger_transaction t ON t.id=a.transaction_id
              WHERE t.description='restore ledger sentinel' AND a.file=?1)",
        [ATTACHMENT], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    if actual != (1, count, 1, 1) || fs::read(attachment)? != expected.as_bytes() {
        return Err(format!("Unexpected restore fixture state: {actual:?}").into());
    }
    println!("Restore attachment bytes and row counts verified.");
    Ok(())
}

fn invalid_archive(input: &Path, output: &Path) -> Result<()> {
    let root = tempfile::tempdir()?;
    let data = root.path().join("data");
    fs::create_dir(&data)?;
    fs::create_dir(data.join("media"))?;
    let database = data.join("db.sqlite3");
    let mut archive = ZipArchive::new(File::open(input)?)?;
    io::copy(
        &mut archive.by_name("db.sqlite3")?,
        &mut File::create(&database)?,
    )?;
    let db = Connection::open(&database)?;
    db.execute("ALTER TABLE ledger_transaction DROP COLUMN amount", [])?;
    let checkpoint: i64 = db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))?;
    let quick_check: String = db.query_row("PRAGMA quick_check", [], |row| row.get(0))?;
    if checkpoint != 0 || quick_check != "ok" {
        return Err("Invalid-schema fixture must remain a valid SQLite database.".into());
    }
    drop(db);
    let status = Command::new("backend-rust")
        .arg("verify_restore_database")
        .env("APP_BASE_DIR", root.path())
        .env("DATABASE_PATH", &database)
        .env("MEDIA_ROOT", data.join("media"))
        .output()?;
    if status.status.success()
        || !String::from_utf8_lossy(&status.stderr).contains("no contiene todas las columnas")
    {
        return Err(format!(
            "Native readiness must reject the missing amount column: {}{}",
            String::from_utf8_lossy(&status.stdout),
            String::from_utf8_lossy(&status.stderr),
        )
        .into());
    }
    let mut replacement = ZipWriter::new(File::create_new(output)?);
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index)?;
        let name = entry.name()?;
        let options = SimpleFileOptions::default();
        if entry.is_dir() {
            replacement.add_directory(name, options)?;
        } else {
            let is_database = name == "db.sqlite3";
            replacement.start_file(name, options)?;
            if is_database {
                io::copy(&mut File::open(&database)?, &mut replacement)?;
            } else {
                io::copy(&mut entry, &mut replacement)?;
            }
        }
    }
    replacement.finish()?;
    println!("Invalid-schema fixture confirmed against native financial readiness.");
    Ok(())
}
