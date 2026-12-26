use portable_rust::{PortableExportConfig, write_portable_file};
use std::path::{Path, PathBuf};

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

fn run() -> portable_rust::Result<()> {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    if !(4..=5).contains(&args.len()) {
        eprintln!(
            "Uso: portable-export <database.sqlite3> <MEDIA_ROOT> <output.zip> <created_at> [user_id]"
        );
        std::process::exit(2);
    }
    let user_id = args
        .get(4)
        .map(|value| value.to_string_lossy().parse::<i64>())
        .transpose()
        .map_err(|_| {
            portable_rust::PortableError::Conflict("El usuario seleccionado no es válido.".into())
        })?;
    let config = PortableExportConfig {
        database_path: PathBuf::from(&args[0]),
        media_root: PathBuf::from(&args[1]),
        user_id,
        created_at: args[3].to_string_lossy().into_owned(),
    };
    let destination = PathBuf::from(&args[2]);
    if output_overlaps_protected_paths(&destination, &config.database_path, &config.media_root)? {
        return Err(portable_rust::PortableError::Conflict(
            "El ZIP de salida no puede sobrescribir la base SQLite ni ubicarse dentro de MEDIA_ROOT.".into(),
        ));
    }
    write_portable_file(&config, &destination)
}

fn output_overlaps_protected_paths(
    destination: &Path,
    database: &Path,
    media: &Path,
) -> std::io::Result<bool> {
    let database = std::fs::canonicalize(database)?;
    let media = std::fs::canonicalize(media)?;
    let parent = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let parent = std::fs::canonicalize(parent)?;
    let destination = parent.join(destination.file_name().unwrap_or_default());
    Ok(destination == database || destination.starts_with(&media))
}
