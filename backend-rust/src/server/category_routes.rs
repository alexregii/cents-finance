//! HTTP contract of the category catalog. All mutations finish before rendering.
use super::categories::{self, Error, Result, merge, rules, write};
use super::http::{failure, internal_error, not_found};
use super::{HttpResponse, RouteInput, body_json, reply};
use crate::server::routing::{READ, Route, WRITE, api};
use backend_rust::ledger::django_form_integer;
use rusqlite::Connection;
use serde_json::{Value, json};

pub(super) const ROUTES: &[Route] = &[
    api(
        "/api/categories/",
        &[
            ("GET", READ, |i| respond(categories::list(i.connection))),
            ("POST", WRITE, |i| {
                let result = payload(i.body).and_then(|v| categories::create(i.connection, &v));
                render(
                    201,
                    result.map_err(|error| error.storage("No se pudo crear la categoría.")),
                )
            }),
        ],
    )
    .fallback(None),
    api(
        "/api/categories/{pk}/",
        &[("PATCH", WRITE, |i| {
            respond(write(i.connection, |db| {
                categories::edit(db, i.params.pk.unwrap(), i.body)
            }))
        })],
    ),
    api(
        "/api/categories/{pk}/preview-deactivate/",
        &[("POST", WRITE, |i| {
            respond(
                categories::impact(i.connection, i.params.pk.unwrap())
                    .map(|impact| json!({"ok":true,"impact":impact})),
            )
        })],
    ),
    api(
        "/api/categories/{pk}/deactivate/",
        &[("POST", WRITE, |i| modify(i, categories::deactivate))],
    ),
    api(
        "/api/categories/{pk}/transactions/",
        &[("GET", WRITE, |i| {
            respond(categories::transactions(i.connection, i.params.pk.unwrap()))
        })],
    ),
    api(
        "/api/categories/order/",
        &[("PUT", WRITE, |i| submit(i, categories::order))],
    ),
    api(
        "/api/categories/favorites/",
        &[("PUT", WRITE, |i| submit(i, categories::favorites))],
    ),
    api(
        "/api/categories/duplicates/",
        &[("GET", WRITE, |i| {
            respond(categories::duplicates(i.connection))
        })],
    ),
    api("/api/categories/unused/", &[("GET", WRITE, unused)]),
    api(
        "/api/categories/merge-preview/",
        &[("POST", WRITE, |i| {
            respond(payload(i.body).and_then(|v| merge::preview(i.connection, &v)))
        })],
    ),
    api(
        "/api/categories/merge/",
        &[("POST", WRITE, |i| {
            let user = i
                .context
                .authenticated_user
                .as_ref()
                .map(|user| user.user_id);
            submit(i, |db, v| merge::apply(db, v, user))
        })],
    ),
    api(
        "/api/categories/merge/{pk}/undo/",
        &[("POST", WRITE, |i| modify(i, merge::undo))],
    ),
    api(
        "/api/category-rules/",
        &[
            ("GET", READ, |i| {
                rule_result(rules::list(i.connection), "Reglas no disponibles.")
            }),
            ("POST", WRITE, save_rule),
        ],
    ),
    api(
        "/api/category-rule-applications/",
        &[("GET", READ, history)],
    ),
    api(
        "/api/category-rules/{pk}/",
        &[
            ("PATCH", WRITE, save_rule),
            ("DELETE", WRITE, |i| {
                change_rule(i, rules::delete, "Regla no disponible.")
            }),
        ],
    ),
    api(
        "/api/category-rules/{pk}/apply/",
        &[("POST", WRITE, |i| {
            let body = i.body;
            change_rule(
                i,
                |db, id| rules::apply(db, id, body),
                "No se pudo aplicar la regla.",
            )
        })],
    ),
    api(
        "/api/category-rules/{pk}/preview/",
        &[("POST", WRITE, |i| {
            let body = i.body;
            change_rule(
                i,
                |db, id| rules::preview(db, id, body),
                "No se pudo previsualizar la regla.",
            )
        })],
    ),
    api(
        "/api/category-rules/{pk}/review/",
        &[("POST", WRITE, |i| {
            rule_result(
                rules::apply_review(i.connection, i.params.pk.unwrap(), i.body),
                "No se pudo aplicar la regla a los pendientes.",
            )
        })],
    ),
    api(
        "/api/category-rules/{pk}/undo/{application_id}/",
        &[("POST", WRITE, |i| {
            let application = i.params.application_id.unwrap();
            change_rule(
                i,
                |db, id| rules::undo(db, id, application),
                "No se pudo deshacer la aplicación.",
            )
        })],
    ),
    api(
        "/api/category-rules/order/",
        &[("PUT", WRITE, |i| submit(i, rules::order))],
    ),
    api(
        "/api/category-rules/conflicts/",
        &[("GET", READ, |i| {
            rule_result(rules::conflicts(i.connection), "Reglas no disponibles.")
        })],
    ),
    api(
        "/api/category-rules/from-transaction/{pk}/",
        &[("POST", WRITE, |i| {
            respond(rules::from_transaction(i.connection, i.params.pk.unwrap()))
        })],
    ),
];

fn rule_result(result: Result, message: &'static str) -> HttpResponse {
    respond(result.map_err(|error| error.storage(message)))
}

fn change_rule(
    input: RouteInput<'_>,
    action: impl FnOnce(&Connection, i64) -> Result,
    message: &'static str,
) -> HttpResponse {
    rule_result(
        write(input.connection, |db| action(db, input.params.pk.unwrap())),
        message,
    )
}

fn save_rule(input: RouteInput<'_>) -> HttpResponse {
    let id = input.params.pk;
    let result = write(input.connection, |db| rules::save(db, input.body, id));
    render(if id.is_some() { 200 } else { 201 }, result)
}

fn history(input: RouteInput<'_>) -> HttpResponse {
    let number = |key, default: &str| {
        super::routing::raw_query_value(input.query, key)
            .unwrap_or(default)
            .parse::<i64>()
    };
    let result = match (number("limit", "20"), number("offset", "0")) {
        (Ok(limit), Ok(offset)) => rules::history(input.connection, limit, offset),
        _ => Err(Error::Invalid("Paginación no válida.".into())),
    };
    rule_result(result, "Historial no disponible.")
}

fn unused(input: RouteInput<'_>) -> HttpResponse {
    respond(unused_days(input.query).and_then(|days| categories::unused(input.connection, days)))
}

fn unused_days(query: &str) -> Result<i64> {
    form_urlencoded::parse(query.as_bytes())
        .filter(|(key, _)| key == "days")
        .last()
        .map_or(Ok(365), |(_, value)| django_form_integer(&value, false))
        .map_err(|message| categories::error_field("days", message))
}

fn payload(body: &[u8]) -> Result {
    body_json(body).map_err(Error::Invalid)
}

fn modify(input: RouteInput<'_>, action: fn(&Connection, i64) -> Result) -> HttpResponse {
    respond(write(input.connection, |db| {
        action(db, input.params.pk.unwrap())
    }))
}
fn submit(
    input: RouteInput<'_>,
    action: impl FnOnce(&mut Connection, &Value) -> Result,
) -> HttpResponse {
    respond(payload(input.body).and_then(|value| action(input.connection, &value)))
}
fn respond(value: Result) -> HttpResponse {
    render(200, value)
}

fn render(status: u16, value: Result) -> HttpResponse {
    let error = match value {
        Ok(data) => return reply(status, data),
        Err(error) => error,
    };
    let (status, message) = match error {
        Error::Fields(fields) => return reply(400, json!({"ok":false,"errors":fields})),
        Error::Conflicts(fields) => return reply(409, json!({"ok":false,"errors":fields})),
        Error::Missing => return not_found(),
        Error::Storage => return internal_error(),
        Error::MissingDestination => (404, "La categoría de destino ya no existe."),
        Error::RuleDestinationUnavailable => (
            409,
            "La categoría de destino ya no es compatible. Edita la regla y elige una categoría activa del mismo tipo.",
        ),
        Error::RuleImpactChanged => (
            409,
            "La regla o sus coincidencias han cambiado. Vuelve a probarla antes de aplicar los cambios.",
        ),
        Error::ReviewChanged => (
            409,
            "La regla o los pendientes han cambiado. Actualiza Revisión y vuelve a comprobarlos.",
        ),
        Error::PathOccupied => (
            409,
            "Hay otra categoría activa con el mismo nombre. Renómbrala antes de deshacer la fusión.",
        ),
        Error::MergedDestination => (
            409,
            "Deshaz primero la fusión posterior de la categoría de destino.",
        ),
        Error::NotReversible => (409, "Esta aplicación ya no está disponible para deshacer."),
        Error::Busy => (503, "Base de datos ocupada."),
        Error::Invalid(ref message) => (400, message.as_str()),
        Error::Unavailable(message) => (500, message),
    };
    failure(status, message)
}

#[test]
fn category_unused_rejects_bad_days_and_keeps_the_default() {
    assert_eq!(unused_days("").unwrap(), unused_days("days=365").unwrap());
    assert_eq!(unused_days("days=abc&days=40").unwrap(), 40);
    assert!(matches!(unused_days("days=abc"), Err(Error::Fields(_))));
    let db = Connection::open_in_memory().unwrap();
    assert!(matches!(
        categories::unused(&db, 999999999),
        Err(Error::Fields(_))
    ));
}
