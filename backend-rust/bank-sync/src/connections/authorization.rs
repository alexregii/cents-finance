//! Bank selection and completion of an authorization against the provider.
//! The caller owns the signature, callback parameters and return URL.

use super::{
    CHANGED, ConnectionError, SessionApi, StoredSession, create_connection, sqlite_timestamp,
};
use crate::{ClientError, enqueue_connection_sync};
use chrono::{Datelike, TimeDelta, Utc};
use rusqlite::Connection;
use serde_json::{Value, json};

pub const DEFAULT_COUNTRY: &str = "ES";
const CONNECTION_FAILURE: &str =
    "No se pudo completar la conexión bancaria. Revisa Cuentas y vuelve a intentarlo.";

pub fn countries(application: &Value) -> Vec<String> {
    if application["active"] != true
        || !application["services"]
            .as_array()
            .is_some_and(|s| s.iter().any(|v| v == "AIS"))
    {
        return Vec::new();
    }
    let mut codes: Vec<_> = application["countries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|s| s.len() == 2 && s.bytes().all(|c| c.is_ascii_alphabetic()))
        .map(str::to_ascii_uppercase)
        .collect();
    codes.sort_unstable();
    codes.dedup();
    codes
}

#[derive(Debug, PartialEq, Eq)]
pub struct PersonalBank {
    pub name: String,
    pub consent_seconds: i64,
}

// Only project personal AIS providers from this market. Never use a duration
// supplied by the browser or default to a longer period on incomplete metadata.
pub fn directory(response: &Value, country: &str) -> Option<Vec<PersonalBank>> {
    let entries = response["aspsps"].as_array()?;
    let mut banks = Vec::new();
    let now = Utc::now();
    for entry in entries {
        if !entry["country"]
            .as_str()
            .is_some_and(|code| code.eq_ignore_ascii_case(country))
            || !entry["psu_types"]
                .as_array()
                .is_some_and(|types| types.iter().any(|v| v == "personal"))
        {
            continue;
        }
        let Some(name) = entry["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(limit) = entry["maximum_consent_validity"].as_i64().filter(|s| {
            *s > 0
                && TimeDelta::try_seconds(*s)
                    .and_then(|duration| now.checked_add_signed(duration))
                    .is_some_and(|end| end.year() <= 9999)
        }) else {
            continue;
        };
        banks.push(PersonalBank {
            name: name.to_owned(),
            consent_seconds: limit,
        });
    }
    banks.sort_by_cached_key(|b| (b.name.to_lowercase(), b.name.clone(), b.consent_seconds));
    banks.dedup_by(|a, b| a.name == b.name);
    Some(banks)
}

pub struct Authorization<'a> {
    pub name: &'a str,
    pub country: &'a str,
    pub(super) reconnect: Option<(i64, &'a StoredSession)>,
}

impl<'a> Authorization<'a> {
    pub fn new(name: &'a str, country: &'a str) -> Option<Self> {
        let name = name.trim();
        let country = country.trim();
        (!name.is_empty()).then_some(Self {
            name,
            country: if country.is_empty() {
                DEFAULT_COUNTRY
            } else {
                country
            },
            reconnect: None,
        })
    }

    pub fn state(&self, return_to: &str) -> Value {
        let mut state = json!({"name":self.name, "country":self.country});
        if let Some((id, session)) = self.reconnect {
            state["reconnect_connection_id"] = json!(id);
            state["reconnect_revision"] = json!(session.revision());
        }
        if !return_to.is_empty() {
            state["next_url"] = json!(return_to.trim());
        }
        state
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Authorized {
    Connected,
    Reconnected,
}

pub fn complete<A: SessionApi>(
    db: &mut Connection,
    state: &Value,
    code: Option<&str>,
    client: impl FnOnce() -> Result<A, ClientError>,
) -> Result<Authorized, &'static str> {
    let code = code.ok_or(CONNECTION_FAILURE)?;
    // Capture the current session before contacting the provider. Historical
    // returns have no revision but still get the same check at commit time.
    let reconnect = state["reconnect_connection_id"]
        .as_i64()
        .filter(|id| *id != 0);
    let previous = match reconnect {
        None => None,
        Some(id) => {
            let previous = StoredSession::load(db, id).map_err(|_| CONNECTION_FAILURE)?;
            if state
                .get("reconnect_revision")
                .is_some_and(|revision| *revision != previous.revision())
            {
                return Err(CHANGED);
            }
            Some((id, previous))
        }
    };
    let mut client = client().map_err(|_| CONNECTION_FAILURE)?;
    let session = client.exchange(code).map_err(|_| CONNECTION_FAILURE)?;
    let saved = match previous {
        Some((id, previous)) => previous.replace(db, id, &session, |id| client.history(id).ok()),
        None => create_connection(
            db,
            &session,
            state["name"].as_str().unwrap_or("Banco"),
            state["country"].as_str().unwrap_or(DEFAULT_COUNTRY),
        ),
    };
    let id = saved.map_err(|error| {
        let session_id = super::text(&session["session_id"]).trim();
        if !session_id.is_empty() && session_is_unassigned(db, session_id).unwrap_or(false) {
            let _ = client.revoke(session_id);
        }
        match error {
            ConnectionError::Invalid(message) => message,
            ConnectionError::Sqlite(_) => CONNECTION_FAILURE,
        }
    })?;

    // The local session has committed. A queue failure must leave it available for retry.
    enqueue_connection_sync(db, id, &sqlite_timestamp(Utc::now())).map_err(|_| {
        "La autorización se completó, pero no se pudo iniciar la sincronización. Revisa Cuentas y vuelve a intentarlo."
    })?;
    Ok(if reconnect.is_some() {
        Authorized::Reconnected
    } else {
        Authorized::Connected
    })
}

// A rejected exchange may reference a session already attached to another
// local connection. Only compensate if absence can be established.
fn session_is_unassigned(db: &Connection, id: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM ledger_bankconnection WHERE session_id=?1)",
        [id],
        |row| row.get(0),
    )
}
