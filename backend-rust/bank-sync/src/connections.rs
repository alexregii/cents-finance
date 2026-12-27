//! Enable Banking session persistence against the Django ledger schema.

pub mod authorization;
pub mod lifecycle;

use crate::{BankApiError, EnableBankingClient};
use ConnectionError::{Invalid, Rejected};
use authorization::{AccountCounts, Reason};
use chrono::{DateTime, NaiveDateTime, TimeZone, Utc};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use unicode_casefold::UnicodeCaseFold;

#[derive(Debug)]
pub enum ConnectionError {
    Invalid(&'static str),
    Rejected(Reason, &'static str),
    Sqlite(rusqlite::Error),
}

impl From<rusqlite::Error> for ConnectionError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sqlite(error)
    }
}

impl crate::WriteFailure for ConnectionError {
    fn is_busy(&self) -> bool {
        matches!(self, Self::Sqlite(error) if crate::locked(error))
    }
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.is_empty())
}

pub(super) fn normalize_description(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(240)
        .collect()
}

fn identification(remote: &Value) -> String {
    let value = text(&remote["identification_hash"]).trim();
    if !value.is_empty() {
        return value.chars().take(128).collect();
    }
    let iban = text(&remote["account_id"]["iban"])
        .replace(' ', "")
        .to_uppercase();
    if iban.is_empty() {
        String::new()
    } else {
        format!("{:x}", Sha256::digest(iban))
    }
}

struct RemoteAccount {
    uid: String,
    ending: String,
    can_link: bool,
    hash: String,
    name: String,
}

// Report only recognized non-EUR currencies. Unknown codes and placeholders are inconclusive.
fn known_foreign_currency(value: &str) -> bool {
    const CODES: &str = "
        AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN
        BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB FJD
        FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HRK HTG HUF IDR ILS INR IQD IRR ISK JMD JOD
        JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT
        MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG
        QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD SSP STN SVC SYP SZL THB
        TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VED VES VND VUV WST XAF XCD XCG XOF
        XPF YER ZAR ZMW ZWG ZWL";
    value.len() == 3 && CODES.split_ascii_whitespace().any(|code| code == value)
}

fn authorized_accounts(
    session: &Value,
    bank: &str,
) -> Result<(Vec<RemoteAccount>, AccountCounts), Reason> {
    let rows = session["accounts"].as_array().ok_or(Reason::Failed)?;
    let mut accounts = Vec::new();
    let mut uids = HashSet::new();
    let mut skipped_currency = 0;
    let mut missing_uid = 0;
    for remote in rows {
        let uid = text(&remote["uid"]).trim();
        if !uid.is_empty() && !uids.insert(uid) {
            return Err(Reason::Duplicate);
        }
        let currency = text(&remote["currency"]);
        if currency != "EUR" {
            if known_foreign_currency(currency) {
                skipped_currency += 1;
            }
            continue;
        }
        if uid.is_empty() {
            missing_uid += 1;
            continue;
        }
        let mut name = nonempty(&remote["name"])
            .or_else(|| nonempty(&remote["details"]))
            .map(str::to_owned)
            .unwrap_or_else(|| {
                let suffix = uid
                    .char_indices()
                    .rev()
                    .nth(3)
                    .map_or(0, |(start, _)| start);
                format!("{bank} {}", &uid[suffix..])
            });
        let iban = text(&remote["account_id"]["iban"]).replace(' ', "");
        let compact = name.split_whitespace().collect::<String>().to_uppercase();
        if (!iban.is_empty() && compact.contains(&iban.to_uppercase())) || name == uid {
            name = bank.to_owned();
        }
        let ending = if iban.len() > 4 && iban.is_ascii() {
            iban[iban.len() - 4..].to_owned()
        } else {
            String::new()
        };
        accounts.push(RemoteAccount {
            uid: uid.to_owned(),
            ending,
            can_link: true,
            hash: identification(remote),
            name,
        });
    }
    if accounts.is_empty() {
        return Err(if rows.is_empty() {
            Reason::Empty
        } else if skipped_currency == rows.len() {
            Reason::Currency
        } else if missing_uid == rows.len() {
            Reason::Unidentified
        } else {
            Reason::Failed
        });
    }
    let linked = accounts.len();
    Ok((
        accounts,
        AccountCounts {
            linked,
            skipped_currency,
            skipped_other: rows.len() - linked - skipped_currency,
        },
    ))
}

fn allowed_until(session: &Value, zone: chrono_tz::Tz) -> Option<String> {
    let raw = text(&session["access"]["valid_until"]);
    let date = DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|value| value.to_utc())
        .or_else(|| {
            let naive = NaiveDateTime::parse_from_str(raw, "%Y-%m-%dT%H:%M:%S%.f")
                .or_else(|_| NaiveDateTime::parse_from_str(raw, "%Y-%m-%d %H:%M:%S%.f"))
                .ok()?;
            zone.from_local_datetime(&naive)
                .earliest()
                .map(|value| value.to_utc())
        })?;
    Some(sqlite_timestamp(date))
}

pub fn sqlite_timestamp(value: DateTime<Utc>) -> String {
    let format = if value.timestamp_subsec_micros() == 0 {
        "%Y-%m-%d %H:%M:%S"
    } else {
        "%Y-%m-%d %H:%M:%S%.6f"
    };
    value.format(format).to_string()
}

pub fn create_connection(
    db: &mut Connection,
    session: &Value,
    name: &str,
    country: &str,
) -> Result<i64, ConnectionError> {
    let new = NewConnection::prepare(db, session, name, country)?;
    new.save(db, &vec![None; new.accounts.len()])
        .map(|(id, _)| id)
}

struct NewConnection {
    name: String,
    country: String,
    session_id: String,
    until: Option<String>,
    accounts: Vec<RemoteAccount>,
    counts: AccountCounts,
    candidates: Vec<LocalAccount>,
}

#[derive(PartialEq)]
struct LocalAccount {
    id: i64,
    name: String,
    kind: String,
    created: String,
}

fn available(db: &Connection) -> rusqlite::Result<Vec<LocalAccount>> {
    db.prepare(
        "SELECT a.id, a.name, a.kind, a.created_at FROM ledger_account a
         WHERE a.active AND NOT EXISTS (SELECT 1 FROM ledger_bankaccount b WHERE b.account_id=a.id)
         ORDER BY a.name, a.id",
    )?
    .query_map([], |row| {
        Ok(LocalAccount {
            id: row.get(0)?,
            name: row.get(1)?,
            kind: row.get(2)?,
            created: row.get(3)?,
        })
    })?
    .collect()
}

impl NewConnection {
    fn prepare(
        db: &Connection,
        session: &Value,
        name: &str,
        country: &str,
    ) -> Result<Self, ConnectionError> {
        let session_id = text(&session["session_id"]).trim();
        if session_id.is_empty() || !session["accounts"].is_array() {
            return Err(Invalid("El banco no devolvió una autorización válida."));
        }
        check_institution(session, name, country)?;
        let (accounts, counts) = authorized_accounts(session, name).map_err(|reason| {
        let message = if reason == Reason::Duplicate {
            "El banco devolvió cuentas repetidas; no se ha creado la conexión."
        } else {
            "El banco no devolvió ninguna cuenta en EUR compatible. No se ha creado la conexión."
        };
        Rejected(reason, message)
    })?;

        Ok(Self {
            name: name.to_owned(),
            country: country.to_owned(),
            session_id: session_id.to_owned(),
            until: allowed_until(session, crate::ledger_zone::read(db)?),
            accounts,
            counts,
            candidates: available(db)?,
        })
    }

    fn check(&self, tx: &Connection) -> Result<(), ConnectionError> {
        let Self {
            name,
            country,
            session_id,
            accounts,
            ..
        } = self;
        if session_assigned(tx, session_id)? {
            return Err(Rejected(Reason::Duplicate, DUPLICATE_SESSION));
        }
        // A fresh consent can rotate UIDs. Never create a second link for an existing identity.
        let hashes: HashSet<_> = accounts
            .iter()
            .map(|account| account.hash.as_str())
            .filter(|hash| !hash.is_empty())
            .collect();
        ensure_unique_uids(
            tx,
            accounts.iter().map(|account| (account.uid.as_str(), None)),
        )?;
        if !hashes.is_empty() {
            let mut known = tx.prepare(
                "SELECT b.identification_hash, c.bank_name FROM ledger_bankaccount b
                 JOIN ledger_bankconnection c ON c.id=b.connection_id
                 WHERE b.identification_hash<>'' AND c.bank_country=?1 COLLATE NOCASE",
            )?;
            let mut rows = known.query([country])?;
            while let Some(row) = rows.next()? {
                if hashes.contains(row.get::<_, String>(0)?.as_str())
                    && same_name(&row.get::<_, String>(1)?, name)
                {
                    return Err(Rejected(Reason::Duplicate, DUPLICATE_ACCOUNT));
                }
            }
        }
        Ok(())
    }

    fn accepts(&self, targets: &[Option<i64>]) -> bool {
        let mut used = HashSet::new();
        targets.len() == self.accounts.len()
            && self.accounts.iter().zip(targets).all(|(remote, &target)| {
                target.is_none_or(|id| {
                    remote.can_link && used.insert(id) && self.candidates.iter().any(|a| a.id == id)
                })
            })
    }

    fn save(
        &self,
        db: &mut Connection,
        targets: &[Option<i64>],
    ) -> Result<(i64, AccountCounts), ConnectionError> {
        let Self {
            name,
            country,
            session_id,
            ..
        } = self;
        let now = sqlite_timestamp(Utc::now());
        crate::retry_write(db, |tx| {
            self.check(tx)?;
            if !self.accepts(targets) {
                return Err(Rejected(
                    Reason::Invalid,
                    "Selecciona un destino distinto para cada cuenta.",
                ));
            }
            if targets.iter().any(Option::is_some) {
                let current = available(tx)?;
                if !targets.iter().flatten().all(|id| {
                    self.candidates
                        .iter()
                        .any(|a| a.id == *id && current.contains(a))
                }) {
                    return Err(Rejected(
                        Reason::Changed,
                        "Una cuenta seleccionada ha cambiado.",
                    ));
                }
            }
            let connection_id = tx
                .prepare(
                    "INSERT INTO ledger_bankconnection (
                    bank_name, bank_country, session_id, status, sync_status,
                    authorized_until, last_error, created_at
                 ) VALUES (?1, ?2, ?3, 'authorized', 'idle', ?4, '', ?5)",
                )?
                .insert(params![name, country, session_id, self.until, now])?;
            link_new_accounts(tx, connection_id, &self.accounts, targets, &now)?;
            Ok((connection_id, self.counts))
        })
    }
}

// Old ledgers stored the provider's raw UID. Compare both sides with the
// same whitespace policy without rewriting a previously saved account.
fn ensure_unique_uids<'a>(
    db: &Connection,
    proposed: impl Iterator<Item = (&'a str, Option<i64>)>,
) -> Result<(), ConnectionError> {
    let owners: HashMap<_, _> = proposed.collect();
    let mut statement = db.prepare("SELECT id, remote_uid FROM ledger_bankaccount")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let uid: String = row.get(1)?;
        if let Some(expected) = owners.get(uid.trim())
            && *expected != Some(row.get(0)?)
        {
            return Err(Rejected(Reason::Duplicate, DUPLICATE_ACCOUNT));
        }
    }
    Ok(())
}

fn link_new_accounts(
    tx: &Transaction<'_>,
    connection_id: i64,
    accounts: &[RemoteAccount],
    targets: &[Option<i64>],
    now: &str,
) -> rusqlite::Result<()> {
    let mut create = tx.prepare(
        "INSERT INTO ledger_account (name, kind, opening_balance, active, color, created_at)
         VALUES (?1, 'checking', 0, 1, '#3478F6', ?2)",
    )?;
    let mut link = tx.prepare(
        "INSERT INTO ledger_bankaccount (
             connection_id, account_id, remote_uid, identification_hash, display_name, currency,
             remote_balance_type, remote_balance_currency, verified_daily_closes
         ) VALUES (?1, ?2, ?3, ?4, ?5, 'EUR', '', '', '{}')",
    )?;
    for (remote, target) in accounts.iter().zip(targets) {
        let account_id = match *target {
            Some(id) => id,
            None => create.insert(params![unique_account_name(tx, &remote.name)?, now])?,
        };
        link.insert(params![
            connection_id,
            account_id,
            remote.uid,
            remote.hash,
            remote.name
        ])?;
    }
    Ok(())
}

fn unique_account_name(db: &Connection, display: &str) -> rusqlite::Result<String> {
    let normalized = normalize_description(display);
    let base: String = if normalized.is_empty() {
        "Cuenta bancaria".into()
    } else {
        normalized.chars().take(80).collect()
    };
    let mut check = db.prepare("SELECT 1 FROM ledger_account WHERE name=?1")?;
    let prefix: String = base.chars().take(74).collect();
    let mut name = base;
    let mut number = 2_u64;
    while check.exists([&name])? {
        name = format!("{prefix} {number}");
        number += 1;
    }
    Ok(name)
}

pub fn has_active_sync(db: &Connection, connection: i64) -> rusqlite::Result<bool> {
    db.prepare(
        "SELECT 1 FROM ledger_banksyncrun WHERE connection_id=?1 AND status IN ('queued','running')",
    )?.exists([connection])
}

/// Historical details are optional, but a requested revocation needs confirmation.
pub trait SessionApi {
    fn exchange(&mut self, code: &str) -> Result<Value, BankApiError>;
    fn history(&mut self, session_id: &str) -> Result<Value, BankApiError>;
    fn revoke(&mut self, session_id: &str) -> Result<(), BankApiError>;
}

impl SessionApi for EnableBankingClient {
    fn exchange(&mut self, code: &str) -> Result<Value, BankApiError> {
        self.create_session(code)
    }

    fn history(&mut self, session_id: &str) -> Result<Value, BankApiError> {
        self.get_session(session_id)
    }

    fn revoke(&mut self, session_id: &str) -> Result<(), BankApiError> {
        self.delete_session(session_id).map(drop)
    }
}

const CHANGED: &str = "La conexión cambió durante la autorización. Vuelve a iniciar la reconexión.";
const INCOMPLETE: &str =
    "La nueva autorización no expone el mismo número de cuentas EUR que la conexión existente.";
const DUPLICATE_SESSION: &str = "La nueva sesión bancaria ya está asociada a otra conexión local.";
const DUPLICATE_ACCOUNT: &str =
    "Una cuenta de la nueva autorización ya está asociada a otra cuenta local.";

fn session_assigned(db: &Connection, id: &str) -> rusqlite::Result<bool> {
    db.prepare("SELECT 1 FROM ledger_bankconnection WHERE session_id=?1")?
        .exists([id])
}

#[derive(PartialEq, Eq)]
struct StoredSession {
    id: String,
    status: String,
    bank_name: String,
    country: String,
}

impl StoredSession {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get("session_id")?,
            status: row.get("status")?,
            bank_name: row.get("bank_name")?,
            country: row.get("bank_country")?,
        })
    }

    fn load(db: &Connection, connection: i64) -> rusqlite::Result<Self> {
        db.query_row(
            "SELECT session_id, status, bank_name, bank_country FROM ledger_bankconnection WHERE id=?1",
            [connection],
            Self::read,
        )
    }

    // The signed return state binds a renewal to the connection the user saw.
    // The provider receives only a version, never our stored session id.
    fn revision(&self) -> String {
        let version = serde_json::json!([self.status, self.id, self.bank_name, self.country]);
        hex::encode(Sha256::digest(version.to_string()))
    }

    fn historical_identities(
        &self,
        db: &Connection,
        connection: i64,
        fetch: impl FnOnce(&str) -> Option<Value>,
    ) -> rusqlite::Result<HashMap<String, String>> {
        if self.id.is_empty() || !db.prepare(
            "SELECT 1 FROM ledger_bankaccount WHERE connection_id=?1 AND identification_hash=''",
        )?.exists([connection])? {
            return Ok(HashMap::new());
        }
        let previous = fetch(&self.id).filter(|old| {
            same_name(text(&old["aspsp"]["name"]), &self.bank_name)
                && old["aspsp"]["country"] == self.country
        });
        Ok(previous.as_ref().map(unique_identities).unwrap_or_default())
    }

    fn validate_replacement<'a>(
        &self,
        tx: &Transaction<'_>,
        connection: i64,
        session: &'a Value,
    ) -> Result<&'a str, ConnectionError> {
        let queue = crate::reconcile_in_tx(tx, connection, &sqlite_timestamp(Utc::now()))?;
        if queue.active.is_some() {
            return Err(Invalid(
                "Hay una sincronización bancaria activa. Espera a que termine antes de reconectar.",
            ));
        }
        let session_id = text(&session["session_id"]).trim();
        if session_id.is_empty() {
            return Err(Invalid(
                "Enable Banking no devolvió un identificador de sesión válido.",
            ));
        }
        if session_id != self.id && session_assigned(tx, session_id)? {
            return Err(Rejected(Reason::Duplicate, DUPLICATE_SESSION));
        }
        check_institution(session, &self.bank_name, &self.country)?;
        Ok(session_id)
    }
}

fn check_institution(
    session: &Value,
    expected_name: &str,
    expected_country: &str,
) -> Result<(), ConnectionError> {
    let name = text(&session["aspsp"]["name"]).trim();
    let country = text(&session["aspsp"]["country"]).trim();
    if !name.is_empty() && !same_name(name, expected_name) {
        return Err(Rejected(
            Reason::Changed,
            "La autorización pertenece a un banco distinto del seleccionado.",
        ));
    }
    if !country.is_empty() && country.to_uppercase() != expected_country.to_uppercase() {
        return Err(Rejected(
            Reason::Changed,
            "La autorización pertenece a un país distinto del seleccionado.",
        ));
    }

    Ok(())
}

fn same_name(left: &str, right: &str) -> bool {
    left.case_fold().eq(right.case_fold())
}

fn unique_identities(previous: &Value) -> HashMap<String, String> {
    let mut identities = HashMap::new();
    let mut counts = HashMap::new();
    for account in previous["accounts_data"].as_array().into_iter().flatten() {
        let Some(uid) = account["uid"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let hash = identification(account);
        *counts.entry(hash.clone()).or_insert(0) += 1;
        // Ambiguity on either side invalidates the historical association.
        identities
            .entry(uid.to_owned())
            .and_modify(String::clear)
            .or_insert(hash);
    }
    identities.retain(|_, hash| !hash.is_empty() && counts[hash] == 1);
    identities
}

struct Link {
    id: i64,
    uid: String,
    hash: String,
    name: String,
    currency: String,
}

fn match_accounts(
    links: &[Link],
    mut remotes: Vec<RemoteAccount>,
) -> Result<Vec<RemoteAccount>, ConnectionError> {
    if links.len() != remotes.len() {
        return Err(Rejected(Reason::Changed, INCOMPLETE));
    }
    for remote in &mut remotes {
        remote.name = normalize_description(&remote.name);
    }
    let mut matched: Vec<_> = links.iter().map(|_| None).collect();
    let mut pair = |same: fn(&Link, &RemoteAccount) -> bool| {
        for (i, link) in links.iter().enumerate() {
            if matched[i].is_some() {
                continue;
            }
            let mut candidates = remotes
                .iter()
                .enumerate()
                .filter(|(_, remote)| same(link, remote));
            // The match must be unique in both directions among unpaired accounts.
            if let Some((index, remote)) = candidates.next()
                && candidates.next().is_none()
                && !links
                    .iter()
                    .enumerate()
                    .any(|(j, other)| i != j && matched[j].is_none() && same(other, remote))
            {
                matched[i] = Some(remotes.swap_remove(index));
            }
        }
    };
    pair(|link, remote| link.uid == remote.uid);
    let same_hash =
        |link: &Link, remote: &RemoteAccount| !remote.hash.is_empty() && link.hash == remote.hash;
    pair(same_hash);
    pair(|link, remote| remote.hash.is_empty() && same_name(&link.name, &remote.name));
    // A unique name can disambiguate a previously shared hash.
    pair(same_hash);
    matched.into_iter().collect::<Option<_>>().ok_or(Rejected(Reason::Changed,
        "No se puede determinar de forma inequívoca qué cuenta bancaria nueva corresponde a cada cuenta existente.",
    ))
}

pub fn reconnect_connection(
    db: &mut Connection,
    client: &mut impl SessionApi,
    connection: i64,
    session: &Value,
) -> Result<i64, ConnectionError> {
    reconnect_with_history(db, connection, session, |id| client.history(id).ok())
}

fn reconnect_with_history(
    db: &mut Connection,
    connection: i64,
    session: &Value,
    fetch: impl FnOnce(&str) -> Option<Value>,
) -> Result<i64, ConnectionError> {
    StoredSession::load(db, connection)?
        .replace(db, connection, session, fetch)
        .map(|(id, _)| id)
}

impl StoredSession {
    fn replace(
        &self,
        db: &mut Connection,
        connection: i64,
        session: &Value,
        fetch: impl FnOnce(&str) -> Option<Value>,
    ) -> Result<(i64, AccountCounts), ConnectionError> {
        // Obtain optional history outside the lock. A concurrent change matters
        // even when all account identifiers were already stored locally.
        let identities = self.historical_identities(db, connection, fetch)?;
        crate::retry_write(db, |tx| {
            if StoredSession::load(tx, connection).optional()?.as_ref() != Some(self) {
                return Err(Rejected(Reason::Changed, CHANGED));
            }
            let session_id = self.validate_replacement(tx, connection, session)?;
            let links = load_links(tx, connection, &identities)?;
            let (accounts, counts) =
                authorized_accounts(session, &self.bank_name).map_err(|reason| {
                    Rejected(
                        reason,
                        if reason == Reason::Duplicate {
                            "El banco devolvió cuentas repetidas. Se conserva la conexión anterior."
                        } else {
                            INCOMPLETE
                        },
                    )
                })?;
            relink_accounts(tx, &links, accounts)?;
            crate::update_one(
                tx,
                "UPDATE ledger_bankconnection
                 SET session_id=?1, authorized_until=?2, status='authorized', sync_status='idle',
                     sync_started_at=NULL, last_error=''
                 WHERE id=?3",
                params![
                    session_id,
                    allowed_until(session, crate::ledger_zone::read(tx)?),
                    connection
                ],
            )?;
            Ok((connection, counts))
        })
    }
}

fn load_links(
    tx: &Transaction<'_>,
    connection: i64,
    identities: &HashMap<String, String>,
) -> Result<Vec<Link>, ConnectionError> {
    let links: Vec<_> = tx
        .prepare(
            "SELECT id, remote_uid, identification_hash, display_name, currency
             FROM ledger_bankaccount WHERE connection_id=?1 ORDER BY id",
        )?
        .query_map([connection], |row| {
            let uid = row.get::<_, String>(1)?.trim().to_owned();
            let mut hash: String = row.get(2)?;
            if hash.is_empty() {
                hash = identities.get(&uid).cloned().unwrap_or_default();
            }
            Ok(Link {
                id: row.get(0)?,
                uid,
                hash,
                name: normalize_description(&row.get::<_, String>(3)?),
                currency: row.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    if links.is_empty() {
        return Err(Rejected(
            Reason::Changed,
            "La conexión existente no tiene cuentas bancarias locales que reconectar.",
        ));
    }
    if links
        .iter()
        .map(|link| &link.uid)
        .collect::<HashSet<_>>()
        .len()
        != links.len()
    {
        return Err(Rejected(Reason::Duplicate, DUPLICATE_ACCOUNT));
    }
    Ok(links)
}

fn relink_accounts(
    tx: &Transaction<'_>,
    links: &[Link],
    accounts: Vec<RemoteAccount>,
) -> Result<(), ConnectionError> {
    let matches = match_accounts(links, accounts)?;
    ensure_unique_uids(
        tx,
        links
            .iter()
            .zip(&matches)
            .map(|(link, remote)| (remote.uid.as_str(), Some(link.id))),
    )?;
    for (link, remote) in links.iter().zip(matches) {
        crate::update_one(
            tx,
            "UPDATE ledger_bankaccount
             SET remote_uid=?1, identification_hash=COALESCE(NULLIF(?2,''),identification_hash),
                 display_name=?3, currency='EUR'
             WHERE id=?4",
            params![remote.uid, remote.hash, remote.name, link.id],
        )?;
        if link.uid != remote.uid || link.currency != "EUR" {
            crate::update_one(
                tx,
                "UPDATE ledger_bankaccount
                 SET remote_balance=NULL, balance_updated_at=NULL, remote_balance_type='',
                     remote_balance_currency='', remote_balance_reference_date=NULL,
                     balance_provenance_updated_at=NULL, verified_daily_closes='{}'
                 WHERE id=?1",
                [link.id],
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "../tests/support/mod.rs"]
mod support;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    use support::{install_schema, scalar};

    fn session_pair(db: &mut Connection) -> (Value, Value) {
        crate::configure_connection(db, crate::DEFAULT_BUSY_TIMEOUT).unwrap();
        install_schema(db);
        let old = json!({"session_id":"previous","accounts":[
            {"uid":"old","currency":"EUR","name":"Earlier"},
            {"uid":"fixed","currency":"EUR","name":"Stable","identification_hash":"hash2"}
        ]});
        assert_eq!(create_connection(db, &old, "Test", "ES").unwrap(), 1);
        db.execute_batch(
            "UPDATE ledger_bankaccount SET remote_balance=80.25, balance_updated_at='2024-06-11',
                 remote_balance_type='CLBD', remote_balance_currency='EUR', remote_balance_reference_date='2024-06-10',
                 balance_provenance_updated_at='2024-06-11',
                 verified_daily_closes=json_object('2024-06-10','80.25')"
        ).unwrap();
        let historical = json!({"aspsp":{"name":"TEST","country":"ES"},"accounts_data":[
            {"uid":"old","identification_hash":"hash1"}
        ]});
        let next = json!({"session_id":"new","aspsp":{"name":" Test ","country":"es"},"accounts":[
            {"uid":"fixed","currency":"EUR","name":"Stable"},
            {"uid":"new","currency":"EUR","name":"Renewed","identification_hash":"hash1"}
        ]});
        (historical, next)
    }

    #[test]
    fn history_must_belong_to_the_same_bank_and_session_at_commit_time() {
        let (mut db, other) = support::shared_connections("reconnect");
        let (history, next) = session_pair(&mut db);

        let mut unrelated = history.clone();
        unrelated["aspsp"]["country"] = json!("PT");
        for old in [None, Some(unrelated)] {
            let result = reconnect_with_history(&mut db, 1, &next, |_| old);
            assert!(
                matches!(result,Err(Rejected(Reason::Changed, message)) if message.contains("inequívoca"))
            );
        }
        let result = reconnect_with_history(&mut db, 1, &next, |id| {
            assert_eq!(id, "previous");
            other
                .execute(
                    "UPDATE ledger_bankconnection SET session_id='concurrent'",
                    [],
                )
                .unwrap();
            Some(history)
        });
        assert!(
            matches!(result,Err(Rejected(Reason::Changed, message)) if message.contains("cambió"))
        );
        assert_eq!(StoredSession::load(&db, 1).unwrap().id, "concurrent");
        assert!(scalar::<bool>(
            &db,
            "SELECT remote_uid='old' AND identification_hash='' AND remote_balance=80.25
            FROM ledger_bankaccount WHERE id=1"
        ));
    }

    #[test]
    fn relinking_is_atomic_and_only_a_changed_account_loses_balance_evidence() {
        let mut db = Connection::open_in_memory().unwrap();
        let (history, next) = session_pair(&mut db);
        db.execute_batch(
            "CREATE TRIGGER reject_second BEFORE UPDATE OF remote_uid ON ledger_bankaccount
             WHEN OLD.id=2 BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
        let result = reconnect_with_history(&mut db, 1, &next, |_| Some(history.clone()));
        assert!(matches!(
            result,
            Err(ConnectionError::Sqlite(
                rusqlite::Error::StatementChangedRows(0)
            ))
        ));
        assert_eq!(StoredSession::load(&db, 1).unwrap().id, "previous");
        assert!(scalar::<bool>(
            &db,
            "SELECT remote_uid='old' AND remote_balance=80.25 AND verified_daily_closes<>'{}'
             FROM ledger_bankaccount WHERE id=1"
        ));
        db.execute_batch("DROP TRIGGER reject_second").unwrap();
        assert_eq!(
            reconnect_with_history(&mut db, 1, &next, |_| Some(history)).unwrap(),
            1
        );
        assert!(scalar::<bool>(
            &db,
            "SELECT account_id=1 AND remote_uid='new' AND identification_hash='hash1'
             AND remote_balance IS NULL AND balance_updated_at IS NULL AND remote_balance_type=''
             AND remote_balance_currency='' AND remote_balance_reference_date IS NULL
             AND balance_provenance_updated_at IS NULL AND verified_daily_closes='{}'
             FROM ledger_bankaccount WHERE id=1"
        ));
        assert!(scalar::<bool>(
            &db,
            "SELECT account_id=2 AND remote_uid='fixed' AND identification_hash='hash2'
             AND remote_balance=80.25 AND verified_daily_closes=json_object('2024-06-10','80.25')
             FROM ledger_bankaccount WHERE id=2"
        ));
        assert_eq!(StoredSession::load(&db, 1).unwrap().id, "new");

        let repeated =
            reconnect_with_history(&mut db, 1, &next, |_| panic!("all links have a known hash"));
        assert_eq!(repeated.unwrap(), 1);
    }

    #[test]
    fn historical_identity_requires_unique_uid_and_unique_hash() {
        let session = json!({"accounts_data":[
            {"uid":"first", "identification_hash":"hash1"},
            {"uid":"first", "identification_hash":"hash2"},
            {"uid":"second", "identification_hash":"hash2"},
            {"uid":"third", "account_id":{"iban":"xx 12 3"}},
            {"uid":"fourth", "account_id":{"iban":"XX123"}},
            {"uid":"fifth", "identification_hash":" current "},
            {"uid":"missing"}
        ]});
        assert_eq!(
            unique_identities(&session),
            HashMap::from([("fifth".into(), "current".into())])
        );
    }

    #[test]
    fn renewal_cannot_assign_a_shared_hash_by_link_order() {
        let next = json!({"session_id":"new","accounts":[
            {"uid":"new1","currency":"EUR","name":"Joint","identification_hash":"H"},
            {"uid":"new2","currency":"EUR","name":"Joint"}
        ]});
        for order in [["old1", "old2"], ["old2", "old1"]] {
            let mut db = Connection::open_in_memory().unwrap();
            install_schema(&db);
            let accounts = order.map(|uid| {
                json!({
                    "uid":uid,"currency":"EUR","name":"Joint","identification_hash":"H"
                })
            });
            let old = json!({"session_id":"previous","accounts":accounts});
            let id = create_connection(&mut db, &old, "Test", "ES").unwrap();
            db.execute("UPDATE ledger_bankaccount SET remote_balance=100+id", [])
                .unwrap();
            let result = reconnect_with_history(&mut db, id, &next, |_| panic!("known hashes"));
            assert!(
                matches!(result, Err(Rejected(Reason::Changed, message)) if message.contains("inequívoca"))
            );
            assert_eq!(StoredSession::load(&db, id).unwrap().id, "previous");
            for (link_id, uid) in (1..).zip(order) {
                assert!(db.query_row(
                    "SELECT remote_uid=?1 AND identification_hash='H' AND account_id=id AND remote_balance=100+id
                     FROM ledger_bankaccount WHERE id=?2",
                    params![uid, link_id], |row| row.get::<_, bool>(0)
                ).unwrap());
            }
        }
    }

    #[test]
    fn stable_uid_or_unique_name_can_disambiguate_a_shared_hash() {
        let links = [(1, "old", "A"), (2, "fixed", "B")].map(|(id, uid, name)| Link {
            id,
            uid: uid.into(),
            hash: "H".into(),
            name: name.into(),
            currency: "EUR".into(),
        });
        for (uid, name) in [("fixed", "A"), ("rotated", "B")] {
            let session = json!({"accounts":[
                {"uid":uid,"currency":"EUR","name":name},
                {"uid":"new","currency":"EUR","name":"Joint","identification_hash":"H"}
            ]});
            let matches =
                match_accounts(&links, authorized_accounts(&session, "Bank").unwrap().0).unwrap();
            assert_eq!(
                (matches[0].uid.as_str(), matches[1].uid.as_str()),
                ("new", uid)
            );
        }
    }

    #[test]
    fn reserve_uids_before_hashes_and_only_fall_back_to_an_unambiguous_name() {
        let link = |id, uid: &str, hash: &str| Link {
            id,
            uid: uid.into(),
            hash: hash.into(),
            name: "Straße Uno".into(),
            currency: "EUR".into(),
        };
        let links = [
            link(1, "old-a", "A"),
            link(2, "old-b", "B"),
            link(3, "fixed", "C"),
        ];
        let mut session = json!({"accounts":[
            {"uid":"fixed","currency":"EUR","identification_hash":"A"},
            {"uid":"new-b","currency":"EUR","identification_hash":"B"},
            {"uid":"new-a","currency":"EUR","name":" STRASSE   Uno "},
            {"uid":"excluded","currency":"USD"}
        ]});
        let matches =
            match_accounts(&links, authorized_accounts(&session, "Bank").unwrap().0).unwrap();
        assert_eq!(
            matches
                .iter()
                .map(|account| account.uid.as_str())
                .collect::<Vec<_>>(),
            ["new-a", "new-b", "fixed"]
        );
        session["accounts"][2]["identification_hash"] = json!("different");
        assert!(match_accounts(&links, authorized_accounts(&session, "Bank").unwrap().0).is_err());
        session["accounts"][2]["identification_hash"] = json!("");
        session["accounts"][1]["identification_hash"] = json!("");
        session["accounts"][1]["name"] = json!("Straße Uno");
        assert!(match_accounts(&links, authorized_accounts(&session, "Bank").unwrap().0).is_err());
    }
}
