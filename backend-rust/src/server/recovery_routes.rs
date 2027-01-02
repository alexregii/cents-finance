use super::http::{self, failure};
use super::multipart::{MAX_ARCHIVE_BYTES, read_archive, upload_boundary};
use super::runtime_download_routes::media_root;
use super::{HttpResponse, RouteInput, reply_with_headers};
use crate::server::RoutePolicy;
use crate::server::routing::{READ, Route, WRITE, api};
use backup_rust::{BackupConfig, create_backup, operation_lock_status};
use chrono::{DateTime, Utc};
use portable_rust::{
    PORTABLE_CONTENT_TYPE, PortableExportConfig, ZipDirectoryError, download_filename,
    open_validated_zip, write_portable,
};
use rand::{Rng, distr::Alphanumeric};
use rusqlite::OpenFlags;
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const MAX_STAGED_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_EXPANDED_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
const MAX_BACKUP_ENTRIES: usize = 10_000;
const STAGED_TTL: Duration = Duration::from_secs(24 * 60 * 60);

const RESTORE: RoutePolicy = RoutePolicy {
    body_limit: super::MAX_MULTIPART_BODY_LIMIT,
    ..WRITE
};
pub(super) const ROUTES: &[Route] = &[
    api(
        "/api/recovery/",
        &[
            ("GET", READ, recovery_status),
            ("POST", WRITE, create_manual_backup),
        ],
    ),
    api("/api/recovery/export/", &[("GET", READ, export_portable)]),
    api(
        "/api/recovery/download/",
        &[("POST", WRITE, download_backup)],
    ),
    api(
        "/api/recovery/restore/preview/",
        &[("POST", RESTORE, restore_preview)],
    )
    .body(super::routing::Body::Stream),
    api("/api/recovery/restore/", &[("POST", WRITE, submit_restore)]),
];

fn can_download(context: &super::RequestContext) -> bool {
    context.authenticated_user.is_some()
        && cents_storage::key_path().is_some()
        && !super::auth_routes::demo_mode()
}

fn recovery_status(
    RouteInput {
        database, context, ..
    }: RouteInput<'_>,
) -> HttpResponse {
    let base = base_dir(database);
    let recovery = base.join("data/recovery");
    if fs::create_dir_all(&recovery).is_err() {
        return failure(500, "No se pudo leer el estado de recuperación.");
    }
    recovery_report(&base, &backup_destination(&base), context)
}

fn create_manual_backup(input: RouteInput<'_>) -> HttpResponse {
    manual_backup(input, false)
}

fn download_backup(input: RouteInput<'_>) -> HttpResponse {
    if !can_download(input.context) {
        return failure(403, "La descarga requiere una sesión y un libro cifrado.");
    }
    manual_backup(input, true)
}

fn manual_backup(
    RouteInput {
        database, context, ..
    }: RouteInput<'_>,
    download: bool,
) -> HttpResponse {
    if super::auth_routes::demo_mode() {
        return failure(
            403,
            "Las copias de seguridad están desactivadas en la demo.",
        );
    }
    let base = base_dir(database);
    // A download must never serve an older, possibly unencrypted, server backup.
    let temporary = if download {
        match tempfile::tempdir() {
            Ok(dir) => Some(dir),
            Err(_) => return failure(500, "No se pudo preparar la descarga."),
        }
    } else {
        None
    };
    let config = BackupConfig {
        destination: temporary
            .as_ref()
            .map_or_else(|| backup_destination(&base), |dir| dir.path().to_owned()),
        base_dir: base,
        database_path: database.to_owned(),
        media_root: media_root(database),
    };
    let now = Utc::now().with_timezone(&backend_rust::ledger::calendar::zone());
    match create_backup(&config, "manual", now) {
        Ok(result) if download => {
            let Ok(file) = checked_download(&result.daily_archive) else {
                return failure(500, "No se pudo verificar la copia para descargarla.");
            };
            http::download(
                http::file(file, "application/zip"),
                &format!("cents-{}.zip", now.format("%Y-%m-%d-%H%M%S")),
            )
            .with_header(http::header("Cache-Control", "no-store"))
        }
        Ok(_) => recovery_report(&config.base_dir, &config.destination, context),
        Err(error @ backup_rust::BackupError::Attachment) => reply_with_headers(
            500,
            json!({"ok":false,"code":"backup_attachment","error":error.to_string()}),
            &[("Cache-Control", "no-store")],
        ),
        Err(_)
            if operation_lock_status(&config.base_dir)
                .ok()
                .flatten()
                .is_some() =>
        {
            reply_with_headers(
                503,
                json!({"ok":false,"error":"La aplicación está en mantenimiento; inténtalo de nuevo."}),
                &[("Cache-Control", "no-store")],
            )
        }
        Err(_) => reply_with_headers(
            500,
            json!({"ok":false,"error":"No se pudo crear la copia de seguridad."}),
            &[("Cache-Control", "no-store")],
        ),
    }
}

fn checked_download(path: &Path) -> Result<File, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    {
        let (mut zip, _) = inspect_archive(&mut file, size)?;
        // The backup also includes files no longer referenced by the ledger.
        // Never send a stray plaintext file from the media directory.
        for i in 0..zip.len() {
            let mut entry = zip.by_index(i).map_err(|e| e.to_string())?;
            if entry
                .name()
                .map_err(|e| e.to_string())?
                .starts_with("media/")
            {
                let size = entry.size();
                cents_storage::check_attachment(&mut entry, size).map_err(|e| e.to_string())?;
            }
        }
    }
    file.rewind().map_err(|e| e.to_string())?;
    Ok(file)
}

fn recovery_report(
    base: &Path,
    destination: &Path,
    context: &super::RequestContext,
) -> HttpResponse {
    // The Django POST returns the refreshed GET payload after creating a copy.
    let recovery = base.join("data/recovery");
    let lock = read_operation_lock(&recovery);
    let status = if super::standalone() {
        Value::Null
    } else {
        match lock
            .as_ref()
            .map(|(operation, message)| (operation.as_str(), message))
        {
            Some(("backend_release", message)) | Some(("restore", message)) => {
                json!({"status":"quiescing","message":message})
            }
            Some(("restore_request", message)) => json!({"status":"staged","message":message}),
            Some((_, message)) => json!({"status":"failed","message":message}),
            None => fs::read(recovery.join("restore-status.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .unwrap_or(Value::Null),
        }
    };
    reply_with_headers(
        200,
        json!({
            "ok":true,
            "demo_mode":super::auth_routes::demo_mode(),
            "can_download":can_download(context),
            "latest_backup":latest_backup(destination),
            "backup_status":scheduled_backup_status(base, destination),
            "restore":{"available":!super::standalone() && !super::auth_routes::demo_mode(),"status":status},
        }),
        &[("Cache-Control", "no-store")],
    )
}

fn export_portable(
    RouteInput {
        database, context, ..
    }: RouteInput<'_>,
) -> HttpResponse {
    let config = PortableExportConfig {
        database_path: database.to_owned(),
        media_root: media_root(database),
        user_id: context.authenticated_user.as_ref().map(|user| user.user_id),
        created_at: Utc::now()
            .with_timezone(&backend_rust::ledger::calendar::zone())
            .to_rfc3339(),
    };
    let export = (|| -> portable_rust::Result<File> {
        let mut file = write_portable(&config, tempfile::tempfile()?)?;
        file.rewind()?;
        Ok(file)
    })();
    match export {
        Ok(output) => {
            let date = Utc::now()
                .with_timezone(&backend_rust::ledger::calendar::zone())
                .format("%Y-%m-%d");
            let file = http::file(output, PORTABLE_CONTENT_TYPE);
            http::download(file, &download_filename(&date.to_string()))
                .with_header(http::header("Cache-Control", "no-store"))
        }
        Err(error) => reply_with_headers(
            error.http_status(),
            json!({"ok":false,"error":error.to_string()}),
            &[("Cache-Control", "no-store")],
        ),
    }
}

fn restore_preview(
    RouteInput {
        request, database, ..
    }: RouteInput<'_>,
) -> HttpResponse {
    if super::auth_routes::demo_mode() {
        return super::reply(403, json!({"ok":false}));
    }
    let base = base_dir(database);
    if operation_lock_status(&base).ok().flatten().is_some() {
        return failure(
            503,
            "La aplicación está en mantenimiento; inténtalo de nuevo.",
        );
    }
    let Some(boundary) = upload_boundary(request, RESTORE.body_limit) else {
        return missing_archive();
    };
    // Limit temporary uploads before validating them or creating a staging directory.
    let Ok(_upload_slot) = FileLock::acquire(&base.join("data/.restore-upload.lock")) else {
        return preview_storage_error();
    };
    let mut upload = match tempfile::tempfile() {
        Ok(file) => file,
        Err(_) => return preview_storage_error(),
    };
    let size = match read_archive(request.as_reader(), &boundary, &mut upload) {
        Ok(Some(size)) => size,
        Ok(None) => return missing_archive(),
        Err(_) => return preview_storage_error(),
    };
    let impact = match inspect_archive(&mut upload, size) {
        Ok((_, impact)) => impact,
        Err(message) => return failure(400, message),
    };
    let recovery = base.join("data/recovery");
    let staged = recovery.join("staged");
    if let Err(error) = create_private_dir(&staged)
        && (error.kind() != io::ErrorKind::AlreadyExists || !staged.is_dir())
    {
        return failure(503, "No se pudo preparar el espacio de previsualización.");
    }
    match fs::symlink_metadata(&staged) {
        Ok(metadata) if !metadata.file_type().is_symlink() && metadata.is_dir() => (),
        _ => return failure(503, "El espacio de previsualización no es seguro."),
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if fs::set_permissions(&staged, fs::Permissions::from_mode(0o700)).is_err() {
            return failure(
                503,
                "No se pudieron proteger los permisos de la previsualización.",
            );
        }
    }
    let quota_lock = staged.join(".quota.lock");
    let Ok(lock) = FileLock::acquire(&quota_lock) else {
        return preview_storage_error();
    };
    let result = stage_archive(&base, &staged, &mut upload, size);
    drop(lock);
    match result {
        Ok(token) => reply_with_headers(
            200,
            json!({"ok":true,"token":token,"impact":impact}),
            &[("Cache-Control", "no-store")],
        ),
        Err((status, message)) => reply_with_headers(
            status,
            json!({"ok":false,"error":message}),
            &[("Cache-Control", "no-store")],
        ),
    }
}

fn submit_restore(RouteInput { database, body, .. }: RouteInput<'_>) -> HttpResponse {
    if super::auth_routes::demo_mode() {
        return super::reply(403, json!({"ok":false}));
    }
    let payload: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => return failure(400, "JSON no válido."),
    };
    let token = payload
        .get("token")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if payload.get("confirmation").and_then(Value::as_str) != Some("RESTAURAR")
        || token.len() != 32
        || !token.bytes().all(|byte| byte.is_ascii_alphanumeric())
    {
        return failure(400, "Confirma escribiendo RESTAURAR.");
    }
    let base = base_dir(database);
    let recovery = base.join("data/recovery");
    let staged = recovery.join("staged");
    let archive = staged.join(format!("{token}.zip"));
    match fs::symlink_metadata(&archive) {
        Ok(metadata) if !metadata.file_type().is_symlink() && metadata.is_file() => (),
        _ => {
            return failure(400, "La previsualización ya no está disponible.");
        }
    };
    if modified_at(&archive).is_some_and(|modified| {
        Utc::now()
            .signed_duration_since(modified)
            .to_std()
            .is_ok_and(|age| age > STAGED_TTL)
    }) {
        let _ = fs::remove_file(&archive);
        return failure(
            400,
            "La previsualización caducó; vuelve a validar la copia.",
        );
    }
    match publish_restore_request(&recovery, &staged, &archive) {
        Ok(()) => reply_with_headers(
            200,
            json!({"ok":true,"message":"Restauración solicitada; la aplicación se reiniciará."}),
            &[("Cache-Control", "no-store")],
        ),
        Err((409, message)) => failure(409, message),
        Err((400, message)) => failure(400, message),
        Err(_) => failure(503, "No se pudo enviar la solicitud de restauración."),
    }
}

fn missing_archive() -> HttpResponse {
    failure(400, "Selecciona una copia ZIP de hasta 2 GB.")
}

fn preview_storage_error() -> HttpResponse {
    failure(
        503,
        "No se pudo guardar la previsualización. Libera espacio e inténtalo de nuevo.",
    )
}

fn open_backup_zip<R: Read + Seek>(reader: R) -> Result<zip::ZipArchive<R>, &'static str> {
    open_validated_zip(reader, Some(MAX_BACKUP_ENTRIES)).map_err(|error| match error {
        ZipDirectoryError::TooManyEntries => "La copia supera los límites de seguridad permitidos.",
        ZipDirectoryError::DuplicateNames => "La copia contiene nombres de archivo duplicados.",
        ZipDirectoryError::Invalid(_) => "El archivo no es una copia ZIP válida.",
    })
}

fn inspect_archive(
    upload: &mut File,
    size: u64,
) -> Result<(zip::ZipArchive<&mut File>, Value), String> {
    if !(1..=MAX_ARCHIVE_BYTES).contains(&size) {
        return Err("Selecciona una copia ZIP de hasta 2 GB.".into());
    }
    let mut archive = open_backup_zip(upload)?;
    let mut names = Vec::with_capacity(archive.len());
    let (mut total_size, mut compressed_size) = (0u64, 0u64);
    for index in 0..archive.len() {
        let file = archive
            .by_index(index)
            .map_err(|_| "El archivo no es una copia ZIP válida.".to_owned())?;
        let name = file
            .name()
            .map_err(|_| "El archivo no es una copia ZIP válida.")?;
        let value = name.strip_suffix('/').unwrap_or(name.as_ref());
        if name.contains('\\')
            || value.starts_with('/')
            || value.split('/').any(|part| part == "..")
            || value.split('/').any(|part| part.is_empty() || part == ".")
        {
            return Err("La copia contiene rutas inseguras.".into());
        }
        if !matches!(value, "db.sqlite3" | "manifest.json" | "media")
            && !value.starts_with("media/")
        {
            return Err(format!(
                "La copia contiene una entrada no reconocida: {name}"
            ));
        }
        if let Some(mode) = file.unix_mode()
            && mode & 0o170000 == 0o120000
        {
            return Err("La copia contiene enlaces simbólicos no permitidos.".into());
        }
        if file.encrypted() {
            return Err(
                "La copia está cifrada; las copias compatibles no admiten cifrado ZIP.".into(),
            );
        }
        if !matches!(
            file.compression(),
            zip::CompressionMethod::Stored | zip::CompressionMethod::Deflated
        ) {
            return Err("La copia usa un método de compresión no compatible.".into());
        }
        total_size = total_size.saturating_add(file.size());
        compressed_size = compressed_size.saturating_add(file.compressed_size());
        names.push(value.to_owned());
    }
    if total_size > MAX_EXPANDED_BYTES
        || (compressed_size > 0 && total_size > compressed_size.saturating_mul(200))
    {
        return Err("La copia supera los límites de seguridad permitidos.".into());
    }
    if names.iter().collect::<std::collections::HashSet<_>>().len() != names.len() {
        return Err("La copia contiene nombres de archivo duplicados.".into());
    }
    if !names.iter().any(|name| name == "db.sqlite3") {
        return Err("La copia debe contener db.sqlite3.".into());
    }
    if names.iter().any(|name| name == "manifest.json") {
        let manifest = archive
            .by_name("manifest.json")
            .map_err(|_| "El manifest de la copia no es válido.".to_owned())?;
        let declared = manifest.size();
        if declared > MAX_MANIFEST_BYTES {
            return Err("El manifest de la copia supera el tamaño permitido.".into());
        }
        let mut raw = Vec::new();
        copy_declared_size(manifest, &mut raw, declared)
            .map_err(|_| "El manifest de la copia no es válido.".to_owned())?;
        let value: Value = serde_json::from_slice(&raw)
            .map_err(|_| "El manifest de la copia no es válido.".to_owned())?;
        if !value.is_object() {
            return Err("El manifest de la copia no es válido.".into());
        }
        let encrypted = value.get("encrypted").and_then(Value::as_bool);
        if encrypted == Some(true) && cents_storage::key_path().is_none() {
            return Err("Esta copia cifrada requiere la clave original de Cents.".into());
        }
        if encrypted == Some(false) && cents_storage::key_path().is_some() {
            return Err(
                "Restaura la copia sin cifrar en una instalación aislada antes de migrar.".into(),
            );
        }
        if value.get("format").and_then(Value::as_str) != Some(backup_rust::BACKUP_FORMAT)
            || value.get("version").and_then(Value::as_u64)
                != Some(backup_rust::BACKUP_VERSION as u64)
        {
            return Err("La versión de la copia no es compatible con Cents.".into());
        }
    }
    let database_archive = archive
        .by_name("db.sqlite3")
        .map_err(|_| "La copia debe contener db.sqlite3.".to_owned())?;
    let declared = database_archive.size();
    let mut temporary = tempfile::NamedTempFile::new()
        .map_err(|_| "No se pudo inspeccionar la copia.".to_owned())?;
    const BAD_DATABASE: &str = "La base de datos de la copia está dañada o no es SQLite válido.";
    copy_declared_size(database_archive, &mut temporary, declared).map_err(|_| BAD_DATABASE)?;
    let connection =
        cents_storage::open_with_flags(temporary.path(), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|_| BAD_DATABASE)?;
    backend_rust::restore::verify(&connection)?;
    backup_rust::verify_archive_media(&connection, &mut archive)
        .map_err(|_| "Restauración incompleta. Falta un adjunto o no se puede leer.".to_owned())?;
    let impact = json!({"files":names.len(),"media_files":names.iter().filter(|name| name.starts_with("media/")).count(),"size":size});
    Ok((archive, impact))
}

pub fn restore_csv_pilot(
    archive_path: &Path,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let base = env::var_os("APP_BASE_DIR")
        .map(PathBuf::from)
        .unwrap_or(env::current_dir()?);
    let data = base.join("data");
    let database = data.join("db.sqlite3");
    let media = data.join("media");
    for (variable, expected) in [("DATABASE_PATH", &database), ("MEDIA_ROOT", &media)] {
        if env::var_os(variable).is_some_and(|path| Path::new(&path) != expected) {
            return Err("La restauración requiere el layout de datos estándar.".into());
        }
    }
    if !data.is_dir()
        || data.canonicalize()? != base.canonicalize()?.join("data")
        || fs::read_dir(&data)?.next().is_some()
    {
        return Err("La restauración requiere un directorio de datos nuevo y vacío.".into());
    }
    let lock = data.join(".csv-restore");
    create_private_dir(&lock)?;
    let result = (|| -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let mut file = File::open(archive_path)?;
        let size = file.metadata()?.len();
        let (mut archive, _) = inspect_archive(&mut file, size)?;
        let stage = tempfile::tempdir_in(&lock)?;
        let staged = stage.path().join("data");
        create_private_dir(&staged)?;
        archive.extract(&staged)?;
        fs::create_dir_all(staged.join("media"))?;
        let status = Command::new("backend-rust")
            .arg("verify_restore_database")
            .env("APP_BASE_DIR", stage.path())
            .env("DATABASE_PATH", staged.join("db.sqlite3"))
            .env("MEDIA_ROOT", staged.join("media"))
            .status()?;
        if !status.success() {
            return Err("El esquema financiero de la copia no es compatible.".into());
        }
        for entry in fs::read_dir(&data)? {
            if entry?.path() != lock {
                return Err("El directorio de datos ha cambiado durante la restauración.".into());
            }
        }
        fs::rename(staged.join("media"), &media)?;
        if let Err(error) = fs::rename(staged.join("db.sqlite3"), &database) {
            fs::rename(&media, staged.join("media"))?;
            return Err(error.into());
        }
        Ok(())
    })();
    let cleanup = fs::remove_dir(&lock);
    result?;
    cleanup?;
    println!("Copia restaurada en un directorio de datos nuevo.");
    Ok(())
}

fn copy_declared_size(mut input: impl Read, output: &mut impl Write, size: u64) -> io::Result<()> {
    if io::copy(&mut (&mut input).take(size), output)? != size || input.read(&mut [0])? != 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "ZIP entry size mismatch",
        ));
    }
    Ok(())
}

fn stage_archive(
    base: &Path,
    staged: &Path,
    upload: &mut File,
    size: u64,
) -> Result<String, (u16, String)> {
    if operation_lock_status(base).ok().flatten().is_some() {
        return Err((
            503,
            "La aplicación está en mantenimiento; inténtalo de nuevo.".into(),
        ));
    }
    prune_expired(staged);
    let existing = staged_bytes(staged);
    if !within_stage_quota(existing, size, MAX_STAGED_BYTES) {
        return Err((507, "El espacio de previsualizaciones está lleno. Espera a que caduquen o completa la restauración pendiente.".into()));
    }
    let token: String = rand::rng()
        .sample_iter(&Alphanumeric)
        .take(32)
        .map(char::from)
        .collect();
    let partial = staged.join(format!("{token}.part"));
    let destination = staged.join(format!("{token}.zip"));
    let storage_error = || {
        (
            503,
            "No se pudo guardar la previsualización. Libera espacio e inténtalo de nuevo.".into(),
        )
    };
    let mut output = create_private_file(&partial).map_err(|_| storage_error())?;
    let written = upload
        .rewind()
        .and_then(|_| copy_declared_size(upload, &mut output, size))
        .and_then(|_| output.sync_all());
    drop(output);
    if written.is_err()
        || operation_lock_status(base).ok().flatten().is_some()
        || fs::rename(&partial, &destination).is_err()
    {
        let _ = fs::remove_file(&partial);
        return Err(storage_error());
    }
    Ok(token)
}

fn prune_expired(staged: &Path) {
    for entry in fs::read_dir(staged).into_iter().flatten().flatten() {
        let path = entry.path();
        if !matches!(
            path.extension().and_then(|extension| extension.to_str()),
            Some("zip" | "part")
        ) {
            continue;
        }
        if let Some(age) = modified_at(&path)
            .and_then(|modified| Utc::now().signed_duration_since(modified).to_std().ok())
            && age > STAGED_TTL
        {
            let _ = fs::remove_file(path);
        }
    }
}

fn staged_bytes(staged: &Path) -> u64 {
    fs::read_dir(staged)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let metadata = fs::symlink_metadata(entry.path()).ok()?;
            (metadata.is_file()
                && !metadata.file_type().is_symlink()
                && matches!(
                    entry.path().extension().and_then(|ext| ext.to_str()),
                    Some("zip" | "part")
                ))
            .then_some(metadata.len())
        })
        .sum()
}

struct FileLock {
    _file: File,
}

impl FileLock {
    fn acquire(path: &Path) -> std::io::Result<Self> {
        if fs::symlink_metadata(path).is_ok_and(|metadata| metadata.file_type().is_symlink()) {
            return Err(std::io::Error::other("quota lock must be a regular file"));
        }
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(path)?;
        file.try_lock()?;
        Ok(Self { _file: file })
    }
}

fn create_private_file(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn create_private_dir(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700).create(path)
    }
    #[cfg(not(unix))]
    {
        fs::DirBuilder::new().create(path)
    }
}

fn within_stage_quota(current: u64, incoming: u64, quota: u64) -> bool {
    current <= quota && incoming <= quota - current
}

fn publish_restore_request(
    recovery: &Path,
    staged: &Path,
    archive: &Path,
) -> Result<(), (u16, String)> {
    let canonical_staged = staged
        .canonicalize()
        .map_err(|_| (400, "La previsualización ya no está disponible.".into()))?;
    let canonical_archive = archive
        .canonicalize()
        .map_err(|_| (400, "La copia previsualizada ya no está disponible.".into()))?;
    if canonical_archive.parent() != Some(canonical_staged.as_path())
        || canonical_archive
            .extension()
            .is_none_or(|ext| !ext.eq_ignore_ascii_case("zip"))
    {
        return Err((
            400,
            "La solicitud debe señalar una copia previsualizada válida.".into(),
        ));
    }
    // A preview token can predate the attachment checks. Revalidate it
    // before acquiring a maintenance lock or requesting a restart.
    let unavailable = |_| {
        (
            400,
            "La copia previsualizada ya no está disponible.".to_owned(),
        )
    };
    let mut file = File::open(&canonical_archive).map_err(unavailable)?;
    let size = file.metadata().map_err(unavailable)?.len();
    inspect_archive(&mut file, size).map_err(|message| (400, message))?;
    let publish_error = || {
        (
            503,
            "No se pudo enviar la solicitud de restauración.".into(),
        )
    };
    let lock = recovery.join("operation.lock");
    create_private_dir(&lock).map_err(|error| {
        if error.kind() == std::io::ErrorKind::AlreadyExists {
            (
                409,
                "La aplicación ya está realizando una operación de mantenimiento.".into(),
            )
        } else {
            publish_error()
        }
    })?;
    let part = recovery.join("restore-request.part");
    let mut owns_part = false;
    let result = (|| -> Result<(), (u16, String)> {
        let mut marker =
            create_private_file(&lock.join("operation.json")).map_err(|_| publish_error())?;
        marker
            .write_all(
                r#"{"operation":"restore_request","message":"La restauración está pendiente."}"#
                    .as_bytes(),
            )
            .and_then(|_| marker.sync_all())
            .map_err(|_| publish_error())?;
        let request = recovery.join("restore-request.json");
        if request.exists() {
            return Err((409, "Ya hay una restauración pendiente.".into()));
        }
        let mut output = create_private_file(&part).map_err(|_| publish_error())?;
        owns_part = true;
        let name = canonical_archive
            .file_name()
            .unwrap_or_default()
            .to_string_lossy();
        let payload =
            serde_json::to_vec(&json!({"archive":format!("/data/recovery/staged/{name}")}))
                .map_err(|_| publish_error())?;
        output
            .write_all(&payload)
            .and_then(|_| output.sync_all())
            .map_err(|_| publish_error())?;
        if request.exists() {
            return Err((409, "Ya hay una restauración pendiente.".into()));
        }
        fs::rename(&part, request).map_err(|_| publish_error())
    })();
    if result.is_err() && owns_part {
        let _ = fs::remove_file(part);
    }
    let _ = fs::remove_file(lock.join("operation.json"));
    let _ = fs::remove_dir(lock);
    result
}

pub(super) fn base_dir(database: &Path) -> PathBuf {
    env::var_os("APP_BASE_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            database.parent().map(|directory| {
                if directory.file_name().is_some_and(|name| name == "data") {
                    directory.parent().unwrap_or(directory).to_path_buf()
                } else {
                    directory.to_path_buf()
                }
            })
        })
        .unwrap_or_else(|| PathBuf::from("."))
}

fn backup_destination(base: &Path) -> PathBuf {
    env::var_os("BACKUP_DESTINATION")
        .map(PathBuf::from)
        .unwrap_or_else(|| base.join("backups"))
}

fn read_operation_lock(recovery: &Path) -> Option<(String, String)> {
    let unknown = || {
        Some((
            "unknown".into(),
            "La aplicación está en mantenimiento.".into(),
        ))
    };
    let lock = recovery.join("operation.lock");
    let metadata = match fs::symlink_metadata(&lock) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
        Err(_) => return unknown(),
    };
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return unknown();
    }
    let marker = fs::read(lock.join("operation.json"));
    let value = marker
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    match (
        value
            .as_ref()
            .and_then(|value| value.get("operation"))
            .and_then(Value::as_str),
        value
            .as_ref()
            .and_then(|value| value.get("message"))
            .and_then(Value::as_str),
    ) {
        (Some(operation @ ("backend_release" | "restore" | "restore_request")), Some(message)) => {
            Some((operation.to_owned(), message.to_owned()))
        }
        _ => unknown(),
    }
}

fn latest_backup(directory: &Path) -> Option<Value> {
    let mut archives = Vec::new();
    collect_archives(directory, &mut archives);
    let archive = archives.iter().max_by_key(|path| {
        fs::metadata(path)
            .and_then(|metadata| metadata.modified())
            .ok()
    })?;
    let metadata = fs::metadata(archive).ok()?;
    let modified = metadata.modified().ok()?;
    Some(json!({
        "name":archive.file_name()?.to_string_lossy(),
        "created_at":django_datetime(modified)?.with_timezone(&backend_rust::ledger::calendar::zone()).to_rfc3339(),
        "size":metadata.len(),
    }))
}

fn collect_archives(directory: &Path, output: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if metadata.file_type().is_symlink() {
            continue;
        }
        if metadata.is_dir() {
            collect_archives(&path, output);
        } else if metadata.is_file()
            && path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
        {
            output.push(path);
        }
    }
}

fn scheduled_backup_status(base: &Path, destination: &Path) -> Value {
    let now = Utc::now();
    let scheduler = base.join("data/scheduler");
    let heartbeat = modified_at(&scheduler.join("backup-worker-heartbeat"));
    let failure = modified_at(&scheduler.join("backup-last-failure.stamp"));
    let scheduled = archive_files(&destination.join("scheduled"));
    let success = scheduled.iter().filter_map(|path| modified_at(path)).max();
    let worker = if heartbeat
        .is_some_and(|at| now.signed_duration_since(at) <= chrono::Duration::hours(2))
    {
        "healthy"
    } else {
        "stale"
    };
    let schedule = if failure.is_some_and(|failed| success.is_none_or(|saved| failed > saved)) {
        "failed"
    } else if success.is_none() {
        "missing"
    } else if success.is_some_and(|at| now.signed_duration_since(at) > chrono::Duration::hours(24))
    {
        "stale"
    } else {
        "healthy"
    };
    json!({"worker":worker,"schedule":schedule,"heartbeat_at":heartbeat.map(|at| at.with_timezone(&backend_rust::ledger::calendar::zone()).to_rfc3339()),"last_failure_at":failure.map(|at| at.with_timezone(&backend_rust::ledger::calendar::zone()).to_rfc3339()),"last_success_at":success.map(|at| at.with_timezone(&backend_rust::ledger::calendar::zone()).to_rfc3339())})
}

fn archive_files(directory: &Path) -> Vec<PathBuf> {
    fs::read_dir(directory)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let metadata = fs::symlink_metadata(&path).ok()?;
            (metadata.is_file()
                && !metadata.file_type().is_symlink()
                && path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("zip")))
            .then_some(path)
        })
        .collect()
}

fn modified_at(path: &Path) -> Option<DateTime<Utc>> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return None;
    }
    metadata.modified().ok().and_then(django_datetime)
}

fn django_datetime(value: SystemTime) -> Option<DateTime<Utc>> {
    let round_micros = |duration: Duration| {
        let micros = (u64::from(duration.subsec_nanos()) + 500) / 1_000;
        Duration::new(duration.as_secs(), (micros * 1_000) as u32)
    };
    let rounded = match value.duration_since(UNIX_EPOCH) {
        Ok(duration) => UNIX_EPOCH.checked_add(round_micros(duration))?,
        Err(error) => UNIX_EPOCH.checked_sub(round_micros(error.duration()))?,
    };
    Some(DateTime::<Utc>::from(rounded))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_uses_worker_destination_and_uploaded_media() {
        // Keep environment overrides out of the parallel test process.
        let Some(root) = env::var_os("CENTS_RECOVERY_TEST_ROOT") else {
            for (custom, encrypted) in [(false, false), (true, false), (true, true)] {
                let temp = tempfile::tempdir().unwrap();
                let mut child = Command::new(env::current_exe().unwrap());
                child
                    .args([
                        "recovery_uses_worker_destination_and_uploaded_media",
                        "--nocapture",
                    ])
                    .env_clear()
                    .env("CENTS_RECOVERY_TEST_ROOT", temp.path());
                if encrypted {
                    let key = temp.path().join("storage.key");
                    create_private_file(&key)
                        .unwrap()
                        .write_all(&[7; 64])
                        .unwrap();
                    child.env("CENTS_KEY_FILE", key);
                }
                if custom {
                    child
                        .env("APP_BASE_DIR", temp.path().join("app"))
                        .env("BACKUP_DESTINATION", temp.path().join("archives"))
                        .env("MEDIA_ROOT", temp.path().join("uploads"));
                }
                assert!(child.status().unwrap().success());
            }
            return;
        };
        let root = PathBuf::from(root);
        let database = root.join("ledger.sqlite3");
        let (base, destination, media) = if env::var_os("APP_BASE_DIR").is_some() {
            (
                root.join("app"),
                root.join("archives"),
                root.join("uploads"),
            )
        } else {
            assert_eq!(base_dir(&root.join("data/db.sqlite3")), root);
            (root.clone(), root.join("backups"), root.join("media"))
        };
        fs::create_dir(&media).unwrap();
        let pdf = b"%PDF-1.7 synthetic";
        let stored = cents_storage::encode(cents_storage::MEDIA, pdf).unwrap();
        fs::write(media.join("sample.pdf"), &stored).unwrap();
        let mut db = cents_storage::open(&database).unwrap();
        ledger_sqlite_migrations::migrate(&mut db).unwrap();
        db.execute_batch(
            "INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
             VALUES(1,'Test','checking',0,1,'#3478F6','2026-01-01');
             INSERT INTO ledger_transaction(id,kind,amount,date,description,account_id,notes,source,
                 fingerprint,archived,allocation_revision,created_at,updated_at)
             VALUES(1,'expense',1,'2026-01-01','Test',1,'','manual','',0,0,'2026-01-01','2026-01-01');
             INSERT INTO ledger_attachment(transaction_id,file,original_name,content_type,uploaded_at)
             VALUES(1,'sample.pdf','sample.pdf','application/pdf','2026-01-01');"
        ).unwrap();
        let context = crate::server::RequestContext {
            authenticated_user: Some(crate::server::AuthenticatedIdentity {
                user_id: 1,
                username: "test".into(),
                expires_at: String::new(),
            }),
            csrf_form_token: String::new(),
            csrf_cookie_token: String::new(),
            csrf_cookie_needs_set: false,
        };
        let mut call = |handler: crate::server::RegisteredHandler| {
            let response = handler(RouteInput {
                request: &mut tiny_http::TestRequest::new().into(),
                query: "",
                connection: &mut db,
                database: &database,
                body: &[],
                context: &context,
                params: &Default::default(),
            });
            assert_eq!(response.status_code().0, 200);
            response.into_reader()
        };
        if cents_storage::key_path().is_some() {
            let mut downloaded = Vec::new();
            call(download_backup).read_to_end(&mut downloaded).unwrap();
            let mut zip = zip::ZipArchive::new(io::Cursor::new(downloaded)).unwrap();
            assert_eq!(zip.len(), 3);
            let mut received = Vec::new();
            zip.by_name("media/sample.pdf")
                .unwrap()
                .read_to_end(&mut received)
                .unwrap();
            assert_eq!(received, stored);
            assert_ne!(received, pdf);
            assert!(!destination.exists());
            fs::write(media.join("stray"), b"plain").unwrap();
            let archive = root.join("unexpected.zip");
            backup_rust::create_archive(&archive, &database, &media, "manual", "now").unwrap();
            assert!(checked_download(&archive).is_err());
            return;
        }
        assert!(!can_download(&context));
        let worker = BackupConfig {
            base_dir: base.clone(),
            destination: destination.clone(),
            database_path: database.clone(),
            media_root: media,
        };
        let now = DateTime::parse_from_rfc3339("2026-01-02T10:00:00Z")
            .unwrap()
            .with_timezone(&backend_rust::ledger::calendar::zone());
        let daily = create_backup(&worker, "scheduled", now)
            .unwrap()
            .daily_archive;
        File::open(daily)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(60))
            .unwrap();
        let before: Value = serde_json::from_reader(call(recovery_status)).unwrap();
        assert_eq!(before["latest_backup"]["name"], "daily-2026-01-02.zip");
        assert_eq!(before["backup_status"]["schedule"], "healthy");
        let after: Value = serde_json::from_reader(call(create_manual_backup)).unwrap();
        assert_eq!(after["backup_status"], before["backup_status"]);
        assert_eq!(
            after,
            serde_json::from_reader::<_, Value>(call(recovery_status)).unwrap()
        );
        let lock = base.join("data/recovery/operation.lock");
        let mut status = || {
            serde_json::from_reader::<_, Value>(call(recovery_status)).unwrap()["restore"]["status"]
                .clone()
        };
        assert_eq!(status(), Value::Null);
        let unknown = json!({"status":"failed","message":"La aplicación está en mantenimiento."});
        fs::write(&lock, "invalid").unwrap();
        assert_eq!(status(), unknown);
        fs::remove_file(&lock).unwrap();
        fs::create_dir(&lock).unwrap();
        let marker = lock.join("operation.json");
        fs::write(&marker, "{").unwrap();
        assert_eq!(status(), unknown);
        fs::write(
            &marker,
            r#"{"operation":"restore_request","message":"pending"}"#,
        )
        .unwrap();
        assert_eq!(status(), json!({"status":"staged","message":"pending"}));
        fs::remove_file(&marker).unwrap();
        fs::remove_dir(&lock).unwrap();
        let manual = destination
            .join("manual")
            .join(after["latest_backup"]["name"].as_str().unwrap());
        let mut portable = Vec::new();
        call(export_portable).read_to_end(&mut portable).unwrap();
        for bytes in [fs::read(manual).unwrap(), portable] {
            let mut archive = zip::ZipArchive::new(io::Cursor::new(bytes)).unwrap();
            let mut content = Vec::new();
            archive
                .by_name("media/sample.pdf")
                .unwrap()
                .read_to_end(&mut content)
                .unwrap();
            assert_eq!(content, pdf);
        }
    }

    #[test]
    fn schedule_fails_only_for_newer_failure_or_missing_success() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path();
        let destination = base.join("copies");
        let status = || scheduled_backup_status(base, &destination)["schedule"].clone();
        assert_eq!(status(), "missing");
        let scheduler = base.join("data/scheduler");
        fs::create_dir_all(&scheduler).unwrap();
        let failure = File::create(scheduler.join("backup-last-failure.stamp")).unwrap();
        assert_eq!(status(), "failed");
        fs::create_dir_all(destination.join("scheduled")).unwrap();
        let success = File::create(destination.join("scheduled/daily.zip")).unwrap();
        let now = SystemTime::now();
        success.set_modified(now).unwrap();
        let hour = Duration::from_secs(3600);
        for (when, expected) in [
            (now - hour, "healthy"),
            (now, "healthy"),
            (now + hour, "failed"),
        ] {
            failure.set_modified(when).unwrap();
            assert_eq!(status(), expected);
        }
        success.set_modified(now - 25 * hour).unwrap();
        failure.set_modified(now - 25 * hour).unwrap();
        assert_eq!(status(), "stale");
    }

    #[test]
    fn staging_and_publication_clean_up_only_owned_partials() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path();
        let recovery = base.join("data/recovery");
        let staged = recovery.join("staged");
        fs::create_dir_all(&staged).unwrap();
        let database = base.join("db.sqlite3");
        ledger_sqlite_migrations::migrate_path(&database).unwrap();
        let archive = base.join("backup.zip");
        backup_rust::create_archive(&archive, &database, &base.join("media"), "manual", "")
            .unwrap();
        let mut upload = File::open(archive).unwrap();
        let size = upload.metadata().unwrap().len();
        assert_eq!(
            stage_archive(base, &staged, &mut upload, size + 1)
                .unwrap_err()
                .0,
            503
        );
        assert!(fs::read_dir(&staged).unwrap().next().is_none());
        let token = stage_archive(base, &staged, &mut upload, size).unwrap();
        let path = staged.join(format!("{token}.zip"));
        let publish = || publish_restore_request(&recovery, &staged, &path);
        let part = recovery.join("restore-request.part");
        let request = recovery.join("restore-request.json");
        fs::write(&part, b"preserve").unwrap();
        assert_eq!(publish().unwrap_err().0, 503);
        assert_eq!(fs::read(&part).unwrap(), b"preserve");
        assert!(!request.exists());
        fs::remove_file(&part).unwrap();
        publish().unwrap();
        let payload: Value = serde_json::from_slice(&fs::read(&request).unwrap()).unwrap();
        assert_eq!(
            payload["archive"],
            format!("/data/recovery/staged/{token}.zip")
        );
        assert_eq!(publish().unwrap_err().0, 409);
        assert!(!part.exists() && !recovery.join("operation.lock").exists());
    }

    #[test]
    fn multipart_reader_preserves_binary_data_between_other_fields() {
        let boundary =
            crate::server::multipart::boundary(r#"multipart/form-data; boundary="backup""#)
                .unwrap();
        let mut body = b"--backup\r\nContent-Disposition: form-data; name=note\r\n\r\nfirst\r\n--backup\r\nContent-Disposition: form-data; filename=\"receipts; 2026.zip\"; name=\"archive\"\r\n\r\n".to_vec();
        let mut expected = vec![0; 32 * 1024 - 1];
        expected.extend_from_slice(b"\r\n--backup-note\r\nsome archive bytes\r\n");
        body.extend_from_slice(&expected);
        body.extend_from_slice(b"\r\n--backup\r\nContent-Disposition: form-data; name=note\r\n\r\nlast\r\n--backup--\r\n");

        let mut upload = tempfile::tempfile().unwrap();
        let result = read_archive(body.as_slice(), &boundary, &mut upload).unwrap();
        assert_eq!(result, Some(expected.len() as u64));
        upload.rewind().unwrap();
        let mut read_back = Vec::new();
        upload.read_to_end(&mut read_back).unwrap();
        assert_eq!(read_back, expected);

        let mut upload = tempfile::tempfile().unwrap();
        let incomplete = &body[..body.len() - b"--backup--\r\n".len()];
        assert_eq!(
            read_archive(incomplete, &boundary, &mut upload).unwrap(),
            None
        );
    }

    #[test]
    fn declared_zip_size_limits_bytes_written_and_requires_eof() {
        let mut output = Vec::new();
        assert!(copy_declared_size(b"test".as_slice(), &mut output, 3).is_err());
        assert_eq!(output, b"tes");
        assert!(copy_declared_size(b"t".as_slice(), &mut io::sink(), 2).is_err());
        assert!(copy_declared_size(b"t".as_slice(), &mut io::sink(), 1).is_ok());
    }

    #[test]
    fn confirmation_and_preview_reject_the_same_incompatible_snapshot() {
        let recovery = tempfile::tempdir().unwrap();
        let staged = recovery.path().join("staged");
        fs::create_dir(&staged).unwrap();
        let path = staged.join("old-token.zip");
        let database = recovery.path().join("snapshot");
        ledger_sqlite_migrations::migrate_path(&database).unwrap();
        cents_storage::open(&database)
            .unwrap()
            .execute_batch("CREATE TABLE cents_write_receipt(key TEXT)")
            .unwrap();
        backup_rust::create_archive(
            &path,
            &database,
            &recovery.path().join("media"),
            "manual",
            "",
        )
        .unwrap();
        let mut input = File::open(&path).unwrap();
        let size = input.metadata().unwrap().len();
        let error = inspect_archive(&mut input, size).unwrap_err();
        assert!(error.contains("cents_write_receipt"), "{error}");
        assert_eq!(
            publish_restore_request(recovery.path(), &staged, &path),
            Err((400, error))
        );
        assert!(!recovery.path().join("operation.lock").exists());
        assert!(!recovery.path().join("restore-request.json").exists());
    }

    #[test]
    fn incomplete_preview_cannot_request_a_restore_or_start_maintenance() {
        let recovery = tempfile::tempdir().unwrap();
        let staged = recovery.path().join("staged");
        fs::create_dir(&staged).unwrap();
        let path = staged.join("preview.zip");
        let database = recovery.path().join("snapshot");
        ledger_sqlite_migrations::migrate_path(&database).unwrap();
        cents_storage::open(&database)
            .unwrap()
            .execute_batch(include_str!("../../tests/fixtures/restore-attachment.sql"))
            .unwrap();
        let mut zip = zip::ZipWriter::new(File::create(&path).unwrap());
        zip.start_file(
            "db.sqlite3",
            zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored),
        )
        .unwrap();
        zip.write_all(&fs::read(&database).unwrap()).unwrap();
        drop(zip.finish().unwrap());
        let (code, message) = publish_restore_request(recovery.path(), &staged, &path).unwrap_err();
        assert_eq!(code, 400);
        assert!(message.contains("adjunto"));
        assert!(!recovery.path().join("operation.lock").exists());
        assert!(!recovery.path().join("restore-request.json").exists());
    }

    #[test]
    fn staged_preview_quota_enforces_boundary_without_integer_wraparound() {
        assert!(within_stage_quota(90, 10, 100));
        assert!(!within_stage_quota(91, 10, 100));
        assert!(!within_stage_quota(u64::MAX, 1, u64::MAX));
    }
}
