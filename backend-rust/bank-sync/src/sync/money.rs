//! Exact decimal handling. Stored SQLite values and provider strings have different grammars.
//! Account balances may contain fractions of a cent. Booked amounts must be exact cents.

use serde_json::Value;

pub(super) const MAX_CENTS: i128 = 99_999_999_999_999;

pub(super) fn provider_cents(value: &Value) -> Option<i128> {
    cents(&decimal_text(value)?).filter(|amount| amount.abs() <= MAX_CENTS)
}

pub(super) fn provider_money_text(value: &Value) -> Option<String> {
    provider_cents(value).map(format_cents)
}

fn decimal_parts(raw: &str) -> Option<(&str, &str, i32)> {
    let (mantissa, exponent) = match raw.split_once(['e', 'E']) {
        Some((mantissa, exp)) => (mantissa, exp.parse().ok()?),
        None => (raw, 0),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    if !(1..=256).contains(&(whole.len() + fraction.len()))
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some((whole, fraction, exponent))
}

// A stored amount may use an exponent, but dropping a nonzero digit would round it.
pub(super) fn cents(value: &str) -> Option<i128> {
    let raw = value.strip_prefix('-').unwrap_or(value);
    let (whole, fraction, exponent) = decimal_parts(raw)?;
    if whole.is_empty() {
        return None;
    }
    let mut digits = format!("{whole}{fraction}");
    let end = usize::try_from(whole.len() as i64 + i64::from(exponent) + 2).ok()?;
    if end > digits.len() + 256
        || digits
            .get(end..)
            .is_some_and(|tail| !tail.trim_matches('0').is_empty())
    {
        return None;
    }
    if end == 0 {
        return Some(0);
    }
    digits.truncate(end);
    digits.extend(std::iter::repeat_n('0', end - digits.len()));
    let amount = digits.parse::<i128>().ok()?;
    Some(if value.starts_with('-') {
        -amount
    } else {
        amount
    })
}

// Unlike booked movements, the provider's account balance may have sub-cent precision.
pub(super) fn decimal_text(value: &Value) -> Option<String> {
    let text = match value {
        Value::String(s) => s.trim(),
        Value::Number(n) => &n.to_string(),
        _ => return None,
    };
    let raw = text.strip_prefix(['-', '+']).unwrap_or(text);
    let bytes = raw.as_bytes();
    if raw.match_indices('_').any(|(i, _)| {
        i == 0
            || !bytes[i - 1].is_ascii_digit()
            || !bytes.get(i + 1).is_some_and(u8::is_ascii_digit)
    }) {
        return None;
    }
    let clean = raw.replace('_', "");
    let (whole, fraction, exponent) = decimal_parts(&clean)?;
    if exponent.unsigned_abs() > 256 {
        return None;
    }
    let zeros = "0".repeat(exponent.unsigned_abs() as usize);
    let digits = if exponent < 0 {
        format!("{zeros}{whole}{fraction}")
    } else {
        format!("{whole}{fraction}{zeros}")
    };
    let (integer, fractional) = digits.split_at(whole.len() + exponent.max(0) as usize);
    let mut result = integer.trim_start_matches('0').to_owned();
    if result.is_empty() {
        result.push('0');
    }
    let fractional = fractional.trim_end_matches('0');
    if !fractional.is_empty() {
        result.push('.');
        result.push_str(fractional);
    }
    if text.starts_with('-') && result != "0" {
        result.insert(0, '-');
    }
    Some(result)
}

pub(super) fn format_cents(cents: i128) -> String {
    format!(
        "{}{}.{:02}",
        if cents < 0 { "-" } else { "" },
        cents.abs() / 100,
        cents.abs() % 100
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn provider_money_uses_exact_cents_and_decimal_exponents() {
        for (input, expected) in [
            ("1_234.50", Some("1234.50")),
            ("1.23e2", Some("123.00")),
            ("-0.01", Some("-0.01")),
            ("1.001", None),
            ("NaN", None),
            ("1e100", None),
        ] {
            let value = Value::String(input.into());
            assert_eq!(provider_money_text(&value).as_deref(), expected, "{input}");
        }
    }

    #[test]
    fn stored_amounts_never_overflow_or_round_fractional_cents() {
        for invalid in ["1e2147483647", "1e-2147483648", "1.001", "+0.1", "1_0", ""] {
            assert_eq!(cents(invalid), None, "{invalid}");
        }
        assert_eq!(cents("1e-2"), Some(1));
        assert_eq!(cents("-999999999999.99"), Some(-MAX_CENTS));
        assert_eq!(decimal_text(&json!("-.001_500e+1")), Some("-0.015".into()));
        assert_eq!(decimal_text(&json!("-0e-1")), Some("0".into()));
    }
}
