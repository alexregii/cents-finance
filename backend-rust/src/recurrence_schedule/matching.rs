//! Link payments to recurring charges in the same transaction as their source.
//! A month is prepared once. Matching extends it only for uncovered dates.
use super::{calendar_date, materialize_occurrences, sync_annual_reserve};
use crate::financial_read_models::invalidate_movement_aggregates;
use crate::ledger::{
    Cents, SqlCents, format_cents as decimal_text, normalize_match_text, write, write_one,
};
use chrono::{Days, NaiveDate};
use rusqlite::{Connection, OptionalExtension, Transaction, params};

const TOLERANCE_DAYS: u64 = 7;
const RECURRING_TOLERANCE: Days = Days::new(TOLERANCE_DAYS);

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PaymentEdit {
    Keep,
    Reopen,
    Locked,
}

/// Called only when a payment's financial fields change. Retain the original
/// occurrence, never silently match a different bill during an edit.
pub(crate) fn edited_payment(
    reserve_locked: bool,
    same_account: bool,
    same_kind: bool,
    bill: Cents,
    paid: Cents,
    days_from_due: i64,
) -> PaymentEdit {
    if reserve_locked {
        PaymentEdit::Locked
    } else if same_account
        && same_kind
        && bill == paid
        && days_from_due.unsigned_abs() <= TOLERANCE_DAYS
    {
        PaymentEdit::Keep
    } else {
        PaymentEdit::Reopen
    }
}

fn recurring_window(start: NaiveDate, end: NaiveDate) -> rusqlite::Result<(NaiveDate, NaiveDate)> {
    let start = start
        .checked_sub_days(RECURRING_TOLERANCE)
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let end = end
        .checked_add_days(RECURRING_TOLERANCE)
        .ok_or(rusqlite::Error::InvalidQuery)?;
    Ok((start, end))
}

/// Prepares a period and counts the occurrences created in its initial pass.
pub fn generate_recurring_occurrences(
    connection: &mut Connection,
    start: NaiveDate,
    end: NaiveDate,
) -> rusqlite::Result<usize> {
    write(connection, |tx| {
        let created = materialize_occurrences(tx, start, end)?;
        match_period(tx, start, end, Some((start, end)))?;
        Ok(created)
    })
}

struct Payment {
    id: i64,
    kind: String,
    amount: Option<Cents>,
    account_id: i64,
    date: NaiveDate,
    description: String,
    uncategorized: bool,
}

// A direct match materializes dates even for an already linked or archived
// movement. Only eligible payments participate in amount matching.
const PAYMENTS: &str = "
    SELECT t.id, t.kind, CAST(t.amount AS TEXT), t.account_id, t.date, t.description,
           t.category_id IS NULL AND NOT EXISTS (
               SELECT 1 FROM ledger_transactionallocation WHERE transaction_id=t.id
           ) AS uncategorized,
           t.archived=0 AND t.transfer_group IS NULL AND t.recurring_occurrence_id IS NULL
               AND t.kind IN ('income','expense') AS eligible
    FROM ledger_transaction t";

impl Payment {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        let eligible: bool = row.get("eligible")?;
        Ok(Self {
            id: row.get(0)?,
            kind: row.get(1)?,
            amount: if eligible {
                Some(row.get::<_, SqlCents>(2)?.0)
            } else {
                None
            },
            account_id: row.get(3)?,
            date: calendar_date(&row.get::<_, String>(4)?)?,
            description: row.get(5)?,
            uncategorized: row.get("uncategorized")?,
        })
    }
}

fn match_period(
    tx: &Transaction<'_>,
    start: NaiveDate,
    end: NaiveDate,
    mut prepared: Option<(NaiveDate, NaiveDate)>,
) -> rusqlite::Result<()> {
    let (from, to) = recurring_window(start, end)?;
    // Accounts and amounts are independent filters in the historical API.
    // Finish the read before changing any of the selected movements.
    let payments = tx
        .prepare(&format!(
            "WITH pending AS MATERIALIZED (
            SELECT r.account_id, o.amount
            FROM ledger_recurringoccurrence o
            JOIN ledger_recurringrule r ON r.id = o.rule_id
            WHERE o.status = 'pending' AND r.active = 1 AND o.due_date BETWEEN ?1 AND ?2
         )
         {PAYMENTS}
         WHERE eligible AND t.date BETWEEN ?1 AND ?2
           AND t.account_id IN (SELECT account_id FROM pending)
           AND t.amount IN (SELECT amount FROM pending)
         ORDER BY t.date, t.created_at, t.id"
        ))?
        .query_map(params![from.to_string(), to.to_string()], Payment::read)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut matches = tx.prepare(CANDIDATES)?;
    for payment in payments {
        let (first, last) = recurring_window(payment.date, payment.date)?;
        // Every matching window intersects the requested period. In a one-day
        // confirmation they all intersect that day, even without an initial pass.
        if let Some((left, right)) = prepared {
            if first < left || last > right {
                materialize_occurrences(tx, first, last)?;
                prepared = Some((left.min(first), right.max(last)));
            }
        } else {
            materialize_occurrences(tx, first, last)?;
            prepared = Some((first, last));
        }
        link(tx, &mut matches, &payment, (first, last))?;
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
pub enum OccurrenceAction {
    Missing,
    Invalid,
    Waiting,
    Confirmed(i64),
    Skipped,
}

/// Confirms a forecast through existing movements, or skips an active pending row.
pub fn apply_occurrence_action(
    transaction: &Transaction<'_>,
    occurrence_id: i64,
    action: &str,
) -> rusqlite::Result<OccurrenceAction> {
    let occurrence = transaction
        .query_row(
            "SELECT o.status,o.rule_id,o.due_date,r.active FROM ledger_recurringoccurrence o
         JOIN ledger_recurringrule r ON r.id=o.rule_id WHERE o.id=?1",
            [occurrence_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, bool>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((status, rule, due, active)) = occurrence else {
        return Ok(OccurrenceAction::Missing);
    };
    match action {
        "confirm" => {
            if status == "pending" {
                let day = calendar_date(&due)?;
                match_period(transaction, day, day, None)?;
            }
            let movement = transaction
                .query_row(
                    "SELECT t.id FROM ledger_transaction t
                 JOIN ledger_recurringoccurrence o ON o.id=t.recurring_occurrence_id
                 WHERE o.id=?1 AND (?2<>'pending' OR o.status='confirmed')",
                    params![occurrence_id, status],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?;
            Ok(movement.map_or(OccurrenceAction::Waiting, OccurrenceAction::Confirmed))
        }
        "skip" if status == "pending" && active => {
            write_one(
                transaction,
                "UPDATE ledger_recurringoccurrence SET status='skipped' WHERE id=?1 AND status='pending'",
                [occurrence_id],
            )?;
            let next = calendar_date(&due)?
                .succ_opt()
                .ok_or(rusqlite::Error::InvalidQuery)?;
            sync_annual_reserve(transaction, rule, next)?;
            Ok(OccurrenceAction::Skipped)
        }
        _ => Ok(OccurrenceAction::Invalid),
    }
}

/// Called during the manual, bank or CSV write. A returned category is
/// inherited from the rule only when the payment has no explicit split.
pub fn match_recurring_occurrence(
    connection: &Connection,
    id: i64,
) -> rusqlite::Result<Option<i64>> {
    if connection.is_autocommit() {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let payment =
        connection.query_row(&format!("{PAYMENTS} WHERE t.id=?1"), [id], Payment::read)?;
    let (start, end) = recurring_window(payment.date, payment.date)?;
    materialize_occurrences(connection, start, end)?;
    link(
        connection,
        &mut connection.prepare(CANDIDATES)?,
        &payment,
        (start, end),
    )
}

fn link(
    connection: &Connection,
    matches: &mut rusqlite::Statement<'_>,
    payment: &Payment,
    window: (NaiveDate, NaiveDate),
) -> rusqlite::Result<Option<i64>> {
    let Some(amount) = payment.amount else {
        return Ok(None);
    };
    let Some(candidate) = nearest_occurrence(matches, payment, amount, window)? else {
        return Ok(None);
    };
    let occurrence_id = candidate.id;
    let inherited = if payment.uncategorized {
        candidate.category_id
    } else {
        None
    };
    write_one(
        connection,
        "UPDATE ledger_transaction
         SET recurring_occurrence_id = ?1, category_id = COALESCE(category_id, ?2),
             updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
         WHERE id = ?3 AND recurring_occurrence_id IS NULL AND archived = 0
           AND transfer_group IS NULL",
        params![occurrence_id, inherited, payment.id],
    )?;
    write_one(
        connection,
        "UPDATE ledger_recurringoccurrence SET status = 'confirmed'
         WHERE id = ?1 AND status = 'pending'",
        [occurrence_id],
    )?;
    invalidate_movement_aggregates(connection, payment.id, None, payment.uncategorized)?;
    consume_annual_reserve(connection, &candidate, amount)?;
    Ok(inherited)
}

struct Candidate {
    id: i64,
    name: String,
    category_id: Option<i64>,
    annual_expense: Option<i64>,
    due: String,
}

const CANDIDATES: &str = "SELECT o.id, r.name, r.category_id, CAST(o.amount AS TEXT),
                CAST(abs(julianday(o.due_date) - julianday(?5)) AS INTEGER),
                CASE WHEN r.frequency='yearly' AND r.kind='expense' THEN r.id END, o.due_date
         FROM ledger_recurringoccurrence o
         JOIN ledger_recurringrule r ON r.id = o.rule_id
         WHERE o.status = 'pending' AND r.active = 1 AND r.account_id = ?1
           AND r.kind = ?2 AND o.due_date BETWEEN ?3 AND ?4";

/// First select the closest date with the same amount. A tie is resolved by
/// name only if exactly one candidate matches the movement description.
fn nearest_occurrence(
    statement: &mut rusqlite::Statement<'_>,
    payment: &Payment,
    amount: Cents,
    (start, end): (NaiveDate, NaiveDate),
) -> rusqlite::Result<Option<Candidate>> {
    let mut rows = statement.query(params![
        payment.account_id,
        payment.kind,
        start.to_string(),
        end.to_string(),
        payment.date.to_string()
    ])?;
    let mut nearest = i64::MAX;
    let mut candidates = Vec::new();
    while let Some(row) = rows.next()? {
        if row.get::<_, SqlCents>(3)?.0 != amount {
            continue;
        }
        let distance = row.get::<_, i64>(4)?;
        if distance > nearest {
            continue;
        }
        if distance < nearest {
            candidates.clear();
            nearest = distance;
        }
        candidates.push(Candidate {
            id: row.get(0)?,
            name: row.get(1)?,
            category_id: row.get(2)?,
            annual_expense: row.get(5)?,
            due: row.get(6)?,
        });
    }
    if candidates.len() > 1 {
        let description = normalize_match_text(&payment.description);
        candidates.retain(|candidate| {
            let name = normalize_match_text(&candidate.name);
            description.contains(&name) || name.contains(&description)
        });
    }
    Ok(if candidates.len() == 1 {
        candidates.pop()
    } else {
        None
    })
}

fn consume_annual_reserve(
    connection: &Connection,
    candidate: &Candidate,
    amount: Cents,
) -> rusqlite::Result<()> {
    let Some(rule_id) = candidate.annual_expense else {
        return Ok(());
    };
    let objective: Option<(i64, SqlCents)> = connection
        .query_row(
            "SELECT id, CAST(assigned_amount AS TEXT) FROM ledger_savingsobjective
             WHERE recurring_rule_id = ?1 AND archived = 0",
            [rule_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let mut consumed = 0;
    let mut objective_id = None;
    if let Some((id, assigned)) = objective {
        let (remaining, spent) = super::spend_reserve(assigned.0, amount);
        consumed = spent;
        if consumed > 0 {
            objective_id = Some(id);
            write_one(
                connection,
                "UPDATE ledger_savingsobjective SET assigned_amount = ?1, revision = revision + 1
                 WHERE id = ?2",
                params![decimal_text(remaining), id],
            )?;
        }
    }
    write_one(
        connection,
        "UPDATE ledger_recurringoccurrence SET reserve_consumed_amount = ?1,
                reserve_objective_id = ?2 WHERE id = ?3",
        params![decimal_text(consumed), objective_id, candidate.id],
    )?;
    let next = calendar_date(&candidate.due)?
        .succ_opt()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    sync_annual_reserve(connection, rule_id, next)
}
