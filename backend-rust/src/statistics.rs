//! Native SQLite statistics API. HTTP adapters can pass an analysis source backed by
//! the shared financial read model; the default source reads real transaction rows.

mod analysis;
mod coverage;
pub mod http;
mod links;
mod report;
pub(crate) use report::month_snapshot;

use crate::ledger::cents_from_sqlite_text;
use rusqlite::Connection;
use serde_json::{Value, json};
use std::fmt::{Display, Formatter};

use crate::ledger::calendar::{complete_date, month_end, month_start};
pub use StatisticsAnalysisSource as AnalysisSource;
pub use chrono::NaiveDate as Date;
use chrono::{Datelike, Months};

fn selected_month(year: i32, month: u32) -> Result<Date, StatisticsError> {
    Date::from_ymd_opt(year, month, 1)
        .filter(|_| (1..=9999).contains(&year))
        .ok_or_else(|| StatisticsError::new("Mes no válido."))
}

pub trait StatisticsAnalysisSource {
    fn read_analysis(
        &self,
        connection: &Connection,
        start: &str,
        end: &str,
        basis: &str,
    ) -> Result<Option<Value>, StatisticsError>;
}
pub struct MovementAnalysisSource;
impl StatisticsAnalysisSource for MovementAnalysisSource {
    fn read_analysis(
        &self,
        _: &Connection,
        _: &str,
        _: &str,
        _: &str,
    ) -> Result<Option<Value>, StatisticsError> {
        Ok(None)
    }
}

const ALLOWED_PERIODS: &[&str] = &["3", "6", "12", "custom"];
const ALLOWED_BASES: &[&str] = &["analytics", "all"];
const MAX_REPORT_MONTHS: u32 = 120;

#[derive(Clone, Debug, Default)]
pub struct StatisticsRequest<'a> {
    pub period: Option<&'a str>,
    pub basis: Option<&'a str>,
    pub date_from: Option<&'a str>,
    pub date_to: Option<&'a str>,
}

#[derive(Clone, Copy, Debug)]
pub struct StatisticsClock<'a> {
    /// Django timezone.localdate() supplied by the eventual HTTP adapter.
    pub today: &'a str,
    /// Django timezone.now() supplied by the eventual HTTP adapter.
    pub now: &'a str,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum StatisticsError {
    Invalid(String),
    Busy,
    Internal(String),
}

impl StatisticsError {
    pub fn new(message: impl Into<String>) -> Self {
        Self::Invalid(message.into())
    }

    pub(super) fn internal(message: impl Into<String>) -> Self {
        Self::Internal(message.into())
    }

    pub fn message(&self) -> &str {
        match self {
            Self::Invalid(message) | Self::Internal(message) => message,
            Self::Busy => "Base de datos ocupada.",
        }
    }
}

impl Display for StatisticsError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for StatisticsError {}

impl From<rusqlite::Error> for StatisticsError {
    fn from(error: rusqlite::Error) -> Self {
        if crate::ledger::is_contention(&error) {
            Self::Busy
        } else {
            Self::internal(error.to_string())
        }
    }
}
impl From<crate::ledger::transactions::TransactionAllocationError> for StatisticsError {
    fn from(error: crate::ledger::transactions::TransactionAllocationError) -> Self {
        Self::internal(error.to_string())
    }
}

pub fn api_statistics(
    connection: &Connection,
    request: &StatisticsRequest<'_>,
    clock: StatisticsClock<'_>,
) -> Result<Value, StatisticsError> {
    api_statistics_with_source(connection, request, clock, &MovementAnalysisSource)
}

/// Return the exact period totals used by the report, as numeric currency amounts.
/// This is the native equivalent of the summary from the Django period analysis.
pub fn statistics_period_summary(
    connection: &Connection,
    start: &str,
    end: &str,
    basis: &str,
) -> Result<Value, StatisticsError> {
    statistics_period_summary_with_source(connection, start, end, basis, &MovementAnalysisSource)
}

pub fn statistics_period_summary_with_source(
    connection: &Connection,
    start: &str,
    end: &str,
    basis: &str,
    source: &dyn AnalysisSource,
) -> Result<Value, StatisticsError> {
    let _snapshot = crate::ledger::read_snapshot(connection)?;
    validate_basis(basis)?;
    let start =
        complete_date(start).ok_or_else(|| StatisticsError::new("Indica dos fechas completas."))?;
    let end =
        complete_date(end).ok_or_else(|| StatisticsError::new("Indica dos fechas completas."))?;
    if start > end {
        return Err(StatisticsError::new(
            "La fecha inicial no puede ser posterior a la final.",
        ));
    }
    let analysis = analysis::analysis_for_period(connection, start, end, basis, source)?;
    Ok(json!({
        "income": money_number(analysis.summary.income),
        "net_expense": money_number(analysis.summary.net_expense),
        "refunds_applied": money_number(analysis.summary.refunds_applied),
    }))
}

pub fn api_statistics_with_source(
    connection: &Connection,
    request: &StatisticsRequest<'_>,
    clock: StatisticsClock<'_>,
    source: &dyn AnalysisSource,
) -> Result<Value, StatisticsError> {
    period_report(connection, request, clock, source, false)
}

fn period_report(
    connection: &Connection,
    request: &StatisticsRequest<'_>,
    clock: StatisticsClock<'_>,
    source: &dyn AnalysisSource,
    include_income: bool,
) -> Result<Value, StatisticsError> {
    let _snapshot = crate::ledger::read_snapshot(connection)?;
    let period = request.period.unwrap_or("12");
    let basis = request.basis.unwrap_or("analytics");
    if !ALLOWED_PERIODS.contains(&period) {
        return Err(StatisticsError::new(
            "El periodo debe ser 3, 6, 12 o custom.",
        ));
    }
    validate_basis(basis)?;
    let today = complete_date(clock.today)
        .ok_or_else(|| StatisticsError::new("Indica una fecha completa."))?;
    let (start, end) = if period == "custom" {
        let start = complete_date(request.date_from.unwrap_or_default());
        let end = complete_date(request.date_to.unwrap_or_default());
        let (Some(start), Some(end)) = (start, end) else {
            return Err(StatisticsError::new(
                "Indica dos fechas completas para el rango personalizado.",
            ));
        };
        validate_statistics_range(start, end, today)?;
        (start, end)
    } else {
        let months = period.parse::<u32>().unwrap_or(12);
        let start = month_start(today)
            .checked_sub_months(Months::new(months - 1))
            .filter(|date| date.year() > 0)
            .ok_or_else(|| {
                StatisticsError::new("No existe un periodo anterior comparable para esas fechas.")
            })?;
        (start, today)
    };
    let mut payload =
        report::statistics_report(connection, start, end, basis, source, include_income)?;
    payload["scope"]["period"] = json!(period);
    payload["coverage"] = coverage::statistics_coverage(connection, start, end, clock)?;
    links::add_statistics_links(&mut payload);
    Ok(payload)
}

pub fn api_statistics_month(
    connection: &Connection,
    year: i32,
    month: u32,
    request: &StatisticsRequest<'_>,
    clock: StatisticsClock<'_>,
) -> Result<Value, StatisticsError> {
    api_statistics_month_with_source(
        connection,
        year,
        month,
        request,
        clock,
        &MovementAnalysisSource,
    )
}

pub fn api_statistics_month_with_source(
    connection: &Connection,
    year: i32,
    month: u32,
    request: &StatisticsRequest<'_>,
    clock: StatisticsClock<'_>,
    source: &dyn AnalysisSource,
) -> Result<Value, StatisticsError> {
    let _snapshot = crate::ledger::read_snapshot(connection)?;
    let basis = request.basis.unwrap_or("analytics");
    validate_basis(basis)?;
    let today = complete_date(clock.today)
        .ok_or_else(|| StatisticsError::new("Indica una fecha completa."))?;
    let (active_start, active_end) = if request.date_from.unwrap_or_default().is_empty()
        && request.date_to.unwrap_or_default().is_empty()
    {
        let selected_month = selected_month(year, month)?;
        if selected_month > today {
            return Err(StatisticsError::new(
                "El mes no puede ser posterior al actual.",
            ));
        }
        (selected_month, month_end(selected_month).min(today))
    } else {
        let start = complete_date(request.date_from.unwrap_or_default());
        let end = complete_date(request.date_to.unwrap_or_default());
        let (Some(start), Some(end)) = (start, end) else {
            return Err(StatisticsError::new(
                "Indica dos fechas completas para el periodo activo.",
            ));
        };
        validate_statistics_range(start, end, today)?;
        (start, end)
    };
    validate_statistics_range(active_start, active_end, today)?;
    let mut payload = report::statistics_month_report(
        connection,
        year,
        month,
        active_start,
        active_end,
        basis,
        source,
    )?;
    links::add_statistics_links(&mut payload);
    Ok(payload)
}

fn validate_basis(basis: &str) -> Result<(), StatisticsError> {
    if !ALLOWED_BASES.contains(&basis) {
        return Err(StatisticsError::new("La base debe ser analytics o all."));
    }
    Ok(())
}

pub(super) fn validate_statistics_range(
    start: Date,
    end: Date,
    today: Date,
) -> Result<(), StatisticsError> {
    if start > end {
        return Err(StatisticsError::new(
            "La fecha inicial no puede ser posterior a la final.",
        ));
    }
    if end > today {
        return Err(StatisticsError::new(
            "La fecha final no puede ser posterior a hoy.",
        ));
    }
    let first_disallowed_month = month_start(start)
        .checked_add_months(Months::new(MAX_REPORT_MONTHS))
        .filter(|date| date.year() <= 9999)
        .ok_or_else(|| StatisticsError::new("El periodo no puede superar 120 meses naturales."))?;
    if end >= first_disallowed_month {
        return Err(StatisticsError::new(
            "El periodo no puede superar 120 meses naturales.",
        ));
    }
    let duration = (end - start).num_days();
    if i64::from(start.num_days_from_ce()) - 1 <= duration {
        return Err(StatisticsError::new(
            "No existe un periodo anterior comparable para esas fechas.",
        ));
    }
    Ok(())
}

pub(super) fn money_value(value: &Value) -> Result<i128, StatisticsError> {
    let raw = value
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| value.to_string());
    cents_from_sqlite_text(&raw).map_err(|error| StatisticsError::internal(error.to_string()))
}

pub(super) use crate::ledger::{money_json as money_number, percent_number, percent_text};
