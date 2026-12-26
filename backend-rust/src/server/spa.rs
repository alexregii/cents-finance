//! Static SPA serving when APP_STATIC_DIR is configured.
use super::http::{self, HttpResponse, header};
use std::{
    env, fs,
    path::{Component, Path, PathBuf},
};

const IMMUTABLE_CACHE: &str = "public, max-age=31536000, immutable";
const NO_STORE_SW_CACHE: &str = "no-cache, no-store, must-revalidate";
const REVALIDATE_CACHE: &str = "no-cache";
const STATIC_CACHE: &str = "public, max-age=3600";

const RESERVED_ROOTS: &[&str] = &[
    "api", "admin", "bancos", "adjuntos", "exportar", "media", "static", "health",
];

pub(super) fn static_dir() -> Option<PathBuf> {
    env::var_os("APP_STATIC_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

pub(super) fn is_reserved_backend_path(path: &str) -> bool {
    let first = path
        .strip_prefix('/')
        .and_then(|rest| rest.split('/').next())
        .unwrap_or_default();
    RESERVED_ROOTS.contains(&first)
}

pub(super) fn serve(method: &str, request_path: &str, root: &Path) -> Option<HttpResponse> {
    if !matches!(method, "GET" | "HEAD") || is_reserved_backend_path(request_path) {
        return None;
    }
    let Ok(canonical_root) = root.canonicalize() else {
        return Some(http::not_found());
    };
    if !canonical_root.is_dir() {
        return Some(http::not_found());
    }

    let Some(relative) = sanitize_request_path(request_path) else {
        return Some(http::not_found());
    };

    if relative
        .components()
        .next()
        .and_then(|component| component.as_os_str().to_str())
        .is_some_and(|first| RESERVED_ROOTS.contains(&first))
    {
        return None;
    }

    if relative.as_os_str().is_empty() {
        return Some(serve_index(&canonical_root));
    }

    if relative == Path::new("manifest.webmanifest")
        || relative == Path::new("manifest.es.webmanifest")
        || relative == Path::new("manifest.fr.webmanifest")
        || relative == Path::new("manifest.de.webmanifest")
    {
        return Some(serve_exact(
            &canonical_root,
            &relative,
            Some("application/manifest+json"),
            REVALIDATE_CACHE,
        ));
    }
    if relative == Path::new("sw.js") {
        return Some(serve_exact(
            &canonical_root,
            Path::new("sw.js"),
            Some("text/javascript; charset=utf-8"),
            NO_STORE_SW_CACHE,
        ));
    }
    if relative.starts_with("assets") {
        return Some(serve_exact(
            &canonical_root,
            &relative,
            None,
            IMMUTABLE_CACHE,
        ));
    }

    let candidate = canonical_root.join(&relative);
    if candidate.symlink_metadata().is_ok() {
        let Ok(canonical) = candidate.canonicalize() else {
            return Some(http::not_found());
        };
        if !canonical.starts_with(&canonical_root) {
            return Some(http::not_found());
        }
        if canonical.is_file() {
            return Some(serve_canonical_file(&canonical, None));
        }
    }

    // Never return index.html for missing file-like URLs (with an extension).
    if has_file_extension(&relative) {
        return Some(http::not_found());
    }
    Some(serve_index(&canonical_root))
}

fn sanitize_request_path(request_path: &str) -> Option<PathBuf> {
    let raw = request_path.strip_prefix('/')?;
    if raw.starts_with('/')
        || raw
            .bytes()
            .any(|byte| byte == 0 || byte == b'\\' || byte < 0x20 || byte == 0x7f)
    {
        return None;
    }
    if raw.split('/').any(|segment| segment.starts_with('.')) {
        return None;
    }
    let decoded = percent_encoding::percent_decode_str(raw)
        .decode_utf8()
        .ok()?;
    if decoded
        .bytes()
        .any(|byte| byte == 0 || byte == b'\\' || byte < 0x20 || byte == 0x7f)
    {
        return None;
    }
    let mut cleaned = PathBuf::new();
    for segment in decoded.split('/') {
        if segment.is_empty() {
            continue;
        }
        if segment.starts_with('.') {
            return None;
        }
        cleaned.push(segment);
    }
    if cleaned
        .components()
        .any(|component| !matches!(component, Component::Normal(_)))
    {
        return None;
    }
    Some(cleaned)
}

fn has_file_extension(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.contains('.'))
}

fn serve_index(canonical_root: &Path) -> HttpResponse {
    serve_exact(
        canonical_root,
        Path::new("index.html"),
        Some("text/html; charset=utf-8"),
        REVALIDATE_CACHE,
    )
}

fn serve_exact(
    canonical_root: &Path,
    relative: &Path,
    content_type: Option<&str>,
    cache_control: &str,
) -> HttpResponse {
    let Ok(canonical) = canonical_root.join(relative).canonicalize() else {
        return http::not_found();
    };
    if !canonical.starts_with(canonical_root) || !canonical.is_file() {
        return http::not_found();
    }
    match content_type {
        Some(content_type) => build_file_response(&canonical, content_type, cache_control),
        None => serve_canonical_file(&canonical, Some(cache_control)),
    }
}

fn serve_canonical_file(canonical: &Path, cache_override: Option<&str>) -> HttpResponse {
    let Some(content_type) = allowed_content_type(canonical) else {
        return http::not_found();
    };
    let cache_control = cache_override.unwrap_or(if content_type.starts_with("text/html") {
        REVALIDATE_CACHE
    } else {
        STATIC_CACHE
    });
    build_file_response(canonical, content_type, cache_control)
}

fn build_file_response(canonical: &Path, content_type: &str, cache_control: &str) -> HttpResponse {
    let Ok(bytes) = fs::read(canonical) else {
        return http::not_found();
    };
    // tiny_http omits the HEAD body after computing the response headers.
    http::bytes(bytes, content_type).with_header(header("Cache-Control", cache_control))
}

fn allowed_content_type(path: &Path) -> Option<&'static str> {
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())?
        .to_ascii_lowercase();
    match extension.as_str() {
        "html" => Some("text/html; charset=utf-8"),
        "js" | "mjs" => Some("text/javascript; charset=utf-8"),
        "css" => Some("text/css; charset=utf-8"),
        "webmanifest" => Some("application/manifest+json"),
        "json" => Some("application/json; charset=utf-8"),
        "svg" => Some("image/svg+xml"),
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "ico" => Some("image/x-icon"),
        "woff" => Some("font/woff"),
        "woff2" => Some("font/woff2"),
        "wasm" => Some("application/wasm"),
        "txt" => Some("text/plain; charset=utf-8"),
        _ => None,
    }
}

#[test]
fn head_preserves_get_length_for_index_and_assets() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir(root.join("assets")).unwrap();
    fs::write(root.join("index.html"), "<!doctype html><h1>Cents</h1>").unwrap();
    fs::write(root.join("assets/app.js"), "app();").unwrap();
    for (path, len) in [("/", 29), ("/accounts/42", 29), ("/assets/app.js", 6)] {
        for method in ["GET", "HEAD"] {
            let response = serve(method, path, root).unwrap();
            assert_eq!(response.status_code().0, 200);
            assert_eq!(response.data_length(), Some(len), "{method} {path}");
        }
    }
    assert_eq!(
        serve("GET", "/assets/missing", root)
            .unwrap()
            .status_code()
            .0,
        404
    );
}
