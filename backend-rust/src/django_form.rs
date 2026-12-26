use serde_json::{Map, Value, json};
use std::borrow::Cow;
use unicode_general_category::{GeneralCategory, get_general_category};

pub const REQUIRED: &str = "Este campo es obligatorio.";
pub const INVALID_CHOICE: &str =
    "Escoja una opción válida. Esa opción no está entre las disponibles.";

pub fn invalid_choice(value: &str) -> String {
    format!("Escoja una opción válida. {value} no es una de las opciones disponibles.")
}

pub fn empty(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::String(value) => value.is_empty(),
        Value::Array(value) => value.is_empty(),
        Value::Object(value) => value.is_empty(),
        _ => false,
    }
}

pub fn string(value: &Value) -> Cow<'_, str> {
    match value {
        Value::String(value) => Cow::Borrowed(value),
        Value::Bool(true) => Cow::Borrowed("True"),
        Value::Bool(false) => Cow::Borrowed("False"),
        value if empty(value) => Cow::Borrowed(""),
        value => Cow::Owned(value.to_string()),
    }
}

pub fn checkbox(value: &Value) -> bool {
    match value {
        Value::Bool(value) => *value,
        Value::String(value) => !value.is_empty() && !value.eq_ignore_ascii_case("false"),
        Value::Number(value) => value.as_f64() != Some(0.0),
        _ => !empty(value),
    }
}

pub(crate) fn decimal_digit_value(character: char) -> Option<u8> {
    if get_general_category(character) != GeneralCategory::DecimalNumber {
        return None;
    }
    // Contiguous Nd runs cycle through 0–9; UCD category data supplies their boundaries.
    let mut start = character as u32;
    while let Some(previous) = start.checked_sub(1).and_then(char::from_u32) {
        if get_general_category(previous) != GeneralCategory::DecimalNumber {
            break;
        }
        start -= 1;
    }
    Some(((character as u32 - start) % 10) as u8)
}

/// Parse the integer forms accepted by Python's int and Django's IntegerField.
pub fn django_form_integer(raw: &str, strip_decimal_zero: bool) -> Result<i64, &'static str> {
    let raw = raw.trim();
    let raw = if strip_decimal_zero {
        raw.rsplit_once('.')
            .filter(|(_, fractional)| fractional.bytes().all(|byte| byte == b'0'))
            .map_or(raw, |(integer, _)| integer)
    } else {
        raw
    };
    let normalized = decimal_integer(raw).ok_or("Introduzca un número entero.")?;
    normalized.parse().map_err(|_| {
        if normalized.starts_with('-') {
            "Asegúrese de que este valor es mayor o igual a -9223372036854775808."
        } else {
            "Asegúrese de que este valor es menor o igual a 9223372036854775807."
        }
    })
}

/// Normalize a signed decimal form value before applying the field's own bounds.
pub(crate) fn decimal_integer(raw: &str) -> Option<String> {
    let (sign, digits) = match raw.as_bytes().first() {
        Some(b'+' | b'-') => raw.split_at(1),
        _ => ("", raw),
    };
    let mut normalized = String::from(sign);
    for group in digits.split('_') {
        if group.is_empty() {
            return None;
        }
        for ch in group.chars() {
            normalized.push(char::from(b'0' + decimal_digit_value(ch)?));
        }
    }
    Some(normalized)
}

pub fn model_id(value: &Value) -> Result<Option<i64>, &'static str> {
    match value {
        value if empty(value) => Ok(None),
        Value::Bool(value) => Ok(Some(i64::from(*value))),
        Value::Number(value) => value
            .as_i64()
            .or_else(|| {
                value
                    .as_f64()
                    .filter(|n| *n >= i64::MIN as f64 && *n < i64::MAX as f64)
                    .map(|n| n as i64)
            })
            .map(Some)
            .ok_or(INVALID_CHOICE),
        Value::String(value) => django_form_integer(value, false)
            .map(Some)
            .map_err(|_| INVALID_CHOICE),
        _ => Err(INVALID_CHOICE),
    }
}

pub(crate) fn push_error(errors: &mut Map<String, Value>, field: &str, message: impl Into<String>) {
    let messages = errors.entry(field.to_owned()).or_insert_with(|| json!([]));
    if let Some(messages) = messages.as_array_mut() {
        messages.push(json!(message.into()));
    }
}

pub(crate) fn validate_description(description: &str, errors: &mut Map<String, Value>) {
    required_text("description", description, 180, errors);
}

pub(crate) fn required_text(
    field: &str,
    value: &str,
    limit: usize,
    errors: &mut Map<String, Value>,
) {
    let length = value.chars().count();
    if length == 0 {
        push_error(errors, field, REQUIRED);
    } else if length > limit {
        push_error(
            errors,
            field,
            format!(
                "Asegúrese de que este valor tenga menos de {limit} caracteres (tiene {length})."
            ),
        );
    }
}
