//! SQLite operations for creating transfers, archiving movements and reopening imports.
//!
//! Each operation opens a `BEGIN IMMEDIATE` transaction for a connection, or a
//! savepoint when composed into an existing rusqlite transaction. The caller
//! retains ownership of an enclosing transaction and its commit/rollback.

use crate::financial_read_models::invalidate_aggregates;
use crate::ledger::{
    LedgerError, MAX_TRANSACTION_CENTS, Movement, format_cents, is_valid_transfer_pair,
};
use crate::ledger::{SqlCents, WriteScope, transactions::StoredTransaction, write_one};
use crate::transaction_fingerprint::transaction_fingerprint;
use chrono::{TimeDelta, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::{BTreeSet, HashMap};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServiceError {
    Unavailable(&'static str),
    Domain(String),
    Storage(String),
}

impl std::fmt::Display for ServiceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unavailable(message) => f.write_str(message),
            Self::Domain(message) | Self::Storage(message) => f.write_str(message),
        }
    }
}
impl std::error::Error for ServiceError {}
impl From<rusqlite::Error> for ServiceError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Storage(value.to_string())
    }
}
impl From<LedgerError> for ServiceError {
    fn from(value: LedgerError) -> Self {
        Self::Storage(value.to_string())
    }
}

pub type ServiceResult<T> = Result<T, ServiceError>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OperationResult {
    pub source: Option<String>,
    pub target: Option<i64>,
    pub removed: Vec<i64>,
    /// Attachment storage names to delete only after the caller's outer transaction commits.
    pub attachments_to_delete: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct TransferInput<'a> {
    pub source_account: i64,
    pub target_account: i64,
    pub amount_cents: i64,
    pub date: &'a str,
    pub target_date: Option<&'a str>,
    pub description: &'a str,
    pub notes: &'a str,
    pub source: &'a str,
}

/// Create a symmetric internal transfer. Amounts are positive integer cents.
pub fn create_transfer(
    connection: &mut impl WriteScope,
    input: TransferInput<'_>,
) -> ServiceResult<(i64, i64, String)> {
    if input.source_account == input.target_account {
        return Err(ServiceError::Domain(
            "Las cuentas de origen y destino deben ser diferentes.".into(),
        ));
    }
    if input.amount_cents <= 0 {
        return Err(ServiceError::Domain("El importe debe ser positivo.".into()));
    }
    if input.amount_cents as i128 > MAX_TRANSACTION_CENTS {
        return Err(ServiceError::Domain(
            "El importe supera el máximo permitido.".into(),
        ));
    }
    if !matches!(
        input.source,
        "manual" | "csv" | "recurring" | "enable_banking"
    ) {
        return Err(ServiceError::Domain(
            "El origen del movimiento no es válido.".into(),
        ));
    }
    connection.atomic(|tx| insert_pair(tx, input))
}

fn insert_pair(tx: &Connection, input: TransferInput<'_>) -> ServiceResult<(i64, i64, String)> {
    let group: String = tx.query_row(
        "SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4'
          || substr(hex(randomblob(2)),2) || '-' || substr('89ab',(random() & 3)+1,1)
          || substr(hex(randomblob(2)),2) || '-' || hex(randomblob(6)))",
        [],
        |row| row.get(0),
    )?;
    let stored_group = group.replace('-', "");
    for account in [input.source_account, input.target_account] {
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM ledger_account WHERE id=?1)",
            [account],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(ServiceError::Domain(
                "La cuenta del traspaso no existe.".into(),
            ));
        }
    }
    let target_date = input.target_date.unwrap_or(input.date);
    let amount = format_cents(i128::from(input.amount_cents));
    let outgoing_at = Utc::now();
    let insert = |account, kind: &str, date: &str| -> ServiceResult<i64> {
        let fp =
            transaction_fingerprint(account, date, input.description, input.amount_cents, kind);
        // Keep Django's insertion order even when the clock repeats a tick.
        let created_at = if kind == "transfer_in" {
            Utc::now().max(outgoing_at + TimeDelta::microseconds(1))
        } else {
            outgoing_at
        };
        let now = created_at.format("%Y-%m-%d %H:%M:%S%.6f").to_string();
        let id = tx.query_row(
            "INSERT INTO ledger_transaction (
                account_id, kind, amount, date, description, category_id, refund_for_id,
                notes, source, transfer_group, recurring_occurrence_id, fingerprint,
                allocation_revision, archived, created_at, updated_at
             ) VALUES (?1,?2,?3,?4,?5,NULL,NULL,?6,?7,?8,NULL,?9,0,0,?10,?10)
             RETURNING id",
            params![
                account,
                kind,
                amount,
                date,
                input.description,
                input.notes,
                input.source,
                stored_group,
                fp,
                now,
            ],
            |row| row.get(0),
        )?;
        invalidate_aggregates(tx, id)?;
        Ok(id)
    };
    let outgoing = insert(input.source_account, "transfer_out", input.date)?;
    let incoming = insert(input.target_account, "transfer_in", target_date)?;
    let legs = StoredTransaction::transfer(tx, &stored_group)?;
    // Validate the entire pair, including its identity, before confirming it.
    // Symmetry alone would accept two legs changed to the same wrong amount.
    let [out, inc] = legs.as_slice() else {
        return Err(ServiceError::Storage(
            "Número de apuntes de traspaso incorrecto.".into(),
        ));
    };
    if out.movement.id != outgoing
        || inc.movement.id != incoming
        || !is_valid_transfer_pair(&out.movement, &inc.movement)
        || out.movement.archived
        || out.movement.amount != i128::from(input.amount_cents)
        || out.movement.account_id != input.source_account
        || inc.movement.account_id != input.target_account
        || out.movement.date != input.date
        || inc.movement.date != target_date
        || legs.iter().any(|leg| {
            leg.movement.category_id.is_some()
                || leg.source != input.source
                || leg.refund_for.is_some()
                || leg.occurrence_id.is_some()
                || leg.description != input.description
                || leg.notes != input.notes
        })
    {
        return Err(ServiceError::Storage(
            "No se pudo comprobar el traspaso.".into(),
        ));
    }
    Ok((outgoing, incoming, group))
}

/// Archive one movement or the linked group, retaining receipts for later review.
pub fn archive_transaction(
    connection: &mut impl WriteScope,
    movement_id: i64,
) -> ServiceResult<Vec<i64>> {
    connection.atomic(|tx| {
        let stored = active(
            tx,
            movement_id,
            "El movimiento ya no está disponible para archivar.",
        )?;
        let Some(transfer) = LinkedTransfer::find(tx, &stored.movement)? else {
            if stored.movement.kind == "expense" && Refunds::load(tx, movement_id)?.blocks_archive()
            {
                return Err(ServiceError::Domain(
                    "Archiva primero los reembolsos asociados a este gasto.".into(),
                ));
            }
            archive_single(tx, &stored)?;
            return Ok(vec![movement_id]);
        };
        let fees = transfer.fees(tx)?;
        for fee in &fees {
            if Refunds::load(tx, fee.id)?.blocks_archive() {
                return Err(ServiceError::Domain(
                    "Archiva primero los reembolsos asociados a la comisión.".into(),
                ));
            }
        }
        let mut ids = Vec::new();
        for movement in transfer
            .legs
            .into_iter()
            .map(|leg| leg.movement)
            .chain(fees)
        {
            if !movement.archived {
                archive_id(tx, movement.id)?;
            }
            ids.push(movement.id);
        }
        Ok(ids)
    })
}

/// Reopen an imported CSV or bank movement (or unlink a bank transfer).
pub fn reopen_imported_transaction(
    connection: &mut impl WriteScope,
    movement_id: i64,
) -> ServiceResult<OperationResult> {
    connection.atomic(|tx| {
        let stored = active(tx, movement_id, "El movimiento cambió antes de reabrirse.")?;
        if let Some(transfer) = LinkedTransfer::find(tx, &stored.movement)? {
            return transfer.reopen(tx);
        }
        let movement = &stored.movement;
        let (source, target) = match stored.source.as_str() {
            "csv" => {
                let (row, batch): (i64, i64) = tx
                    .query_row(
                        "SELECT id,batch_id FROM ledger_importrow WHERE transaction_id=?1",
                        [movement_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?
                    .ok_or_else(|| {
                        ServiceError::Domain("La fila CSV ya no está enlazada.".into())
                    })?;
                reopen_single(tx, &stored)?;
                write_one(
                    tx,
                    "UPDATE ledger_importrow SET status='pending',category_id=?1 WHERE id=?2",
                    params![movement.category_id, row],
                )?;
                write_one(
                    tx,
                    "UPDATE ledger_importbatch SET status='review' WHERE id=?1",
                    [batch],
                )?;
                ("csv", batch)
            }
            "enable_banking" => {
                let row: i64 = tx
                    .query_row(
                        "SELECT id FROM ledger_banktransaction WHERE transaction_id=?1",
                        [movement_id],
                        |r| r.get(0),
                    )
                    .optional()?
                    .ok_or_else(|| {
                        ServiceError::Domain("La fila bancaria ya no está enlazada.".into())
                    })?;
                reopen_single(tx, &stored)?;
                write_one(
                    tx,
                    "UPDATE ledger_banktransaction SET status='pending',category_id=?1 WHERE id=?2",
                    params![movement.category_id, row],
                )?;
                ("bank", row)
            }
            _ => {
                return Err(ServiceError::Domain(
                    "Solo se pueden reabrir movimientos importados desde banco o CSV.".into(),
                ));
            }
        };
        Ok(OperationResult {
            source: Some(source.into()),
            target: Some(target),
            removed: vec![movement_id],
            attachments_to_delete: Vec::new(),
        })
    })
}

fn active(tx: &Connection, id: i64, missing: &'static str) -> ServiceResult<StoredTransaction> {
    StoredTransaction::find(tx, id)?
        .filter(|stored| !stored.movement.archived)
        .ok_or(ServiceError::Unavailable(missing))
}

fn reopen_single(tx: &Connection, stored: &StoredTransaction) -> ServiceResult<()> {
    let m = &stored.movement;
    if m.kind == "expense" && Refunds::load(tx, m.id)?.blocks_removal() {
        return Err(ServiceError::Domain("No se puede reabrir un gasto importado mientras conserve reembolsos asociados, incluso archivados.".into()));
    }
    archive_single(tx, stored)
}

fn archive_single(tx: &Connection, stored: &StoredTransaction) -> ServiceResult<()> {
    if let Some(occurrence) = stored.occurrence_id {
        restore_reserve(tx, occurrence)?;
        write_one(
            tx,
            "UPDATE ledger_transaction SET recurring_occurrence_id=NULL WHERE id=?1",
            [stored.movement.id],
        )?;
    }
    archive_id(tx, stored.movement.id)
}

fn restore_reserve(tx: &Connection, occurrence: i64) -> ServiceResult<()> {
    let (consumed,objective,rule,due)=tx.query_row(
        "SELECT CAST(reserve_consumed_amount AS TEXT),
               COALESCE(reserve_objective_id,(SELECT id FROM ledger_savingsobjective WHERE recurring_rule_id=o.rule_id)),
               rule_id,due_date
         FROM ledger_recurringoccurrence o WHERE id=?1",
        [occurrence],
        |r|Ok((r.get::<_,SqlCents>(0)?.0,r.get::<_,Option<i64>>(1)?,r.get::<_,i64>(2)?,r.get::<_,String>(3)?)),
    )?;
    if consumed > 0
        && let Some(objective) = objective
    {
        let assigned = tx
            .query_row(
                "SELECT CAST(assigned_amount AS TEXT) FROM ledger_savingsobjective WHERE id=?1",
                [objective],
                |r| r.get::<_, SqlCents>(0),
            )?
            .0;
        let restored =
            crate::recurrence_schedule::return_reserve(assigned, consumed).ok_or_else(|| {
                ServiceError::Domain("El saldo de reserva excede el rango compatible.".into())
            })?;
        write_one(
            tx,
            "UPDATE ledger_savingsobjective SET assigned_amount=?1,revision=revision+1 WHERE id=?2",
            params![format_cents(restored), objective],
        )?;
    }
    write_one(
        tx,
        "UPDATE ledger_recurringoccurrence SET reserve_consumed_amount='0.00',
                 reserve_objective_id=NULL,status='pending' WHERE id=?1",
        [occurrence],
    )?;
    let due = crate::ledger::calendar::complete_date(&due)
        .ok_or_else(|| ServiceError::Domain("Fecha recurrente no válida.".into()))?;
    crate::recurrence_schedule::sync_annual_reserve(tx, rule, due)?;
    Ok(())
}

fn archive_id(tx: &Connection, id: i64) -> ServiceResult<()> {
    write_one(
        tx,
        "UPDATE ledger_transaction SET archived=1,
              updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=?1 AND archived=0",
        [id],
    )?;
    invalidate_aggregates(tx, id)?;
    Ok(())
}

fn delete_id(
    tx: &Connection,
    id: i64,
    attachments_to_delete: &mut Vec<String>,
) -> ServiceResult<()> {
    if Refunds::load(tx, id)?.blocks_removal() {
        return Err(ServiceError::Domain(
            "No se puede eliminar un movimiento con reembolsos asociados.".into(),
        ));
    }
    invalidate_aggregates(tx, id)?;
    let mut statement = tx.prepare(
        "SELECT file FROM ledger_attachment WHERE transaction_id=?1 AND file<>'' ORDER BY id",
    )?;
    attachments_to_delete.extend(
        statement
            .query_map([id], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?,
    );
    tx.execute(
        "DELETE FROM ledger_attachment WHERE transaction_id=?1",
        [id],
    )?;
    tx.execute(
        "DELETE FROM ledger_transactionallocation WHERE transaction_id=?1",
        [id],
    )?;
    tx.execute(
        "DELETE FROM ledger_transaction_tags WHERE transaction_id=?1",
        [id],
    )?;
    tx.execute(
        "UPDATE ledger_banktransaction SET transaction_id=NULL WHERE transaction_id=?1",
        [id],
    )?;
    tx.execute(
        "UPDATE ledger_banktransaction SET fee_transaction_id=NULL WHERE fee_transaction_id=?1",
        [id],
    )?;
    tx.execute(
        "UPDATE ledger_importrow SET transaction_id=NULL WHERE transaction_id=?1",
        [id],
    )?;
    write_one(tx, "DELETE FROM ledger_transaction WHERE id=?1", [id])?;
    Ok(())
}

/// None means there are no linked refunds. Some(false) includes archived refunds
/// only. Reopening retains stricter history requirements than archiving.
struct Refunds(Option<bool>);

impl Refunds {
    fn load(db: &Connection, id: i64) -> rusqlite::Result<Self> {
        db.query_row(
            "SELECT max(archived=0) FROM ledger_transaction WHERE refund_for_id=?1",
            [id],
            |r| r.get(0).map(Self),
        )
    }

    fn blocks_archive(&self) -> bool {
        self.0 == Some(true)
    }

    fn blocks_removal(&self) -> bool {
        self.0.is_some()
    }
}

pub(crate) struct LifecycleActions {
    pub archive: bool,
    pub reopen: bool,
}

/// Evaluate the visible page at once. The transfer legs and the associated fee
/// are acted on together, including when a leg is on a different results page.
pub(crate) fn lifecycle_actions(
    db: &Connection,
    ids: &[i64],
) -> rusqlite::Result<HashMap<i64, LifecycleActions>> {
    let mut statement = db.prepare(
        "WITH page AS (
            SELECT t.id, t.kind, t.source, coalesce(t.transfer_group,leg.transfer_group) AS pair
            FROM ledger_transaction t
            LEFT JOIN ledger_banktransaction fee ON fee.fee_transaction_id=t.id
            LEFT JOIN ledger_transaction leg ON leg.id=fee.transaction_id
            WHERE t.id IN (SELECT value FROM json_each(?1))
        )
        SELECT p.id,
            CASE p.source
              WHEN 'csv' THEN EXISTS (SELECT 1 FROM ledger_importrow WHERE transaction_id=p.id)
              WHEN 'enable_banking' THEN EXISTS (SELECT 1 FROM ledger_banktransaction WHERE transaction_id=p.id)
              ELSE 0
            END,
            CASE WHEN p.kind='expense' THEN
              (SELECT max(archived=0) FROM ledger_transaction WHERE refund_for_id=p.id)
            END, NULL
        FROM page p WHERE p.pair IS NULL
        UNION ALL
        SELECT p.id,
            count(b.id)>0 AND count(DISTINCT leg.id)=2 AND count(DISTINCT leg.source)=1
            AND count(DISTINCT leg.account_id)=2 AND count(DISTINCT leg.amount)=1
            AND max(leg.archived)=0 AND max(leg.kind='transfer_in') AND max(leg.kind='transfer_out')
            AND p.pair<>'',
            max(r.archived=0), CAST(max(leg.amount) AS TEXT)
        FROM page p
        JOIN ledger_transaction leg ON leg.transfer_group=p.pair
        LEFT JOIN ledger_banktransaction b ON b.transaction_id=leg.id
        LEFT JOIN ledger_transaction r ON r.refund_for_id=b.fee_transaction_id
        WHERE p.pair IS NOT NULL GROUP BY p.id",
    )?;
    statement
        .query_map([serde_json::json!(ids).to_string()], |row| {
            let linked = row.get::<_, bool>(1)?
                && row
                    .get::<_, Option<SqlCents>>(3)?
                    .is_none_or(|amount| (1..=MAX_TRANSACTION_CENTS).contains(&amount.0));
            let refunds = Refunds(row.get(2)?);
            Ok((
                row.get(0)?,
                LifecycleActions {
                    archive: !refunds.blocks_archive(),
                    reopen: linked && !refunds.blocks_removal(),
                },
            ))
        })?
        .collect()
}

struct LinkedTransfer {
    legs: Vec<StoredTransaction>,
    origins: Vec<i64>,
    fee_ids: BTreeSet<i64>,
}

impl LinkedTransfer {
    // The writer is already reserved. A second lookup of the same legs or
    // bank origins cannot reveal a concurrent edit within this transaction.
    fn find(tx: &Connection, m: &Movement) -> ServiceResult<Option<Self>> {
        let group = match &m.transfer_group {
            Some(group) => group.clone(),
            None => {
                let linked: Option<String> = tx
                    .query_row(
                        "SELECT t.transfer_group FROM ledger_banktransaction b
                     LEFT JOIN ledger_transaction t ON t.id=b.transaction_id
                     WHERE b.fee_transaction_id=?1 ORDER BY b.id LIMIT 1",
                        [m.id],
                        |r| r.get(0),
                    )
                    .optional()?
                    .flatten();
                let Some(group) = linked else { return Ok(None) };
                group
            }
        };
        let legs = StoredTransaction::transfer(tx, &group)?;
        let mut statement = tx.prepare(
            "SELECT b.id,b.fee_transaction_id FROM ledger_banktransaction b
             JOIN ledger_transaction t ON t.id=b.transaction_id
             WHERE t.transfer_group=?1 ORDER BY b.id",
        )?;
        let mut rows = statement.query([&group])?;
        let mut origins = Vec::new();
        let mut fee_ids = BTreeSet::new();
        while let Some(row) = rows.next()? {
            origins.push(row.get(0)?);
            if let Some(fee_id) = row.get::<_, Option<i64>>(1)? {
                fee_ids.insert(fee_id);
            }
        }
        Ok(Some(Self {
            legs,
            origins,
            fee_ids,
        }))
    }

    fn fees(&self, tx: &Connection) -> ServiceResult<Vec<Movement>> {
        self.fee_ids
            .iter()
            .map(|&id| {
                StoredTransaction::find(tx, id)?
                    .map(|row| row.movement)
                    .ok_or_else(|| {
                        ServiceError::Domain("La comisión enlazada ya no está disponible.".into())
                    })
            })
            .collect()
    }

    fn reopen(self, tx: &Connection) -> ServiceResult<OperationResult> {
        let invalid = || ServiceError::Domain("El par de traspaso ya no es válido.".into());
        let [first, second] = self.legs.as_slice() else {
            return Err(invalid());
        };
        let Some(&target) = self.origins.first() else {
            return Err(ServiceError::Domain(
                "El traspaso no tiene filas bancarias enlazadas para reabrir.".into(),
            ));
        };
        let a = &first.movement;
        let b = &second.movement;
        if !is_valid_transfer_pair(a, b) && !is_valid_transfer_pair(b, a) {
            return Err(invalid());
        }
        if a.archived {
            return Err(ServiceError::Domain(
                "No se puede reabrir un traspaso archivado.".into(),
            ));
        }
        if first.source != second.source {
            return Err(ServiceError::Domain(
                "El par de traspaso tiene orígenes incompatibles.".into(),
            ));
        }
        let fees = self.fees(tx)?;
        for fee in &fees {
            if Refunds::load(tx, fee.id)?.blocks_removal() {
                return Err(ServiceError::Domain(
                    "No se puede reabrir la comisión mientras conserve reembolsos asociados."
                        .into(),
                ));
            }
        }
        for origin in self.origins {
            write_one(
                tx,
                "UPDATE ledger_banktransaction SET transaction_id=NULL,fee_transaction_id=NULL,
                      status='pending',possible_transfer=0 WHERE id=?1",
                [origin],
            )?;
        }
        let mut removed = self.fee_ids;
        if first.source == "enable_banking" {
            removed.extend([a.id, b.id]);
        }
        let mut attachments_to_delete = Vec::new();
        for &id in &removed {
            delete_id(tx, id, &mut attachments_to_delete)?;
        }
        Ok(OperationResult {
            source: Some("bank".into()),
            target: Some(target),
            removed: removed.into_iter().collect(),
            attachments_to_delete,
        })
    }
}

/// Read a persisted ledger movement for transaction invariant checks.
pub fn load_movement(tx: &Connection, id: i64) -> ServiceResult<Movement> {
    StoredTransaction::find(tx, id)?
        .map(|stored| stored.movement)
        .ok_or_else(|| ServiceError::Domain("El movimiento no está disponible.".into()))
}
