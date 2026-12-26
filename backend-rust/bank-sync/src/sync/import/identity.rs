//! Normalize a provider page and compute its stable and historical identities.
//! Occurrence numbers run across all pages of one account and one sync.

use super::{AccountImport, PostBalance, PreparedTransaction, StoredTransaction, conflict, kind};
use super::{
    legacy_duplicates,
    transaction_fingerprint::{collapse_whitespace, transaction_fingerprint},
};
use crate::sync::{
    model::Failure,
    money::{cents, format_cents, provider_cents, provider_money_text},
};
use chrono::{Datelike, NaiveDate};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

impl PreparedTransaction {
    fn merge_duplicate(&mut self, other: Self) -> Result<(), &'static str> {
        if self.signed_cents != other.signed_cents {
            return Err(conflict::AMOUNT);
        }
        if self.day != other.day {
            return Err(conflict::DATE);
        }
        if self.description != other.description {
            return Err(conflict::DESCRIPTION);
        }
        if other.balance.amount.is_some() && !self.balance.conflicted {
            self.balance = if self.balance.compatible(&other.balance) {
                other.balance
            } else {
                PostBalance::conflict()
            };
        }
        Ok(())
    }
}

impl AccountImport<'_> {
    pub(super) fn normalize_page(
        &mut self,
        items: &[Value],
    ) -> Result<Vec<PreparedTransaction>, Failure> {
        let mut prepared: Vec<PreparedTransaction> = Vec::new();
        let mut references: HashMap<String, usize> = HashMap::new();
        for item in items {
            let Some(entry) = self.prepare_item(item)? else {
                continue;
            };
            if entry.fallback_group.is_none() {
                if let Some(&index) = references.get(&entry.remote_id) {
                    if let Err(reason) = prepared[index].merge_duplicate(entry) {
                        self.conflict.get_or_insert(reason);
                        self.blocked.insert(prepared[index].remote_id.clone());
                    }
                    continue;
                }
                references.insert(entry.remote_id.clone(), prepared.len());
            }
            *self
                .family_sizes
                .entry(entry.fallback_family.clone())
                .or_default() += 1;
            prepared.push(entry);
        }
        prepared.retain(|entry| !self.blocked.contains(&entry.remote_id));
        Ok(prepared)
    }

    fn prepare_item(&mut self, item: &Value) -> Result<Option<PreparedTransaction>, Failure> {
        let account = self.account;
        if !item.is_object() {
            return Err(Failure::Invalid);
        }
        if item["status"] != "BOOK" {
            return Ok(None);
        }
        let signed_cents = booked_amount(item, &account.currency)?;
        let amount_cents = signed_cents.abs();
        let day = item
            .get("booking_date")
            .filter(|v| json_truthy(v))
            .unwrap_or(&item["transaction_date"])
            .as_str()
            .and_then(parse_provider_date)
            .ok_or(Failure::Invalid)?;
        let (description, legacy_description) = description(item);
        let kind = kind(signed_cents);
        let fingerprint = transaction_fingerprint(
            account.account_id,
            &day.to_string(),
            &legacy_duplicates::movement_description(&description),
            amount_cents,
            kind,
        );
        let amount = format_cents(amount_cents);
        let material = |text: &str| {
            format!(
                "{}|{day}|{}|{amount}|{kind}",
                account.remote_uid,
                text.to_lowercase()
            )
        };
        let legacy_material = material(&description);
        let mut fallback_details = Map::new();
        for key in [
            "reference_number",
            "reference_number_schema",
            "value_date",
            "transaction_date",
        ] {
            if let Some(value) = item.get(key).filter(|v| has_detail(v)) {
                fallback_details.insert(key.into(), value.clone());
            }
        }
        let fallback_family = fallback_id(&legacy_material, &fallback_details);
        let post = &item["balance_after_transaction"];
        let group = if has_detail(post) {
            fallback_details.insert("balance_after_transaction".into(), post.clone());
            fallback_id(&legacy_material, &fallback_details)
        } else {
            fallback_family.clone()
        };
        let reference = item["entry_reference"].as_str().unwrap_or_default().trim();
        let (remote_id, ordinal) = if reference.is_empty() {
            let count = self.occurrences.entry(group.clone()).or_default();
            *count += 1;
            (fallback_remote_id(&group, *count), *count)
        } else {
            (format!("entry:{}", sha256(reference.as_bytes())), 1)
        };

        let mut legacy_remote_ids = Vec::new();
        if ordinal == 1 {
            if let Some(id) = item
                .get("transaction_id")
                .filter(|v| !v.is_null() && *v != "")
            {
                legacy_remote_ids.push(id.as_str().map_or_else(|| id.to_string(), str::to_owned));
            }
            legacy_remote_ids.push(sha256(legacy_material.as_bytes()));
            if !reference.is_empty() {
                legacy_remote_ids.push(group.clone());
            }
        }
        if let Some(old) = &legacy_description {
            let old_group = fallback_id(&material(old), &fallback_details);
            legacy_remote_ids.push(fallback_remote_id(&old_group, ordinal));
        }
        let balance = match (
            provider_money_text(&post["amount"]),
            post["currency"].as_str(),
        ) {
            (Some(amount), Some(currency)) => PostBalance {
                amount: Some(amount),
                currency: currency.into(),
                conflicted: false,
            },
            _ => PostBalance::default(),
        };
        Ok(Some(PreparedTransaction {
            remote_id,
            legacy_remote_ids,
            legacy_description,
            fallback_group: reference.is_empty().then_some(group),
            fallback_family,
            legacy_material,
            fallback_details,
            day,
            description,
            signed_cents,
            balance,
            fingerprint,
            bank_code: item
                .get("bank_transaction_code")
                .cloned()
                .unwrap_or_else(|| json!({})),
            raw_payload: item.clone(),
        }))
    }
}

fn booked_amount(item: &Value, expected_currency: &str) -> Result<i128, Failure> {
    let amount = item
        .get("transaction_amount")
        .filter(|v| !v.is_null() && !v.as_object().is_some_and(Map::is_empty))
        .unwrap_or(&item["amount"]);
    let amount_cents = provider_cents(&amount["amount"])
        .ok_or(Failure::Invalid)?
        .abs();
    let currency = amount["currency"]
        .as_str()
        .filter(|v| v.len() == 3 && v.bytes().all(|b| b.is_ascii_uppercase()))
        .ok_or(Failure::Invalid)?;
    if amount_cents == 0 {
        return Err(Failure::Message(
            "El banco devolvió un movimiento con importe cero.".into(),
        ));
    }
    let signed_cents = match item["credit_debit_indicator"].as_str() {
        Some("DBIT") => -amount_cents,
        Some("CRDT") => amount_cents,
        _ => return Err(Failure::Invalid),
    };
    if currency != expected_currency {
        return Err(Failure::Message(format!(
            "El banco devolvió un movimiento en {currency} para una cuenta {}. La sincronización se detuvo para que el movimiento no se omita ni se convierta de forma incorrecta.",
            expected_currency
        )));
    }
    Ok(signed_cents)
}

fn has_detail(value: &Value) -> bool {
    !value.is_null()
        && value != ""
        && !value.as_object().is_some_and(Map::is_empty)
        && !value.as_array().is_some_and(Vec::is_empty)
}

pub(super) fn in_fallback_family(row: &StoredTransaction, entry: &PreparedTransaction) -> bool {
    if !row.remote_id.starts_with("fallback:") {
        return false;
    }
    let group = row
        .remote_id
        .rsplit_once(':')
        .filter(|(prefix, suffix)| {
            prefix.matches(':').count() == 1 && suffix.parse::<usize>().is_ok()
        })
        .map_or(row.remote_id.as_str(), |(prefix, _)| prefix);
    if group == entry.fallback_family || row.raw_summary["fallback_family"] == entry.fallback_family
    {
        return true;
    }
    let Some(amount) = &row.balance.amount else {
        return false;
    };
    // Older IDs included the original balance spelling, sometimes with a different scale.
    let mut details = entry.fallback_details.clone();
    let mut matches = |amount: &str| {
        details.insert(
            "balance_after_transaction".into(),
            json!({"amount": amount, "currency": row.balance.currency}),
        );
        fallback_id(&entry.legacy_material, &details) == group
    };
    matches(amount)
        || cents(amount).is_some_and(|value| {
            let fixed = format_cents(value);
            matches(&fixed) || matches(fixed.trim_end_matches('0').trim_end_matches('.'))
        })
}

pub(super) fn fallback_remote_id(group: &str, ordinal: usize) -> String {
    if ordinal == 1 {
        group.into()
    } else {
        format!("{group}:{ordinal}")
    }
}

fn description(item: &Value) -> (String, Option<String>) {
    let pieces: Vec<_> = [&item["creditor"]["name"], &item["debtor"]["name"]]
        .into_iter()
        .chain(
            item["remittance_information"]
                .as_array()
                .into_iter()
                .flatten(),
        )
        .chain([&item["note"]])
        .filter_map(Value::as_str)
        .filter(|s| !s.is_empty())
        .collect();
    let text = if pieces.is_empty() {
        "Movimiento bancario".to_owned()
    } else {
        pieces.join(" · ")
    };
    let canonical = collapse_whitespace(&text).chars().take(240).collect();
    // Before Python whitespace parity, fallback remote IDs retained U+001C..U+001F.
    let legacy = text
        .contains(['\x1c', '\x1d', '\x1e', '\x1f'])
        .then(|| crate::connections::normalize_description(&text));
    (canonical, legacy)
}

fn parse_provider_date(value: &str) -> Option<NaiveDate> {
    ["%Y-%m-%d", "%Y%m%d", "%G-W%V-%u", "%GW%V%u"]
        .iter()
        .find_map(|format| NaiveDate::parse_from_str(value, format).ok())
        .filter(|date| (1..=9999).contains(&date.year()))
}

fn json_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|number| number != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(value) => !value.is_empty(),
        Value::Object(value) => !value.is_empty(),
    }
}

fn sha256(value: &[u8]) -> String {
    hex::encode(Sha256::digest(value))
}

fn fallback_id(material: &str, details: &Map<String, Value>) -> String {
    use std::fmt::Write;
    let mut hash = Sha256::new();
    hash.update(material);
    if !details.is_empty() {
        // Historical IDs use compact, sorted JSON with non-ASCII UTF-16 escapes.
        let mut escaped = String::from("|");
        for unit in serde_json::to_string(details)
            .expect("JSON object")
            .encode_utf16()
        {
            if unit < 128 {
                escaped.push(unit as u8 as char);
            } else {
                write!(escaped, "\\u{unit:04x}").expect("writing to a string");
            }
        }
        hash.update(escaped);
    }
    format!("fallback:{:x}", hash.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::model::BankAccount;

    fn account() -> BankAccount {
        BankAccount {
            id: 1,
            account_id: 4,
            remote_uid: "bank".into(),
            currency: "EUR".into(),
            last_transaction_date: None,
        }
    }

    #[test]
    fn booked_json_amounts_require_exact_cents_as_numbers_and_strings() {
        let account = account();
        let mut item = json!({
            "status":"BOOK","transaction_amount":{"currency":"EUR"},
            "credit_debit_indicator":"CRDT","booking_date":"2024-06-10"
        });
        for raw in ["1.00000000000000001", r#""1.00000000000000001""#] {
            let value = serde_json::from_slice(raw.as_bytes()).unwrap();
            item["transaction_amount"]["amount"] = value;
            assert!(
                matches!(
                    AccountImport::new(&account).prepare_item(&item),
                    Err(Failure::Invalid)
                ),
                "{raw}"
            );
            assert_eq!(
                crate::sync::money::decimal_text(&item["transaction_amount"]["amount"]).as_deref(),
                Some("1.00000000000000001")
            );
        }
        item["transaction_amount"]["amount"] = serde_json::from_slice(b"1.00").unwrap();
        let entry = AccountImport::new(&account)
            .prepare_item(&item)
            .unwrap()
            .unwrap();
        assert_eq!(entry.signed_cents, 100);
    }

    #[test]
    fn provider_separators_are_collapsed_before_the_movement_limit() {
        let account = account();
        let item = json!({
            "status":"BOOK", "transaction_amount":{"amount":"0042.500","currency":"EUR"},
            "credit_debit_indicator":"DBIT", "booking_date":"2026-06-10",
            "note":"\x1cCafé\x1d\x1econ\x1fleche"
        });
        let entry = AccountImport::new(&account)
            .prepare_item(&item)
            .unwrap()
            .unwrap();
        assert_eq!(entry.description, "Café con leche");
        assert_eq!(entry.legacy_description.as_deref(), item["note"].as_str());
        assert_eq!(
            entry.fingerprint,
            "d15394352a4c2f318e1bc7f6ceabcd5c830b2f884e48b6a6f7b401ac817f9c49"
        );
    }

    #[test]
    fn unicode_history_keeps_its_family_and_counts_occurrences_across_pages() {
        let account = account();
        let mut import = AccountImport::new(&account);
        let mut item = json!({
            "status":"BOOK","transaction_amount":{"amount":"3.45","currency":"EUR"},
            "credit_debit_indicator":"CRDT","booking_date":"2024-06-10",
            "note":"Café","reference_number":"référence-😀",
            "balance_after_transaction":{"amount":"957.50","currency":"EUR"}
        });
        // UTF-16 surrogate escapes, sorted keys and compact separators match the historical IDs.
        let group = "fallback:abad5db31796b89872aa0244f76475b5e5c16d9ce049ac46061839d0f07027a7";
        let family = "fallback:d225a06036c13388489bf0245175caf3329757f0e85e61ee17a4a2ec0266a298";
        let first = import.normalize_page(std::slice::from_ref(&item)).unwrap();
        assert_eq!(first[0].remote_id, group);
        assert_eq!(first[0].fallback_family, family);
        let repeat = import.normalize_page(std::slice::from_ref(&item)).unwrap();
        assert_eq!(repeat[0].remote_id, format!("{group}:2"));
        assert!(repeat[0].legacy_remote_ids.is_empty());
        item["entry_reference"] = json!(" first ");
        let promoted = import.normalize_page(&[item]).unwrap();
        assert_eq!(
            promoted[0].remote_id,
            "entry:a7937b64b8caa58f03721bb6bacf5c78cb235febe0e70b1b84cd99541461a08e"
        );
        assert!(promoted[0].legacy_remote_ids.iter().any(|id| id == group));
        assert_eq!(import.family_sizes[family], 3);
    }

    #[test]
    fn provider_dates_match_date_fromisoformat_forms() {
        for value in ["2026-12-08", "20261208", "2026-W50-2", "2026W502"] {
            assert_eq!(
                parse_provider_date(value),
                NaiveDate::from_ymd_opt(2026, 12, 8)
            );
        }
        for value in [
            "2026-12",
            "2026.12.08",
            "0000-01-01",
            "00000101",
            "9999-W52-7",
        ] {
            assert_eq!(parse_provider_date(value), None, "{value}");
        }
    }
}
