//! HTTP contract for planning. SQLite and the financial rules live in the library.
use super::http::{failure, internal_error, not_found};
use super::routing::{self, READ, Route, WRITE, api};
use super::{HttpResponse, RouteInput, body_json, reply};
use backend_rust::{
    ledger::{calendar::month_end, is_contention},
    planning::{
        self, Problem, liquidity, recurring, savings_goal,
        savings_objectives::{self, Change},
    },
    recurrence_schedule::generate_recurring_occurrences,
    subscriptions,
};
use chrono::{Datelike, NaiveDate, Utc};
use rusqlite::Connection;
use serde_json::{Value, json};

pub(super) const ROUTES: &[Route] = &[
    api(
        "/api/planning/",
        &[("GET", READ, planning), ("OPTIONS", READ, planning)],
    )
    .fallback(Some(READ))
    .legacy_allow(|_| Some("GET, POST")),
    api(
        "/api/planning/calendar/",
        &[("GET", READ, |i| read_month(i, planning::calendar))],
    ),
    api(
        "/api/planning/liquidity/",
        &[("GET", READ, |i| {
            respond(
                liquidity::forecast(i.connection, routing::query_fields(i.query), Utc::now()),
                200,
            )
        })],
    )
    .fallback(Some(READ)),
    api("/api/planning/prepare/", &[("POST", WRITE, prepare)]),
    api(
        "/api/subscription-reviews/",
        &[("POST", WRITE, subscription_review)],
    ),
    api(
        "/api/settings/savings-goal/",
        &[
            ("GET", WRITE, |i| {
                respond(savings_goal::get(i.connection), 200)
            }),
            ("PUT", WRITE, |i| submit(i, 200, savings_goal::update)),
        ],
    ),
    api(
        "/api/recurring-rules/",
        &[("POST", WRITE, |i| {
            submit(i, 201, |db, fields| {
                recurring::create(db, fields, local_today())
            })
        })],
    ),
    api(
        "/api/recurring-rules/{pk}/",
        &[
            ("PATCH", WRITE, |i| {
                respond(
                    recurring::edit(i.connection, i.params.pk.unwrap(), local_today(), || {
                        body_json(i.body)
                    }),
                    200,
                )
            }),
            ("DELETE", WRITE, |i| {
                respond(recurring::pause(i.connection, i.params.pk.unwrap()), 200)
            }),
        ],
    ),
    api(
        "/api/occurrences/{pk}/{action}/",
        &[("POST", WRITE, |i| {
            respond(
                recurring::occurrence(i.connection, i.params.pk.unwrap(), i.params.action.unwrap()),
                200,
            )
        })],
    ),
    api(
        "/api/planning/savings-objectives/",
        &[("POST", WRITE, |i| objectives(i, Change::Create))],
    ),
    api(
        "/api/planning/savings-objectives/{pk}/",
        &[("PATCH", WRITE, |i| {
            let id = i.params.pk.unwrap();
            objectives(i, Change::Edit(id))
        })],
    ),
    api(
        "/api/planning/savings-objectives/{pk}/allocation/",
        &[("PUT", WRITE, |i| {
            let id = i.params.pk.unwrap();
            objectives(i, Change::Assign(id))
        })],
    ),
];

fn subscription_review(input: RouteInput<'_>) -> HttpResponse {
    use subscriptions::ReviewError::*;
    let payload = match body_json(input.body) {
        Ok(payload) => payload,
        Err(message) => return failure(400, message),
    };
    match subscriptions::review(input.connection, &payload, local_today()) {
        Ok((created, answer)) => reply(if created { 201 } else { 200 }, answer),
        Err(Invalid(message)) => failure(400, message),
        Err(Conflict(code, message)) => reply(409, json!({"ok":false,"code":code,"error":message})),
        Err(Storage(error)) if is_contention(&error) => reply(
            503,
            json!({
                "ok":false,"code":"review_busy","error":"No se pudo guardar ahora. Repite la misma decisión."
            }),
        ),
        Err(Storage(_)) => internal_error(),
    }
}

fn submit(
    i: RouteInput<'_>,
    status: u16,
    save: impl FnOnce(&mut Connection, &Value) -> planning::Result,
) -> HttpResponse {
    let result = body_json(i.body)
        .map_err(Problem::Invalid)
        .and_then(|fields| save(i.connection, &fields));
    respond(result, status)
}

fn objectives(i: RouteInput<'_>, change: Change) -> HttpResponse {
    let result = body_json(i.body)
        .map_err(Problem::Invalid)
        .and_then(|fields| savings_objectives::save(i.connection, change, &fields, local_today()));
    match result {
        Ok((created, answer)) => reply(if created { 201 } else { 200 }, answer),
        Err(Problem::Missing) => reply(
            404,
            json!({"ok":false,"error":"La meta ya no existe.","code":"not_found"}),
        ),
        Err(Problem::Invalid(message)) => reply(
            400,
            json!({"ok":false,"error":message,"code":"invalid_request"}),
        ),
        Err(Problem::Storage(error)) if is_contention(&error) => reply(
            503,
            json!({"ok":false,"code":"temporarily_locked","error":"Otro cambio está guardando metas. Reintenta la acción."}),
        ),
        Err(error) => respond(Err(error), 200),
    }
}

fn respond(result: planning::Result, status: u16) -> HttpResponse {
    match result {
        Ok(value) => reply(status, value),
        Err(Problem::Invalid(message)) => failure(400, message),
        Err(Problem::Fields(errors)) => reply(400, json!({"ok":false,"errors":errors})),
        Err(Problem::Waiting) => failure(
            409,
            "La previsión sigue esperando un movimiento real coincidente.",
        ),
        Err(Problem::Missing) => not_found(),
        Err(Problem::Storage(_)) => internal_error(),
        Err(Problem::Conflict(code, message, summary)) => {
            let mut answer = json!({"ok":false,"code":code,"error":message});
            if let Some(summary) = summary {
                answer["summary"] = summary;
            }
            reply(409, answer)
        }
    }
}

fn planning(i: RouteInput<'_>) -> HttpResponse {
    read_month(i, planning::month)
}

fn read_month(
    input: RouteInput<'_>,
    load: impl FnOnce(&Connection, NaiveDate, NaiveDate) -> rusqlite::Result<Value>,
) -> HttpResponse {
    let today = local_today();
    let month = super::routing::form_pairs(input.query)
        .find_map(|(name, value)| (name == "month").then_some(value));
    let Some(start) = selected_month(month.as_deref(), today) else {
        return invalid_month();
    };
    match load(input.connection, start, today) {
        Ok(payload) => reply(200, payload),
        Err(_) => unavailable(),
    }
}

fn invalid_month() -> HttpResponse {
    failure(400, "El mes debe usar el formato AAAA-MM.")
}

fn prepare(
    RouteInput {
        connection, body, ..
    }: RouteInput<'_>,
) -> HttpResponse {
    let body = match body_json(body) {
        Ok(body) => body,
        Err(error) => return failure(400, error),
    };
    let Some(start) = body
        .get("month")
        .and_then(Value::as_str)
        .and_then(|month| selected_month(Some(month), local_today()))
    else {
        return invalid_month();
    };
    let end = month_end(start);
    match generate_recurring_occurrences(connection, start, end) {
        Ok(created) => reply(
            200,
            json!({"ok":true,"month":start.format("%Y-%m").to_string(),"created":created}),
        ),
        Err(_) => unavailable(),
    }
}

fn local_today() -> NaiveDate {
    Utc::now()
        .with_timezone(&backend_rust::ledger::calendar::zone())
        .date_naive()
}
fn selected_month(value: Option<&str>, today: NaiveDate) -> Option<NaiveDate> {
    match value {
        None | Some("") => NaiveDate::from_ymd_opt(today.year(), today.month(), 1),
        Some(value) if value.len() == 7 && value.as_bytes().get(4) == Some(&b'-') => {
            let start = NaiveDate::parse_from_str(&format!("{value}-01"), "%Y-%m-%d").ok()?;
            (start.format("%Y-%m").to_string() == value).then_some(start)
        }
        _ => None,
    }
}
fn unavailable() -> HttpResponse {
    failure(500, "Servicio no disponible.")
}
