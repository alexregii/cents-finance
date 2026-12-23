//! Contributing transactions for one family of income in a statistics report.
use super::{Filters, Page, Totals, TransactionQueryError, basis, pagination, stored_rows};
use crate::ledger::{
    Cents, LedgerError, allocate_refunds, money_json as money,
    reporting::{self, Categories, Report},
};
use rusqlite::Connection;
use serde_json::json;
use std::collections::HashMap;

pub(super) fn page(conn: &Connection, f: &Filters) -> Result<Page, TransactionQueryError> {
    let family = f.family[0].parse::<i64>().ok(); // Already validated, including "uncategorized".
    let (entries, links) = reporting::period(conn, &f.from, &f.to, Report::Statistics)?;
    let refunds = allocate_refunds(&links)?;
    let categories = Categories::load(conn)?;
    let allowed = |id| {
        categories.allows(id, basis(&f.attribution_basis)) && categories.family_id(id) == family
    };
    let mut totals = Totals::default();
    let mut contributions = HashMap::<i64, Cents>::new();
    for (movement, (category, amount)) in
        reporting::income_parts(&entries, &refunds, &f.from, &f.to, allowed)
    {
        let value = contributions.entry(movement.id).or_default();
        *value = value.checked_add(amount).ok_or(LedgerError::Overflow)?;
        totals.income = totals
            .income
            .checked_add(amount)
            .ok_or(LedgerError::Overflow)?;
        if categories.allows(category, "excluded") {
            totals.excluded = totals
                .excluded
                .checked_add(amount)
                .ok_or(LedgerError::Overflow)?;
        }
    }
    let mut refund_stats = HashMap::new();
    let mut extra: Cents = 0;
    for allocation in refunds {
        let id = allocation.refund.id;
        if let Some(&income) = contributions.get(&id) {
            extra = extra.checked_add(income).ok_or(LedgerError::Overflow)?;
            refund_stats.insert(id, (allocation.applied, allocation.extra));
        }
    }

    let count = contributions.len();
    let offset = (pagination(count, f).0 - 1) * 50;
    let mut ids = contributions.keys().copied().collect::<Vec<_>>();
    ids.sort_unstable_by_key(|id| {
        let movement = &entries[id].movement;
        std::cmp::Reverse((&movement.date, &movement.created_at, *id))
    });
    let selected = &ids[offset..count.min(offset + 50)];
    let mut rows = stored_rows(conn, Some(&json!(selected).to_string()))?;
    rows.sort_unstable_by_key(|row| selected.iter().position(|&id| id == row.movement.id));
    Ok(Page {
        count,
        rows,
        summary: totals.json(count),
        refund_stats,
        contributions,
        attribution: Some(json!({"income": money(totals.income), "extra_income": money(extra)})),
    })
}
