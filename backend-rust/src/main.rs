use rusqlite::OpenFlags;
use serde::Deserialize;
use std::env;
use std::ffi::OsStr;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::thread;
use std::time::Duration;

const SCHEMA: &str = include_str!("schema.json");

mod seed_defaults;
mod seed_fixtures;

const USAGE: &str = "Uso: backend-rust <comando> [opciones]\nComandos:\n  verify_restore_database [--layout-only | --checkpoint]\n  seed_defaults\n  seed_demo\n  seed_e2e [--mobile-review]\n  reset_e2e_database DATABASE SEED\n  seed_performance_data --dataset S|M|L\n  rebuild_financial_read_model [--dirty] [--limit N] [--start YYYY-MM-DD] [--end YYYY-MM-DD]\n  rebuild_financial_read_model --invalidate-legacy";

#[derive(Deserialize)]
struct ModelSchema {
    #[serde(rename = "model")]
    _model: String,
    table: String,
    columns: Vec<String>,
}

enum Mode {
    Check,
    LayoutOnly,
    Checkpoint,
}

fn main() {
    if let Err(error) = run(env::args_os().skip(1)) {
        eprintln!("CommandError: {error}");
        std::process::exit(1);
    }
}

fn run(args: impl IntoIterator<Item = std::ffi::OsString>) -> Result<(), String> {
    let mut args = args.into_iter();
    let command = args.next();
    if matches!(command.as_deref(), Some(value) if value == OsStr::new("--help") || value == OsStr::new("-h"))
    {
        println!("{USAGE}");
        return Ok(());
    }
    if command.as_deref() == Some(OsStr::new("ledger_timezone")) {
        let path = env::var_os("DATABASE_PATH").ok_or("Missing database")?;
        let db = cents_storage::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| e.to_string())?;
        backend_rust::ledger::calendar::use_ledger_zone(&db).map_err(|e| e.to_string())?;
        println!("{}", backend_rust::ledger::calendar::zone());
        return Ok(());
    }
    if command.as_deref() == Some(OsStr::new("seed_defaults")) {
        match args.next().as_deref() {
            None => {}
            Some(value) if value == OsStr::new("--help") || value == OsStr::new("-h") => {
                println!("Uso: backend-rust seed_defaults");
                return Ok(());
            }
            Some(_) => return Err("seed_defaults no admite argumentos adicionales".into()),
        }
        let (_, database) = database_paths()?;
        seed_defaults::run(&database)?;
        println!("Datos iniciales disponibles.");
        return Ok(());
    }
    if command.as_deref() == Some(OsStr::new("rebuild_financial_read_model")) {
        return rebuild_financial_read_model(args);
    }
    if let Some(command @ ("seed_e2e" | "seed_performance_data" | "seed_demo")) =
        command.as_deref().and_then(OsStr::to_str)
    {
        return seed_fixtures::run(command, args.collect()).map_err(|error| error.to_string());
    }
    if command.as_deref() == Some(OsStr::new("reset_e2e_database")) {
        return seed_fixtures::reset(args.collect()).map_err(|error| error.to_string());
    }
    if command.as_deref() != Some(OsStr::new("verify_restore_database")) {
        return Err(USAGE.into());
    }
    let first_option = args.next();
    if matches!(first_option.as_deref(), Some(value) if value == OsStr::new("--help") || value == OsStr::new("-h"))
    {
        println!("Uso: backend-rust verify_restore_database [--layout-only | --checkpoint]");
        return Ok(());
    }
    let mode = match first_option.as_deref() {
        None => Mode::Check,
        Some(value) if value == OsStr::new("--layout-only") => Mode::LayoutOnly,
        Some(value) if value == OsStr::new("--checkpoint") => Mode::Checkpoint,
        _ => return Err("argumento no reconocido; use --layout-only o --checkpoint".into()),
    };
    if args.next().is_some() {
        return Err("--layout-only y --checkpoint son mutuamente excluyentes".into());
    }

    let (base, database) = database_paths()?;
    let media = env::var_os("MEDIA_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| base.join("data/media"));
    let engine =
        env::var("DATABASE_ENGINE").unwrap_or_else(|_| "django.db.backends.sqlite3".into());

    let database = assert_supported_restore_layout(&base, &database, &media, &engine)?;
    match mode {
        Mode::Checkpoint => {
            if operation_lock_status(&base)? != Some("restore".into()) {
                return Err(
                    "El checkpoint solo se permite durante una restauración protegida.".into(),
                );
            }
            checkpoint_sqlite_wal(&database)?;
            println!("WAL checkpoint verificado.");
        }
        Mode::LayoutOnly => println!("Rutas de restauración soportadas."),
        Mode::Check => {
            let count = validate_financial_sqlite_schema(&database, &media)?;
            println!("Esquema financiero SQLite verificado ({count} modelos).");
        }
    }
    Ok(())
}

fn database_paths() -> Result<(PathBuf, PathBuf), String> {
    let base = env::var_os("APP_BASE_DIR")
        .map(PathBuf::from)
        .unwrap_or(env::current_dir().map_err(|error| error.to_string())?);
    let database = env::var_os("DATABASE_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| base.join("data/db.sqlite3"));
    Ok((base, database))
}

fn rebuild_financial_read_model(
    args: impl Iterator<Item = std::ffi::OsString>,
) -> Result<(), String> {
    let mut start_value = None;
    let mut end_value = None;
    let mut dirty = false;
    let mut limit = 24_i64;
    let mut args = args.peekable();
    let invalidate = args.next_if(|arg| arg == "--invalidate-legacy").is_some();
    if invalidate && args.peek().is_some() {
        return Err(USAGE.into());
    }
    while let Some(argument) = args.next() {
        let argument = argument.to_string_lossy();
        if matches!(argument.as_ref(), "--help" | "-h") {
            println!(
                "Uso: backend-rust rebuild_financial_read_model [--start START] [--end END] [--dirty] [--limit LIMIT]\n     backend-rust rebuild_financial_read_model --invalidate-legacy"
            );
            return Ok(());
        } else if argument == "--dirty" {
            dirty = true;
        } else if argument == "--start" || argument == "--end" || argument == "--limit" {
            let option = argument.into_owned();
            let value = args
                .next()
                .ok_or_else(|| format!("argument {option}: expected one argument"))?
                .to_string_lossy()
                .into_owned();
            match option.as_str() {
                "--start" => start_value = Some(value),
                "--end" => end_value = Some(value),
                _ => {
                    limit = value
                        .parse::<i64>()
                        .map_err(|_| format!("argument --limit: invalid int value: '{value}'"))?
                }
            }
        } else if let Some(value) = argument.strip_prefix("--start=") {
            start_value = Some(value.to_owned());
        } else if let Some(value) = argument.strip_prefix("--end=") {
            end_value = Some(value.to_owned());
        } else if let Some(value) = argument.strip_prefix("--limit=") {
            limit = value
                .parse::<i64>()
                .map_err(|_| format!("argument --limit: invalid int value: '{value}'"))?;
        } else {
            return Err(format!("unrecognized arguments: {argument}"));
        }
    }
    let start_raw = start_value.as_deref().filter(|value| !value.is_empty());
    let end_raw = end_value.as_deref().filter(|value| !value.is_empty());
    let start = parse_financial_date("--start", start_raw)?;
    let end = parse_financial_date("--end", end_raw)?;
    if start_raw.is_some() && start.is_none() {
        return Err("--start debe ser una fecha válida con formato YYYY-MM-DD.".into());
    }
    if end_raw.is_some() && end.is_none() {
        return Err("--end debe ser una fecha válida con formato YYYY-MM-DD.".into());
    }
    if matches!((&start, &end), (Some(first), Some(last)) if first > last) {
        return Err("--start no puede ser posterior a --end.".into());
    }
    let (_, database) = database_paths()?;
    let mut connection =
        cents_storage::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(|error| error.to_string())?;
    connection
        .busy_timeout(Duration::from_secs(20))
        .map_err(|error| error.to_string())?;
    if invalidate {
        backend_rust::financial_read_models::invalidate_legacy_aggregates(&connection)
            .map_err(|error| error.to_string())?;
        return Ok(());
    }
    backend_rust::ledger::calendar::use_ledger_zone(&connection).map_err(|e| e.to_string())?;
    if dirty {
        let result = backend_rust::financial_read_models::rebuild_dirty_financial_aggregates(
            &mut connection,
            usize::try_from(limit).unwrap_or(1),
            start.as_deref(),
            end.as_deref(),
        )
        .map_err(|error| error.to_string())?;
        println!(
            "Agregados dirty procesados: {} reconstruidos, {} conflictos, {} meses en {} lotes.",
            result["rebuilt"], result["conflicts"], result["months"], result["batches"]
        );
    } else {
        let (count, _) =
            backend_rust::financial_read_models::recompute_monthly_financial_aggregates(
                &mut connection,
                start.as_deref(),
                end.as_deref(),
                None,
            )
            .map_err(|error| error.to_string())?;
        println!("Agregados financieros reconstruidos: {count}.");
    }
    Ok(())
}

fn parse_financial_date(option: &str, value: Option<&str>) -> Result<Option<String>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    backend_rust::ledger::balances::parse_django_date(value)
        .map_err(|_| format!("{option} debe ser una fecha válida con formato YYYY-MM-DD."))
}

fn assert_supported_restore_layout(
    base: &Path,
    database: &Path,
    media: &Path,
    engine: &str,
) -> Result<PathBuf, String> {
    let data_root = base.join("data");
    let expected_database = data_root.join("db.sqlite3");
    let expected_media = data_root.join("media");
    if engine != "django.db.backends.sqlite3" {
        return Err("La restauración solo admite SQLite en el volumen de datos soportado.".into());
    }
    if data_root.is_symlink() || database.is_symlink() || media.is_symlink() {
        return Err("La restauración no admite rutas de datos enlazadas simbólicamente.".into());
    }
    if resolve(database) != resolve(&expected_database)
        || resolve(media) != resolve(&expected_media)
    {
        return Err("La restauración solo admite /app/data/db.sqlite3 y /app/data/media.".into());
    }
    if !database.is_file() || !media.is_dir() {
        return Err(
            "No están presentes el archivo SQLite y el directorio de medios soportados.".into(),
        );
    }
    Ok(database.to_path_buf())
}

fn resolve(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        env::current_dir().unwrap_or_default().join(path)
    };
    let mut normalized = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(name) => {
                let candidate = normalized.join(name);
                normalized = fs::canonicalize(&candidate).unwrap_or(candidate);
            }
        }
    }
    normalized
}

fn validate_financial_sqlite_schema(database: &Path, media: &Path) -> Result<usize, String> {
    if !database.is_file() {
        return Err("El archivo de base de datos no existe.".into());
    }
    let connection = cents_storage::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(sqlite_error)?;
    connection
        .busy_timeout(Duration::from_secs(20))
        .map_err(sqlite_error)?;
    let quick_check: String = connection
        .query_row("PRAGMA quick_check", [], |row| row.get(0))
        .map_err(sqlite_error)?;
    if quick_check != "ok" {
        return Err("La integridad SQLite no es válida.".into());
    }
    let mut foreign_keys = connection
        .prepare("PRAGMA foreign_key_check")
        .map_err(sqlite_error)?;
    if foreign_keys.exists([]).map_err(sqlite_error)? {
        return Err("La base de datos contiene referencias financieras inconsistentes.".into());
    }

    let models: Vec<ModelSchema> =
        serde_json::from_str(SCHEMA).map_err(|error| error.to_string())?;
    for model in &models {
        let table_exists: bool = connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
                [&model.table],
                |row| row.get(0),
            )
            .map_err(sqlite_error)?;
        if !table_exists {
            return Err(
                "El esquema restaurado no contiene todas las tablas de esta versión.".into(),
            );
        }
        let mut statement = connection
            .prepare(&format!(
                "PRAGMA table_info({})",
                quote_identifier(&model.table)
            ))
            .map_err(sqlite_error)?;
        let actual: Vec<String> = statement
            .query_map([], |row| row.get(1))
            .map_err(sqlite_error)?
            .collect::<Result<_, _>>()
            .map_err(sqlite_error)?;
        if model.columns.iter().any(|column| !actual.contains(column)) {
            return Err(
                "El esquema restaurado no contiene todas las columnas de esta versión.".into(),
            );
        }
        let columns = model
            .columns
            .iter()
            .map(|column| quote_identifier(column))
            .collect::<Vec<_>>()
            .join(", ");
        connection
            .prepare(&format!(
                "SELECT {columns} FROM {} LIMIT 0",
                quote_identifier(&model.table)
            ))
            .map_err(sqlite_error)?;
    }
    for table in ["ledger_account", "ledger_transaction"] {
        connection
            .query_row(
                &format!("SELECT COUNT(*) FROM {}", quote_identifier(table)),
                [],
                |row| row.get::<_, i64>(0),
            )
            .map_err(sqlite_error)?;
    }
    cents_storage::verify_media(&connection, media)
        .map_err(|_| "Restauración incompleta. Falta un adjunto o no se puede leer.")?;
    Ok(models.len())
}

fn checkpoint_sqlite_wal(database: &Path) -> Result<(), String> {
    if !database.is_file() {
        return Err("El archivo SQLite no existe para checkpoint.".into());
    }
    let connection = cents_storage::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(sqlite_error)?;
    connection
        .busy_timeout(Duration::from_secs(20))
        .map_err(sqlite_error)?;
    let journal_mode: String = connection
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .map_err(sqlite_error)?;
    if !journal_mode.eq_ignore_ascii_case("wal") {
        return Ok(());
    }
    for attempt in 0..5 {
        let (busy, log_frames, checkpointed_frames): (i64, i64, i64) = connection
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .map_err(sqlite_error)?;
        if busy == 0 && (log_frames < 0 || checkpointed_frames >= log_frames) {
            return Ok(());
        }
        if attempt < 4 {
            thread::sleep(Duration::from_millis(250));
        }
    }
    Err("No se pudieron checkpointar todas las páginas del WAL.".into())
}

fn operation_lock_status(base: &Path) -> Result<Option<String>, String> {
    let recovery_directory = base.join("data/recovery");
    fs::create_dir_all(&recovery_directory).map_err(|error| error.to_string())?;
    let lock = base.join("data/recovery/operation.lock");
    if !lock.exists() && !lock.is_symlink() {
        return Ok(None);
    }
    let unknown = || Some("unknown".to_string());
    if lock.is_symlink() || !lock.is_dir() {
        return Ok(unknown());
    }
    let payload = match fs::read_to_string(lock.join("operation.json")) {
        Ok(payload) => payload,
        Err(_) => return Ok(unknown()),
    };
    let parsed: serde_json::Value = match serde_json::from_str(&payload) {
        Ok(value) => value,
        Err(_) => return Ok(unknown()),
    };
    let operation = parsed.get("operation").and_then(serde_json::Value::as_str);
    let message = parsed.get("message").and_then(serde_json::Value::as_str);
    match (operation, message) {
        (Some(operation @ ("backend_release" | "restore" | "restore_request")), Some(_)) => {
            Ok(Some(operation.to_string()))
        }
        _ => Ok(unknown()),
    }
}

fn quote_identifier(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

fn sqlite_error(error: rusqlite::Error) -> String {
    error.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn create_schema(path: &Path, omit: Option<(&str, Option<&str>)>) {
        let connection = rusqlite::Connection::open(path).unwrap();
        let models: Vec<ModelSchema> = serde_json::from_str(SCHEMA).unwrap();
        for model in models {
            if omit.is_some_and(|(table, missing)| model.table == table && missing.is_none()) {
                continue;
            }
            let columns = model
                .columns
                .iter()
                .filter(|column| {
                    !omit.is_some_and(|(table, missing)| {
                        table == model.table && missing == Some(column.as_str())
                    })
                })
                .map(|column| format!("{} TEXT", quote_identifier(column)))
                .collect::<Vec<_>>()
                .join(", ");
            connection
                .execute_batch(&format!(
                    "CREATE TABLE {} ({columns});",
                    quote_identifier(&model.table)
                ))
                .unwrap();
        }
    }

    #[test]
    fn layout_rejects_nonstandard_paths_and_engines() {
        let dir = tempdir().unwrap();
        let base = dir.path();
        fs::create_dir_all(base.join("data/media")).unwrap();
        fs::write(base.join("data/db.sqlite3"), b"not sqlite").unwrap();
        assert!(
            assert_supported_restore_layout(
                base,
                &base.join("data/custom.sqlite3"),
                &base.join("data/media"),
                "django.db.backends.sqlite3"
            )
            .unwrap_err()
            .contains("solo admite /app/data")
        );
        assert!(
            assert_supported_restore_layout(
                base,
                &base.join("data/db.sqlite3"),
                &base.join("data/media"),
                "postgres"
            )
            .unwrap_err()
            .contains("solo admite SQLite")
        );
    }

    #[cfg(unix)]
    #[test]
    fn layout_rejects_direct_symlinks_to_existing_data_paths() {
        for entry in ["data/db.sqlite3", "data/media", "data"] {
            let dir = tempdir().unwrap();
            let base = dir.path();
            let database = base.join("data/db.sqlite3");
            let media = base.join("data/media");
            fs::create_dir_all(&media).unwrap();
            fs::write(&database, b"fixture").unwrap();
            let original = base.join(entry);
            let target = base.join("target");
            fs::rename(&original, &target).unwrap();
            std::os::unix::fs::symlink(&target, &original).unwrap();
            let error = assert_supported_restore_layout(
                base,
                &database,
                &media,
                "django.db.backends.sqlite3",
            )
            .unwrap_err();
            assert!(
                error.contains("enlazadas simbólicamente"),
                "{entry}: {error}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn layout_resolves_existing_symlinked_parent_components_like_path_resolve() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let base = dir.path();
        let data = base.join("data");
        fs::create_dir_all(data.join("media")).unwrap();
        fs::write(data.join("db.sqlite3"), b"not sqlite").unwrap();
        let alias = base.join("data-alias");
        symlink(&data, &alias).unwrap();
        assert_eq!(
            assert_supported_restore_layout(
                base,
                &alias.join("db.sqlite3"),
                &alias.join("media"),
                "django.db.backends.sqlite3"
            )
            .unwrap(),
            alias.join("db.sqlite3")
        );
    }

    #[test]
    fn schema_validation_distinguishes_missing_tables_and_columns_read_only() {
        let dir = tempdir().unwrap();
        let base = dir.path();
        let missing_table = base.join("missing-table.sqlite3");
        create_schema(&missing_table, Some(("django_admin_log", None)));
        let error =
            validate_financial_sqlite_schema(&missing_table, &base.join("media")).unwrap_err();
        assert_eq!(
            error,
            "El esquema restaurado no contiene todas las tablas de esta versión."
        );

        let missing_column = base.join("missing-column.sqlite3");
        create_schema(
            &missing_column,
            Some(("ledger_transaction", Some("amount"))),
        );
        let error =
            validate_financial_sqlite_schema(&missing_column, &base.join("media")).unwrap_err();
        assert_eq!(
            error,
            "El esquema restaurado no contiene todas las columnas de esta versión."
        );
    }

    #[test]
    fn restore_manifest_matches_all_migrated_model_columns() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("migrated.sqlite3");
        ledger_sqlite_migrations::migrate_path(&path).unwrap();
        let db = cents_storage::open(&path).unwrap();
        let actual = db
            .prepare(
                "SELECT t.name, c.name FROM sqlite_master t JOIN pragma_table_info(t.name) c
             WHERE t.type='table' AND t.name NOT GLOB 'sqlite_*' AND t.name != 'django_migrations'
             ORDER BY t.name, c.name",
            )
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<(String, String)>>>()
            .unwrap();
        let models: Vec<ModelSchema> = serde_json::from_str(SCHEMA).unwrap();
        let mut expected = Vec::new();
        for model in models {
            for column in model.columns {
                expected.push((model.table.clone(), column));
            }
        }
        expected.sort();
        assert_eq!(actual, expected);
    }

    #[test]
    fn complete_synthetic_schema_matches_model_count() {
        let dir = tempdir().unwrap();
        let base = dir.path();
        let path = base.join("complete.sqlite3");
        create_schema(&path, None);
        let models: Vec<ModelSchema> = serde_json::from_str(SCHEMA).unwrap();
        assert_eq!(
            validate_financial_sqlite_schema(&path, &base.join("media")).unwrap(),
            models.len()
        );
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute(
                "INSERT INTO ledger_attachment(file) VALUES ('missing.pdf')",
                [],
            )
            .unwrap();
        assert!(
            validate_financial_sqlite_schema(&path, &base.join("media"))
                .unwrap_err()
                .contains("adjunto")
        );
    }

    #[test]
    fn lock_requires_valid_restore_operation_and_message() {
        let dir = tempdir().unwrap();
        let base = dir.path();
        assert_eq!(operation_lock_status(base).unwrap(), None);
        assert!(base.join("data/recovery").is_dir());
        let lock = base.join("data/recovery/operation.lock");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(base.join("missing"), &lock).unwrap();
            assert_eq!(
                operation_lock_status(base).unwrap().as_deref(),
                Some("unknown")
            );
            fs::remove_file(&lock).unwrap();
        }
        fs::create_dir_all(&lock).unwrap();
        fs::write(
            lock.join("operation.json"),
            r#"{"operation":"restore","message":"busy"}"#,
        )
        .unwrap();
        assert_eq!(operation_lock_status(base).unwrap(), Some("restore".into()));
        fs::write(lock.join("operation.json"), r#"{"operation":"restore"}"#).unwrap();
        assert_eq!(operation_lock_status(base).unwrap(), Some("unknown".into()));
    }

    #[test]
    fn checkpoint_does_not_create_a_missing_database() {
        let dir = tempdir().unwrap();
        let base = dir.path();
        let path = base.join("missing.sqlite3");
        assert_eq!(
            checkpoint_sqlite_wal(&path).unwrap_err(),
            "El archivo SQLite no existe para checkpoint."
        );
        assert!(!path.exists());
    }

    #[test]
    fn lock_lookup_reports_recovery_directory_creation_errors() {
        let dir = tempdir().unwrap();
        let base = dir.path();
        fs::create_dir_all(base.join("data")).unwrap();
        fs::write(base.join("data/recovery"), b"not a directory").unwrap();
        assert!(operation_lock_status(base).is_err());
    }
}
