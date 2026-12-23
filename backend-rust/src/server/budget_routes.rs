//! CRUD and copy operations share the server's private response policy.
use super::http::failure;
use super::{HttpResponse, RouteInput, body_json, json_response};
use crate::server::routing::{READ, Route, WRITE, api};
use backend_rust::{budgets, json_body::JsonResponse};
use serde_json::Value;
use std::env;

pub(super) const ROUTES: &[Route] = &[
    api("/api/budgets/copy-preview/", &[("GET", READ, preview)]).fallback(Some(READ)),
    api(
        "/api/budgets/copy/",
        &[("POST", WRITE, |input| {
            with_body(input.body, |body| {
                with_secret(|secret| budgets::copy(input.connection, body, secret))
            })
        })],
    ),
    api(
        "/api/budgets/",
        &[("POST", WRITE, |input| {
            with_body(input.body, |body| budgets::create(input.connection, body))
        })],
    ),
    api(
        "/api/budgets/{pk}/",
        &[
            ("PATCH", WRITE, |input| match input.params.pk {
                Some(id) => with_body(input.body, |body| {
                    budgets::update(input.connection, id, body)
                }),
                None => missing_budget(),
            }),
            ("DELETE", WRITE, |input| match input.params.pk {
                Some(id) => json_response(budgets::delete(input.connection, id)),
                None => missing_budget(),
            }),
        ],
    ),
];

fn missing_budget() -> HttpResponse {
    failure(404, "No encontrado.")
}

fn preview(input: RouteInput<'_>) -> HttpResponse {
    let params =
        super::routing::form_pairs(input.query).collect::<std::collections::HashMap<_, _>>();
    let source = params.get("source_month").map(String::as_str).unwrap_or("");
    let target = params.get("target_month").map(String::as_str).unwrap_or("");
    json_response(with_secret(|secret| {
        budgets::preview_copy(input.connection, source, target, secret)
    }))
}

fn with_body(bytes: &[u8], operation: impl FnOnce(&Value) -> JsonResponse) -> HttpResponse {
    match body_json(bytes) {
        Ok(body) => json_response(operation(&body)),
        Err(error) => failure(400, error),
    }
}

fn with_secret(operation: impl FnOnce(&str) -> JsonResponse) -> JsonResponse {
    match env::var("DJANGO_SECRET_KEY") {
        Ok(secret) if !secret.trim().is_empty() => operation(&secret),
        _ => JsonResponse::failure(503, "Servicio no disponible."),
    }
}
