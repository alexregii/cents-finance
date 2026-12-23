//! HTTP contract for the versioned monthly close.
use super::http::failure;
use super::routing::{Route, WRITE, api, raw_query_value};
use super::{HttpResponse, RouteInput, body_json, reply, with_csrf_cookie};
use backend_rust::monthly_close::{self, CloseError};
use serde_json::{Value, json};

pub(super) const ROUTES: &[Route] = &[api(
    "/api/monthly-closes/",
    &[("GET", WRITE, preview), ("POST", WRITE, submit)],
)];

fn preview(input: RouteInput<'_>) -> HttpResponse {
    let month = raw_query_value(input.query, "month").unwrap_or_default();
    let basis = raw_query_value(input.query, "basis").unwrap_or("analytics");
    let result = monthly_close::preview(input.connection, month, basis).map(|state| (None, state));
    with_csrf_cookie(render(result), input.context)
}

fn submit(input: RouteInput<'_>) -> HttpResponse {
    let result = body_json(input.body)
        .map_err(CloseError::BadRequest)
        .and_then(|payload| monthly_close::create(input.connection, &payload))
        .map(|(created, state)| (Some(created), state));
    with_csrf_cookie(render(result), input.context)
}

fn render(result: Result<(Option<bool>, Value), CloseError>) -> HttpResponse {
    let (status, error) = match result {
        Ok((created, mut state)) => {
            state["ok"] = json!(true);
            if let Some(value) = created {
                state["created"] = json!(value);
            }
            return reply(if created == Some(true) { 201 } else { 200 }, state);
        }
        Err(CloseError::BadRequest(message)) => (400, message),
        Err(CloseError::Conflict(message)) => (409, message),
        Err(CloseError::Internal) => (500, "Servicio no disponible.".into()),
    };
    failure(status, error)
}
