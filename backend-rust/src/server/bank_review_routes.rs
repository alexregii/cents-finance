//! HTTP policy for staged bank transactions.
use super::http::{failure, internal_error, not_found};
use super::review::{Error, bank};
use super::{HttpResponse, RequestContext, RouteInput, reply, with_csrf_cookie};
use crate::server::routing::{READ, Route, WRITE, api};
use backend_rust::json_body::object_or_empty as json_object;
use serde_json::{Value, json};

pub(super) const ROUTES: &[Route] = &[
    api("/api/bank-review/", &[("GET", READ, handle_collection)]),
    api("/api/bank-review/bulk/", &[("POST", WRITE, handle_bulk)]),
    api(
        "/api/bank-review/{pk}/transfer-options/",
        &[("GET", READ, handle_transfer_options)],
    ),
    api(
        "/api/bank-review/{pk}/{action}/",
        &[("POST", WRITE, handle_action)],
    )
    .legacy_allow(|params| (params.action == Some("bulk")).then_some("GET, POST")),
];

fn handle_collection(input: RouteInput<'_>) -> HttpResponse {
    let response = match bank::collection(
        input.connection,
        super::http::prefers(input.request, r#"include="review""#),
    ) {
        Ok(body) => reply(200, body),
        Err(_) => failure(500, "No se pudo cargar la revisión bancaria."),
    };
    with_csrf_cookie(response, input.context)
}

fn handle_transfer_options(input: RouteInput<'_>) -> HttpResponse {
    let id = input.params.pk.unwrap_or_default();
    let result = bank::transfer_candidates(input.connection, id)
        .map(|candidates| json!({"ok":true,"candidates":candidates}));
    render(input.context, result)
}

fn handle_action(input: RouteInput<'_>) -> HttpResponse {
    let id = input.params.pk.unwrap_or_default();
    let action = input.params.action.unwrap_or("");
    let result = bank::require_row(input.connection, id)
        .and_then(|_| json_object(input.body).map_err(Error::Invalid))
        .and_then(|payload| bank::apply(input.connection, id, action, &payload));
    render(input.context, result)
}

fn handle_bulk(input: RouteInput<'_>) -> HttpResponse {
    let result = json_object(input.body)
        .map_err(Error::Invalid)
        .and_then(|payload| bank::bulk_action(input.connection, &payload));
    render(input.context, result)
}

fn render(context: &RequestContext, result: Result<Value, Error>) -> HttpResponse {
    let response = match result {
        Ok(payload) => reply(200, payload),
        Err(Error::Transfer {
            status,
            code,
            message,
        }) => super::http::coded_failure(status, code, message),
        Err(Error::Missing(_)) => not_found(),
        Err(Error::Storage(message)) => {
            eprintln!("No se pudo procesar la revisión bancaria: {message}");
            internal_error()
        }
        Err(error) => {
            let (status, message) = error.into_parts();
            failure(status, message)
        }
    };
    with_csrf_cookie(response, context)
}
