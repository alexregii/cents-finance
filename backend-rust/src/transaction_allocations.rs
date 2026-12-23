//! Exact category-split validation, persistence, and reporting projections.
//!
//! Standalone writes acquire the writer up front. Nested callers own the outer transaction.

pub use crate::ledger::reporting::category_in_reporting_basis;
pub use crate::ledger::transactions::TransactionAllocationError;
use crate::ledger::{AllocationPart, Cents, RefundAllocation, SqlCents, format_cents};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;
use std::collections::HashSet;

pub const MAX_ALLOCATIONS: usize = 20;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TransactionAllocationState {
    pub id: i64,
    pub kind: String,
    pub amount: Cents,
    pub category_id: Option<i64>,
    pub allocation_revision: i64,
}

fn invalid(message: &str) -> TransactionAllocationError {
    TransactionAllocationError::Invalid(message.into())
}

fn parse_category_id(value: &Value) -> Result<Option<i64>, TransactionAllocationError> {
    if value.is_null() || value == "" {
        return Ok(None);
    }
    crate::json_body::strict_id(value)
        .map(Some)
        .ok_or_else(|| invalid("Una categoría de partida no es válida."))
}

/// Decimal allows digit separators and trailing zeros, never a rounded cent.
fn amount_value_to_cents(value: &Value) -> Result<Cents, TransactionAllocationError> {
    let syntax = || invalid("El importe de una partida no es válido.");
    let precision =
        || invalid("Cada partida debe ser un importe positivo con hasta dos decimales.");
    let raw = match value {
        Value::String(raw) => crate::ledger::normalize_decimal(raw),
        Value::Number(raw) => raw.to_string(),
        _ => return Err(syntax()),
    };
    let unsigned = raw.strip_prefix(['+', '-']).unwrap_or(&raw);
    if matches!(
        unsigned.to_ascii_lowercase().as_str(),
        "nan" | "snan" | "inf" | "infinity"
    ) {
        return Err(precision());
    }
    if let Some((_, exponent)) = raw.split_once(['e', 'E']) {
        let digits = exponent.strip_prefix(['+', '-']).unwrap_or(exponent);
        if digits.is_empty() || !digits.bytes().all(|d| d.is_ascii_digit()) {
            return Err(syntax());
        }
        if exponent.parse::<i64>().is_err() {
            return Err(precision());
        }
    }
    let amount = crate::ledger::parse_normalized_decimal(raw).ok_or_else(syntax)?;
    let cents = amount.exact_cents().map_err(|_| precision())?;
    if cents <= 0 {
        return Err(precision());
    }
    Ok(cents)
}

/// Validates the Django allocation payload shape, exact sum, and category kinds.
pub fn normalize_allocation_payload(
    connection: &Connection,
    payload: &Value,
    kind: &str,
    total: Cents,
) -> Result<Vec<AllocationPart>, TransactionAllocationError> {
    if !matches!(kind, "income" | "expense") {
        return Err(invalid("Los traspasos no admiten partidas por categoría."));
    }
    let rows = payload
        .as_array()
        .filter(|rows| (1..=MAX_ALLOCATIONS).contains(&rows.len()))
        .ok_or_else(|| invalid("Indica entre 1 y 20 partidas."))?;
    let mut parts = Vec::with_capacity(rows.len());
    let mut seen = HashSet::new();
    let mut sum = 0_i128;
    for item in rows {
        let object = item
            .as_object()
            .ok_or_else(|| invalid("Cada partida requiere category_id e importe."))?;
        if object.len() != 2
            || !object.contains_key("category_id")
            || !object.contains_key("amount")
        {
            return Err(invalid("Cada partida requiere category_id e importe."));
        }
        let category_id = parse_category_id(&object["category_id"])?;
        if !seen.insert(category_id) {
            return Err(invalid(
                "No repitas una categoría; combina sus importes en una partida.",
            ));
        }
        let amount = amount_value_to_cents(&object["amount"])?;
        sum = sum.checked_add(amount).ok_or_else(|| {
            invalid(
                "La suma de las partidas debe coincidir exactamente con el importe del movimiento.",
            )
        })?;
        parts.push(AllocationPart {
            id: 0,
            category_id,
            amount,
            position: 0,
        });
    }
    if sum != total {
        return Err(invalid(
            "La suma de las partidas debe coincidir exactamente con el importe del movimiento.",
        ));
    }
    let ids: Vec<_> = seen.into_iter().flatten().collect();
    if ids.is_empty() {
        return Ok(parts);
    }
    let (count, wrong): (i64, bool) = connection.query_row(
        "SELECT count(*),coalesce(max(kind IS NOT ?2),0)
         FROM ledger_category WHERE id IN (SELECT value FROM json_each(?1))",
        params![serde_json::json!(ids).to_string(), kind],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if count != ids.len() as i64 {
        return Err(invalid("Una categoría de partida ya no está disponible."));
    }
    if wrong {
        return Err(invalid(
            "Las categorías de las partidas deben corresponder al tipo del movimiento.",
        ));
    }
    Ok(parts)
}

fn current_parts(
    transaction: &TransactionAllocationState,
    rows: &[AllocationPart],
) -> Vec<AllocationPart> {
    if rows.is_empty() {
        vec![AllocationPart {
            id: 0,
            category_id: transaction.category_id,
            amount: transaction.amount,
            position: 0,
        }]
    } else {
        rows.to_vec()
    }
}

pub(crate) fn same_parts(left: &[AllocationPart], right: &[AllocationPart]) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .zip(right)
            .all(|(old, new)| old.category_id == new.category_id && old.amount == new.amount)
}

pub(crate) fn load_state(
    connection: &Connection,
    transaction_id: i64,
) -> Result<TransactionAllocationState, TransactionAllocationError> {
    connection
        .query_row(
            "SELECT id, kind, CAST(amount AS TEXT), category_id, allocation_revision
             FROM ledger_transaction WHERE id = ?1",
            [transaction_id],
            |row| {
                Ok(TransactionAllocationState {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    amount: row.get::<_, SqlCents>(2)?.0,
                    category_id: row.get(3)?,
                    allocation_revision: row.get(4)?,
                })
            },
        )
        .map_err(Into::into)
}

fn load_rows(
    connection: &Connection,
    transaction_id: i64,
) -> Result<Vec<AllocationPart>, TransactionAllocationError> {
    let mut statement = connection.prepare(
        "SELECT id, category_id, CAST(amount AS TEXT), position
         FROM ledger_transactionallocation WHERE transaction_id = ?1 ORDER BY position, id",
    )?;
    let rows = statement.query_map([transaction_id], |row| {
        Ok(AllocationPart {
            id: row.get(0)?,
            category_id: row.get(1)?,
            amount: row.get::<_, SqlCents>(2)?.0,
            position: row.get::<_, u16>(3)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

/// Atomically replaces a transaction split without committing an outer transaction.
pub fn replace_transaction_allocations(
    connection: &mut impl crate::ledger::WriteScope,
    transaction_id: i64,
    payload: &Value,
    expected_revision: Option<i64>,
) -> Result<(TransactionAllocationState, bool), TransactionAllocationError> {
    connection.atomic(|tx| {
        let current = load_state(tx, transaction_id)?;
        let parts = normalize_allocation_payload(tx, payload, &current.kind, current.amount)?;
        replace_parts(tx, current, &parts, expected_revision, None)
    })
}

/// The movement can already contain an edit at this point. Its implicit
/// category and amount must be compared against the pre-edit values.
pub(crate) fn replace_parts(
    db: &Connection,
    mut current: TransactionAllocationState,
    parts: &[AllocationPart],
    expected_revision: Option<i64>,
    previous: Option<(Cents, Option<i64>)>,
) -> Result<(TransactionAllocationState, bool), TransactionAllocationError> {
    if expected_revision.is_some_and(|revision| revision < 0) {
        return Err(invalid("expected_allocation_revision no es válido."));
    }
    let id = current.id;
    let existing = load_rows(db, id)?;
    let unchanged = match parts {
        [single] if existing.is_empty() => {
            previous.unwrap_or((current.amount, current.category_id))
                == (single.amount, single.category_id)
        }
        _ => same_parts(&existing, parts),
    };
    if unchanged {
        return Ok((current, false));
    }
    if expected_revision.is_some_and(|revision| revision != current.allocation_revision) {
        return Err(TransactionAllocationError::Conflict);
    }

    let removed = db.execute(
        "DELETE FROM ledger_transactionallocation WHERE transaction_id=?1",
        [id],
    )?;
    if removed != existing.len() {
        return Err(rusqlite::Error::StatementChangedRows(removed).into());
    }
    current.category_id = if let [single] = parts {
        single.category_id
    } else {
        let mut insert = db.prepare(
            "INSERT INTO ledger_transactionallocation (category_id,amount,position,transaction_id)
             VALUES (?1,?2,?3,?4)",
        )?;
        for (position, part) in parts.iter().enumerate() {
            insert.insert(params![
                part.category_id,
                format_cents(part.amount),
                position as i64,
                id
            ])?;
        }
        None
    };
    current.allocation_revision = current
        .allocation_revision
        .checked_add(1)
        .ok_or(TransactionAllocationError::Overflow)?;
    let changed = db.execute(
        "UPDATE ledger_transaction SET category_id=?1,allocation_revision=?2,
         updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=?3",
        params![current.category_id, current.allocation_revision, id],
    )?;
    if changed != 1 {
        return Err(rusqlite::Error::StatementChangedRows(changed).into());
    }
    crate::financial_read_models::invalidate_aggregates(db, id).map_err(|why| match why {
        rusqlite::Error::InvalidQuery => invalid("transaction date is not a valid ISO date"),
        other => other.into(),
    })?;
    Ok((current, true))
}

/// Returns explicitly stored rows, or the legacy single category projection.
pub fn transaction_allocation_parts(
    connection: &Connection,
    transaction_id: i64,
) -> Result<Vec<AllocationPart>, TransactionAllocationError> {
    let state = load_state(connection, transaction_id)?;
    Ok(current_parts(
        &state,
        &load_rows(connection, transaction_id)?,
    ))
}

fn category_excluded(
    connection: &Connection,
    category_id: Option<i64>,
) -> Result<Option<bool>, TransactionAllocationError> {
    let Some(category_id) = category_id else {
        return Ok(None);
    };
    connection
        .query_row(
            "SELECT exclude_from_analytics FROM ledger_category WHERE id = ?1",
            [category_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(Into::into)
}

pub fn transaction_amount_in_reporting_basis(
    connection: &Connection,
    transaction_id: i64,
    basis: &str,
) -> Result<Cents, TransactionAllocationError> {
    transaction_allocation_parts(connection, transaction_id)?
        .iter()
        .filter_map(
            |part| match category_excluded(connection, part.category_id) {
                Ok(excluded) if category_in_reporting_basis(excluded, basis) => {
                    Some(Ok(part.amount))
                }
                Ok(_) => None,
                Err(error) => Some(Err(error)),
            },
        )
        .try_fold(0_i128, |sum, amount| {
            sum.checked_add(amount?)
                .ok_or(TransactionAllocationError::Overflow)
        })
}

pub fn refund_extra_parts_in_basis(
    connection: &Connection,
    allocation: &RefundAllocation,
    basis: &str,
) -> Result<Vec<(Option<i64>, Cents)>, TransactionAllocationError> {
    if allocation.extra_by_category.is_empty() {
        return Ok(Vec::new());
    }
    let actual = if allocation.extra_follows_refund_allocations {
        Some(
            transaction_allocation_parts(connection, allocation.refund.id)?
                .into_iter()
                .map(|part| part.category_id)
                .collect::<HashSet<_>>(),
        )
    } else {
        None
    };
    let mut parts = Vec::new();
    for &(id, amount) in &allocation.extra_by_category {
        let source = if let Some(categories) = &actual {
            if !categories.contains(&id) {
                continue;
            }
            id
        } else if allocation.split_expense {
            allocation.refund.category_id
        } else {
            allocation.expense.category_id
        };
        if category_in_reporting_basis(category_excluded(connection, source)?, basis) {
            parts.push((id, amount));
        }
    }
    Ok(parts)
}
