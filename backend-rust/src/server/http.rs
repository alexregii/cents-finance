//! Bounded request reads, headers and HTTP responses.
use serde_json::{Value, json};
use std::{borrow::Cow, fs::File, io::Read};
use tiny_http::Response;
pub use tiny_http::ResponseBox as HttpResponse;
pub(super) use tiny_http::{Header, Request};

pub(super) fn read_body(reader: impl Read, limit: usize) -> Option<Vec<u8>> {
    let mut body = Vec::new();
    reader
        .take(limit.saturating_add(1) as u64)
        .read_to_end(&mut body)
        .ok()?;
    (body.len() <= limit).then_some(body)
}

fn is_protected_path(path: &str) -> bool {
    path == "/api"
        || path.starts_with("/api/")
        || path.starts_with("/adjuntos/")
        || path.starts_with("/media/")
        || path == "/exportar/excel/"
}

const CSP_HEADER: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

pub(super) fn request_header<'a>(request: &'a Request, name: &'static str) -> Option<&'a str> {
    request_headers(request, name).next()
}

pub(super) fn request_headers<'a>(
    request: &'a Request,
    name: &'static str,
) -> impl Iterator<Item = &'a str> {
    request
        .headers()
        .iter()
        .filter(move |h| h.field.equiv(name))
        .map(|h| h.value.as_str())
}

// Repeated field lines are equivalent to one comma-separated list. The
// usual single Prefer line can be borrowed directly from the request.
pub(super) fn preferences(request: &Request) -> Option<Cow<'_, str>> {
    let mut values = request_headers(request, "Prefer");
    let mut combined = Cow::Borrowed(values.next()?);
    for value in values {
        combined.to_mut().push(',');
        combined.to_mut().push_str(value);
    }
    Some(combined)
}

pub(super) fn prefers(request: &Request, preference: &str) -> bool {
    preferences(request).is_some_and(|value| value.split(',').any(|item| item.trim() == preference))
}

pub(super) fn header(name: &str, value: impl Into<Vec<u8>> + AsRef<[u8]>) -> Header {
    Header::from_bytes(name, value).expect("valid HTTP header")
}

pub(super) fn apply_response_headers(
    request_path: &str,
    mut response: HttpResponse,
) -> HttpResponse {
    let mut default = |name, value: &str| {
        if !response.headers().iter().any(|h| h.field.equiv(name)) {
            response.add_header(header(name, value));
        }
    };
    if is_protected_path(request_path) {
        default("Cache-Control", "private, no-store");
        default("Vary", "Cookie");
    }
    let referrer_policy = if request_path == super::bank_connect_routes::CALLBACK {
        "no-referrer"
    } else {
        "same-origin"
    };
    default("X-Content-Type-Options", "nosniff");
    default("X-Frame-Options", "DENY");
    default("Referrer-Policy", referrer_policy);
    default("Content-Security-Policy", CSP_HEADER);
    response
}

pub(super) fn bytes(body: impl Into<Vec<u8>>, content_type: &str) -> HttpResponse {
    Response::from_data(body)
        .with_header(header("Content-Type", content_type))
        .boxed()
}

pub(super) fn file(file: File, content_type: &str) -> HttpResponse {
    Response::from_file(file)
        .with_header(header("Content-Type", content_type))
        .boxed()
}

pub(super) fn raw_html(status: u16, body: impl Into<String>) -> HttpResponse {
    bytes(body.into(), "text/html; charset=utf-8").with_status_code(status)
}

pub(super) fn redirect(location: &str) -> HttpResponse {
    raw_html(302, "").with_header(header("Location", location))
}

pub(super) fn api_response(result: backend_rust::json_body::ApiResult) -> HttpResponse {
    use backend_rust::json_body::ErrorPage;
    match result {
        Ok(result) => json_response(result),
        Err(ErrorPage::NotFound) => not_found(),
        Err(ErrorPage::Internal) => internal_error(),
    }
}

pub(super) fn json_response(response: backend_rust::json_body::JsonResponse) -> HttpResponse {
    reply(response.status, response.body)
}

pub(super) fn reply(status: u16, body: Value) -> HttpResponse {
    bytes(body.to_string(), "application/json; charset=utf-8").with_status_code(status)
}

pub(super) fn coded_failure(
    status: u16,
    code: &'static str,
    message: impl AsRef<str>,
) -> HttpResponse {
    reply(
        status,
        json!({"ok":false,"code":code,"error":message.as_ref()}),
    )
}

pub(super) fn failure(status: u16, message: impl AsRef<str>) -> HttpResponse {
    reply(status, json!({"ok":false,"error":message.as_ref()}))
}

pub(super) fn reply_with_headers(
    status: u16,
    body: Value,
    headers: &[(&str, &str)],
) -> HttpResponse {
    let mut response = reply(status, body);
    for &(k, v) in headers {
        response.add_header(header(k, v));
    }
    response
}

pub(super) fn download(response: HttpResponse, filename: &str) -> HttpResponse {
    response.with_header(header(
        "Content-Disposition",
        attachment_disposition(filename),
    ))
}

pub(super) fn attachment_disposition(filename: &str) -> String {
    if filename.is_empty() {
        return "attachment".into();
    }
    let quotable = filename
        .bytes()
        .all(|byte| byte == b'\t' || byte == b' ' || (0x21..=0x7e).contains(&byte));
    if quotable {
        let escaped = filename.replace('\\', "\\\\").replace('"', "\\\"");
        return format!("attachment; filename=\"{escaped}\"");
    }
    let encoded = backend_rust::query::quote(filename);
    format!("attachment; filename*=utf-8''{encoded}")
}

pub(super) fn not_found() -> HttpResponse {
    raw_html(
        404,
        "\n<!doctype html>\n<html lang=\"en\">\n<head>\n  <title>Not Found</title>\n</head>\n<body>\n  <h1>Not Found</h1><p>The requested resource was not found on this server.</p>\n</body>\n</html>\n",
    )
}

pub(super) fn internal_error() -> HttpResponse {
    raw_html(
        500,
        "\n<!doctype html>\n<html lang=\"en\">\n<head>\n  <title>Server Error (500)</title>\n</head>\n<body>\n  <h1>Server Error (500)</h1><p></p>\n</body>\n</html>\n",
    )
}

#[test]
fn prefer_combines_repeated_fields_and_borrows_a_single_list() {
    let list = r#"return=minimal,include="actions""#;
    let single = tiny_http::TestRequest::new()
        .with_header(header("Prefer", list))
        .into();
    let repeated = tiny_http::TestRequest::new()
        .with_header(header("Prefer", "return=minimal"))
        .with_header(header("pReFeR", r#"include="actions""#))
        .into();
    assert_eq!(preferences(&repeated).as_deref(), Some(list));
    assert!(matches!(preferences(&single), Some(Cow::Borrowed(value)) if value == list));
}
