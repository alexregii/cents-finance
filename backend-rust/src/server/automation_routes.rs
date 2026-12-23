use super::http::failure;
use crate::server::routing::{READ, Route, WRITE, api};
use backend_rust::automation::{AutomationSettings, PROMOTION_STATUS, confidence_threshold_field};
use rusqlite::Connection;
use serde_json::json;

use super::{
    HttpResponse, body_json, category_api_datetime, django_form::checkbox, http::internal_error,
    reply,
};

pub(super) const ROUTES: &[Route] = &[api(
    "/api/settings/automation/",
    &[
        ("GET", READ, |input| {
            response(AutomationSettings::load(input.connection))
        }),
        ("PUT", WRITE, |input| put(input.connection, input.body)),
    ],
)];

fn put(connection: &mut Connection, body: &[u8]) -> HttpResponse {
    let payload = match body_json(body) {
        Ok(payload) => payload,
        Err(error) => return failure(400, error),
    };
    let threshold = match confidence_threshold_field(payload.get("confidence_threshold")) {
        Ok(threshold) => threshold,
        Err(error) => {
            return reply(
                400,
                json!({"ok":false,"errors":{"confidence_threshold":[error]}}),
            );
        }
    };
    response(AutomationSettings::update(
        connection,
        checkbox(&payload["llm_enabled"]),
        checkbox(&payload["auto_apply_enabled"]),
        threshold,
    ))
}

fn response(result: rusqlite::Result<AutomationSettings>) -> HttpResponse {
    match result {
        Ok(settings) => reply(
            200,
            json!({
                "ok": true,
                "automation": {
                    "id": settings.id,
                    "llm_enabled": settings.llm_enabled,
                    "auto_apply_enabled": settings.auto_apply_enabled,
                    "auto_apply_effective": false,
                    "promotion_status": PROMOTION_STATUS,
                    "confidence_threshold": settings.confidence_threshold,
                    "updated_at": category_api_datetime(settings.updated_at.as_deref()),
                },
            }),
        ),
        Err(_) => internal_error(),
    }
}
