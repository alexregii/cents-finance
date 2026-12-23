//! JSON bodies shared by the standalone transfer command and the HTTP adapters.
use serde_json::{Map, Value};

/// Only for contracts signed over compact JSON with lexicographically sorted keys.
pub fn digest(value: &Value) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(value.to_string()))
}

pub fn strict_id(value: &Value) -> Option<i64> {
    if let Some(id) = value.as_i64() {
        return (id > 0).then_some(id);
    }
    let raw = value.as_str()?;
    let id: i64 = raw.parse().ok()?;
    (id > 0 && id.to_string() == raw).then_some(id)
}

/// Blank and null mean an omitted selection. Non-empty JSON identifiers must
/// be positive canonical integers. HTML form fields follow their own policy.
pub fn optional_id(value: &Value) -> Result<Option<i64>, &'static str> {
    if value.is_null() || value == "" {
        Ok(None)
    } else {
        strict_id(value).map(Some).ok_or("Identificador no válido.")
    }
}

/// A few legacy endpoints deliberately return HTML pages on these failures.
/// All other results, including validation errors, carry their own JSON body.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ErrorPage {
    NotFound,
    Internal,
}

pub type ApiResult = Result<JsonResponse, ErrorPage>;

#[derive(Clone, Debug, PartialEq)]
pub struct JsonResponse {
    pub status: u16,
    pub body: Value,
}

impl JsonResponse {
    pub fn new(status: u16, body: Value) -> Self {
        Self { status, body }
    }

    pub fn failure(status: u16, message: impl AsRef<str>) -> Self {
        Self::new(
            status,
            serde_json::json!({"ok":false,"error":message.as_ref()}),
        )
    }

    pub fn fields(errors: Map<String, Value>) -> Self {
        Self::new(400, serde_json::json!({"ok":false,"errors":errors}))
    }
}

pub const DEFAULT_LIMIT: usize = 1_048_576;
const INVALID: &str = "JSON no válido.";

/// CSV actions require a JSON document even when all fields are optional.
pub fn object(body: &[u8]) -> Result<Map<String, Value>, String> {
    match serde_json::from_slice(body).map_err(|_| INVALID)? {
        Value::Object(fields) => Ok(fields),
        _ => Err("El cuerpo JSON debe ser un objeto.".into()),
    }
}

/// The router enforces the route-specific upload limit before calling this.
pub fn object_or_empty(body: &[u8]) -> Result<Map<String, Value>, String> {
    if body.is_empty() {
        Ok(Map::new())
    } else {
        object(body)
    }
}

pub fn body_json(body: &[u8]) -> Result<Value, String> {
    if body.len() > DEFAULT_LIMIT {
        return Err(INVALID.into());
    }
    object_or_empty(body).map(Value::Object)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_missing_body_can_default_to_an_empty_object() {
        assert_eq!(body_json(b"").unwrap(), json!({}));
        assert_eq!(object(b"").unwrap_err(), INVALID);
        for bytes in [b" ".as_slice(), b"{", b"{\"x\":\"\xff\"}"] {
            assert_eq!(body_json(bytes).unwrap_err(), INVALID);
        }
        for bytes in ["[]", "true", "1", "null", "\"\""] {
            assert_eq!(
                body_json(bytes.as_bytes()).unwrap_err(),
                "El cuerpo JSON debe ser un objeto."
            );
        }
    }

    #[test]
    fn the_default_limit_does_not_override_upload_routes() {
        let mut bytes = r#"{"x":"á","x":2}"#.as_bytes().to_vec();
        bytes.resize(DEFAULT_LIMIT, b' ');
        assert_eq!(body_json(&bytes).unwrap(), json!({"x":2}));
        bytes.push(b' ');
        assert_eq!(body_json(&bytes).unwrap_err(), INVALID);
        assert_eq!(object_or_empty(&bytes).unwrap()["x"], 2);
    }
}
