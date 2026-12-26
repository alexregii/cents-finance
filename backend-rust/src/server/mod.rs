use backend_rust::query::form_decode;
use backend_rust::signed_json::{SignedJson, session_auth_hash};
use backend_rust_auth::{encode_current_password, random_string, verify_password};
use chrono::{DateTime, NaiveDateTime, Utc};
use rand::Rng;
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::{Value, json};
use std::{
    env,
    path::{Path, PathBuf},
};
use subtle::ConstantTimeEq;
mod http;
pub use http::HttpResponse;
use http::{
    Header, Request, failure, header, json_response, raw_html, reply, reply_with_headers,
    request_header,
};
use tiny_http::Server;

pub mod accounts;
mod admin_routes;
mod auth_routes;
mod mcp;
mod passkeys;

mod automation_routes;
mod bank_connect_routes;
mod bank_connection_routes;
mod bank_review_routes;
mod bank_setup;
mod budget_routes;
mod categories;
mod category_routes;
mod csv_import_routes;
pub(crate) mod dashboard_routes;
use backend_rust::{django_form, ledger::category_api_datetime};
mod monthly_close_routes;
mod multipart;
pub mod operator_cli;
mod options_search;
mod planning_routes;
mod rate_limit;
mod recovery_routes;
pub use recovery_routes::restore_csv_pilot;
mod review;
mod review_duplicates;

mod routing;
mod session;
mod spa;
pub use multipart::MAX_MULTIPART_BODY_LIMIT;
use routing::MethodError;
pub use routing::{
    AuthenticatedIdentity, RegisteredHandler, RequestContext, RouteInput, RoutePolicy,
    RouteRegistry,
};
mod runtime_download_routes;
pub mod statistics;
mod transaction_command_routes;
mod transfer_route;

impl MethodError {
    fn response(self, method: &str) -> HttpResponse {
        let allow = match self {
            Self::Json(allow) => {
                return reply_with_headers(
                    405,
                    json!({"detail": format!("Method \"{method}\" not allowed."), "method": method}),
                    &[("Allow", &allow)],
                );
            }
            Self::Html(allow) => allow,
        };
        raw_html(405, "").with_header(header("Allow", allow))
    }
}

impl review::Error {
    fn into_parts(self) -> (u16, String) {
        match self {
            Self::Transfer {
                status, message, ..
            } => (status, message.into()),
            Self::Invalid(message) => (400, message),
            Self::Missing(message) => (404, message),
            Self::Conflict(message) => (409, message),
            Self::Storage(_) => (500, "No se pudo completar la revisión.".to_owned()),
        }
    }
}

const CSRF_CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
use backend_rust::attachments::MAX_BYTES as MAX_ATTACHMENT_BODY_LIMIT;
use backend_rust::json_body::{DEFAULT_LIMIT as DEFAULT_BODY_LIMIT, body_json};
const ROUTE_GROUPS: &[&[routing::Route]] = &[
    auth_routes::ROUTES,
    passkeys::ROUTES,
    mcp::ROUTES,
    bank_setup::ROUTES,
    accounts::ROUTES,
    statistics::ROUTES,
    transfer_route::ROUTES,
    transaction_command_routes::ROUTES,
    automation_routes::ROUTES,
    budget_routes::ROUTES,
    monthly_close_routes::ROUTES,
    runtime_download_routes::ROUTES,
    recovery_routes::ROUTES,
    options_search::ROUTES,
    csv_import_routes::ROUTES,
    planning_routes::ROUTES,
    bank_connect_routes::ROUTES,
    bank_connection_routes::ROUTES,
    bank_review_routes::ROUTES,
    category_routes::ROUTES,
    dashboard_routes::ROUTES,
];

pub fn application_routes() -> Result<RouteRegistry, &'static str> {
    let mut routes = RouteRegistry::default();
    for &group in ROUTE_GROUPS {
        for &route in group {
            routes.add(route)?;
        }
    }
    Ok(routes)
}

const REQUEST_WORKERS: usize = 4;

pub fn serve(
    host: &str,
    port: u16,
    database: PathBuf,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let router = application_routes()?;
    let rate_limiter = rate_limit::AuthRateLimiter::new();
    let server = Server::http(format!("{host}:{port}"))?;
    if port == 0 {
        // Announce the OS-assigned address only after the listener owns it.
        use std::io::Write;
        writeln!(std::io::stdout().lock(), "{}", server.server_addr())?;
    }
    std::thread::scope(|scope| {
        for _ in 0..REQUEST_WORKERS {
            scope.spawn(|| {
                for mut request in server.incoming_requests() {
                    let method = request.method().clone();
                    let url = request.url().to_owned();
                    let (path, query) = url.split_once('?').unwrap_or((&url, ""));
                    let response = dispatch_route(
                        method.as_str(),
                        path,
                        query,
                        &mut request,
                        &database,
                        &router,
                        &rate_limiter,
                    );
                    let response = http::apply_response_headers(path, response);
                    let _ = request.respond(response);
                }
                // tiny_http stops accepting on error but wakes only one receiver.
                server.unblock();
            });
        }
    });
    Ok(())
}

fn standalone() -> bool {
    env::var("CENTS_STANDALONE").as_deref() == Ok("1")
}

fn is_safe(method: &str) -> bool {
    matches!(method, "GET" | "HEAD" | "OPTIONS" | "TRACE")
}

fn buffered_limit(route: &routing::MatchedRoute<'_>, req: &Request) -> usize {
    let limit = route.policy.body_limit;
    // The attachment limit applies to the file, excluding multipart fields and framing.
    if matches!(
        (req.method().as_str(), route.pattern),
        ("POST", "/api/transactions/") | ("PATCH", "/api/transactions/{pk}/")
    ) && multipart::content_type(req).is_some()
    {
        limit + DEFAULT_BODY_LIMIT
    } else {
        limit
    }
}

fn dispatch_route(
    method: &str,
    request_path: &str,
    query: &str,
    req: &mut Request,
    path: &Path,
    router: &RouteRegistry,
    rate_limiter: &rate_limit::AuthRateLimiter,
) -> HttpResponse {
    let unsafe_method = !is_safe(method);
    if (unsafe_method || request_path == bank_connect_routes::CALLBACK) && maintenance(path) {
        return reply_with_headers(
            503,
            json!({"ok":false,"error":"La aplicación está en mantenimiento; inténtalo de nuevo."}),
            &[("Retry-After", "5"), ("Cache-Control", "no-store")],
        );
    }
    if !valid_host(req) {
        return reply_with_headers(
            400,
            json!({"ok":false,"error":"Host no permitido."}),
            &[("Cache-Control", "no-store")],
        );
    }
    if method == "GET"
        && request_path == mcp::SUMMARY
        && let Err(code) = mcp::live_token(req, query)
    {
        return mcp::reject(code);
    }
    // The standalone image has no legacy admin assets, restore daemon or classifier.
    if standalone() {
        if request_path == "/admin" || request_path.starts_with("/admin/") {
            return http::not_found();
        }
        if request_path.starts_with("/api/recovery/restore/")
            || request_path == "/api/settings/automation/"
        {
            return reply(404, json!({"detail":"Not found."}));
        }
    }
    if (method == "POST" || (method == "DELETE" && request_path == passkeys::MANAGE))
        && matches!(
            request_path,
            auth_routes::LOGIN_PATH
                | auth_routes::SETUP_PATH
                | mcp::MANAGE
                | bank_setup::PATH
                | passkeys::MANAGE
                | passkeys::LOGIN
        )
        && let Err(retry_after) = rate_limiter.check(req.remote_addr().copied())
    {
        let retry = retry_after.to_string();
        return reply_with_headers(
            429,
            json!({"ok":false,"code":"rate_limited","error":"Demasiados intentos. Inténtalo de nuevo en unos segundos."}),
            &[("Retry-After", &retry), ("Cache-Control", "no-store")],
        );
    }
    if matches!(method, "GET" | "HEAD")
        && let Some(asset) = request_path.strip_prefix("/static/admin/")
    {
        return runtime_download_routes::admin_static(asset);
    }
    let route = router.resolve(method, request_path);
    if route.is_none()
        && matches!(method, "GET" | "HEAD")
        && let Some(static_root) = spa::static_dir()
        && let Some(response) = spa::serve(method, request_path, &static_root)
    {
        return response;
    }
    let mut body = Vec::new();
    if unsafe_method {
        let buffered = match &route {
            Some(matched) => match matched.body {
                routing::Body::Buffered => Some(buffered_limit(matched, req)),
                routing::Body::StreamForm if urlencoded(req) => Some(DEFAULT_BODY_LIMIT),
                _ => None,
            },
            None if admin_routes::is_attachment_form(request_path) => {
                Some(MAX_ATTACHMENT_BODY_LIMIT + DEFAULT_BODY_LIMIT)
            }
            None => Some(DEFAULT_BODY_LIMIT),
        };
        if let Some(limit) = buffered {
            let Some(bytes) = http::read_body(req.as_reader(), limit) else {
                if limit > MAX_ATTACHMENT_BODY_LIMIT && multipart::content_type(req).is_some() {
                    return failure(400, multipart::INVALID);
                }
                return failure(400, "JSON no válido.");
            };
            body = bytes;
        }
    }
    let mut db = match cents_storage::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        Ok(db) => db,
        Err(_) => {
            return failure(503, "Servicio no disponible.");
        }
    };
    if db.execute_batch("PRAGMA foreign_keys = ON;").is_err() {
        return reply_with_headers(
            503,
            json!({"ok":false,"error":"Servicio no disponible."}),
            &[("Cache-Control", "no-store")],
        );
    }
    let busy_ms = env::var("SQLITE_BUSY_TIMEOUT_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(20_000);
    if db
        .busy_timeout(std::time::Duration::from_millis(busy_ms))
        .is_err()
    {
        return failure(503, "Base de datos ocupada.");
    }
    if backend_rust::ledger::calendar::use_ledger_zone(&db).is_err() {
        return failure(503, "Calendar unavailable.");
    }
    if method == "GET" && request_path == "/health/" {
        return reply(
            200,
            json!({"status":"ok","date": Utc::now().with_timezone(&backend_rust::ledger::calendar::zone()).date_naive().to_string()}),
        );
    }
    if let Some(route) = route {
        let identity = if route.policy.authenticated {
            current_session_identity(&db, req)
        } else {
            None
        };
        if route.policy.authenticated && auth_required() && identity.is_none() {
            return authentication_required();
        }
        if route.policy.csrf
            && unsafe_method
            && let Err(failure) = validate_csrf(req, &body)
        {
            return csrf_rejection(failure);
        }
        if (request_path == bank_connect_routes::CALLBACK
            || request_path == "/api/bank-connect/"
            || request_path.starts_with("/api/bank-connections/"))
            && !bank_sync::personal::permitted(&db)
        {
            return reply(403, json!({"ok":false, "code":"bank_owner"}));
        }
        let handler = match route.handler {
            Ok(handler) => handler,
            Err(error) => return error.response(method),
        };
        let (csrf_cookie_token, csrf_cookie_needs_set) = csrf_context_token(req);
        let context = RequestContext {
            authenticated_user: identity,
            csrf_form_token: mask_token(&csrf_cookie_token),
            csrf_cookie_token,
            csrf_cookie_needs_set,
        };
        return handler(RouteInput {
            request: req,
            query,
            connection: &mut db,
            database: path,
            body: &body,
            context: &context,
            params: &route.params,
        });
    }
    if let Some(asset) = request_path.strip_prefix("/media/") {
        if auth_required() && current_session_identity(&db, req).is_none() {
            return authentication_required();
        }
        if env::var("DJANGO_DEBUG").as_deref() == Ok("1") && matches!(method, "GET" | "HEAD") {
            return runtime_download_routes::debug_media(path, asset);
        }
        return http::not_found();
    }
    if request_path == "/admin" || request_path.starts_with("/admin/") {
        return admin_routes::handle(req, &mut db, path, &body);
    }
    if request_path == "/health/" {
        return MethodError::Json("GET".into()).response(method);
    }
    reply(404, json!({"detail":"Not found."}))
}

fn authentication_required() -> HttpResponse {
    reply_with_headers(
        401,
        json!({"ok":false,"code":"authentication_required","error":"Inicia sesión para acceder a tus datos financieros."}),
        &[("Cache-Control", "no-store")],
    )
}

pub fn with_csrf_cookie(mut response: HttpResponse, context: &RequestContext) -> HttpResponse {
    if context.csrf_cookie_needs_set {
        response.add_header(csrf_cookie(&context.csrf_cookie_token));
    }
    response
}

fn session_cookie_name() -> String {
    env::var("DJANGO_SESSION_COOKIE_NAME").unwrap_or_else(|_| "sessionid".into())
}
fn session_key(req: &Request) -> Option<String> {
    cookie(req, &session_cookie_name())
}
fn login_response(response: HttpResponse, key: &str, csrf: &str, persistent: bool) -> HttpResponse {
    response
        .with_header(session_cookie(
            key,
            persistent.then_some(session::LIFETIME.num_seconds() as u64),
        ))
        .with_header(csrf_cookie(csrf))
}

fn session_cookie(value: &str, age: Option<u64>) -> Header {
    cookie_header(
        session_cookie_name(),
        value,
        true,
        "DJANGO_SECURE_COOKIES",
        "DJANGO_SESSION_COOKIE_SAMESITE",
        age,
    )
}
fn csrf_cookie_name() -> String {
    env::var("DJANGO_CSRF_COOKIE_NAME").unwrap_or_else(|_| "csrftoken".into())
}
fn csrf_cookie(token: &str) -> Header {
    cookie_header(
        csrf_cookie_name(),
        token,
        false,
        "DJANGO_CSRF_COOKIE_SECURE",
        "DJANGO_CSRF_COOKIE_SAMESITE",
        Some(31_449_600),
    )
}

fn csrf_context_token(req: &Request) -> (String, bool) {
    let name = csrf_cookie_name();
    match cookie(req, &name).and_then(|value| unmask(&value)) {
        Some(token) => (token, false),
        None => (csrf_token(), true),
    }
}
fn cookie_header(
    name: String,
    value: &str,
    http_only: bool,
    secure_setting: &str,
    same_site_setting: &str,
    max_age: Option<u64>,
) -> Header {
    let mut cookie = format!("{name}={value}; Path=/");
    if http_only {
        cookie.push_str("; HttpOnly");
    }
    let secure = env::var(secure_setting)
        .map(|value| value == "1")
        .unwrap_or_else(|_| env::var("DJANGO_DEBUG").unwrap_or_default() != "1");
    if secure {
        cookie.push_str("; Secure");
    }
    cookie.push_str("; SameSite=");
    cookie.push_str(&env::var(same_site_setting).unwrap_or("Lax".into()));
    if let Some(age) = max_age {
        cookie.push_str(&format!("; Max-Age={age}"));
    }
    header("Set-Cookie", cookie)
}
fn auth_required() -> bool {
    standalone()
        || env::var("DJANGO_REQUIRE_AUTH").unwrap_or_default() == "1"
        || env::var("DJANGO_DEBUG").unwrap_or_default() != "1"
}
fn cookie(req: &Request, name: &str) -> Option<String> {
    request_header(req, "Cookie")?
        .split(';')
        .filter_map(|s| s.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v.to_owned())
}
fn csrf_token() -> String {
    random_chars(32)
}
fn random_chars(n: usize) -> String {
    let mut rng = rand::rng();
    (0..n)
        .map(|_| CSRF_CHARS[rng.random_range(0..CSRF_CHARS.len())] as char)
        .collect()
}
fn mask_token(token: &str) -> String {
    let mask = csrf_token();
    let out: Vec<u8> = mask
        .bytes()
        .zip(token.bytes())
        .map(|(a, b)| {
            let x = CSRF_CHARS.iter().position(|v| *v == a).unwrap();
            let y = CSRF_CHARS.iter().position(|v| *v == b).unwrap();
            CSRF_CHARS[(x + y) % CSRF_CHARS.len()]
        })
        .collect();
    format!("{mask}{}", String::from_utf8_lossy(&out))
}
fn unmask(token: &str) -> Option<String> {
    if token.len() == 32 && token.bytes().all(|b| CSRF_CHARS.contains(&b)) {
        return Some(token.into());
    }
    if token.len() != 64 {
        return None;
    }
    let (m, t) = token.split_at(32);
    let out: Option<Vec<u8>> = m
        .bytes()
        .zip(t.bytes())
        .map(|(a, b)| {
            let x = CSRF_CHARS.iter().position(|v| *v == a)?;
            let y = CSRF_CHARS.iter().position(|v| *v == b)?;
            Some(CSRF_CHARS[(y + CSRF_CHARS.len() - x) % CSRF_CHARS.len()])
        })
        .collect();
    String::from_utf8(out?).ok()
}
enum CsrfFailure {
    MissingCookie,
    Rejected,
}

fn csrf_rejection(failure: CsrfFailure) -> HttpResponse {
    let summary = r#"<!DOCTYPE html>
<html lang="en">
<head>
  <meta http-equiv="content-type" content="text/html; charset=utf-8">
  <meta name="robots" content="NONE,NOARCHIVE">
  <title>403 Forbidden</title>
  <style>
    html * { padding:0; margin:0; }
    body * { padding:10px 20px; }
    body * * { padding:0; }
    body { font-family: sans-serif; background:#eee; color:#000; }
    body>div { border-bottom:1px solid #ddd; }
    h1 { font-weight:normal; margin-bottom:.4em; }
    h1 span { font-size:60%; color:#666; font-weight:normal; }
    #info { background:#f6f6f6; }
    #info ul { margin: 0.5em 4em; }
    #info p, #summary p { padding-top:10px; }
    #summary { background: #ffc; }
    #explanation { background:#eee; border-bottom: 0px none; }
  </style>
</head>
<body>
<div id="summary">
  <h1>Prohibido <span>(403)</span></h1>
  <p>La verificación CSRF ha fallado. Solicitud abortada.</p>


"#;
    let cookie_help = match failure {
        CsrfFailure::MissingCookie => {
            r#"  <p>Estás viendo este mensaje porqué esta web requiere una cookie CSRF cuando se envían formularios. Esta cookie se necesita por razones de seguridad, para asegurar que tu navegador no ha sido comprometido por terceras partes.</p>
  <p>Si ha configurado su navegador para deshabilitar las cookies, vuelva a habilitarlas, al menos para este sitio o para solicitudes del &quot;mismo origen&quot;.</p>

"#
        }
        CsrfFailure::Rejected => "",
    };
    let footer = r#"</div>

<div id="explanation">
  <p><small>Más información disponible si se establece DEBUG=True.</small></p>
</div>

</body>
</html>
"#;
    raw_html(403, [summary, cookie_help, footer].concat())
        .with_header(header("Referrer-Policy", "same-origin"))
        .with_header(header("Cross-Origin-Opener-Policy", "same-origin"))
}

fn validate_csrf(req: &Request, body: &[u8]) -> Result<(), CsrfFailure> {
    validate_csrf_with_form_value(req, || form_value(req, body, "csrfmiddlewaretoken"))
}

fn validate_csrf_with_form_value(
    req: &Request,
    form_token: impl FnOnce() -> Option<String>,
) -> Result<(), CsrfFailure> {
    if !origin_allowed(req) {
        return Err(CsrfFailure::Rejected);
    }
    let cname = csrf_cookie_name();
    let c = cookie(req, &cname).ok_or(CsrfFailure::MissingCookie)?;
    let c = unmask(&c).ok_or(CsrfFailure::Rejected)?;
    let submitted = request_header(req, "X-CSRFToken")
        .and_then(unmask)
        .or_else(|| form_token().and_then(|value| unmask(&value)));
    submitted
        .filter(|v| bool::from(c.as_bytes().ct_eq(v.as_bytes())))
        .map(|_| ())
        .ok_or(CsrfFailure::Rejected)
}
fn urlencoded(req: &Request) -> bool {
    request_header(req, "Content-Type")
        .and_then(|kind| kind.split(';').next())
        .is_some_and(|kind| {
            kind.trim()
                .eq_ignore_ascii_case("application/x-www-form-urlencoded")
        })
}

fn form_value(req: &Request, body: &[u8], key: &str) -> Option<String> {
    if !urlencoded(req) {
        return None;
    }
    let body = std::str::from_utf8(body).ok()?;
    routing::form_values(body, key).next().flatten()
}

fn valid_host(req: &Request) -> bool {
    let mut hosts = http::request_headers(req, "Host");
    hosts.next().is_some_and(|host| {
        host_allowed(
            host,
            &env::var("DJANGO_ALLOWED_HOSTS").unwrap_or_else(|_| "localhost,127.0.0.1".into()),
        )
    }) && hosts.next().is_none()
}

fn authority_host(authority: &str) -> Option<&str> {
    let valid_port = |port: &str| {
        !port.is_empty()
            && port.bytes().all(|b| b.is_ascii_digit())
            && port.parse::<u16>().is_ok_and(|n| n != 0)
    };
    if let Some(value) = authority.strip_prefix('[') {
        let (host, rest) = value.split_once(']')?;
        host.parse::<std::net::Ipv6Addr>().ok()?;
        return (rest.is_empty() || rest.strip_prefix(':').is_some_and(valid_port)).then_some(host);
    }
    let host = match authority.split_once(':') {
        Some((host, port)) if valid_port(port) => host,
        Some(_) => return None,
        None => authority,
    };
    let host = host.strip_suffix('.').unwrap_or(host);
    (!host.is_empty()
        && !host.starts_with('.')
        && !host.ends_with('.')
        && !host.contains("..")
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_')))
    .then_some(host)
}

fn host_allowed(raw_host: &str, allowed_hosts: &str) -> bool {
    let Some(hostname) = authority_host(raw_host.trim()) else {
        return false;
    };
    allowed_hosts.split(',').map(str::trim).any(|allowed| {
        let allowed = allowed.trim_end_matches('.');
        !allowed.is_empty()
            && (allowed == "*"
                || hostname.eq_ignore_ascii_case(allowed)
                || (allowed.starts_with('.')
                    && (hostname.eq_ignore_ascii_case(allowed.trim_start_matches('.'))
                        || hostname
                            .to_ascii_lowercase()
                            .ends_with(&allowed.to_ascii_lowercase()))))
    })
}

fn origin_allowed(req: &Request) -> bool {
    let Some(host) = request_header(req, "Host") else {
        return false;
    };
    let mut protocols = http::request_headers(req, "X-Forwarded-Proto");
    let scheme = match protocols.next() {
        None => "http",
        Some(value) if value.eq_ignore_ascii_case("https") => "https",
        Some(value) if value.eq_ignore_ascii_case("http") => "http",
        _ => return false,
    };
    if protocols.next().is_some() {
        return false;
    }
    let mut origins = http::request_headers(req, "Origin");
    if let Some(origin) = origins.next() {
        return origins.next().is_none() && origin_matches(origin, scheme, host);
    }
    let mut refs = http::request_headers(req, "Referer");
    scheme != "https"
        || (refs
            .next()
            .is_some_and(|value| origin_matches(value, scheme, host))
            && refs.next().is_none())
}

fn origin_matches(value: &str, request_scheme: &str, request_host: &str) -> bool {
    let Some((scheme, rest)) = value.split_once("://") else {
        return false;
    };
    if rest.is_empty() || rest.contains('@') {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority_host(authority).is_none() {
        return false;
    }
    if scheme.eq_ignore_ascii_case(request_scheme) {
        let without_default_port = |host: &str| {
            host.strip_suffix(":443")
                .unwrap_or(host)
                .to_ascii_lowercase()
        };
        if authority.eq_ignore_ascii_case(request_host)
            || (request_scheme == "https"
                && !authority.is_empty()
                && without_default_port(authority) == without_default_port(request_host))
        {
            return true;
        }
    }
    origin_matches_trusted(
        scheme,
        authority,
        &env::var("DJANGO_CSRF_TRUSTED_ORIGINS").unwrap_or_default(),
    )
}

fn origin_matches_trusted(scheme: &str, authority: &str, trusted_origins: &str) -> bool {
    trusted_origins.split(',').map(str::trim).any(|trusted| {
        let Some((trusted_scheme, trusted_host)) = trusted.split_once("://") else {
            return false;
        };
        if !scheme.eq_ignore_ascii_case(trusted_scheme) {
            return false;
        }
        let trusted_host = trusted_host.trim_end_matches('/');
        if let Some(suffix) = trusted_host.strip_prefix("*.") {
            authority
                .to_ascii_lowercase()
                .ends_with(&format!(".{suffix}").to_ascii_lowercase())
        } else {
            authority.eq_ignore_ascii_case(trusted_host)
        }
    })
}
fn transaction_behavior() -> TransactionBehavior {
    match env::var("SQLITE_TRANSACTION_MODE")
        .unwrap_or_else(|_| "IMMEDIATE".into())
        .to_ascii_uppercase()
        .as_str()
    {
        "DEFERRED" => TransactionBehavior::Deferred,
        "EXCLUSIVE" => TransactionBehavior::Exclusive,
        _ => TransactionBehavior::Immediate,
    }
}
fn session_secret() -> String {
    env::var("DJANGO_SECRET_KEY").unwrap_or_default()
}
fn auth_hash(password: &str) -> String {
    session_auth_hash(password, &session_secret())
}
fn sign_session(data: &Value) -> rusqlite::Result<String> {
    SignedJson::Session
        .sign(data, &session_secret())
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))
}
fn verify_session(s: &str) -> Option<Value> {
    SignedJson::Session.verify(s, &session_secret())
}
fn current_session_identity(db: &Connection, req: &Request) -> Option<AuthenticatedIdentity> {
    let key = session_key(req)?;
    let (data, expires): (String, String) = db
        .query_row(
            "SELECT session_data,expire_date FROM django_session WHERE session_key=?1",
            [&key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .ok()??;
    let exp = DateTime::parse_from_str(&expires, "%Y-%m-%d %H:%M:%S%.f%:z")
        .ok()
        .map(|d| d.with_timezone(&Utc))
        .or_else(|| {
            NaiveDateTime::parse_from_str(&expires, "%Y-%m-%d %H:%M:%S%.f")
                .ok()
                .map(|d| d.and_utc())
        })?;
    if exp <= Utc::now() {
        return None;
    }
    let v = verify_session(&data)?;
    let uid = v.get("_auth_user_id")?.as_str()?.parse::<i64>().ok()?;
    let (name, password, active): (String, String, bool) = db
        .query_row(
            "SELECT username,password,is_active FROM auth_user WHERE id=?1",
            [uid],
            |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, i64>(2)? != 0)),
        )
        .optional()
        .ok()??;
    let hash = v.get("_auth_user_hash")?.as_str()?;
    if !active || !bool::from(hash.as_bytes().ct_eq(auth_hash(&password).as_bytes())) {
        return None;
    }
    Some(AuthenticatedIdentity {
        user_id: uid,
        username: name,
        expires_at: v
            .get("_miscuentas_auth_expires_at")
            .and_then(Value::as_str)
            .unwrap_or(&exp.to_rfc3339())
            .to_owned(),
    })
}
fn datetime_madrid(raw: &str) -> String {
    backend_rust::ledger::datetime_madrid(raw).unwrap_or_else(|| raw.to_owned())
}

fn maintenance(database: &Path) -> bool {
    recovery_routes::base_dir(database)
        .join("data/recovery/operation.lock")
        .try_exists()
        .unwrap_or(true)
}

#[cfg(test)]
mod tests {
    use super::http::apply_response_headers;
    use super::*;
    use std::fs;

    #[test]
    fn transaction_list_read_is_registered_without_csrf() {
        let routes = application_routes().unwrap();
        let route = routes.resolve("GET", "/api/transactions/").unwrap();
        assert!(route.policy.authenticated);
        assert!(!route.policy.csrf);
        assert!(std::ptr::fn_addr_eq(
            route.handler.unwrap(),
            transaction_command_routes::list as RegisteredHandler
        ));
    }

    #[test]
    fn transaction_write_routes_require_auth_and_csrf_with_attachment_limit() {
        let routes = application_routes().unwrap();
        for (method, path) in [
            ("POST", "/api/transactions/"),
            ("PATCH", "/api/transactions/42/"),
            ("POST", "/api/transactions/bulk-category/"),
        ] {
            let route = routes.resolve(method, path).unwrap();
            assert!(route.handler.is_ok());
            assert!(route.policy.authenticated, "{method} {path}");
            assert!(route.policy.csrf, "{method} {path}");
            assert_eq!(route.policy.body_limit, MAX_ATTACHMENT_BODY_LIMIT);
        }
    }

    #[test]
    fn multipart_framing_does_not_count_towards_the_attachment_limit() {
        use tiny_http::{Method, TestRequest};
        let routes = application_routes().unwrap();
        let content_type = "multipart/form-data; boundary=edit";
        let limit = |method: Method, path: &str, media: &str| {
            let route = routes.resolve(method.as_str(), path).unwrap();
            let req = TestRequest::new()
                .with_method(method)
                .with_header(header("Content-Type", media))
                .into();
            buffered_limit(&route, &req)
        };
        let post = limit(Method::Post, "/api/transactions/", content_type);
        assert_eq!(post, MAX_ATTACHMENT_BODY_LIMIT + DEFAULT_BODY_LIMIT);
        assert_eq!(
            limit(Method::Patch, "/api/transactions/42/", content_type),
            post
        );
        assert_eq!(
            limit(Method::Post, "/api/transactions/", "application/json"),
            MAX_ATTACHMENT_BODY_LIMIT
        );
        assert_eq!(
            limit(
                Method::Post,
                "/api/transactions/bulk-category/",
                content_type
            ),
            MAX_ATTACHMENT_BODY_LIMIT
        );
        let mut body = b"--edit\r\nContent-Disposition: form-data; name=\"attachment\"; filename=\"ticket.pdf\"\r\nContent-Type: application/pdf\r\n\r\n".to_vec();
        let end = body.len() + MAX_ATTACHMENT_BODY_LIMIT;
        body.extend_from_slice(b"%PDF-1.7");
        body.resize(end, b' ');
        body.extend_from_slice(b"\r\n--edit--\r\n");
        let bytes = http::read_body(body.as_slice(), post).unwrap();
        let (_, file) = multipart::parse(&bytes, content_type, None).unwrap();
        assert_eq!(file.unwrap().bytes.len(), MAX_ATTACHMENT_BODY_LIMIT);
        body.resize(post + 1, 0);
        assert!(http::read_body(body.as_slice(), post).is_none());
    }

    #[test]
    fn category_datetime_matches_django_api_datetime() {
        assert_eq!(category_api_datetime(None), "");
        assert_eq!(
            category_api_datetime(Some("2026-03-29 01:30:00")),
            "2026-03-29T03:30:00+02:00"
        );
        assert_eq!(
            category_api_datetime(Some("2026-01-15T12:00:00+00:00")),
            "2026-01-15T13:00:00+01:00"
        );
        assert_eq!(
            category_api_datetime(Some("2026-03-29T01:30:00.123000+00:00")),
            "2026-03-29T03:30:00.123000+02:00"
        );
    }

    #[test]
    fn django_csrf_mask_roundtrips() {
        let token = csrf_token();
        assert_eq!(unmask(&mask_token(&token)).unwrap(), token);
    }
    #[test]
    fn django_session_signature_roundtrips() {
        let signed = sign_session(&json!({"a":1})).unwrap();
        assert_eq!(verify_session(&signed).unwrap()["a"], 1);
    }

    #[test]
    fn django_timestamp_signed_session_fixture_decodes() {
        let session =
            "eyJfYXV0aF91c2VyX2lkIjoiNyJ9:1xbOOk:6n2X1BzWdHjROqibjOvL2J2dUdzxQgrIYyNFQ5PUNg0";
        assert_eq!(
            SignedJson::Session
                .verify(session, "secret-test-key")
                .unwrap()["_auth_user_id"],
            "7"
        );
    }

    #[test]
    fn invalid_or_unknown_operation_locks_fail_closed() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let custom = root.join("db.sqlite3");
        let database = root.join("data/db.sqlite3");
        let lock = root.join("data/recovery/operation.lock/operation.json");
        assert!(!maintenance(&database));
        assert!(!maintenance(&custom));
        fs::create_dir_all(lock.parent().unwrap()).unwrap();
        fs::write(&lock, r#"{"operation":"restore","message":"working"}"#).unwrap();
        assert!(maintenance(&database));
        assert!(maintenance(&custom));
        fs::write(&lock, r#"{"operation":"not-approved","message":"working"}"#).unwrap();
        assert!(maintenance(&database));
        assert!(maintenance(&custom));
        temp.close().unwrap();
    }
    #[test]
    fn host_origin_and_form_parsing_follow_http_contracts() {
        assert!(host_allowed("127.0.0.1:8000", "localhost,127.0.0.1"));
        assert!(host_allowed("app.example.com", ".example.com"));
        assert!(host_allowed("[::1]:8080", "::1"));
        for malformed in [
            ":8080",
            "127.0.0.1:",
            "localhost:+443",
            "localhost:abc",
            "localhost:65536",
            "[::1]suffix",
            "[::1]:0",
            "localhost,app",
        ] {
            assert!(!host_allowed(malformed, "localhost,127.0.0.1,::1,"));
            assert!(!host_allowed(malformed, "*"));
        }
        assert!(origin_matches_trusted(
            "https",
            "app.example",
            "https://app.example/"
        ));
        assert!(!origin_matches_trusted(
            "https",
            "app.example:443",
            "https://*.example:8443"
        ));
        assert!(!host_allowed("evil.example", "localhost,127.0.0.1"));
        assert!(origin_matches(
            "http://127.0.0.1:8000/path",
            "http",
            "127.0.0.1:8000"
        ));
        for suffix in ["?page=2", "#top", "/path?view=1#top"] {
            assert!(origin_matches(
                &format!("https://example.test{suffix}"),
                "https",
                "example.test"
            ));
        }
        for invalid in [
            "example.test",
            "https://",
            "https://user@example.test",
            "https://example.test/path@user",
        ] {
            assert!(!origin_matches(invalid, "https", "example.test"));
        }
        assert!(origin_matches_trusted(
            "https",
            "sub.example.test",
            "https://*.example.test"
        ));
        assert!(!origin_matches_trusted(
            "http",
            "evil.example.test",
            "https://*.example.test"
        ));
        assert_eq!(
            form_decode("token%2Bvalue+tail").as_deref(),
            Some("token+value tail")
        );
    }
    #[test]
    fn django_method_allow_headers_match_account_transfer_and_statistics_routes() {
        let routes = application_routes().unwrap();
        for (path, expected) in [
            ("/exportar/excel/", "GET"),
            ("/adjuntos/42/", "GET"),
            ("/api/transactions/", "GET, POST"),
            ("/api/transactions/12/", "PATCH"),
            ("/api/transactions/bulk-category/", "POST"),
            ("/api/budgets/", "POST"),
            ("/api/budgets/copy-preview/", "GET"),
            ("/api/budgets/copy/", "POST"),
            ("/api/budgets/12/", "PATCH, DELETE"),
            ("/api/accounts/", "GET, POST"),
            ("/api/accounts/12/", "GET, PATCH, DELETE"),
            ("/api/accounts/12/reconciliations/", "GET, POST"),
            ("/api/transfers/", "POST"),
            ("/api/statistics/", "GET"),
            ("/api/statistics/2026/12/", "GET"),
            ("/api/transactions/42/reopen/", "POST"),
            ("/api/planning/", "GET, POST"),
            ("/api/bank-review/42/transfer-options/", "GET"),
            ("/api/bank-review/42/bulk/", "GET, POST"),
            ("/api/bank-review/42/accept/", "POST"),
            ("/api/category-rules/42/", "PATCH, DELETE"),
            ("/api/settings/savings-goal/", "GET, PUT"),
        ] {
            let route = routes.resolve("TRACE", path).unwrap();
            assert_eq!(
                route.handler.unwrap_err(),
                MethodError::Html(expected.into()),
                "{path}"
            );
        }
        let response = routes
            .resolve("TRACE", "/api/statistics/")
            .unwrap()
            .handler
            .unwrap_err()
            .response("TRACE");
        assert_eq!(response.status_code().0, 405);
        assert!(
            response
                .headers()
                .iter()
                .any(|header| header.field.equiv("Allow") && header.value.as_str() == "GET")
        );
        assert!(response.headers().iter().any(|header| {
            header.field.equiv("Content-Type")
                && header.value.as_str() == "text/html; charset=utf-8"
        }));
    }

    #[test]
    fn overlapping_paths_and_special_request_policies_keep_their_precedence() {
        let routes = application_routes().unwrap();
        let options = routes.resolve("OPTIONS", "/api/planning/").unwrap();
        assert!(options.handler.is_ok() && !options.policy.csrf);
        let invalid = routes
            .resolve("POST", "/api/bank-review/1/transfer-options/")
            .unwrap();
        assert_eq!(
            invalid.handler.unwrap_err(),
            MethodError::Html("GET".into())
        );
        assert!(invalid.policy.csrf && invalid.policy.authenticated);
        let preview = "/api/recovery/restore/preview/";
        let upload = routes.resolve("POST", preview).unwrap();
        assert!(upload.handler.is_ok() && upload.body == routing::Body::Stream);
        let csv = routes.resolve("POST", "/api/imports/upload/").unwrap();
        assert!(csv.handler.is_ok() && csv.body == routing::Body::StreamForm);
        assert!(csv.policy.csrf && csv.policy.authenticated);
        assert_eq!(csv.policy.body_limit, MAX_MULTIPART_BODY_LIMIT);
        assert_eq!(upload.policy.body_limit, MAX_MULTIPART_BODY_LIMIT);
        let unsupported = routes.resolve("GET", preview).unwrap();
        assert!(unsupported.body == routing::Body::Stream);
        assert_eq!(
            unsupported.handler.unwrap_err(),
            MethodError::Html("POST".into())
        );
        assert_eq!(unsupported.policy.body_limit, DEFAULT_BODY_LIMIT);
        assert!(
            routes
                .resolve("GET", "/api/accounts/9223372036854775808/")
                .is_none()
        );
        assert!(routes.resolve("GET", "/api/accounts/1").is_none());
        assert!(routes.resolve("GET", "/api/accounts/1/extra/").is_none());
    }

    #[test]
    fn budget_write_routes_use_shared_auth_and_csrf_policies() {
        let routes = application_routes().unwrap();
        for method in ["PATCH", "DELETE"] {
            assert!(routes.resolve(method, "/api/budgets/nope/").is_none());
            assert_eq!(
                routes
                    .resolve(method, "/api/budgets/00042/")
                    .unwrap()
                    .params
                    .pk,
                Some(42)
            );
        }
        for (method, path, csrf) in [
            ("GET", "/api/budgets/copy-preview/", false),
            ("POST", "/api/budgets/copy/", true),
            ("POST", "/api/budgets/", true),
            ("PATCH", "/api/budgets/42/", true),
            ("DELETE", "/api/budgets/42/", true),
        ] {
            let route = routes.resolve(method, path).unwrap();
            assert!(route.handler.is_ok());
            assert!(route.policy.authenticated, "{method} {path}");
            assert_eq!(route.policy.csrf, csrf, "{method} {path}");
            assert_eq!(route.policy.body_limit, DEFAULT_BODY_LIMIT);
        }
    }

    #[test]
    fn runtime_download_gets_use_shared_auth_without_csrf() {
        let routes = application_routes().unwrap();
        for (method, path) in [("GET", "/exportar/excel/"), ("GET", "/adjuntos/42/")] {
            let route = routes.resolve(method, path).unwrap();
            assert!(route.handler.is_ok());
            assert!(route.policy.authenticated, "{method} {path}");
            assert!(!route.policy.csrf, "{method} {path}");
        }
        for path in ["/exportar/excel/", "/adjuntos/42/"] {
            let route = routes.resolve("OPTIONS", path).unwrap();
            assert!(route.handler.is_err());
            assert!(route.policy.authenticated, "* {path}");
            assert!(route.policy.csrf, "* {path}");
        }
    }

    #[test]
    fn protected_responses_and_methods_match_django_headers() {
        let header_values = |response: &HttpResponse, name: &'static str| -> Vec<String> {
            response
                .headers()
                .iter()
                .filter(|header| header.field.equiv(name))
                .map(|header| header.value.as_str().to_owned())
                .collect()
        };

        for (path, status) in [
            ("/api/auth/logout/", 403),
            ("/api/auth/login/", 403),
            ("/api/auth/login/", 400),
            ("/api/auth/login/", 401),
            ("/api/auth/login/", 200),
            ("/api/auth/session/", 200),
            ("/api/categories/", 200),
            ("/api/categories/", 201),
            ("/api/categories/", 400),
            ("/api/categories/", 403),
            ("/api/unknown/", 404),
            ("/exportar/excel/", 200),
            ("/adjuntos/1/", 200),
        ] {
            let response = apply_response_headers(path, reply(status, json!({"ok": false})));
            assert_eq!(
                header_values(&response, "Cache-Control"),
                vec!["private, no-store"],
                "{path} ({status})"
            );
            assert_eq!(header_values(&response, "Vary"), vec!["Cookie"]);
            assert_eq!(
                header_values(&response, "X-Content-Type-Options"),
                vec!["nosniff"]
            );
            assert_eq!(header_values(&response, "X-Frame-Options"), vec!["DENY"]);
        }

        let anonymous_denied = apply_response_headers(
            "/api/categories/",
            reply_with_headers(401, json!({"ok": false}), &[("Cache-Control", "no-store")]),
        );
        assert_eq!(
            header_values(&anonymous_denied, "Cache-Control"),
            vec!["no-store"]
        );
        assert_eq!(header_values(&anonymous_denied, "Vary"), vec!["Cookie"]);

        let maintenance_denied = apply_response_headers(
            "/api/auth/logout/",
            reply_with_headers(
                503,
                json!({"ok": false}),
                &[("Retry-After", "5"), ("Cache-Control", "no-store")],
            ),
        );
        assert_eq!(
            header_values(&maintenance_denied, "Cache-Control"),
            vec!["no-store"]
        );
        assert_eq!(header_values(&maintenance_denied, "Retry-After"), vec!["5"]);

        let health = apply_response_headers("/health/", reply(200, json!({"status": "ok"})));
        assert!(header_values(&health, "Cache-Control").is_empty());
        assert!(header_values(&health, "Vary").is_empty());
        assert_eq!(
            header_values(&health, "X-Content-Type-Options"),
            vec!["nosniff"]
        );
        assert_eq!(header_values(&health, "X-Frame-Options"), vec!["DENY"]);
    }
}
