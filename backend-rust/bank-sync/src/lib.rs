//! SQLite queue contract used by HTTP handlers and local workers.
//!
//! Timestamps are Django SQLite values (`YYYY-MM-DD HH:MM:SS.ffffff`) so
//! ordering and due-date comparisons match the existing ORM representation.

use chrono::{DateTime, NaiveDateTime, NaiveTime, TimeDelta, TimeZone, Timelike, Utc};
use chrono_tz::Europe::Madrid;
use rusqlite::ErrorCode::{DatabaseBusy, DatabaseLocked};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use std::thread;
use std::time::Duration;

mod client;
pub mod connections;
#[path = "../../src/ledger/ledger_zone.rs"]
pub mod ledger_zone;
pub mod personal;
mod sync;

pub use client::{BankingConfig, ClientError, EnableBankingClient, PsuContext};
pub use sync::{
    model::{BankApi, BankApiError, SyncReport},
    sync_claimed_run,
};

pub const ACTIVE_STATUSES: [&str; 2] = ["queued", "running"];
pub const RATE_LIMIT_PREFIX: &str = "El banco ha alcanzado su límite de consultas.";
pub const BANK_CLOCK_ERROR: &str =
    "El proveedor rechazó la hora del servidor. Se debe revisar la sincronización del reloj.";
pub const UNAVAILABLE_ERROR: &str =
    "La conexión bancaria ya no está autorizada. Vuelve a conectarla antes de sincronizar.";
pub const CANCELLED_ERROR: &str = "La conexión o sincronización dejó de estar activa.";
pub const STALE_ERROR: &str =
    "La sincronización tardó demasiado y se ha detenido. Vuelve a intentarlo.";
pub const GENERIC_FAILURE: &str = "La sincronización ha fallado.";
pub const DISCONNECTED_ERROR: &str = "La conexión bancaria se ha desconectado.";
pub const DEFAULT_BUSY_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug)]
pub enum QueueError {
    Sqlite(rusqlite::Error),
    Unavailable,
    InvalidArgument(&'static str),
}

impl std::fmt::Display for QueueError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Sqlite(error) => write!(f, "SQLite bank queue error: {error}"),
            Self::Unavailable => f.write_str(UNAVAILABLE_ERROR),
            Self::InvalidArgument(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for QueueError {}

impl From<rusqlite::Error> for QueueError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Sqlite(value)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncRun {
    pub id: i64,
    pub connection_id: Option<i64>,
    pub status: String,
    pub imported_count: i64,
    pub pending_count: i64,
    pub error: String,
    pub started_at: String,
    pub finished_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureDisposition {
    KeepAuthorized,
    NeedsReconnect,
}

/// Preserve the journal mode selected by migrations during database setup.
pub fn configure_connection(
    connection: &Connection,
    busy_timeout: Duration,
) -> Result<(), QueueError> {
    connection.busy_timeout(busy_timeout)?;
    connection.execute_batch("PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;")?;
    Ok(())
}

/// Enqueue exactly one active run for an authorized connection.
pub fn enqueue_connection_sync(
    db: &mut Connection,
    connection_id: i64,
    now: &str,
) -> Result<SyncRun, QueueError> {
    retry_write(db, |tx| {
        start_sync(tx, connection_id, now, Start::Enqueue).map(|(run, _)| run)
    })
}

/// Claim this connection's queued run, or start one if the caller will run it now.
pub fn begin_connection_sync(
    db: &mut Connection,
    connection_id: i64,
    now: &str,
) -> Result<(SyncRun, bool), QueueError> {
    retry_write(db, |tx| start_sync(tx, connection_id, now, Start::Claim))
}

#[derive(Clone, Copy)]
enum Start {
    Enqueue,
    Claim,
}

fn start_sync(
    tx: &Transaction<'_>,
    connection_id: i64,
    now: &str,
    start: Start,
) -> Result<(SyncRun, bool), QueueError> {
    let state = reconcile_in_tx(tx, connection_id, now)?;
    if !state.authorized {
        return Err(QueueError::Unavailable);
    }
    // Hold the writer lock from reconciliation through the insert or promotion.
    let claim = matches!(start, Start::Claim);
    let (run, claimed) = match state.active {
        Some(run) if claim && run.status == "queued" => {
            let promoted = tx
                .query_row(
                    "UPDATE ledger_banksyncrun SET status='running', started_at=?1
                     WHERE id=?2 AND status='queued' RETURNING *",
                    params![now, run.id],
                    read_run,
                )
                .optional()?;
            match promoted {
                Some(promoted) => (promoted, true),
                None => (run, false),
            }
        }
        Some(run) => (run, false),
        None => {
            let status = if claim { "running" } else { "queued" };
            let run = tx.query_row(
                "INSERT INTO ledger_banksyncrun (
                    connection_id, status, imported_count, pending_count, error, started_at, finished_at
                 ) VALUES (?1, ?2, 0, 0, '', ?3, NULL) RETURNING *",
                params![connection_id, status, now],
                read_run,
            )?;
            (run, claim)
        }
    };
    mark_syncing(tx, &run)?;
    Ok((run, claimed))
}

/// Claim the oldest authorized queued run with a compare-and-set transition.
pub fn claim_next_bank_sync(db: &mut Connection, now: &str) -> Result<Option<SyncRun>, QueueError> {
    retry_write(db, |tx| {
        let run = tx.query_row(
            "UPDATE ledger_banksyncrun SET status='running', started_at=?1
             WHERE status='queued' AND id=(
                SELECT r.id FROM ledger_banksyncrun r JOIN ledger_bankconnection c ON c.id=r.connection_id
                WHERE r.status='queued' AND c.status='authorized' ORDER BY r.started_at, r.id LIMIT 1
             ) RETURNING *",
            [now],
            read_run,
        ).optional()?;
        if let Some(run) = &run {
            mark_syncing(tx, run)?;
        }
        Ok(run)
    })
}

/// Reconcile the denormalized connection state using Django's ten-minute stale
/// threshold and thirty-second grace period.
pub fn reconcile_connection_sync_state(
    db: &mut Connection,
    connection_id: i64,
    now: &str,
) -> Result<(), QueueError> {
    retry_write(db, |tx| {
        reconcile_in_tx(tx, connection_id, now)?;
        Ok(())
    })
}

const TIMESTAMP_FORMAT: &str = "%Y-%m-%d %H:%M:%S%.6f";

fn sqlite_now() -> String {
    Utc::now().format(TIMESTAMP_FORMAT).to_string()
}
const RETRY_MARKER: &str = "Reintento tras ";
const MIN_RETRY_AFTER_SECS: u64 = 15 * 60;
const MAX_RETRY_AFTER_SECS: u64 = 24 * 3600;

/// Compute the active ledger-local background sync slot (`08:00` or `20:30`)
/// and the fixed `due_before` cutoff (slot minus 2h) so at most 2 background
/// syncs run per day and recent interactive syncs skip redundant background runs.
pub fn scheduled_sync_slot(now: DateTime<Utc>) -> (String, String) {
    let zone = std::env::var("TIME_ZONE")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(Madrid);
    scheduled_sync_slot_in(now, zone)
}

fn scheduled_sync_slot_in(now: DateTime<Utc>, zone: chrono_tz::Tz) -> (String, String) {
    let local = now.with_timezone(&zone);
    let morning = NaiveTime::from_hms_opt(8, 0, 0).expect("valid time");
    let evening = NaiveTime::from_hms_opt(20, 30, 0).expect("valid time");
    let (slot_date, slot_time, suffix) = if local.time() >= evening {
        (local.date_naive(), evening, "2030")
    } else if local.time() >= morning {
        (local.date_naive(), morning, "0800")
    } else {
        (local.date_naive() - TimeDelta::days(1), evening, "2030")
    };
    let naive_slot = slot_date.and_time(slot_time);
    let slot_utc = zone
        .from_local_datetime(&naive_slot)
        .earliest()
        .map(|dt| dt.with_timezone(&Utc))
        .unwrap_or(now);
    let slot_key = format!("{}-{suffix}", slot_date.format("%Y-%m-%d"));
    let due_before = (slot_utc - TimeDelta::hours(2))
        .format(TIMESTAMP_FORMAT)
        .to_string();
    (slot_key, due_before)
}

pub fn parse_rate_limit_until(message: &str) -> Option<NaiveDateTime> {
    let rest = message.split_once(RETRY_MARKER)?.1;
    let stamp = rest.strip_suffix(" UTC.")?;
    NaiveDateTime::parse_from_str(stamp, "%Y-%m-%d %H:%M").ok()
}

/// Format an adaptive 429 cooldown message honoring Retry-After when provided,
/// or backing off 4h -> 8h -> 24h based on 429 failures in the last 24h.
pub fn rate_limit_message(
    db: &Connection,
    connection_id: i64,
    retry_after_secs: Option<u64>,
    now: DateTime<Utc>,
) -> String {
    let cooldown_secs = match retry_after_secs {
        Some(secs) => secs.clamp(MIN_RETRY_AFTER_SECS, MAX_RETRY_AFTER_SECS),
        None => {
            let since = (now - TimeDelta::hours(24))
                .format(TIMESTAMP_FORMAT)
                .to_string();
            let recent_429: i64 = db
                .query_row(
                    "SELECT COUNT(*) FROM ledger_banksyncrun
                     WHERE connection_id=?1 AND status='failed'
                       AND error LIKE ?2 AND finished_at >= ?3",
                    params![connection_id, format!("{RATE_LIMIT_PREFIX}%"), since],
                    |row| row.get(0),
                )
                .unwrap_or(0);
            match recent_429 {
                0 => 4 * 3600,
                1 => 8 * 3600,
                _ => 24 * 3600,
            }
        }
    };
    let mut retry_at = now + TimeDelta::seconds(cooldown_secs as i64);
    // The persisted message only stores minutes. Never shorten the cooldown.
    if retry_at.second() != 0 || retry_at.nanosecond() != 0 {
        retry_at += TimeDelta::minutes(1);
    }
    format!(
        "{RATE_LIMIT_PREFIX} {RETRY_MARKER}{} UTC.",
        retry_at.format("%Y-%m-%d %H:%M")
    )
}

fn is_rate_limited(tx: &Transaction<'_>, connection_id: i64, now: &str) -> rusqlite::Result<bool> {
    let Some(now_dt) = NaiveDateTime::parse_from_str(now, "%Y-%m-%d %H:%M:%S%.f").ok() else {
        return Ok(false);
    };
    let Some(run) = latest_run(tx, connection_id)? else {
        return Ok(false);
    };
    if run.status != "failed" || !run.error.starts_with(RATE_LIMIT_PREFIX) {
        return Ok(false);
    }
    if let Some(until) = parse_rate_limit_until(&run.error) {
        return Ok(now_dt < until);
    }
    let finished = run
        .finished_at
        .as_deref()
        .and_then(|value| NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f").ok());
    Ok(finished.is_some_and(|dt| now_dt < dt + TimeDelta::hours(24)))
}

fn due_connection_ids(tx: &Transaction<'_>, due_before: &str) -> rusqlite::Result<Vec<i64>> {
    tx.prepare(
        "SELECT DISTINCT c.id FROM ledger_bankconnection c
         JOIN ledger_bankaccount ba ON ba.connection_id = c.id
         JOIN ledger_account a ON a.id = ba.account_id
         WHERE c.status = 'authorized' AND a.active = 1
           AND (c.last_synced_at IS NULL OR c.last_synced_at <= ?1)
           AND NOT EXISTS (
               SELECT 1 FROM ledger_banksyncrun r WHERE r.connection_id = c.id AND r.started_at > ?1
           )",
    )?
    .query_map([due_before], |row| row.get(0))?
    .collect()
}

/// Queue due connections with at least one active linked account, skipping
/// connections currently in a 429 rate-limit cooldown.
pub fn enqueue_due_connections(
    db: &mut Connection,
    due_before: &str,
    now: &str,
) -> Result<Vec<SyncRun>, QueueError> {
    start_due_connections(db, due_before, now, Start::Enqueue)
}

/// Claim stale connections for an interactive PSU-present auto-sync, skipping
/// rate-limited or already-active connections.
pub fn claim_due_auto_syncs(
    db: &mut Connection,
    due_before: &str,
    now: &str,
) -> Result<Vec<SyncRun>, QueueError> {
    start_due_connections(db, due_before, now, Start::Claim)
}

fn start_due_connections(
    db: &mut Connection,
    due_before: &str,
    now: &str,
    start: Start,
) -> Result<Vec<SyncRun>, QueueError> {
    retry_write(db, |tx| {
        let mut runs = Vec::new();
        for id in due_connection_ids(tx, due_before)? {
            if is_rate_limited(tx, id, now)? {
                continue;
            }
            match start_sync(tx, id, now, start) {
                Ok((_, false)) if matches!(start, Start::Claim) => continue,
                Ok((run, _)) => runs.push(run),
                Err(QueueError::Unavailable) => continue,
                Err(error) => return Err(error),
            }
        }
        Ok(runs)
    })
}

struct RunningConnection {
    id: i64,
    authorized: bool,
}

fn running_connection(db: &Connection, run_id: i64) -> rusqlite::Result<Option<RunningConnection>> {
    db.query_row(
        "SELECT r.connection_id, EXISTS(
            SELECT 1 FROM ledger_bankconnection c WHERE c.id=r.connection_id AND c.status='authorized'
         ) FROM ledger_banksyncrun r
         WHERE r.id=?1 AND r.status='running' AND r.connection_id IS NOT NULL",
        [run_id],
        |row| {
            Ok(RunningConnection {
                id: row.get(0)?,
                authorized: row.get(1)?,
            })
        },
    )
    .optional()
}

// A lost claim or a refused terminal update must roll back both halves of the transition.
fn finish_run(
    db: &mut Connection,
    run_id: i64,
    finish: impl FnOnce(&Transaction<'_>, RunningConnection) -> rusqlite::Result<usize>,
) -> Result<bool, QueueError> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(connection) = running_connection(&tx, run_id)? else {
        return Ok(false);
    };
    if finish(&tx, connection)? != 1 {
        return Ok(false);
    }
    tx.commit()?;
    Ok(true)
}

/// A stale or disconnected worker cannot finish the run.
pub fn finish_sync_success(
    db: &mut Connection,
    run_id: i64,
    imported_count: i64,
    pending_count: i64,
    now: &str,
) -> Result<bool, QueueError> {
    if imported_count < 0 || pending_count < 0 {
        return Err(QueueError::InvalidArgument("counts must be non-negative"));
    }
    finish_run(db, run_id, |tx, connection| {
        let updated = tx.execute(
            "UPDATE ledger_bankconnection
             SET last_synced_at=?1, last_error='', sync_status='idle', sync_started_at=NULL
             WHERE id=?2 AND status='authorized'",
            params![now, connection.id],
        )?;
        if updated != 1 {
            return Ok(0);
        }
        tx.execute(
            "UPDATE ledger_banksyncrun
             SET status='completed', error='', pending_count=?1, imported_count=?2, finished_at=?3
             WHERE id=?4 AND connection_id=?5 AND status='running'",
            params![pending_count, imported_count, now, run_id, connection.id],
        )
    })
}

/// Fail only a currently running run. Disconnection/reconnect can invalidate
/// workers by changing the run status before any delayed response returns.
pub fn finish_sync_failure(
    db: &mut Connection,
    run_id: i64,
    error: &str,
    disposition: FailureDisposition,
    now: &str,
) -> Result<bool, QueueError> {
    let error: String = error.chars().take(240).collect();
    let status = match disposition {
        FailureDisposition::KeepAuthorized => "authorized",
        FailureDisposition::NeedsReconnect => "needs_reconnect",
    };
    finish_run(db, run_id, |tx, connection| {
        // A revoked connection keeps its state, but its remaining run must still fail.
        if connection.authorized {
            let updated = tx.execute(
                "UPDATE ledger_bankconnection
                 SET status=?1, sync_status='error', sync_started_at=NULL, last_error=?2
                 WHERE id=?3 AND status='authorized'",
                params![status, error, connection.id],
            )?;
            if updated != 1 {
                return Ok(0);
            }
        }
        tx.execute(
            "UPDATE ledger_banksyncrun SET status='failed', error=?1, finished_at=?2
             WHERE id=?3 AND connection_id=?4 AND status='running'",
            params![error, now, run_id, connection.id],
        )
    })
}

/// Invalidate queued/running runs after confirmed revocation, guarded by the
/// session id observed before the external call (the Django reconnect race guard).
pub fn mark_disconnected(
    db: &mut Connection,
    connection_id: i64,
    expected_session_id: &str,
    now: &str,
) -> Result<Option<usize>, QueueError> {
    retry_write(db, |tx| {
        let updated = tx.execute(
            "UPDATE ledger_bankconnection
             SET status='disconnected', sync_status='idle', sync_started_at=NULL
             WHERE id=?1 AND session_id=?2",
            params![connection_id, expected_session_id],
        )?;
        if updated == 0 {
            return Ok(None);
        }
        let count = tx.execute(
            "UPDATE ledger_banksyncrun SET status='failed', error=?1, finished_at=?2
             WHERE connection_id=?3 AND status IN ('queued','running')",
            params![DISCONNECTED_ERROR, now, connection_id],
        )?;
        // Zero is legitimate on a repeated disconnect, provided no active run survived.
        if connections::has_active_sync(tx, connection_id)? {
            return Err(rusqlite::Error::StatementChangedRows(count).into());
        }
        Ok(Some(count))
    })
}

pub fn get_sync_run(db: &Connection, run_id: i64) -> Result<Option<SyncRun>, QueueError> {
    Ok(db
        .query_row(
            "SELECT * FROM ledger_banksyncrun WHERE id=?1",
            [run_id],
            read_run,
        )
        .optional()?)
}

pub fn latest_sync_run(db: &Connection, connection_id: i64) -> Result<Option<SyncRun>, QueueError> {
    Ok(latest_run(db, connection_id)?)
}

fn latest_run(db: &Connection, connection_id: i64) -> rusqlite::Result<Option<SyncRun>> {
    db.query_row(
        "SELECT * FROM ledger_banksyncrun WHERE connection_id=?1
         ORDER BY started_at DESC, id DESC LIMIT 1",
        [connection_id],
        read_run,
    )
    .optional()
}

trait WriteFailure: From<rusqlite::Error> {
    fn is_busy(&self) -> bool;
}

impl WriteFailure for QueueError {
    fn is_busy(&self) -> bool {
        matches!(self, Self::Sqlite(error) if locked(error))
    }
}

fn locked(error: &rusqlite::Error) -> bool {
    matches!(
        error.sqlite_error_code(),
        Some(DatabaseBusy | DatabaseLocked)
    )
}

// Only the SQLite transaction may be repeated. All provider calls stay outside it.
fn retry_write<T, E: WriteFailure>(
    db: &mut Connection,
    mut write: impl FnMut(&Transaction<'_>) -> Result<T, E>,
) -> Result<T, E> {
    let mut attempt = || -> Result<T, E> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let value = write(&tx)?;
        tx.commit()?;
        Ok(value)
    };
    for delay in [20, 50, 100, 200] {
        match attempt() {
            Err(error) if error.is_busy() => thread::sleep(Duration::from_millis(delay)),
            result => return result,
        }
    }
    attempt()
}

fn read_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<SyncRun> {
    Ok(SyncRun {
        id: row.get("id")?,
        connection_id: row.get("connection_id")?,
        status: row.get("status")?,
        imported_count: row.get("imported_count")?,
        pending_count: row.get("pending_count")?,
        error: row.get("error")?,
        started_at: row.get("started_at")?,
        finished_at: row.get("finished_at")?,
    })
}

// A trigger can ignore an UPDATE without raising a SQLite error. For a required row,
// silently accepting that result would commit only part of the surrounding transition.
fn update_one(
    tx: &Transaction<'_>,
    sql: &str,
    values: impl rusqlite::Params,
) -> rusqlite::Result<()> {
    match tx.execute(sql, values)? {
        1 => Ok(()),
        changed => Err(rusqlite::Error::StatementChangedRows(changed)),
    }
}

fn mark_syncing(tx: &Transaction<'_>, run: &SyncRun) -> rusqlite::Result<()> {
    update_one(
        tx,
        "UPDATE ledger_bankconnection SET sync_status='syncing', sync_started_at=?1
         WHERE id=?2 AND status='authorized'",
        params![run.started_at, run.connection_id],
    )
}

fn within_sync_window(started_at: Option<&str>, now: &str, window: TimeDelta) -> bool {
    let parse = |value| NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f").ok();
    started_at
        .and_then(parse)
        .zip(parse(now))
        .is_some_and(|(started, now)| now - started <= window)
}

#[derive(Default)]
struct QueueState {
    authorized: bool,
    active: Option<SyncRun>,
}

// The partial unique index allows at most one active run. Read that run directly,
// even if an interrupted process left the connection's summary out of date.
fn reconcile_in_tx(
    tx: &Transaction<'_>,
    connection_id: i64,
    now: &str,
) -> rusqlite::Result<QueueState> {
    let connection = tx
        .query_row(
            "SELECT status='authorized', sync_status='syncing', sync_started_at
         FROM ledger_bankconnection WHERE id=?1",
            [connection_id],
            |r| {
                Ok((
                    r.get::<_, bool>(0)?,
                    r.get::<_, bool>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((authorized, syncing, started)) = connection else {
        return Ok(QueueState::default());
    };
    let active = tx
        .query_row(
            "SELECT * FROM ledger_banksyncrun
         WHERE connection_id=?1 AND status IN ('queued','running')",
            [connection_id],
            read_run,
        )
        .optional()?;
    let mut state = QueueState { authorized, active };
    let grace = syncing && within_sync_window(started.as_deref(), now, TimeDelta::seconds(30));
    if let Some(run) = &state.active {
        let reason = match run.status.as_str() {
            "queued" if authorized => return Ok(state),
            // Workers only claim queued runs on authorized connections.
            "queued" => CANCELLED_ERROR,
            _ if grace
                || within_sync_window(Some(&run.started_at), now, TimeDelta::minutes(10)) =>
            {
                return Ok(state);
            }
            _ => STALE_ERROR,
        };
        update_one(
            tx,
            "UPDATE ledger_banksyncrun SET status='failed', error=?1, finished_at=?2
             WHERE id=?3 AND status=?4",
            params![reason, now, run.id, run.status],
        )?;
        state.active = None;
        mark_sync_error(tx, connection_id, reason)?;
    } else if authorized && syncing {
        match latest_run(tx, connection_id)? {
            Some(run) if run.status == "completed" => update_one(
                tx,
                "UPDATE ledger_bankconnection SET sync_status='idle', sync_started_at=NULL WHERE id=?1",
                [connection_id],
            )?,
            Some(run) if run.status == "failed" => {
                let reason = if run.error.is_empty() {
                    GENERIC_FAILURE
                } else {
                    &run.error
                };
                mark_sync_error(tx, connection_id, reason)?;
            }
            _ if grace => {}
            _ => mark_sync_error(tx, connection_id, STALE_ERROR)?,
        }
    }
    Ok(state)
}

fn mark_sync_error(tx: &Transaction<'_>, connection_id: i64, reason: &str) -> rusqlite::Result<()> {
    update_one(
        tx,
        "UPDATE ledger_bankconnection
         SET sync_status='error', sync_started_at=NULL, last_error=?1 WHERE id=?2",
        params![reason, connection_id],
    )
}

#[cfg(test)]
mod tests;
