//! Pending imports, account health and the actionable review queue.
use super::DashboardError;
use crate::dashboard::format::db_timestamp;
use crate::ledger::transactions::UNCATEGORIZED_MOVEMENT_SQL;
use crate::ledger::{
    Cents, SqlCents, calendar::stored_date, money_json, read_snapshot, timestamp_utc,
};
use chrono::TimeDelta;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DashboardReviewSummary {
    pub bank_pending_count: i64,
    pub csv_pending_count: i64,
    pub total_pending_count: i64,
    pub bank_pending_amount: f64,
    pub csv_pending_amount: f64,
    pub pending_net_amount: f64,
    pub last_bank_sync_at: String,
    pub last_bank_imported_date: String,
    pub bank_connections_active: i64,
    pub bank_connections_stale: i64,
    pub bank_connections_with_errors: i64,
    pub bank_connections_needing_reconnect: i64,
    pub bank_accounts_linked: i64,
    pub has_pending_review: bool,
    pub pending_import_batches: i64,
    pub has_banking_configured: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DashboardActivationSummary {
    pub has_active_account: bool,
    pub has_reviewed_movement: bool,
    pub pending_review_count: i64,
    pub has_savings_objective: bool,
    pub distinct_activity_months: i64,
    pub is_mature: bool,
    pub time_to_first_reviewed_movement_seconds: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DashboardReviewTask {
    pub id: String,
    #[serde(rename = "type")]
    pub task_type: String,
    pub priority: i64,
    pub title: String,
    pub detail: String,
    pub impact: f64,
    pub href: String,
}

#[derive(Default)]
struct Pending {
    count: i64,
    duplicates: i64,
    amount: Cents,
}

fn pending(connection: &Connection, table: &str) -> Result<Pending, DashboardError> {
    let mut statement = connection.prepare(&format!(
        "SELECT kind = 'expense', CAST(amount AS TEXT), possible_duplicate = 1
         FROM {table} WHERE status = 'pending'"
    ))?;
    let mut rows = statement.query([])?;
    let mut result = Pending::default();
    while let Some(row) = rows.next()? {
        let SqlCents(amount) = row.get(1).map_err(|_| DashboardError::InvalidStoredMoney)?;
        // Unconfirmed rows use the sign of a purchase only, unlike booked transfers.
        result.amount = if row.get::<_, bool>(0)? {
            result.amount.checked_sub(amount)
        } else {
            result.amount.checked_add(amount)
        }
        .ok_or(DashboardError::InvalidStoredMoney)?;
        result.count += 1;
        result.duplicates += row.get::<_, i64>(2)?;
    }
    Ok(result)
}

pub(super) struct Review {
    pub summary: DashboardReviewSummary,
    bank: Pending,
    csv: Pending,
    pending_net_amount: Cents,
    connection_issues: i64,
}

impl Review {
    pub fn queue_and_activation(
        &self,
        db: &Connection,
        today: &str,
    ) -> Result<(Vec<DashboardReviewTask>, DashboardActivationSummary), DashboardError> {
        let (activation, uncategorized) = activity(db, &self.summary, true)?;
        let tasks = queue(
            db,
            today,
            (self.bank.count, self.bank.duplicates),
            (self.csv.count, self.csv.duplicates),
            self.connection_issues,
            uncategorized,
        )?;
        Ok((tasks, activation))
    }

    pub fn api_json(&self) -> Result<Value, DashboardError> {
        // Keep the published f64 summary API, but serialize from the exact totals.
        let mut payload = serde_json::to_value(&self.summary)?;
        payload["bank_pending_amount"] = money_json(self.bank.amount);
        payload["csv_pending_amount"] = money_json(self.csv.amount);
        payload["pending_net_amount"] = money_json(self.pending_net_amount);
        Ok(payload)
    }
}

/// Builds the review summary entirely from current SQLite rows.
pub fn review_summary(
    connection: &Connection,
    now_db: &str,
    banking_configured: bool,
    format_timestamp: impl Fn(&str) -> String,
) -> Result<DashboardReviewSummary, DashboardError> {
    let _snapshot = read_snapshot(connection)?;
    Ok(load(connection, now_db, banking_configured, format_timestamp)?.summary)
}

pub(super) fn load(
    connection: &Connection,
    now_db: &str,
    banking_configured: bool,
    format_timestamp: impl Fn(&str) -> String,
) -> Result<Review, DashboardError> {
    let bank = pending(connection, "ledger_banktransaction")?;
    let csv = pending(connection, "ledger_importrow")?;
    let bank_pending_count = bank.count;
    let csv_pending_count = csv.count;
    let pending_net_amount = bank
        .amount
        .checked_add(csv.amount)
        .ok_or(DashboardError::InvalidStoredMoney)?;
    let now = timestamp_utc(now_db);
    let cutoff = now
        .and_then(|time| time.checked_sub_signed(TimeDelta::hours(23)))
        .map(db_timestamp);
    let (active, last_sync, stale): (i64, Option<String>, i64) = connection.query_row(
        "SELECT COUNT(DISTINCT c.id), MAX(c.last_synced_at),
                COUNT(DISTINCT c.id) FILTER (WHERE c.last_synced_at IS NULL
                    OR c.last_synced_at <= ?1 OR c.last_synced_at > ?2)
         FROM ledger_bankconnection c
         JOIN ledger_bankaccount b ON b.connection_id = c.id
         JOIN ledger_account a ON a.id = b.account_id
         WHERE c.status = 'authorized' AND a.active = 1",
        params![cutoff, now.map(db_timestamp)],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let last_imported_date: Option<String> = connection.query_row(
        "SELECT MAX(booking_date) FROM ledger_banktransaction WHERE status = 'imported'",
        [],
        |row| row.get(0),
    )?;
    let (errors, reconnects, connection_issues) = connection.query_row(
        "SELECT COUNT(*) FILTER (WHERE last_error != ''),
                COUNT(*) FILTER (WHERE status = 'needs_reconnect'),
                COUNT(*) FILTER (WHERE last_error != '' OR status = 'needs_reconnect')
         FROM ledger_bankconnection",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let linked: i64 =
        connection.query_row("SELECT COUNT(*) FROM ledger_bankaccount", [], |row| {
            row.get(0)
        })?;
    let pending_batches: i64 = connection.query_row(
        "SELECT COUNT(*) FROM ledger_importbatch WHERE status = 'review'",
        [],
        |row| row.get(0),
    )?;
    let total_pending_count = bank_pending_count + csv_pending_count;
    let summary = DashboardReviewSummary {
        bank_pending_count,
        csv_pending_count,
        total_pending_count,
        bank_pending_amount: bank.amount as f64 / 100.0,
        csv_pending_amount: csv.amount as f64 / 100.0,
        pending_net_amount: pending_net_amount as f64 / 100.0,
        last_bank_sync_at: last_sync
            .map(|value| format_timestamp(&value))
            .unwrap_or_default(),
        last_bank_imported_date: last_imported_date.unwrap_or_default(),
        bank_connections_active: active,
        bank_connections_stale: stale,
        bank_connections_with_errors: errors,
        bank_connections_needing_reconnect: reconnects,
        bank_accounts_linked: linked,
        has_pending_review: total_pending_count > 0,
        pending_import_batches: pending_batches,
        has_banking_configured: banking_configured,
    };
    Ok(Review {
        summary,
        bank,
        csv,
        pending_net_amount,
        connection_issues,
    })
}

/// Derives onboarding facts from actual account, movement, review and savings rows.
pub fn activation_summary(
    connection: &Connection,
    review: &DashboardReviewSummary,
) -> Result<DashboardActivationSummary, DashboardError> {
    Ok(activity(connection, review, false)?.0)
}

fn uncategorized_expense() -> String {
    format!("t.kind='expense' AND t.transfer_group IS NULL AND {UNCATEGORIZED_MOVEMENT_SQL}")
}

// Bootstrap can count uncategorized expenses during the same ledger scan.
// The standalone activation API does not depend on allocation rows.
fn activity(
    connection: &Connection,
    review: &DashboardReviewSummary,
    include_queue: bool,
) -> Result<(DashboardActivationSummary, i64), DashboardError> {
    let count = if include_queue {
        format!("COUNT(*) FILTER (WHERE {})", uncategorized_expense())
    } else {
        "0".into()
    };
    let (
        has_active_account,
        has_savings_objective,
        first_account,
        first_movement,
        distinct_months,
        uncategorized,
    ) = connection.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM ledger_account WHERE active = 1),
                    EXISTS(SELECT 1 FROM ledger_savingsobjective),
                    (SELECT MIN(created_at) FROM ledger_account),
                    MIN(created_at), COUNT(DISTINCT substr(date, 1, 7)), {count}
             FROM ledger_transaction t WHERE archived = 0 AND kind IN ('income', 'expense')"
        ),
        [],
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, i64>(4)?,
                row.get(5)?,
            ))
        },
    )?;
    // Older SQLite ledgers may store the creation date alone at midnight.
    let created = |raw: &str| {
        timestamp_utc(raw).or_else(|| {
            stored_date(raw).map(|date| date.and_time(chrono::NaiveTime::MIN).and_utc())
        })
    };
    let elapsed = first_account
        .as_deref()
        .and_then(created)
        .zip(first_movement.as_deref().and_then(created))
        .map(|(start, end)| (end - start).num_seconds().max(0));
    Ok((
        DashboardActivationSummary {
            has_active_account,
            has_reviewed_movement: first_movement.is_some(),
            pending_review_count: review.total_pending_count,
            has_savings_objective,
            distinct_activity_months: distinct_months,
            is_mature: distinct_months >= 3,
            time_to_first_reviewed_movement_seconds: elapsed,
        },
        uncategorized,
    ))
}

/// Returns the same actionable queue and stable priority ordering as Django.
pub fn review_queue(
    connection: &Connection,
    today: &str,
) -> Result<Vec<DashboardReviewTask>, DashboardError> {
    let _snapshot = read_snapshot(connection)?;
    // Standalone queue reads need no monetary amounts. Bootstrap supplies
    // these counts from its signed summary instead.
    let counts = |table: &str| {
        let sql = format!(
            "SELECT COUNT(*), COUNT(*) FILTER (WHERE possible_duplicate = 1)
             FROM {table} WHERE status = 'pending'"
        );
        connection.query_row(&sql, [], |row| Ok((row.get(0)?, row.get(1)?)))
    };
    let bank = counts("ledger_banktransaction")?;
    let csv = counts("ledger_importrow")?;
    let issues = connection.query_row(
        "SELECT COUNT(*) FROM ledger_bankconnection
         WHERE last_error != '' OR status = 'needs_reconnect'",
        [],
        |row| row.get(0),
    )?;
    let uncategorized = connection.query_row(
        &format!(
            "SELECT COUNT(*) FROM ledger_transaction t WHERE t.archived=0 AND {}",
            uncategorized_expense()
        ),
        [],
        |row| row.get(0),
    )?;
    queue(connection, today, bank, csv, issues, uncategorized)
}

fn queue(
    connection: &Connection,
    today: &str,
    (pending_bank, duplicate_bank): (i64, i64),
    (pending_csv, duplicate_csv): (i64, i64),
    connections: i64,
    uncategorized: i64,
) -> Result<Vec<DashboardReviewTask>, DashboardError> {
    let expired: i64 = connection.query_row(
        "SELECT COUNT(*) FROM ledger_recurringrule WHERE active = 1 AND end_date < ?1",
        [today],
        |row| row.get(0),
    )?;
    // Bank duplicates take precedence. Only a CSV-only link needs a batch id.
    let batch_id: Option<i64> = if duplicate_bank == 0 && duplicate_csv > 0 {
        connection
            .query_row(
                "SELECT r.batch_id FROM ledger_importrow r
                 JOIN ledger_importbatch b ON b.id = r.batch_id
                 WHERE r.status = 'pending' AND r.possible_duplicate = 1
                 ORDER BY b.created_at DESC, b.id DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()?
    } else {
        None
    };

    let mut tasks = Vec::new();
    let mut add = |id: &str, priority: i64, title: &str, detail: String, href: &str| {
        tasks.push(DashboardReviewTask {
            id: id.into(),
            task_type: id.split_once(':').map_or(id, |(kind, _)| kind).into(),
            priority,
            title: title.into(),
            detail,
            impact: 0.0,
            href: href.into(),
        });
    };

    if pending_csv > 0 {
        add(
            "csv:pending",
            10,
            "Importaciones CSV pendientes",
            if pending_csv == 1 {
                "1 fila espera confirmación.".into()
            } else {
                format!("{pending_csv} filas esperan confirmación.")
            },
            "/?tab=review&focus=csv-review",
        );
    }
    if pending_bank > 0 {
        add(
            "bank:pending",
            10,
            "Movimientos bancarios pendientes",
            if pending_bank == 1 {
                "1 movimiento espera confirmación.".into()
            } else {
                format!("{pending_bank} movimientos esperan confirmación.")
            },
            "/?tab=review&focus=bank-review",
        );
    }
    let duplicates = duplicate_csv + duplicate_bank;
    if duplicates > 0 {
        let duplicate_href = if duplicate_bank > 0 {
            "/?tab=review&focus=bank-duplicate".into()
        } else if let Some(id) = batch_id {
            format!("/?tab=review&focus=csv-review&batch={id}")
        } else {
            "/?tab=review&focus=csv-review".into()
        };
        add(
            "duplicates:pending",
            20,
            "Posibles duplicados",
            if duplicates == 1 {
                "1 fila requiere una decisión.".into()
            } else {
                format!("{duplicates} filas requieren una decisión.")
            },
            &duplicate_href,
        );
    }
    if uncategorized > 0 {
        add(
            "transactions:uncategorized",
            30,
            "Gastos sin categoría",
            if uncategorized == 1 {
                "A 1 gasto le falta categoría.".into()
            } else {
                format!("A {uncategorized} gastos les falta categoría.")
            },
            "/?tab=transactions&kind=expense&category_family=uncategorized",
        );
    }
    if expired > 0 {
        add(
            "recurring:expired",
            35,
            "Reglas recurrentes vencidas",
            if expired == 1 {
                "1 regla terminó antes de hoy.".into()
            } else {
                format!("{expired} reglas terminaron antes de hoy.")
            },
            "/?tab=planning#rules-expired",
        );
    }
    if connections > 0 {
        add(
            "bank:connection",
            5,
            "Conexiones bancarias con incidencia",
            if connections == 1 {
                "1 conexión requiere atención.".into()
            } else {
                format!("{connections} conexiones requieren atención.")
            },
            "/?tab=accounts#bank-connections",
        );
    }
    tasks.sort_by(|left, right| (left.priority, &left.id).cmp(&(right.priority, &right.id)));
    Ok(tasks)
}
