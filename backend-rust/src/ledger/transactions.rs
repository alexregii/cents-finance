//! Common SQLite representation for reviewing, editing and reporting movements.
//! Single rows and transfer pairs read just their parent fields. Batch readers
//! also fetch allocations in the caller's snapshot, ordered by position and ID.

use super::{AllocationPart, Cents, Movement, SqlCents};
use rusqlite::{Connection, OptionalExtension, params_from_iter};
use std::collections::HashMap;

#[derive(Debug)]
pub enum TransactionAllocationError {
    Invalid(String),
    Conflict,
    Sql(rusqlite::Error),
    Overflow,
}

impl std::fmt::Display for TransactionAllocationError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(message) => formatter.write_str(message),
            Self::Conflict => {
                formatter.write_str("Las partidas cambiaron; vuelve a cargar el movimiento.")
            }
            Self::Sql(error) => error.fmt(formatter),
            Self::Overflow => {
                formatter.write_str("allocation amount exceeds the supported integer range")
            }
        }
    }
}

impl std::error::Error for TransactionAllocationError {}

impl From<rusqlite::Error> for TransactionAllocationError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sql(error)
    }
}

pub(crate) const UNCATEGORIZED_MOVEMENT_SQL: &str = "(
    EXISTS (SELECT 1 FROM ledger_transactionallocation a WHERE a.transaction_id=t.id AND a.category_id IS NULL)
    OR (t.category_id IS NULL AND NOT EXISTS (SELECT 1 FROM ledger_transactionallocation a WHERE a.transaction_id=t.id))
)";

// Both queries append their own fields after these nine columns. Reports
// already read the ID to group allocation rows before decoding a movement.
pub(super) const MOVEMENT_COLUMNS: &str = "t.id,t.kind,CAST(t.amount AS TEXT),t.date,t.created_at,
                                         t.account_id,t.archived,t.transfer_group,t.category_id";

pub(super) fn movement_from_row(row: &rusqlite::Row<'_>, id: i64) -> rusqlite::Result<Movement> {
    Ok(Movement {
        id,
        kind: row.get(1)?,
        amount: row.get::<_, SqlCents>(2)?.0,
        date: row.get(3)?,
        created_at: row.get(4)?,
        account_id: row.get(5)?,
        archived: row.get(6)?,
        transfer_group: row.get(7)?,
        category_id: row.get(8)?,
        allocations: Vec::new(),
    })
}

fn stored_select(filter: &str) -> String {
    format!(
        "SELECT {MOVEMENT_COLUMNS},description,notes,source,refund_for_id,
                allocation_revision,recurring_occurrence_id FROM ledger_transaction t{filter}"
    )
}

// A historical SQLite position can exceed the range accepted by the financial model.
// Rendering existing rows must not coerce stored positions into accounting inputs.
#[derive(Clone, Debug)]
pub(crate) struct StoredAllocation {
    pub(crate) id: i64,
    pub(crate) category_id: Option<i64>,
    pub(crate) amount: Cents,
    pub(crate) position: i64,
}

#[derive(Clone, Debug)]
pub(crate) struct StoredTransaction {
    pub(crate) movement: Movement,
    pub(crate) explicit_allocations: Vec<StoredAllocation>,
    pub(crate) description: String,
    pub(crate) notes: String,
    pub(crate) source: String,
    pub(crate) refund_for: Option<i64>,
    pub(crate) revision: i64,
    pub(crate) occurrence_id: Option<i64>,
}

impl StoredTransaction {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            movement: movement_from_row(row, row.get(0)?)?,
            description: row.get(9)?,
            notes: row.get(10)?,
            source: row.get(11)?,
            refund_for: row.get(12)?,
            revision: row.get(13)?,
            occurrence_id: row.get(14)?,
            explicit_allocations: Vec::new(),
        })
    }

    pub(crate) fn find(db: &Connection, id: i64) -> rusqlite::Result<Option<Self>> {
        db.query_row(&stored_select(" WHERE id=?1"), [id], Self::read)
            .optional()
    }

    pub(crate) fn transfer(db: &Connection, group: &str) -> rusqlite::Result<Vec<Self>> {
        db.prepare(&stored_select(" WHERE transfer_group=?1 ORDER BY id"))?
            .query_map([group], Self::read)?
            .collect()
    }
}

fn explicit_allocations(
    conn: &Connection,
    ids: Option<&str>,
) -> rusqlite::Result<HashMap<i64, Vec<StoredAllocation>>> {
    let filter = if ids.is_some() {
        " WHERE transaction_id IN (SELECT value FROM json_each(?1))"
    } else {
        ""
    };
    let mut statement = conn.prepare(&format!(
        "SELECT id, transaction_id, category_id, CAST(amount AS TEXT), position
         FROM ledger_transactionallocation{filter} ORDER BY transaction_id, position, id"
    ))?;
    let mut rows = statement.query(params_from_iter(ids))?;
    let mut allocations = HashMap::<i64, Vec<_>>::new();
    while let Some(row) = rows.next()? {
        allocations
            .entry(row.get(1)?)
            .or_default()
            .push(StoredAllocation {
                id: row.get(0)?,
                category_id: row.get(2)?,
                amount: row.get::<_, SqlCents>(3)?.0,
                position: row.get(4)?,
            });
    }
    Ok(allocations)
}

pub(crate) fn stored_rows(
    conn: &Connection,
    ids: Option<&str>,
) -> rusqlite::Result<Vec<StoredTransaction>> {
    let filter = if ids.is_some() {
        " WHERE id IN (SELECT value FROM json_each(?1))"
    } else {
        ""
    };
    let mut allocations = explicit_allocations(conn, ids)?;
    let mut statement = conn.prepare(&stored_select(filter))?;
    statement
        .query_map(params_from_iter(ids), |row| {
            let mut stored = StoredTransaction::read(row)?;
            stored.explicit_allocations =
                allocations.remove(&stored.movement.id).unwrap_or_default();
            Ok(stored)
        })?
        .collect()
}

pub(crate) fn movements(
    conn: &Connection,
    ids: Option<&str>,
) -> rusqlite::Result<Vec<StoredTransaction>> {
    let mut rows = stored_rows(conn, ids)?;
    for row in &mut rows {
        let movement = &mut row.movement;
        if row.explicit_allocations.is_empty() {
            movement.allocations.push(AllocationPart {
                id: 0,
                category_id: movement.category_id,
                amount: movement.amount,
                position: 0,
            });
        }
        for part in &row.explicit_allocations {
            movement.allocations.push(AllocationPart {
                id: part.id,
                category_id: part.category_id,
                amount: part.amount,
                position: u16::try_from(part.position)
                    .map_err(|_| rusqlite::Error::IntegralValueOutOfRange(4, part.position))?,
            });
        }
    }
    Ok(rows)
}
