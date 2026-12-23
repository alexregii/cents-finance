//! Data shared by the provider, sync coordinator and page importer.
use chrono::NaiveDate;
use serde_json::Value;

/// A client is injected so the sync algorithm is deterministic and can be run
/// against a loopback-only fake provider in tests.
pub trait BankApi {
    fn balances(&mut self, remote_uid: &str) -> Result<Value, BankApiError>;
    fn transactions(
        &mut self,
        remote_uid: &str,
        date_from: &str,
        continuation_key: Option<&str>,
    ) -> Result<Value, BankApiError>;
}

#[derive(Debug, Clone)]
pub struct BankApiError {
    pub status: Option<u16>,
    pub clock_skew: bool,
    pub retry_after_secs: Option<u64>,
}

impl BankApiError {
    pub fn transport() -> Self {
        Self {
            status: None,
            clock_skew: false,
            retry_after_secs: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncReport {
    pub run_id: i64,
    pub status: &'static str,
    pub imported_count: i64,
    pub pending_count: i64,
    pub error: String,
}

pub(super) struct BankAccount {
    pub(super) id: i64,
    pub(super) account_id: i64,
    pub(super) remote_uid: String,
    pub(super) currency: String,
    pub(super) last_transaction_date: Option<NaiveDate>,
}

#[derive(Debug)]
pub(super) enum Failure {
    Invalid,
    Message(String),
    Provider(BankApiError),
}

impl From<rusqlite::Error> for Failure {
    fn from(_: rusqlite::Error) -> Self {
        Self::Invalid
    }
}

impl From<BankApiError> for Failure {
    fn from(error: BankApiError) -> Self {
        Self::Provider(error)
    }
}
