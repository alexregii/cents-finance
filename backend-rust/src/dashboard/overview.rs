//! Additional reads for the live dashboard only. Bootstrap and saved snapshots stay unchanged.
use super::DashboardError;
use crate::dashboard_metrics::DashboardMetricsError;
use crate::ledger::{
    Cents, SqlCents,
    balances::total_balance,
    calendar::{complete_date, month_start},
    money_json, read_snapshot, signed_amount,
};
use chrono::{DateTime, Datelike, NaiveDate, Utc};
use rusqlite::Connection;
use serde_json::{Value, json};

pub fn live_overview(db: &Connection, now: DateTime<Utc>) -> Result<Value, DashboardError> {
    let _snapshot = read_snapshot(db)?;
    let today = now
        .with_timezone(&crate::ledger::calendar::zone())
        .date_naive();
    let (active, objectives): (bool, i64) = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_account WHERE active = 1),
                COUNT(*) FROM ledger_savingsobjective WHERE archived = 0",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let total = total_balance(db).map_err(DashboardMetricsError::from)?;
    let days = if active {
        daily_balances(db, today, total)?
    } else {
        Vec::new()
    };
    Ok(json!({
        "total_balance": money_json(total),
        "daily_balances": days,
        "savings_objective_count": objectives,
    }))
}

fn daily_balances(
    db: &Connection,
    today: NaiveDate,
    mut balance: Cents,
) -> Result<Vec<Value>, DashboardMetricsError> {
    use DashboardMetricsError::{InvalidDate, Overflow};
    let start = month_start(today);
    let mut changes = vec![0_i128; today.day() as usize];
    // The total includes opening balances and all bookings, even future dates.
    // Undo later bookings on their own dates, including each active transfer side.
    let mut statement = db.prepare(
        "SELECT t.date, t.kind, CAST(t.amount AS TEXT)
         FROM ledger_transaction t JOIN ledger_account a ON a.id = t.account_id
         WHERE a.active = 1 AND t.archived = 0 AND t.date > ?1",
    )?;
    let mut rows = statement.query([start.to_string()])?;
    while let Some(row) = rows.next()? {
        let day = complete_date(&row.get::<_, String>(0)?).ok_or(InvalidDate)?;
        let SqlCents(amount) = row.get(2)?;
        let signed = signed_amount(&row.get::<_, String>(1)?, amount)?;
        if day > today {
            balance = balance.checked_sub(signed).ok_or(Overflow)?;
        } else {
            let change = &mut changes[day.day0() as usize];
            *change = change.checked_add(signed).ok_or(Overflow)?;
        }
    }

    let mut days = Vec::with_capacity(changes.len());
    for (index, change) in changes.into_iter().enumerate().rev() {
        let date = start.with_day0(index as u32).ok_or(InvalidDate)?;
        days.push(json!({"date": date, "balance": money_json(balance)}));
        balance = balance.checked_sub(change).ok_or(Overflow)?;
    }
    days.reverse();
    Ok(days)
}
