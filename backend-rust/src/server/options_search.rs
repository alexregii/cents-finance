//! HTTP adapters for the legacy options payload and command search API.

use super::http::failure;
use super::{
    HttpResponse, RouteInput, accounts::localize_datetime, body_json, reply, reply_with_headers,
    routing::last_decoded_value,
};
use crate::server::routing::{Route, WRITE, api};
use backend_rust::ledger::catalog;
use serde_json::{Value, json};

pub(super) const ROUTES: &[Route] = &[
    api(
        "/api/options/",
        &[("GET", WRITE, |input| {
            respond(catalog::options(input.connection, &localize_datetime))
        })],
    ),
    api(
        "/api/search/",
        &[
            ("GET", WRITE, |input| {
                respond(catalog::search(input.connection, &get_query(input.query)))
            }),
            ("POST", WRITE, post_search),
        ],
    ),
];

fn post_search(
    RouteInput {
        connection, body, ..
    }: RouteInput<'_>,
) -> HttpResponse {
    let payload = match body_json(body) {
        Ok(value) => value,
        Err(message) => return failure(400, message),
    };
    let query = match payload.get("query") {
        None => "",
        Some(Value::String(value)) => value,
        _ => return failure(400, "La búsqueda no es válida."),
    };
    respond(catalog::search(connection, query))
}

fn respond<E>(result: Result<Value, E>) -> HttpResponse {
    match result {
        Ok(body) => reply(200, body),
        Err(_) => reply_with_headers(
            500,
            json!({"ok":false,"error":"Servicio no disponible."}),
            &[("Cache-Control", "no-store")],
        ),
    }
}

fn get_query(query: &str) -> String {
    last_decoded_value(query, "q")
        .or_else(|| last_decoded_value(query, "query"))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_prefers_the_last_valid_short_form() {
        assert_eq!(get_query("query=two&q=one+two"), "one two");
        assert_eq!(get_query("q=first&q=%FF&query=long"), "first");
        assert_eq!(get_query("q&query=long"), "");
        assert_eq!(get_query("q=%FF&query=long"), "long");
    }
}
