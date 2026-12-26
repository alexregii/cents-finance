use ledger_sqlite_migrations::{drop_native_indexes, inventory, migrate_path};
use rusqlite::OpenFlags;
use std::env;

fn main() {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let result = match args.as_slice() {
        [path] if !path.to_string_lossy().starts_with("--") => {
            migrate_path(path).map(|outcome| println!("{outcome:?}"))
        }
        [mode, path] if mode == "--inventory" => {
            cents_storage::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|e| e.to_string())
                .and_then(|db| inventory(&db))
                .map(|summary| println!("{summary:?}"))
        }
        [mode, path] if mode == "--drop-cents-v1-indexes" => {
            cents_storage::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)
                .map_err(|e| e.to_string())
                .and_then(|mut db| drop_native_indexes(&mut db))
        }
        _ => {
            eprintln!(
                "Uso: ledger-sqlite-migrations [--inventory | --drop-cents-v1-indexes] <database.sqlite3>"
            );
            std::process::exit(2);
        }
    };
    if let Err(error) = result {
        eprintln!("Migración rechazada: {error}");
        std::process::exit(1);
    }
}
