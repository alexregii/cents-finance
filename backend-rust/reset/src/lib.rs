use backup_rust::{DEFAULT_TIME_ZONE, create_archive, now_in};
use chrono::DateTime;
use chrono_tz::Tz;
use rusqlite::{OpenFlags, TransactionBehavior};
use std::env;
use std::error::Error;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

const USAGE: &str = "Uso: reset-finance --confirm [--backup-destination RUTA]";
const DELETE_STATEMENTS: &[&str] = &[
    "DROP TABLE IF EXISTS cents_write_receipt",
    "DELETE FROM ledger_attachment",
    "DROP TABLE IF EXISTS cents_csv_category_choice",
    "DELETE FROM ledger_importrow",
    "DELETE FROM ledger_importbatch",
    "DELETE FROM ledger_categoryprediction",
    "DELETE FROM ledger_banktransaction",
    "DELETE FROM ledger_banksyncrun",
    "DELETE FROM ledger_bankaccount",
    "DELETE FROM ledger_bankconnection",
    "DELETE FROM ledger_categoryruleapplication",
    "DELETE FROM ledger_categorymergeoperation",
    "DELETE FROM ledger_categoryrule",
    "DELETE FROM ledger_reconciliationsnapshot",
    "DELETE FROM ledger_subscriptionreview",
    "DELETE FROM ledger_monthlyclose",
    "DELETE FROM ledger_monthlyfinancialaggregate",
    "DELETE FROM ledger_monthlydashboardsnapshot",
    "DELETE FROM ledger_dashboardpreferences",
    "DELETE FROM ledger_transaction_tags",
    "DELETE FROM ledger_transactionallocation",
    "DELETE FROM ledger_transaction",
    "DELETE FROM ledger_recurringoccurrence",
    "DELETE FROM ledger_savingsobjective",
    "DELETE FROM ledger_recurringrule",
    "DELETE FROM ledger_budget",
    "DELETE FROM ledger_account",
    "DELETE FROM ledger_category WHERE parent_id IS NOT NULL",
    "DELETE FROM ledger_category WHERE parent_id IS NULL",
    "DELETE FROM ledger_importprofile",
    "DELETE FROM ledger_savingsgoal",
    "DELETE FROM ledger_tag",
    "DELETE FROM ledger_automationsettings",
];
static NEXT_STAGING_DIRECTORY: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug)]
pub struct ResetConfig {
    pub base_dir: PathBuf,
    pub database_path: PathBuf,
    pub media_root: PathBuf,
    pub backup_destination: PathBuf,
}

impl ResetConfig {
    pub fn from_env(backup_destination: Option<PathBuf>) -> Result<Self, Box<dyn Error>> {
        let current_dir = env::current_dir()?;
        let base_dir = absolute_path(
            env::var_os("APP_BASE_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| current_dir.clone()),
            &current_dir,
        );
        let base_dir = fs::canonicalize(base_dir)?;
        if !base_dir.is_dir() {
            return Err("BASE_DIR debe ser un directorio existente.".into());
        }

        let database_path = absolute_path(
            env::var_os("DATABASE_PATH")
                .map(PathBuf::from)
                .unwrap_or_else(|| base_dir.join("data/db.sqlite3")),
            &current_dir,
        );
        let media_root = absolute_path(
            env::var_os("MEDIA_ROOT")
                .map(PathBuf::from)
                .unwrap_or_else(|| base_dir.join("data/media")),
            &current_dir,
        );
        let backup_destination = absolute_path(
            backup_destination.unwrap_or_else(|| base_dir.join("backups/pre-reset")),
            &current_dir,
        );
        Ok(Self {
            base_dir,
            database_path,
            media_root,
            backup_destination,
        })
    }
}

pub fn run(args: impl IntoIterator<Item = OsString>) -> Result<(), Box<dyn Error>> {
    let mut args = args.into_iter();
    let mut confirmed = false;
    let mut backup_destination = None;
    while let Some(argument) = args.next() {
        if argument == "--help" || argument == "-h" {
            println!("{USAGE}");
            return Ok(());
        }
        if argument == "--confirm" {
            confirmed = true;
            continue;
        }
        if argument == "--backup-destination" {
            if backup_destination.is_some() {
                return Err("--backup-destination solo se puede indicar una vez.".into());
            }
            backup_destination = Some(PathBuf::from(
                args.next()
                    .ok_or("--backup-destination requiere una ruta.")?,
            ));
            continue;
        }
        return Err(format!(
            "argumento no reconocido: {}\n{USAGE}",
            argument.to_string_lossy()
        )
        .into());
    }
    if !confirmed {
        return Err("Añade --confirm para ejecutar el reinicio.".into());
    }
    let relative_destination = backup_destination
        .as_ref()
        .filter(|destination| !destination.is_absolute())
        .cloned();
    let config = ResetConfig::from_env(backup_destination)?;
    let archive = reset_finance(&config)?;
    let displayed_archive = relative_destination
        .and_then(|destination| archive.file_name().map(|name| destination.join(name)))
        .unwrap_or(archive);
    println!(
        "Datos financieros reiniciados. Copia previa: {}",
        displayed_archive.display()
    );
    Ok(())
}

pub fn reset_finance(config: &ResetConfig) -> Result<PathBuf, Box<dyn Error>> {
    let zone_name = env::var("TIME_ZONE")
        .or_else(|_| env::var("APP_TIME_ZONE"))
        .unwrap_or_else(|_| DEFAULT_TIME_ZONE.to_owned());
    let time_zone: Tz = zone_name
        .parse()
        .map_err(|_| format!("La zona horaria no es válida: {zone_name}"))?;
    reset_finance_at(config, now_in(time_zone))
}

/// Reset with an explicit instant. This also keeps same-second retries testable.
pub fn reset_finance_at(
    config: &ResetConfig,
    now: DateTime<Tz>,
) -> Result<PathBuf, Box<dyn Error>> {
    if env::var("DATABASE_ENGINE").unwrap_or_else(|_| "django.db.backends.sqlite3".into())
        != "django.db.backends.sqlite3"
    {
        return Err("El reset solo admite SQLite.".into());
    }

    validate_paths(config)?;
    if !config.database_path.is_file() {
        return Err("El archivo de base de datos no existe.".into());
    }
    let seed_binary = seed_binary_path()?;
    let seed_help = Command::new(&seed_binary)
        .args(["seed_defaults", "--help"])
        .current_dir(&config.base_dir)
        .output()?;
    if !seed_help.status.success() {
        return Err(format!(
            "No se pudo ejecutar seed_defaults: {}",
            String::from_utf8_lossy(&seed_help.stderr).trim()
        )
        .into());
    }
    let archive = create_pre_reset_archive(
        &config.backup_destination,
        &config.database_path,
        &config.media_root,
        &now,
    )?;

    validate_paths(config)?;
    clear_financial_state(&config.database_path)?;

    match fs::symlink_metadata(&config.media_root) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err("El directorio de medios cambió durante el reset; no se borró.".into());
        }
        Ok(_) => fs::remove_dir_all(&config.media_root)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    fs::create_dir_all(&config.media_root)?;

    let output = Command::new(seed_binary)
        .arg("seed_defaults")
        .current_dir(&config.base_dir)
        .env("APP_BASE_DIR", &config.base_dir)
        .env("DATABASE_PATH", &config.database_path)
        .env("MEDIA_ROOT", &config.media_root)
        .output()?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "No se pudieron recrear los datos iniciales: {}",
            stderr.trim()
        )
        .into());
    }
    Ok(archive)
}

fn create_pre_reset_archive(
    destination: &Path,
    database_path: &Path,
    media_root: &Path,
    now: &DateTime<Tz>,
) -> Result<PathBuf, Box<dyn Error>> {
    fs::create_dir_all(destination)?;
    let staging_directory = StagingDirectory::create(destination)?;
    let staged_archive = staging_directory.0.join("pre-reset.zip");
    create_archive(
        &staged_archive,
        database_path,
        media_root,
        "pre-reset",
        &now.to_rfc3339(),
    )?;

    let stem = format!("pre-reset-{}", now.format("%Y-%m-%d-%H%M%S"));
    let mut collision = 0_u64;
    loop {
        let suffix = if collision == 0 {
            String::new()
        } else {
            format!("-{collision}")
        };
        let output = destination.join(format!("{stem}{suffix}.zip"));
        match fs::hard_link(&staged_archive, &output) {
            Ok(()) => return Ok(output),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                collision = collision
                    .checked_add(1)
                    .ok_or("Se agotaron los nombres de copia disponibles.")?;
            }
            Err(error) => return Err(error.into()),
        }
    }
}

struct StagingDirectory(PathBuf);

impl StagingDirectory {
    fn create(parent: &Path) -> io::Result<Self> {
        loop {
            let id = NEXT_STAGING_DIRECTORY.fetch_add(1, Ordering::Relaxed);
            let path = parent.join(format!(".reset-finance-stage-{}-{id}", std::process::id()));
            match fs::create_dir(&path) {
                Ok(()) => return Ok(Self(path)),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
    }
}

impl Drop for StagingDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn validate_paths(config: &ResetConfig) -> Result<(), Box<dyn Error>> {
    if !config.base_dir.is_absolute()
        || !config.database_path.is_absolute()
        || !config.media_root.is_absolute()
        || !config.backup_destination.is_absolute()
    {
        return Err(
            "BASE_DIR, DATABASE_PATH, MEDIA_ROOT y --backup-destination deben ser rutas absolutas."
                .into(),
        );
    }

    let expected_media = config.base_dir.join("data/media");
    let media = resolve_path(&config.media_root)?;
    if media != resolve_path(&expected_media)?
        || config.media_root.is_symlink()
        || config
            .media_root
            .parent()
            .unwrap_or(&config.media_root)
            .is_symlink()
    {
        return Err(
            "El reset solo puede borrar el directorio MEDIA_ROOT dedicado BASE_DIR/data/media; corrige la configuración antes de continuar."
                .into(),
        );
    }

    let destination = resolve_path(&config.backup_destination)?;
    if destination.starts_with(&media) {
        return Err(
            "La copia previa no puede guardarse dentro del directorio de medios que se reiniciará."
                .into(),
        );
    }

    let database_entry = resolve_path_entry(&config.database_path)?;
    let database_target = resolve_path(&config.database_path)?;
    if database_entry.starts_with(&media) || database_target.starts_with(&media) {
        return Err(
            "DATABASE_PATH no puede estar dentro del directorio de medios que se reiniciará."
                .into(),
        );
    }
    Ok(())
}

fn clear_financial_state(database_path: &Path) -> Result<(), Box<dyn Error>> {
    let mut connection =
        cents_storage::open_with_flags(database_path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    connection.busy_timeout(Duration::from_secs(20))?;
    connection.pragma_update(None, "foreign_keys", "ON")?;
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for statement in DELETE_STATEMENTS {
        transaction.execute(statement, [])?;
    }
    transaction.commit()?;
    Ok(())
}

fn seed_binary_path() -> Result<PathBuf, Box<dyn Error>> {
    let path = if let Some(path) = env::var_os("BACKEND_RUST_BIN") {
        absolute_path(path.into(), &env::current_dir()?)
    } else {
        env::current_exe()?
            .parent()
            .ok_or("No se pudo determinar el directorio del binario reset-finance.")?
            .join(format!("backend-rust{}", env::consts::EXE_SUFFIX))
    };
    if path.is_file() {
        Ok(path)
    } else {
        Err(format!(
            "No se encontró el binario seed_defaults: {}",
            path.display()
        )
        .into())
    }
}

fn absolute_path(path: PathBuf, current_dir: &Path) -> PathBuf {
    if path.is_absolute() {
        path
    } else {
        current_dir.join(path)
    }
}

fn resolve_path(path: &Path) -> io::Result<PathBuf> {
    let mut suffix = Vec::new();
    let mut ancestor = path;
    while !ancestor.exists() {
        let unresolved = || {
            io::Error::new(
                io::ErrorKind::NotFound,
                "No se pudo resolver una ruta absoluta.",
            )
        };
        let name = ancestor.file_name().ok_or_else(unresolved)?;
        suffix.push(name.to_os_string());
        ancestor = ancestor.parent().ok_or_else(unresolved)?;
    }
    let mut resolved = fs::canonicalize(ancestor)?;
    for component in suffix.iter().rev() {
        resolved.push(component);
    }
    Ok(resolved)
}

fn resolve_path_entry(path: &Path) -> io::Result<PathBuf> {
    let name = path.file_name().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "La ruta no tiene nombre de archivo.",
        )
    })?;
    let parent = path.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "La ruta no tiene directorio padre.",
        )
    })?;
    match fs::canonicalize(parent) {
        Ok(parent) => Ok(parent.join(name)),
        Err(_) => resolve_path(path),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_missing_components_in_order_and_rejects_an_unresolved_parent() {
        let dir = StagingDirectory::create(&env::temp_dir()).unwrap();
        let base = dir.0.canonicalize().unwrap();
        let path = base.join("missing/nested");
        assert_eq!(resolve_path(&path).unwrap(), path);
        let err = resolve_path(&path.join("..")).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
        assert_eq!(err.to_string(), "No se pudo resolver una ruta absoluta.");
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinks_at_media_and_its_parent() {
        use std::os::unix::fs::symlink;
        let dir = StagingDirectory::create(&env::temp_dir()).unwrap();
        let base = dir.0.canonicalize().unwrap();
        let config = ResetConfig {
            database_path: base.join("db.sqlite3"),
            media_root: base.join("data/media"),
            backup_destination: base.join("backups"),
            base_dir: base.clone(),
        };
        fs::create_dir(base.join("data")).unwrap();
        validate_paths(&config).unwrap();
        symlink(base.join("elsewhere"), &config.media_root).unwrap();
        assert!(validate_paths(&config).is_err());
        fs::remove_file(&config.media_root).unwrap();
        fs::rename(base.join("data"), base.join("elsewhere")).unwrap();
        symlink(base.join("elsewhere"), base.join("data")).unwrap();
        assert!(validate_paths(&config).is_err());
    }
}
