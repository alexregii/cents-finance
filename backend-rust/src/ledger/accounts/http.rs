//! Public contract of the account and reconciliation endpoints.
use super::{AccountContext, AccountError, AccountResult, DEPENDENCY_LABELS};
use crate::json_body::JsonResponse;
use crate::ledger::balances::{self, BalanceError};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn reply(status: u16, result: AccountResult<Value>) -> AccountResult<JsonResponse> {
    Ok(match result {
        Ok(body) => JsonResponse::new(status, body),
        Err(AccountError::Missing) => JsonResponse::failure(404, "Not found."),
        Err(AccountError::Invalid(message)) => JsonResponse::failure(400, message),
        Err(AccountError::Fields(errors)) => JsonResponse::fields(errors),
        Err(AccountError::Dependencies(dependencies)) => blocked(dependencies),
        Err(error) => return Err(error),
    })
}

pub fn accounts_get(db: &Connection, context: &AccountContext<'_>) -> AccountResult<JsonResponse> {
    let catalog = super::AccountCatalog::load(db, context.localize_datetime, false)?;
    let rows = catalog
        .accounts
        .into_iter()
        .map(|row| row.payload)
        .collect();
    let connections = catalog
        .connections
        .into_iter()
        .map(|row| row.payload)
        .collect();
    let mut body = json!({"banking_configured":context.banking_configured});
    body["accounts"] = Value::Array(rows);
    body["connections"] = Value::Array(connections);
    Ok(JsonResponse::new(200, body))
}

pub fn account_detail_get(
    db: &Connection,
    id: i64,
    context: &AccountContext<'_>,
) -> AccountResult<JsonResponse> {
    account_detail_get_with_actions(db, id, context, false)
}

pub fn account_detail_get_with_actions(
    db: &Connection,
    id: i64,
    context: &AccountContext<'_>,
    include_actions: bool,
) -> AccountResult<JsonResponse> {
    reply(200, super::detail(db, id, context, include_actions))
}

pub fn accounts_post(
    db: &mut Connection,
    body: &[u8],
    context: &AccountContext<'_>,
) -> AccountResult<JsonResponse> {
    save(db, None, body, context)
}

pub fn account_detail_patch(
    db: &mut Connection,
    id: i64,
    body: &[u8],
    context: &AccountContext<'_>,
) -> AccountResult<JsonResponse> {
    save(db, Some(id), body, context)
}

fn save(
    db: &mut Connection,
    id: Option<i64>,
    body: &[u8],
    context: &AccountContext<'_>,
) -> AccountResult<JsonResponse> {
    // A missing account must still win over a malformed PATCH body.
    let fields = crate::json_body::object_or_empty(body);
    let result =
        super::save(db, id, fields, context).map(|account| json!({"ok":true,"account":account}));
    reply(if id.is_some() { 200 } else { 201 }, result)
}

pub fn account_detail_delete(
    db: &mut impl crate::ledger::WriteScope,
    id: i64,
) -> AccountResult<JsonResponse> {
    let result = super::remove(db, id).map(|()| {
        json!({
            "ok":true,"removed":[id],"removed_type":"account","message":"Cuenta eliminada."
        })
    });
    reply(200, result)
}

pub fn account_reconciliations_get(
    db: &Connection,
    id: i64,
    context: &AccountContext<'_>,
) -> AccountResult<JsonResponse> {
    let result = balances::reconciliation_snapshots(db, id, balances::MAX_SNAPSHOTS);
    match result {
        Ok(rows) => {
            let snapshots = rows
                .iter()
                .map(|row| super::snapshot_json(row, context.localize_datetime))
                .collect::<Vec<_>>();
            reply(200, Ok(json!({"snapshots":snapshots})))
        }
        Err(BalanceError::MissingAccount(_)) => reply(200, Err(AccountError::Missing)),
        Err(error) => Err(error.into()),
    }
}

pub fn account_reconciliations_post(
    db: &mut impl crate::ledger::WriteScope,
    id: i64,
    body: &[u8],
    context: &AccountContext<'_>,
) -> AccountResult<JsonResponse> {
    use crate::django_form::string;
    // This endpoint reports a single field error for invalid JSON and missing inputs.
    // The domain checks existence before validation, even for empty forms.
    let fields = crate::json_body::body_json(body).unwrap_or(Value::Null);
    let result = balances::create_reconciliation(
        db,
        id,
        &string(&fields["date"]),
        &string(&fields["statement_balance"]),
        context.local_today,
        context.created_at_utc,
    );
    let payload = match result {
        Ok(row) => {
            Ok(json!({"ok":true,"snapshot":super::snapshot_json(&row,context.localize_datetime)}))
        }
        Err(BalanceError::MissingAccount(_)) => Err(AccountError::Missing),
        Err(
            error @ (BalanceError::InvalidDateOrBalance
            | BalanceError::FutureStatementDate
            | BalanceError::InvalidStatementBalance),
        ) => Err(AccountError::Invalid(error.api_message().into())),
        Err(error) => return Err(error.into()),
    };
    reply(201, payload)
}

fn blocked(dependencies: BTreeMap<&'static str, i64>) -> JsonResponse {
    let present = DEPENDENCY_LABELS
        .iter()
        .filter_map(|(key, singular, plural)| {
            let count = dependencies[key];
            (count > 0).then(|| format!("{count} {}", if count == 1 { singular } else { plural }))
        })
        .collect::<Vec<_>>();
    let error = if present.is_empty() {
        "No se puede eliminar la cuenta porque tiene dependencias asociadas.".to_owned()
    } else {
        format!(
            "No se puede eliminar la cuenta porque tiene {}.",
            present.join(" y ")
        )
    };
    JsonResponse::new(
        400,
        json!({"ok": false, "error": error, "dependencies": dependencies}),
    )
}
