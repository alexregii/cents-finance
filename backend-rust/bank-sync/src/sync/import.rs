//! One importer owns identity reservations and closing evidence across all pages of one account.
//! Planning is pure. Reads and writes share the caller's guarded SQLite transaction.

mod identity;
#[path = "../../../src/legacy_duplicates.rs"]
mod legacy_duplicates;
mod matching;
#[path = "../../../src/transaction_fingerprint.rs"]
mod transaction_fingerprint;

use super::{
    closes::BalanceEntry,
    model::{BankAccount, Failure},
    money::{cents, format_cents},
};
use chrono::NaiveDate;
use identity::fallback_remote_id;
use matching::{BalanceChange, Matched};
use rusqlite::{Transaction, named_params, params};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

#[path = "../../../src/bank_conflicts.rs"]
mod conflict;

#[derive(Default)]
struct PostBalance {
    amount: Option<String>,
    currency: String,
    conflicted: bool,
}

impl PostBalance {
    fn conflict() -> Self {
        Self {
            conflicted: true,
            ..Self::default()
        }
    }

    fn matches(&self, other: &Self) -> bool {
        self.currency == other.currency
            && self.amount.as_deref().and_then(cents) == other.amount.as_deref().and_then(cents)
    }

    fn compatible(&self, other: &Self) -> bool {
        self.amount.is_none() || other.amount.is_none() || self.matches(other)
    }
}

struct StoredTransaction {
    id: i64,
    remote_id: String,
    fingerprint: String,
    booking_date: String,
    description: String,
    amount_cents: Option<i128>,
    kind: String,
    currency: String,
    balance: PostBalance,
    raw_summary: Value,
}

struct PreparedTransaction {
    remote_id: String,
    legacy_remote_ids: Vec<String>,
    legacy_description: Option<String>,
    // A provider entry reference takes precedence over the occurrence-based ID.
    fallback_group: Option<String>,
    // The family excludes the post-balance, which can disappear or be corrected later.
    fallback_family: String,
    legacy_material: String,
    fallback_details: Map<String, Value>,
    day: NaiveDate,
    description: String,
    signed_cents: i128,
    balance: PostBalance,
    fingerprint: String,
    bank_code: Value,
    raw_payload: Value,
}

fn kind(signed_cents: i128) -> &'static str {
    if signed_cents < 0 {
        "expense"
    } else {
        "income"
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Page,
    Deferred,
}

// Prepare immutable lookup keys before acquiring the writer lock. The rows they
// identify must still be read and matched inside the same transaction as the writes.
pub(super) struct PreparedBatch {
    entries: Vec<PreparedTransaction>,
    phase: Phase,
    remote_ids_json: String,
    fingerprints_json: String,
}

impl PreparedBatch {
    fn new(entries: Vec<PreparedTransaction>, phase: Phase) -> Result<Self, Failure> {
        let ids: Vec<_> = entries
            .iter()
            .flat_map(|entry| std::iter::once(&entry.remote_id).chain(&entry.legacy_remote_ids))
            .collect();
        let fingerprints: Vec<_> = entries.iter().map(|entry| &entry.fingerprint).collect();
        Ok(Self {
            remote_ids_json: serde_json::to_string(&ids).map_err(|_| Failure::Invalid)?,
            fingerprints_json: serde_json::to_string(&fingerprints)
                .map_err(|_| Failure::Invalid)?,
            entries,
            phase,
        })
    }
}

pub(super) struct AccountImport<'bank> {
    account: &'bank BankAccount,
    occurrences: HashMap<String, usize>,
    family_sizes: HashMap<String, usize>,
    claimed_rows: HashSet<i64>,
    pub(super) conflict: Option<&'static str>,
    blocked: HashSet<String>,
    enriched: HashMap<i64, String>,
    deferred: Vec<PreparedTransaction>,
    balances: Vec<BalanceEntry>,
}

impl<'bank> AccountImport<'bank> {
    pub(super) fn new(account: &'bank BankAccount) -> Self {
        Self {
            account,
            occurrences: HashMap::new(),
            family_sizes: HashMap::new(),
            claimed_rows: HashSet::new(),
            conflict: None,
            blocked: HashSet::new(),
            enriched: HashMap::new(),
            deferred: Vec::new(),
            balances: Vec::new(),
        }
    }

    pub(super) fn prepare_page(&mut self, items: &[Value]) -> Result<PreparedBatch, Failure> {
        PreparedBatch::new(self.normalize_page(items)?, Phase::Page)
    }

    pub(super) fn finish(mut self, tx: &Transaction<'_>) -> Result<Vec<BalanceEntry>, Failure> {
        if !self.deferred.is_empty() {
            let entries = std::mem::take(&mut self.deferred);
            self.stage(tx, PreparedBatch::new(entries, Phase::Deferred)?)?;
        }
        Ok(self.balances)
    }

    pub(super) fn stage(
        &mut self,
        tx: &Transaction<'_>,
        batch: PreparedBatch,
    ) -> Result<(), Failure> {
        if batch.entries.is_empty() {
            return Ok(());
        }
        let account = self.account;
        let phase = batch.phase;
        let rows = candidates(tx, account.id, &batch)?;
        let plan = self.plan(&rows, batch.entries, phase)?;

        let mut stored_balance = tx.prepare(
            "SELECT CASE WHEN balance_after_conflicted=0 AND balance_after_currency=?1
                    THEN CAST(balance_after_amount AS TEXT) END
             FROM ledger_banktransaction WHERE id=?2",
        )?;
        let mut record =
            |id, remote_id: &str, entry: &PreparedTransaction| -> rusqlite::Result<()> {
                let amount: Option<String> =
                    stored_balance.query_row(params![account.currency, id], |r| r.get(0))?;
                self.balances.push(BalanceEntry {
                    day: entry.day,
                    reference: remote_id.into(),
                    signed_cents: entry.signed_cents,
                    // A deferred alias may retain an older balance. Count the movement
                    // but only use a balance confirmed by the current report.
                    after_cents: amount.as_deref().and_then(cents).filter(|stored| {
                        phase != Phase::Deferred
                            || (entry.balance.currency == account.currency
                                && entry.balance.amount.as_deref().and_then(cents) == Some(*stored))
                    }),
                });
                Ok(())
            };

        for change in plan.updates {
            update_match(tx, &change)?;
            record(change.row.id, change.remote_id(), &change.entry)?;
        }
        if plan.inserts.is_empty() {
            return Ok(());
        }
        let legacy = legacy_duplicates::by_account(tx, account.account_id, cents)?;
        let mut occupied = tx.prepare(
            "SELECT 1 FROM ledger_banktransaction WHERE bank_account_id=?1 AND remote_id=?2",
        )?;
        // CROSS JOIN keeps the other accounts in the outer loop, skipping this account's history.
        let mut insert = tx.prepare(
            "INSERT INTO ledger_banktransaction (
                bank_account_id, remote_id, booking_date, description, amount, kind, currency,
                balance_after_amount, balance_after_currency, balance_after_conflicted,
                fingerprint, possible_duplicate, possible_transfer, status, raw_summary, created_at
             ) VALUES (
                :account, :remote_id, :day, :description, :amount, :kind, :currency,
                :after_amount, :after_currency, :conflicted, :fingerprint,
                :legacy_duplicate OR EXISTS(
                    SELECT 1 FROM ledger_transaction WHERE NOT archived AND fingerprint=:fingerprint
                ),
                EXISTS(
                    SELECT 1 FROM ledger_bankaccount ba
                    CROSS JOIN ledger_banktransaction bt ON bt.bank_account_id=ba.id
                    WHERE ba.id<>:account AND bt.kind=:opposite AND bt.amount=:amount
                      AND julianday(bt.booking_date) BETWEEN julianday(:day)-2 AND julianday(:day)+2
                ),
                'pending', :summary, :now
             )",
        )?;
        for mut entry in plan.inserts {
            let mut summary = json!({
                "status": "BOOK",
                "bank_code": entry.bank_code,
                "provider_payload": entry.raw_payload,
            });
            if let Some(group) = &entry.fallback_group {
                summary["fallback_family"] = json!(entry.fallback_family);
                let mut ordinal = self.occurrences[group];
                // Keep old IDs reserved even if an earlier match promoted the row to an entry reference.
                while plan.previous_ids.contains(entry.remote_id.as_str())
                    || occupied.exists(params![account.id, entry.remote_id])?
                {
                    ordinal += 1;
                    entry.remote_id = fallback_remote_id(group, ordinal);
                }
            }
            let id = insert.insert(named_params! {
                ":account": account.id,
                ":remote_id": entry.remote_id,
                ":day": entry.day.to_string(),
                ":description": entry.description,
                ":amount": format_cents(entry.signed_cents.abs()),
                ":kind": kind(entry.signed_cents),
                ":currency": account.currency,
                ":after_amount": entry.balance.amount,
                ":after_currency": entry.balance.currency,
                ":conflicted": entry.balance.conflicted,
                ":fingerprint": entry.fingerprint,
                ":legacy_duplicate": legacy.contains_key(&entry.fingerprint),
                ":opposite": kind(-entry.signed_cents),
                ":summary": summary.to_string(),
                ":now": crate::sqlite_now(),
            })?;
            self.claimed_rows.insert(id);
            record(id, &entry.remote_id, &entry)?;
        }

        Ok(())
    }
}

fn update_match(tx: &Transaction<'_>, change: &Matched<'_>) -> rusqlite::Result<()> {
    let row = change.row;
    let entry = &change.entry;
    match change.balance_change() {
        BalanceChange::Keep => {}
        BalanceChange::ClearAndFlag => {
            crate::update_one(
                tx,
                "UPDATE ledger_banktransaction
                 SET balance_after_amount=NULL,balance_after_currency='',balance_after_conflicted=1
                 WHERE id=?1",
                [row.id],
            )?;
        }
        BalanceChange::Replace => {
            crate::update_one(
                tx,
                "UPDATE ledger_banktransaction
                 SET balance_after_amount=?1,balance_after_currency=?2,balance_after_conflicted=0
                 WHERE id=?3",
                params![entry.balance.amount, entry.balance.currency, row.id],
            )?;
        }
        BalanceChange::FlagOnly => {
            crate::update_one(
                tx,
                "UPDATE ledger_banktransaction SET balance_after_conflicted=1 WHERE id=?1",
                [row.id],
            )?;
        }
    }
    // Remember newly supplied names so a later substitution is not another enrichment.
    let needs_payload = row.raw_summary.get("provider_payload").is_none()
        || (change.description_changed()
            && row.raw_summary["provider_payload"] != entry.raw_payload);
    if change.needs_family() || needs_payload {
        let mut summary = row.raw_summary.as_object().cloned().unwrap_or_default();
        if change.needs_family() {
            summary.insert("fallback_family".into(), json!(entry.fallback_family));
        }
        if needs_payload {
            summary.insert("provider_payload".into(), entry.raw_payload.clone());
        }
        crate::update_one(
            tx,
            "UPDATE ledger_banktransaction SET raw_summary=?1 WHERE id=?2",
            params![Value::Object(summary).to_string(), row.id],
        )?;
    }
    if row.remote_id != change.remote_id() {
        crate::update_one(
            tx,
            "UPDATE ledger_banktransaction SET remote_id=?1 WHERE id=?2",
            params![change.remote_id(), row.id],
        )?;
    }
    Ok(())
}

fn candidates(
    tx: &Transaction<'_>,
    account_id: i64,
    batch: &PreparedBatch,
) -> rusqlite::Result<Vec<StoredTransaction>> {
    // Separate index lookups avoid rescanning the entire account for every page.
    let mut statement = tx.prepare(
        "SELECT id,remote_id,booking_date,description,CAST(amount AS TEXT),kind,currency,
                CAST(balance_after_amount AS TEXT),balance_after_currency,balance_after_conflicted,raw_summary,fingerprint
         FROM ledger_banktransaction WHERE bank_account_id=?1 AND id IN (
             SELECT id FROM ledger_banktransaction WHERE bank_account_id=?1 AND remote_id IN (SELECT value FROM json_each(?2))
             UNION ALL
             SELECT id FROM ledger_banktransaction WHERE fingerprint IN (SELECT value FROM json_each(?3))
         ) ORDER BY id",
    )?;
    statement
        .query_map(
            params![account_id, batch.remote_ids_json, batch.fingerprints_json],
            |row| {
                let summary: String = row.get(10)?;
                Ok(StoredTransaction {
                    id: row.get(0)?,
                    remote_id: row.get(1)?,
                    booking_date: row.get(2)?,
                    description: row.get(3)?,
                    amount_cents: cents(&row.get::<_, String>(4)?),
                    kind: row.get(5)?,
                    currency: row.get(6)?,
                    balance: PostBalance {
                        amount: row.get(7)?,
                        currency: row.get(8)?,
                        conflicted: row.get(9)?,
                    },
                    raw_summary: serde_json::from_str(&summary).unwrap_or_default(),
                    fingerprint: row.get(11)?,
                })
            },
        )?
        .collect()
}
