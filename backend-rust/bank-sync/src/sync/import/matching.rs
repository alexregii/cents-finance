//! Match a whole page against one snapshot of prior rows. This step performs no SQL.
//! Reserve strong identities before weaker ones, keeping provider order within a pass.

use super::{
    AccountImport, Phase, PostBalance, PreparedTransaction, StoredTransaction, conflict,
    identity::in_fallback_family, kind,
};
use crate::sync::model::Failure;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

const UNKNOWN_HISTORY: &str = "No se pudo identificar un movimiento histórico. El banco debe volver a proporcionar sus datos originales.";

pub(super) struct Plan<'a> {
    pub(super) updates: Vec<Matched<'a>>,
    pub(super) inserts: Vec<PreparedTransaction>,
    // IDs freed by promotions are still occupied for this batch.
    pub(super) previous_ids: HashSet<&'a str>,
}

pub(super) struct Matched<'a> {
    pub(super) row: &'a StoredTransaction,
    pub(super) entry: PreparedTransaction,
    basis: Basis,
}

#[derive(Clone, Copy)]
enum Basis {
    Exact,
    Promote,
    Alias { can_refresh: bool },
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum BalanceChange {
    Keep,
    Replace,
    ClearAndFlag,
    FlagOnly,
}

impl PostBalance {
    fn change(&self, reported: &Self, basis: Basis) -> BalanceChange {
        use BalanceChange::*;
        if reported.conflicted {
            return ClearAndFlag;
        }
        let may_replace = match basis {
            Basis::Exact => self.amount.is_none() && !self.conflicted,
            Basis::Alias { can_refresh: true } => true,
            _ => return Keep,
        };
        match &reported.amount {
            Some(_) if self.matches(reported) => Keep,
            Some(_) if may_replace => Replace,
            Some(_) => ClearAndFlag,
            // A missing report invalidates provenance but retains the last raw value.
            None if self.amount.is_some() && !self.conflicted => FlagOnly,
            None => Keep,
        }
    }
}

impl Matched<'_> {
    // A booked transfer can acquire party names and a final memo days later.
    // Compare both reports, retaining account identifiers and previously supplied names.
    // Keep the original display text, fingerprint, review decisions and ledger links.
    fn description_enriched(&self) -> bool {
        if !matches!(self.basis, Basis::Exact) || self.entry.fallback_group.is_some() {
            return false;
        }
        let old = &self.row.raw_summary["provider_payload"];
        let new = &self.entry.raw_payload;
        let present = |v: &Value| v.as_str().is_some_and(|s| !s.trim().is_empty());
        if !present(&old["entry_reference"])
            || !present(&old["value_date"])
            || !present(&old["bank_transaction_code"]["code"])
            || !(present(&old["creditor_account"]["iban"])
                || present(&old["debtor_account"]["iban"]))
        {
            return false;
        }
        for party in ["creditor", "debtor"] {
            if present(&old[party]["name"]) && old[party]["name"] != new[party]["name"] {
                return false;
            }
        }
        let without_text = |report: &Value| {
            let mut fields = report.as_object()?.clone();
            fields.remove("remittance_information");
            fields.remove("note");
            for party in ["creditor", "debtor"] {
                if let Some(value) = fields.get_mut(party)
                    && let Some(details) = value.as_object_mut()
                {
                    details.remove("name");
                    if details.values().all(Value::is_null) {
                        *value = Value::Null;
                    }
                }
                if fields.get(party).is_some_and(Value::is_null) {
                    fields.remove(party);
                }
            }
            Some(fields)
        };
        without_text(old) == without_text(new)
    }

    pub(super) fn description_changed(&self) -> bool {
        self.row.description != self.entry.description
            && self.entry.legacy_description.as_ref() != Some(&self.row.description)
    }

    fn conflict(&self, currency: &str, previous: Option<&String>) -> Option<&'static str> {
        let row = self.row;
        let entry = &self.entry;
        if row.amount_cents != Some(entry.signed_cents.abs())
            || row.kind != kind(entry.signed_cents)
        {
            return Some(conflict::AMOUNT);
        }
        if row.currency != currency {
            return Some(conflict::CURRENCY);
        }
        if row.booking_date != entry.day.to_string() {
            return Some(conflict::DATE);
        }
        if previous.is_some_and(|first| first != &entry.description)
            || (self.description_changed() && !self.description_enriched())
        {
            return Some(conflict::DESCRIPTION);
        }
        None
    }

    pub(super) fn remote_id(&self) -> &str {
        match self.basis {
            Basis::Alias { .. } => &self.row.remote_id,
            _ => &self.entry.remote_id,
        }
    }

    pub(super) fn needs_family(&self) -> bool {
        self.entry.fallback_group.is_some()
            && !matches!(self.basis, Basis::Promote)
            && self.row.raw_summary["fallback_family"] != self.entry.fallback_family
    }

    pub(super) fn balance_change(&self) -> BalanceChange {
        self.row.balance.change(&self.entry.balance, self.basis)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Pass {
    Exact,
    Legacy,
    SameBalance,
    UnknownHistory,
    Family,
    Fingerprint,
}

impl Pass {
    fn select<'a>(
        self,
        entry: &PreparedTransaction,
        by_remote: &HashMap<&str, &'a StoredTransaction>,
        peers: &[&'a StoredTransaction],
        claimed: &HashSet<i64>,
    ) -> Option<&'a StoredTransaction> {
        use Pass::*;
        let available = |row: &&StoredTransaction| !claimed.contains(&row.id);
        let candidates = || peers.iter().copied().filter(available);
        let referenced = entry.fallback_group.is_none();
        match self {
            Exact => by_remote
                .get(entry.remote_id.as_str())
                .copied()
                // Repeated entry references across pages must validate against the first
                // row again. Occurrence-based matches still require an unclaimed row.
                .filter(|row| {
                    referenced
                        || available(row)
                            && (row.balance.amount.is_none() || entry.balance.amount.is_some())
                }),
            Legacy => entry
                .legacy_remote_ids
                .iter()
                .filter_map(|id| by_remote.get(id.as_str()).copied())
                .filter(available)
                .find(|row| {
                    !row.remote_id.starts_with("entry:") && row.balance.compatible(&entry.balance)
                }),
            SameBalance if !referenced && entry.balance.amount.is_some() => candidates()
                .find(|row| row.balance.matches(&entry.balance) && in_fallback_family(row, entry)),
            UnknownHistory => candidates().find(|row| {
                row.remote_id.starts_with("fallback:")
                    && row.balance.amount.is_none()
                    && row.raw_summary["fallback_family"].is_null()
                    && !in_fallback_family(row, entry)
            }),
            Family if !referenced => candidates()
                .filter(|row| in_fallback_family(row, entry))
                .min_by_key(|row| row.balance.amount.is_some()),
            Fingerprint => candidates().find(|row| {
                row.balance.compatible(&entry.balance)
                    && (!row.remote_id.starts_with("entry:")
                        && !row.remote_id.starts_with("fallback:")
                        || referenced && in_fallback_family(row, entry))
            }),
            _ => None,
        }
    }
}

impl AccountImport<'_> {
    pub(super) fn plan<'a>(
        &mut self,
        rows: &'a [StoredTransaction],
        mut pending: Vec<PreparedTransaction>,
        phase: Phase,
    ) -> Result<Plan<'a>, Failure> {
        use Pass::*;
        let mut by_remote = HashMap::new();
        let mut by_fingerprint: HashMap<_, Vec<_>> = HashMap::new();
        for row in rows {
            by_remote.insert(row.remote_id.as_str(), row);
            by_fingerprint
                .entry(row.fingerprint.as_str())
                .or_default()
                .push(row);
        }
        let mut updates = Vec::new();
        let mut previous_ids = HashSet::new();
        for pass in [
            Exact,
            Legacy,
            SameBalance,
            UnknownHistory,
            Family,
            Fingerprint,
        ] {
            if rows.is_empty() || pending.is_empty() {
                break;
            }
            let mut remaining = Vec::with_capacity(pending.len());
            for entry in pending {
                let peers = by_fingerprint
                    .get(entry.fingerprint.as_str())
                    .map(Vec::as_slice)
                    .unwrap_or_default();
                let Some(row) = pass.select(&entry, &by_remote, peers, &self.claimed_rows) else {
                    remaining.push(entry);
                    continue;
                };
                if phase == Phase::Page && matches!(pass, UnknownHistory | Family) {
                    self.deferred.push(entry);
                    continue;
                }
                let basis = match pass {
                    Exact => Basis::Exact,
                    Legacy | Fingerprint => {
                        previous_ids.insert(row.remote_id.as_str());
                        Basis::Promote
                    }
                    SameBalance => Basis::Alias { can_refresh: false },
                    Family => Basis::Alias {
                        can_refresh: peers.len() == 1
                            && self.family_sizes.get(&entry.fallback_family) == Some(&1),
                    },
                    UnknownHistory => return Err(Failure::Message(UNKNOWN_HISTORY.into())),
                };
                let replay = !self.claimed_rows.insert(row.id);
                let change = Matched { row, entry, basis };
                let previous =
                    replay.then(|| self.enriched.get(&row.id).unwrap_or(&row.description));
                if let Some(reason) = change.conflict(&self.account.currency, previous) {
                    if pass != Exact || change.entry.fallback_group.is_some() {
                        return Err(Failure::Message(reason.into()));
                    }
                    self.conflict.get_or_insert(reason);
                    self.blocked.insert(change.entry.remote_id);
                    continue;
                }
                if !replay && change.description_changed() {
                    self.enriched
                        .insert(row.id, change.entry.description.clone());
                }
                updates.push(change);
            }
            pending = remaining;
        }
        Ok(Plan {
            updates,
            inserts: pending,
            previous_ids,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use BalanceChange::*;

    fn reported(amount: &str, currency: &str) -> PostBalance {
        PostBalance {
            amount: Some(amount.into()),
            currency: currency.into(),
            conflicted: false,
        }
    }

    #[test]
    fn exact_replays_can_supply_a_missing_balance_but_never_overwrite_a_conflict() {
        let missing = PostBalance::default();
        let known = reported("1.2", "EUR");
        let disagrees = reported("1.21", "EUR");
        let conflict = PostBalance::conflict();
        let exact = Basis::Exact;
        assert_eq!(missing.change(&known, exact), Replace);
        assert_eq!(known.change(&reported("1.20", "EUR"), exact), Keep);
        assert_eq!(known.change(&disagrees, exact), ClearAndFlag);
        assert_eq!(known.change(&reported("1.20", "USD"), exact), ClearAndFlag);
        assert_eq!(known.change(&missing, exact), FlagOnly);
        assert_eq!(conflict.change(&known, exact), ClearAndFlag);
        assert_eq!(known.change(&conflict, exact), ClearAndFlag);
    }

    #[test]
    fn only_a_unique_deferred_alias_can_refresh_the_historical_balance() {
        let known = reported("10", "EUR");
        let later = reported("12", "EUR");
        for basis in [Basis::Promote, Basis::Alias { can_refresh: false }] {
            assert_eq!(known.change(&later, basis), Keep);
            assert_eq!(known.change(&PostBalance::default(), basis), Keep);
            assert_eq!(known.change(&PostBalance::conflict(), basis), ClearAndFlag);
        }
        let unique = Basis::Alias { can_refresh: true };
        assert_eq!(known.change(&later, unique), Replace);
        assert_eq!(known.change(&PostBalance::default(), unique), FlagOnly);
        assert_eq!(PostBalance::conflict().change(&later, unique), Replace);
    }
}
