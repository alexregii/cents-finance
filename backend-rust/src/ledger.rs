pub(crate) mod account_summary;
pub mod accounts;
pub mod balances;
pub mod calendar;
pub mod catalog;
pub mod category_summary;
pub mod reporting;
pub(crate) mod transaction_summary;
pub(crate) mod transactions;
pub(crate) mod write_receipt;

use crate::django_form::decimal_digit_value;
pub use crate::django_form::django_form_integer;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cmp::Ordering;
use std::collections::HashMap;

/// SQLite's built-in lower() only folds ASCII characters.
pub(crate) fn register_ledger_lower(conn: &rusqlite::Connection) -> rusqlite::Result<()> {
    use rusqlite::functions::FunctionFlags;
    let flags = FunctionFlags::SQLITE_UTF8
        | FunctionFlags::SQLITE_DETERMINISTIC
        | FunctionFlags::SQLITE_DIRECTONLY;
    conn.create_scalar_function("ledger_lower", 1, flags, |ctx| {
        Ok(ctx.get::<String>(0)?.to_lowercase())
    })
}

/// Full text for payment matching. Unlike persisted fingerprints, this
/// historically uses Rust's whitespace classes rather than Python's.
pub(crate) fn normalize_match_text(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Rules and subscription identities use the first 180 normalized characters.
pub fn rule_concept(value: &str) -> String {
    normalize_match_text(value).chars().take(180).collect()
}

/// Only a lock conflict makes an otherwise valid write retryable.
pub fn is_contention(error: &rusqlite::Error) -> bool {
    matches!(
        error.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
    )
}

/// Publish a mutation only once the write and its readback both succeed.
pub fn write<T, E: From<rusqlite::Error>>(
    db: &mut rusqlite::Connection,
    apply: impl FnOnce(&mut rusqlite::Transaction<'_>) -> Result<T, E>,
) -> Result<T, E> {
    let mut tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let result = apply(&mut tx)?;
    tx.commit()?;
    Ok(result)
}

/// Writes that can also participate in a larger unit of work. A standalone
/// connection reserves the writer before reading. An outer transaction keeps
/// its commit and can recover from a failed operation via a savepoint.
/// The connection owner configures the busy handler or timeout. Mutations
/// must neither override it nor acquire a read snapshot before this call.
pub trait WriteScope {
    fn atomic<T, E: From<rusqlite::Error>>(
        &mut self,
        apply: impl FnOnce(&rusqlite::Connection) -> Result<T, E>,
    ) -> Result<T, E>;
}

impl WriteScope for rusqlite::Connection {
    fn atomic<T, E: From<rusqlite::Error>>(
        &mut self,
        apply: impl FnOnce(&rusqlite::Connection) -> Result<T, E>,
    ) -> Result<T, E> {
        if self.is_autocommit() {
            self.pragma_update(None, "foreign_keys", true)?;
            write(self, |tx| apply(tx))
        } else {
            nested_write(self.savepoint()?, apply)
        }
    }
}

impl WriteScope for rusqlite::Transaction<'_> {
    fn atomic<T, E: From<rusqlite::Error>>(
        &mut self,
        apply: impl FnOnce(&rusqlite::Connection) -> Result<T, E>,
    ) -> Result<T, E> {
        nested_write(self.savepoint()?, apply)
    }
}

impl WriteScope for rusqlite::Savepoint<'_> {
    fn atomic<T, E: From<rusqlite::Error>>(
        &mut self,
        apply: impl FnOnce(&rusqlite::Connection) -> Result<T, E>,
    ) -> Result<T, E> {
        nested_write(self.savepoint()?, apply)
    }
}

fn nested_write<T, E: From<rusqlite::Error>>(
    savepoint: rusqlite::Savepoint<'_>,
    apply: impl FnOnce(&rusqlite::Connection) -> Result<T, E>,
) -> Result<T, E> {
    // Upgrade an outer deferred transaction before the first financial read.
    savepoint.execute(
        "UPDATE ledger_transaction SET archived=archived WHERE 0",
        [],
    )?;
    let result = apply(&savepoint)?;
    savepoint.commit()?;
    Ok(result)
}

/// A skipped one-row write is an error too (for example RAISE(IGNORE)).
pub fn write_one(
    db: &rusqlite::Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> rusqlite::Result<()> {
    match db.execute(sql, params)? {
        1 => Ok(()),
        changed => Err(rusqlite::Error::StatementChangedRows(changed)),
    }
}

/// Stored UTC timestamps may be offset-aware or use SQLite's naive UTC format.
pub fn timestamp_utc(raw: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    chrono::DateTime::parse_from_rfc3339(raw)
        .map(|dt| dt.to_utc())
        .or_else(|_| {
            chrono::NaiveDateTime::parse_from_str(raw, "%Y-%m-%d %H:%M:%S%.f")
                .map(|dt| dt.and_utc())
        })
        .ok()
}

pub fn datetime_madrid(raw: &str) -> Option<String> {
    timestamp_utc(raw).map(|dt| {
        dt.with_timezone(&crate::ledger::calendar::zone())
            .to_rfc3339()
    })
}

pub fn canonical_uuid(value: &str) -> Option<String> {
    let compact = value.replace('-', "").to_ascii_lowercase();
    if compact.len() != 32 || !compact.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(format!(
        "{}-{}-{}-{}-{}",
        &compact[..8],
        &compact[8..12],
        &compact[12..16],
        &compact[16..20],
        &compact[20..]
    ))
}

/// Account and category timestamps include all six fractional digits when present.
pub fn category_api_datetime(value: Option<&str>) -> String {
    let Some(raw) = value else {
        return String::new();
    };
    timestamp_utc(raw)
        .map(|d| format_category_datetime(d.with_timezone(&crate::ledger::calendar::zone())))
        .unwrap_or_else(|| raw.to_owned())
}

pub(crate) fn format_category_datetime(value: chrono::DateTime<chrono_tz::Tz>) -> String {
    let format = if value.timestamp_subsec_micros() == 0 {
        "%Y-%m-%dT%H:%M:%S%:z"
    } else {
        "%Y-%m-%dT%H:%M:%S%.6f%:z"
    };
    value.format(format).to_string()
}

pub fn datetime_madrid_or_empty(raw: &str) -> String {
    datetime_madrid(raw).unwrap_or_default()
}

/// A monetary amount in exact euro cents.
///
/// SQLite `DECIMAL` values must be read as text (`CAST(column AS TEXT)`) and
/// converted with [`cents_from_sqlite_text`]; reading them as `f64` can change cents.
pub type Cents = i128;
pub type CategoryAmount = (Option<i64>, Cents);

/// Fixed scale for SQLite, export and snapshot fields, including negative sub-euro amounts.
pub fn format_cents(cents: Cents) -> String {
    fixed_decimal(cents, 100, 2)
}

// Compute only the fractional part at the target scale. Multiplying the whole
// amount first could overflow on large or negative aggregate balances.
fn fixed_decimal(units: i128, per_whole: u128, digits: usize) -> String {
    let sign = if units < 0 { "-" } else { "" };
    let magnitude = units.unsigned_abs();
    let fraction = (magnitude % per_whole) * (10u128.pow(digits as u32) / per_whole);
    format!("{sign}{}.{fraction:0digits$}", magnitude / per_whole)
}

/// A total may exceed the exact integer range of f64. Keep at least one decimal
/// place, including for whole amounts, as in the original API.
fn decimal_json(mut decimal: String) -> Value {
    while decimal.ends_with('0') && !decimal.ends_with(".0") {
        decimal.pop();
    }
    Value::Number(decimal.parse().expect("fixed decimal is a JSON number"))
}

pub fn money_json(cents: Cents) -> Value {
    decimal_json(format_cents(cents))
}

pub(crate) fn half_cents_json(halves: i128) -> Value {
    decimal_json(fixed_decimal(halves, 200, 3))
}

pub(crate) fn quarter_cents_json(quarters: i128) -> Value {
    decimal_json(fixed_decimal(quarters, 400, 4))
}

pub(crate) fn format_ten_thousandths(hundredths_of_a_cent: i128) -> String {
    fixed_decimal(hundredths_of_a_cent, 10_000, 4)
}

pub(crate) fn percent_text(tenths: i128) -> String {
    fixed_decimal(tenths, 10, 1)
}

pub(crate) fn percent_number(tenths: i128) -> Value {
    decimal_json(percent_text(tenths))
}

/// Read CAST(amount AS TEXT) through rusqlite so row, nullable-column and
/// aggregate errors keep the original column index. A REAL is never coerced.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SqlCents(pub Cents);

impl rusqlite::types::FromSql for SqlCents {
    fn column_result(value: rusqlite::types::ValueRef<'_>) -> rusqlite::types::FromSqlResult<Self> {
        cents_from_sqlite_text(value.as_str()?)
            .map(Self)
            .map_err(|error| rusqlite::types::FromSqlError::Other(Box::new(error)))
    }
}

/// Lists and nested projections must see one version of balances and movements.
/// Reuse the caller's transaction, including during writes and dashboard reads.
pub fn read_snapshot(
    db: &rusqlite::Connection,
) -> rusqlite::Result<Option<rusqlite::Transaction<'_>>> {
    db.is_autocommit()
        .then(|| db.unchecked_transaction())
        .transpose()
}

/// Maximum value representable by the Django `DecimalField(max_digits=14, decimal_places=2)`.
pub const MAX_TRANSACTION_CENTS: Cents = 99_999_999_999_999;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LedgerError {
    Overflow,
    InvalidAmount,
}

impl std::fmt::Display for LedgerError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Overflow => {
                formatter.write_str("ledger amount exceeds the supported integer range")
            }
            Self::InvalidAmount => {
                formatter.write_str("SQLite money value is not an exact cent amount")
            }
        }
    }
}

impl std::error::Error for LedgerError {}

pub enum AmountParseError {
    Invalid,
    DecimalPlaces,
    Digits,
    WholeDigits,
}

impl AmountParseError {
    pub fn form_message(self) -> &'static str {
        match self {
            Self::Invalid => "Introduzca un número.",
            Self::DecimalPlaces => "Asegúrese de que no haya más de 2 dígitos decimales.",
            Self::Digits => "Asegúrese de que no haya más de 14 dígitos en total.",
            Self::WholeDigits => {
                "Asegúrese de que no haya más de 12 dígitos antes del punto decimal."
            }
        }
    }
}

/// Legacy admin and savings forms prioritize decimal places and count the
/// exponent of zero. They accept ASCII digits without the Decimal separators.
pub fn parse_form_amount(raw: &str) -> Result<Cents, AmountParseError> {
    let value = raw.trim();
    let (mantissa, exponent) = match value.split_once(['e', 'E']) {
        Some((mantissa, exponent)) => (
            mantissa,
            exponent
                .parse::<i64>()
                .map_err(|_| AmountParseError::Invalid)?,
        ),
        None => (value, 0),
    };
    let (digits, fraction) = coefficient(mantissa).ok_or(AmountParseError::Invalid)?;
    let scale = fraction
        .checked_sub(exponent)
        .ok_or(AmountParseError::Digits)?;
    if scale > 2 {
        return Err(AmountParseError::DecimalPlaces);
    }
    let whole = (digits.len() as i64).saturating_sub(scale).max(0);
    if whole.saturating_add(scale.max(0)) > 14 {
        return Err(AmountParseError::Digits);
    }
    if whole > 12 {
        return Err(AmountParseError::WholeDigits);
    }
    exact_cents(&digits, 2 - scale, value.starts_with('-')).map_err(|_| AmountParseError::Invalid)
}

/// Validate the syntax and precision of Django's optional money form field.
pub fn django_money_field(value: Option<&Value>) -> Result<Option<Cents>, &'static str> {
    django_money_field_errors(value, false).map_err(|errors| errors[0])
}

/// Validate Django's positive money field, including simultaneous bound and precision errors.
pub fn django_positive_money_field(
    value: Option<&Value>,
) -> Result<Option<Cents>, Vec<&'static str>> {
    django_money_field_errors(value, true)
}

fn django_money_field_errors(
    value: Option<&Value>,
    positive: bool,
) -> Result<Option<Cents>, Vec<&'static str>> {
    let Some(value) = django_decimal_input(value).map_err(|error| vec![error])? else {
        return Ok(None);
    };
    let mut errors = Vec::new();
    if positive
        && (value.coefficient.is_empty()
            || value.normalized.starts_with('-')
            || (value.coefficient.len() as i64).saturating_sub(value.scale) < -1)
    {
        errors.push("Asegúrese de que este valor es mayor o igual a 0.01.");
    }
    if value.digits > 14 {
        errors.push("Asegúrese de que no haya más de 14 dígitos en total.");
    } else if value.decimals > 2 {
        errors.push("Asegúrese de que no haya más de 2 dígitos decimales.");
    } else if value.digits - value.decimals > 12 {
        errors.push("Asegúrese de que no haya más de 12 dígitos antes del punto decimal.");
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    if value.coefficient.is_empty() {
        return Ok(Some(0));
    }
    value
        .exact_cents()
        .map(Some)
        .map_err(|_| vec!["Introduzca un número."])
}

pub(crate) struct DjangoDecimalInput {
    pub normalized: String,
    pub digits: i64,
    pub decimals: i64,
    coefficient: String,
    scale: i64,
}

pub(crate) fn django_decimal_input(
    value: Option<&Value>,
) -> Result<Option<DjangoDecimalInput>, &'static str> {
    const INVALID: &str = "Introduzca un número.";
    let raw = match value {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(value)) if value.is_empty() => return Ok(None),
        Some(Value::Array(value)) if value.is_empty() => return Ok(None),
        Some(Value::Object(value)) if value.is_empty() => return Ok(None),
        Some(Value::String(value)) => normalize_decimal(value),
        Some(Value::Number(value)) => value.to_string(),
        _ => return Err(INVALID),
    };
    parse_normalized_decimal(raw).map(Some).ok_or(INVALID)
}

pub(crate) fn normalize_decimal(value: &str) -> String {
    value
        .trim()
        .chars()
        .filter(|&character| character != '_')
        .map(|character| {
            decimal_digit_value(character).map_or(character, |digit| char::from(b'0' + digit))
        })
        .collect()
}

/// Validate one decimal mantissa. Preserve fractional zeros for forms that count them.
fn coefficient(mantissa: &str) -> Option<(String, i64)> {
    let unsigned = mantissa.strip_prefix(['+', '-']).unwrap_or(mantissa);
    let (whole, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    if whole.is_empty() && fraction.is_empty()
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|d| d.is_ascii_digit())
    {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    let digits = if whole.is_empty() {
        fraction.trim_start_matches('0').to_owned()
    } else {
        format!("{whole}{fraction}")
    };
    Some((digits, fraction.len() as i64))
}

pub(crate) fn parse_normalized_decimal(raw: String) -> Option<DjangoDecimalInput> {
    let (mantissa, exponent) = match raw.split_once(['e', 'E']) {
        Some((mantissa, exponent)) => (mantissa, exponent.parse::<i64>().ok()?),
        None => (raw.as_str(), 0),
    };
    let (coefficient, fraction) = coefficient(mantissa)?;
    // Django counts trailing decimal zeros and applies the exponent before checking precision.
    let significant_digits = coefficient.len() as i64;
    let scale = fraction.saturating_sub(exponent);
    let decimals = scale.max(0);
    let digits = if significant_digits == 0 {
        decimals.max(1)
    } else {
        significant_digits
            .saturating_add(scale.saturating_neg().max(0))
            .max(decimals)
    };
    Some(DjangoDecimalInput {
        normalized: raw,
        digits,
        decimals,
        coefficient,
        scale,
    })
}

/// Apply Python Decimal's default quantization to two decimal places.
/// A quiet NaN remains non-finite (`Ok(None)`); invalid conversions fail.
pub fn quantize_django_cents(raw: &str) -> Result<Option<Cents>, LedgerError> {
    quantize_django(raw, 2)
}

pub(crate) fn quantize_django(raw: &str, places: u8) -> Result<Option<i128>, LedgerError> {
    let raw = normalize_decimal(raw);
    let unsigned = raw.strip_prefix(['+', '-']).unwrap_or(&raw);
    if unsigned
        .get(..3)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("nan"))
        && unsigned[3..].bytes().all(|byte| byte.is_ascii_digit())
    {
        return Ok(None);
    }
    let invalid = LedgerError::InvalidAmount;
    let decimal = parse_normalized_decimal(raw).ok_or(invalid.clone())?;
    let digits = decimal.coefficient;
    let scale = decimal.scale;
    let negative = decimal.normalized.starts_with('-');
    if digits.is_empty() {
        return Ok(Some(0));
    }
    // Include the fractional digits in the default Decimal precision of 28.
    let width = (digits.len() as i64).saturating_add(i64::from(places).saturating_sub(scale));
    if width < 0 {
        return Ok(Some(0));
    }
    if width > 28 {
        return Err(invalid);
    }
    let kept = usize::min(width as usize, digits.len());
    let mut units = if kept == 0 {
        0
    } else {
        digits[..kept]
            .parse::<i128>()
            .map_err(|_| invalid.clone())?
    };
    if let Some((first, rest)) = digits.as_bytes()[kept..].split_first() {
        let above_half =
            *first > b'5' || (*first == b'5' && rest.iter().any(|&digit| digit != b'0'));
        units += i128::from(above_half || (*first == b'5' && units % 2 != 0));
    } else {
        units *= 10_i128.pow(width as u32 - kept as u32);
    }
    if units >= 10_i128.pow(28) {
        return Err(invalid);
    }
    Ok(Some(if negative { -units } else { units }))
}

pub(crate) fn django_form_date(value: &str) -> Option<chrono::NaiveDate> {
    let value = value.trim();
    let (year, month, day, short_year) = if let Some((day, rest)) = value.split_once('/') {
        let (month, year) = rest.split_once('/')?;
        (year, month, day, true)
    } else {
        let (year, rest) = value.split_once('-')?;
        let (month, day) = rest.split_once('-')?;
        (year, month, day, false)
    };
    if !(year.len() == 4 || (short_year && year.len() == 2))
        || [month, day]
            .iter()
            .any(|part| part.is_empty() || part.len() > 2)
        || ![year, month, day]
            .iter()
            .all(|part| part.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return None;
    }
    let year_number = year.parse::<i32>().ok()?;
    let year = if year.len() == 2 {
        year_number + if year_number < 69 { 2000 } else { 1900 }
    } else {
        year_number
    };
    if year == 0 {
        return None;
    }
    chrono::NaiveDate::from_ymd_opt(year, month.parse().ok()?, day.parse().ok()?)
}

/// Convert SQLite's decimal text representation to exact integer cents.
///
/// Callers should select decimal columns as `CAST(amount AS TEXT)`, never as
/// `REAL`/`f64`. Extra fractional zeroes and scientific notation are accepted.
/// SQLite `REAL` values within the model's range may expose at most 17
/// significant digits; sub-cent residue at that precision is rounded only
/// when it is within 0.0001 of the nearest cent.
pub fn cents_from_sqlite_text(value: &str) -> Result<Cents, LedgerError> {
    match parse_sqlite_decimal_exact(value) {
        Ok(cents) => Ok(cents),
        Err(LedgerError::InvalidAmount) => parse_sqlite_float_noise(value),
        Err(error) => Err(error),
    }
}

fn parse_sqlite_decimal_exact(value: &str) -> Result<Cents, LedgerError> {
    let value = value.trim();
    let (mantissa, exponent) = match value.split_once(['e', 'E']) {
        Some((mantissa, exponent)) => (
            mantissa,
            exponent.parse::<i32>().map_err(|_| LedgerError::Overflow)?,
        ),
        None => (value, 0),
    };
    let (digits, fraction) = coefficient(mantissa).ok_or(LedgerError::InvalidAmount)?;
    if digits.is_empty() {
        return Ok(0);
    }
    let shift = exponent
        .checked_sub(i32::try_from(fraction).map_err(|_| LedgerError::Overflow)?)
        .and_then(|scale| scale.checked_add(2))
        .ok_or(LedgerError::Overflow)?;
    exact_cents(&digits, shift.into(), value.starts_with('-'))
}

impl DjangoDecimalInput {
    pub(crate) fn exact_cents(&self) -> Result<Cents, LedgerError> {
        let shift = 2_i64.checked_sub(self.scale).ok_or(LedgerError::Overflow)?;
        exact_cents(&self.coefficient, shift, self.normalized.starts_with('-'))
    }
}

fn exact_cents(digits: &str, shift: i64, negative: bool) -> Result<Cents, LedgerError> {
    if digits.is_empty() {
        return Ok(0);
    }
    let kept = if shift < 0 {
        let cut = digits
            .len()
            .checked_sub(usize::try_from(shift.unsigned_abs()).map_err(|_| LedgerError::Overflow)?)
            .ok_or(LedgerError::InvalidAmount)?;
        if digits.as_bytes()[cut..].iter().any(|&digit| digit != b'0') {
            return Err(LedgerError::InvalidAmount);
        }
        &digits[..cut]
    } else {
        digits
    };
    // Parse the sign too, since abs(i128::MIN) cannot fit into i128.
    let cents = if negative {
        format!("-{kept}").parse::<Cents>()
    } else {
        kept.parse::<Cents>()
    }
    .map_err(|_| LedgerError::Overflow)?;
    if shift <= 0 {
        return Ok(cents);
    }
    let multiplier = 10_i128
        .checked_pow(u32::try_from(shift).map_err(|_| LedgerError::Overflow)?)
        .ok_or(LedgerError::Overflow)?;
    cents.checked_mul(multiplier).ok_or(LedgerError::Overflow)
}

fn parse_sqlite_float_noise(value: &str) -> Result<Cents, LedgerError> {
    let value = value.trim();
    if value.contains(['e', 'E']) {
        return Err(LedgerError::InvalidAmount);
    }
    let (negative, value) = match value.as_bytes().first() {
        Some(b'-') => (true, &value[1..]),
        Some(b'+') => (false, &value[1..]),
        _ => (false, value),
    };
    let (whole, fraction) = value.split_once('.').unwrap_or((value, ""));
    if whole.is_empty()
        || !whole.bytes().all(|byte| byte.is_ascii_digit())
        || !fraction.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(LedgerError::InvalidAmount);
    }
    let digits = format!("{whole}{fraction}");
    let significant = digits.trim_start_matches('0');
    if !(16..=17).contains(&significant.len()) {
        return Err(LedgerError::InvalidAmount);
    }
    let magnitude = significant
        .parse::<u128>()
        .map_err(|_| LedgerError::Overflow)?;
    let scale = fraction
        .len()
        .checked_sub(2)
        .ok_or(LedgerError::InvalidAmount)?;
    if scale == 0 {
        return Err(LedgerError::InvalidAmount);
    }
    let divisor = 10_u128
        .checked_pow(u32::try_from(scale).map_err(|_| LedgerError::Overflow)?)
        .ok_or(LedgerError::Overflow)?;
    let whole_cents = magnitude / divisor;
    let remainder = magnitude % divisor;
    let distance = remainder.min(divisor - remainder);
    if distance > divisor / 100 || whole_cents > MAX_TRANSACTION_CENTS as u128 {
        return Err(LedgerError::InvalidAmount);
    }
    let rounded = whole_cents + u128::from(remainder * 2 >= divisor);
    if rounded > MAX_TRANSACTION_CENTS as u128 {
        return Err(LedgerError::Overflow);
    }
    let rounded = i128::try_from(rounded).map_err(|_| LedgerError::Overflow)?;
    if negative {
        rounded.checked_neg().ok_or(LedgerError::Overflow)
    } else {
        Ok(rounded)
    }
}

pub fn signed_amount(kind: &str, amount: Cents) -> Result<Cents, LedgerError> {
    if matches!(kind, "expense" | "transfer_out") {
        amount.checked_neg().ok_or(LedgerError::Overflow)
    } else {
        Ok(amount)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AllocationPart {
    pub id: i64,
    pub category_id: Option<i64>,
    pub amount: Cents,
    pub position: u16,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Movement {
    pub id: i64,
    pub kind: String,
    pub amount: Cents,
    /// ISO `YYYY-MM-DD`; lexical ordering is chronological for this format.
    pub date: String,
    /// Timestamp from an adapter; valid ISO forms are ordered by instant.
    /// Offsetless values must be normalized by the adapter to UTC before entry here.
    pub created_at: Option<String>,
    pub account_id: i64,
    pub archived: bool,
    pub transfer_group: Option<String>,
    pub category_id: Option<i64>,
    /// Rows are ordered by `(position, id)`, as in `TransactionAllocation.Meta`.
    pub allocations: Vec<AllocationPart>,
}

/// A confirmed fee can split a bank debit into two postings. The gross debit
/// must itself fit the transaction limit, including for historical bank rows.
pub fn bank_transfer_fee(debit: Cents, credit: Cents) -> Option<Cents> {
    (credit > 0 && credit <= debit && debit <= MAX_TRANSACTION_CENTS).then(|| debit - credit)
}

pub fn is_valid_transfer_pair(outgoing: &Movement, incoming: &Movement) -> bool {
    outgoing.transfer_group.as_ref().is_some_and(|group| {
        !group.is_empty()
            && incoming.transfer_group.as_ref() == Some(group)
            && outgoing.kind == "transfer_out"
            && incoming.kind == "transfer_in"
            && (1..=MAX_TRANSACTION_CENTS).contains(&outgoing.amount)
            && outgoing.amount == incoming.amount
            && outgoing.account_id != incoming.account_id
            && outgoing.archived == incoming.archived
    })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkedRefund {
    pub refund: Movement,
    pub expense: Movement,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefundAllocation {
    pub refund: Movement,
    pub expense: Movement,
    pub applied: Cents,
    pub extra: Cents,
    pub category_applied: Vec<CategoryAmount>,
    pub extra_by_category: Vec<CategoryAmount>,
    pub split_expense: bool,
    pub extra_follows_refund_allocations: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeriodTotals {
    pub income: Cents,
    pub gross_expense: Cents,
    pub refunds_applied: Cents,
    pub net_expense: Cents,
    pub analytical_result: Cents,
}

/// Integer division with ties to even. Compare the remainder with the
/// complementary distance to avoid doubling or negating an i128 at its limit.
pub(crate) fn round_div_even(numerator: i128, denominator: i128) -> Result<i128, LedgerError> {
    let q = numerator
        .checked_div(denominator)
        .ok_or(LedgerError::Overflow)?;
    let remainder = (numerator % denominator).unsigned_abs();
    let complement = denominator.unsigned_abs() - remainder;
    if remainder > complement || (remainder == complement && q % 2 != 0) {
        q.checked_add(numerator.signum() * denominator.signum())
            .ok_or(LedgerError::Overflow)
    } else {
        Ok(q)
    }
}

pub(crate) fn percentage_tenths(numerator: Cents, denominator: Cents) -> Result<i128, LedgerError> {
    if denominator == 0 {
        return Ok(0);
    }
    round_div_even(
        numerator.checked_mul(1000).ok_or(LedgerError::Overflow)?,
        denominator,
    )
}

pub fn period_totals(
    income: Cents,
    gross_expense: Cents,
    refunds_applied: Cents,
) -> Result<PeriodTotals, LedgerError> {
    let net_expense = gross_expense
        .checked_sub(refunds_applied)
        .ok_or(LedgerError::Overflow)?;
    let analytical_result = income
        .checked_sub(net_expense)
        .ok_or(LedgerError::Overflow)?;
    Ok(PeriodTotals {
        income,
        gross_expense,
        refunds_applied,
        net_expense,
        analytical_result,
    })
}

fn allocation_rows(movement: &Movement) -> Vec<AllocationPart> {
    let mut rows = movement.allocations.clone();
    rows.sort_by_key(|row| (row.position, row.id));
    rows
}

fn proportional_parts(
    target: Cents,
    remaining_parts: &mut [(Option<i64>, Cents, u16)],
) -> Result<Vec<CategoryAmount>, LedgerError> {
    let total = remaining_parts.iter().try_fold(0_i128, |total, part| {
        total.checked_add(part.1).ok_or(LedgerError::Overflow)
    })?;
    if target <= 0 || total <= 0 {
        return Ok(Vec::new());
    }
    let mut rounded = Vec::with_capacity(remaining_parts.len());
    let mut rounded_total = 0_i128;
    for (category, amount, position) in remaining_parts.iter() {
        let numerator = target.checked_mul(*amount).ok_or(LedgerError::Overflow)?;
        let quotient = numerator / total;
        let remainder = numerator % total;
        rounded_total = rounded_total
            .checked_add(quotient)
            .ok_or(LedgerError::Overflow)?;
        rounded.push((*category, quotient, remainder, *position));
    }
    let cents_left = target
        .checked_sub(rounded_total)
        .ok_or(LedgerError::Overflow)?;
    if cents_left < 0 || cents_left > rounded.len() as i128 {
        return Err(LedgerError::Overflow);
    }
    let cents_left = usize::try_from(cents_left).map_err(|_| LedgerError::Overflow)?;
    let mut order: Vec<usize> = (0..rounded.len()).collect();
    order.sort_by(|left, right| {
        rounded[*right]
            .2
            .cmp(&rounded[*left].2)
            .then_with(|| rounded[*left].3.cmp(&rounded[*right].3))
            .then_with(|| left.cmp(right))
    });
    for index in order.into_iter().take(cents_left) {
        rounded[index].1 = rounded[index]
            .1
            .checked_add(1)
            .ok_or(LedgerError::Overflow)?;
    }
    // Historical splits can repeat a category. Debit each original position
    // before omitting zero-value rows from the public allocation.
    for (i, &(_, amount, _, _)) in rounded.iter().enumerate() {
        if amount > 0 {
            let part = &mut remaining_parts[i];
            part.1 = part.1.checked_sub(amount).ok_or(LedgerError::Overflow)?;
        }
    }
    Ok(rounded
        .into_iter()
        .filter_map(|(category, amount, _, _)| (amount > 0).then_some((category, amount)))
        .collect())
}

fn extra_parts_for_refund(
    refund: &Movement,
    extra: Cents,
    fallback_category_id: Option<i64>,
) -> Result<(Vec<CategoryAmount>, bool), LedgerError> {
    if extra <= 0 {
        return Ok((Vec::new(), !refund.allocations.is_empty()));
    }
    let rows = allocation_rows(refund);
    if rows.is_empty() {
        return Ok((vec![(fallback_category_id, extra)], false));
    }
    let mut parts: Vec<_> = rows
        .iter()
        .map(|row| (row.category_id, row.amount, row.position))
        .collect();
    Ok((proportional_parts(extra, &mut parts)?, true))
}

fn refund_order(left: &LinkedRefund, right: &LinkedRefund) -> Ordering {
    left.expense
        .id
        .cmp(&right.expense.id)
        .then_with(|| left.refund.date.cmp(&right.refund.date))
        .then_with(|| compare_created_at(&left.refund.created_at, &right.refund.created_at))
        .then_with(|| left.refund.id.cmp(&right.refund.id))
}

fn compare_created_at(left: &Option<String>, right: &Option<String>) -> Ordering {
    // Keep missing values first. Sort parseable times by instant, then
    // unparseable text lexically. A pairwise fallback can form cycles.
    let (Some(a), Some(b)) = (left, right) else {
        return left.cmp(right);
    };
    match (movement_timestamp(a), movement_timestamp(b)) {
        (Some(a), Some(b)) => a.cmp(&b),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => a.cmp(b),
    }
}

/// Compare valid timestamps to the microsecond. Only unparseable historical
/// values retain lexical ordering among themselves.
fn movement_timestamp(raw: &str) -> Option<chrono::NaiveDateTime> {
    let date = calendar::complete_date(raw.get(..10)?)?;
    if !matches!(raw.as_bytes().get(10), Some(b'T' | b' ')) {
        return None;
    }
    let time = raw.get(11..)?;
    if time.as_bytes().get(8) == Some(&b'.')
        && !time.as_bytes().get(9).is_some_and(u8::is_ascii_digit)
    {
        return None;
    }
    clock_utc(date, time)
}

/// Clocks in stored movements and reconciliation snapshots use HH:MM:SS,
/// at most six fractional digits and an optional Z or numeric offset.
fn clock_utc(date: chrono::NaiveDate, time: &str) -> Option<chrono::NaiveDateTime> {
    if !time.is_ascii() {
        return None;
    }
    let (clock, offset) = if let Some(stripped) = time.strip_suffix('Z') {
        (stripped, 0)
    } else if let Some(at) = time.find(['+', '-']) {
        let (clock, zone) = time.split_at(at);
        if zone.len() != 6
            || zone.as_bytes()[3] != b':'
            || !zone[1..3]
                .bytes()
                .chain(zone[4..].bytes())
                .all(|b| b.is_ascii_digit())
        {
            return None;
        }
        let hour = zone[1..3].parse::<i64>().ok()?;
        let minute = zone[4..].parse::<i64>().ok()?;
        if hour > 23 || minute > 59 {
            return None;
        }
        (
            clock,
            (hour * 60 + minute) * if zone.starts_with('-') { -1 } else { 1 },
        )
    } else {
        (time, 0)
    };
    let (clock, fraction) = clock.split_once('.').unwrap_or((clock, ""));
    let digits = |s: &str| s.bytes().all(|d| d.is_ascii_digit());
    if clock.len() != 8
        || clock.as_bytes()[2] != b':'
        || clock.as_bytes()[5] != b':'
        || !digits(&clock[..2])
        || !digits(&clock[3..5])
        || !digits(&clock[6..])
        || !digits(fraction)
        || fraction.len() > 6
    {
        return None;
    }
    let micros = if fraction.is_empty() {
        0
    } else {
        fraction.parse::<u32>().ok()? * 10_u32.pow(6 - fraction.len() as u32)
    };
    date.and_hms_micro_opt(
        clock[..2].parse().ok()?,
        clock[3..5].parse().ok()?,
        clock[6..].parse().ok()?,
        micros,
    )?
    .checked_sub_signed(chrono::TimeDelta::minutes(offset))
}

fn refund_amounts(remaining: Cents, returned: Cents) -> Result<(Cents, Cents), LedgerError> {
    let applied = returned.min(remaining.max(0));
    let extra = returned.checked_sub(applied).ok_or(LedgerError::Overflow)?;
    Ok((applied, extra))
}

pub fn allocate_refunds(refunds: &[LinkedRefund]) -> Result<Vec<RefundAllocation>, LedgerError> {
    let mut ordered = refunds.to_vec();
    ordered.sort_by(refund_order);
    let mut remaining_by_expense = HashMap::<i64, Cents>::new();
    let mut remaining_by_category = HashMap::<i64, Vec<(Option<i64>, Cents, u16)>>::new();
    let mut allocations = Vec::with_capacity(ordered.len());

    for linked in ordered {
        let refund = linked.refund;
        let expense = linked.expense;
        if expense.kind != "expense" || refund.date < expense.date {
            let extra = refund.amount;
            let (extra_by_category, follows) =
                extra_parts_for_refund(&refund, extra, expense.category_id)?;
            allocations.push(RefundAllocation {
                refund,
                expense,
                applied: 0,
                extra,
                category_applied: Vec::new(),
                extra_by_category,
                split_expense: false,
                extra_follows_refund_allocations: follows,
            });
            continue;
        }

        let expense_rows = allocation_rows(&expense);
        if expense_rows.is_empty() {
            let remaining = remaining_by_expense
                .entry(expense.id)
                .or_insert(expense.amount);
            let (applied, extra) = refund_amounts(*remaining, refund.amount)?;
            *remaining = remaining
                .checked_sub(applied)
                .ok_or(LedgerError::Overflow)?;
            let category_applied = if applied > 0 {
                vec![(expense.category_id, applied)]
            } else {
                Vec::new()
            };
            let (extra_by_category, follows) =
                extra_parts_for_refund(&refund, extra, expense.category_id)?;
            allocations.push(RefundAllocation {
                refund,
                expense,
                applied,
                extra,
                category_applied,
                extra_by_category,
                split_expense: false,
                extra_follows_refund_allocations: follows,
            });
            continue;
        }

        let remaining_parts = remaining_by_category.entry(expense.id).or_insert_with(|| {
            expense_rows
                .iter()
                .map(|row| (row.category_id, row.amount, row.position))
                .collect()
        });
        let remaining_total = remaining_parts.iter().try_fold(0_i128, |total, part| {
            total.checked_add(part.1).ok_or(LedgerError::Overflow)
        })?;
        let (applied, extra) = refund_amounts(remaining_total, refund.amount)?;
        let category_applied = proportional_parts(applied, remaining_parts)?;
        let (extra_by_category, follows) =
            extra_parts_for_refund(&refund, extra, refund.category_id)?;
        allocations.push(RefundAllocation {
            refund,
            expense,
            applied,
            extra,
            category_applied,
            extra_by_category,
            split_expense: true,
            extra_follows_refund_allocations: follows,
        });
    }
    Ok(allocations)
}

#[cfg(kani)]
mod proofs;

#[cfg(test)]
mod tests {
    use super::{
        format_cents, half_cents_json, percent_number, quantize_django, quarter_cents_json,
    };

    #[test]
    fn exact_median_display_keeps_quarter_cents_even_at_the_transaction_limit() {
        for (quarters, expected) in [
            (0, "0.0"),
            (400, "1.0"),
            (42, "0.105"),
            (4001, "10.0025"),
            (-1, "-0.0025"),
            (399_999_999_999_995, "999999999999.9875"),
        ] {
            assert_eq!(quarter_cents_json(quarters).to_string(), expected);
        }
    }

    #[test]
    fn exact_financial_decimals_handle_extremes_and_non_finite_quantization() {
        assert_eq!(
            format_cents(i128::MIN),
            "-1701411834604692317316873037158841057.28"
        );
        assert_eq!(
            half_cents_json(i128::MAX).to_string(),
            "850705917302346158658436518579420528.635"
        );
        assert_eq!(half_cents_json(-201).to_string(), "-1.005");
        assert_eq!(
            percent_number(-9_999_999_999_999_333).to_string(),
            "-999999999999933.3"
        );
        assert_eq!(quantize_django("1.0505E-1", 4), Ok(Some(1050)));
        assert_eq!(quantize_django("1.0515E-1", 4), Ok(Some(1052)));
        assert_eq!(quantize_django("NaN", 4), Ok(None));
    }

    use super::{LedgerError, percentage_tenths, round_div_even};

    #[test]
    fn exact_ties_and_bounds_do_not_require_negating_the_minimum_integer() {
        for (n, d, expected) in [
            (5, 2, 2),
            (7, 2, 4),
            (-7, 2, -4),
            (5, -2, -2),
            (-5, -2, 2),
            (i128::MIN, i128::MIN, 1),
            (i128::MIN / 2, i128::MIN, 0),
            (i128::MAX, i128::MIN, -1),
        ] {
            assert_eq!(round_div_even(n, d), Ok(expected));
        }
        assert_eq!(round_div_even(i128::MIN, -1), Err(LedgerError::Overflow));
        assert_eq!(round_div_even(1, 0), Err(LedgerError::Overflow));
        assert_eq!(percentage_tenths(1, 0), Ok(0));
        assert_eq!(percentage_tenths(-1, 16), Ok(-62));
        assert_eq!(percentage_tenths(3, 16), Ok(188));
        assert_eq!(percentage_tenths(i128::MAX, 1), Err(LedgerError::Overflow));
    }
}
