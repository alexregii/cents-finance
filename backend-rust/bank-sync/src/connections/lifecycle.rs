//! Only the owner of a claimed run may fetch balances or transactions.
//! Revocation commits against the session observed before the provider call.

use super::{SessionApi, StoredSession, authorization::Authorization, sqlite_timestamp};
use crate::{
    BankApi, BankApiError, ClientError, QueueError, SyncRun, begin_connection_sync,
    enqueue_connection_sync, get_sync_run, mark_disconnected, sync_claimed_run,
};
use chrono::{DateTime, TimeDelta, Utc};
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

pub struct BankConnection {
    id: i64,
    session: StoredSession,
    authorized_until: Option<String>,
}

pub enum SyncMode {
    Enqueue,
    ClaimOnly,
    Immediate,
}

#[derive(Debug)]
pub enum SyncOutcome {
    NeedsReconnect,
    NoActiveAccounts,
    Enqueued(SyncRun),
    Claimed { run: SyncRun, claimed: bool },
    Immediate(SyncRun),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Disconnect {
    SyncActive,
    SigningFailed,
    RateLimited,
    Unconfirmed,
    SessionChanged,
    Disconnected,
}

impl BankConnection {
    pub fn load(db: &Connection, id: i64) -> rusqlite::Result<Option<Self>> {
        db.query_row(
            "SELECT bank_name, bank_country, status, session_id, authorized_until
             FROM ledger_bankconnection WHERE id=?1",
            [id],
            |row| {
                Ok(Self {
                    id,
                    session: StoredSession::read(row)?,
                    authorized_until: row.get("authorized_until")?,
                })
            },
        )
        .optional()
    }

    pub fn id(&self) -> i64 {
        self.id
    }

    pub fn reconnect(
        &self,
        now: DateTime<Utc>,
        timestamp_utc: impl FnOnce(&str) -> Option<DateTime<Utc>>,
    ) -> Option<Authorization<'_>> {
        let eligible = match self.session.status.as_str() {
            "needs_reconnect" | "disconnected" => true,
            "authorized" => self
                .authorized_until
                .as_deref()
                .and_then(timestamp_utc)
                .is_some_and(|until| until <= now + TimeDelta::days(14)),
            _ => false,
        };
        eligible.then_some(Authorization {
            name: &self.session.bank_name,
            country: &self.session.country,
            reconnect: Some((self.id, &self.session)),
        })
    }

    pub fn sync<A: BankApi>(
        &self,
        db: &mut Connection,
        mode: SyncMode,
        client: impl FnOnce() -> Result<A, ClientError>,
    ) -> Result<SyncOutcome, QueueError> {
        if self.session.status == "needs_reconnect" {
            return Ok(SyncOutcome::NeedsReconnect);
        }
        let active = db
            .prepare(
                "SELECT 1 FROM ledger_bankaccount b JOIN ledger_account a ON a.id=b.account_id
                 WHERE b.connection_id=?1 AND a.active",
            )?
            .exists([self.id])?;
        if !active {
            return Ok(SyncOutcome::NoActiveAccounts);
        }

        let now = Utc::now();
        let zone = crate::ledger_zone::read(db)?;
        let started_at = sqlite_timestamp(now);
        let (run, claimed) = match mode {
            SyncMode::Enqueue => {
                return enqueue_connection_sync(db, self.id, &started_at)
                    .map(SyncOutcome::Enqueued);
            }
            SyncMode::ClaimOnly => {
                let (run, claimed) = begin_connection_sync(db, self.id, &started_at)?;
                return Ok(SyncOutcome::Claimed { run, claimed });
            }
            SyncMode::Immediate => begin_connection_sync(db, self.id, &started_at)?,
        };
        if !claimed {
            return Ok(SyncOutcome::Immediate(run));
        }
        let today = now.with_timezone(&zone).date_naive();
        sync_claimed_run(db, run.id, &mut SyncClient(client()), today)?;
        // A concurrent disconnect can have written the terminal result.
        let saved = get_sync_run(db, run.id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
        Ok(SyncOutcome::Immediate(saved))
    }

    pub fn disconnect<A: SessionApi>(
        &self,
        db: &mut Connection,
        client: impl FnOnce() -> Result<A, ClientError>,
    ) -> Result<Disconnect, QueueError> {
        let conflict = crate::retry_write(db, |tx| -> Result<_, QueueError> {
            if StoredSession::load(tx, self.id)? != self.session {
                return Ok(Some(Disconnect::SessionChanged));
            }
            let queue = crate::reconcile_in_tx(tx, self.id, &sqlite_timestamp(Utc::now()))?;
            Ok(queue.active.is_some().then_some(Disconnect::SyncActive))
        })?;
        if let Some(reason) = conflict {
            return Ok(reason);
        }
        let mut client = match client() {
            Ok(client) => client,
            Err(ClientError::Signing) => return Ok(Disconnect::SigningFailed),
            Err(_) => return Ok(Disconnect::Unconfirmed),
        };
        if let Err(error) = client.revoke(&self.session.id) {
            return Ok(if error.status == Some(429) {
                Disconnect::RateLimited
            } else {
                Disconnect::Unconfirmed
            });
        }
        let changed =
            mark_disconnected(db, self.id, &self.session.id, &sqlite_timestamp(Utc::now()))?;
        Ok(if changed.is_some() {
            Disconnect::Disconnected
        } else {
            Disconnect::SessionChanged
        })
    }
}

// Setup failures must go through the same ownership checks and durable failure
// transition as a provider error at the first request.
struct SyncClient<A>(Result<A, ClientError>);

impl<A> SyncClient<A> {
    fn ready(&mut self) -> Result<&mut A, BankApiError> {
        self.0.as_mut().map_err(|_| BankApiError::transport())
    }
}

impl<A: BankApi> BankApi for SyncClient<A> {
    fn balances(&mut self, uid: &str) -> Result<Value, BankApiError> {
        self.ready()?.balances(uid)
    }

    fn transactions(
        &mut self,
        uid: &str,
        date_from: &str,
        continuation: Option<&str>,
    ) -> Result<Value, BankApiError> {
        self.ready()?.transactions(uid, date_from, continuation)
    }
}
