//! Form and response contracts for manual transaction writes.
use crate::attachments::UploadedAttachment;
use crate::json_body::{ApiResult, ErrorPage, JsonResponse, optional_id};
use crate::transaction_commands::{self as commands, Error};
use rusqlite::Connection;
use serde_json::{Map, Value, json};
use std::path::Path;

fn saved(status: u16, result: Result<commands::Saved, Error>) -> ApiResult {
    match result {
        Ok(saved) => {
            let mut body = json!({"ok":true,"transaction":saved.transaction});
            if saved.reopened {
                body["occurrence_reopened"] = json!(true);
            }
            Ok(JsonResponse::new(status, body))
        }
        Err(error) => failure(error),
    }
}

fn failure(error: Error) -> ApiResult {
    Ok(match error {
        Error::Guard(conflict) => conflict.response(),
        Error::StaleEdit(current) => {
            let mut response = crate::ledger::write_receipt::Conflict::Stale.response();
            response.body["current"] = *current;
            response
        }
        Error::Invalid(message) => JsonResponse::failure(400, message),
        Error::Fields(fields) => JsonResponse::fields(fields),
        Error::Stale => JsonResponse::new(
            409,
            json!({
                "ok":false,"code":"stale_allocation_revision",
                "error":crate::transaction_allocations::TransactionAllocationError::Conflict.to_string()
            }),
        ),
        Error::Reserved => JsonResponse::new(
            409,
            json!({
                "ok":false,"code":"annual_reserve_payment_locked",
                "error":"Reabre el cargo anual antes de cambiar importe, fecha, tipo o cuenta para conservar la reserva."
            }),
        ),
        Error::Changed => JsonResponse::failure(
            409,
            "El movimiento cambió durante la edición; vuelve a cargarlo.",
        ),
        Error::Readback => JsonResponse::failure(
            500,
            "No se pudo comprobar el movimiento. No se ha guardado.",
        ),
        Error::Missing => return Err(ErrorPage::NotFound),
        Error::Storage | Error::Overflow => return Err(ErrorPage::Internal),
    })
}

fn object(payload: &Value) -> Result<&Map<String, Value>, Error> {
    payload
        .as_object()
        .ok_or_else(|| Error::invalid("El cuerpo JSON debe ser un objeto."))
}

fn json_fields(payload: &Value) -> Result<&Map<String, Value>, Error> {
    let fields = object(payload)?;
    for key in ["account", "category", "refund_for"] {
        if let Some(value) = fields.get(key) {
            optional_id(value).map_err(Error::invalid)?;
        }
    }
    if fields
        .get("attachment")
        .is_some_and(|v| !v.is_null() && v != "")
    {
        return Err(Error::attachment(
            "No file was submitted. Check the encoding type on the form.",
        ));
    }
    Ok(fields)
}

pub fn create_transaction(
    db: &mut Connection,
    payload: &Value,
    attachment: Option<&UploadedAttachment>,
    media_root: &Path,
    owner: Option<i64>,
) -> ApiResult {
    let result = object(payload)
        .and_then(|fields| commands::save(db, None, Ok(fields), attachment, media_root, owner));
    saved(201, result)
}

pub fn create_transaction_json(
    db: &mut Connection,
    payload: &Value,
    media_root: &Path,
    owner: Option<i64>,
) -> ApiResult {
    let result = json_fields(payload)
        .and_then(|fields| commands::save(db, None, Ok(fields), None, media_root, owner));
    saved(201, result)
}

pub fn edit_transaction(
    db: &mut Connection,
    id: i64,
    payload: Result<&Value, String>,
    attachment: Option<&UploadedAttachment>,
    media_root: &Path,
    owner: Option<i64>,
) -> ApiResult {
    // An unavailable or locked movement takes precedence over an invalid PATCH body.
    let fields = payload.map_err(Error::Invalid).and_then(json_fields);
    saved(
        200,
        commands::save(db, Some(id), fields, attachment, media_root, owner),
    )
}

pub fn bulk_change_category(db: &mut Connection, payload: &Value) -> ApiResult {
    match commands::recategorize(db, payload) {
        Ok(updated) => Ok(JsonResponse::new(
            200,
            json!({
                "ok":true,"updated":updated,"message":format!("{} movimientos recategorizados.",updated.len())
            }),
        )),
        Err(error) => failure(error),
    }
}
