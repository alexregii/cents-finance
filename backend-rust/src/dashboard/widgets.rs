//! Select and rank widgets from the facts already read for this panel.
use super::{DashboardError, DashboardReviewSummary, Panel};
use crate::dashboard_metrics::{BudgetProgress, CategoryTotal, DashboardMetricsError};
use crate::ledger::money_json;
use serde_json::{Value, json};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};

impl Panel {
    // Captures retain every budget in catalog order. Bootstrap computes its
    // risk widget from exactly the five budgets selected for display.
    pub(super) fn select_budgets(&mut self) {
        let budgets = &mut self.overview.metrics.budgets;
        budgets.sort_by(|a, b| {
            (
                a.pace != "high",
                Reverse(a.actual_percent_tenths),
                &a.category.display_name,
            )
                .cmp(&(
                    b.pace != "high",
                    Reverse(b.actual_percent_tenths),
                    &b.category.display_name,
                ))
        });
        budgets.truncate(5);
    }

    pub(super) fn widgets(
        &self,
        next: Option<Value>,
        subscriptions: Vec<Value>,
    ) -> Result<Value, DashboardError> {
        let bank_errors: Vec<_> = self
            .catalog
            .connections
            .iter()
            .filter(|row| row.has_error)
            .collect();
        let error_ids: HashSet<_> = bank_errors.iter().map(|row| row.id).collect();
        let mut balances: Vec<_> = self.catalog.active().collect();
        // Keep the catalogue's name order for equal balances.
        balances.sort_by_key(|row| {
            let error = row.connection_id.is_some_and(|id| error_ids.contains(&id));
            (error, Reverse(row.balance))
        });

        let overview = &self.overview;
        let recurring = &overview.recurring;
        let risk = overview
            .metrics
            .budgets
            .iter()
            .rev()
            .max_by_key(|b| b.actual_percent_tenths.max(b.projected_percent_tenths));
        let tasks = priority_tasks(
            &self.review.summary,
            overview.metrics.safe_to_spend < 0,
            recurring.overdue_count,
            risk.is_some_and(|budget| budget.pace == "high"),
        );
        Ok(json!({
            "priority_tasks": tasks,
            "bank_errors": bank_errors.into_iter().map(|row| &row.payload).collect::<Vec<_>>(),
            "recurring_next": next,
            "budget_risk": risk.map(BudgetProgress::api_json),
            "category_rise": category_rise(&overview.current, &overview.previous)?,
            "refunds": [],
            "subscriptions": subscriptions,
            "account_balances": balances.into_iter().map(|row| &row.payload).collect::<Vec<_>>(),
        }))
    }
}

pub(super) fn priority_tasks(
    review: &DashboardReviewSummary,
    negative_margin: bool,
    overdue: i64,
    high_risk: bool,
) -> Vec<Value> {
    let mut tasks = Vec::new();
    let mut add = |count: i64, id: &str, label: &str, severity: &str, url: &str| {
        if count > 0 {
            tasks.push(
                json!({"id":id, "label":label, "count":count, "severity":severity, "url":url}),
            );
        }
    };
    add(
        review.bank_connections_with_errors,
        "bank-error",
        "Conexiones bancarias con error",
        "critical",
        "/?tab=review&focus=bank",
    );
    add(
        review.bank_pending_count,
        "bank-review",
        "Movimientos bancarios por revisar",
        "high",
        "/?tab=review",
    );
    add(
        review.csv_pending_count,
        "csv",
        "Filas CSV pendientes",
        "high",
        "/?tab=settings&focus=csv",
    );
    add(
        negative_margin.into(),
        "safe-spend",
        "Margen mensual negativo",
        "high",
        "/?tab=planning",
    );
    add(
        overdue,
        "recurring",
        "Recurrentes vencidos",
        "high",
        "/?tab=planning",
    );
    add(
        high_risk.into(),
        "budget",
        "Presupuesto con ritmo alto",
        "high",
        "/?tab=planning",
    );
    tasks
}

fn category_rise(
    current: &[CategoryTotal],
    previous: &[CategoryTotal],
) -> Result<Value, DashboardError> {
    let old: HashMap<_, _> = previous
        .iter()
        .map(|row| (row.label.as_str(), row.amount))
        .collect();
    let mut best = None;
    for row in current {
        let prior = old.get(row.label.as_str()).copied().unwrap_or_default();
        let difference = row
            .amount
            .checked_sub(prior)
            .ok_or(DashboardMetricsError::Overflow)?;
        if difference > 0 && best.is_none_or(|(highest, _, _)| difference > highest) {
            best = Some((difference, row, prior));
        }
    }
    let Some((difference, row, prior)) = best else {
        return Ok(Value::Null);
    };
    let percent = if prior == 0 {
        None
    } else {
        let numerator = difference
            .checked_mul(100)
            .ok_or(DashboardMetricsError::Overflow)?;
        Some(numerator as f64 / prior as f64)
    };
    Ok(json!({
        "category": row.label,
        "current": money_json(row.amount),
        "previous": money_json(prior),
        "difference": money_json(difference),
        "percent": percent,
    }))
}
