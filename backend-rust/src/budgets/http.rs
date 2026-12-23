//! Public JSON compatibility boundary. The commands themselves have no HTTP status.
use super::{
    Error, Result,
    copy::{self, Conflict},
};
use crate::json_body::JsonResponse;
use rusqlite::Connection;
use serde_json::{Value, json};

pub fn create(db: &mut Connection, body: &Value) -> JsonResponse {
    response(
        201,
        super::save(db, None, body).map(|budget| json!({"ok":true,"budget":budget})),
    )
}

pub fn update(db: &mut Connection, id: i64, body: &Value) -> JsonResponse {
    response(
        200,
        super::save(db, Some(id), body).map(|budget| json!({"ok":true,"budget":budget})),
    )
}

pub fn delete(db: &mut impl crate::ledger::WriteScope, id: i64) -> JsonResponse {
    response(
        200,
        super::remove(db, id).map(|()| {
            json!({
                "ok":true,"removed":[id],"removed_type":"budget","message":"Presupuesto eliminado."
            })
        }),
    )
}

pub fn preview_copy(db: &Connection, source: &str, target: &str, secret: &str) -> JsonResponse {
    response(200, copy::preview(db, source, target, secret))
}

pub fn copy(db: &mut Connection, body: &Value, secret: &str) -> JsonResponse {
    response(200, copy::confirm(db, body, secret))
}

fn response(success: u16, result: Result<Value>) -> JsonResponse {
    match result {
        Ok(body) => JsonResponse::new(success, body),
        Err(Error::Missing) => JsonResponse::failure(404, "No encontrado."),
        Err(Error::Invalid(message)) => JsonResponse::failure(400, message),
        Err(Error::Fields(fields)) => JsonResponse::fields(fields),
        Err(Error::Storage(_)) => JsonResponse::failure(500, "No se pudo guardar el presupuesto."),
        Err(Error::Conflict(problem)) => {
            let (code, message) = match problem {
                Conflict::BadPreview => {
                    return JsonResponse::failure(
                        409,
                        "La vista previa no es válida. Genera otra.",
                    );
                }
                Conflict::ChangedPreview => {
                    return JsonResponse::failure(409, "La vista previa ha cambiado. Genera otra.");
                }
                Conflict::Source => (
                    "stale_preview",
                    "El presupuesto de origen cambió. Genera una nueva vista previa.",
                ),
                Conflict::Inactive => (
                    "stale_preview",
                    "La categoría ya no está activa para presupuestar.",
                ),
                Conflict::Destination => (
                    "stale_preview",
                    "El presupuesto de destino cambió. Genera una nueva vista previa.",
                ),
                Conflict::InvalidSelection => (
                    "invalid_selection",
                    "Solo puedes copiar categorías activas de gasto.",
                ),
                Conflict::Busy => (
                    "concurrent_change",
                    "Otro cambio está guardando presupuestos. Reintenta la confirmación.",
                ),
                Conflict::Concurrent => (
                    "concurrent_change",
                    "Otro cambio modificó esos presupuestos. Revisa la vista previa.",
                ),
            };
            JsonResponse::new(409, json!({"ok":false,"error":message,"code":code}))
        }
    }
}
