//! Provider-neutral implementation of Django's received-transaction sync loop.
//! The caller owns provider configuration and the SQLite connection.

mod closes;
mod import;
pub(super) mod model;
mod money;
use model::{BankAccount, BankApi, BankApiError, Failure, SyncReport};

use crate::{FailureDisposition, QueueError, finish_sync_failure, finish_sync_success};
use chrono::{Days, NaiveDate, Utc};
use closes::update_daily_closes;
use import::AccountImport;
use money::decimal_text;
use rusqlite::{Connection, Transaction, TransactionBehavior, named_params};
use serde_json::Value;
use std::collections::HashSet;

pub const PAGINATION_ERROR: &str =
    "El banco devolvió una paginación inválida. Inténtalo de nuevo más tarde.";
pub const MISSING_TRANSACTIONS_ERROR: &str =
    "El banco devolvió una página de movimientos incompleta o inválida.";
pub const INVALID_TRANSACTION_ERROR: &str =
    "No se pudo sincronizar con el banco. Inténtalo de nuevo.";
pub const MAX_PAGES: usize = 100;

/// Process an already-claimed (`running`) queue row. Every received page is
/// validated and committed atomically, guarded by the run and connection state.
pub fn sync_claimed_run(
    db: &mut Connection,
    run_id: i64,
    api: &mut impl BankApi,
    today: NaiveDate,
) -> Result<SyncReport, QueueError> {
    let mut report = SyncReport {
        run_id,
        status: "failed",
        imported_count: 0,
        pending_count: 0,
        error: crate::CANCELLED_ERROR.into(),
    };
    let Some(connection) = crate::running_connection(db, run_id)? else {
        return Ok(report);
    };
    let result = if connection.authorized {
        let claim = ClaimedRun {
            run_id,
            connection_id: connection.id,
        };
        claim.sync_accounts(db, api, today)
    } else {
        Err(Failure::Message(crate::UNAVAILABLE_ERROR.into()))
    };
    match result {
        Ok(Completion::Saved {
            imported_count,
            pending_count,
        }) => {
            return Ok(SyncReport {
                run_id,
                status: "completed",
                imported_count,
                pending_count,
                error: String::new(),
            });
        }
        Ok(Completion::LostClaim { pending_count }) => report.pending_count = pending_count,
        Err(failure) => {
            let now = Utc::now();
            let (message, disposition) = failure.reason(db, connection.id, now);
            finish_sync_failure(
                db,
                run_id,
                &message,
                disposition,
                &now.format(crate::TIMESTAMP_FORMAT).to_string(),
            )?;
            report.error = message;
        }
    }
    // A disconnect or another worker may have finished the run first.
    if let Some(run) = crate::get_sync_run(db, run_id)? {
        match run.status.as_str() {
            "completed" => report.status = "completed",
            "failed" => {}
            _ => return Ok(report),
        }
        report.imported_count = run.imported_count;
        report.pending_count = run.pending_count;
        report.error = run.error;
    }
    Ok(report)
}

impl Failure {
    fn reason(
        self,
        db: &Connection,
        connection_id: i64,
        now: chrono::DateTime<Utc>,
    ) -> (String, FailureDisposition) {
        use FailureDisposition::{KeepAuthorized, NeedsReconnect};
        match self {
            Self::Message(message) => (message, KeepAuthorized),
            Self::Provider(BankApiError {
                status: Some(429),
                retry_after_secs,
                ..
            }) => (
                crate::rate_limit_message(db, connection_id, retry_after_secs, now),
                KeepAuthorized,
            ),
            Self::Provider(BankApiError {
                status: Some(status),
                clock_skew,
                ..
            }) => match status {
                _ if clock_skew => (crate::BANK_CLOCK_ERROR.into(), KeepAuthorized),
                _ => {
                    let disposition = if matches!(status, 401 | 403 | 404) {
                        NeedsReconnect
                    } else {
                        KeepAuthorized
                    };
                    (
                        format!("No se pudo sincronizar con el banco (HTTP {status})."),
                        disposition,
                    )
                }
            },
            _ => (INVALID_TRANSACTION_ERROR.into(), KeepAuthorized),
        }
    }
}

fn pending_count(db: &Connection, connection_id: i64) -> rusqlite::Result<i64> {
    db.query_row(
        "SELECT COUNT(*) FROM ledger_banktransaction t
         JOIN ledger_bankaccount a ON a.id=t.bank_account_id
         WHERE a.connection_id=?1 AND t.status='pending'",
        [connection_id],
        |r| r.get(0),
    )
}

fn load_accounts(db: &Connection, connection_id: i64) -> rusqlite::Result<Vec<BankAccount>> {
    let mut statement = db.prepare(
        "SELECT ba.id, ba.account_id, ba.remote_uid, ba.currency, ba.last_transaction_date
         FROM ledger_bankaccount ba JOIN ledger_account a ON a.id=ba.account_id
         WHERE ba.connection_id=?1 AND a.active=1 ORDER BY ba.display_name, ba.id",
    )?;
    statement
        .query_map([connection_id], |row| {
            let last: Option<String> = row.get(4)?;
            Ok(BankAccount {
                id: row.get(0)?,
                account_id: row.get(1)?,
                remote_uid: row.get(2)?,
                currency: row.get(3)?,
                last_transaction_date: last
                    .and_then(|s| NaiveDate::parse_from_str(&s, "%Y-%m-%d").ok()),
            })
        })?
        .collect()
}

struct ClaimedRun {
    run_id: i64,
    connection_id: i64,
}

enum Completion {
    Saved {
        imported_count: i64,
        pending_count: i64,
    },
    LostClaim {
        pending_count: i64,
    },
}

impl ClaimedRun {
    fn sync_accounts(
        &self,
        db: &mut Connection,
        api: &mut impl BankApi,
        today: NaiveDate,
    ) -> Result<Completion, Failure> {
        let initial = pending_count(db, self.connection_id)?;
        let mut conflict = None;
        for account in load_accounts(db, self.connection_id)? {
            let issue = self.sync_account(db, api, &account, today)?;
            conflict = conflict.or(issue);
        }
        if let Some(reason) = conflict {
            return Err(Failure::Message(reason.into()));
        }
        let pending_count = pending_count(db, self.connection_id)?;
        let imported_count = (pending_count - initial).max(0);
        let saved = finish_sync_success(
            db,
            self.run_id,
            imported_count,
            pending_count,
            &crate::sqlite_now(),
        )
        .map_err(|_| Failure::Invalid)?;
        if saved {
            Ok(Completion::Saved {
                imported_count,
                pending_count,
            })
        } else {
            Ok(Completion::LostClaim { pending_count })
        }
    }

    fn sync_account(
        &self,
        db: &mut Connection,
        api: &mut impl BankApi,
        account: &BankAccount,
        today: NaiveDate,
    ) -> Result<Option<&'static str>, Failure> {
        self.sync_balance(db, api, account)?;

        let date_from = match account.last_transaction_date {
            Some(last) => last.checked_sub_days(Days::new(7)),
            None => today.checked_sub_days(Days::new(90)),
        }
        .ok_or(Failure::Invalid)?;
        let import = self.import_pages(db, api, account, date_from)?;

        // Keep committed, unambiguous rows but retry this window before certifying closes.
        if import.conflict.is_some() {
            return Ok(import.conflict);
        }

        // Deferred identities and the account checkpoint must commit together.
        self.write(db, |tx| {
            let entries = import.finish(tx)?;
            let previous: String = tx.query_row(
                "SELECT verified_daily_closes FROM ledger_bankaccount WHERE id=?1",
                [account.id],
                |r| r.get(0),
            )?;
            let previous = serde_json::from_str(&previous).unwrap_or_default();
            let before = today.min(Utc::now().date_naive());
            let closes = update_daily_closes(&previous, &entries, date_from, before);
            crate::update_one(
                tx,
                "UPDATE ledger_bankaccount SET last_transaction_date=:today, verified_daily_closes=:closes
                 WHERE id=:account AND connection_id=:connection",
                named_params! {
                    ":today": today.to_string(),
                    ":closes": closes.to_string(),
                    ":account": account.id,
                    ":connection": self.connection_id,
                },
            )?;
            Ok(())
        })?;
        Ok(None)
    }

    fn sync_balance(
        &self,
        db: &mut Connection,
        api: &mut impl BankApi,
        account: &BankAccount,
    ) -> Result<(), Failure> {
        self.ensure_active(db)?;
        let payload = api.balances(&account.remote_uid)?;
        let Some(balance) = select_balance(&payload, &account.currency) else {
            return Ok(());
        };
        self.write(db, |tx| {
            crate::update_one(
                tx,
                "UPDATE ledger_bankaccount
                 SET remote_balance=:amount, balance_updated_at=:now, remote_balance_type=:kind,
                     remote_balance_currency=:currency, remote_balance_reference_date=:date,
                     balance_provenance_updated_at=:now
                 WHERE id=:account AND connection_id=:connection",
                named_params! {
                    ":amount": balance.amount,
                    ":now": crate::sqlite_now(),
                    ":kind": balance.kind,
                    ":currency": balance.currency,
                    ":date": balance.reference_date,
                    ":account": account.id,
                    ":connection": self.connection_id,
                },
            )?;
            Ok(())
        })
    }

    fn import_pages<'a>(
        &self,
        db: &mut Connection,
        api: &mut impl BankApi,
        account: &'a BankAccount,
        date_from: NaiveDate,
    ) -> Result<AccountImport<'a>, Failure> {
        let date_from = date_from.to_string();
        let mut cursor: Option<String> = None;
        let mut seen = HashSet::new();
        let mut import = AccountImport::new(account);
        loop {
            self.ensure_active(db)?;
            let mut payload =
                api.transactions(&account.remote_uid, &date_from, cursor.as_deref())?;
            let items = payload["transactions"]
                .as_array()
                .ok_or_else(|| Failure::Message(MISSING_TRANSACTIONS_ERROR.into()))?;
            // Check ownership before surfacing a malformed response from a cancelled run.
            let page = import.prepare_page(items);
            self.write(db, |tx| import.stage(tx, page?))?;
            // A malformed next cursor cannot erase a complete page or advance the checkpoint.
            cursor = next_cursor(payload["continuation_key"].take(), &mut seen)?;
            if cursor.is_none() {
                return Ok(import);
            }
        }
    }

    fn ensure_active(&self, db: &Connection) -> Result<(), Failure> {
        if crate::running_connection(db, self.run_id)?
            .is_some_and(|connection| connection.id == self.connection_id && connection.authorized)
        {
            Ok(())
        } else {
            Err(Failure::Message(crate::CANCELLED_ERROR.into()))
        }
    }

    // No provider calls while holding SQLite's writer lock. Recheck ownership after each response.
    fn write(
        &self,
        db: &mut Connection,
        change: impl FnOnce(&Transaction<'_>) -> Result<(), Failure>,
    ) -> Result<(), Failure> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        self.ensure_active(&tx)?;
        change(&tx)?;
        tx.commit()?;
        Ok(())
    }
}

fn next_cursor(value: Value, seen: &mut HashSet<String>) -> Result<Option<String>, Failure> {
    match value {
        Value::Null => Ok(None),
        Value::String(key) if key.is_empty() => Ok(None),
        Value::String(key)
            if !key.trim().is_empty() && seen.len() < MAX_PAGES - 1 && seen.insert(key.clone()) =>
        {
            Ok(Some(key))
        }
        _ => Err(Failure::Message(PAGINATION_ERROR.into())),
    }
}

#[derive(Debug)]
struct SelectedBalance {
    amount: String,
    kind: String,
    currency: String,
    reference_date: Option<String>,
}

fn select_balance(payload: &Value, expected: &str) -> Option<SelectedBalance> {
    let balances = payload["balances"].as_array()?;
    ["CLBD", "ITBD", "CLAV", "ITAV"]
        .into_iter()
        .find_map(|kind| {
            balances.iter().find_map(|item| {
                let data = &item["balance_amount"];
                let currency = data["currency"].as_str()?.trim();
                if item["balance_type"] != kind || !currency.eq_ignore_ascii_case(expected.trim()) {
                    return None;
                }
                Some(SelectedBalance {
                    amount: decimal_text(&data["amount"])?,
                    kind: kind.into(),
                    currency: currency.to_ascii_uppercase(),
                    reference_date: item["reference_date"]
                        .as_str()
                        .and_then(|v| NaiveDate::parse_from_str(v, "%Y-%m-%d").ok())
                        .map(|date| date.to_string()),
                })
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rate_limit_uses_the_providers_retry_time_even_with_clock_skew() {
        let db = Connection::open_in_memory().unwrap();
        let now = "2026-03-01T10:00:00Z"
            .parse::<chrono::DateTime<Utc>>()
            .unwrap();
        let failure = Failure::Provider(BankApiError {
            status: Some(429),
            clock_skew: true,
            retry_after_secs: Some(3600),
        });
        let (message, disposition) = failure.reason(&db, 1, now);
        assert!(matches!(disposition, FailureDisposition::KeepAuthorized));
        assert_eq!(
            crate::parse_rate_limit_until(&message),
            Some((now + chrono::TimeDelta::hours(1)).naive_utc())
        );
    }

    #[test]
    fn balance_selection_uses_django_priority_and_skips_malformed_items() {
        let payload = json!({"balances":[
            {"balance_type":"CLBD", "balance_amount":"broken"},
            {"balance_type":"CLAV", "balance_amount":{"amount":"90.00","currency":"EUR"}},
            {"balance_type":"CLBD", "balance_amount":{"amount":"1.23e2","currency":"EUR"}}
        ]});
        let selected = select_balance(&payload, "EUR").unwrap();
        assert_eq!(
            (selected.amount.as_str(), selected.kind.as_str()),
            ("123", "CLBD")
        );
    }
}
