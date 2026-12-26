//! Stored values shared by the ledger and the standalone portable importer.

/// Maximum value representable by DecimalField(max_digits=14, decimal_places=2).
pub const MAX_TRANSACTION_CENTS: i128 = 99_999_999_999_999;

pub(crate) fn reconciliation(statement: i128, ledger: i128) -> Option<(i128, &'static str)> {
    let fits = |value: i128| value.unsigned_abs() <= MAX_TRANSACTION_CENTS as u128;
    let difference = statement.checked_sub(ledger)?;
    if !fits(statement) || !fits(ledger) || !fits(difference) {
        return None;
    }
    Some((
        difference,
        if difference == 0 {
            "reconciled"
        } else {
            "difference"
        },
    ))
}

pub(crate) fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub(crate) fn close_key(value: &str) -> Option<String> {
    canonical_uuid(value).filter(|uuid| value.len() == 32 || value.eq_ignore_ascii_case(uuid))
}

pub(crate) fn close_document(name: &str, value: &serde_json::Value) -> bool {
    if name == "report" {
        value.is_object()
    } else {
        value
            .as_array()
            .is_some_and(|rows| rows.iter().all(serde_json::Value::is_object))
    }
}

pub(crate) fn compact_uuid(value: &str) -> Option<String> {
    let compact = value.replace('-', "").to_ascii_lowercase();
    (compact.len() == 32 && compact.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(compact)
}

pub fn canonical_uuid(value: &str) -> Option<String> {
    let compact = compact_uuid(value)?;
    Some(format!(
        "{}-{}-{}-{}-{}",
        &compact[..8],
        &compact[8..12],
        &compact[12..16],
        &compact[16..20],
        &compact[20..]
    ))
}
