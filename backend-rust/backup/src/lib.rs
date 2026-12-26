use chrono::{DateTime, Datelike, Utc};
use chrono_tz::Tz;
use rusqlite::Connection;
use rusqlite::{
    OpenFlags,
    backup::{Backup, StepResult},
};
use std::error::Error;
use std::fmt::{Display, Formatter};
use std::fs::{self, File};
use std::io::{self, BufRead, Read, Seek, Write};
use std::path::{Component, Path, PathBuf};
use std::thread;
use std::time::Duration;
use tempfile::{Builder as TempFileBuilder, TempDir};
use zip::write::FileOptions;
use zip::{CompressionMethod, ZipWriter};

pub const BACKUP_FORMAT: &str = "mis-cuentas-backup";
pub const BACKUP_VERSION: u8 = 1;
pub const DATABASE_ENTRY: &str = "db.sqlite3";
pub const MANIFEST_ENTRY: &str = "manifest.json";
pub const MEDIA_ROOT_ENTRY: &str = "media";
pub const DEFAULT_TIME_ZONE: &str = "Europe/Madrid";

#[derive(Debug)]
pub enum BackupError {
    Attachment,
    Message(String),
}

impl BackupError {
    pub fn new(message: impl Into<String>) -> Self {
        Self::Message(message.into())
    }
}

impl Display for BackupError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Attachment => formatter.write_str("No se creó la copia por un adjunto ausente o ilegible. Tus copias previas siguen intactas."),
            Self::Message(message) => formatter.write_str(message),
        }
    }
}

impl Error for BackupError {}

impl From<io::Error> for BackupError {
    fn from(error: io::Error) -> Self {
        Self::Message(error.to_string())
    }
}

impl From<rusqlite::Error> for BackupError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Message(error.to_string())
    }
}

impl From<zip::result::ZipError> for BackupError {
    fn from(error: zip::result::ZipError) -> Self {
        Self::Message(error.to_string())
    }
}

impl From<serde_json::Error> for BackupError {
    fn from(error: serde_json::Error) -> Self {
        Self::Message(error.to_string())
    }
}

pub type Result<T> = std::result::Result<T, BackupError>;

#[derive(Clone, Debug)]
pub struct BackupConfig {
    pub base_dir: PathBuf,
    /// Backup root; each kind gets its own child directory.
    pub destination: PathBuf,
    pub database_path: PathBuf,
    pub media_root: PathBuf,
}

#[derive(Debug, PartialEq, Eq)]
pub struct BackupResult {
    pub daily_archive: PathBuf,
    pub monthly_archive: Option<PathBuf>,
}

/// Mirrors `operation_allows_backup`: maintenance permits only its own
/// protective snapshot, while no lock permits every kind.
pub fn operation_allows_backup(kind: &str, operation: Option<&str>) -> bool {
    match operation {
        None => true,
        Some("backend_release") => kind == "pre-release",
        Some("restore") => kind == "pre-restore",
        Some(_) => false,
    }
}

/// Read the maintenance lock. Like Django's `recovery_directory()`, this creates
/// `data/recovery` even when no lock is present.
pub fn operation_lock_status(base_dir: &Path) -> Result<Option<String>> {
    let recovery = base_dir.join("data/recovery");
    fs::create_dir_all(&recovery)?;
    let lock = recovery.join("operation.lock");
    if !lock.exists() && !lock.is_symlink() {
        return Ok(None);
    }
    if lock.is_symlink() || !lock.is_dir() {
        return Ok(Some("unknown".into()));
    }
    let parsed = match fs::read_to_string(lock.join("operation.json"))
        .map_err(BackupError::from)
        .and_then(|source| {
            serde_json::from_str::<serde_json::Value>(&source).map_err(BackupError::from)
        }) {
        Ok(value) => value,
        Err(_) => return Ok(Some("unknown".into())),
    };
    let operation = parsed.get("operation").and_then(serde_json::Value::as_str);
    let message = parsed.get("message").and_then(serde_json::Value::as_str);
    match (operation, message) {
        (Some(operation @ ("backend_release" | "restore" | "restore_request")), Some(_)) => {
            Ok(Some(operation.to_string()))
        }
        _ => Ok(Some("unknown".into())),
    }
}

/// Create a scheduled/manual/protective backup and apply scheduled retention.
pub fn create_backup(config: &BackupConfig, kind: &str, now: DateTime<Tz>) -> Result<BackupResult> {
    validate_kind(kind)?;
    let operation = operation_lock_status(&config.base_dir)?;
    if !operation_allows_backup(kind, operation.as_deref()) {
        return Err(BackupError::new(
            "La aplicación está en una operación de mantenimiento; la copia se ha bloqueado.",
        ));
    }

    let destination = config.destination.join(kind);
    let (daily_name, monthly_name) = archive_names(kind, now);
    let created_at = isoformat(now);
    let daily_archive = write_archive(
        &destination.join(daily_name),
        &config.database_path,
        &config.media_root,
        kind,
        &created_at,
        kind != "scheduled",
    )?;

    let monthly_archive = if let Some(name) = monthly_name {
        let path = destination.join(name);
        create_archive(
            &path,
            &config.database_path,
            &config.media_root,
            kind,
            &created_at,
        )?;
        Some(path)
    } else {
        None
    };

    prune(&destination, "daily-", 14)?;
    prune(&destination, "monthly-", 12)?;
    Ok(BackupResult {
        daily_archive,
        monthly_archive,
    })
}

/// Write one archive atomically. This is also the reusable path for reset's
/// `pre-reset` file, whose kind is intentionally not a CLI backup kind.
pub fn create_archive(
    output: &Path,
    database_path: &Path,
    media_root: &Path,
    kind: &str,
    created_at: &str,
) -> Result<()> {
    write_archive(output, database_path, media_root, kind, created_at, false).map(drop)
}

fn write_archive(
    output: &Path,
    database_path: &Path,
    media_root: &Path,
    kind: &str,
    created_at: &str,
    unique: bool,
) -> Result<PathBuf> {
    validate_kind(kind)?;
    let parent = output
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let output_name = output
        .file_name()
        .ok_or_else(|| BackupError::new("La ruta del archivo de copia no es válida."))?
        .to_string_lossy();
    let mut temporary = TempFileBuilder::new()
        .prefix(&format!(".{output_name}."))
        .suffix(".tmp")
        .tempfile_in(parent)?;

    let snapshot_dir = TempDir::new()?;
    let snapshot_path = snapshot_dir.path().join(DATABASE_ENTRY);
    create_sqlite_snapshot(database_path, &snapshot_path)?;

    {
        let mut archive = ZipWriter::new(temporary.as_file_mut());
        let options = FileOptions::default().compression_method(CompressionMethod::Deflated);
        archive.start_file(MANIFEST_ENTRY, options)?;
        serde_json::to_writer(
            &mut archive,
            &serde_json::json!({
                "format": BACKUP_FORMAT,
                "version": BACKUP_VERSION,
                "encrypted": cents_storage::key_path().is_some(),
                "kind": kind,
                "created_at": created_at,
            }),
        )?;
        archive.start_file(DATABASE_ENTRY, options)?;
        let mut database = File::open(&snapshot_path)?;
        io::copy(&mut database, &mut archive)?;
        append_media(&mut archive, media_root, options)?;
        archive.finish()?.flush()?;
    }
    temporary.as_file().sync_all()?;
    {
        // Check the completed ZIP, not the current contents of MEDIA_ROOT.
        // Match it against the same snapshot used for the database entry.
        let snapshot =
            cents_storage::open_with_flags(&snapshot_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let mut archive = zip::ZipArchive::new(temporary.as_file_mut())?;
        verify_archive_media(&snapshot, &mut archive)?;
    }
    let mut path = output.to_owned();
    if unique {
        // Claim the name at publication, even when the CLI and server finish together.
        let mut suffix = 0_u64;
        loop {
            match temporary.persist_noclobber(&path) {
                Ok(_) => break,
                Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => {
                    temporary = error.file;
                    suffix = suffix.checked_add(1).ok_or_else(|| {
                        BackupError::new("Se agotaron los nombres de copia disponibles.")
                    })?;
                    let stem = output_name.trim_end_matches(".zip");
                    path = parent.join(format!("{stem}-{suffix}.zip"));
                }
                Err(error) => return Err(error.error.into()),
            }
        }
    } else {
        temporary
            .persist(output)
            .map_err(|error| BackupError::from(error.error))?;
    }
    #[cfg(unix)]
    File::open(parent)?.sync_all()?;
    Ok(path)
}

pub fn verify_archive_media<R: Read + Seek>(
    snapshot: &Connection,
    archive: &mut zip::ZipArchive<R>,
) -> Result<()> {
    cents_storage::verify_attachments(snapshot, |relative| {
        let file = archive
            .by_name(&format!("{MEDIA_ROOT_ENTRY}/{relative}"))
            .map_err(io::Error::other)?;
        if !file.is_file() {
            return Err(io::Error::other("expected attachment file"));
        }
        let size = file.size();
        cents_storage::check_attachment(file, size)
    })
    .map_err(|_| BackupError::Attachment)
}

fn create_sqlite_snapshot(database_path: &Path, snapshot_path: &Path) -> Result<()> {
    if !database_path.is_file() {
        return Err(BackupError::new("El archivo de base de datos no existe."));
    }
    let source = cents_storage::open_with_flags(database_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    source.busy_timeout(Duration::from_secs(20))?;
    let mut target = cents_storage::open(snapshot_path)?;
    let backup = Backup::new(&source, &mut target)?;
    run_backup_to_completion(&backup)?;
    drop(backup);
    target
        .close()
        .map_err(|(_, error)| BackupError::from(error))?;
    Ok(())
}

fn run_backup_to_completion(backup: &Backup<'_, '_>) -> rusqlite::Result<()> {
    loop {
        match backup.step(-1)? {
            StepResult::Done => return Ok(()),
            StepResult::More => {}
            _ => thread::sleep(Duration::from_millis(250)),
        }
    }
}

// Source errors point to an unreadable attachment. Preserve output errors
// (e.g. a full backup volume) as ordinary archive failures.
fn media_read<T>(result: io::Result<T>) -> Result<T> {
    result.map_err(|_| BackupError::Attachment)
}

fn append_media(
    archive: &mut ZipWriter<&mut File>,
    media_root: &Path,
    options: FileOptions<'static, 'static, ()>,
) -> Result<()> {
    let media_root = if media_root.as_os_str().is_empty() {
        Path::new(".")
    } else {
        media_root
    };
    let metadata = match fs::symlink_metadata(media_root) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(BackupError::Attachment),
    };
    if metadata.file_type().is_symlink() {
        return Err(BackupError::new(
            "MEDIA_ROOT no puede ser un enlace simbólico al crear una copia.",
        ));
    }
    let root = media_read(fs::canonicalize(media_root))?;
    if !metadata.is_dir() {
        return Ok(());
    }
    append_media_directory(archive, media_root, &root, media_root, options)
}

fn append_media_directory(
    archive: &mut ZipWriter<&mut File>,
    root_path: &Path,
    resolved_root: &Path,
    directory: &Path,
    options: FileOptions<'static, 'static, ()>,
) -> Result<()> {
    for entry in media_read(fs::read_dir(directory))? {
        let entry = media_read(entry)?;
        let path = entry.path();
        let file_type = media_read(entry.file_type())?;
        if file_type.is_symlink() {
            return Err(BackupError::new(
                "MEDIA_ROOT contiene un enlace simbólico; no se puede crear una copia completa.",
            ));
        }
        if file_type.is_dir() {
            append_media_directory(archive, root_path, resolved_root, &path, options)?;
        } else if file_type.is_file() {
            let resolved_path = media_read(fs::canonicalize(&path))?;
            if !resolved_path.starts_with(resolved_root) || resolved_path == resolved_root {
                return Err(BackupError::new(
                    "MEDIA_ROOT contiene un archivo fuera de su directorio.",
                ));
            }
            let relative = path
                .strip_prefix(root_path)
                .map_err(|_| BackupError::new("La ruta de medios no está dentro de MEDIA_ROOT."))?;
            let relative = archive_relative_path(relative)?;
            archive.start_file(format!("{MEDIA_ROOT_ENTRY}/{relative}"), options)?;
            let mut source = io::BufReader::new(media_read(File::open(&path))?);
            loop {
                let bytes = media_read(source.fill_buf())?;
                let count = bytes.len();
                if count == 0 {
                    break;
                }
                archive.write_all(bytes)?;
                source.consume(count);
            }
        }
    }
    Ok(())
}

fn archive_relative_path(path: &Path) -> Result<String> {
    path.components()
        .map(|component| match component {
            Component::Normal(part) => {
                let part = part.to_str().ok_or_else(|| {
                    BackupError::new("El nombre de archivo de medios no es UTF-8.")
                })?;
                if part.contains('/') || part.contains('\\') {
                    return Err(BackupError::new(
                        "La ruta de medios contiene un separador no canónico.",
                    ));
                }
                Ok(part.to_owned())
            }
            _ => Err(BackupError::new(
                "La ruta de medios no está dentro de MEDIA_ROOT.",
            )),
        })
        .collect::<Result<Vec<_>>>()
        .map(|components| components.join("/"))
}

fn archive_names(kind: &str, now: DateTime<Tz>) -> (String, Option<String>) {
    let daily = if kind == "scheduled" {
        format!("daily-{}.zip", now.format("%Y-%m-%d"))
    } else {
        format!("{kind}-{}.zip", now.format("%Y-%m-%dT%H-%M-%S"))
    };
    let monthly = (kind == "scheduled" && now.day() == 1)
        .then(|| format!("monthly-{}.zip", now.format("%Y-%m")));
    (daily, monthly)
}

fn isoformat(now: DateTime<Tz>) -> String {
    let seconds = now.format("%Y-%m-%dT%H:%M:%S");
    let offset = now.format("%:z");
    let micros = now.timestamp_subsec_micros();
    if micros == 0 {
        format!("{seconds}{offset}")
    } else {
        format!("{seconds}.{micros:06}{offset}")
    }
}

fn validate_kind(kind: &str) -> Result<()> {
    if kind.is_empty()
        || !kind
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(BackupError::new("El tipo de copia no es válido."));
    }
    Ok(())
}

fn prune(directory: &Path, prefix: &str, keep: usize) -> Result<()> {
    let mut entries = fs::read_dir(directory)?
        .filter_map(std::result::Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(prefix) && name.ends_with(".zip"))
        })
        .collect::<Vec<_>>();
    entries.sort_by(|left, right| right.file_name().cmp(&left.file_name()));
    for old in entries.into_iter().skip(keep) {
        fs::remove_file(old)?;
    }
    Ok(())
}

pub fn now_in(time_zone: Tz) -> DateTime<Tz> {
    Utc::now().with_timezone(&time_zone)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use std::thread;

    #[test]
    fn operation_lock_exceptions_match_django() {
        assert!(operation_allows_backup("scheduled", None));
        assert!(operation_allows_backup(
            "pre-release",
            Some("backend_release")
        ));
        assert!(!operation_allows_backup("manual", Some("backend_release")));
        assert!(operation_allows_backup("pre-restore", Some("restore")));
        assert!(!operation_allows_backup("pre-release", Some("restore")));
        assert!(!operation_allows_backup(
            "pre-restore",
            Some("restore_request")
        ));
        assert!(!operation_allows_backup("scheduled", Some("unknown")));
    }

    #[test]
    fn create_archive_accepts_simple_relative_output_path() {
        let temp = TempDir::new().unwrap();
        let database = temp.path().join("db.sqlite3");
        Connection::open(&database).unwrap().close().unwrap();
        let media = temp.path().join("media");
        fs::create_dir(&media).unwrap();
        let output = PathBuf::from(format!("backup-relative-{}.zip", std::process::id()));
        assert!(!output.exists());

        create_archive(
            &output,
            &database,
            &media,
            "manual",
            "2026-12-09T12:00:00+01:00",
        )
        .unwrap();
        assert!(output.is_file());
        fs::remove_file(output).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn media_backslash_name_is_rejected_instead_of_becoming_a_zip_separator() {
        let temp = TempDir::new().unwrap();
        let database = temp.path().join("db.sqlite3");
        Connection::open(&database).unwrap().close().unwrap();
        let media = temp.path().join("media");
        fs::create_dir(&media).unwrap();
        fs::write(media.join(r"a\b"), b"backslash name").unwrap();
        fs::create_dir(media.join("a")).unwrap();
        fs::write(media.join("a/b"), b"nested path").unwrap();
        let output = temp.path().join("backup.zip");

        let error = create_archive(&output, &database, &media, "manual", "")
            .err()
            .unwrap()
            .to_string();
        assert_eq!(
            error,
            "La ruta de medios contiene un separador no canónico."
        );
        assert!(!output.exists());
    }

    #[test]
    fn sqlite_snapshot_retries_exclusive_writer_and_copies_committed_state() {
        let temp = TempDir::new().unwrap();
        let database = temp.path().join("source.sqlite3");
        let source = Connection::open(&database).unwrap();
        source
            .execute_batch(
                "PRAGMA journal_mode=DELETE; CREATE TABLE sample(value TEXT NOT NULL); INSERT INTO sample VALUES ('before');",
            )
            .unwrap();
        drop(source);

        let writer = Connection::open(&database).unwrap();
        writer
            .execute_batch(
                "BEGIN EXCLUSIVE; INSERT INTO sample VALUES ('committed-after-contention-1'); INSERT INTO sample VALUES ('committed-after-contention-2');",
            )
            .unwrap();
        let release_writer = thread::spawn(move || {
            thread::sleep(Duration::from_millis(350));
            writer.execute_batch("COMMIT").unwrap();
        });

        let snapshot_path = temp.path().join("snapshot.sqlite3");
        let snapshot_result = create_sqlite_snapshot(&database, &snapshot_path);
        release_writer.join().unwrap();
        snapshot_result.unwrap();

        let snapshot =
            Connection::open_with_flags(&snapshot_path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let values = snapshot
            .prepare("SELECT value FROM sample ORDER BY rowid")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<std::result::Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            values,
            [
                "before",
                "committed-after-contention-1",
                "committed-after-contention-2"
            ]
        );
    }

    #[test]
    fn schedule_uses_configured_zone_for_month_boundary_and_names() {
        let madrid: Tz = "Europe/Madrid".parse().unwrap();
        let utc = Utc.with_ymd_and_hms(2026, 12, 31, 23, 30, 0).unwrap();
        let now = utc.with_timezone(&madrid);
        let (daily, monthly) = archive_names("scheduled", now);
        assert_eq!(daily, "daily-2027-01-01.zip");
        assert_eq!(monthly.as_deref(), Some("monthly-2027-01.zip"));
        assert_eq!(isoformat(now), "2027-01-01T00:30:00+01:00");
        assert_eq!(
            archive_names("manual", now).0,
            "manual-2027-01-01T00-30-00.zip"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn backup_worker_runs_once_per_ledger_day_across_dst() {
        let base = TempDir::new().unwrap();
        let mut tick = std::process::Command::new("bash");
        // Run the real worker and its on-disk stamp with a fixed clock and a recording backup command.
        tick.args([
            "-c",
            r#"
                backend-rust() { test "$1" = ledger_timezone && echo America/New_York; }
                date() { command date -d "$INSTANT" "$@"; }
                backup-rust() { TZ="$(printenv TIME_ZONE)" date +%F; }
                . "$0"
            "#,
            concat!(env!("CARGO_MANIFEST_DIR"), "/../runtime/worker.sh"),
            "backup",
            "--once",
        ])
        .env_clear()
        .env("APP_BASE_DIR", base.path())
        .env("TZ", "Pacific/Kiritimati");

        for (now, backup) in [
            ("2026-03-08T04:59:59Z", "2026-03-07"),
            ("2026-03-08T05:00:00Z", "2026-03-08"),
            ("2026-03-08T06:59:59Z", ""),
            ("2026-03-08T07:00:00Z", ""),
            ("2026-03-09T03:59:59Z", ""),
            ("2026-03-09T04:00:00Z", "2026-03-09"),
            ("2026-11-01T03:59:59Z", "2026-10-31"),
            ("2026-11-01T04:00:00Z", "2026-11-01"),
            ("2026-11-01T05:30:00Z", ""),
            ("2026-11-01T06:30:00Z", ""),
            ("2026-11-02T04:59:59Z", ""),
            ("2026-11-02T05:00:00Z", "2026-11-02"),
        ] {
            let output = tick.env("INSTANT", now).output().unwrap();
            assert!(output.status.success(), "{now}: {output:?}");
            assert_eq!(
                String::from_utf8_lossy(&output.stdout).trim(),
                backup,
                "{now}"
            );
        }
    }

    #[test]
    fn same_second_keeps_both_manual_snapshots_and_replaces_periodic_ones() {
        let temp = TempDir::new().unwrap();
        let config = BackupConfig {
            base_dir: temp.path().into(),
            destination: temp.path().join("backups"),
            database_path: temp.path().join("db.sqlite3"),
            media_root: temp.path().join("media"),
        };
        let db = Connection::open(&config.database_path).unwrap();
        db.execute_batch(
            "CREATE TABLE cents_preferences(id INTEGER PRIMARY KEY, time_zone TEXT NOT NULL);
             INSERT INTO cents_preferences VALUES(1,'America/New_York')",
        )
        .unwrap();
        let now = chrono_tz::UTC
            .with_ymd_and_hms(2027, 1, 1, 12, 0, 0)
            .unwrap();
        let first = create_backup(&config, "manual", now).unwrap().daily_archive;
        let scheduled = create_backup(&config, "scheduled", now).unwrap();
        db.execute(
            "UPDATE cents_preferences SET time_zone='Pacific/Auckland'",
            [],
        )
        .unwrap();
        let second = create_backup(&config, "manual", now).unwrap().daily_archive;
        assert!(first.ends_with("manual-2027-01-01T12-00-00.zip"));
        assert_ne!(first, second);
        assert_eq!(scheduled, create_backup(&config, "scheduled", now).unwrap());
        for (path, expected) in [
            (first, "America/New_York"),
            (second, "Pacific/Auckland"),
            (scheduled.daily_archive, "Pacific/Auckland"),
            (scheduled.monthly_archive.unwrap(), "Pacific/Auckland"),
        ] {
            let copy = TempDir::new().unwrap();
            zip::ZipArchive::new(File::open(path).unwrap())
                .unwrap()
                .extract(copy.path())
                .unwrap();
            let snapshot = Connection::open(copy.path().join(DATABASE_ENTRY)).unwrap();
            let zone: String = snapshot
                .query_row(
                    "SELECT time_zone FROM cents_preferences WHERE id=1",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(zone, expected);
        }
    }

    #[test]
    fn retention_keeps_newest_daily_and_monthly_names() {
        let temp = TempDir::new().unwrap();
        let manual = "manual-2026-01-16T00-00-00.zip";
        File::create(temp.path().join(manual)).unwrap();
        let mut expected = vec![manual.to_owned()];
        for day in 1..=16 {
            let name = format!("daily-2026-01-{day:02}.zip");
            File::create(temp.path().join(&name)).unwrap();
            if day >= 3 {
                expected.push(name);
            }
        }
        for month in 0..14 {
            let name = format!("monthly-{}-{:02}.zip", 2025 + month / 12, 1 + month % 12);
            File::create(temp.path().join(&name)).unwrap();
            if month >= 2 {
                expected.push(name);
            }
        }
        prune(temp.path(), "daily-", 14).unwrap();
        prune(temp.path(), "monthly-", 12).unwrap();
        let mut actual: Vec<_> = fs::read_dir(temp.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        actual.sort();
        expected.sort();
        assert_eq!(actual, expected);
    }

    #[test]
    fn scheduled_backup_writes_monthly_on_local_first_and_honors_lock_exceptions() {
        let temp = TempDir::new().unwrap();
        let base = temp.path().join("app");
        let media = base.join("data/media");
        fs::create_dir_all(&media).unwrap();
        let database = base.join("data/db.sqlite3");
        Connection::open(&database).unwrap().close().unwrap();
        let zone: Tz = "Europe/Madrid".parse().unwrap();
        let now = Utc
            .with_ymd_and_hms(2027, 1, 1, 0, 30, 0)
            .unwrap()
            .with_timezone(&zone);
        let config = BackupConfig {
            base_dir: base.clone(),
            destination: temp.path().join("backups"),
            database_path: database,
            media_root: media,
        };
        let result = create_backup(&config, "scheduled", now).unwrap();
        assert!(
            result
                .daily_archive
                .ends_with("scheduled/daily-2027-01-01.zip")
        );
        assert!(
            result
                .monthly_archive
                .as_ref()
                .unwrap()
                .ends_with("scheduled/monthly-2027-01.zip")
        );
        assert!(result.daily_archive.is_file());
        assert!(result.monthly_archive.unwrap().is_file());

        let recovery = base.join("data/recovery/operation.lock");
        assert_eq!(operation_lock_status(&base).unwrap(), None);
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(base.join("missing"), &recovery).unwrap();
            assert_eq!(
                operation_lock_status(&base).unwrap().as_deref(),
                Some("unknown")
            );
            fs::remove_file(&recovery).unwrap();
        }
        fs::create_dir_all(&recovery).unwrap();
        for marker in [None, Some("{")] {
            if let Some(text) = marker {
                fs::write(recovery.join("operation.json"), text).unwrap();
            }
            assert_eq!(
                operation_lock_status(&base).unwrap().as_deref(),
                Some("unknown")
            );
            assert!(create_backup(&config, "manual", now).is_err());
        }
        fs::write(
            recovery.join("operation.json"),
            r#"{"operation":"backend_release","message":"busy"}"#,
        )
        .unwrap();
        assert!(create_backup(&config, "scheduled", now).is_err());
        assert!(create_backup(&config, "pre-release", now).is_ok());

        fs::write(
            recovery.join("operation.json"),
            r#"{"operation":"restore","message":"busy"}"#,
        )
        .unwrap();
        assert!(create_backup(&config, "pre-restore", now).is_ok());
        assert!(create_backup(&config, "pre-release", now).is_err());
    }
}
