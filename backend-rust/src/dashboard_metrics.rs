//! Read-only Rust implementation of Django's dashboard financial metrics.
//!
//! Ledger and budget amounts stay in cents. Medians retain half cents and
//! projections stay rational until the dashboard JSON boundary.

use crate::ledger::balances::{BalanceError, total_balance};
use crate::ledger::calendar::{complete_date as date, month_end, month_start};
pub use crate::ledger::category_summary::CategorySummary;
use crate::ledger::category_summary::ParentName;
use crate::ledger::transactions::TransactionAllocationError;
use crate::ledger::{
    Cents, LedgerError, PeriodTotals, RefundAllocation, SqlCents, allocate_refunds,
    cents_from_sqlite_text, parse_normalized_decimal, percentage_tenths, period_totals,
    reporting::{self, Categories, Entry as MetricMovement, Report},
    round_div_even,
};
use crate::recurrence_schedule::{Forecast, View, active_rules, read_date};
use chrono::{Datelike, Months, NaiveDate as Date};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::{BTreeMap, HashMap};

const HALF_CENT_SCALE: i128 = 2;
pub const DASHBOARD_BASIS: &str = "all";

#[derive(Debug)]
pub enum DashboardMetricsError {
    Database(rusqlite::Error),
    Balance(BalanceError),
    Allocations(TransactionAllocationError),
    InvalidDate,
    InvalidStoredMoney,
    Overflow,
}

impl std::fmt::Display for DashboardMetricsError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Database(error) => error.fmt(formatter),
            Self::Balance(error) => error.fmt(formatter),
            Self::Allocations(error) => error.fmt(formatter),
            Self::InvalidDate => formatter.write_str("month or as_of must be a valid ISO date"),
            Self::InvalidStoredMoney => {
                formatter.write_str("stored money is not an exact cent amount")
            }
            Self::Overflow => {
                formatter.write_str("dashboard metric exceeds the supported integer range")
            }
        }
    }
}

impl std::error::Error for DashboardMetricsError {}

impl From<rusqlite::Error> for DashboardMetricsError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}

impl From<BalanceError> for DashboardMetricsError {
    fn from(error: BalanceError) -> Self {
        Self::Balance(error)
    }
}

impl From<TransactionAllocationError> for DashboardMetricsError {
    fn from(error: TransactionAllocationError) -> Self {
        Self::Allocations(error)
    }
}

impl From<LedgerError> for DashboardMetricsError {
    fn from(error: LedgerError) -> Self {
        match error {
            LedgerError::Overflow => Self::Overflow,
            LedgerError::InvalidAmount => Self::InvalidStoredMoney,
        }
    }
}

type MetricsResult<T> = Result<T, DashboardMetricsError>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SummaryMetrics {
    pub total_balance: Cents,
    pub income: Cents,
    pub expense: Cents,
    pub net_savings: Cents,
    pub savings_contributions: Cents,
    pub commitments: Cents,
    pub safe_to_spend: Cents,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DashboardMetrics {
    pub start: String,
    pub end: String,
    pub total_balance: Cents,
    pub income: Cents,
    pub expense: Cents,
    pub gross_expense: Cents,
    pub refunds: Cents,
    pub balance: Cents,
    pub net_savings: Cents,
    pub savings_contributions: Cents,
    pub commitments: Cents,
    pub expected_income: Cents,
    pub savings_goal: Cents,
    pub savings_goal_config: Option<SavingsGoalConfig>,
    pub savings_goal_progress: i64,
    pub safe_to_spend: Cents,
    pub projection: ProjectionSummary,
    pub budgets: Vec<BudgetProgress>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DashboardRecurringOccurrence {
    pub rule_id: i64,
    pub date: String,
    pub amount: Cents,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DashboardRecurringSummary {
    pub next: Option<DashboardRecurringOccurrence>,
    pub overdue_count: i64,
}

impl DashboardMetrics {
    /// The seven values consumed by `export_xlsx`.
    pub fn summary_metrics(&self) -> SummaryMetrics {
        SummaryMetrics {
            total_balance: self.total_balance,
            income: self.income,
            expense: self.expense,
            net_savings: self.net_savings,
            savings_contributions: self.savings_contributions,
            commitments: self.commitments,
            safe_to_spend: self.safe_to_spend,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SavingsGoalConfig {
    pub percentage_basis_points: i64,
    pub minimum: Cents,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectionSummary {
    pub actual_expense: Cents,
    pub projected_expense_half_cents: i128,
    pub projected_savings_half_cents: i128,
    /// Derived medians may be half a cent; these use 1/2-cent integer units.
    pub expense_median_half_cents: i128,
    pub delta_vs_median_half_cents: i128,
    pub normalized_income_half_cents: i128,
    pub normalized_savings_half_cents: i128,
    pub normalized_savings_rate_tenths: i64,
    pub expense_expected_to_date: Cents,
    pub expense_delta_vs_pace: Cents,
    pub method: String,
    pub as_of: String,
    pub sufficient: bool,
    pub category_watchlist: Vec<CategoryWatchlistItem>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CategoryWatchlistItem {
    pub category_id: Option<i64>,
    pub label: String,
    pub projected_numerator_cents: Cents,
    pub projected_denominator_days: u8,
    pub baseline_half_cents: i128,
    pub difference_numerator_half_cents: i128,
    pub difference_denominator_days: u8,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BudgetProgress {
    pub id: i64,
    pub month: String,
    pub category: CategorySummary,
    pub limit: Cents,
    pub spent: Cents,
    pub remaining: Cents,
    pub percent_tenths: i64,
    pub actual_percent_tenths: i64,
    pub projected_percent_tenths: i64,
    pub pace: &'static str,
}

struct LedgerData {
    movements: BTreeMap<i64, MetricMovement>,
    refund_allocations: Vec<RefundAllocation>,
    categories: Categories,
}

#[derive(Clone, Debug)]
pub struct CategoryTotal {
    pub category_id: Option<i64>,
    pub amount: Cents,
    pub label: String,
}

#[derive(Default)]
struct PeriodMetrics {
    totals: PeriodTotals,
    fixed: Cents,
}

struct HistoricalMonth {
    metrics: PeriodMetrics,
    categories: HashMap<String, Cents>,
}

#[derive(Clone, Copy)]
struct Window {
    start: Date,
    end: Date,
    as_of: Date,
}

impl Window {
    fn new(start: Date, as_of: Date) -> Self {
        Self {
            start,
            end: month_end(start),
            as_of,
        }
    }

    fn history_start(self) -> Date {
        self.start - Months::new(6)
    }

    fn observed_end(self) -> Option<Date> {
        (self.start <= self.as_of).then_some(self.end.min(self.as_of))
    }
}

#[derive(Default)]
struct Schedule {
    commitments: Cents,
    expected_income: Cents,
    summary: DashboardRecurringSummary,
}

pub(crate) struct Overview {
    pub metrics: DashboardMetrics,
    pub current: Vec<CategoryTotal>,
    pub previous: Vec<CategoryTotal>,
    pub recurring: DashboardRecurringSummary,
}

/// Calculate metrics for `month` (`YYYY-MM`), or the month containing `as_of`.
/// `as_of` is explicit so callers control Django's local-date boundary.
pub fn dashboard_metrics(
    connection: &Connection,
    month: Option<&str>,
    as_of: &str,
) -> MetricsResult<DashboardMetrics> {
    let _snapshot = crate::ledger::read_snapshot(connection)?;
    let as_of = date(as_of).ok_or(DashboardMetricsError::InvalidDate)?;
    let start = match month {
        Some(value) => date(&format!("{value}-01")).ok_or(DashboardMetricsError::InvalidDate)?,
        None => month_start(as_of),
    };
    let window = Window::new(start, as_of);
    let data = load_ledger_data(connection, window.history_start(), window.end)?;
    let schedule = pending_schedule(connection, start, None)?;
    calculate(
        connection,
        &data,
        window,
        &schedule,
        total_balance(connection)?,
    )
}

/// The widgets compare complete months. Metrics stop at today's date, and
/// planning and Excel never need the extended recurring forecast.
pub(crate) fn overview(
    connection: &Connection,
    today: Date,
    balance: Cents,
) -> MetricsResult<Overview> {
    let start = month_start(today);
    let window = Window::new(start, today);
    let data = load_ledger_data(connection, window.history_start(), window.end)?;
    let schedule = pending_schedule(connection, start, Some(today))?;
    let metrics = calculate(connection, &data, window, &schedule, balance)?;
    let previous = start - Months::new(1);
    Ok(Overview {
        metrics,
        current: category_totals(&data, start, window.end)?,
        previous: category_totals(&data, previous, month_end(previous))?,
        recurring: schedule.summary,
    })
}

fn calculate(
    connection: &Connection,
    data: &LedgerData,
    window: Window,
    schedule: &Schedule,
    total_balance: Cents,
) -> MetricsResult<DashboardMetrics> {
    let Window { start, end, .. } = window;
    let (actual, savings_contributions) = match window.observed_end() {
        Some(until) => (
            period_metrics(data, start, until, DASHBOARD_BASIS)?.totals,
            savings_contributions(connection, start, until)?,
        ),
        None => (PeriodTotals::default(), 0),
    };
    let expected_income = checked_add(actual.income, schedule.expected_income)?;
    let savings_goal_config = active_savings_goal(connection)?;
    let savings_goal = goal_amount(expected_income, savings_goal_config.as_ref())?;
    let net_savings = actual.analytical_result;
    let safe_to_spend = expected_income
        .checked_sub(actual.net_expense)
        .and_then(|amount| amount.checked_sub(schedule.commitments))
        .and_then(|amount| amount.checked_sub(savings_goal))
        .ok_or(DashboardMetricsError::Overflow)?;
    let savings_goal_progress = goal_progress(net_savings, savings_goal)?;
    let projection = build_projection(data, window, schedule)?;
    let budgets = budget_progress(connection, data, start, window.observed_end())?;

    Ok(DashboardMetrics {
        start: start.to_string(),
        end: end.to_string(),
        total_balance,
        income: actual.income,
        expense: actual.net_expense,
        gross_expense: actual.gross_expense,
        refunds: actual.refunds_applied,
        balance: net_savings,
        net_savings,
        savings_contributions,
        commitments: schedule.commitments,
        expected_income,
        savings_goal,
        savings_goal_config,
        savings_goal_progress,
        safe_to_spend,
        projection,
        budgets,
    })
}

/// Category totals for the dashboard's current and previous month widgets.
/// This shares the metrics ledger loader, allocation basis, and refund engine.
pub fn dashboard_category_totals(
    connection: &Connection,
    start: &str,
    end: &str,
) -> MetricsResult<Vec<CategoryTotal>> {
    let _snapshot = crate::ledger::read_snapshot(connection)?;
    let start = date(start).ok_or(DashboardMetricsError::InvalidDate)?;
    let end = date(end).ok_or(DashboardMetricsError::InvalidDate)?;
    if start > end {
        return Err(DashboardMetricsError::InvalidDate);
    }
    let data = load_ledger_data(connection, start, end)?;
    category_totals(&data, start, end)
}

/// Scheduled pending occurrence facts for the dashboard widgets.
pub fn dashboard_recurring_summary(
    connection: &Connection,
    today: &str,
) -> MetricsResult<DashboardRecurringSummary> {
    let _snapshot = crate::ledger::read_snapshot(connection)?;
    let today = date(today).ok_or(DashboardMetricsError::InvalidDate)?;
    Ok(pending_schedule(connection, month_start(today), Some(today))?.summary)
}

/// Planning only needs scheduled amounts in the selected month. Inicio also
/// shows past due items and the first upcoming occurrence in a 13-month window.
fn pending_schedule(
    connection: &Connection,
    start: Date,
    overview_today: Option<Date>,
) -> MetricsResult<Schedule> {
    let until = month_end(start);
    let (end, view) = if overview_today.is_some() {
        (month_end(start + Months::new(12)), View::Summary)
    } else {
        (until, View::Commitments)
    };
    let rules = active_rules(connection, start, end, read_date)?;
    let forecast = Forecast::load(connection, start, end, view)?;
    let mut schedule = Schedule::default();
    let mut next = None;
    for rule in rules {
        for (due, amount) in forecast.pending(&rule)? {
            if due <= until {
                match rule.kind.as_str() {
                    "expense" => schedule.commitments = checked_add(schedule.commitments, amount)?,
                    "income" => {
                        schedule.expected_income = checked_add(schedule.expected_income, amount)?
                    }
                    _ => {}
                }
            }
            if let Some(today) = overview_today {
                if due < today {
                    schedule.summary.overdue_count += 1;
                } else {
                    let key = (due, amount, rule.id);
                    if next.is_none_or(|current| key < current) {
                        next = Some(key);
                    }
                }
            }
        }
    }
    if overview_today.is_none() {
        return Ok(schedule);
    }
    let persisted_overdue: i64 = connection.query_row(
        "SELECT COUNT(*) FROM ledger_recurringoccurrence AS occurrence
         JOIN ledger_recurringrule AS rule ON rule.id = occurrence.rule_id
         WHERE rule.active = 1 AND occurrence.status = 'pending' AND occurrence.due_date < ?1",
        [start.to_string()],
        |row| row.get(0),
    )?;
    schedule.summary.next = next.map(|(due, amount, rule_id)| DashboardRecurringOccurrence {
        rule_id,
        date: due.to_string(),
        amount,
    });
    schedule.summary.overdue_count += persisted_overdue;
    Ok(schedule)
}

fn load_ledger_data(
    connection: &Connection,
    history_start: Date,
    end: Date,
) -> MetricsResult<LedgerData> {
    let (movements, linked_refunds) = reporting::period(
        connection,
        &history_start.to_string(),
        &end.to_string(),
        Report::Dashboard,
    )
    .map_err(|error| {
        if matches!(error, rusqlite::Error::FromSqlConversionFailure(14, _, _))
            && reporting::money_error(&error).is_some()
        {
            DashboardMetricsError::InvalidStoredMoney
        } else {
            error.into()
        }
    })?;
    let categories = Categories::load(connection)?;
    let refund_allocations = allocate_refunds(&linked_refunds)?;
    Ok(LedgerData {
        movements,
        refund_allocations,
        categories,
    })
}

fn period_metrics(
    data: &LedgerData,
    start: Date,
    end: Date,
    basis: &str,
) -> MetricsResult<PeriodMetrics> {
    let (start, end) = (start.to_string(), end.to_string());
    let in_range = |date: &str| (start.as_str()..=end.as_str()).contains(&date);
    let allowed = |id| data.categories.allows(id, basis);
    let mut income = 0;
    let mut gross_expense = 0;
    let mut fixed = 0;
    for row in data.movements.values() {
        let movement = &row.movement;
        if movement.archived || !in_range(&movement.date) || row.refund_target().is_some() {
            continue;
        }
        let amount = movement
            .allocations
            .iter()
            .filter(|part| allowed(part.category_id))
            .try_fold(0, |sum, part| checked_add(sum, part.amount))?;
        match movement.kind.as_str() {
            "income" => income = checked_add(income, amount)?,
            "expense" => {
                gross_expense = checked_add(gross_expense, amount)?;
                if row.recurring_occurrence_id.is_some() {
                    fixed = checked_add(fixed, amount)?;
                }
            }
            _ => {}
        }
    }

    let mut refunds = 0;
    for allocation in &data.refund_allocations {
        let expense = &allocation.expense;
        if !expense.archived && in_range(&expense.date) {
            let applied = allocation
                .category_applied
                .iter()
                .filter(|(id, _)| allowed(*id))
                .try_fold(0, |sum, (_, amount)| checked_add(sum, *amount))?;
            refunds = checked_add(refunds, applied)?;
            if data.movements[&expense.id]
                .recurring_occurrence_id
                .is_some()
            {
                fixed = checked_sub(fixed, applied)?;
            }
        }
        // Only the excess belongs to the refund's own booking date.
        if in_range(&allocation.refund.date) {
            for (_, amount) in allocation.extras(allowed) {
                income = checked_add(income, amount)?;
            }
        }
    }
    Ok(PeriodMetrics {
        totals: period_totals(income, gross_expense, refunds)?,
        fixed,
    })
}

fn historical_month(
    data: &LedgerData,
    start: Date,
    for_watchlist: bool,
) -> MetricsResult<HistoricalMonth> {
    let end = month_end(start);
    let metrics = period_metrics(data, start, end, "analytics")?;
    let categories = if for_watchlist {
        // The watchlist uses the largest amount when display labels coincide.
        category_totals(data, start, end)?
            .into_iter()
            .rev()
            .map(|row| (row.label, row.amount))
            .collect()
    } else {
        HashMap::new()
    };
    Ok(HistoricalMonth {
        metrics,
        categories,
    })
}

fn category_amounts(
    data: &LedgerData,
    start: Date,
    end: Date,
    basis: &str,
) -> MetricsResult<BTreeMap<Option<i64>, Cents>> {
    let (start, end) = (start.to_string(), end.to_string());
    let in_range = |date: &str| (start.as_str()..=end.as_str()).contains(&date);
    let mut amounts = BTreeMap::<Option<i64>, Cents>::new();
    let in_basis = |id| data.categories.allows(id, basis);
    for row in data.movements.values().filter(|row| {
        !row.movement.archived && row.movement.kind == "expense" && in_range(&row.movement.date)
    }) {
        for part in &row.movement.allocations {
            if in_basis(part.category_id) {
                let value = amounts.entry(part.category_id).or_default();
                *value = checked_add(*value, part.amount)?;
            }
        }
    }
    for allocation in &data.refund_allocations {
        if allocation.expense.archived || !in_range(&allocation.expense.date) {
            continue;
        }
        for (category_id, amount) in &allocation.category_applied {
            if category_id.is_none() && !allocation.split_expense {
                continue;
            }
            if in_basis(*category_id) {
                let value = amounts.entry(*category_id).or_default();
                *value = checked_sub(*value, *amount)?;
            }
        }
    }
    Ok(amounts)
}

fn category_totals(data: &LedgerData, start: Date, end: Date) -> MetricsResult<Vec<CategoryTotal>> {
    let mut rows = category_amounts(data, start, end, "analytics")?
        .into_iter()
        .map(|(category_id, amount)| CategoryTotal {
            category_id,
            amount,
            label: data.categories.label(category_id),
        })
        .collect::<Vec<_>>();
    rows.sort_by_key(|row| (std::cmp::Reverse(row.amount), row.category_id));
    Ok(rows)
}

fn build_projection(
    data: &LedgerData,
    window: Window,
    schedule: &Schedule,
) -> MetricsResult<ProjectionSummary> {
    let Window { start, end, as_of } = window;
    let Schedule {
        commitments,
        expected_income: expected_income_pending,
        ..
    } = *schedule;
    let current = start <= as_of && as_of < end;
    let history = crate::ledger::calendar::months(window.history_start(), start - Months::new(1))
        .map(|month| historical_month(data, month, current))
        .collect::<MetricsResult<Vec<_>>>()?;
    let PeriodMetrics {
        totals: actual,
        fixed: fixed_confirmed,
    } = match window.observed_end() {
        Some(until) => period_metrics(data, start, until, "analytics")?,
        None => PeriodMetrics::default(),
    };
    let mut historical_expense: Vec<_> = history
        .iter()
        .map(|item| item.metrics.totals.net_expense)
        .filter(|amount| *amount > 0)
        .collect();
    let mut historical_income: Vec<_> = history
        .iter()
        .map(|item| item.metrics.totals.income)
        .filter(|amount| *amount > 0)
        .collect();
    let expense_median = median_half_cents(&mut historical_expense)?;
    let normalized_income = median_half_cents(&mut historical_income)?;
    let sufficient = actual.income != 0
        || actual.net_expense != 0
        || !historical_expense.is_empty()
        || !historical_income.is_empty()
        || commitments != 0
        || expected_income_pending != 0;

    if end <= as_of {
        let expense_half = cents_to_half(actual.net_expense)?;
        let savings_half = cents_to_half(actual.analytical_result)?;
        return Ok(ProjectionSummary {
            actual_expense: actual.net_expense,
            projected_expense_half_cents: expense_half,
            projected_savings_half_cents: savings_half,
            expense_median_half_cents: expense_median,
            delta_vs_median_half_cents: checked_sub(expense_half, expense_median)?,
            normalized_income_half_cents: normalized_income,
            normalized_savings_half_cents: savings_half,
            normalized_savings_rate_tenths: ratio_rate_tenths(savings_half, normalized_income)?,
            expense_expected_to_date: actual.net_expense,
            expense_delta_vs_pace: 0,
            method: "Mes cerrado. La proyección coincide con el cierre real.".to_owned(),
            as_of: end.to_string(),
            sufficient,
            category_watchlist: Vec::new(),
        });
    }

    if start > as_of {
        let projected_expense_half = future_expense_half_cents(expense_median, commitments)?;
        let projected_income_half = normalized_income.max(cents_to_half(expected_income_pending)?);
        let projected_savings_half = checked_sub(projected_income_half, projected_expense_half)?;
        return Ok(ProjectionSummary {
            actual_expense: 0,
            projected_expense_half_cents: projected_expense_half,
            projected_savings_half_cents: projected_savings_half,
            expense_median_half_cents: expense_median,
            delta_vs_median_half_cents: checked_sub(projected_expense_half, expense_median)?,
            normalized_income_half_cents: normalized_income,
            normalized_savings_half_cents: projected_savings_half,
            normalized_savings_rate_tenths: ratio_rate_tenths(
                projected_savings_half,
                projected_income_half,
            )?,
            expense_expected_to_date: 0,
            expense_delta_vs_pace: 0,
            method: "Previsión futura basada en el historial y los recurrentes conocidos."
                .to_owned(),
            as_of: as_of.to_string(),
            sufficient,
            category_watchlist: Vec::new(),
        });
    }

    let day = i128::from(as_of.day());
    let days = i128::from(end.day());
    let mut historical_variable = history
        .iter()
        .map(|item| {
            item.metrics
                .totals
                .net_expense
                .saturating_sub(item.metrics.fixed)
                .max(0)
        })
        .collect::<Vec<_>>();
    let variable_median = median_half_cents(&mut historical_variable)?;
    let observed_variable = actual.net_expense.saturating_sub(fixed_confirmed).max(0);
    // The Django expression `(observed / ratio * ratio) + median * (1-ratio)`
    // is algebraically the observed amount plus the remaining median pace.
    let projected_variable = round_ratio_to_cents(
        checked_add(
            observed_variable
                .checked_mul(HALF_CENT_SCALE)
                .and_then(|value| value.checked_mul(days))
                .ok_or(DashboardMetricsError::Overflow)?,
            variable_median
                .checked_mul(days - day)
                .ok_or(DashboardMetricsError::Overflow)?,
        )?,
        days,
    )?;
    let projected_expense = checked_add(
        checked_add(projected_variable, fixed_confirmed)?,
        commitments,
    )?;
    let projected_income = checked_add(actual.income, expected_income_pending)?;
    let expected_expense_to_date = round_ratio_to_cents(
        expense_median
            .checked_mul(day)
            .ok_or(DashboardMetricsError::Overflow)?,
        days,
    )?;
    let projected_expense_half = cents_to_half(projected_expense)?;
    let normalized_savings_half = checked_sub(normalized_income, projected_expense_half)?;
    let current_categories = category_totals(data, start, as_of)?;
    let category_watchlist = build_watchlist(&current_categories, &history, day as u8, days as u8)?;

    Ok(ProjectionSummary {
        actual_expense: actual.net_expense,
        projected_expense_half_cents: projected_expense_half,
        projected_savings_half_cents: cents_to_half(checked_sub(
            projected_income,
            projected_expense,
        )?)?,
        expense_median_half_cents: expense_median,
        delta_vs_median_half_cents: checked_sub(projected_expense_half, expense_median)?,
        normalized_income_half_cents: normalized_income,
        normalized_savings_half_cents: normalized_savings_half,
        normalized_savings_rate_tenths: ratio_rate_tenths(
            normalized_savings_half,
            normalized_income,
        )?,
        expense_expected_to_date: expected_expense_to_date,
        expense_delta_vs_pace: checked_sub(actual.net_expense, expected_expense_to_date)?,
        method: "Previsión combinada: historial de gasto variable y ritmo confirmado hasta hoy."
            .to_owned(),
        as_of: as_of.to_string(),
        sufficient,
        category_watchlist,
    })
}

fn build_watchlist(
    current: &[CategoryTotal],
    history: &[HistoricalMonth],
    day: u8,
    days: u8,
) -> MetricsResult<Vec<CategoryWatchlistItem>> {
    let mut items = Vec::new();
    for item in current {
        let current_numerator = item
            .amount
            .checked_mul(i128::from(days))
            .ok_or(DashboardMetricsError::Overflow)?;
        let mut baseline_values = history
            .iter()
            .map(|month| {
                month
                    .categories
                    .get(&item.label)
                    .copied()
                    .unwrap_or_default()
            })
            .collect::<Vec<_>>();
        let baseline = median_half_cents(&mut baseline_values)?;
        if baseline <= 0 {
            continue;
        }
        let baseline_scaled = baseline
            .checked_mul(i128::from(day))
            .ok_or(DashboardMetricsError::Overflow)?;
        let candidate_scaled = current_numerator
            .checked_mul(HALF_CENT_SCALE)
            .ok_or(DashboardMetricsError::Overflow)?;
        let denominator = i128::from(day);
        let threshold_150 = baseline_scaled
            .checked_mul(3)
            .ok_or(DashboardMetricsError::Overflow)?;
        if candidate_scaled
            .checked_mul(2)
            .ok_or(DashboardMetricsError::Overflow)?
            < threshold_150
        {
            continue;
        }
        let difference = candidate_scaled
            .checked_sub(baseline_scaled)
            .ok_or(DashboardMetricsError::Overflow)?;
        if difference
            < 10_000_i128
                .checked_mul(denominator)
                .ok_or(DashboardMetricsError::Overflow)?
        {
            continue;
        }
        items.push(CategoryWatchlistItem {
            category_id: item.category_id,
            label: item.label.clone(),
            projected_numerator_cents: current_numerator,
            projected_denominator_days: day,
            baseline_half_cents: baseline,
            difference_numerator_half_cents: difference,
            difference_denominator_days: day,
        });
    }
    // Every projection here has the same elapsed-day denominator.
    items.sort_by_key(|item| {
        (
            std::cmp::Reverse(item.difference_numerator_half_cents),
            item.category_id,
        )
    });
    items.truncate(5);
    Ok(items)
}

fn budget_progress(
    connection: &Connection,
    data: &LedgerData,
    start: Date,
    actual_end: Option<Date>,
) -> MetricsResult<Vec<BudgetProgress>> {
    let month = start.to_string();
    let rows = connection
        .prepare(
            r#"SELECT b.id, b.category_id, CAST(b."limit" AS TEXT)
           FROM ledger_budget b JOIN ledger_category c ON c.id = b.category_id
           WHERE b.month = ?1 ORDER BY c.name"#,
        )?
        .query_map([&month], |row| {
            // The metrics endpoint exposes this conversion message verbatim.
            let limit = cents_from_sqlite_text(&row.get::<_, String>(2)?).map_err(|_| {
                rusqlite::Error::FromSqlConversionFailure(
                    2,
                    rusqlite::types::Type::Text,
                    Box::new(std::io::Error::other("invalid budget money")),
                )
            })?;
            Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, limit))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }

    let ids = rows.iter().map(|row| row.1).collect::<Vec<_>>();
    let categories = CategorySummary::for_ids(connection, &ids, ParentName::Optional)?
        .into_iter()
        .map(|category| (category.id, category))
        .collect::<HashMap<_, _>>();
    let mut spending = HashMap::<i64, Cents>::new();
    if let Some(end) = actual_end {
        for (category, amount) in category_amounts(data, start, end, DASHBOARD_BASIS)? {
            let Some(id) = category else {
                continue;
            };
            // A budget covers the selected category and its direct children.
            let parent = data
                .categories
                .family_id(Some(id))
                .filter(|&parent| parent != id);
            for target in std::iter::once(id).chain(parent) {
                let spent = spending.entry(target).or_default();
                *spent = checked_add(*spent, amount)?;
            }
        }
    }
    let elapsed_days = actual_end.map_or(0, |date| i128::from(date.day()));
    let days = i128::from(start.num_days_in_month());
    rows.into_iter()
        .map(|(id, category_id, limit)| {
            let spent = spending.get(&category_id).copied().unwrap_or_default();
            let percent = percentage_tenths(spent, limit)?;
            let projected = if elapsed_days == 0 {
                0
            } else {
                round_div_even(
                    percent
                        .checked_mul(days)
                        .ok_or(DashboardMetricsError::Overflow)?,
                    elapsed_days,
                )?
            };
            let pace = if projected < 900 {
                "low"
            } else if projected > 1100 {
                "high"
            } else {
                "normal"
            };
            let category = categories
                .get(&category_id)
                .cloned()
                .ok_or(rusqlite::Error::QueryReturnedNoRows)?;
            Ok(BudgetProgress {
                id,
                month: month.clone(),
                category,
                limit,
                spent,
                remaining: checked_sub(limit, spent)?,
                percent_tenths: i64::try_from(percent.min(1000))
                    .map_err(|_| DashboardMetricsError::Overflow)?,
                actual_percent_tenths: i64::try_from(percent)
                    .map_err(|_| DashboardMetricsError::Overflow)?,
                projected_percent_tenths: i64::try_from(projected)
                    .map_err(|_| DashboardMetricsError::Overflow)?,
                pace,
            })
        })
        .collect()
}

fn active_savings_goal(connection: &Connection) -> MetricsResult<Option<SavingsGoalConfig>> {
    let mut statement = connection.prepare(
        "SELECT CAST(percentage AS TEXT), CAST(minimum AS TEXT) FROM ledger_savingsgoal
         WHERE active = 1 ORDER BY updated_at DESC LIMIT 1",
    )?;
    let raw = statement
        .query_row([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .optional()?;
    raw.map(|(percentage, minimum)| {
        let percentage_basis_points = basis_points(&percentage)?;
        let minimum = cents_from_sqlite_text(&minimum)
            .map_err(|_| DashboardMetricsError::InvalidStoredMoney)?;
        Ok(SavingsGoalConfig {
            percentage_basis_points,
            minimum,
        })
    })
    .transpose()
}

fn goal_amount(projected_income: Cents, goal: Option<&SavingsGoalConfig>) -> MetricsResult<Cents> {
    let Some(goal) = goal else {
        return Ok(0);
    };
    let percent_amount = round_div_even(
        projected_income
            .checked_mul(i128::from(goal.percentage_basis_points))
            .ok_or(DashboardMetricsError::Overflow)?,
        10_000,
    )?;
    Ok(goal.minimum.max(percent_amount))
}

fn goal_progress(net_savings: Cents, goal: Cents) -> MetricsResult<i64> {
    if goal == 0 {
        return Ok(0);
    }
    let percent = if net_savings <= 0 {
        0
    } else {
        round_div_half_up(
            net_savings
                .checked_mul(100)
                .ok_or(DashboardMetricsError::Overflow)?,
            goal,
        )?
    }
    .clamp(0, 100);
    i64::try_from(percent).map_err(|_| DashboardMetricsError::Overflow)
}

fn savings_contributions(connection: &Connection, start: Date, end: Date) -> MetricsResult<Cents> {
    let mut statement = connection.prepare(
        "SELECT t.kind, CAST(t.amount AS TEXT)
         FROM ledger_transaction t JOIN ledger_account a ON a.id=t.account_id
         WHERE t.archived = 0 AND t.date BETWEEN ?1 AND ?2 AND a.kind='savings'
           AND t.kind IN ('transfer_in', 'transfer_out') AND t.transfer_group IS NOT NULL",
    )?;
    let mut rows = statement.query(params![start.to_string(), end.to_string()])?;
    let mut total = 0;
    while let Some(row) = rows.next()? {
        let SqlCents(amount) = row.get(1)?;
        total = checked_add(
            total,
            crate::ledger::signed_amount(&row.get::<_, String>(0)?, amount)?,
        )?;
    }
    Ok(total)
}

/// Twice the median of exact cents, including an even sample's middle pair.
pub(crate) fn median_half_cents(values: &mut [Cents]) -> MetricsResult<i128> {
    if values.is_empty() {
        return Ok(0);
    }
    // A movement may have years of history. Partition once and, for even
    // samples, pick the greatest value from the lower partition.
    let len = values.len();
    let (lower, median, _) = values.select_nth_unstable(len / 2);
    let left = if len.is_multiple_of(2) {
        *lower
            .iter()
            .max()
            .expect("nonempty even sample has a lower half")
    } else {
        *median
    };
    checked_add(left, *median)
}

fn cents_to_half(value: Cents) -> MetricsResult<i128> {
    value
        .checked_mul(HALF_CENT_SCALE)
        .ok_or(DashboardMetricsError::Overflow)
}

fn future_expense_half_cents(
    expense_median_half_cents: i128,
    commitments_cents: Cents,
) -> MetricsResult<i128> {
    Ok(expense_median_half_cents.max(cents_to_half(commitments_cents)?))
}

fn ratio_rate_tenths(
    numerator_half_cents: i128,
    denominator_half_cents: i128,
) -> MetricsResult<i64> {
    i64::try_from(percentage_tenths(
        numerator_half_cents,
        denominator_half_cents,
    )?)
    .map_err(|_| DashboardMetricsError::Overflow)
}

fn round_ratio_to_cents(numerator_half: i128, denominator_half: i128) -> MetricsResult<Cents> {
    Ok(round_div_even(
        numerator_half,
        denominator_half
            .checked_mul(2)
            .ok_or(DashboardMetricsError::Overflow)?,
    )?)
}

fn round_div_half_up(numerator: i128, denominator: i128) -> MetricsResult<i128> {
    let quotient = numerator
        .checked_div(denominator)
        .ok_or(DashboardMetricsError::Overflow)?;
    let remainder = (numerator % denominator).unsigned_abs();
    if remainder >= denominator.unsigned_abs() - remainder {
        checked_add(quotient, numerator.signum() * denominator.signum())
    } else {
        Ok(quotient)
    }
}

fn basis_points(raw: &str) -> MetricsResult<i64> {
    // Percentages are unsigned and do not accept SQLite's sub-cent noise.
    let raw = raw.trim();
    if !raw.as_bytes().first().is_some_and(u8::is_ascii_digit)
        || !raw
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'.')
    {
        return Err(DashboardMetricsError::InvalidStoredMoney);
    }
    let decimal = parse_normalized_decimal(raw.to_owned())
        .ok_or(DashboardMetricsError::InvalidStoredMoney)?;
    i64::try_from(decimal.exact_cents()?).map_err(|_| DashboardMetricsError::Overflow)
}

fn checked_add(left: Cents, right: Cents) -> MetricsResult<Cents> {
    left.checked_add(right)
        .ok_or(DashboardMetricsError::Overflow)
}

fn checked_sub(left: Cents, right: Cents) -> MetricsResult<Cents> {
    left.checked_sub(right)
        .ok_or(DashboardMetricsError::Overflow)
}

#[cfg(test)]
mod unit_tests {
    use super::*;

    #[test]
    fn projection_counts_each_included_part_once_and_preserves_budget_totals() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE ledger_category(id INTEGER PRIMARY KEY,name,color,parent_id,exclude_from_analytics);
             INSERT INTO ledger_category VALUES(1,'Casa','',NULL,0),(2,'Luz','',NULL,0),(3,'Privado','',NULL,1);
             CREATE TABLE ledger_transaction(id INTEGER PRIMARY KEY,kind,amount,date,created_at,account_id,archived,transfer_group,category_id,refund_for_id,recurring_occurrence_id);
             CREATE TABLE ledger_transactionallocation(id INTEGER PRIMARY KEY,transaction_id,category_id,amount,position);
             WITH RECURSIVE m(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM m WHERE i<6)
             INSERT INTO ledger_transaction
             SELECT i,'expense',CASE WHEN i=6 THEN 145 ELSE 25 END,date('2025-12-01','+'||i||' months'),'',1,0,NULL,NULL,NULL,NULL FROM m;
             INSERT INTO ledger_transactionallocation(transaction_id,category_id,amount,position)
             SELECT id,1,CASE WHEN id=6 THEN 40 ELSE 10 END,0 FROM ledger_transaction UNION ALL
             SELECT id,2,5,1 FROM ledger_transaction UNION ALL
             SELECT id,3,CASE WHEN id=6 THEN 100 ELSE 10 END,2 FROM ledger_transaction;"
        ).unwrap();
        let start = date("2026-06-01").unwrap();
        let window = Window::new(start, date("2026-06-15").unwrap());
        let data = load_ledger_data(&db, window.history_start(), window.end).unwrap();
        let projection = build_projection(&data, window, &Schedule::default()).unwrap();
        assert_eq!(projection.actual_expense, 4500);
        let [item] = projection.category_watchlist.as_slice() else {
            panic!("only Casa should rise")
        };
        assert_eq!(item.category_id, Some(1));
        assert_eq!(item.baseline_half_cents, 2000);
        assert_eq!(item.projected_numerator_cents, 4000 * 30);
        assert_eq!(item.projected_denominator_days, 15);
        let budgets = category_amounts(&data, start, window.end, DASHBOARD_BASIS).unwrap();
        assert_eq!(budgets[&Some(3)], 10000);
    }

    #[test]
    fn malformed_months_fail_before_reading_the_ledger() {
        let db = Connection::open_in_memory().unwrap();
        for month in [
            "0000-01", "-001-01", "+001-01", "2025-+1", "2025-1", "2025-13",
        ] {
            assert!(
                matches!(
                    dashboard_metrics(&db, Some(month), "2026-06-15"),
                    Err(DashboardMetricsError::InvalidDate)
                ),
                "{month}"
            );
        }
    }

    #[test]
    fn watchlist_rejects_an_overflowing_threshold() {
        let current = CategoryTotal {
            category_id: Some(1),
            label: "Casa".into(),
            amount: 100,
        };
        let historical = HistoricalMonth {
            metrics: PeriodMetrics::default(),
            categories: HashMap::from([("Casa".into(), i128::MAX / (2 * 15 * 3) + 1)]),
        };
        assert!(matches!(
            build_watchlist(&[current], &[historical], 15, 30),
            Err(DashboardMetricsError::Overflow)
        ));
    }

    #[test]
    fn exact_storage_and_medians_fail_closed_before_presentation() {
        assert_eq!(basis_points(" 12.340 ").unwrap(), 1234);
        for raw in [".5", "-1", "+1", "99.001", "1e2", "1.2.3", ""] {
            assert!(matches!(
                basis_points(raw),
                Err(DashboardMetricsError::InvalidStoredMoney)
            ));
        }
        assert_eq!(median_half_cents(&mut [4, 1, 2, 3]).unwrap(), 5);
        assert_eq!(median_half_cents(&mut [4, -10, -5, -2, 9]).unwrap(), -4);
        assert_eq!(median_half_cents(&mut [12, 12, 4, 20]).unwrap(), 24);
        assert!(matches!(
            median_half_cents(&mut [i128::MAX]),
            Err(DashboardMetricsError::Overflow)
        ));
        assert!(matches!(
            round_div_half_up(i128::MIN, -1),
            Err(DashboardMetricsError::Overflow)
        ));
    }

    #[test]
    fn rounds_ratios_like_decimal_half_even_and_half_up_goal_progress() {
        assert_eq!(round_div_even(5, 2).unwrap(), 2);
        assert_eq!(round_div_even(7, 2).unwrap(), 4);
        assert_eq!(round_div_even(-5, 2).unwrap(), -2);
        assert_eq!(round_div_half_up(125, 100).unwrap(), 1);
        assert_eq!(round_div_half_up(150, 100).unwrap(), 2);
    }

    #[test]
    fn future_expense_compares_half_cent_median_with_whole_cent_commitments() {
        assert_eq!(future_expense_half_cents(237_010, 1_000).unwrap(), 237_010);
        assert_eq!(future_expense_half_cents(201, 12_345).unwrap(), 24_690);
        assert_eq!(future_expense_half_cents(24_691, 12_345).unwrap(), 24_691);
    }

    #[test]
    fn savings_counts_only_booked_linked_sides_on_savings_accounts_in_the_period() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE ledger_account(id INTEGER PRIMARY KEY,kind TEXT);
             INSERT INTO ledger_account VALUES(1,'checking'),(2,'savings'),(3,'savings');
             CREATE TABLE ledger_transaction(date TEXT, kind TEXT, account_id INTEGER, amount TEXT, transfer_group TEXT, archived INTEGER);
             INSERT INTO ledger_transaction VALUES
              ('2024-02-01','transfer_out',1,'10.01','deposit',0),
              ('2024-02-01','transfer_in',2,'10.01','deposit',0),
              ('2024-02-02','transfer_out',2,'5.00','internal',0),
              ('2024-02-02','transfer_in',3,'5.00','internal',0),
              ('2024-02-29','transfer_out',3,'2.02','withdraw',0),
              ('2024-02-29','transfer_in',1,'2.02','withdraw',0),
              ('2024-02-10','transfer_in',2,'invalid',NULL,0),
              ('2024-02-10','transfer_in',2,'invalid','archived',1),
              ('2024-02-10','transfer_in',1,'invalid','unrelated',0),
              ('2024-03-01','transfer_in',2,'invalid','future',0);"
        ).unwrap();
        assert_eq!(
            savings_contributions(
                &db,
                date("2024-02-01").unwrap(),
                date("2024-02-29").unwrap()
            )
            .unwrap(),
            799
        );
    }

    #[test]
    fn dates_clamp_month_end_for_recurring_rules() {
        let start = date("2024-02-01").unwrap();
        let end = date("2024-02-29").unwrap();
        assert_eq!(
            crate::recurrence_schedule::occurrence_dates(
                date("2024-01-31").unwrap(),
                None,
                "monthly",
                31,
                start,
                end
            ),
            vec![date("2024-02-29").unwrap()]
        );
    }

    #[test]
    fn projections_apply_status_and_amount_overrides_but_only_calendar_needs_accounts() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE ledger_recurringrule(id INTEGER PRIMARY KEY, active, kind, amount,
             start_date, end_date, frequency, day_of_month, name, account_id);
            CREATE TABLE ledger_recurringoccurrence(rule_id, due_date, status, amount);
            CREATE TABLE ledger_account(id INTEGER PRIMARY KEY,name);
            INSERT INTO ledger_account VALUES(1,'Cuenta');
            INSERT INTO ledger_recurringrule VALUES
              (1,1,'expense',10,'2023-01-31',NULL,'monthly',31,'Mes',1),
              (2,1,'income',20,'2023-02-14',NULL,'yearly',14,'Ingreso',1),
              (3,1,'expense',30,'2023-01-10',NULL,'monthly',10,'Otro',99),
              (4,0,'expense',40,'2023-01-04',NULL,'monthly',4,'Inactiva',1),
              (5,1,'expense',50,'2023-01-20',NULL,'monthly',20,'Omitida',1),
              (6,1,'expense',60,'2023-01-21',NULL,'monthly',21,'Pagada',1),
              (7,1,'income',7,'2023-01-31',NULL,'monthly',31,'Otro ingreso',1);
            INSERT INTO ledger_recurringoccurrence VALUES
              (1,'2024-01-31','pending',9),(4,'2024-01-04','pending',40),
              (1,'2024-02-29','pending',6.25),(2,'2024-02-14','pending',15.01),
              (5,'2024-02-20','skipped',50),(6,'2024-02-21','confirmed',60);",
        )
        .unwrap();
        let start = date("2024-02-01").unwrap();
        let end = date("2024-02-29").unwrap();
        let schedule = pending_schedule(&db, start, None).unwrap();
        assert_eq!(
            (schedule.commitments, schedule.expected_income),
            (3625, 2201)
        );
        let combined = pending_schedule(&db, start, date("2024-02-15")).unwrap();
        assert_eq!(
            (combined.commitments, combined.expected_income),
            (schedule.commitments, schedule.expected_income)
        );
        let summary = dashboard_recurring_summary(&db, "2024-02-15").unwrap();
        assert_eq!(combined.summary, summary);
        assert_eq!(summary.overdue_count, 3);
        let next = summary.next.unwrap();
        assert_eq!(
            (next.rule_id, next.date.as_str(), next.amount),
            (1, "2024-02-29", 625)
        );
        let calendar = crate::recurrence_schedule::pending_occurrences(&db, start, end).unwrap();
        let projected: Vec<_> = calendar
            .into_iter()
            .map(|item| (item.rule_id, item.amount_cents))
            .collect();
        assert_eq!(projected, [(2, 1501), (1, 625), (7, 700)]);
        db.execute_batch(
            "UPDATE ledger_recurringoccurrence SET amount='malformado' WHERE due_date='2024-01-31'",
        )
        .unwrap();
        assert!(dashboard_recurring_summary(&db, "2024-02-15").is_err());
        let schedule = pending_schedule(&db, start, None).unwrap();
        assert_eq!(
            (schedule.commitments, schedule.expected_income),
            (3625, 2201)
        );
    }
}
