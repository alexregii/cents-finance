//! Shared by the standalone importers and the ledger. See `fingerprint_matches_django_normalization` in csv-import/src/lib.rs.
use sha2::{Digest, Sha256};

pub fn is_python_whitespace(c: char) -> bool {
    c.is_whitespace() || matches!(c, '\u{001c}'..='\u{001f}')
}

pub fn collapse_whitespace(description: &str) -> String {
    description
        .split(is_python_whitespace)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn normalized_description(description: &str) -> String {
    collapse_whitespace(&description.to_lowercase())
}

pub fn transaction_fingerprint(
    account_id: i64,
    date: &str,
    description: &str,
    amount_cents: impl Into<i128>,
    kind: &str,
) -> String {
    let cents = amount_cents.into();
    let description = normalized_description(description);
    let material = format!(
        "{account_id}|{date}|{description}|{}{}.{:02}|{kind}",
        if cents < 0 { "-" } else { "" },
        cents.unsigned_abs() / 100,
        cents.unsigned_abs() % 100,
    );
    format!("{:x}", Sha256::digest(material.as_bytes()))
}
