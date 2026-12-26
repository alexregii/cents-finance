use bank_sync::{BankingConfig, EnableBankingClient};
use chrono::Utc;
use rusqlite::{Connection, OpenFlags};
use std::{env, error::Error, fmt::Display, process::ExitCode};

mod callback;

const CALLBACK_USAGE: &str = "uso: bank-sync check_banking_callback HTTPS_ORIGIN";
const TIMESTAMP: &str = "%Y-%m-%d %H:%M:%S%.6f";

fn usage(message: impl Display) -> ExitCode {
    eprintln!("{message}");
    ExitCode::from(2)
}

fn main() -> ExitCode {
    let mut args = env::args().skip(1);
    let Some(command) = args.next() else {
        return usage(
            "uso: bank-sync sync-banks DATABASE
     bank-sync process-bank-sync DATABASE [--limit N]
     bank-sync sync-slot
     bank-sync check_banking_callback HTTPS_ORIGIN",
        );
    };
    let result = match (command.as_str(), args.next()) {
        ("sync-slot", None) => {
            println!("{}", bank_sync::scheduled_sync_slot(Utc::now()).0);
            return ExitCode::SUCCESS;
        }
        ("sync-slot", Some(_)) => return usage("argumentos inesperados para sync-slot"),
        ("check_banking_callback", Some(origin)) if args.next().is_none() => {
            if origin == "-h" || origin == "--help" {
                println!("{CALLBACK_USAGE}");
                return ExitCode::SUCCESS;
            }
            callback::run(&origin).map_err(Into::into)
        }
        ("check_banking_callback", _) => return usage(CALLBACK_USAGE),
        ("sync-banks" | "process-bank-sync", None) => return usage("falta la ruta SQLite"),
        ("sync-banks", Some(path)) => {
            if args.next().is_some() {
                return usage("argumentos inesperados para sync-banks");
            }
            sync_banks(&path)
        }
        ("process-bank-sync", Some(path)) => match parse_limit(args) {
            Ok(limit) => process_bank_sync(&path, limit),
            Err(error) => return usage(error),
        },
        _ => return usage(format_args!("comando desconocido: {command}")),
    };
    if let Err(error) = result {
        eprintln!("{error}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

fn parse_limit(mut args: impl Iterator<Item = String>) -> Result<i64, String> {
    let mut limit = 1;
    while let Some(flag) = args.next() {
        if flag != "--limit" {
            return Err(format!("argumento desconocido: {flag}"));
        }
        limit = args
            .next()
            .ok_or("falta el valor de --limit")?
            .parse::<i64>()
            .map_err(|_| "--limit debe ser un entero")?
            .max(1);
    }
    Ok(limit)
}

fn open_database(path: &str) -> Result<Connection, Box<dyn Error>> {
    // Omit CREATE so a typo cannot create a database.
    let db = cents_storage::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    bank_sync::configure_connection(&db, bank_sync::DEFAULT_BUSY_TIMEOUT)?;
    Ok(db)
}

fn sync_banks(path: &str) -> Result<(), Box<dyn Error>> {
    if !BankingConfig::configured() {
        println!("Enable Banking no está configurado; no se sincroniza.");
        return Ok(());
    }
    let mut db = open_database(path)?;
    if !bank_sync::personal::permitted(&db) {
        return Ok(());
    }
    let now = Utc::now();
    let (_, due_before) = bank_sync::scheduled_sync_slot(now);
    let runs = bank_sync::enqueue_due_connections(
        &mut db,
        &due_before,
        &now.format(TIMESTAMP).to_string(),
    )?;
    println!("Sincronizaciones encoladas: {}", runs.len());
    Ok(())
}

fn process_bank_sync(path: &str, limit: i64) -> Result<(), Box<dyn Error>> {
    let Some(config) = BankingConfig::from_env()? else {
        println!("Enable Banking no está configurado; no se procesa la cola.");
        return Ok(());
    };
    // Check ownership before signing anything with a personal key. Operator
    // configurations retain their preflight check before opening the database.
    let personal_db = if bank_sync::personal::directory().is_some() {
        let db = open_database(path)?;
        if !bank_sync::personal::permitted(&db) {
            return Ok(());
        }
        Some(db)
    } else {
        None
    };
    let mut client = EnableBankingClient::new(config)?;
    let mut db = match personal_db {
        Some(db) => db,
        None => open_database(path)?,
    };
    let today = Utc::now()
        .with_timezone(&bank_sync::ledger_zone::read(&db)?)
        .date_naive();
    let mut processed = 0_i64;
    let mut failed = 0;
    for _ in 0..limit {
        if !bank_sync::personal::permitted(&db) {
            break;
        }
        let now = Utc::now().format(TIMESTAMP).to_string();
        let Some(run) = bank_sync::claim_next_bank_sync(&mut db, &now)? else {
            break;
        };
        let report = bank_sync::sync_claimed_run(&mut db, run.id, &mut client, today)?;
        processed += 1;
        failed += i64::from(report.status == "failed");
    }
    println!("Sincronizaciones procesadas: {processed}; fallidas: {failed}.");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::parse_limit;

    #[test]
    fn only_a_complete_integer_limit_is_accepted_and_the_last_one_wins() {
        let parse = |args: &[&str]| parse_limit(args.iter().map(|arg| arg.to_string()));
        assert_eq!(parse(&[]), Ok(1));
        assert_eq!(parse(&["--limit", "-3"]), Ok(1));
        assert_eq!(parse(&["--limit", "5", "--limit", "3"]), Ok(3));
        assert_eq!(parse(&["--limit"]), Err("falta el valor de --limit".into()));
        assert_eq!(
            parse(&["--limit", "2.1"]),
            Err("--limit debe ser un entero".into())
        );
        assert_eq!(
            parse(&["--max", "2"]),
            Err("argumento desconocido: --max".into())
        );
    }
}
