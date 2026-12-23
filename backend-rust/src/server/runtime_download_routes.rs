use super::http::{self, failure, internal_error, not_found};
use super::{HttpResponse, RouteInput, form_decode};
use crate::server::routing::{READ, Route, api};
use mis_cuentas_excel::{ExportRequest, export_xlsx};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use std::{
    env, fs,
    path::{Component, Path, PathBuf},
};

const XLSX_MIME: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

pub(super) fn media_root(database: &Path) -> PathBuf {
    std::env::var_os("MEDIA_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            database
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .join("media")
        })
}

pub(super) fn admin_static(asset: &str) -> HttpResponse {
    let Some(root) = env::var_os("STATIC_ROOT") else {
        return not_found();
    };
    let Ok(path) = resolve_media_file(&Path::new(&root).join("admin"), asset) else {
        return not_found();
    };
    let content_type = match path.extension().and_then(|extension| extension.to_str()) {
        Some("css") => "text/css",
        Some("js") => "text/javascript",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("gif") => "image/gif",
        Some("ico") => "image/x-icon",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        _ => return not_found(),
    };
    let Ok(bytes) = fs::read(path) else {
        return not_found();
    };
    http::bytes(bytes, content_type)
}

pub(super) fn debug_media(database: &Path, asset: &str) -> HttpResponse {
    let Ok(asset) = percent_encoding::percent_decode_str(asset).decode_utf8() else {
        return not_found();
    };
    let Ok(path) = resolve_media_file(&media_root(database), &asset) else {
        return not_found();
    };
    let Ok(file) = cents_storage::read(cents_storage::MEDIA, path) else {
        return not_found();
    };
    let extension = Path::new(asset.as_ref())
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let content_type = match extension.as_str() {
        "txt" => "text/plain",
        "csv" => "text/csv",
        "pdf" => "application/pdf",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        _ => "application/octet-stream",
    };
    http::bytes(file, content_type)
}

pub(super) const ROUTES: &[Route] = &[
    api("/exportar/excel/", &[("GET", READ, export_excel)]),
    api("/adjuntos/{pk}/", &[("GET", READ, attachment_download)]),
];

fn export_excel(
    RouteInput {
        query, connection, ..
    }: RouteInput<'_>,
) -> HttpResponse {
    // Never silently turn a filtered download into a full-ledger export.
    if query
        .split('&')
        .filter(|part| !part.is_empty())
        .any(|part| {
            let name = part.split_once('=').map_or(part, |(key, _)| key);
            form_decode(name).as_deref() != Some("transaction_ids")
        })
    {
        return failure(400, "Filtro de exportación no admitido.");
    }
    let transaction_ids = selected_transaction_ids(query);
    let transaction = match connection.transaction_with_behavior(TransactionBehavior::Deferred) {
        Ok(transaction) => transaction,
        Err(_) => return internal_error(),
    };
    let bytes = match export_xlsx(&transaction, &ExportRequest { transaction_ids }) {
        Ok(bytes) => bytes,
        Err(error) if matches!(error.code, "INVALID_SELECTION" | "UNAVAILABLE_TRANSACTION") => {
            return failure(400, error.message);
        }
        Err(_) => return internal_error(),
    };
    if transaction.commit().is_err() {
        return internal_error();
    }

    let date = chrono::Utc::now()
        .with_timezone(&backend_rust::ledger::calendar::zone())
        .format("%Y-%m-%d");
    http::download(http::bytes(bytes, XLSX_MIME), &format!("cents-{date}.xlsx"))
}

fn attachment_download(
    RouteInput {
        connection,
        database,
        params,
        ..
    }: RouteInput<'_>,
) -> HttpResponse {
    let Some(id) = params.pk else {
        return not_found();
    };
    let attachment = connection
        .query_row(
            "SELECT file, original_name FROM ledger_attachment WHERE id=?1",
            params![id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional();
    let (stored_path, original_name) = match attachment {
        Ok(Some(attachment)) => attachment,
        Ok(None) => return not_found(),
        Err(_) => return internal_error(),
    };
    let root = media_root(database);
    let file_path = match resolve_media_file(&root, &stored_path) {
        Ok(path) => path,
        Err(MediaPathError::Unsafe) => return bad_file_path(),
        Err(MediaPathError::Unavailable) => return internal_error(),
    };
    let bytes = match cents_storage::read(cents_storage::MEDIA, file_path) {
        Ok(bytes) => bytes,
        Err(_) => return internal_error(),
    };
    let filename = Path::new(&original_name)
        .file_name()
        .map(|name| name.to_string_lossy())
        .unwrap_or_default();
    http::download(http::bytes(bytes, "application/octet-stream"), &filename)
}

fn selected_transaction_ids(query: &str) -> Option<String> {
    let mut selected = None;
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let key = form_decode(key).unwrap_or_else(|| key.replace('+', " "));
        if key == "transaction_ids" {
            selected = Some(form_decode(value).unwrap_or_else(|| value.replace('+', " ")));
        }
    }
    selected
}

#[derive(Debug)]
pub(super) enum MediaPathError {
    Unsafe,
    Unavailable,
}

pub(super) fn resolve_media_file(
    root: &Path,
    stored_path: &str,
) -> Result<std::path::PathBuf, MediaPathError> {
    let relative_path = Path::new(stored_path);
    if relative_path.as_os_str().is_empty()
        || relative_path.is_absolute()
        || relative_path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(MediaPathError::Unsafe);
    }
    let root = root
        .canonicalize()
        .map_err(|_| MediaPathError::Unavailable)?;
    let path = root.join(relative_path);
    let canonical = path
        .canonicalize()
        .map_err(|_| MediaPathError::Unavailable)?;
    if !canonical.starts_with(&root) || !canonical.is_file() {
        return Err(MediaPathError::Unsafe);
    }
    Ok(canonical)
}

fn bad_file_path() -> HttpResponse {
    super::raw_html(400, "<h1>Bad Request</h1>")
}

#[cfg(test)]
mod tests {
    use super::{
        MediaPathError, http::attachment_disposition, resolve_media_file, selected_transaction_ids,
    };
    use std::{
        fs,
        path::PathBuf,
        sync::atomic::{AtomicU64, Ordering},
    };

    static NEXT: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn export_query_values_follow_django_get_and_decode_rules() {
        assert_eq!(selected_transaction_ids(""), None);
        assert_eq!(
            selected_transaction_ids("transaction_ids=1%2C2&transaction_ids=3"),
            Some("3".into())
        );
        assert_eq!(
            selected_transaction_ids("transaction_ids=1%2C+2"),
            Some("1, 2".into())
        );
        assert_eq!(
            selected_transaction_ids("transaction_ids=%ZZ"),
            Some("%ZZ".into())
        );
    }

    #[test]
    fn attachment_filename_and_path_are_safe() {
        assert_eq!(
            attachment_disposition("receipt.pdf"),
            "attachment; filename=\"receipt.pdf\""
        );
        assert_eq!(
            attachment_disposition("ticket café.pdf"),
            "attachment; filename*=utf-8''ticket%20caf%C3%A9.pdf"
        );
        let root = std::env::temp_dir().join(format!(
            "runtime-downloads-path-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("receipt.pdf"), b"synthetic bytes").unwrap();
        assert_eq!(
            resolve_media_file(&root, "receipt.pdf").unwrap(),
            root.join("receipt.pdf").canonicalize().unwrap()
        );
        assert!(matches!(
            resolve_media_file(&root, "../escape"),
            Err(MediaPathError::Unsafe)
        ));
        let _ = fs::remove_dir_all(&root);
        let _ = PathBuf::from("unused");
    }
}
