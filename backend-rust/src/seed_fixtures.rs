use chrono::{Datelike, Days, Months, TimeDelta, Utc};
use rusqlite::{Connection, OpenFlags, TransactionBehavior, params};
use std::error::Error;
use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::{env, time::Duration};

mod demo;
mod performance;

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const INSERT_MOVEMENT: &str =
    "INSERT INTO ledger_transaction (account_id,kind,amount,date,description,category_id,source,archived,notes,transfer_group,refund_for_id,fingerprint,created_at,updated_at,allocation_revision)
     VALUES (?1,?2,?3,?4,?5,?6,'manual',?7,'',?8,?9,?10,?11,?11,0)";

pub fn run(command: &str, args: Vec<OsString>) -> Result<()> {
    let usage = match command {
        "seed_demo" => "Uso: backend-rust seed_demo",
        "seed_e2e" => "Uso: backend-rust seed_e2e [--mobile-review]",
        _ => "Uso: backend-rust seed_performance_data --dataset S|M|L",
    };
    if matches!(args.as_slice(), [flag] if flag == "--help" || flag == "-h") {
        println!("{usage}");
        return Ok(());
    }
    let base = env::var_os("APP_BASE_DIR")
        .map(PathBuf::from)
        .unwrap_or(env::current_dir()?);
    let database = base
        .join(env::var_os("DATABASE_PATH").unwrap_or_else(|| OsString::from("data/db.sqlite3")));
    if command == "seed_demo" {
        if !args.is_empty()
            || env::var("DEMO_MODE").as_deref() != Ok("true")
            || !base.starts_with("/tmp")
            || database != base.join("data/db.sqlite3")
            || database.canonicalize()? != database
        {
            return Err("seed_demo requires a disposable demo database".into());
        }
        return demo::seed(&mut open(&database)?);
    }
    if env::var("DATABASE_ENGINE").is_ok_and(|engine| engine != "django.db.backends.sqlite3") {
        return Err("La semilla requiere SQLite.".into());
    }
    if command == "seed_e2e" {
        let mobile = match args.as_slice() {
            [] => false,
            [flag] if flag == "--mobile-review" => true,
            _ => return Err(usage.into()),
        };
        seed_e2e(&base, &database, mobile)
    } else {
        let dataset = match args.as_slice() {
            [flag, dataset] if flag == "--dataset" => dataset.to_str(),
            [arg] => arg.to_str().and_then(|arg| arg.strip_prefix("--dataset=")),
            _ => None,
        };
        let (dataset, size) = match dataset {
            Some("S") => ("S", 1_000),
            Some("M") => ("M", 25_000),
            Some("L") => ("L", 250_000),
            _ => return Err(usage.into()),
        };
        performance::seed(&mut open(&database)?, dataset, size)
    }
}

fn open(database: &Path) -> Result<Connection> {
    let connection = cents_storage::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.execute_batch("PRAGMA foreign_keys=ON;")?;
    Ok(connection)
}

fn enabled(key: &str) -> bool {
    env::var(key).is_ok_and(|value| value == "1")
}

pub fn reset(args: Vec<OsString>) -> Result<()> {
    let [database, seed] = args.as_slice() else {
        return Err("Uso: backend-rust reset_e2e_database DATABASE SEED".into());
    };
    if !enabled("E2E_TEST_MODE") {
        return Err("reset_e2e_database exige E2E_TEST_MODE=1.".into());
    }
    let base = env::var_os("APP_BASE_DIR")
        .map(PathBuf::from)
        .unwrap_or(env::current_dir()?);
    let root = e2e_root(&base)?;
    let database = e2e_database(&base.join(database), &root)?;
    let seed = e2e_database(&base.join(seed), &root)?;
    if database == seed {
        return Err("La base activa y la snapshot semilla deben ser distintas.".into());
    }
    let source = cents_storage::open_with_flags(seed, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut destination = open(&database)?;
    rusqlite::backup::Backup::new(&source, &mut destination)?.run_to_completion(
        64,
        Duration::from_millis(10),
        None,
    )?;
    Ok(())
}

fn e2e_root(base: &Path) -> Result<PathBuf> {
    let sandbox = base.join(".e2e");
    let root = sandbox.canonicalize()?;
    if root != base.canonicalize()?.join(".e2e") || sandbox.is_symlink() {
        return Err("La carpeta .e2e no puede ser un enlace simbólico o junction.".into());
    }
    Ok(root)
}

fn e2e_database(database: &Path, root: &Path) -> Result<PathBuf> {
    let database = database.canonicalize()?;
    if database == root || !database.starts_with(root) || !database.is_file() {
        return Err(format!("La base E2E debe estar dentro de {}.", root.display()).into());
    }
    Ok(database)
}

fn seed_e2e(base: &Path, database: &Path, mobile: bool) -> Result<()> {
    if !enabled("E2E_TEST_MODE") {
        return Err("seed_e2e exige E2E_TEST_MODE=1.".into());
    }
    if mobile {
        if !enabled("MOBILE_REVIEW_PREVIEW") || !enabled("E2E_AUTH_TEST_MODE") {
            return Err(
                "--mobile-review exige MOBILE_REVIEW_PREVIEW=1 y E2E_AUTH_TEST_MODE=1.".into(),
            );
        }
        let revision = env::var("MOBILE_REVIEW_SHA").unwrap_or_default();
        if revision.len() != 40
            || !revision
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        {
            return Err(
                "--mobile-review exige un MOBILE_REVIEW_SHA de 40 caracteres hexadecimales.".into(),
            );
        }
    }

    let root = e2e_root(base)?;
    let database = e2e_database(database, &root)?;
    let media = base.join(env::var_os("MEDIA_ROOT").unwrap_or_else(|| ".e2e/media".into()));
    let media = sandbox_path(&media, &root)?;
    let attachment = sandbox_path(&media.join("tickets/2026/07/ticket-e2e.pdf"), &root)?;
    if attachment == database {
        return Err("La ruta del adjunto coincide con la base E2E.".into());
    }
    let mut connection = open(&database)?;
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch("PRAGMA defer_foreign_keys=ON;")?;
    let tables = tx
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND (name GLOB 'ledger_*' OR name IN ('auth_user','auth_user_groups','auth_user_user_permissions','auth_group','auth_group_permissions','django_admin_log','django_session'))")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for table in &tables {
        tx.execute(
            &format!("DELETE FROM \"{}\"", table.replace('"', "\"\"")),
            [],
        )?;
        tx.execute("DELETE FROM sqlite_sequence WHERE name=?1", [table])?;
    }
    let time = Utc::now();
    let now = time.format("%Y-%m-%d %H:%M:%S%.6f").to_string();
    let today = time.with_timezone(&chrono_tz::Europe::Madrid).date_naive();
    let earlier = (time - TimeDelta::microseconds(1))
        .format("%Y-%m-%d %H:%M:%S%.6f")
        .to_string();
    tx.execute_batch(
        &include_str!("seed_fixtures/e2e.sql")
            .replace("__NOW__", &now)
            .replace("__EARLIER__", &earlier),
    )?;
    let closing_day = today - Days::new(2);
    tx.execute(
        "UPDATE ledger_bankaccount SET verified_daily_closes = json_object(?1, printf('%.2f',
            (SELECT round(opening_balance * 100) FROM ledger_account WHERE id=1) / 100
            + (SELECT coalesce(sum(round(amount * 100) * CASE kind WHEN 'expense' THEN -1
                WHEN 'transfer_out' THEN -1 ELSE 1 END), 0) FROM ledger_transaction
               WHERE account_id=1 AND archived=0 AND date <= ?1) / 100 - 12.50)) WHERE id=1",
        [closing_day.to_string()],
    )?;
    if enabled("E2E_AUTH_TEST_MODE") {
        tx.execute_batch(&include_str!("seed_fixtures/e2e_auth.sql").replace("__NOW__", &now))?;
    }
    if mobile {
        let due = today.with_day(1).unwrap() + Months::new(9);
        tx.execute_batch(
            &include_str!("seed_fixtures/e2e_mobile.sql")
                .replace("__NOW__", &now)
                .replace("__DUE__", &due.to_string()),
        )?;
        let mut insert = tx.prepare(INSERT_MOVEMENT)?;
        for offset in (0..=12).rev() {
            let date = (today.with_day(1).unwrap() - Months::new(offset))
                .with_day(today.day().min(10))
                .unwrap();
            performance::Movement {
                account: 1,
                kind: "expense",
                cents: if offset == 0 { 20_000 } else { 10_000 },
                date: date.to_string(),
                description: "Pico de gasto sintético E2E".into(),
                category: Some(7),
                archived: false,
                group: None,
                refund_for: None,
            }
            .insert(&mut insert, &now)?;
        }
        tx.execute(
            "UPDATE ledger_transaction SET category_id=NULL, allocation_revision=1, updated_at=?1
             WHERE description='Movimiento manual editable E2E'",
            params![now],
        )?;
    }
    let attachment_content = b"%PDF-1.4\nE2E attachment\n";
    fs::create_dir_all(attachment.parent().unwrap())?;
    match OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&attachment)
    {
        Ok(mut file) => {
            if let Err(error) = cents_storage::encode(cents_storage::MEDIA, attachment_content)
                .and_then(|sealed| file.write_all(&sealed))
            {
                drop(file);
                let _ = fs::remove_file(&attachment);
                return Err(error.into());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            if attachment.is_symlink()
                || cents_storage::read(cents_storage::MEDIA, &attachment)? != attachment_content
            {
                return Err("El adjunto E2E existente no coincide con la fixture.".into());
            }
        }
        Err(error) => return Err(error.into()),
    }
    tx.commit()?;
    println!("Seed E2E recreado en {}", database.display());
    Ok(())
}

fn sandbox_path(path: &Path, root: &Path) -> Result<PathBuf> {
    let path = match path.canonicalize() {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && !path.is_symlink() => {
            let name = path.file_name().ok_or("Ruta E2E inválida.")?;
            sandbox_path(path.parent().ok_or("Ruta E2E inválida.")?, root)?.join(name)
        }
        Err(error) => return Err(error.into()),
    };
    if !path.starts_with(root) {
        return Err(format!("Los medios E2E deben estar dentro de {}.", root.display()).into());
    }
    Ok(path)
}
