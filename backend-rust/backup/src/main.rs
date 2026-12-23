use backup_rust::{BackupConfig, DEFAULT_TIME_ZONE, create_backup, now_in};
use chrono_tz::Tz;
use std::env;
use std::path::PathBuf;

fn main() {
    if let Err(error) = run(env::args_os().skip(1)) {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

fn run(args: impl IntoIterator<Item = std::ffi::OsString>) -> backup_rust::Result<()> {
    let mut args = args.into_iter();
    let mut base_override = None;
    let mut destination_override = None;
    let mut database_override = None;
    let mut media_override = None;
    let mut zone_override = None;
    let mut kind = "scheduled".to_string();
    while let Some(argument) = args.next() {
        let flag = argument.to_string_lossy();
        if flag == "--help" || flag == "-h" {
            println!(
                "Usage: backup-rust [--destination PATH] [--kind scheduled|manual|pre-restore|pre-release] [--base-dir PATH] [--database PATH] [--media PATH] [--time-zone IANA]"
            );
            return Ok(());
        }
        let value = args
            .next()
            .ok_or_else(|| backup_rust::BackupError::new(format!("Falta el valor para {flag}.")))?;
        match flag.as_ref() {
            "--destination" => destination_override = Some(PathBuf::from(value)),
            "--base-dir" => base_override = Some(PathBuf::from(value)),
            "--database" => database_override = Some(PathBuf::from(value)),
            "--media" => media_override = Some(PathBuf::from(value)),
            "--time-zone" => {
                zone_override = Some(
                    value
                        .to_str()
                        .ok_or_else(|| {
                            backup_rust::BackupError::new(
                                "La zona horaria configurada no es válida.",
                            )
                        })?
                        .to_string(),
                )
            }
            "--kind" => {
                kind = value
                    .to_str()
                    .ok_or_else(|| backup_rust::BackupError::new("El tipo de copia no es válido."))?
                    .to_string();
                if !matches!(
                    kind.as_str(),
                    "scheduled" | "manual" | "pre-restore" | "pre-release"
                ) {
                    return Err(backup_rust::BackupError::new(
                        "El tipo de copia no es válido.",
                    ));
                }
            }
            _ => {
                return Err(backup_rust::BackupError::new(format!(
                    "Opción no reconocida: {flag}"
                )));
            }
        }
    }

    let base_dir = base_override
        .or_else(|| env::var_os("APP_BASE_DIR").map(PathBuf::from))
        .unwrap_or(env::current_dir()?);
    let destination = destination_override
        .or_else(|| env::var_os("BACKUP_DESTINATION").map(PathBuf::from))
        .unwrap_or_else(|| base_dir.join("backups"));
    let database_path = database_override
        .or_else(|| env::var_os("DATABASE_PATH").map(PathBuf::from))
        .unwrap_or_else(|| base_dir.join("data/db.sqlite3"));
    let media_root = media_override
        .or_else(|| env::var_os("MEDIA_ROOT").map(PathBuf::from))
        .unwrap_or_else(|| base_dir.join("data/media"));
    let zone = zone_override
        .or_else(|| env::var("TIME_ZONE").ok())
        .or_else(|| env::var("APP_TIME_ZONE").ok())
        .unwrap_or_else(|| DEFAULT_TIME_ZONE.into());
    let time_zone = zone
        .parse::<Tz>()
        .map_err(|_| backup_rust::BackupError::new("La zona horaria configurada no es válida."))?;
    let config = BackupConfig {
        base_dir,
        destination,
        database_path,
        media_root,
    };
    let result = create_backup(&config, &kind, now_in(time_zone))?;
    println!("Copia creada: {}", result.daily_archive.display());
    Ok(())
}
