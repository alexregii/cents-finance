use backend_rust::ledger::cents_from_sqlite_text;
use backend_rust::ledger::{SqlCents, money_json, signed_amount};
use backend_rust::legacy_duplicates::{
    Candidate, LegacyDuplicates, Pending, by_account, by_account_matching,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Default)]
pub(super) struct ReviewDuplicates {
    legacy: HashMap<i64, LegacyDuplicates>,
    data_version: Option<i64>,
}

impl ReviewDuplicates {
    // Bank bulk actions commit each row separately. A concurrent writer may have
    // changed the candidates between selection and the next IMMEDIATE transaction.
    pub fn refresh_after_external_writes(&mut self, db: &Connection) -> rusqlite::Result<()> {
        let version = db.query_row("PRAGMA data_version", [], |row| row.get(0))?;
        if self.data_version.replace(version) != Some(version) {
            self.legacy.clear();
        }
        Ok(())
    }

    pub fn matches(
        &mut self,
        db: &Connection,
        account: i64,
        origin: Pending,
        stored: &str,
        canonical: &str,
    ) -> rusqlite::Result<bool> {
        Ok(self.find(db, account, origin, stored, canonical)?.is_some())
    }

    /// Revalidate one pending suggestion under the write lock without building an
    /// account-wide index. Stored fingerprints must be checked even across dates.
    pub fn matches_one(
        db: &Connection,
        account: i64,
        origin: Pending,
        stored: &str,
        canonical: &str,
        date: &str,
        kind: &str,
    ) -> rusqlite::Result<bool> {
        if Self::exact(db, account, origin, stored, canonical)?.is_some() {
            return Ok(true);
        }
        let legacy = by_account_matching(db, account, Some((date, kind)), |text| {
            cents_from_sqlite_text(text).ok()
        })?;
        Ok(Self::historical(&legacy, origin, canonical).is_some())
    }

    fn find(
        &mut self,
        db: &Connection,
        account: i64,
        origin: Pending,
        stored: &str,
        canonical: &str,
    ) -> rusqlite::Result<Option<Candidate>> {
        let legacy = match self.legacy.entry(account) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(by_account(db, account, |text| {
                    cents_from_sqlite_text(text).ok()
                })?)
            }
        };
        let historical = Self::historical(legacy, origin, canonical);
        if matches!(historical, Some(Candidate::Ledger(_))) {
            return Ok(historical);
        }
        Ok(Self::exact(db, account, origin, stored, canonical)?.or(historical))
    }

    fn historical(
        legacy: &LegacyDuplicates,
        origin: Pending,
        canonical: &str,
    ) -> Option<Candidate> {
        legacy.get(canonical).and_then(|&(first, other)| {
            if first == Candidate::Row(origin) {
                other
            } else {
                Some(first)
            }
        })
    }

    fn exact(
        db: &Connection,
        account: i64,
        origin: Pending,
        stored: &str,
        canonical: &str,
    ) -> rusqlite::Result<Option<Candidate>> {
        let (csv, bank) = match origin {
            Pending::Csv(id) => (Some(id), None),
            Pending::Bank(id) => (None, Some(id)),
        };
        // Keep the fingerprint indexes even for accounts without ANALYZE.
        db.query_row(
            "SELECT 'ledger', id FROM ledger_transaction
             WHERE +account_id=?1 AND NOT archived AND fingerprint IN (NULLIF(?2,''), ?3)
             UNION ALL
             SELECT 'csv', r.id FROM ledger_importrow r JOIN ledger_importbatch b ON b.id=+r.batch_id
             WHERE b.account_id=?1 AND r.status='pending' AND r.id IS NOT ?4
               AND r.fingerprint IN (NULLIF(?2,''), ?3)
             UNION ALL
             SELECT 'bank', r.id FROM ledger_banktransaction r JOIN ledger_bankaccount b ON b.id=+r.bank_account_id
             WHERE b.account_id=?1 AND r.status='pending' AND r.id IS NOT ?5
               AND r.fingerprint IN (NULLIF(?2,''), ?3)
             LIMIT 1",
            params![account, stored, canonical, csv, bank],
            |row| {
                let id = row.get(1)?;
                Ok(match row.get::<_, String>(0)?.as_str() {
                    "ledger" => Candidate::Ledger(id),
                    "csv" => Candidate::Row(Pending::Csv(id)),
                    _ => Candidate::Row(Pending::Bank(id)),
                })
            },
        ).optional()
    }

    /// Read the same winner used by the detector inside the caller's snapshot.
    /// A stored warning can outlive its match. Never invent a comparison.
    pub fn comparison(
        &mut self,
        db: &Connection,
        account: i64,
        origin: Pending,
        stored: &str,
        canonical: &str,
    ) -> Result<Option<Value>, super::review::Error> {
        let Some(candidate) = self.find(db, account, origin, stored, canonical)? else {
            return Ok(None);
        };
        let (source, id, query) = match candidate {
            Candidate::Ledger(id) => (
                "ledger",
                id,
                "SELECT date,description,CAST(amount AS TEXT),kind FROM ledger_transaction WHERE id=?1",
            ),
            Candidate::Row(Pending::Csv(id)) => (
                "csv",
                id,
                "SELECT date,description,CAST(amount AS TEXT),kind FROM ledger_importrow WHERE id=?1",
            ),
            Candidate::Row(Pending::Bank(id)) => (
                "bank",
                id,
                "SELECT booking_date,description,CAST(amount AS TEXT),kind FROM ledger_banktransaction WHERE id=?1",
            ),
        };
        let (date, description, amount, kind) = db.query_row(query, [id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, SqlCents>(2)?.0,
                row.get::<_, String>(3)?,
            ))
        })?;
        Ok(Some(json!({
            "source":source, "date":date, "description":description,
            "signed_amount":money_json(signed_amount(&kind,amount)?),
        })))
    }
}
