//! SQLite loses the original CSV zero padding. Index missing and divergent hashes,
//! once per account and batch, without changing any historical row.
use super::transaction_fingerprint::{collapse_whitespace, transaction_fingerprint};
use rusqlite::Connection;
use std::collections::HashMap;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Pending {
    Csv(i64),
    Bank(i64),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Candidate {
    Ledger(i64),
    Row(Pending),
}

// One origin can be the row being reviewed. Keep one alternative per digest,
// with an active movement taking precedence over either pending source.
pub type LegacyDuplicates = HashMap<String, (Candidate, Option<Candidate>)>;

pub fn movement_description(description: &str) -> String {
    if description.contains(['\x1c', '\x1d', '\x1e', '\x1f']) {
        return collapse_whitespace(description).chars().take(180).collect();
    }
    description.chars().take(180).collect()
}

pub fn by_account(
    db: &Connection,
    account: i64,
    cents: impl Fn(&str) -> Option<i128>,
) -> rusqlite::Result<LegacyDuplicates> {
    by_account_matching(db, account, None, cents)
}

/// One booking can only match a reconstructed fingerprint with the same date and kind.
/// Whole-queue reads still build the index once for the entire account.
pub fn by_account_matching(
    db: &Connection,
    account: i64,
    date_kind: Option<(&str, &str)>,
    cents: impl Fn(&str) -> Option<i128>,
) -> rusqlite::Result<LegacyDuplicates> {
    const CANDIDATES: &str =
        "SELECT date,description,CAST(amount AS TEXT),kind,fingerprint,'active',id,NULL
         FROM ledger_transaction
         WHERE account_id=?1 AND archived=0
         AND (fingerprint='' OR (length(fingerprint)=64
              AND (source='csv' OR description GLOB '*[' || char(28,29,30,31) || ']*')))
         UNION ALL
         SELECT r.date,r.description,CAST(r.amount AS TEXT),r.kind,r.fingerprint,'csv',r.id,NULL
         FROM ledger_importrow r JOIN ledger_importbatch b ON b.id=r.batch_id
         WHERE b.account_id=?1 AND r.status='pending' AND length(r.fingerprint) IN (0,64)
         UNION ALL
         SELECT r.booking_date,r.description,CAST(r.amount AS TEXT),r.kind,r.fingerprint,'bank',r.id,NULL
         FROM ledger_banktransaction r JOIN ledger_bankaccount b ON b.id=r.bank_account_id
         WHERE b.account_id=?1 AND r.status='pending'
         AND (r.fingerprint='' OR (length(r.fingerprint)=64
              AND r.description GLOB '*[' || char(28,29,30,31) || ']*'))
         UNION ALL
         SELECT t.date,r.description,CAST(t.amount AS TEXT),t.kind,t.fingerprint,'linked',t.id,t.description
         FROM ledger_banktransaction r JOIN ledger_bankaccount b ON b.id=r.bank_account_id
         JOIN ledger_transaction t ON t.id=r.transaction_id
         WHERE b.account_id=?1 AND t.account_id=?1 AND t.archived=0 AND t.source='enable_banking'
         AND t.date=r.booking_date AND t.kind=r.kind AND t.amount=r.amount
         AND r.description GLOB '*[' || char(28,29,30,31) || ']*'";
    let mut query;
    let mut rows = if let Some((date, kind)) = date_kind {
        query = db.prepare(&format!(
            "SELECT * FROM ({CANDIDATES}) WHERE date=?2 AND kind=?3"
        ))?;
        query.query(rusqlite::params![account, date, kind])?
    } else {
        query = db.prepare(CANDIDATES)?;
        query.query([account])?
    };
    let mut legacy = LegacyDuplicates::new();
    while let Some(row) = rows.next()? {
        let Some(amount) = cents(&row.get::<_, String>(2)?) else {
            continue;
        };
        let mut description: String = row.get(1)?;
        let id = row.get(6)?;
        let origin = match row.get::<_, String>(5)?.as_str() {
            "linked" => {
                // Only the full provider row can prove what was lost at the old cutoff.
                if !description
                    .chars()
                    .take(180)
                    .eq(row.get::<_, String>(7)?.chars())
                {
                    continue;
                }
                description = movement_description(&description);
                Candidate::Ledger(id)
            }
            "bank" => {
                description = movement_description(&description);
                Candidate::Row(Pending::Bank(id))
            }
            "csv" => Candidate::Row(Pending::Csv(id)),
            _ => Candidate::Ledger(id),
        };
        let canonical = transaction_fingerprint(
            account,
            &row.get::<_, String>(0)?,
            &description,
            amount,
            &row.get::<_, String>(3)?,
        );
        if canonical != row.get::<_, String>(4)? {
            legacy
                .entry(canonical)
                .and_modify(|(first, other)| {
                    if matches!(origin, Candidate::Ledger(_)) {
                        *first = origin;
                    } else if origin != *first {
                        *other = Some(origin);
                    }
                })
                .or_insert((origin, None));
        }
    }
    Ok(legacy)
}
