//! HTTP policy and multipart decoding for the CSV review queue.
use super::http::coded_failure;
use super::review::{Error, csv};
use super::{
    HttpResponse, MAX_MULTIPART_BODY_LIMIT, RequestContext, RouteInput, reply, with_csrf_cookie,
};
use crate::server::RoutePolicy;
use crate::server::routing::{READ, Route, WRITE, api};
use backend_rust::json_body::object as json_object;
use rusqlite::Connection;
use serde_json::{Value, json};

const CSV_UPLOAD: RoutePolicy = RoutePolicy {
    body_limit: MAX_MULTIPART_BODY_LIMIT,
    ..WRITE
};
pub(super) const ROUTES: &[Route] = &[
    api("/api/imports/", &[("GET", READ, handle_collection)]).fallback(Some(READ)),
    api("/api/import-profiles/", &[("POST", WRITE, handle_profiles)]),
    api(
        "/api/imports/preview/",
        &[("POST", CSV_UPLOAD, |input| handle_csv(input, true))],
    )
    .body(super::routing::Body::StreamForm)
    .fallback(Some(CSV_UPLOAD)),
    api(
        "/api/imports/upload/",
        &[("POST", CSV_UPLOAD, |input| handle_csv(input, false))],
    )
    .body(super::routing::Body::StreamForm)
    .fallback(Some(CSV_UPLOAD)),
    api(
        "/api/imports/{pk}/",
        &[
            ("GET", READ, |input| {
                let review = super::http::prefers(input.request, r#"include="review""#);
                handle_batch(input, |db, id| csv::batch_detail(db, id, review))
            }),
            ("DELETE", WRITE, |input| {
                handle_batch(input, csv::delete_batch)
            }),
        ],
    ),
    api("/api/imports/{pk}/rows/", &[("GET", READ, handle_rows)]).fallback(Some(READ)),
    api(
        "/api/imports/{pk}/confirm/",
        &[("POST", WRITE, |input| {
            let body = input.body;
            handle_batch(input, |db, id| {
                let fields =
                    backend_rust::json_body::object_or_empty(body).map_err(Error::Invalid)?;
                let expected = fields
                    .get("expected_count")
                    .map(|count| {
                        count
                            .as_u64()
                            .ok_or_else(|| Error::Invalid("Número de filas no válido.".into()))
                    })
                    .transpose()?;
                csv::confirm_safe_batch(db, id, expected)
            })
        })],
    ),
    api("/api/imports/{pk}/bulk/", &[("POST", WRITE, handle_bulk)]),
    api(
        "/api/import-rows/{pk}/{action}/",
        &[("POST", WRITE, handle_row_action)],
    ),
];

fn handle_collection(input: RouteInput<'_>) -> HttpResponse {
    render(input.context, csv::collection(input.connection))
}

fn handle_profiles(input: RouteInput<'_>) -> HttpResponse {
    let result = json_object(input.body)
        .map_err(Error::Invalid)
        .and_then(|payload| csv::create_profile(input.connection, &payload));
    form_response(
        input.context,
        201,
        "csv_profile",
        result.map_err(|error| csv::FormError::Field("__all__", error)),
    )
}

fn handle_csv(input: RouteInput<'_>, preview: bool) -> HttpResponse {
    let result = super::multipart::csv(input.request, CSV_UPLOAD.body_limit, preview)
        .map_err(|message| csv::file_error("malformed", message))
        .and_then(|(fields, file)| {
            let file = file.as_ref().map(|f| (f.name.as_str(), f.bytes.as_slice()));
            if fields.contains_key("layout") || fields.contains_key("preview_id") {
                csv::statement(input.connection, &fields, file, preview)
            } else if preview {
                csv::preview(file)
            } else {
                csv::upload(input.connection, &fields, file)
            }
        });
    form_response(
        input.context,
        if preview { 200 } else { 201 },
        "csv_upload",
        result,
    )
}

fn form_response(
    context: &RequestContext,
    success: u16,
    code: &'static str,
    result: Result<Value, csv::FormError>,
) -> HttpResponse {
    let response = match result {
        Ok(value) => reply(success, value),
        Err(csv::FormError::File(issue)) => reply(
            400,
            json!({
                "ok":false, "code":code, "errors":{"file":[issue.message]},
                "csv_issue":{"reason":issue.reason,"row":issue.row},
            }),
        ),
        Err(csv::FormError::Field(field, error)) => {
            let (status, message) = error.into_parts();
            reply(
                status,
                json!({"ok":false, "code":code, "errors":{field:[message]}}),
            )
        }
    };
    with_csrf_cookie(response, context)
}

fn handle_batch(
    input: RouteInput<'_>,
    action: impl FnOnce(&mut Connection, i64) -> Result<Value, Error>,
) -> HttpResponse {
    let id = input.params.pk.expect("CSV batch route requires pk");
    render(input.context, action(input.connection, id))
}

fn handle_rows(input: RouteInput<'_>) -> HttpResponse {
    let id = input.params.pk.expect("CSV batch route requires pk");
    let param = |name| super::routing::raw_query_value(input.query, name);
    let status = param("status").unwrap_or("");
    let page = param("page")
        .and_then(|v| v.parse().ok())
        .filter(|v| *v > 0)
        .unwrap_or(1);
    let response = match csv::rows(
        input.connection,
        id,
        status,
        page,
        super::http::prefers(input.request, r#"include="review""#),
    ) {
        Ok(value) => reply(200, value),
        Err(error) => {
            let (status, message) = error.into_parts();
            reply(status, json!({"detail":message}))
        }
    };
    with_csrf_cookie(response, input.context)
}

fn handle_row_action(input: RouteInput<'_>) -> HttpResponse {
    let row_id = input.params.pk.expect("CSV row route requires pk");
    let action = input.params.action.expect("CSV row route requires action");
    let result = json_object(input.body)
        .map_err(Error::Invalid)
        .and_then(|payload| csv::row_action(input.connection, row_id, action, &payload));
    render(input.context, result)
}

fn handle_bulk(input: RouteInput<'_>) -> HttpResponse {
    let id = input.params.pk.expect("CSV batch route requires pk");
    let result = json_object(input.body)
        .map_err(Error::Invalid)
        .and_then(|payload| csv::bulk_action(input.connection, id, &payload));
    render(input.context, result)
}

fn render(context: &RequestContext, result: Result<Value, Error>) -> HttpResponse {
    let response = match result {
        Ok(value) => reply(200, value),
        Err(error) => {
            let (status, message) = error.into_parts();
            coded_failure(status, "csv_review", message)
        }
    };
    with_csrf_cookie(response, context)
}
