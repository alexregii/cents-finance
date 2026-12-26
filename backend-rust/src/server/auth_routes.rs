use super::http::{Request, coded_failure, request_headers};
use super::operator_cli::{password_error, validate_username};
use super::session::{self, Access, LoginError, SetupDatabaseState, SetupError};
use super::{
    AuthenticatedIdentity, HttpResponse, RouteInput, auth_required, body_json, csrf_cookie,
    csrf_token, current_session_identity, login_response, mask_token, reply, session_cookie,
    session_key,
};
use crate::server::RoutePolicy;
use crate::server::routing::{Route, WRITE, api};
use rusqlite::Connection;
use serde_json::json;
use std::{
    env,
    net::{IpAddr, SocketAddr},
};

pub(super) const LOGIN_PATH: &str = "/api/auth/login/";
pub(super) const SETUP_PATH: &str = "/api/auth/setup/";

pub(super) const LOGIN_POLICY: RoutePolicy = RoutePolicy {
    csrf: true,
    ..RoutePolicy::PUBLIC
};
pub(super) const ROUTES: &[Route] = &[
    api(
        "/api/auth/session/",
        &[("GET", RoutePolicy::PUBLIC, session)],
    )
    .fallback(None),
    api(LOGIN_PATH, &[("POST", LOGIN_POLICY, login)]).fallback(None),
    api(SETUP_PATH, &[("POST", LOGIN_POLICY, setup)]).fallback(None),
    api("/api/auth/logout/", &[("POST", WRITE, logout)]).fallback(None),
];

pub(super) fn demo_mode() -> bool {
    env::var("DEMO_MODE")
        .ok()
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("true"))
}

enum SetupEnvPolicy {
    Disabled,
    LocalOnly,
    LoopbackPort,
    Enabled,
}

fn setup_env_policy() -> SetupEnvPolicy {
    match env::var("APP_SETUP_ENABLED") {
        Err(_) => SetupEnvPolicy::LocalOnly,
        Ok(raw) => match raw.trim().to_ascii_lowercase().as_str() {
            "" => SetupEnvPolicy::LocalOnly,
            "loopback" => SetupEnvPolicy::LoopbackPort,
            "false" | "0" | "no" | "off" => SetupEnvPolicy::Disabled,
            "true" | "1" | "yes" | "on" => SetupEnvPolicy::Enabled,
            _ => SetupEnvPolicy::Disabled,
        },
    }
}

pub(super) fn is_loopback_ip(ip: IpAddr) -> bool {
    ip.to_canonical().is_loopback()
}

fn is_loopback_host(raw: &str) -> bool {
    let trimmed = raw.trim().trim_end_matches('.');
    if trimmed.is_empty() {
        return false;
    }
    let host = if let Some(rest) = trimmed.strip_prefix('[') {
        let Some((inside, after)) = rest.split_once(']') else {
            return false;
        };
        if !after.is_empty()
            && !after
                .strip_prefix(':')
                .is_some_and(|port| !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()))
        {
            return false;
        }
        inside
    } else if trimmed.matches(':').count() == 1 {
        let (host, port) = trimmed.split_once(':').unwrap_or_default();
        if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        host
    } else {
        trimmed
    };
    host.eq_ignore_ascii_case("localhost") || host.parse::<IpAddr>().is_ok_and(is_loopback_ip)
}

fn parse_forwarded_ip(raw: &str) -> Option<IpAddr> {
    let value = raw.trim().trim_matches('"');
    if let Ok(ip) = value.parse::<IpAddr>() {
        return Some(ip);
    }
    if let Ok(socket) = value.parse::<SocketAddr>() {
        return Some(socket.ip());
    }
    if let Some(inside) = value.strip_prefix('[').and_then(|s| s.strip_suffix(']'))
        && let Ok(ip) = inside.parse::<IpAddr>()
    {
        return Some(ip);
    }
    None
}

fn forwarded_header_is_local(value: &str) -> bool {
    let mut saw_for = false;
    for entry in value.split(',') {
        let entry = entry.trim();
        if entry.is_empty() {
            continue;
        }
        for param in entry.split(';') {
            let Some((key, val)) = param.trim().split_once('=') else {
                return false;
            };
            let key = key.trim();
            if key.eq_ignore_ascii_case("for") {
                saw_for = true;
                if !parse_forwarded_ip(val).is_some_and(is_loopback_ip) {
                    return false;
                }
            } else if key.eq_ignore_ascii_case("host")
                && !is_loopback_host(val.trim().trim_matches('"'))
            {
                return false;
            }
        }
    }
    saw_for
}

fn origin_host(origin: &str) -> Option<&str> {
    let (_, rest) = origin.split_once("://")?;
    if rest.is_empty() || rest.contains('@') {
        return None;
    }
    Some(rest.split(['/', '?', '#']).next().unwrap_or_default())
}

pub(super) fn is_local_request(req: &Request) -> bool {
    let Some(peer) = req.remote_addr() else {
        return false;
    };
    if !is_loopback_ip(peer.ip()) {
        return false;
    }
    has_local_headers(req)
}

// Only for Docker with an explicitly loopback-bound host port. Its bridge
// rewrites the TCP peer. Header checks alone cannot restrict a public port.
pub(super) fn has_local_headers(req: &Request) -> bool {
    let mut hosts = request_headers(req, "Host");
    let Some(host) = hosts.next() else {
        return false;
    };
    if hosts.next().is_some() || !is_loopback_host(host) {
        return false;
    }
    let mut protocols = request_headers(req, "X-Forwarded-Proto");
    if protocols
        .next()
        .is_some_and(|p| !p.eq_ignore_ascii_case("http"))
        || protocols.next().is_some()
    {
        return false;
    }
    for origin in request_headers(req, "Origin") {
        if !origin_host(origin).is_some_and(is_loopback_host) {
            return false;
        }
    }
    for header in request_headers(req, "X-Real-IP").chain(request_headers(req, "X-Forwarded-For")) {
        let items: Vec<_> = header.split(',').map(str::trim).collect();
        if items.is_empty()
            || items
                .iter()
                .any(|item| !parse_forwarded_ip(item).is_some_and(is_loopback_ip))
        {
            return false;
        }
    }
    for header in request_headers(req, "X-Forwarded-Host") {
        let items: Vec<_> = header.split(',').map(str::trim).collect();
        if items.is_empty() || items.iter().any(|item| !is_loopback_host(item)) {
            return false;
        }
    }
    for header in request_headers(req, "Forwarded") {
        if !forwarded_header_is_local(header) {
            return false;
        }
    }
    true
}

fn setup_code() -> Option<String> {
    let path = env::var_os("APP_SETUP_TOKEN_FILE")?;
    let metadata = std::fs::metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() > 1024 {
        return None;
    }
    let code = std::fs::read_to_string(path).ok()?;
    let code = code.trim();
    ((32..=128).contains(&code.len()) && code.bytes().all(|c| c.is_ascii_graphic()))
        .then(|| code.to_owned())
}

pub(super) fn trusted_https(req: &Request) -> bool {
    let Ok(origin) = env::var("APP_ORIGIN") else {
        return false;
    };
    let Some(expected) = bank_sync::personal::https_origin(&origin) else {
        return false;
    };
    let mut hosts = request_headers(req, "Host");
    let mut protocols = request_headers(req, "X-Forwarded-Proto");
    hosts.next().is_some_and(|host| {
        !host.contains('/')
            && bank_sync::personal::https_origin(&format!("https://{host}")).as_ref()
                == Some(&expected)
    }) && hosts.next().is_none()
        && protocols
            .next()
            .is_some_and(|p| p.eq_ignore_ascii_case("https"))
        && protocols.next().is_none()
        && env::var("DJANGO_SECURE_COOKIES").as_deref() == Ok("1")
        && env::var("DJANGO_CSRF_COOKIE_SECURE").as_deref() == Ok("1")
}

fn setup_allowed_for_request(req: &Request) -> bool {
    if demo_mode() {
        return false;
    }
    match setup_env_policy() {
        SetupEnvPolicy::Disabled => false,
        SetupEnvPolicy::Enabled => trusted_https(req) && setup_code().is_some(),
        SetupEnvPolicy::LocalOnly => is_local_request(req),
        SetupEnvPolicy::LoopbackPort => has_local_headers(req),
    }
}

fn setup_required(db: &Connection, req: &Request, user: Option<&AuthenticatedIdentity>) -> bool {
    user.is_none()
        && setup_allowed_for_request(req)
        && session::setup_database_state(db) == SetupDatabaseState::Required
}

pub(super) fn identity(
    req: &Request,
    user: Option<&AuthenticatedIdentity>,
    token: &str,
    setup_required: bool,
) -> HttpResponse {
    reply(
        200,
        json!({
            "ok": true,
            "required": auth_required(),
            "authenticated": user.is_some(),
            "username": user.map(|u| &u.username),
            "expires_at": user.map(|u| &u.expires_at),
            "csrf_token": token,
            "setup_required": setup_required,
            "setup_code_required": setup_required && matches!(setup_env_policy(), SetupEnvPolicy::Enabled),
            "demo_mode": demo_mode(),
            "passkeys_enabled": super::passkeys::enabled(req),
            "time_zone": user.map(|_|backend_rust::ledger::calendar::zone().name()),
        }),
    )
}

fn session(input: RouteInput<'_>) -> HttpResponse {
    let user = current_session_identity(input.connection, input.request);
    let needs_setup = setup_required(input.connection, input.request, user.as_ref());
    identity(
        input.request,
        user.as_ref(),
        &input.context.csrf_form_token,
        needs_setup,
    )
    .with_header(csrf_cookie(&input.context.csrf_cookie_token))
}

fn creation_failed(status: u16) -> HttpResponse {
    coded_failure(status, "session_failed", "No se pudo crear la sesión.")
}

fn setup(
    RouteInput {
        request: req,
        connection: db,
        body,
        ..
    }: RouteInput<'_>,
) -> HttpResponse {
    if !setup_allowed_for_request(req) {
        return coded_failure(
            403,
            "setup_forbidden",
            "La configuración inicial no está habilitada.",
        );
    }
    match session::setup_database_state(db) {
        SetupDatabaseState::Required => {}
        SetupDatabaseState::AlreadySetup => return setup_failure(SetupError::AlreadySetup),
        SetupDatabaseState::Damaged => return setup_failure(SetupError::Damaged),
    }

    let payload = match body_json(body) {
        Ok(value) => value,
        Err(message) => return coded_failure(400, "invalid_request", message),
    };
    if matches!(setup_env_policy(), SetupEnvPolicy::Enabled) {
        use subtle::ConstantTimeEq;
        let supplied = payload["setup_code"].as_str().unwrap_or_default();
        if !setup_code()
            .is_some_and(|expected| bool::from(expected.as_bytes().ct_eq(supplied.as_bytes())))
        {
            return coded_failure(403, "setup_code", "Comprueba el código de instalación.");
        }
    }
    let username_raw = payload["username"].as_str().unwrap_or_default();
    let username = username_raw.trim();
    let password = payload["password"].as_str().unwrap_or_default();
    if username_raw.chars().count() > 150 {
        return coded_failure(400, "invalid_username", "Nombre de usuario no válido.");
    }
    if let Err(message) = validate_username(username) {
        return coded_failure(400, "invalid_username", message);
    }
    if let Some(message) = password_error(password, &[username]) {
        return coded_failure(400, "password_policy", message);
    }

    let zone = match payload.get("time_zone") {
        None => chrono_tz::Europe::Madrid,
        Some(value) => match value.as_str().and_then(|s| s.parse::<chrono_tz::Tz>().ok()) {
            Some(zone) => zone,
            None => return coded_failure(400, "setup_zone", "Zona horaria no válida."),
        },
    };
    let account = payload["account_name"].as_str().unwrap_or("").trim();
    let Ok(opening) = backend_rust::ledger::django_money_field(payload.get("opening_balance"))
    else {
        return coded_failure(400, "setup_balance", "Saldo inicial no válido.");
    };
    if account.chars().count() > 80
        || account.chars().any(char::is_control)
        || (account.is_empty() && opening.is_some())
    {
        return coded_failure(400, "setup_account", "Comprueba el nombre de la cuenta.");
    }
    let prefs = session::SetupPreferences {
        language: payload["language"].as_str().unwrap_or("en"),
        zone,
        account,
        opening: backend_rust::ledger::format_cents(opening.unwrap_or_default()),
    };
    match session::create_initial_account(prefs, db, username, password, session_key(req)) {
        Ok((user, key)) => {
            if backend_rust::ledger::calendar::use_ledger_zone(db).is_err() {
                return creation_failed(503);
            }
            signed_in(req, user, key, !super::standalone())
        }
        Err(error) => setup_failure(error),
    }
}

fn setup_failure(error: SetupError) -> HttpResponse {
    match error {
        SetupError::AlreadySetup => coded_failure(
            409,
            "already_configured",
            "La cuenta inicial ya está configurada.",
        ),
        SetupError::Damaged => coded_failure(
            503,
            "setup_storage",
            "La base de datos no está lista para la configuración inicial.",
        ),
        SetupError::Unavailable => creation_failed(503),
        SetupError::Storage => creation_failed(500),
    }
}

fn login(
    RouteInput {
        request: req,
        connection: db,
        body,
        ..
    }: RouteInput<'_>,
) -> HttpResponse {
    let payload = match body_json(body) {
        Ok(v) => v,
        Err(e) => return coded_failure(400, "invalid_request", e),
    };
    let username_raw = payload["username"].as_str().unwrap_or_default();
    let username = username_raw.trim();
    let password = payload["password"].as_str().unwrap_or_default();
    if username.is_empty()
        || username_raw.chars().count() > 150
        || password.is_empty()
        || password.chars().count() > 1024
    {
        return coded_failure(
            400,
            "invalid_credentials",
            "Introduce un usuario y una contraseña válidos.",
        );
    }
    let access = Access::Application {
        previous: session_key(req),
    };
    let persistent = session::persistent_login(&payload);
    match session::start(db, username, password, access, persistent) {
        Ok((user, key)) => signed_in(req, user, key, persistent),
        Err(LoginError::Invalid | LoginError::StaffRequired) => coded_failure(
            401,
            "invalid_credentials",
            "El usuario o la contraseña no son válidos.",
        ),
        Err(LoginError::Unavailable) => creation_failed(503),
        Err(LoginError::Storage) => creation_failed(500),
    }
}

pub(super) fn signed_in(
    req: &Request,
    user: AuthenticatedIdentity,
    key: String,
    persistent: bool,
) -> HttpResponse {
    let csrf = csrf_token();
    login_response(
        identity(req, Some(&user), &mask_token(&csrf), false),
        &key,
        &csrf,
        persistent,
    )
}

fn logout(
    RouteInput {
        request: req,
        connection: db,
        context,
        ..
    }: RouteInput<'_>,
) -> HttpResponse {
    if session::remove(db, session_key(req)).is_err() {
        return super::http::internal_error();
    }
    let needs_setup = setup_required(db, req, None);
    identity(req, None, &context.csrf_form_token, needs_setup)
        .with_header(session_cookie("", Some(0)))
        .with_header(csrf_cookie(&context.csrf_cookie_token))
}

pub(super) fn active_owner_hash(db: &Connection, id: i64) -> Option<String> {
    db.query_row(
        "SELECT password FROM auth_user WHERE id=?1 AND is_superuser=1 AND is_active=1 AND NOT EXISTS (SELECT 1 FROM auth_user WHERE is_active=1 AND id<>?1)",
        [id],
        |r| r.get(0),
    )
    .ok()
}
pub(super) fn owner_password(input: &RouteInput<'_>) -> Option<(i64, String)> {
    if demo_mode() {
        return None;
    }
    let id = input.context.authenticated_user.as_ref()?.user_id;
    Some((id, active_owner_hash(input.connection, id)?))
}

#[test]
fn setup_failures_keep_their_status_and_client_code() {
    for (error, status, code) in [
        (SetupError::AlreadySetup, 409, "already_configured"),
        (SetupError::Damaged, 503, "setup_storage"),
        (SetupError::Unavailable, 503, "session_failed"),
        (SetupError::Storage, 500, "session_failed"),
    ] {
        let response = setup_failure(error);
        assert_eq!(response.status_code().0, status);
        let body: serde_json::Value = serde_json::from_reader(response.into_reader()).unwrap();
        assert_eq!(body["code"], code);
    }
}
