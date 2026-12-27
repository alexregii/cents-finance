//! SQLite projections specific to the visible widgets and movement alerts.
use super::{DashboardError, format_timestamp};
use crate::dashboard_metrics::DashboardRecurringOccurrence;
use crate::ledger::accounts::AccountCatalog;
use crate::ledger::{
    Cents, SqlCents,
    calendar::stored_date,
    category_summary::{CategorySummary, ParentName},
    money_json,
};
use crate::subscriptions::PendingSubscription;
use chrono::NaiveDate;
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::HashSet;

pub struct Movement {
    pub id: i64,
    pub date: NaiveDate,
    pub kind: String,
    pub description: String,
    pub amount: Cents,
    pub is_refund: bool,
}

/// Visit non-refund income and expenses in booking order, with only included parts.
pub fn movements(
    connection: &Connection,
    from: Option<NaiveDate>,
    before: NaiveDate,
    kind: Option<&str>,
    visit: impl FnMut(Movement),
) -> rusqlite::Result<()> {
    // Keep an explicit lower bound so SQLite can seek into the date index.
    let range = match from {
        Some(_) => "t.date>=?1 AND t.date<?2 AND (?3 IS NULL OR t.kind=?3)",
        None => "t.date<?2 AND (?3 IS NULL OR t.kind=?3)",
    };
    read(
        connection,
        range,
        "t.date,t.id,a.position,a.id",
        params![from.map(|date| date.to_string()), before.to_string(), kind],
        visit,
    )
}

/// Only matching descriptions need an unbounded history. The same read supplies
/// the five previous months of income, including concepts missing this month.
pub(super) fn signal_history(
    connection: &Connection,
    month: NaiveDate,
    income_start: NaiveDate,
    descriptions: &HashSet<String>,
    visit: impl FnMut(Movement),
) -> rusqlite::Result<()> {
    if descriptions.is_empty() {
        return movements(connection, Some(income_start), month, Some("income"), visit);
    }
    crate::ledger::register_ledger_lower(connection)?;
    read(
        connection,
        "t.date<?1 AND ((t.kind='income' AND t.date>=?2)
                     OR ledger_lower(t.description) IN (SELECT value FROM json_each(?3)))",
        // Medians only need parts of one movement to be adjacent. Walk by
        // rowid rather than sorting the entire ledger by booking date.
        "t.id",
        params![
            month.to_string(),
            income_start.to_string(),
            serde_json::json!(descriptions).to_string()
        ],
        visit,
    )
}

fn read(
    connection: &Connection,
    predicate: &str,
    order: &str,
    params: impl rusqlite::Params,
    mut visit: impl FnMut(Movement),
) -> rusqlite::Result<()> {
    let mut statement = connection.prepare(&format!(
        "SELECT t.id,t.date,t.kind,t.description,
                CAST(CASE WHEN a.id IS NULL THEN t.amount ELSE a.amount END AS TEXT),t.refund_for_id IS NOT NULL
         FROM ledger_transaction t
         LEFT JOIN ledger_transactionallocation a ON a.transaction_id=t.id
         LEFT JOIN ledger_category c ON c.id=CASE WHEN a.id IS NULL THEN t.category_id ELSE a.category_id END
         WHERE t.archived=0 AND (t.kind='expense' OR (t.kind='income' AND t.refund_for_id IS NULL))
           AND {predicate} AND COALESCE(c.exclude_from_analytics,0)=0
         ORDER BY {order}",
    ))?;
    let mut rows = statement.query(params)?;
    let mut current: Option<Movement> = None;
    while let Some(row) = rows.next()? {
        let id = row.get(0)?;
        let amount = row.get::<_, SqlCents>(4)?.0;
        if let Some(movement) = current.as_mut().filter(|movement| movement.id == id) {
            movement.amount = movement
                .amount
                .checked_add(amount)
                .ok_or(rusqlite::Error::InvalidQuery)?;
        } else {
            if let Some(movement) = current.take().filter(|movement| movement.amount > 0) {
                visit(movement);
            }
            current = Some(Movement {
                id,
                date: stored_date(&row.get::<_, String>(1)?)
                    .ok_or(rusqlite::Error::InvalidQuery)?,
                kind: row.get(2)?,
                description: row.get(3)?,
                amount,
                is_refund: row.get(5)?,
            });
        }
    }
    if let Some(movement) = current.filter(|movement| movement.amount > 0) {
        visit(movement);
    }
    Ok(())
}

pub(super) fn subscription_filters(item: &PendingSubscription) -> Value {
    json!({"account":item.account_id,"description":item.description,"kind":"expense","analytics":"included"})
}

pub(super) fn displayed_subscriptions(
    db: &Connection,
    subscriptions: &[PendingSubscription],
    accounts: &AccountCatalog,
    catalog: &[CategorySummary],
) -> Result<Vec<Value>, DashboardError> {
    let visible = &subscriptions[..3.min(subscriptions.len())];
    if visible.is_empty() {
        return Ok(Vec::new());
    }
    // Bootstrap already loaded all active categories. A capture (or an
    // inactive reference) needs only the missing ids, in one query.
    let missing: Vec<_> = visible
        .iter()
        .filter_map(|item| item.category_id)
        .filter(|id| !catalog.iter().any(|category| category.id == *id))
        .collect();
    let extra = CategorySummary::for_ids(db, &missing, ParentName::RequireLinked)?;
    visible
        .iter()
        .map(|item| {
            let category = item
                .category_id
                .map(|id| {
                    catalog
                        .iter()
                        .chain(&extra)
                        .find(|row| row.id == id)
                        .map(|row| row.api_json(&format_timestamp))
                        .ok_or(rusqlite::Error::QueryReturnedNoRows)
                })
                .transpose()?;
            let account = accounts
                .accounts
                .iter()
                .find(|row| row.id == item.account_id);
            Ok(json!({
                "description":item.description,
                "median_amount":crate::ledger::quarter_cents_json(item.median_quarters),
                "annual_cost":money_json(item.annual_cost),
                "months_seen":item.months_seen, "typical_day":item.typical_day,
                "last_date":item.latest.date,
                "category":category,
                "account":account.map(|row| &row.payload),
                "filters":subscription_filters(item),
                "url":"","rule_prefill":"","recurring_prefill":"",
            }))
        })
        .collect()
}

pub(super) fn recurring_payload(
    connection: &Connection,
    occurrence: &DashboardRecurringOccurrence,
    include_account_id: bool,
) -> rusqlite::Result<Value> {
    let (name, account, category, account_id): (String, String, String, i64) = connection.query_row(
        "SELECT rule.name, account.name, COALESCE(parent.name || ' · ', '') || category.name, account.id
         FROM ledger_recurringrule AS rule
         JOIN ledger_account AS account ON account.id = rule.account_id
         JOIN ledger_category AS category ON category.id = rule.category_id
         LEFT JOIN ledger_category AS parent ON parent.id = category.parent_id
         WHERE rule.id = ?1",
        [occurrence.rule_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;
    let mut payload = json!({
        "name": name,
        "date": occurrence.date,
        "amount": money_json(occurrence.amount),
        "account": account,
        "category": category,
        "status": "Pendiente",
        "url": "/?tab=planning",
    });
    if include_account_id {
        payload["account_id"] = json!(account_id);
    }
    Ok(payload)
}
