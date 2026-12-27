//! Inicio reads and monthly snapshots. Authentication, CSRF and HTTP live in the server.
mod format;
mod overview;
mod preferences;
pub mod reporting;
mod review;
mod signals;
mod widgets;

pub use format::{format_timestamp, timestamps};
pub use overview::live_overview;
pub use preferences::{
    DEFAULT_WIDGET_ORDER, DashboardPreferences, DashboardSnapshotPayload, DashboardSnapshotWrite,
    MonthlyDashboardSnapshot, get_preferences, get_snapshot, reset_preferences, save_snapshot,
    update_preferences,
};
pub use review::{
    DashboardActivationSummary, DashboardReviewSummary, DashboardReviewTask, activation_summary,
    review_queue, review_summary,
};

use crate::dashboard_metrics::{self, DashboardMetricsError, Overview};
use crate::ledger::transaction_summary::recent_transactions;
use crate::ledger::{
    accounts::{AccountCatalog, AccountError},
    category_summary::{CategoryList, CategorySummary, ParentName},
    read_snapshot,
};
use crate::subscriptions::{PendingSubscription, pending_subscriptions};
use chrono::{DateTime, NaiveDate, Utc};
use rusqlite::Connection;
use serde_json::{Value, json};

#[derive(Debug)]
pub enum DashboardError {
    Database(rusqlite::Error),
    Metrics(DashboardMetricsError),
    Accounts(AccountError),
    Recurring(rusqlite::Error),
    Allocation(crate::ledger::transactions::TransactionAllocationError),
    Internal(String),
    Invalid(String),
    InvalidStoredMoney,
    Serialization(serde_json::Error),
}

impl std::fmt::Display for DashboardError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Database(error) | Self::Recurring(error) => error.fmt(formatter),
            Self::Metrics(error) => error.fmt(formatter),
            Self::Accounts(error) => error.fmt(formatter),
            Self::Allocation(error) => error.fmt(formatter),
            Self::Internal(message) | Self::Invalid(message) => formatter.write_str(message),
            Self::InvalidStoredMoney => formatter.write_str("stored money is not exact cents"),
            Self::Serialization(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for DashboardError {}

impl From<rusqlite::Error> for DashboardError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}

impl From<crate::ledger::transactions::TransactionAllocationError> for DashboardError {
    fn from(error: crate::ledger::transactions::TransactionAllocationError) -> Self {
        Self::Allocation(error)
    }
}

impl From<serde_json::Error> for DashboardError {
    fn from(error: serde_json::Error) -> Self {
        Self::Serialization(error)
    }
}

impl From<DashboardMetricsError> for DashboardError {
    fn from(error: DashboardMetricsError) -> Self {
        Self::Metrics(error)
    }
}

struct Panel {
    overview: Overview,
    review: review::Review,
    catalog: AccountCatalog,
    subscriptions: Vec<PendingSubscription>,
}

impl Panel {
    fn load(
        db: &Connection,
        today: NaiveDate,
        now_db: &str,
        banking_configured: bool,
        include_overview: bool,
    ) -> Result<Self, DashboardError> {
        let catalog = match AccountCatalog::load(db, &format_timestamp, include_overview) {
            Ok(catalog) => catalog,
            Err(error) => {
                // Metrics errors take precedence over a catalog failure.
                dashboard_metrics::dashboard_metrics(db, None, &today.to_string())?;
                return Err(DashboardError::Accounts(error));
            }
        };
        // Subscription references may include inactive accounts. Only active
        // balances contribute to the total or appear in the account widget.
        let total = catalog.active().try_fold(0i128, |sum, row| {
            sum.checked_add(row.balance)
                .ok_or(DashboardMetricsError::Overflow)
        })?;
        let overview = dashboard_metrics::overview(db, today, total)?;
        let review = review::load(db, now_db, banking_configured, format_timestamp)?;
        let subscriptions = pending_subscriptions(db, today)?;
        Ok(Self {
            overview,
            review,
            catalog,
            subscriptions,
        })
    }

    fn payload(
        &self,
        db: &Connection,
        categories: &[CategorySummary],
        include_overview: bool,
    ) -> Result<Value, DashboardError> {
        let metrics = &self.overview.metrics;
        let mut body = json!({ "accounts": self.catalog.active().map(|row| &row.payload).collect::<Vec<_>>() });
        body["metrics"] = metrics.api_metrics_json();
        body["budget_items"] = Value::Array(metrics.budget_items_json());
        body["review"] = self.review.api_json()?;
        let next = self
            .overview
            .recurring
            .next
            .as_ref()
            .map(|item| reporting::recurring_payload(db, item, include_overview))
            .transpose()
            .map_err(DashboardError::Recurring)?;
        let subscriptions =
            reporting::displayed_subscriptions(db, &self.subscriptions, &self.catalog, categories)?;
        body["dashboard"] = self.widgets(next, subscriptions)?;
        Ok(body)
    }
}

/// Read the complete panel from a single version of the ledger. The caller
/// supplies the instant and adds its session's CSRF token to the response.
pub fn bootstrap(
    db: &Connection,
    user_id: Option<i64>,
    now: DateTime<Utc>,
    banking_configured: bool,
) -> Result<Value, DashboardError> {
    bootstrap_with_overview(db, user_id, now, banking_configured, false)
}

/// The interactive overview uses the same snapshot for its totals, account
/// counts, available actions and the link to the current reporting period.
pub fn bootstrap_with_overview(
    db: &Connection,
    user_id: Option<i64>,
    now: DateTime<Utc>,
    banking_configured: bool,
    include_overview: bool,
) -> Result<Value, DashboardError> {
    let _snapshot = read_snapshot(db)?;
    let today = crate::ledger::calendar::madrid_date(now);
    let mut panel = Panel::load(
        db,
        today,
        &format::db_timestamp(now),
        banking_configured,
        include_overview,
    )?;
    panel.select_budgets();
    let categories = CategoryList::Active(ParentName::RequireLinked).load(db)?;
    let mut payload = panel.payload(db, &categories, include_overview)?;
    let pending = crate::subscriptions::plan_pending_count(
        db,
        today,
        &panel.subscriptions,
        |account, category| {
            panel.catalog.active().any(|row| row.id == account)
                && categories.iter().any(|row| row.id == category)
        },
    )?;
    payload["dashboard"]["pending_subscription_count"] = json!(pending);
    if include_overview {
        // Only the account directory shows inactive entries. Selectors, totals
        // and saved dashboard snapshots keep their active-only contract.
        payload["inactive_accounts"] = Value::Array(
            panel
                .catalog
                .accounts
                .into_iter()
                .filter(|account| !account.active)
                .map(|account| account.payload)
                .collect(),
        );
        payload["monthly_report"] = json!({
            "period": "custom",
            "basis": dashboard_metrics::DASHBOARD_BASIS,
            "date_from": panel.overview.metrics.start,
            "date_to": today.to_string(),
        });
    }
    payload["categories"] = Value::Array(
        categories
            .iter()
            .map(|c| c.api_json(&format_timestamp))
            .collect(),
    );
    payload["signals"] = Value::Array(signals::attention_signals(
        db,
        today,
        &panel.overview,
        &panel.subscriptions,
    )?);
    payload["connections"] = Value::Array(
        panel
            .catalog
            .connections
            .into_iter()
            .map(|row| row.payload)
            .collect(),
    );
    payload["preferences"] = serde_json::to_value(get_preferences(db, user_id, format_timestamp)?)?;
    let (tasks, activation) = panel.review.queue_and_activation(db, &today.to_string())?;
    payload["review_queue"] = serde_json::to_value(tasks)?;
    payload["activation"] = serde_json::to_value(activation)?;
    payload["recent"] = Value::Array(
        recent_transactions(db, None, &format_timestamp)
            .map_err(|error| DashboardError::Internal(error.to_string()))?,
    );
    Ok(payload)
}

pub fn current_month(now: DateTime<Utc>) -> String {
    crate::ledger::calendar::madrid_date(now)
        .format("%Y-%m")
        .to_string()
}

/// The capture month, local date, saved timestamp and returned timestamp share
/// one clock reading. The ledger reads and payload upsert share one write lock.
pub fn capture_snapshot(
    db: &mut Connection,
    user_id: Option<i64>,
    now: DateTime<Utc>,
) -> Result<DashboardSnapshotWrite, DashboardError> {
    let (now_db, now_api) = timestamps(now);
    let month = current_month(now);
    let today = crate::ledger::calendar::madrid_date(now);
    preferences::write_snapshot(db, user_id, &month, &now_db, &now_api, |tx| {
        let panel = Panel::load(tx, today, &now_db, false, false)?;
        let mut payload = panel.payload(tx, &[], false)?;
        payload["month"] = Value::String(month.clone());
        if let Some(review) = payload["review"].as_object_mut() {
            review.remove("has_banking_configured");
        }
        Ok(payload)
    })
}

#[cfg(test)]
mod tests;
