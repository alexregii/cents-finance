use portable_rust::import_portable_file;
use std::path::Path;

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

fn run() -> portable_rust::Result<()> {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    let [archive, database, media] = args.as_slice() else {
        eprintln!(
            "Uso: portable-import <input.zip> <migrated-empty-database.sqlite3> <MEDIA_ROOT>"
        );
        std::process::exit(2);
    };
    let result = import_portable_file(Path::new(archive), Path::new(database), Path::new(media))?;
    println!(
        "Importadas {} cuentas, {} categorías y {} movimientos.",
        result.accounts, result.categories, result.transactions
    );
    Ok(())
}
