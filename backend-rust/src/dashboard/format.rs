//! Shared JSON projections for Inicio, planning and saved snapshots.
use crate::dashboard_metrics::{
    BudgetProgress, CategoryWatchlistItem, DashboardMetrics, ProjectionSummary,
};
use crate::ledger::{
    Cents, format_category_datetime, half_cents_json, money_json as money, percent_number,
    timestamp_utc,
};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};

pub(super) fn db_timestamp(now: DateTime<Utc>) -> String {
    now.format("%Y-%m-%d %H:%M:%S%.6f").to_string()
}

pub fn timestamps(now: DateTime<Utc>) -> (String, String) {
    (
        db_timestamp(now),
        format_category_datetime(now.with_timezone(&crate::ledger::calendar::zone())),
    )
}

pub fn format_timestamp(raw: &str) -> String {
    timestamp_utc(raw)
        .map(|instant| {
            format_category_datetime(instant.with_timezone(&crate::ledger::calendar::zone()))
        })
        .unwrap_or_default()
}

impl DashboardMetrics {
    /// JSON shape emitted by Django's `api_metrics`; budgets are serialized by
    /// the dashboard/planning adapter as a separate `budget_items` collection.
    pub fn api_metrics_json(&self) -> Value {
        json!({
            "start": self.start,
            "end": self.end,
            "total_balance": money(self.total_balance),
            "income": money(self.income),
            "expense": money(self.expense),
            "gross_expense": money(self.gross_expense),
            "refunds": money(self.refunds),
            "balance": money(self.balance),
            "net_savings": money(self.net_savings),
            "savings_contributions": money(self.savings_contributions),
            "commitments": money(self.commitments),
            "expected_income": money(self.expected_income),
            "savings_goal": money(self.savings_goal),
            "savings_goal_progress": self.savings_goal_progress,
            "safe_to_spend": money(self.safe_to_spend),
            "projection": self.projection.api_json(),
        })
    }

    pub fn budget_items_json(&self) -> Vec<Value> {
        self.budgets.iter().map(BudgetProgress::api_json).collect()
    }
}

impl ProjectionSummary {
    pub fn api_json(&self) -> Value {
        json!({
            "actual_expense": money(self.actual_expense),
            "projected_expense": half_cents_json(self.projected_expense_half_cents),
            "projected_savings": half_cents_json(self.projected_savings_half_cents),
            "expense_median": half_cents_json(self.expense_median_half_cents),
            "delta_vs_median": half_cents_json(self.delta_vs_median_half_cents),
            "normalized_income": half_cents_json(self.normalized_income_half_cents),
            "normalized_savings": half_cents_json(self.normalized_savings_half_cents),
            "normalized_savings_rate": percent_number(self.normalized_savings_rate_tenths.into()),
            "expense_expected_to_date": money(self.expense_expected_to_date),
            "expense_delta_vs_pace": money(self.expense_delta_vs_pace),
            "method": self.method,
            "as_of": self.as_of,
            "sufficient": self.sufficient,
            "category_watchlist": self.category_watchlist.iter().map(CategoryWatchlistItem::api_json).collect::<Vec<_>>(),
        })
    }
}

impl CategoryWatchlistItem {
    pub(super) fn api_json(&self) -> Value {
        json!({
            "label": self.label,
            "projected": rational_cents_to_api_money(self.projected_numerator_cents, self.projected_denominator_days),
            "baseline": half_cents_json(self.baseline_half_cents),
            "difference": rational_half_cents_to_api_money(self.difference_numerator_half_cents, self.difference_denominator_days),
            "filters": match self.category_id {
                Some(id) => json!({"category": id, "kind": "expense", "analytics": "included"}),
                None => json!({"category_family": "uncategorized", "kind": "expense", "analytics": "included"}),
            },
        })
    }
}

impl BudgetProgress {
    pub(super) fn api_json(&self) -> Value {
        json!({
            "id": self.id,
            "category": self.category.api_json(&budget_datetime),
            "limit": money(self.limit),
            "spent": money(self.spent),
            "remaining": money(self.remaining),
            "percent": percent_number(self.percent_tenths.into()),
            "actual_percent": percent_number(self.actual_percent_tenths.into()),
            "projected_percent": percent_number(self.projected_percent_tenths.into()),
            "pace": self.pace,
        })
    }
}

fn rational_cents_to_api_money(numerator: Cents, denominator: u8) -> f64 {
    numerator as f64 / (f64::from(denominator) * 100.0)
}
fn rational_half_cents_to_api_money(numerator: i128, denominator: u8) -> f64 {
    numerator as f64 / (f64::from(denominator) * 200.0)
}

fn budget_datetime(raw: &str) -> String {
    // Budget references preserve stored offsets, unlike the localized catalog.
    if raw.is_empty()
        || raw.ends_with('Z')
        || raw.contains('+')
        || raw.rfind('-').is_some_and(|index| index > 10)
    {
        return raw.to_owned();
    }
    format!("{}+00:00", raw.replace(' ', "T"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamp_formats_django_storage_in_madrid_time() {
        assert_eq!(
            format_timestamp("2026-01-02 12:00:00"),
            "2026-01-02T13:00:00+01:00"
        );
        assert_eq!(
            format_timestamp("2026-01-02 12:00:00+00:00"),
            "2026-01-02T13:00:00+01:00"
        );
        assert_eq!(
            format_timestamp("2026-03-29 01:00:00.001"),
            "2026-03-29T03:00:00.001000+02:00"
        );
        assert_eq!(
            format_timestamp("2026-10-25 01:00:00"),
            "2026-10-25T02:00:00+01:00"
        );
        assert_eq!(format_timestamp("invalid"), "");
        assert_eq!(
            budget_datetime("2026-06-01 20:00:00"),
            "2026-06-01T20:00:00+00:00"
        );
    }

    #[test]
    fn watchlist_projections_round_once_when_converting_to_euros() {
        assert_eq!(half_cents_json(237_010), 1_185.05);
        assert_eq!(rational_cents_to_api_money(159_030, 11), 144.57272727272726);
        assert_eq!(
            rational_half_cents_to_api_money(252_016, 11),
            114.55272727272727
        );
    }
}
