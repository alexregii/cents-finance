use ledger_sqlite_migrations::migrate_path;
use std::env;

fn main() {
    let mut args = env::args_os().skip(1);
    let Some(path) = args.next() else {
        eprintln!("Uso: ledger-sqlite-migrations <database.sqlite3>");
        std::process::exit(2);
    };
    if args.next().is_some() {
        eprintln!("Uso: ledger-sqlite-migrations <database.sqlite3>");
        std::process::exit(2);
    }
    match migrate_path(path) {
        Ok(outcome) => println!("{outcome:?}"),
        Err(error) => {
            eprintln!("Migración rechazada: {error}");
            std::process::exit(1);
        }
    }
}
