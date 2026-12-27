use super::http::{Request, coded_failure, redirect};
use super::{HttpResponse, RegisteredHandler, RouteInput, body_json, django_form, reply};
use crate::server::RoutePolicy;
use crate::server::routing::{Route, WRITE, api};
use backend_rust::signed_json::SignedJson;
use bank_sync::connections::authorization::{
    self, Authorization, Authorized, Completion, DEFAULT_COUNTRY, Reason,
};
use bank_sync::{BankApiError, BankingConfig, ClientError, EnableBankingClient};
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use serde_json::{Value, json};
use std::{borrow::Cow, env};

mod choice;
pub(super) use choice::pending_choice;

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
    api(
        "/api/bank-connections/choose/",
        &[("POST", WRITE, |input| {
            when_configured(input, choice::submit)
        })],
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

fn bank_connect(
    RouteInput {
        body,
        request,
        context,
        ..
    }: RouteInput<'_>,
) -> HttpResponse {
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
    match authorization_url(
        bank,
        &payload,
        super::request_header(request, "Host"),
        context.authenticated_user.as_ref().map(|u| u.user_id),
    ) {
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
    host: Option<&str>,
    owner: Option<i64>,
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
    let raw = input_string(&payload["return_to"]);
    let target = if raw.trim().is_empty() {
        String::new()
    } else {
        return_path(host, &raw)
    };
    let mut state = bank.state(&target);
    state["country"] = json!(country);
    if let Some(owner) = owner {
        state["owner"] = json!(owner);
    }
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
    let invalid = || {
        accounts_redirect(
            request,
            "",
            Err((
                Reason::Invalid,
                "No se pudo verificar la respuesta de autorización.",
            )),
        )
    };
    let mut values = std::collections::HashMap::new();
    for (name, value) in form_urlencoded::parse(query.as_bytes()) {
        if matches!(name.as_ref(), "state" | "code" | "error")
            && values.insert(name, value).is_some()
        {
            return invalid();
        }
    }
    let Some(state) = values.get("state").and_then(|state| verify_state(state)) else {
        return invalid();
    };
    let target = state["next_url"].as_str().unwrap_or_default();
    let result = if let Some(error) = values.get("error").filter(|error| !error.is_empty()) {
        let reason = match error.to_ascii_lowercase().as_str() {
            "access_denied" | "denied" | "cancel" | "cancelled" | "canceled" | "user_cancelled"
            | "user_canceled" => Reason::Cancelled,
            _ => Reason::Failed,
        };
        Err((
            reason,
            "La autorización bancaria no se completó. Puedes volver a intentarlo.",
        ))
    } else {
        authorization::complete_or_choose(
            db,
            &state,
            values.get("code").map(AsRef::as_ref),
            client,
            |_, api, choice| choice::offer(state["owner"].as_i64(), api, choice),
        )
    };
    accounts_redirect(request, target, result)
}

fn safe_return_target<'a>(request_host: Option<&str>, raw: &'a str) -> &'a str {
    let target = raw.trim();
    let target = if let Some((scheme, remainder)) = target.split_once("://")
        && matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https")
    {
        let boundary = remainder.find(['/', '?', '#']).unwrap_or(remainder.len());
        let (host, suffix) = remainder.split_at(boundary);
        if Some(host) != request_host {
            return DEFAULT_RETURN;
        }
        if suffix.is_empty() { "/" } else { suffix }
    } else if target.starts_with('/') {
        target
    } else {
        return DEFAULT_RETURN;
    };
    let mut decoded = Cow::Borrowed(target);
    for _ in 0..3 {
        let next = percent_decode_str(&decoded).decode_utf8_lossy();
        if next == decoded {
            break;
        }
        decoded = Cow::Owned(next.into_owned());
    }
    if decoded.starts_with("//") || decoded.contains('\\') || decoded.chars().any(char::is_control)
    {
        return DEFAULT_RETURN;
    }
    target
}

// Filter before signing (the state travels to the provider) and on return
// (older state can still contain the original URL). Only keep plain anchors.
fn return_path(host: Option<&str>, raw: &str) -> String {
    let target = safe_return_target(host, raw);
    let (target, fragment) = target.split_once('#').unwrap_or((target, ""));
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let mut path = if path.is_empty() {
        "/".to_owned()
    } else {
        path.to_owned()
    };
    let mut fields = form_urlencoded::Serializer::new(String::new());
    fields.extend_pairs(
        form_urlencoded::parse(query.as_bytes()).filter(|(name, _)| {
            let name = name.to_ascii_lowercase();
            !name.starts_with("bank_")
                && !matches!(
                    name.as_str(),
                    "tab"
                        | "state"
                        | "code"
                        | "error"
                        | "error_description"
                        | "error_uri"
                        | "session"
                        | "session_id"
                        | "id_token"
                        | "access_token"
                        | "refresh_token"
                        | "token"
                        | "uid"
                        | "iban"
                        | "account_id"
                        | "authorization"
                        | "password"
                        | "client_secret"
                )
        }),
    );
    let query = fields.finish();
    if !query.is_empty() {
        path.push('?');
        path.push_str(&query);
    }
    if !fragment.is_empty()
        && !percent_decode_str(fragment)
            .decode_utf8_lossy()
            .contains(['=', '&', '?', '#'])
    {
        path.push('#');
        path.push_str(fragment);
    }
    path
}

fn accounts_redirect(request: &Request, target: &str, completion: Completion) -> HttpResponse {
    let target = return_path(super::request_header(request, "Host"), target);
    let target = target.as_str();
    let (target, fragment) = target.split_once('#').unwrap_or((target, ""));
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let mut fields = form_urlencoded::Serializer::new(query.to_owned());
    let (notice, result, message, counts) = match completion {
        Ok((Authorized::Choosing, _)) => (
            "choose",
            "choose",
            "Elige dónde vincular cada cuenta.",
            None,
        ),
        Ok((Authorized::Connected, counts)) => (
            "connected",
            "connected",
            "Cuenta bancaria conectada; la sincronización está en cola.",
            Some(counts),
        ),
        Ok((Authorized::Reconnected, counts)) => (
            "reconnected",
            "reconnected",
            "Cuenta bancaria reconectada; la sincronización está en cola.",
            Some(counts),
        ),
        Err((reason, message)) => {
            let result = match reason {
                Reason::Invalid => "invalid",
                Reason::Cancelled => "cancelled",
                Reason::Empty => "empty",
                Reason::Currency => "currency",
                Reason::Unidentified => "unidentified",
                Reason::Duplicate => "duplicate",
                Reason::Changed => "changed",
                Reason::QueueFailed => "queue_failed",
                Reason::Failed => "failed",
            };
            ("error", result, message, None)
        }
    };
    fields
        .append_pair("tab", "accounts")
        .append_pair("bank_notice", notice)
        .append_pair("bank_message", message)
        .append_pair("bank_result", result);
    if let Some(counts) = counts {
        fields
            .append_pair("bank_linked", &counts.linked.to_string())
            .append_pair(
                "bank_skipped_currency",
                &counts.skipped_currency.to_string(),
            )
            .append_pair("bank_skipped_other", &counts.skipped_other.to_string());
    }
    let query = fields.finish().replace('*', "%2A").replace("%7E", "~");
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
