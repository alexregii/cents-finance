//! Manual transfer form. The transfer service owns the pair and its financial effects.
use crate::{
    django_form::{INVALID_CHOICE, REQUIRED, empty, push_error, string, validate_description},
    json_body::{JsonResponse, body_json, optional_id},
    ledger::{
        django_form_date, django_positive_money_field,
        transaction_summary::transaction_json_for_ids,
        write,
        write_receipt::{self, Conflict, Intent, Operation},
    },
    transaction_services::{ServiceError, TransferInput, create_transfer},
};
use rusqlite::Connection;
use serde_json::{Map, Value, json};

pub type TransferResponse = JsonResponse;

enum Problem {
    Guard(Conflict),
    Invalid(String),
    Fields(Map<String, Value>),
    Storage,
}

impl From<rusqlite::Error> for Problem {
    fn from(_: rusqlite::Error) -> Self {
        Self::Storage
    }
}

fn active_account(
    db: &Connection,
    id: Option<i64>,
    name: &str,
    errors: &mut Map<String, Value>,
) -> rusqlite::Result<Option<i64>> {
    if let Some(id) = id {
        let active: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM ledger_account WHERE id=?1 AND active=1)",
            [id],
            |row| row.get(0),
        )?;
        if active {
            return Ok(Some(id));
        }
        push_error(errors, name, INVALID_CHOICE);
    } else {
        push_error(errors, name, REQUIRED);
    }
    Ok(None)
}

fn submit(db: &mut Connection, body: &[u8], owner: Option<i64>) -> Result<Vec<Value>, Problem> {
    let fields = body_json(body).map_err(Problem::Invalid)?;
    let source = optional_id(&fields["source_account"]).map_err(|e| Problem::Invalid(e.into()))?;
    let target = optional_id(&fields["target_account"]).map_err(|e| Problem::Invalid(e.into()))?;
    let date = &fields["date"];
    if !empty(date) && !date.is_string() {
        return Err(Problem::Storage);
    }
    write(db, |tx| {
        let intent = match write_receipt::begin(
            tx,
            owner,
            Operation::Transfer,
            fields.as_object().ok_or(Problem::Storage)?,
            None,
        )? {
            Intent::Save(receipt) => receipt,
            Intent::Replay(rows, _) => return Ok(rows),
            Intent::Reject(conflict) => return Err(Problem::Guard(conflict)),
        };
        let mut errors = Map::new();
        let source = active_account(tx, source, "source_account", &mut errors)?;
        let target = active_account(tx, target, "target_account", &mut errors)?;
        if source == target {
            push_error(
                &mut errors,
                "target_account",
                "Selecciona una cuenta diferente.",
            );
        }
        let amount = match django_positive_money_field(fields.get("amount")) {
            Ok(Some(cents)) => Some(cents),
            Ok(None) => {
                push_error(&mut errors, "amount", REQUIRED);
                None
            }
            Err(messages) => {
                errors.insert("amount".into(), json!(messages));
                None
            }
        };
        let parsed = date.as_str().and_then(django_form_date);
        if parsed.is_none() {
            push_error(
                &mut errors,
                "date",
                if empty(date) {
                    REQUIRED
                } else {
                    "Introduzca una fecha válida."
                },
            );
        }
        let description = string(&fields["description"]);
        validate_description(description.trim(), &mut errors);
        let (Some(source), Some(target), Some(amount), Some(date), true) =
            (source, target, amount, parsed, errors.is_empty())
        else {
            return Err(Problem::Fields(errors));
        };

        let (outgoing, incoming, _) = create_transfer(
            tx,
            TransferInput {
                source_account: source,
                target_account: target,
                amount_cents: amount.try_into().map_err(|_| Problem::Storage)?,
                date: &date.to_string(),
                target_date: None,
                description: description.trim(),
                notes: string(&fields["notes"]).trim(),
                source: "manual",
            },
        )
        .map_err(|error| match error {
            ServiceError::Domain(message) => Problem::Invalid(message),
            ServiceError::Storage(_) | ServiceError::Unavailable(_) => Problem::Storage,
        })?;
        let rows =
            transaction_json_for_ids(tx, &[incoming, outgoing]).map_err(|_| Problem::Storage)?;
        if rows.len() != 2 {
            return Err(Problem::Storage);
        }
        if let Some(receipt) = intent {
            receipt.record(tx, incoming, Some(outgoing), false)?;
        }
        Ok(rows)
    })
}

/// The HTTP adapter authenticates first and preserves the historical HTML 500.
pub fn post_transfer(
    connection: &mut Connection,
    body: &[u8],
    owner: Option<i64>,
) -> TransferResponse {
    match submit(connection, body, owner) {
        Err(Problem::Guard(conflict)) => conflict.response(),
        Ok(rows) => JsonResponse::new(201, json!({"ok":true,"transactions":rows})),
        Err(Problem::Invalid(message)) => JsonResponse::failure(400, message),
        Err(Problem::Fields(errors)) => JsonResponse::fields(errors),
        Err(Problem::Storage) => JsonResponse::failure(500, "No se pudo crear el traspaso."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifier_validation_matches_api_form_boundary() {
        assert_eq!(optional_id(&json!("2")), Ok(Some(2)));
        assert!(optional_id(&json!("02")).is_err());
    }

    #[test]
    fn malformed_payload_uses_django_error_envelope() {
        let mut connection = Connection::open_in_memory().unwrap();
        let response = post_transfer(&mut connection, b"[]", None);
        assert_eq!(response.status, 400);
        assert_eq!(
            response.body,
            json!({"ok": false, "error": "El cuerpo JSON debe ser un objeto."})
        );
    }
}
