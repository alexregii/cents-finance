mod series;

use super::{Connection, Problem, add_cents, canonical_integer};
use crate::{
    ledger::{
        Cents, Movement, SqlCents, balances::parse_django_date,
        balances::reconciliation_ledger_balance, canonical_uuid, cents_from_sqlite_text,
        format_category_datetime, is_valid_transfer_pair, read_snapshot, timestamp_utc,
    },
    recurrence_schedule::{Accounts, scheduled_occurrences},
};
use chrono::{DateTime, Days, Duration, NaiveDate, Utc};
use rusqlite::{Error, OptionalExtension, Row, params};
use serde_json::{Value, json};
use series::{AccountForecast, Event, forecast_payload};
use std::collections::{BTreeMap, BTreeSet};

pub fn forecast(
    connection: &mut Connection,
    fields: impl Iterator<Item = (String, Option<String>)>,
    now: DateTime<Utc>,
) -> super::Result {
    let mut ids = Vec::new();
    let (mut start, mut end) = (None, None);
    for (key, value) in fields {
        match key.as_str() {
            "account" => ids.push(value.as_deref().and_then(canonical_integer)),
            "date_from" => start = value.and_then(query_date),
            "date_to" => end = value.and_then(query_date),
            _ => {}
        }
    }
    if ids.is_empty() {
        return invalid("Selecciona al menos una cuenta.");
    }
    let Some(ids) = ids.into_iter().collect::<Option<Vec<_>>>() else {
        return invalid("Las cuentas deben ser identificadores válidos.");
    };
    if ids.iter().any(|id| id == "0" || id.starts_with('-'))
        || ids.iter().collect::<BTreeSet<_>>().len() != ids.len()
    {
        return invalid("Las cuentas deben ser identificadores válidos y no repetirse.");
    }
    let (Some(start), Some(end)) = (start, end) else {
        return invalid("Indica un rango de fechas válido en formato AAAA-MM-DD.");
    };
    let today = now
        .with_timezone(&crate::ledger::calendar::zone())
        .date_naive();
    if start < today || end < start || end > today + Days::new(89) {
        return invalid(
            "La previsión debe empezar hoy o después y cubrir como máximo 90 días desde hoy.",
        );
    }
    let ids = ids
        .iter()
        .map(|id| id.parse())
        .collect::<Result<BTreeSet<i64>, _>>()
        .map_err(|_| Error::InvalidQuery)?;
    load_forecast(connection, ids, start, end, today, now)?
        .ok_or_else(|| Problem::Invalid("Todas las cuentas deben existir y estar activas.".into()))
}

fn invalid(message: &str) -> super::Result {
    Err(Problem::Invalid(message.to_owned()))
}

fn query_date(value: String) -> Option<NaiveDate> {
    parse_django_date(&value).ok().flatten()?.parse().ok()
}

struct Anchor {
    date: NaiveDate,
    amount: Cents,
    provenance: Value,
}

fn make_anchor(
    date: NaiveDate,
    amount: Cents,
    kind: &str,
    observed_at: DateTime<Utc>,
    balance_type: &str,
) -> Anchor {
    Anchor {
        date,
        amount,
        provenance: json!({
            "kind": kind, "cut_date": date.to_string(), "balance_type": balance_type, "currency": "EUR",
            "observed_at": format_category_datetime(observed_at.with_timezone(&crate::ledger::calendar::zone())),
        }),
    }
}

fn load_forecast(
    connection: &Connection,
    ids: BTreeSet<i64>,
    start: NaiveDate,
    end: NaiveDate,
    today: NaiveDate,
    now: DateTime<Utc>,
) -> rusqlite::Result<Option<Value>> {
    let snapshot = read_snapshot(connection)?;
    let selected = connection
        .prepare(
            "SELECT id, name, CAST(opening_balance AS TEXT) FROM ledger_account
         WHERE active=1 AND id IN (SELECT value FROM json_each(?1)) ORDER BY id",
        )?
        .query_map([json!(ids).to_string()], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, SqlCents>(2)?.0,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if selected.len() != ids.len() {
        return Ok(None);
    }
    let mut forecasts = BTreeMap::new();
    let mut observed_transfer_groups = BTreeSet::new();
    for (id, name, opening) in selected {
        let mut reasons = Vec::new();
        let (link_id, anchor) =
            balance_source(connection, id, opening, start, today, now, &mut reasons)?;
        let cut = anchor.as_ref().map(|anchor| anchor.date);
        let (balance, provenance) = anchor.map_or_else(
            || (0, json!({"kind": "unknown", "cut_date": null, "balance_type": "", "currency": "EUR"})),
            |anchor| (anchor.amount, anchor.provenance),
        );
        let mut forecast = AccountForecast {
            id,
            name,
            balance,
            provenance,
            reasons,
            events: BTreeMap::new(),
            adjustments: Vec::new(),
        };
        load_confirmed(
            connection,
            &mut forecast,
            cut.unwrap_or(start - Days::new(1)),
            start,
            end,
            &mut observed_transfer_groups,
        )?;
        forecasts.insert(id, (forecast, link_id, cut));
    }
    for id in incomplete_transfers(connection, observed_transfer_groups)? {
        if let Some((forecast, _, _)) = forecasts.get_mut(&id) {
            forecast.reasons.push("transfer_pair_incomplete");
        }
    }
    for (forecast, link_id, cut) in forecasts.values_mut() {
        check_coverage(connection, forecast, *link_id, *cut, today, end)?;
    }
    for item in scheduled_occurrences(connection, today, end, Accounts::Selected(&ids))? {
        let (forecast, _, _) = forecasts
            .get_mut(&item.account_id)
            .ok_or(Error::InvalidQuery)?;
        let before_start = item.due_date < start;
        let state = if before_start {
            "forecast_before_start"
        } else {
            "forecast"
        };
        let event = Event {
            date: item.due_date,
            account_id: item.account_id,
            kind: item.kind,
            amount: item.amount_cents,
            state,
            description: item.rule_name,
            origin: "recurring".into(),
            source_id: item.rule_id,
            transfer_group: String::new(),
        };
        if before_start {
            forecast.adjustments.push(event);
        } else {
            forecast.events.entry(event.date).or_default().push(event);
        }
    }
    drop(snapshot);
    let accounts = forecasts.into_values().map(|(forecast, _, _)| forecast);
    forecast_payload(start, end, accounts).map(Some)
}

fn load_confirmed(
    connection: &Connection,
    forecast: &mut AccountForecast,
    cutoff: NaiveDate,
    start: NaiveDate,
    end: NaiveDate,
    observed_transfer_groups: &mut BTreeSet<String>,
) -> rusqlite::Result<()> {
    let id = forecast.id;
    let mut statement = connection.prepare(
        "SELECT id, date, kind, CAST(amount AS TEXT), description, source, transfer_group
         FROM ledger_transaction WHERE account_id=?1 AND archived=0 AND date>?2 AND date<=?3
         ORDER BY date, id",
    )?;
    let mut rows = statement.query(params![id, cutoff.to_string(), end.to_string()])?;
    while let Some(row) = rows.next()? {
        let group: Option<String> = row.get(6)?;
        let event = Event {
            date: date(row, 1)?,
            account_id: id,
            kind: row.get(2)?,
            amount: row.get::<_, SqlCents>(3)?.0,
            state: "confirmed",
            description: row.get(4)?,
            origin: row.get(5)?,
            source_id: row.get(0)?,
            transfer_group: group
                .as_deref()
                .map(|raw| canonical_uuid(raw).ok_or(Error::InvalidQuery))
                .transpose()?
                .unwrap_or_default(),
        };
        if matches!(event.kind.as_str(), "transfer_in" | "transfer_out") {
            if let Some(group) = group {
                observed_transfer_groups.insert(group);
            } else {
                forecast.reasons.push("transfer_pair_incomplete");
            }
        }
        if event.date < start {
            forecast.balance = add_cents(forecast.balance, event.signed()?)?;
        } else {
            forecast.events.entry(event.date).or_default().push(event);
        }
    }
    Ok(())
}

fn check_coverage(
    connection: &Connection,
    forecast: &mut AccountForecast,
    link_id: Option<i64>,
    cut: Option<NaiveDate>,
    today: NaiveDate,
    end: NaiveDate,
) -> rusqlite::Result<()> {
    let id = forecast.id;
    if let (Some(cut), Some(link_id)) = (cut, link_id)
        && unresolved_bank_rows(connection, link_id, &cut.to_string(), end)?
    {
        forecast
            .reasons
            .push("bank_rows_unreviewed_after_balance_cut");
    }
    let overdue: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_recurringoccurrence o
         JOIN ledger_recurringrule r ON r.id=o.rule_id
         WHERE r.account_id=?1 AND r.active=1 AND o.status='pending' AND o.due_date<?2)",
        params![id, today.to_string()],
        |row| row.get(0),
    )?;
    if overdue {
        forecast.reasons.push("overdue_recurring_occurrence");
    }
    if let Some(cut) = cut {
        let broken: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM ledger_recurringoccurrence o
             JOIN ledger_recurringrule r ON r.id=o.rule_id
             LEFT JOIN ledger_transaction t ON t.recurring_occurrence_id=o.id
             WHERE r.account_id=?1 AND o.status='confirmed' AND o.due_date>?2 AND o.due_date<=?3
               AND (t.id IS NULL OR t.archived=1))",
            params![id, cut.to_string(), end.to_string()],
            |row| row.get(0),
        )?;
        if broken {
            forecast
                .reasons
                .push("confirmed_recurring_without_active_transaction");
        }
    }
    Ok(())
}

fn balance_source(
    connection: &Connection,
    id: i64,
    opening: Cents,
    start: NaiveDate,
    today: NaiveDate,
    now: DateTime<Utc>,
    reasons: &mut Vec<&'static str>,
) -> rusqlite::Result<(Option<i64>, Option<Anchor>)> {
    let (link_id, bank) = bank_source(connection, id, today, now, reasons)?;
    let mut statement = connection.prepare(
        "SELECT date, CAST(statement_balance AS TEXT), CAST(ledger_balance AS TEXT),
                CAST(difference AS TEXT), status, created_at
         FROM ledger_reconciliationsnapshot WHERE account_id=?1
         ORDER BY date DESC, created_at DESC, id DESC",
    )?;
    let mut rows = statement.query([id])?;
    let (mut statement_cut, mut difference) = (None, None);
    let mut previous_day = None;
    while let Some(row) = rows.next()? {
        let day = date(row, 0)?;
        // A correction replaces the previous observation of the same statement.
        // Keep history for audit, but never combine two revisions of one day.
        if previous_day.replace(day) == Some(day) {
            continue;
        }
        let amount = row.get::<_, SqlCents>(1)?.0;
        if row.get::<_, String>(4)? == "reconciled"
            && row.get::<_, SqlCents>(2)?.0 == amount
            && row.get::<_, SqlCents>(3)?.0 == 0
        {
            let ledger = reconciliation_ledger_balance(connection, id, &day.to_string())
                .map_err(|error| Error::ToSqlConversionFailure(Box::new(error)))?;
            if ledger == amount {
                // Coverage and pending bills start today, even for a future window.
                if day >= today {
                    continue;
                }
                let observed_at = timestamp(row, 5)?.ok_or(Error::InvalidQuery)?;
                statement_cut = Some(make_anchor(
                    day,
                    amount,
                    "reconciled_statement",
                    observed_at,
                    "statement",
                ));
                break;
            }
        }
        // A backdated edit can turn a once-matching statement into a discrepancy.
        difference.get_or_insert((day, amount));
    }
    let mut anchor = match (bank, statement_cut) {
        (Some(bank), Some(statement))
            if bank.date == statement.date && bank.amount != statement.amount =>
        {
            reasons.push("conflicting_balance_cuts");
            None
        }
        (Some(bank), Some(statement)) if bank.date < statement.date => Some(statement),
        (bank, statement) => bank.or(statement),
    };
    if difference.is_some_and(|(day, amount)| {
        anchor.as_ref().is_none_or(|anchor| {
            day > anchor.date || (day == anchor.date && amount != anchor.amount)
        })
    }) {
        reasons.push("reconciliation_difference_after_balance_cut");
    }
    if anchor.is_none() {
        if link_id.is_some() {
            reasons.push("no_verified_balance_cut");
        } else {
            anchor = Some(Anchor {
                date: NaiveDate::from_ymd_opt(1, 1, 1).unwrap(),
                amount: opening,
                provenance: json!({
                    "kind": "ledger_opening_balance", "cut_date": (start - Days::new(1)).to_string(),
                    "observed_at": null, "balance_type": "ledger", "currency": "EUR",
                }),
            });
        }
    }
    Ok((link_id, anchor))
}

fn bank_source(
    connection: &Connection,
    id: i64,
    today: NaiveDate,
    now: DateTime<Utc>,
    reasons: &mut Vec<&'static str>,
) -> rusqlite::Result<(Option<i64>, Option<Anchor>)> {
    connection
        .query_row(
            "SELECT b.id, b.currency, CAST(b.remote_balance AS TEXT), b.remote_balance_type,
                b.remote_balance_currency, b.remote_balance_reference_date, b.balance_updated_at,
                b.balance_provenance_updated_at, c.status, c.sync_status, c.last_error,
                c.authorized_until, c.last_synced_at
         FROM ledger_bankaccount b JOIN ledger_bankconnection c ON c.id=b.connection_id
         WHERE b.account_id=?1",
            [id],
            |row| {
                let currency: String = row.get(1)?;
                let authorized_until = timestamp(row, 11)?;
                let last_sync = timestamp(row, 12)?;
                if row.get::<_, String>(8)? != "authorized" {
                    reasons.push("bank_connection_not_authorized");
                }
                if row.get::<_, String>(9)? != "idle" || !row.get::<_, String>(10)?.is_empty() {
                    reasons.push("bank_sync_not_healthy");
                }
                if authorized_until.is_some_and(|expires| expires <= now) {
                    reasons.push("bank_authorization_expired");
                }
                if last_sync.is_none_or(|sync| sync <= now - Duration::hours(23) || sync > now) {
                    reasons.push("bank_sync_stale");
                }
                if currency != "EUR" {
                    reasons.push("unsupported_account_currency");
                }
                let observed = timestamp(row, 6)?;
                let reference = row
                    .get::<_, Option<String>>(5)?
                    .map(|raw| raw.parse::<NaiveDate>().map_err(|_| Error::InvalidQuery))
                    .transpose()?;
                let amount: Option<String> = row.get(2)?;
                let mut anchor = None;
                if let (Some(day), Some(observed), Some(amount), Some(sync)) =
                    (reference, observed, amount, last_sync)
                    && currency == "EUR"
                    && row.get::<_, String>(3)? == "CLBD"
                    && row.get::<_, String>(4)? == "EUR"
                    && day < today
                    && day
                        < observed
                            .with_timezone(&crate::ledger::calendar::zone())
                            .date_naive()
                    && sync >= observed
                    && timestamp(row, 7)? == Some(observed)
                {
                    anchor = Some(make_anchor(
                        day,
                        parse_cents(&amount)?,
                        "bank_booked_balance",
                        observed,
                        "CLBD",
                    ));
                }
                Ok((Some(row.get(0)?), anchor))
            },
        )
        .optional()
        .map(|result| result.unwrap_or_default())
}

fn unresolved_bank_rows(
    connection: &Connection,
    link: i64,
    cutoff: &str,
    end: NaiveDate,
) -> rusqlite::Result<bool> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_banktransaction b
         LEFT JOIN ledger_transaction t ON t.id=b.transaction_id
         LEFT JOIN ledger_transaction fee ON fee.id=b.fee_transaction_id
         WHERE b.bank_account_id=?1 AND b.booking_date>?2 AND b.booking_date<=?3
           AND (b.status IN ('pending', 'skipped') OR b.currency<>'EUR'
                OR (b.status='imported' AND (t.id IS NULL OR t.archived=1 OR fee.archived=1))))",
        params![link, cutoff, end.to_string()],
        |row| row.get(0),
    )
}

fn incomplete_transfers(
    connection: &Connection,
    groups: BTreeSet<String>,
) -> rusqlite::Result<BTreeSet<i64>> {
    if groups.is_empty() {
        return Ok(BTreeSet::new());
    }
    let mut statement = connection.prepare(
        "SELECT id, account_id, kind, CAST(amount AS TEXT), date, archived, transfer_group
         FROM ledger_transaction WHERE transfer_group IN (SELECT value FROM json_each(?1))",
    )?;
    let rows = statement.query_map([json!(groups).to_string()], |row| {
        Ok(Movement {
            id: row.get(0)?,
            account_id: row.get(1)?,
            kind: row.get(2)?,
            amount: row.get::<_, SqlCents>(3)?.0,
            date: row.get(4)?,
            archived: row.get(5)?,
            transfer_group: row.get(6)?,
            created_at: None,
            category_id: None,
            allocations: Vec::new(),
        })
    })?;
    let mut pairs = BTreeMap::<String, Vec<Movement>>::new();
    for row in rows {
        let row = row?;
        if let Some(group) = &row.transfer_group {
            pairs.entry(group.clone()).or_default().push(row);
        }
    }
    let mut incomplete = BTreeSet::new();
    for pair in pairs.into_values() {
        let valid = matches!(&pair[..], [left, right]
            if (is_valid_transfer_pair(left, right) || is_valid_transfer_pair(right, left))
                && pair.iter().all(|leg| crate::ledger::calendar::complete_date(&leg.date).is_some()));
        if !valid {
            incomplete.extend(
                pair.iter()
                    .filter(|row| !row.archived)
                    .map(|row| row.account_id),
            );
        }
    }
    Ok(incomplete)
}

fn date(row: &Row<'_>, index: usize) -> rusqlite::Result<NaiveDate> {
    row.get::<_, String>(index)?
        .parse()
        .map_err(|_| Error::InvalidQuery)
}

fn timestamp(row: &Row<'_>, index: usize) -> rusqlite::Result<Option<DateTime<Utc>>> {
    row.get::<_, Option<String>>(index)?
        .map(|raw| timestamp_utc(&raw).ok_or(Error::InvalidQuery))
        .transpose()
}

fn parse_cents(raw: &str) -> rusqlite::Result<Cents> {
    cents_from_sqlite_text(raw).map_err(|error| Error::ToSqlConversionFailure(Box::new(error)))
}
