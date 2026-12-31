//! Monthly grid of confirmed and projected activity on active accounts.
use super::{DailyFlows, add_cents, ledger_balance, period_status, read_date, signed_kind};
use crate::{
    ledger::{
        Cents, SqlCents, calendar::month_end, category_summary::ParentName, money_json as money,
        read_snapshot,
    },
    recurrence_schedule::{Accounts, scheduled_occurrences},
};
use chrono::{Datelike, Duration, NaiveDate};
use rusqlite::{Connection, Error, params};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Default)]
struct CalendarDay {
    confirmed: Vec<Value>,
    forecast: Vec<Value>,
    flows: DailyFlows,
}

impl CalendarDay {
    fn payload(self, date: NaiveDate, in_month: bool, closing: Cents) -> rusqlite::Result<Value> {
        let actual = self.flows.confirmed;
        let forecast = self.flows.projected;
        let income = add_cents(
            actual.income.unwrap_or_default(),
            forecast.income.unwrap_or_default(),
        )?;
        let expense = add_cents(
            actual.expense.unwrap_or_default(),
            forecast.expense.unwrap_or_default(),
        )?;
        let transfer = actual.transfer.unwrap_or_default();
        Ok(json!({
            "date": date, "in_month": in_month,
            "confirmed": self.confirmed, "forecast": self.forecast,
            "income": money(income), "expense": money(expense), "transfer_net": money(transfer),
            "actual_income": money(actual.income.unwrap_or_default()),
            "actual_expense": money(actual.expense.unwrap_or_default()),
            "actual_transfer_net": money(transfer),
            "projected_income": money(forecast.income.unwrap_or_default()),
            "projected_expense": money(forecast.expense.unwrap_or_default()),
            "projected_transfer_net": money(0),
            "actual_count": self.confirmed.len(), "projected_count": self.forecast.len(),
            "has_income": actual.income.is_some() || forecast.income.is_some(),
            "has_expense": actual.expense.is_some() || forecast.expense.is_some(),
            "has_transfer": actual.transfer.is_some(), "ending_balance": money(closing)
        }))
    }
}

pub fn calendar(
    connection: &Connection,
    start: NaiveDate,
    today: NaiveDate,
) -> rusqlite::Result<Value> {
    let _snapshot = read_snapshot(connection)?;
    let end = month_end(start);
    let grid_start = start - Duration::days(i64::from(start.weekday().num_days_from_sunday()));
    let grid_end = end + Duration::days(i64::from(6 - end.weekday().num_days_from_sunday()));
    let mut days = (0..=(grid_end - grid_start).num_days())
        .map(|offset| (grid_start + Duration::days(offset), CalendarDay::default()))
        .collect::<BTreeMap<_, _>>();
    let mut opening = ledger_balance(connection, Some(grid_start))?;
    let mut stmt = connection.prepare(
        "SELECT t.id,t.date,t.description,CAST(t.amount AS TEXT),t.kind,t.transfer_group IS NOT NULL,a.name,o.rule_id,
                t.refund_for_id IS NOT NULL,c.name,c.icon,c.parent_id,parent.name
         FROM ledger_transaction t JOIN ledger_account a ON a.id=t.account_id
         LEFT JOIN ledger_recurringoccurrence o ON o.id=t.recurring_occurrence_id AND o.status='confirmed'
         LEFT JOIN ledger_category c ON c.id=t.category_id
         LEFT JOIN ledger_category parent ON parent.id=c.parent_id
         WHERE t.archived=0 AND a.active=1 AND t.date BETWEEN ?1 AND ?2
         ORDER BY t.date,t.created_at DESC,t.id DESC",
    )?;
    let mut rows = stmt.query(params![grid_start.to_string(), grid_end.to_string()])?;
    while let Some(row) = rows.next()? {
        let date = read_date(&row.get::<_, String>(1)?)?;
        let SqlCents(amount) = row.get(3)?;
        let kind: String = row.get(4)?;
        let transfer =
            row.get::<_, bool>(5)? || matches!(kind.as_str(), "transfer_in" | "transfer_out");
        let category = if let Some(name) = row.get::<_, Option<String>>(9)? {
            let parent = row.get::<_, Option<String>>(12)?;
            let display = ParentName::Optional.display(&name, row.get(11)?, parent.as_deref())?;
            json!({"display_name":display,"icon":row.get::<_,String>(10)?})
        } else {
            Value::Null
        };
        let item = json!({
            "id":row.get::<_,i64>(0)?.to_string(),"date":date.to_string(),"state":"confirmed",
            "description":row.get::<_,String>(2)?,"amount":money(amount),"kind":kind,
            "account":row.get::<_,String>(6)?,"is_transfer":transfer,
            "rule_id":row.get::<_,Option<i64>>(7)?,"is_refund":row.get::<_,bool>(8)?,
            "category":category,
        });
        let day = days.get_mut(&date).ok_or(Error::InvalidQuery)?;
        day.confirmed.push(item);
        if transfer || matches!(kind.as_str(), "income" | "expense") {
            day.flows
                .confirmed
                .record(&kind, amount, signed_kind(&kind, amount)?, transfer)?;
        }
    }
    let mut forecast_count = 0;
    for occurrence in scheduled_occurrences(
        connection,
        today.min(grid_start),
        grid_end,
        Accounts::Active,
    )? {
        // Pending charges from today through the eve of a future grid affect
        // its opening balance once, but are not visible days or items.
        let signed = signed_kind(&occurrence.kind, occurrence.amount_cents)?;
        if occurrence.due_date < grid_start {
            opening = add_cents(opening, signed)?;
            continue;
        }
        forecast_count += 1;
        let day = days
            .get_mut(&occurrence.due_date)
            .ok_or(Error::InvalidQuery)?;
        let item = json!({
            "id":format!("forecast:{}:{}",occurrence.rule_id,occurrence.due_date),
            "date":occurrence.due_date.to_string(),"description":occurrence.rule_name,
            "amount":money(occurrence.amount_cents),"kind":occurrence.kind,"state":"forecast",
            "account":occurrence.account_name,"is_transfer":false,"rule_id":occurrence.rule_id,
        });
        day.forecast.push(item);
        if matches!(occurrence.kind.as_str(), "income" | "expense") {
            day.flows
                .projected
                .record(&occurrence.kind, occurrence.amount_cents, signed, false)?;
        }
    }
    let mut running = opening;
    let mut serialized = Vec::with_capacity(days.len());
    let mut actual_count = 0;
    for (date, day) in days {
        running = day.flows.closing_balance(running)?;
        actual_count += day.confirmed.len();
        serialized.push(day.payload(date, (start..=end).contains(&date), running)?);
    }
    Ok(json!({
        "month": start.format("%Y-%m").to_string(),
        "period": {"start": start, "end": end, "as_of": today, "status": period_status(start, end, today)},
        "days": serialized,
        "confirmed_count": actual_count,
        "forecast_count": forecast_count,
        "currency": "EUR",
        "warning": if forecast_count > 0 { "Las previsiones no son movimientos reales." } else { "" },
    }))
}
