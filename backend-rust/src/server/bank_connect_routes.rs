use super::http::{Request, coded_failure, redirect};
use super::{HttpResponse, RegisteredHandler, RouteInput, body_json, django_form, reply};
use crate::server::RoutePolicy;
use crate::server::routing::{Route, WRITE, api};
use backend_rust::signed_json::SignedJson;
use bank_sync::connections::authorization::{self, Authorization, Authorized, DEFAULT_COUNTRY};
use bank_sync::{BankApiError, BankingConfig, ClientError, EnableBankingClient};
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use serde_json::{Value, json};
use std::{borrow::Cow, env};

pub(super) const CALLBACK: &str = "/bancos/enable-banking/callback/";
const DEFAULT_RETURN: &str = "/?tab=accounts";

const CALLBACK_POLICY: RoutePolicy = RoutePolicy {
    authenticated: false,
    ..WRITE
};
pub(super) const ROUTES: &[Route] = &[
    api(
        "/api/bank-connect/",
        &[
            ("GET", WRITE, |input| when_configured(input, bank_directory)),
            ("POST", WRITE, |input| when_configured(input, bank_connect)),
        ],
    ),
    api(CALLBACK, &[("GET", CALLBACK_POLICY, bank_callback)]).fallback(Some(CALLBACK_POLICY)),
];

pub(super) fn when_configured(input: RouteInput<'_>, handler: RegisteredHandler) -> HttpResponse {
    if BankingConfig::configured() {
        handler(input)
    } else {
        reply(
            400,
            json!({"ok":false,"configured":false,"code":"bank_unconfigured","error":"Completa primero la configuración de Enable Banking."}),
        )
    }
}

fn bank_connect(RouteInput { body, .. }: RouteInput<'_>) -> HttpResponse {
    let payload = match body_json(body) {
        Ok(value) => value,
        Err(message) => return coded_failure(400, "invalid_request", message),
    };
    let name = input_string(&payload["bank_name"]);
    let country = input_string(&payload["bank_country"]);
    let Some(bank) = Authorization::new(&name, &country) else {
        return reply(
            400,
            json!({"ok":false,"code":"bank_required","errors":{"bank_name":["Selecciona un banco."]}}),
        );
    };
    match authorization_url(bank, &payload) {
        Ok(url) => reply(200, json!({"ok":true,"url":url})),
        Err(response) => response,
    }
}

fn directory_client(
    on_error: impl Fn(BankApiError) -> HttpResponse,
) -> Result<(EnableBankingClient, Vec<String>), HttpResponse> {
    let mut client = BankingConfig::from_settings()
        .and_then(EnableBankingClient::for_setup)
        .map_err(|_| on_error(BankApiError::transport()))?;
    let app = client.application().map_err(&on_error)?;
    let forbidden = |code: &str| reply(403, json!({"ok":false,"configured":true,"code":code}));
    if app["active"] == false {
        return Err(forbidden("bank_inactive"));
    }
    if app["active"] != true || !app["services"].is_array() || !app["countries"].is_array() {
        return Err(on_error(BankApiError::transport()));
    }
    let countries = authorization::countries(&app);
    if countries.is_empty() {
        return Err(forbidden("bank_service"));
    }
    Ok((client, countries))
}

fn bank_directory(RouteInput { query, .. }: RouteInput<'_>) -> HttpResponse {
    let unavailable = || json!({"ok":false,"configured":true,"code":"bank_unavailable","error":"No se pudo consultar el listado de bancos. Inténtalo de nuevo."});
    let (mut client, countries) = match directory_client(|_| reply(502, unavailable())) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let preferred = super::routing::last_decoded_value(query, "country").unwrap_or_default();
    let country = countries
        .iter()
        .find(|c| c.eq_ignore_ascii_case(&preferred))
        .or_else(|| countries.iter().find(|c| *c == DEFAULT_COUNTRY))
        .unwrap_or(&countries[0]);
    match client.banks(country) {
        Ok(entries) => {
            let banks: Vec<_> = entries
                .iter()
                .map(|b| json!({"name":b.name,"country":country}))
                .collect();
            reply(
                200,
                json!({"ok":true,"configured":true,"country":country,"countries":countries,"banks":banks}),
            )
        }
        Err(_) => {
            let mut error = unavailable();
            error["country"] = json!(country);
            error["countries"] = json!(countries);
            reply(502, error)
        }
    }
}

pub(super) fn client() -> Result<EnableBankingClient, ClientError> {
    BankingConfig::from_settings().and_then(EnableBankingClient::for_http_routes)
}

fn input_string(value: &Value) -> Cow<'_, str> {
    match value {
        Value::Bool(false) => Cow::Borrowed(""),
        Value::Number(value) if value.as_f64() == Some(0.0) => Cow::Borrowed(""),
        _ => django_form::string(value),
    }
}

pub(super) fn authorization_url(
    bank: Authorization<'_>,
    payload: &Value,
) -> Result<String, HttpResponse> {
    let failed = |error: BankApiError| {
        if error.clock_skew {
            coded_failure(502, "bank_clock", bank_sync::BANK_CLOCK_ERROR)
        } else {
            coded_failure(
                502,
                "bank_authorization",
                "No se pudo iniciar la autorización bancaria. Inténtalo de nuevo.",
            )
        }
    };
    let unavailable = || {
        coded_failure(
            400,
            "bank_selection",
            "Comprueba el país y el banco. Esta conexión personal ya no está disponible.",
        )
    };
    // Recheck both the application and the bank on every connect and renewal.
    let (mut client, countries) = directory_client(failed)?;
    let country = countries
        .iter()
        .find(|code| code.eq_ignore_ascii_case(bank.country.trim()))
        .ok_or_else(unavailable)?;
    let mut state = bank.state(&input_string(&payload["return_to"]));
    state["country"] = json!(country);
    let signed = sign_state(&state).ok_or_else(|| failed(BankApiError::transport()))?;
    client
        .start_authorization(bank.name, country, &signed)
        .map_err(failed)?
        .ok_or_else(unavailable)
}

fn sign_state(state: &Value) -> Option<String> {
    SignedJson::BankReturn
        .sign(state, &env::var("DJANGO_SECRET_KEY").ok()?)
        .ok()
}

fn verify_state(state: &str) -> Option<Value> {
    SignedJson::BankReturn.verify(state, &env::var("DJANGO_SECRET_KEY").ok()?)
}

fn bank_callback(
    RouteInput {
        request,
        query,
        connection: db,
        ..
    }: RouteInput<'_>,
) -> HttpResponse {
    let values: std::collections::HashMap<_, _> =
        form_urlencoded::parse(query.as_bytes()).collect();
    let Some(state) = values.get("state").and_then(|state| verify_state(state)) else {
        return accounts_redirect(
            request,
            "",
            "error",
            "No se pudo verificar la respuesta de autorización.",
        );
    };
    let target = state["next_url"].as_str().unwrap_or_default();
    if values.get("error").is_some_and(|error| !error.is_empty()) {
        return accounts_redirect(
            request,
            target,
            "error",
            "La autorización bancaria no se completó. Puedes volver a intentarlo.",
        );
    }
    let (notice, message) = match authorization::complete(
        db,
        &state,
        values.get("code").map(|code| code.as_ref()),
        client,
    ) {
        Ok(Authorized::Connected) => (
            "connected",
            "Cuenta bancaria conectada; la sincronización está en cola.",
        ),
        Ok(Authorized::Reconnected) => (
            "reconnected",
            "Cuenta bancaria reconectada; la sincronización está en cola.",
        ),
        Err(message) => ("error", message),
    };
    accounts_redirect(request, target, notice, message)
}

fn safe_return_target<'a>(request: &Request, raw: &'a str) -> &'a str {
    let target = raw.trim();
    let mut decoded = Cow::Borrowed(target);
    for _ in 0..3 {
        let next = percent_decode_str(&decoded).decode_utf8_lossy();
        if next == decoded {
            break;
        }
        decoded = Cow::Owned(next.into_owned());
    }
    if decoded.contains('\\') || decoded.chars().any(|character| character < ' ') {
        return DEFAULT_RETURN;
    }
    if let Some((scheme, remainder)) = target.split_once("://")
        && matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https")
    {
        let boundary = remainder.find(['/', '?', '#']).unwrap_or(remainder.len());
        let (host, suffix) = remainder.split_at(boundary);
        let request_host = super::request_header(request, "Host");
        if Some(host) != request_host || suffix.starts_with("//") {
            return DEFAULT_RETURN;
        }
        return if suffix.is_empty() { "/" } else { suffix };
    }
    if !target.starts_with('/') || target.starts_with("//") || decoded.starts_with("//") {
        return DEFAULT_RETURN;
    }
    target
}

fn accounts_redirect(request: &Request, target: &str, notice: &str, message: &str) -> HttpResponse {
    let target = safe_return_target(request, target);
    let (target, fragment) = target.split_once('#').unwrap_or((target, ""));
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let path = if path.is_empty() { "/" } else { path };
    let mut fields: Vec<(Cow<'_, str>, Cow<'_, str>)> = Vec::new();
    let mut append = |key, value| {
        if let Some((_, existing)) = fields.iter_mut().find(|(name, _)| *name == key) {
            *existing = value;
        } else {
            fields.push((key, value));
        }
    };
    for (name, value) in form_urlencoded::parse(query.as_bytes()) {
        append(name, value);
    }
    for (name, value) in [
        ("tab", "accounts"),
        ("bank_notice", notice),
        ("bank_message", message),
    ] {
        append(Cow::Borrowed(name), Cow::Borrowed(value));
    }
    let query = form_urlencoded::Serializer::new(String::new())
        .extend_pairs(fields)
        .finish()
        .replace('*', "%2A")
        .replace("%7E", "~");
    let origin = env::var("ENABLE_BANKING_RETURN_ORIGIN").unwrap_or_default();
    let url = format!(
        "{}{path}?{query}{}{fragment}",
        origin.trim_end_matches('/'),
        if fragment.is_empty() { "" } else { "#" }
    );
    const IRI: &percent_encoding::AsciiSet = &NON_ALPHANUMERIC
        .remove(b'/')
        .remove(b'#')
        .remove(b'%')
        .remove(b'[')
        .remove(b']')
        .remove(b'=')
        .remove(b':')
        .remove(b';')
        .remove(b'$')
        .remove(b'&')
        .remove(b'(')
        .remove(b')')
        .remove(b'+')
        .remove(b',')
        .remove(b'!')
        .remove(b'?')
        .remove(b'*')
        .remove(b'@')
        .remove(b'\'')
        .remove(b'~')
        .remove(b'-')
        .remove(b'_')
        .remove(b'.');
    let location = utf8_percent_encode(&url, IRI).to_string();
    redirect(&location)
}
