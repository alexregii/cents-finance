use mis_cuentas_excel::{ExportError, ExportRequest, export_xlsx};
use rusqlite::OpenFlags;
use std::env;
use std::io::{self, Read, Write};
use std::path::PathBuf;

fn main() {
    if let Err(error) = run() {
        emit_error(&error);
        std::process::exit(exit_code(error.code));
    }
}

fn run() -> Result<(), ExportError> {
    let mut args = env::args().skip(1);
    if args.next().as_deref() != Some("export_excel") || args.next().is_some() {
        return Err(ExportError {
            code: "INVALID_ARGUMENTS",
            message: "Uso: excel_export export_excel < request.json".into(),
        });
    }
    let database = env::var_os("DATABASE_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("data/db.sqlite3"));
    let mut input = Vec::new();
    io::stdin()
        .read_to_end(&mut input)
        .map_err(|error| ExportError {
            code: "INVALID_REQUEST",
            message: error.to_string(),
        })?;
    let request: ExportRequest = serde_json::from_slice(&input).map_err(|error| ExportError {
        code: "INVALID_REQUEST",
        message: error.to_string(),
    })?;
    let connection = cents_storage::open_with_flags(
        &database,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| ExportError {
        code: "DATABASE_ERROR",
        message: error.to_string(),
    })?;
    let transaction = connection
        .unchecked_transaction()
        .map_err(|error| ExportError {
            code: "DATABASE_ERROR",
            message: error.to_string(),
        })?;
    let bytes = export_xlsx(&transaction, &request)?;
    io::stdout().write_all(&bytes).map_err(|error| ExportError {
        code: "OUTPUT_ERROR",
        message: error.to_string(),
    })
}

fn emit_error(error: &ExportError) {
    let _ = serde_json::to_writer(io::stderr(), error);
    let _ = writeln!(io::stderr());
}

fn exit_code(code: &str) -> i32 {
    match code {
        "INVALID_ARGUMENTS" | "INVALID_REQUEST" | "INVALID_SELECTION" => 2,
        "UNAVAILABLE_TRANSACTION" => 3,
        _ => 1,
    }
}
