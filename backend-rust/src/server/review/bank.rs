//! Decisions, read model and atomic updates for staged bank transactions.
use super::{Error, Review, ReviewDuplicates, Source, storage};
use backend_rust::json_body::{optional_id, strict_id};
use backend_rust::ledger::{
    Cents, cents_from_sqlite_text, format_cents, money_json as amount_json, read_snapshot,
    signed_amount, write_one,
};
use backend_rust::legacy_duplicates::{Pending, movement_description};
use backend_rust::transaction_fingerprint::{normalized_description, transaction_fingerprint};
use backend_rust::transaction_queries::transaction_json_for_ids;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Map, Value, json};
use std::collections::{BTreeSet, HashMap};

#[cfg(test)]
mod tests;

mod transfers;
pub use transfers::transfer_candidates;

pub fn collection(connection: &Connection, include_review: bool) -> Result<Value, Error> {
    let _snapshot = read_snapshot(connection)?;
    let mut review = Review::new(connection, Source::Bank);
    let categories = review.active_categories()?;
    let mut review_rows = Vec::new();
    let mut unlinked_rows = Vec::new();
    let mut net: Cents = 0;
    let mut warnings = 0;
    let mut suggestions = 0;
    let mut statement = connection.prepare(&format!(
        "{BANK_ROWS}
        WHERE bank.status = 'pending'
           OR (bank.status = 'skipped' AND bank.possible_transfer = 1
               AND bank.transaction_id IS NULL AND bank.fee_transaction_id IS NULL)
        ORDER BY bank.booking_date DESC, bank.created_at DESC"
    ))?;
    let rows = statement
        .query_map([], read_bank_row)?
        .collect::<Result<Vec<_>, _>>()?;
    let reopened = review.reopened(rows.iter().filter_map(|row| row.transaction_id))?;
    for row in rows {
        let pending = row.status == "pending";
        let amount = cents_from_sqlite_text(&row.amount)?;
        if pending && include_review {
            net = net
                .checked_add(signed_amount(&row.kind, amount)?)
                .ok_or(backend_rust::ledger::LedgerError::Overflow)?;
        }
        let linked = row.transaction_id.and_then(|id| reopened.get(&id));
        let item = bank_row_json(
            &mut review,
            row,
            amount,
            linked.unwrap_or(&super::Reopened::default()),
            include_review,
        )?;
        if pending && include_review {
            if item["review"]["warnings"]
                .as_array()
                .is_some_and(|items| !items.is_empty())
            {
                warnings += 1;
            }
            if !item["suggested_category"].is_null() || !item["prediction"].is_null() {
                suggestions += 1;
            }
        }
        if pending {
            review_rows.push(item);
        } else {
            unlinked_rows.push(item);
        }
    }

    let refund_ids = connection
        .prepare("SELECT id FROM ledger_transaction WHERE archived=0 AND kind='expense' AND transfer_group IS NULL ORDER BY date DESC, created_at DESC LIMIT 80")
        ?
        .query_map([], |row| row.get::<_, i64>(0))
        ?
        .collect::<Result<Vec<_>, _>>()
        ?;
    let mut refunds = transaction_json_for_ids(connection, &refund_ids).map_err(storage)?;
    if refunds.len() != refund_ids.len() {
        return Err(Error::Storage(
            "No se pudo serializar el movimiento.".into(),
        ));
    }
    for payload in &mut refunds {
        if let Some(fields) = payload.as_object_mut() {
            fields.remove("can_allocate");
        }
    }
    let mut payload = json!({
        "rows": review_rows, "unlinked_transfers": unlinked_rows,
        "categories": categories, "refund_candidates": refunds,
    });
    if include_review {
        payload["summary"] =
            json!({"net":amount_json(net),"warnings":warnings,"suggestions":suggestions});
    }
    Ok(payload)
}

#[derive(Debug)]
struct BankRow {
    id: i64,
    bank_account_id: i64,
    account_id: i64,
    booking_date: String,
    description: String,
    amount: String,
    kind: String,
    currency: String,
    possibly_independent: bool,
    balance_after_conflicted: bool,
    fingerprint: String,
    possible_duplicate: bool,
    possible_transfer: bool,
    status: String,
    category_id: Option<i64>,
    transaction_id: Option<i64>,
    fee_transaction_id: Option<i64>,
    account_name: String,
    account_active: bool,
    bank_display_name: String,
    prediction: Option<(String, Option<i64>, f64, String, String)>,
}

struct ReviewMovement {
    archived: bool,
    source: String,
    category_id: Option<i64>,
    refund_for_id: Option<i64>,
    date: String,
}
type CategoryRuleState = (
    i64,
    bool,
    String,
    Option<i64>,
    Option<String>,
    Option<String>,
);

// Read all matching bank rows in one pass. A dangling account must fail the
// collection instead of silently removing the row. Commands only target linked rows.
const BANK_ROWS: &str = "
    SELECT bank.id, bank.bank_account_id, bank_account.account_id, bank.booking_date,
           bank.description, CAST(bank.amount AS TEXT), bank.kind, bank.currency,
           CASE WHEN bank.kind='expense' AND bank.balance_after_amount IS NOT NULL
                  AND NOT bank.balance_after_conflicted AND bank.balance_after_currency=bank.currency
                THEN EXISTS (
                    SELECT 1 FROM ledger_banktransaction b
                    WHERE b.bank_account_id=bank.bank_account_id AND b.fingerprint=bank.fingerprint
                      AND b.booking_date=bank.booking_date AND b.amount=CAST(bank.amount AS TEXT)
                      AND b.kind='expense' AND b.currency=bank.currency
                      AND b.balance_after_currency=bank.balance_after_currency
                      AND b.balance_after_conflicted=0 AND b.id<>bank.id
                      AND b.balance_after_amount<>CAST(bank.balance_after_amount AS TEXT)
                ) ELSE 0 END,
           bank.balance_after_conflicted, bank.fingerprint, bank.possible_duplicate,
           bank.possible_transfer, bank.status, bank.category_id, bank.transaction_id,
           bank.fee_transaction_id, account.name, bank_account.display_name,
           prediction.model_name, prediction.category_id, prediction.confidence,
           prediction.reason, prediction.status, account.active, edited.description, edited.fingerprint
    FROM ledger_banktransaction bank
    LEFT JOIN ledger_bankaccount bank_account ON bank_account.id = bank.bank_account_id
    LEFT JOIN ledger_account account ON account.id = bank_account.account_id
    LEFT JOIN ledger_categoryprediction prediction ON prediction.bank_transaction_id = bank.id
    LEFT JOIN ledger_transaction edited ON edited.id=bank.transaction_id AND bank.status='pending'
        AND edited.source='enable_banking' AND edited.archived=1 AND edited.description<>bank.description
        AND (SELECT COUNT(*) FROM ledger_transactionallocation WHERE transaction_id=edited.id)>1";

fn read_bank_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<BankRow> {
    let mut entry = BankRow {
        id: row.get(0)?,
        bank_account_id: row.get(1)?,
        account_id: row.get(2)?,
        booking_date: row.get(3)?,
        description: row.get(4)?,
        amount: row.get(5)?,
        kind: row.get(6)?,
        currency: row.get(7)?,
        possibly_independent: row.get(8)?,
        balance_after_conflicted: row.get(9)?,
        fingerprint: row.get(10)?,
        possible_duplicate: row.get(11)?,
        possible_transfer: row.get(12)?,
        status: row.get(13)?,
        category_id: row.get(14)?,
        transaction_id: row.get(15)?,
        fee_transaction_id: row.get(16)?,
        account_name: row.get(17)?,
        bank_display_name: row.get(18)?,
        prediction: match row.get::<_, Option<String>>(19)? {
            Some(model) => Some((
                model,
                row.get(20)?,
                row.get(21)?,
                row.get(22)?,
                row.get(23)?,
            )),
            None => None,
        },
        account_active: row.get(24)?,
    };
    // A verified edit belongs in the preview, duplicate check and restore. Keep the provider row intact.
    if let Some(edited) = row.get::<_, Option<String>>(25)?
        && edited != movement_description(&entry.description)
        && let Ok(amount) = cents_from_sqlite_text(&entry.amount)
        && transaction_fingerprint(
            entry.account_id,
            &entry.booking_date,
            &edited,
            amount,
            &entry.kind,
        ) == row.get::<_, String>(26)?
    {
        entry.description = edited;
    }
    Ok(entry)
}

impl BankRow {
    fn rule_target(&self, amount: Cents, no_warnings: bool) -> super::rules::RuleTarget<'_> {
        super::rules::RuleTarget {
            source: "bank",
            id: self.id,
            container: self.bank_account_id,
            account: self.account_id,
            date: &self.booking_date,
            description: &self.description,
            amount,
            kind: &self.kind,
            category: self.category_id,
            pending_unlinked: self.status == "pending"
                && self.transaction_id.is_none()
                && self.fee_transaction_id.is_none(),
            can_suggest: no_warnings && self.currency == "EUR",
            predicted_category: self.prediction.as_ref().and_then(|p| p.1),
        }
    }
}

pub fn check_rule_target(
    connection: &Connection,
    id: i64,
    rule: &super::rules::Rule,
    destination: &Value,
    version: &str,
    suggestion_rules: Option<&[super::rules::Rule]>,
) -> rusqlite::Result<Option<super::rules::RuleEdit>> {
    let Some(row) = load_bank_row(connection, id)? else {
        return Ok(None);
    };
    let Ok(amount) = cents_from_sqlite_text(&row.amount) else {
        return Ok(None);
    };
    let no_warnings = suggestion_rules.is_some()
        && row.warnings(row.possible_duplicate).is_empty()
        && !ReviewDuplicates::matches_one(
            connection,
            row.account_id,
            Pending::Bank(row.id),
            &row.fingerprint,
            &row.canonical(amount),
            &row.booking_date,
            &row.kind,
        )?;
    Ok(row
        .rule_target(amount, no_warnings)
        .check(rule, destination, version, suggestion_rules))
}

fn load_bank_row(connection: &Connection, id: i64) -> rusqlite::Result<Option<BankRow>> {
    connection
        .query_row(
            &format!("{BANK_ROWS} WHERE bank.id = ?1 AND account.id IS NOT NULL"),
            [id],
            read_bank_row,
        )
        .optional()
}

fn bank_row_json(
    review: &mut Review,
    row: BankRow,
    amount: Cents,
    reopened: &super::Reopened,
    include_review: bool,
) -> Result<Value, Error> {
    let category = row.category_id.map(|id| review.category(id)).transpose()?;
    let split = reopened.split();
    let (suggestion, prediction) = match &row.prediction {
        Some((model, id, confidence, reason, status)) if !split => {
            let category = id.map(|id| review.category(id)).transpose()?;
            let prediction = json!({
                "model_name": model, "category": category, "confidence": confidence,
                "reason": reason, "status": status,
            });
            (category, Some(prediction))
        }
        _ => (None, None),
    };
    let pending = row.status == "pending";
    let comparison = if pending && include_review {
        review.duplicates.comparison(
            review.db,
            row.account_id,
            Pending::Bank(row.id),
            &row.fingerprint,
            &row.canonical(amount),
        )?
    } else {
        None
    };
    let duplicate = row.possible_duplicate
        || comparison.is_some()
        || (pending
            && !include_review
            && dynamic_duplicate(review.db, &row, amount, &mut review.duplicates)?);
    let warnings = if include_review {
        row.warnings(duplicate)
    } else {
        Vec::new()
    };
    let (rule_matches, category_suggestion) = if split {
        Default::default()
    } else {
        review.matching_rules(row.rule_target(amount, warnings.is_empty()), include_review)?
    };
    let independent = pending && row.possibly_independent;
    let account = review.account(row.account_id)?;
    let category = if split { None } else { category };
    let mut payload = json!({
        "id":row.id,
        "bank_account":{"id":row.bank_account_id,"display_name":row.bank_display_name,"account":account},
        "booking_date":row.booking_date,"description":row.description,"amount":amount_json(amount),"kind":row.kind,"currency":row.currency,
        "category":category,
        "category_rule_matches":rule_matches,
        "suggested_category":category.as_ref().or(suggestion.as_ref()),
        "prediction":prediction,
        "possible_duplicate":duplicate,
        "possible_transfer":row.possible_transfer,
        "possibly_independent":independent,
        "balance_after_conflicted":row.balance_after_conflicted,
        "fee_transaction_id":row.fee_transaction_id,
        "status":row.status,
    });
    if include_review {
        payload["category_suggestion"] = category_suggestion;
        payload["comparison"] = comparison.unwrap_or(Value::Null);
        payload["review"] = super::policy(
            Source::Bank,
            pending,
            split,
            &row.kind,
            &warnings,
            transfers::can_link(&row, amount),
        );
    }
    Ok(reopened.apply(row.transaction_id, payload))
}

/// Existence precedes decoding the request, even if its JSON is malformed.
pub fn require_row(db: &Connection, id: i64) -> Result<(), Error> {
    if id <= 0 {
        return Err(Error::Invalid("Identificador bancario no válido.".into()));
    }
    let exists: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_banktransaction WHERE id=?1)",
        [id],
        |row| row.get(0),
    )?;
    if exists {
        Ok(())
    } else {
        Err(Error::Missing(String::new()))
    }
}

pub fn apply(
    connection: &mut Connection,
    id: i64,
    action: &str,
    payload: &Map<String, Value>,
) -> Result<Value, Error> {
    if action == "transfer" {
        let (removed, message) = transfers::transfer_action(connection, id, payload)?;
        return Ok(json!({"ok":true, "removed":removed, "message":message}));
    }
    let remember = payload.get("remember_category");
    if remember.is_some_and(|value| !value.is_boolean()) {
        return Err(Error::Invalid(
            "La opción para recordar la categoría no es válida.".into(),
        ));
    }
    let (removed, mut message, mut warning) = row_action(
        connection,
        id,
        action,
        payload,
        &mut ReviewDuplicates::default(),
    )?;
    let mut warning_code = None;
    if remember == Some(&Value::Bool(true))
        && let Ok(Some(row)) = load_bank_row(connection, id)
        && let Some(category_id) = parse_optional_id(payload.get("category"), "")
            .ok()
            .flatten()
            .or(row.category_id)
    {
        match remember_category_rule(connection, &row.description, &row.kind, category_id) {
            Ok(true) => {}
            Ok(false) => {
                warning_code = Some("rule_kept");
                warning = "La regla existente no se modificó: conserva sus filtros para no ampliar su alcance.".into();
            }
            Err(_) => {
                warning_code = Some("rule_failed");
                warning =
                    "El movimiento quedó procesado, pero no se pudo guardar la regla de categoría."
                        .into();
            }
        }
    }
    if !warning.is_empty() {
        message.push(' ');
        message.push_str(&warning);
    }
    let mut response = json!({"ok":true, "removed":removed, "message":message, "warning":warning});
    if let Some(code) = warning_code {
        response["warning_code"] = json!(code);
    }
    Ok(response)
}

fn row_action(
    connection: &mut Connection,
    id: i64,
    action: &str,
    payload: &Map<String, Value>,
    duplicates: &mut ReviewDuplicates,
) -> Result<(Vec<i64>, String, String), Error> {
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let row = load_bank_row(&tx, id)?
        .ok_or_else(|| Error::Missing("Movimiento bancario no encontrado.".into()))?;
    let category_id = parse_optional_id(payload.get("category"), "La categoría no es válida.")?;
    if let Some(category) = category_id {
        validate_category(&tx, category, &row.kind, row.transaction_id)?;
    }
    let raw_refund = payload
        .get("refund_for")
        .filter(|value| !value.is_null() && value.as_str() != Some(""));
    if raw_refund.is_some_and(Value::is_boolean) {
        return Err(Error::Invalid("El gasto de reembolso no es válido.".into()));
    }
    if raw_refund.is_some() && row.kind != "income" {
        return Err(Error::Invalid(
            "Solo un ingreso puede marcarse como reembolso.".into(),
        ));
    }
    let refund_id = parse_optional_id(raw_refund, "El gasto de reembolso no es válido.")?;
    if let Some(refund) = refund_id {
        let valid:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM ledger_transaction WHERE id=?1 AND kind='expense' AND transfer_group IS NULL AND (archived=0 OR id=(SELECT refund_for_id FROM ledger_transaction WHERE id=?2)))",params![refund,row.transaction_id],|r|r.get(0))?;
        if !valid {
            return Err(Error::Invalid("El gasto de reembolso no es válido.".into()));
        }
    }
    if action == "skip" {
        let message = match row.status.as_str() {
            "pending" => {
                write_one(
                    &tx,
                    "UPDATE ledger_banktransaction SET status='skipped' WHERE id=?1 AND status='pending'",
                    [id],
                )?;
                tx.commit()?;
                "Movimiento omitido."
            }
            "skipped" => "Movimiento omitido.",
            "imported" => "Movimiento importado.",
            _ => return Err(Error::Invalid("El movimiento ya no está pendiente.".into())),
        };
        return Ok((vec![id], message.into(), String::new()));
    }
    if !matches!(action, "confirm" | "force" | "import") {
        return Err(Error::Invalid("Acción bancaria no válida.".into()));
    }
    let existing = row.transaction_id.map(|id| {
        tx.query_row(
            "SELECT archived,source,category_id,refund_for_id,date FROM ledger_transaction WHERE id=?1",
            [id],
            |row| Ok(ReviewMovement {
                archived: row.get(0)?,
                source: row.get(1)?,
                category_id: row.get(2)?,
                refund_for_id: row.get(3)?,
                date: row.get(4)?,
            }),
        ).map_err(Error::from)
    }).transpose()?;
    if row.status == "imported" {
        let movement = existing.ok_or_else(|| {
            Error::Invalid("El movimiento importado no tiene una transacción asociada.".into())
        })?;
        if category_id.is_some() && category_id != movement.category_id {
            return Err(Error::Invalid(
                "La categoría no coincide con el movimiento ya importado.".into(),
            ));
        }
        if let Some(refund) = refund_id {
            if movement.refund_for_id != Some(refund) {
                return Err(Error::Conflict(
                    "El reembolso no coincide con el movimiento ya importado.".into(),
                ));
            }
        } else if payload.contains_key("refund_for") && movement.refund_for_id.is_some() {
            return Err(Error::Conflict(
                "El reembolso ya está importado con otro gasto vinculado.".into(),
            ));
        }
        update_category_prediction(&tx, &row, movement.category_id)?;
        tx.commit()?;
        return Ok((vec![id], "Movimiento importado.".into(), String::new()));
    }
    if row.status != "pending" {
        return Err(Error::Invalid("El movimiento ya no está pendiente.".into()));
    }
    let force = action != "confirm";
    if !force {
        duplicates.refresh_after_external_writes(&tx)?;
    }
    if !force && row.requires_review(&tx, duplicates)? {
        return Err(Error::Invalid(
            "El movimiento requiere revisión manual.".into(),
        ));
    }
    if existing
        .as_ref()
        .is_some_and(|movement| !movement.archived || movement.source != "enable_banking")
    {
        return Err(Error::Conflict(
            "El movimiento reabierto ya no está disponible para esta fila bancaria.".into(),
        ));
    }
    let amount = cents_from_sqlite_text(&row.amount)?;
    if row.currency != "EUR" || !row.valid_booking(amount) {
        return Err(transfers::invalid_entry());
    }
    let description = movement_description(&row.description);
    let persisted_refund = existing
        .as_ref()
        .and_then(|movement| movement.refund_for_id);
    let has_allocations = has_reopened_allocations(&tx, row.transaction_id)?;
    if has_allocations {
        let original = tx
            .query_row(
                "SELECT account_id,kind,CAST(amount AS TEXT),date,description FROM ledger_transaction WHERE id=?1",
                [row.transaction_id],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?)),
            )
            ?;
        if original.0 != row.account_id
            || original.1 != row.kind
            || cents_from_sqlite_text(&original.2)? != amount
            || original.3 != row.booking_date
            || (original.4 != description
                && !row.description.chars().take(180).eq(original.4.chars()))
        {
            return Err(Error::Conflict("La fila bancaria cambió; no se pueden conservar las partidas del movimiento reabierto.".into()));
        }
        if category_id.is_some() {
            return Err(Error::Conflict(
                "Un movimiento repartido debe reconfirmarse sin asignar una categoría única."
                    .into(),
            ));
        }
        if persisted_refund.is_some() && payload.contains_key("refund_for") {
            if refund_id.is_none() {
                return Err(Error::Conflict(
                    "El reembolso repartido debe reconfirmarse con su gasto vinculado.".into(),
                ));
            }
            if refund_id != persisted_refund {
                return Err(Error::Conflict(
                    "El reembolso repartido debe conservar el gasto vinculado.".into(),
                ));
            }
        }
    }
    let effective_category = if has_allocations {
        None
    } else {
        category_id.or(row.category_id)
    };
    if category_id.is_none()
        && let Some(category) = effective_category
    {
        validate_category(&tx, category, &row.kind, row.transaction_id)?;
    }
    let effective_refund = if payload.contains_key("refund_for") {
        refund_id
    } else {
        persisted_refund
    };
    if let Some(refund) = effective_refund
        && !existing.as_ref().is_some_and(|movement| {
            movement.refund_for_id == Some(refund) && movement.date == row.booking_date
        })
    {
        let expense_date: String = tx.query_row(
            "SELECT date FROM ledger_transaction WHERE id=?1",
            [refund],
            |expense| expense.get(0),
        )?;
        if row.booking_date < expense_date {
            return Err(Error::Invalid(
                "El reembolso no puede ser anterior al gasto original.".into(),
            ));
        }
    }
    if description.is_empty() {
        return Err(Error::Invalid("Este campo no puede estar vacío.".into()));
    }
    let fingerprint = transaction_fingerprint(
        row.account_id,
        &row.booking_date,
        &description,
        amount,
        &row.kind,
    );
    let movement_id = if let Some(tid) = row.transaction_id {
        write_one(
            &tx,
            "UPDATE ledger_transaction SET kind=?1,amount=?2,account_id=?3,date=?4,description=?5,
             category_id=?6,refund_for_id=?7,fingerprint=?8,archived=0,
             updated_at=strftime('%Y-%m-%d %H:%M:%f','now')
             WHERE id=?9 AND archived=1 AND source='enable_banking'",
            params![
                row.kind,
                format_cents(amount),
                row.account_id,
                row.booking_date,
                description,
                effective_category,
                effective_refund,
                fingerprint,
                tid
            ],
        )?;
        tid
    } else {
        tx.prepare(
            "INSERT INTO ledger_transaction (kind,amount,account_id,date,description,category_id,refund_for_id,notes,
                source,transfer_group,recurring_occurrence_id,fingerprint,archived,created_at,updated_at,allocation_revision)
             VALUES (?1,?2,?3,?4,?5,?6,?7,'','enable_banking',NULL,NULL,?8,0,
                   strftime('%Y-%m-%d %H:%M:%f','now'),strftime('%Y-%m-%d %H:%M:%f','now'),0)",
        )?
        .insert(params![
            row.kind, format_cents(amount), row.account_id, row.booking_date, description,
            effective_category, effective_refund, fingerprint,
        ])?
    };
    backend_rust::recurrence_schedule::match_recurring_occurrence(&tx, movement_id)
        .map_err(storage)?;
    backend_rust::financial_read_models::invalidate_aggregates(&tx, movement_id)
        .map_err(storage)?;
    write_one(
        &tx,
        "UPDATE ledger_banktransaction SET transaction_id=?1,category_id=?2,status='imported',
         possible_transfer=0 WHERE id=?3 AND status='pending'",
        params![movement_id, effective_category, id],
    )?;
    update_category_prediction(&tx, &row, effective_category)?;
    tx.commit()?;
    Ok((vec![id], "Movimiento importado.".into(), String::new()))
}
fn validate_category(
    connection: &Connection,
    category: i64,
    kind: &str,
    movement: Option<i64>,
) -> Result<(), Error> {
    let matches = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_category WHERE id=?1 AND kind=?2
         AND (active=1 OR id=(SELECT category_id FROM ledger_transaction WHERE id=?3)))",
        params![category, kind, movement],
        |row| row.get::<_, bool>(0),
    )?;
    if !matches {
        return Err(Error::Invalid(
            "La categoría no corresponde al tipo de movimiento.".into(),
        ));
    }
    Ok(())
}
fn update_category_prediction(
    tx: &Connection,
    row: &BankRow,
    category: Option<i64>,
) -> Result<(), Error> {
    if let Some((_, predicted, _, _, current_status)) = &row.prediction {
        let status = if *predicted == category {
            "accepted"
        } else {
            "rejected"
        };
        if current_status != status {
            write_one(
                tx,
                "UPDATE ledger_categoryprediction SET status=?1,updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE bank_transaction_id=?2",
                params![status, row.id],
            )?;
        }
    }
    Ok(())
}

pub fn bulk_action(
    connection: &mut Connection,
    payload: &Map<String, Value>,
) -> Result<Value, Error> {
    let action = payload.get("action").and_then(Value::as_str).unwrap_or("");
    if action == "transfer" {
        return Err(Error::Invalid(
            "Selecciona una pareja y confirma su preview antes de enlazar el traspaso.".into(),
        ));
    }
    if !matches!(action, "confirm" | "force" | "skip" | "import_safe") {
        return Err(Error::Invalid("Acción bancaria no válida.".into()));
    }
    let selected = match payload.get("rows") {
        None if action == "import_safe" => None,
        Some(Value::Array(rows)) if !rows.is_empty() && rows.len() <= 500 => Some(
            rows.iter()
                .map(strict_id)
                .collect::<Option<BTreeSet<_>>>()
                .filter(|ids| ids.len() == rows.len())
                .ok_or_else(|| {
                    Error::Invalid("La selección contiene identificadores no válidos.".into())
                })?,
        ),
        _ => {
            return Err(Error::Invalid(
                "Selecciona entre 1 y 500 movimientos visibles.".into(),
            ));
        }
    };
    let category_map = match payload.get("categories") {
        None => HashMap::new(),
        Some(Value::Object(categories)) => {
            let mut parsed = HashMap::new();
            for (key, value) in categories {
                let id = canonical_positive_id(key).ok_or_else(|| {
                    Error::Invalid("Las categorías de los movimientos no son válidas.".into())
                })?;
                let category = parse_optional_id(
                    Some(value),
                    "Las categorías de los movimientos no son válidas.",
                )?;
                parsed.insert(id, category);
            }
            parsed
        }
        Some(_) => {
            return Err(Error::Invalid(
                "Las categorías de los movimientos no son válidas.".into(),
            ));
        }
    };
    let selected_json = selected.as_ref().map(|ids| json!(ids).to_string());
    let ids = connection
        .prepare(
            "SELECT id FROM ledger_banktransaction WHERE status = 'pending'
         AND (?1 IS NULL OR id IN (SELECT value FROM json_each(?1)))
         ORDER BY booking_date DESC, created_at DESC",
        )?
        .query_map([selected_json], |row| row.get::<_, i64>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut duplicates = ReviewDuplicates::default();
    let import_safe = action == "import_safe";
    if import_safe {
        duplicates.refresh_after_external_writes(connection)?;
    }
    let confirm = matches!(action, "confirm" | "import_safe");
    let mut rows = Vec::new();
    for id in ids {
        let Some(row) = load_bank_row(connection, id)? else {
            continue;
        };
        if row.status != "pending" {
            continue;
        }
        if import_safe && row.requires_review(connection, &mut duplicates)? {
            continue;
        }
        rows.push(row);
    }
    let mut failed = Vec::new();
    let mut removed = Vec::new();
    for row in rows {
        let id = row.id;
        let category = category_map.get(&id).copied().flatten().or_else(|| {
            if confirm {
                row.category_id
                    .or_else(|| row.prediction.as_ref().and_then(|p| p.1))
            } else {
                None
            }
        });
        if confirm
            && (category.is_none() || has_reopened_allocations(connection, row.transaction_id)?)
        {
            failed.push(id);
            continue;
        }
        if let Some(category_id) = category
            && let Err(error) =
                validate_category(connection, category_id, &row.kind, row.transaction_id)
        {
            if !matches!(error, Error::Invalid(_)) {
                return Err(error);
            }
            failed.push(id);
            continue;
        }
        let mut item = Map::new();
        item.insert(
            "category".into(),
            category.map_or(Value::Null, |id| json!(id)),
        );
        match row_action(
            connection,
            id,
            if import_safe { "confirm" } else { action },
            &item,
            &mut duplicates,
        ) {
            Ok(_) => removed.push(id),
            Err(error @ Error::Storage(_)) => return Err(error),
            Err(_) => failed.push(id),
        }
    }
    if import_safe {
        if let Some(selected) = selected {
            let processed: BTreeSet<_> = removed.iter().copied().collect();
            failed = selected
                .into_iter()
                .filter(|id| !processed.contains(id))
                .collect();
        }
        failed.sort_unstable();
    }
    let mut message = format!("{} movimientos procesados.", removed.len());
    if !failed.is_empty() {
        message.push_str(&format!(" {} requieren revisión individual.", failed.len()));
    }
    Ok(json!({"ok":true,"removed":removed,"failed":failed,"message":message}))
}

fn has_reopened_allocations(
    connection: &Connection,
    transaction_id: Option<i64>,
) -> Result<bool, Error> {
    let Some(id) = transaction_id else {
        return Ok(false);
    };
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM ledger_transaction movement
             JOIN ledger_transactionallocation allocation ON allocation.transaction_id=movement.id
             WHERE movement.id=?1 AND movement.archived=1)",
            [id],
            |row| row.get(0),
        )
        .map_err(Error::from)
}

impl BankRow {
    fn valid_booking(&self, amount: Cents) -> bool {
        super::valid_booking(&self.kind, amount)
            && backend_rust::ledger::calendar::complete_date(&self.booking_date).is_some()
    }

    fn canonical(&self, amount: Cents) -> String {
        transaction_fingerprint(
            self.account_id,
            &self.booking_date,
            &movement_description(&self.description),
            amount,
            &self.kind,
        )
    }

    fn warnings(&self, duplicate: bool) -> Vec<&'static str> {
        [
            (duplicate, "possible-duplicate"),
            (self.possibly_independent, "possibly-independent"),
            (self.possible_transfer, "possible-transfer"),
            (self.balance_after_conflicted, "balance-after-conflicted"),
        ]
        .into_iter()
        .filter_map(|(active, code)| active.then_some(code))
        .collect()
    }

    fn requires_review(
        &self,
        db: &Connection,
        duplicates: &mut ReviewDuplicates,
    ) -> Result<bool, Error> {
        Ok(!self.warnings(self.possible_duplicate).is_empty()
            || dynamic_duplicate(db, self, cents_from_sqlite_text(&self.amount)?, duplicates)?)
    }
}

fn dynamic_duplicate(
    connection: &Connection,
    row: &BankRow,
    amount: Cents,
    duplicates: &mut ReviewDuplicates,
) -> rusqlite::Result<bool> {
    duplicates.matches(
        connection,
        row.account_id,
        Pending::Bank(row.id),
        &row.fingerprint,
        &row.canonical(amount),
    )
}

fn parse_optional_id(value: Option<&Value>, message: &str) -> Result<Option<i64>, Error> {
    optional_id(value.unwrap_or(&Value::Null)).map_err(|_| Error::Invalid(message.into()))
}

fn canonical_positive_id(value: &str) -> Option<i64> {
    let id = value.parse::<i64>().ok()?;
    (id > 0 && id.to_string() == value).then_some(id)
}

fn remember_category_rule(
    connection: &mut Connection,
    description: &str,
    kind: &str,
    category_id: i64,
) -> Result<bool, Error> {
    if description.is_empty() {
        return Ok(false);
    }
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    validate_category(&tx, category_id, kind, None)?;
    let normalized: String = normalized_description(description)
        .chars()
        .take(180)
        .collect();
    let existing: Option<CategoryRuleState> =
        tx
            .query_row(
                "SELECT id,active,match_mode,account_id,CAST(amount_min AS TEXT),CAST(amount_max AS TEXT) FROM ledger_categoryrule WHERE normalized_description=?1 AND kind=?2",
                params![normalized,kind],
                |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?)),
            )
            .optional()
            ?;
    if let Some((id, active, mode, account, min, max)) = existing {
        if active && mode == "exact" && account.is_none() && min.is_none() && max.is_none() {
            tx
                .execute(
                    "UPDATE ledger_categoryrule SET category_id=?1,active=1,updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=?2",
                    params![category_id,id],
                )
                ?;
            tx.commit()?;
            return Ok(true);
        }
        return Ok(false);
    }
    let description: String = description.chars().take(180).collect();
    let normalized: String = normalized_description(&description)
        .chars()
        .take(180)
        .collect();
    tx
        .execute(
            "INSERT INTO ledger_categoryrule(description,normalized_description,kind,category_id,priority,match_mode,account_id,amount_min,amount_max,active,last_test_result,application_count,created_at,updated_at) VALUES(?1,?2,?3,?4,100,'exact',NULL,NULL,NULL,1,'{}',0,strftime('%Y-%m-%d %H:%M:%f','now'),strftime('%Y-%m-%d %H:%M:%f','now'))",
            params![description,normalized,kind,category_id],
        )
        ?;
    tx.commit()?;
    Ok(true)
}
