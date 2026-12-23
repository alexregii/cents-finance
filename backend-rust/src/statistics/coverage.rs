use super::Date;
use super::{StatisticsClock, StatisticsError};
use crate::ledger::calendar::complete_date;
use chrono::{Datelike, Days};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

pub(super) fn statistics_coverage(
    connection: &Connection,
    start: Date,
    end: Date,
    clock: StatisticsClock<'_>,
) -> Result<Value, StatisticsError> {
    let pending_imports = connection.query_row(
        "SELECT count(*) FROM ledger_importrow WHERE status = 'pending' AND date BETWEEN ?1 AND ?2",
        params![start.to_string(), end.to_string()],
        |row| row.get::<_, i64>(0),
    )?;
    let latest_import = connection
        .query_row(
            "SELECT created_at FROM ledger_importbatch ORDER BY created_at DESC LIMIT 1",
            [],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    let pending_banking = connection.query_row(
        "SELECT count(*) FROM ledger_banktransaction WHERE status = 'pending' AND booking_date BETWEEN ?1 AND ?2",
        params![start.to_string(), end.to_string()],
        |row| row.get::<_, i64>(0),
    )?;
    let connections =
        connection.query_row("SELECT count(*) FROM ledger_bankconnection", [], |row| {
            row.get::<_, i64>(0)
        })?;
    let last_synced = connection.query_row(
        "SELECT max(last_synced_at) FROM ledger_bankconnection",
        [],
        |row| row.get::<_, Option<String>>(0),
    )?;

    let banking_status = if connections == 0 {
        "not_configured"
    } else {
        let latest_run: Option<String> = connection
            .query_row(
                "SELECT status FROM ledger_banksyncrun
                 WHERE connection_id IN (SELECT id FROM ledger_bankconnection)
                 ORDER BY started_at DESC, id DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let cutoff = freshness_cutoff(clock);
        let stale_sync = connection.query_row(
            "SELECT count(*) FROM ledger_bankconnection
             WHERE last_synced_at IS NULL OR substr(last_synced_at, 1, 19) < ?1",
            params![cutoff],
            |row| row.get::<_, i64>(0),
        )? > 0;
        let unhealthy_connection = connection.query_row(
            "SELECT count(*) FROM ledger_bankconnection
             WHERE sync_status = 'error' OR status != 'authorized'",
            [],
            |row| row.get::<_, i64>(0),
        )? > 0;
        if pending_banking > 0
            || latest_run.as_deref() == Some("failed")
            || stale_sync
            || unhealthy_connection
        {
            "attention"
        } else {
            "current"
        }
    };

    Ok(json!({
        "imports": {
            "status": if pending_imports > 0 { "pending" } else { "clear" },
            "pending_count": pending_imports,
            "last_activity_at": timestamp(latest_import),
        },
        "banking": {
            "status": banking_status,
            "pending_count": pending_banking,
            "last_synced_at": timestamp(last_synced),
        }
    }))
}

fn freshness_cutoff(clock: StatisticsClock<'_>) -> String {
    let now = clock.now;
    let date = now
        .get(..10)
        .and_then(complete_date)
        .or_else(|| complete_date(clock.today));
    let time = now.get(11..19).unwrap_or("00:00:00");
    date.and_then(|date| {
        date.checked_sub_days(Days::new(7))
            .filter(|date| date.year() > 0)
    })
    .map(|date| format!("{date} {time}"))
    .unwrap_or_default()
}

fn timestamp(value: Option<String>) -> Option<String> {
    value.map(|value| {
        let normalized = value.replace(' ', "T");
        let suffix = normalized.get(19..).unwrap_or("");
        if suffix.is_empty()
            || (!suffix.contains('+') && !suffix.contains('-') && !suffix.ends_with('Z'))
        {
            format!("{normalized}+00:00")
        } else if suffix.ends_with('Z') {
            format!("{}+00:00", normalized.trim_end_matches('Z'))
        } else {
            normalized
        }
    })
}
