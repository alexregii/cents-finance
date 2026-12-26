//! Bank selection and completion of an authorization against the provider.
//! The caller owns the signature, callback parameters and return URL.

use super::{
    CHANGED, ConnectionError, SessionApi, StoredSession, create_with_counts, same_name,
    session_assigned, sqlite_timestamp,
};
use crate::{ClientError, QueueError, Start, retry_write, start_sync};
use chrono::{Datelike, TimeDelta, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, sync::Mutex};

pub const DEFAULT_COUNTRY: &str = "ES";
const CONNECTION_FAILURE: &str =
    "No se pudo completar la conexión bancaria. Revisa Cuentas y vuelve a intentarlo.";
const QUEUE_FAILURE: &str = "La autorización se completó, pero no se pudo iniciar la sincronización. Revisa Cuentas y vuelve a intentarlo.";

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AccountCounts {
    pub linked: usize,
    pub skipped_currency: usize,
    pub skipped_other: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    Invalid,
    Cancelled,
    Empty,
    Currency,
    Unidentified,
    Duplicate,
    Changed,
    Failed,
    QueueFailed,
}

/// Only a committed authorization with a queued sync carries account counts.
pub type Completion = Result<(Authorized, AccountCounts), (Reason, &'static str)>;

// A rejected exchange may need a remote revoke. The HTTP server is the sole
// callback receiver for this ledger. Reserve only the returned session, never
// a database transaction or the mutex, while contacting the provider.
static FINISHING: Mutex<BTreeSet<[u8; 32]>> = Mutex::new(BTreeSet::new());

struct SessionClaim([u8; 32]);

impl SessionClaim {
    fn acquire(session_id: &str) -> Option<Self> {
        let key = Sha256::digest(session_id).into();
        if !FINISHING.lock().ok()?.insert(key) {
            return None;
        }
        Some(Self(key))
    }
}

impl Drop for SessionClaim {
    fn drop(&mut self) {
        if let Ok(mut finishing) = FINISHING.lock() {
            finishing.remove(&self.0);
        }
    }
}

pub fn complete<A: SessionApi>(
    db: &mut Connection,
    state: &Value,
    code: Option<&str>,
    client: impl FnOnce() -> Result<A, ClientError>,
) -> Result<Authorized, &'static str> {
    complete_detailed(db, state, code, client)
        .map(|(outcome, _)| outcome)
        .map_err(|(_, message)| message)
}

pub fn complete_detailed<A: SessionApi>(
    db: &mut Connection,
    state: &Value,
    code: Option<&str>,
    client: impl FnOnce() -> Result<A, ClientError>,
) -> Completion {
    let failed = (Reason::Failed, CONNECTION_FAILURE);
    let code = code.filter(|code| !code.trim().is_empty()).ok_or(failed)?;
    // A legacy renewal without a revision cannot prove which session it replaces.
    let reconnect = match state.get("reconnect_connection_id") {
        None => None,
        Some(value) => match value.as_i64() {
            Some(0) => None,
            Some(id) if id > 0 => Some(id),
            _ => return Err((Reason::Invalid, CONNECTION_FAILURE)),
        },
    };
    let previous = match reconnect {
        None if state.get("reconnect_revision").is_some() => {
            return Err((Reason::Invalid, CONNECTION_FAILURE));
        }
        None => None,
        Some(id) => {
            let previous = StoredSession::load(db, id)
                .optional()
                .map_err(|_| failed)?
                .ok_or((Reason::Changed, CHANGED))?;
            if state["reconnect_revision"] != previous.revision()
                || state
                    .get("name")
                    .is_some_and(|name| !same_name(super::text(name).trim(), &previous.bank_name))
                || state.get("country").is_some_and(|country| {
                    !super::text(country)
                        .trim()
                        .eq_ignore_ascii_case(&previous.country)
                })
            {
                return Err((Reason::Changed, CHANGED));
            }
            Some((id, previous))
        }
    };
    let mut client = client().map_err(|_| failed)?;
    let session = client.exchange(code).map_err(|_| failed)?;
    let session_id = super::text(&session["session_id"]).trim();
    if session_id.is_empty() {
        return Err(failed);
    }
    let _claim =
        SessionClaim::acquire(session_id).ok_or((Reason::Duplicate, super::DUPLICATE_SESSION))?;
    let saved = match previous {
        Some((_, previous)) if session_id == previous.id => {
            return Err((
                Reason::Duplicate,
                "La sesión bancaria ya está asociada a esta conexión.",
            ));
        }
        Some((id, previous)) => previous.replace(db, id, &session, |id| client.history(id).ok()),
        None => create_with_counts(
            db,
            &session,
            state["name"].as_str().unwrap_or("Banco"),
            state["country"].as_str().unwrap_or(DEFAULT_COUNTRY),
        ),
    };
    let (id, counts) = saved.map_err(|error| {
        // A rejected exchange may reference another connection. Require proof of absence.
        if matches!(session_assigned(db, session_id), Ok(false)) {
            let _ = client.revoke(session_id);
        }
        match error {
            ConnectionError::Invalid(message) => (Reason::Failed, message),
            ConnectionError::Rejected(reason, message) => (reason, message),
            ConnectionError::Sqlite(_) => failed,
        }
    })?;

    // Keep the save committed, but never enqueue on behalf of a later renewal.
    retry_write(db, |tx| {
        if !tx
            .prepare("SELECT 1 FROM ledger_bankconnection WHERE id=?1 AND session_id=?2")?
            .exists(params![id, session_id])?
        {
            return Err(QueueError::Unavailable);
        }
        start_sync(tx, id, &sqlite_timestamp(Utc::now()), Start::Enqueue).map(drop)
    })
    .map_err(|error| match error {
        QueueError::Unavailable => (Reason::Changed, CHANGED),
        _ => (Reason::QueueFailed, QUEUE_FAILURE),
    })?;
    let outcome = if reconnect.is_some() {
        Authorized::Reconnected
    } else {
        Authorized::Connected
    };
    Ok((outcome, counts))
}
