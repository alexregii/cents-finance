//! Atomic writes for manual movements and splits.

use crate::django_form::{INVALID_CHOICE, REQUIRED, push_error, validate_description};
use crate::financial_read_models::{invalidate_after_edit, invalidate_aggregates};
use crate::json_body::strict_id;
use crate::ledger::transactions::StoredTransaction;
use crate::ledger::write_receipt::{self, Conflict, Intent, Operation};
use crate::ledger::{Cents, django_form_date, django_money_field};
use crate::ledger::{format_cents as decimal_text, write_one};
use crate::recurrence_schedule::{PaymentEdit, edited_payment, match_recurring_occurrence};
use crate::transaction_allocations::{self as allocations, TransactionAllocationError};
pub use crate::transaction_fingerprint::transaction_fingerprint;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;
use std::path::Path;

use crate::attachments::UploadedAttachment;

#[derive(Debug)]
pub(crate) enum Error {
    Guard(Conflict),
    StaleEdit(Box<Value>),
    Invalid(String),
    Fields(Map<String, Value>),
    Missing,
    Overflow,
    Stale,
    Changed,
    Reserved,
    Readback,
    Storage,
}
impl Error {
    pub(crate) fn invalid(message: &str) -> Self {
        Self::Invalid(message.to_owned())
    }
    pub(crate) fn attachment(message: &str) -> Self {
        Self::Fields(Map::from_iter([("attachment".into(), json!([message]))]))
    }
}
impl From<rusqlite::Error> for Error {
    fn from(_: rusqlite::Error) -> Self {
        Self::Storage
    }
}
impl From<TransactionAllocationError> for Error {
    fn from(error: TransactionAllocationError) -> Self {
        match error {
            TransactionAllocationError::Invalid(message) => Self::Invalid(message),
            TransactionAllocationError::Conflict => Self::Stale,
            TransactionAllocationError::Sql(_) => Self::Storage,
            TransactionAllocationError::Overflow => Self::Overflow,
        }
    }
}

#[derive(Clone, Debug)]
struct TransactionFields {
    kind: String,
    amount: Cents,
    account_id: i64,
    date: String,
    description: String,
    category_id: Option<i64>,
    refund_for_id: Option<i64>,
    notes: String,
    tag_names: BTreeSet<String>,
}

pub(crate) struct Saved {
    pub transaction: Value,
    pub reopened: bool,
}

fn check_editable(tx: &Transaction<'_>, existing: &StoredTransaction) -> Result<(), Error> {
    let id = existing.movement.id;
    if existing.movement.transfer_group.is_some() {
        return Err(Error::invalid(
            "Los traspasos enlazados no se editan; archívalos y crea uno nuevo.",
        ));
    }
    let fee: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_banktransaction WHERE fee_transaction_id = ?1)",
        [id],
        |row| row.get(0),
    )?;
    if fee {
        return Err(Error::invalid(
            "La comisión forma parte de un traspaso enlazado; reabre el origen bancario para modificarla.",
        ));
    }
    Ok(())
}

pub(crate) fn recategorize(db: &mut Connection, payload: &Value) -> Result<Vec<i64>, Error> {
    let invalid = || Error::invalid("Selecciona movimientos y una categoría válida.");
    // Undo may restore an uncategorized movement, never clear an entire batch.
    let category = match payload.get("category") {
        Some(Value::Null)
            if payload
                .get("expected_category")
                .and_then(strict_id)
                .is_some() =>
        {
            None
        }
        value => Some(value.and_then(strict_id).ok_or_else(invalid)?),
    };
    let ids = match payload.get("rows") {
        None => BTreeSet::new(),
        Some(Value::Array(rows)) => rows
            .iter()
            .map(strict_id)
            .collect::<Option<BTreeSet<_>>>()
            .ok_or_else(invalid)?,
        _ => return Err(invalid()),
    };
    if ids.is_empty() {
        return Err(Error::invalid("Selecciona al menos un movimiento."));
    }

    if category.is_none() && ids.len() != 1 {
        return Err(invalid());
    }

    // Inline edits and undo must not replace a newer categorization from
    // another tab. Existing bulk clients omit the optional precondition.
    let expected = match payload.get("expected_category") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(value) => Some(Some(strict_id(value).ok_or_else(invalid)?)),
    };
    crate::ledger::write(db, |tx| {
        let kind =
            match category {
                Some(id) => Some(category_kind(tx, id, None)?.ok_or_else(|| {
                    Error::invalid("La categoría seleccionada no está disponible.")
                })?),
                None => None,
            };
        let ids_json = json!(ids).to_string();
        let (count, transfers, split, wrong_kind): (i64, bool, bool, bool) = tx.query_row(
            "SELECT count(*),coalesce(max(transfer_group IS NOT NULL),0),
                    coalesce(max(EXISTS(SELECT 1 FROM ledger_transactionallocation WHERE transaction_id=t.id)),0),
                    coalesce(max(?2 IS NOT NULL AND kind IS NOT ?2),0)
             FROM ledger_transaction t
             WHERE archived=0 AND id IN (SELECT value FROM json_each(?1))",
            params![ids_json, kind],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )?;
        if count != ids.len() as i64 {
            return Err(Error::invalid(
                "Uno de los movimientos ya no está disponible.",
            ));
        }
        if transfers {
            return Err(Error::invalid("Los traspasos no se recategorizan en lote."));
        }
        if split {
            return Err(Error::invalid(
                "Los movimientos repartidos deben editarse por separado para conservar sus partidas.",
            ));
        }
        if wrong_kind {
            return Err(Error::invalid(
                "Todos los movimientos deben corresponder al tipo de la categoría.",
            ));
        }

        if let Some(expected) = expected {
            let stale: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM ledger_transaction
                 WHERE id IN (SELECT value FROM json_each(?1)) AND category_id IS NOT ?2)",
                params![ids_json, expected],
                |row| row.get(0),
            )?;
            if stale {
                return Err(Error::Changed);
            }
        }
        let changed = tx.execute(
            "UPDATE ledger_transaction SET category_id=?1,updated_at=strftime('%Y-%m-%d %H:%M:%f','now')
             WHERE archived=0 AND id IN (SELECT value FROM json_each(?2))",
            params![category, ids_json],
        )?;
        if changed != ids.len() {
            return Err(Error::Storage);
        }
        for &id in &ids {
            invalidate_aggregates(tx, id)?;
        }
        Ok(ids.into_iter().collect())
    })
}

pub(crate) fn save(
    db: &mut Connection,
    target: Option<i64>,
    fields: Result<&Map<String, Value>, Error>,
    attachment: Option<&UploadedAttachment>,
    media_root: &Path,
    owner: Option<i64>,
) -> Result<Saved, Error> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let snapshot = if let Some(id) = target {
        let Some((stored, row)) = crate::ledger::transaction_summary::transaction_snapshot(&tx, id)
            .map_err(|_| Error::Storage)?
        else {
            if owner.is_some()
                || fields
                    .as_ref()
                    .is_ok_and(|f| f.contains_key("expected_revision"))
            {
                return Err(Error::Guard(Conflict::Archived));
            }
            return Err(Error::Missing);
        };
        check_editable(&tx, &stored)?;
        Some((stored, row))
    } else {
        None
    };
    let payload = fields?;
    let revision;
    let operation = if let Some((stored, row)) = &snapshot {
        revision = write_receipt::edit_revision(stored, row);
        Operation::Edit(stored.movement.id, &revision)
    } else {
        Operation::Create
    };
    let intent = match write_receipt::begin(&tx, owner, operation, payload, attachment)? {
        Intent::Save(receipt) => receipt,
        Intent::Reject(Conflict::Stale) => {
            let (_, row) = snapshot.ok_or(Error::Storage)?;
            return Err(Error::StaleEdit(Box::new(row)));
        }
        Intent::Reject(conflict) => return Err(Error::Guard(conflict)),
        Intent::Replay(mut rows, reopened) => {
            return Ok(Saved {
                transaction: rows.pop().ok_or(Error::Readback)?,
                reopened,
            });
        }
    };
    let existing = snapshot.map(|(stored, _)| stored);
    let mut input = parse_fields(&tx, payload, existing.as_ref())?;
    let parts = parse_allocations(payload)
        .map_err(Error::Invalid)?
        .map(|raw| {
            allocations::normalize_for_transaction(&tx, &raw, &input.kind, input.amount, target)
        })
        .transpose()?;
    if let Some(upload) = attachment {
        upload.validate().map_err(Error::attachment)?;
    }

    // An unchanged split is an idempotent retry. Even then the parent must
    // represent the supplied allocation rather than a second categorization.
    if existing.is_some()
        && let Some(parts) = &parts
    {
        input.category_id = match parts.as_slice() {
            [single] => single.category_id,
            _ => None,
        };
    }
    let (id, reopened) = input.persist(&tx, existing.as_ref(), parts.is_some())?;
    if let Some(before) = &existing {
        invalidate_after_edit(&tx, id, &before.movement.date, before.refund_for)?;
    }
    // Editing affects both the former month and the current projection. Keep the
    // separate version increments expected by the incremental aggregate worker.
    if parts.is_none() || existing.is_none() {
        invalidate_aggregates(&tx, id)?;
    }
    let revision = if parts.is_some() {
        match payload.get("expected_allocation_revision") {
            None if existing.is_none() => None,
            None => {
                return Err(Error::invalid(
                    "expected_allocation_revision es obligatorio.",
                ));
            }
            Some(value) => Some(
                value
                    .as_i64()
                    .filter(|v| *v >= 0)
                    .ok_or_else(|| Error::invalid("expected_allocation_revision no es válido."))?,
            ),
        }
    } else {
        None
    };

    let file = attachment
        .map(|upload| upload.store(&tx, media_root, &input.date))
        .transpose()?;
    if payload.contains_key("tag_names") {
        replace_tags(&tx, id, &input.tag_names)?;
    }
    if let (Some(file), Some(upload)) = (&file, attachment) {
        write_one(&tx,
            "INSERT INTO ledger_attachment (file, original_name, content_type, uploaded_at, transaction_id)
             VALUES (?1, ?2, ?3, strftime('%Y-%m-%d %H:%M:%f', 'now'), ?4)",
            params![file.relative(), upload.file_name(), upload.content_type, id],
        )?;
        tx.query_row(
            "SELECT 1 FROM ledger_attachment WHERE id=last_insert_rowid() AND file=?1
             AND original_name=?2 AND content_type=?3 AND transaction_id=?4",
            params![file.relative(), upload.file_name(), upload.content_type, id],
            |_| Ok(()),
        )?;
    }
    let mut expected_revision = None;
    if let Some(parts) = &parts {
        let current = allocations::load_state(&tx, id)?;
        if current.kind != input.kind || current.amount != input.amount {
            return Err(Error::Stale);
        }
        let previous = existing
            .as_ref()
            .map(|row| (row.movement.amount, row.movement.category_id));
        let (saved, _) = allocations::replace_parts(&tx, current, parts, revision, previous)?;
        input.category_id = saved.category_id;
        expected_revision = Some(saved.allocation_revision);
    }
    if existing.is_none()
        && let Some(category) = match_recurring_occurrence(&tx, id)?
    {
        input.category_id = Some(category);
    }

    let (stored, receipt) = crate::ledger::transaction_summary::transaction_snapshot(&tx, id)
        .map_err(|_| Error::Readback)?
        .ok_or(Error::Readback)?;
    let source = existing
        .as_ref()
        .map_or("manual", |row| row.source.as_str());
    let saved_parts = match parts.as_deref() {
        // The parent carries a single category, possibly inherited from the rule.
        Some([_]) => stored.explicit_allocations.is_empty(),
        Some(parts) => allocations::same_parts(&stored.movement.allocations, parts),
        None => existing.is_some() || stored.explicit_allocations.is_empty(),
    };
    if !input.matches(&stored)
        || stored.source != source
        || !saved_parts
        || expected_revision.is_some_and(|revision| revision != stored.revision)
        || (payload.contains_key("tag_names") && receipt["tags"] != json!(input.tag_names))
    {
        return Err(Error::Readback);
    }
    if let Some(old) = &existing
        && stored.occurrence_id != old.occurrence_id.filter(|_| !reopened)
    {
        return Err(Error::Readback);
    }
    if let Some(intent) = intent {
        intent.record(&tx, id, None, reopened)?;
    }
    tx.commit()?;
    if let Some(file) = file {
        file.commit();
    }
    Ok(Saved {
        transaction: receipt,
        reopened,
    })
}

impl TransactionFields {
    fn matches(&self, stored: &StoredTransaction) -> bool {
        let row = &stored.movement;
        row.amount == self.amount
            && row.kind == self.kind
            && row.account_id == self.account_id
            && row.date == self.date
            && row.category_id == self.category_id
            && row.transfer_group.is_none()
            && stored.refund_for == self.refund_for_id
            && stored.description == self.description
            && stored.notes == self.notes
    }

    fn persist(
        &self,
        tx: &Transaction<'_>,
        existing: Option<&StoredTransaction>,
        includes_parts: bool,
    ) -> Result<(i64, bool), Error> {
        let fingerprint = transaction_fingerprint(
            self.account_id,
            &self.date,
            &self.description,
            self.amount,
            &self.kind,
        );
        let amount = decimal_text(self.amount);
        let values = params![
            self.kind,
            amount,
            self.account_id,
            self.date,
            self.description,
            self.category_id,
            self.refund_for_id,
            self.notes,
            fingerprint,
            existing.map(|row| row.movement.id)
        ];
        if let Some(old) = existing {
            let reopened = self.prepare_edit(tx, old, includes_parts)?;
            let changed = tx.execute(
                "UPDATE ledger_transaction SET kind=?1,amount=?2,account_id=?3,date=?4,description=?5,
                 category_id=?6,refund_for_id=?7,notes=?8,fingerprint=?9,
                 updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=?10 AND archived=0",
                values,
            )?;
            if changed != 1 {
                return Err(Error::Changed);
            }
            return Ok((old.movement.id, reopened));
        }
        write_one(tx,
            "INSERT INTO ledger_transaction
             (kind,amount,account_id,date,description,category_id,refund_for_id,notes,fingerprint,id,
              source,transfer_group,recurring_occurrence_id,archived,created_at,updated_at,allocation_revision)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'manual',NULL,NULL,0,
              strftime('%Y-%m-%d %H:%M:%f','now'),strftime('%Y-%m-%d %H:%M:%f','now'),0)",
            values,
        )?;
        Ok((tx.last_insert_rowid(), false))
    }

    fn prepare_edit(
        &self,
        tx: &Transaction<'_>,
        old: &StoredTransaction,
        includes_parts: bool,
    ) -> Result<bool, Error> {
        let previous = &old.movement;
        let resized = self.kind != previous.kind || self.amount != previous.amount;
        if !includes_parts
            && (resized || self.category_id != previous.category_id)
            && !old.explicit_allocations.is_empty()
        {
            return Err(Error::invalid(
                "Incluye allocations para mantener la suma de las partidas al cambiar importe o categoría.",
            ));
        }
        let Some(occurrence) = old.occurrence_id else {
            return Ok(false);
        };
        if !resized && self.date == previous.date && self.account_id == previous.account_id {
            return Ok(false);
        }
        // The occurrence owns the amount and due date even after the rule has
        // been rescheduled. Pausing a rule does not undo a historical payment.
        let (locked, account, kind, bill, due, confirmed) = tx.query_row(
            "SELECT o.reserve_objective_id IS NOT NULL OR o.reserve_consumed_amount != 0 OR
                    (r.kind = 'expense' AND r.frequency = 'yearly') OR
                    EXISTS(SELECT 1 FROM ledger_savingsobjective s WHERE s.recurring_rule_id = r.id),
                    r.account_id = ?2, r.kind = ?3, CAST(o.amount AS TEXT), o.due_date, o.status='confirmed'
             FROM ledger_recurringoccurrence o JOIN ledger_recurringrule r ON r.id=o.rule_id
             WHERE o.id=?1",
            params![occurrence, self.account_id, self.kind],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_,crate::ledger::SqlCents>(3)?.0,
                     r.get::<_,String>(4)?, r.get::<_,bool>(5)?))
        ).optional()?.ok_or(Error::Changed)?;
        // Don't turn an unconfirmed legacy link into a payment. Report it for
        // review without changing the schedule or bypassing a reserve lock.
        if !confirmed {
            return if locked {
                Err(Error::Reserved)
            } else {
                Ok(false)
            };
        }
        // Rules can be reassigned. The occurrence stores neither the original
        // account nor the direction, so only check fields the user changed.
        let account = self.account_id == previous.account_id || account;
        let kind = self.kind == previous.kind || kind;
        let date = |day: &str| crate::ledger::calendar::complete_date(day).ok_or(Error::Changed);
        let offset = (date(&self.date)? - date(&due)?).num_days();
        match edited_payment(locked, account, kind, bill, self.amount, offset) {
            PaymentEdit::Locked => Err(Error::Reserved),
            PaymentEdit::Keep => Ok(false),
            PaymentEdit::Reopen => {
                write_one(
                    tx,
                    "UPDATE ledger_transaction SET recurring_occurrence_id=NULL
                               WHERE id=?1 AND recurring_occurrence_id=?2",
                    params![previous.id, occurrence],
                )?;
                write_one(
                    tx,
                    "UPDATE ledger_recurringoccurrence SET status='pending'
                               WHERE id=?1 AND status='confirmed'",
                    [occurrence],
                )?;
                tx.query_row(
                    "SELECT 1 FROM ledger_recurringoccurrence WHERE id=?1 AND status='pending'",
                    [occurrence],
                    |_| Ok(()),
                )?;
                Ok(true)
            }
        }
    }
}

fn parse_fields(
    db: &Connection,
    fields: &Map<String, Value>,
    old: Option<&StoredTransaction>,
) -> Result<TransactionFields, Error> {
    // PATCH defaults are the same strings as the manual form.
    let mut defaults;
    let fields = if let Some(row) = old {
        let movement = &row.movement;
        defaults = json!({
            "kind":movement.kind,"amount":decimal_text(movement.amount),
            "account":movement.account_id,"date":movement.date,
            "description":row.description,"category":movement.category_id,
            "refund_for":row.refund_for,"notes":row.notes
        });
        let merged = defaults.as_object_mut().expect("movement fields");
        merged.extend(fields.clone());
        merged
    } else {
        fields
    };

    let mut errors = Map::new();
    let kind = string_field(fields, "kind");
    match kind.as_deref() {
        Some("expense" | "income") => {}
        Some(_) => push_error(&mut errors, "kind", INVALID_CHOICE),
        None => push_error(&mut errors, "kind", REQUIRED),
    }
    let amount = match django_money_field(fields.get("amount")) {
        Ok(Some(amount)) if amount > 0 => Some(amount),
        result => {
            let message = match result {
                Ok(Some(_)) => "Asegúrese de que este valor es mayor o igual a 0.01.",
                Ok(None) => REQUIRED,
                Err(message) => message,
            };
            push_error(&mut errors, "amount", message);
            None
        }
    };
    let account = model_id(fields, "account", &mut errors);
    let category_id = model_id(fields, "category", &mut errors);
    let refund_for_id = model_id(fields, "refund_for", &mut errors);
    let raw_date = match fields.get("date") {
        Some(Value::String(value)) => value.as_str(),
        None => "",
        Some(value) if crate::django_form::empty(value) => "",
        _ => return Err(Error::Storage),
    };
    let date = django_form_date(raw_date).map(|d| d.format("%Y-%m-%d").to_string());
    if date.is_none() {
        push_error(
            &mut errors,
            "date",
            if raw_date.is_empty() {
                REQUIRED
            } else {
                "Introduzca una fecha válida."
            },
        );
    }
    let description = string_field(fields, "description").unwrap_or_default();
    validate_description(&description, &mut errors);
    if let Some(id) = account {
        if !account_available(db, id, old.map(|r| r.movement.account_id))? {
            push_error(&mut errors, "account", INVALID_CHOICE);
        }
    } else if !errors.contains_key("account") {
        push_error(&mut errors, "account", REQUIRED);
    }
    let category = category_id
        .map(|id| category_kind(db, id, old.and_then(|row| row.movement.category_id)))
        .transpose()?
        .flatten();
    if category_id.is_some() && category.is_none() {
        push_error(&mut errors, "category", INVALID_CHOICE);
    }

    let previous_purchase = old.and_then(|r| r.refund_for);
    let mut purchase_date = None;
    if let Some(id) = refund_for_id {
        let reference = date
            .clone()
            .or_else(|| old.map(|r| r.movement.date.clone()))
            .unwrap_or_else(|| {
                chrono::Utc::now()
                    .with_timezone(&crate::ledger::calendar::zone())
                    .date_naive()
                    .to_string()
            });
        purchase_date=db.query_row(
            "SELECT date FROM ledger_transaction WHERE id=?1 AND kind='expense' AND transfer_group IS NULL
             AND ((archived=0 AND date<=?2) OR id=?3)",
            params![id, reference, previous_purchase],
            |row| row.get::<_, String>(0)
        ).optional()?;
        if purchase_date.is_none() {
            push_error(&mut errors, "refund_for", INVALID_CHOICE);
        }
    }

    // Only check cross-field rules once every individual field is usable.
    let (Some(kind), Some(amount), Some(account_id), Some(date)) = (kind, amount, account, date)
    else {
        return Err(Error::Fields(errors));
    };
    if !errors.is_empty() {
        return Err(Error::Fields(errors));
    }

    if category.is_some_and(|value| value != kind) {
        push_error(
            &mut errors,
            "__all__",
            "La categoría no corresponde al tipo de movimiento.",
        );
    }
    if let (Some(id), Some(original)) = (refund_for_id, purchase_date) {
        if kind != "income" {
            push_error(
                &mut errors,
                "refund_for",
                "Solo un ingreso puede marcarse como reembolso.",
            );
        } else if old.is_some_and(|r| r.movement.id == id) {
            push_error(
                &mut errors,
                "refund_for",
                "Un movimiento no puede reembolsarse a sí mismo.",
            );
        } else if date < original
            && !(previous_purchase == Some(id) && old.is_some_and(|r| r.movement.date == date))
        {
            push_error(
                &mut errors,
                "date",
                "El reembolso no puede ser anterior al gasto original.",
            );
        }
    }
    if let Some(row) = old {
        let first: Option<String> = db.query_row(
            "SELECT MIN(date) FROM ledger_transaction WHERE refund_for_id=?1",
            [row.movement.id],
            |r| r.get(0),
        )?;
        if let Some(first) = first {
            if kind != "expense" {
                push_error(
                    &mut errors,
                    "kind",
                    "Un gasto con reembolsos asociados no puede convertirse en ingreso.",
                );
            }
            if date > first {
                push_error(
                    &mut errors,
                    "date",
                    "La fecha del gasto no puede ser posterior a uno de sus reembolsos.",
                );
            }
        }
    }
    if !errors.is_empty() {
        return Err(Error::Fields(errors));
    }
    let tags = string_field(fields, "tag_names").unwrap_or_default();
    let tag_names = if let Some(raw) = fields.get("tag_list") {
        // Preserve commas inside existing labels when repeating a purchase, including multipart.
        let invalid = || Error::invalid("Comprueba las etiquetas del movimiento.");
        let names: Vec<String> = match raw.as_str() {
            Some(encoded) => serde_json::from_str(encoded),
            None => serde_json::from_value(raw.clone()),
        }
        .map_err(|_| invalid())?;
        if names.join(", ") != tags
            || names.iter().any(|name| {
                name.trim().is_empty() || name.trim() != name || name.chars().count() > 40
            })
        {
            return Err(invalid());
        }
        names.into_iter().collect()
    } else {
        tags.split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(40).collect())
            .collect()
    };
    Ok(TransactionFields {
        kind,
        amount,
        account_id,
        date,
        description,
        category_id,
        refund_for_id,
        notes: string_field(fields, "notes").unwrap_or_default(),
        tag_names,
    })
}

fn replace_tags(db: &Connection, id: i64, names: &BTreeSet<String>) -> rusqlite::Result<()> {
    let expected = names.len();
    let names = json!(names).to_string();
    db.execute(
        "INSERT INTO ledger_tag (name) SELECT value FROM json_each(?1) WHERE true
         ON CONFLICT(name) DO NOTHING",
        [&names],
    )?;
    db.execute(
        "DELETE FROM ledger_transaction_tags WHERE transaction_id=?1",
        [id],
    )?;
    let changed = db.execute(
        "INSERT INTO ledger_transaction_tags (transaction_id,tag_id)
         SELECT ?1,id FROM ledger_tag WHERE name IN (SELECT value FROM json_each(?2))",
        params![id, names],
    )?;
    if changed != expected {
        return Err(rusqlite::Error::StatementChangedRows(changed));
    }
    Ok(())
}

fn parse_allocations(payload: &Map<String, Value>) -> Result<Option<Value>, String> {
    let Some(raw) = payload.get("allocations") else {
        return Ok(None);
    };
    if let Some(raw) = raw.as_str() {
        serde_json::from_str(raw)
            .map(Some)
            .map_err(|_| "Las partidas no contienen JSON válido.".into())
    } else {
        Ok(Some(raw.clone()))
    }
}

fn model_id(
    fields: &Map<String, Value>,
    field: &str,
    errors: &mut Map<String, Value>,
) -> Option<i64> {
    let value = fields.get(field)?;
    if value.is_null() || value == "" {
        return None;
    }
    let id = value
        .as_i64()
        .or_else(|| value.as_str()?.parse().ok())
        .filter(|id| *id > 0);
    if id.is_none() {
        push_error(errors, field, INVALID_CHOICE);
    }
    id
}

fn string_field(payload: &Map<String, Value>, field: &str) -> Option<String> {
    match payload.get(field)? {
        Value::String(value) => Some(value.trim().to_owned()),
        Value::Number(value) => Some(value.to_string()),
        Value::Bool(value) => Some(value.to_string()),
        _ => None,
    }
}

fn account_available(
    connection: &Connection,
    id: i64,
    existing_id: Option<i64>,
) -> rusqlite::Result<bool> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_account WHERE id = ?1 AND (active = 1 OR id = ?2))",
        params![id, existing_id],
        |row| row.get(0),
    )
}

fn category_kind(
    db: &Connection,
    id: i64,
    existing_id: Option<i64>,
) -> rusqlite::Result<Option<String>> {
    db.query_row(
        "SELECT kind FROM ledger_category WHERE id=?1 AND (active=1 OR id=?2)",
        params![id, existing_id],
        |row| row.get(0),
    )
    .optional()
}
