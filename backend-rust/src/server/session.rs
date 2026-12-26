//! Authentication shared by the API and the staff area.
use super::{AuthenticatedIdentity, auth_hash, sign_session, transaction_behavior};
use backend_rust_auth::{encode_current_password, random_string, verify_password};
use chrono::{DateTime, Duration, Utc};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::json;

pub(super) const LIFETIME: Duration = Duration::days(30);

pub(super) fn persistent_login(data: &serde_json::Value) -> bool {
    !super::standalone()
        || (!super::auth_routes::demo_mode() && data["remember_me"].as_bool() == Some(true))
}

pub(super) enum Access {
    Application { previous: Option<String> },
    Administration,
}

pub(super) enum LoginError {
    Invalid,
    StaffRequired,
    Unavailable,
    Storage,
}

impl From<rusqlite::Error> for LoginError {
    fn from(_: rusqlite::Error) -> Self {
        Self::Storage
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SetupDatabaseState {
    Required,
    AlreadySetup,
    Damaged,
}

pub(super) enum SetupError {
    AlreadySetup,
    Damaged,
    Unavailable,
    Storage,
}

impl From<rusqlite::Error> for SetupError {
    fn from(_: rusqlite::Error) -> Self {
        Self::Storage
    }
}

pub(super) fn remove(db: &Connection, key: Option<String>) -> rusqlite::Result<()> {
    if let Some(key) = key {
        db.execute("DELETE FROM django_session WHERE session_key=?1", [key])?;
    }
    Ok(())
}

/// Fail closed on any missing schema, integrity error, or pre-existing financial data.
pub(super) fn setup_database_state(db: &Connection) -> SetupDatabaseState {
    match db.query_row("SELECT EXISTS(SELECT 1 FROM auth_user) OR EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='auth_user' AND seq>0)", [], |row| {
        row.get::<_, i64>(0)
    }) {
        Ok(1) => return SetupDatabaseState::AlreadySetup,
        Ok(0) => {}
        _ => return SetupDatabaseState::Damaged,
    }

    let required_tables: i64 = match db.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('auth_user','django_session','django_migrations','ledger_account','ledger_transaction')",
        [],
        |row| row.get(0),
    ) {
        Ok(count) => count,
        Err(_) => return SetupDatabaseState::Damaged,
    };
    if required_tables != 5 {
        return SetupDatabaseState::Damaged;
    }

    let migrated = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM django_migrations)",
            [],
            |row| row.get::<_, i64>(0),
        )
        .ok();
    if migrated != Some(1) {
        return SetupDatabaseState::Damaged;
    }

    let integrity = db
        .query_row("PRAGMA quick_check(1)", [], |row| row.get::<_, String>(0))
        .ok();
    if integrity.as_deref() != Some("ok") {
        return SetupDatabaseState::Damaged;
    }

    // Refuse setup if auth_user was wiped from a database with existing financial data.
    let has_financial_data = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM ledger_account) OR EXISTS(SELECT 1 FROM ledger_transaction)",
            [],
            |row| row.get::<_, i64>(0),
        )
        .ok();
    if has_financial_data != Some(0) {
        return SetupDatabaseState::Damaged;
    }

    SetupDatabaseState::Required
}

pub(super) fn insert_session(
    tx: &Transaction<'_>,
    user_id: i64,
    username: String,
    password_hash: &str,
    now: DateTime<Utc>,
    persistent: bool,
) -> rusqlite::Result<(AuthenticatedIdentity, String)> {
    let expiry = now
        + if persistent {
            LIFETIME
        } else {
            Duration::hours(12)
        };
    let expires_at = expiry.to_rfc3339();
    let data = json!({
        "_auth_user_id": user_id.to_string(),
        "_auth_user_backend": "django.contrib.auth.backends.ModelBackend",
        "_auth_user_hash": auth_hash(password_hash),
        "_miscuentas_auth_expires_at": expires_at,
    });
    let key = random_string(32);
    tx.execute(
        "INSERT INTO django_session(session_key,session_data,expire_date) VALUES(?1,?2,?3)",
        params![
            key,
            sign_session(&data)?,
            expiry.format("%Y-%m-%d %H:%M:%S%.f+00:00").to_string()
        ],
    )?;
    Ok((
        AuthenticatedIdentity {
            user_id,
            username,
            expires_at,
        },
        key,
    ))
}

pub(super) struct SetupPreferences<'a> {
    pub language: &'a str,
    pub zone: chrono_tz::Tz,
    pub account: &'a str,
    pub opening: String,
}
// Never re-create categories removed by the owner or relabel an imported ledger.
fn starter_catalog(db: &Connection, language: &str) -> rusqlite::Result<()> {
    let locale = match language {
        "es" => 1,
        "fr" => 2,
        "de" => 3,
        _ => 0,
    };
    if !db
        .prepare("SELECT 1 FROM ledger_category LIMIT 1")?
        .exists([])?
    {
        for (index, (kind, names, color)) in [
            (
                "expense",
                ["Housing", "Vivienda", "Logement", "Wohnen"],
                "#3478f6",
            ),
            (
                "expense",
                ["Groceries", "Supermercado", "Courses", "Lebensmittel"],
                "#30a36c",
            ),
            (
                "expense",
                ["Eating out", "Restaurantes", "Restaurants", "Restaurants"],
                "#ff9f0a",
            ),
            (
                "expense",
                ["Transport", "Transporte", "Transports", "Mobilität"],
                "#af52de",
            ),
            (
                "expense",
                ["Health", "Salud", "Santé", "Gesundheit"],
                "#e04c68",
            ),
            (
                "expense",
                ["Shopping", "Compras", "Achats", "Einkäufe"],
                "#26a4b8",
            ),
            (
                "expense",
                ["Leisure", "Ocio", "Loisirs", "Freizeit"],
                "#5e5ce6",
            ),
            (
                "expense",
                [
                    "Other expenses",
                    "Otros gastos",
                    "Autres dépenses",
                    "Sonstige Ausgaben",
                ],
                "#8e8e93",
            ),
            (
                "income",
                ["Salary", "Nómina", "Salaire", "Gehalt"],
                "#30a36c",
            ),
            (
                "income",
                [
                    "Other income",
                    "Otros ingresos",
                    "Autres revenus",
                    "Sonstige Einnahmen",
                ],
                "#3478f6",
            ),
        ]
        .into_iter()
        .enumerate()
        {
            db.execute("INSERT INTO ledger_category (name, kind, color, icon, active, exclude_from_analytics, sort_order, is_favorite)
              VALUES (?1,?2,?3,'',1,0,?4,0)", params![names[locale], kind, color, index as i64])?;
        }
    }
    db.execute(
        "INSERT INTO ledger_importprofile (name, delimiter, date_format, date_column, description_column, amount_column, category_column, subcategory_column)
        SELECT ?1, ',', '%Y-%m-%d', 'date', 'description', 'amount', 'category', 'subcategory' WHERE NOT EXISTS (SELECT 1 FROM ledger_importprofile)",
        [["Generic CSV", "CSV genérico", "CSV générique", "Standard-CSV"][locale]],
    )?;
    Ok(())
}

pub(super) fn create_initial_account(
    prefs: SetupPreferences<'_>,
    db: &mut Connection,
    username: &str,
    password: &str,
    previous: Option<String>,
) -> Result<(AuthenticatedIdentity, String), SetupError> {
    match setup_database_state(db) {
        SetupDatabaseState::Required => {}
        SetupDatabaseState::AlreadySetup => return Err(SetupError::AlreadySetup),
        SetupDatabaseState::Damaged => return Err(SetupError::Damaged),
    }

    // Hash before acquiring SQLite's write lock so concurrent readers aren't stalled.
    let encoded = encode_current_password(password);
    let behavior = match transaction_behavior() {
        TransactionBehavior::Exclusive => TransactionBehavior::Exclusive,
        _ => TransactionBehavior::Immediate,
    };
    let tx = db
        .transaction_with_behavior(behavior)
        .map_err(|_| SetupError::Unavailable)?;

    // Recheck under the write lock so concurrent setup requests cannot create two accounts.
    match setup_database_state(&tx) {
        SetupDatabaseState::Required => {}
        SetupDatabaseState::AlreadySetup => return Err(SetupError::AlreadySetup),
        SetupDatabaseState::Damaged => return Err(SetupError::Damaged),
    }

    let now = Utc::now();
    let login = now.format("%Y-%m-%d %H:%M:%S%.f").to_string();
    let joined = now.format("%Y-%m-%d %H:%M:%S%.6f").to_string();
    tx.execute(
        "INSERT INTO auth_user
         (password,last_login,is_superuser,username,first_name,last_name,email,is_staff,is_active,date_joined)
         VALUES (?1,?2,1,?3,'','','',1,1,?4)",
        params![encoded, login, username, joined],
    )?;
    let id = tx.last_insert_rowid();
    backend_rust::ledger::calendar::save_ledger_zone(&tx, prefs.zone)?;
    starter_catalog(&tx, prefs.language)?;
    if !prefs.account.is_empty() {
        tx.execute("INSERT INTO ledger_account (name,kind,opening_balance,active,color,created_at) VALUES(?1,'checking',?2,1,'#3069AA',?3)",params![prefs.account,prefs.opening,joined])?;
    }
    remove(&tx, previous)?;
    let result = insert_session(
        &tx,
        id,
        username.to_owned(),
        &encoded,
        now,
        !super::standalone(),
    )?;
    tx.commit()?;
    Ok(result)
}

pub(super) fn start(
    db: &mut Connection,
    username: &str,
    password: &str,
    access: Access,
    persistent: bool,
) -> Result<(AuthenticatedIdentity, String), LoginError> {
    use LoginError::{Invalid, StaffRequired, Unavailable};
    let (id, original): (i64, String) = db
        .query_row(
            "SELECT id,password FROM auth_user WHERE username=?1 AND is_active=1",
            [username],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|_| Invalid)?;
    let upgrade = verify_password(password, &original).ok_or(Invalid)?;
    let replacement = upgrade.then(|| encode_current_password(password));

    // Recheck the account under the write lock after the expensive verification.
    let tx = db
        .transaction_with_behavior(transaction_behavior())
        .map_err(|_| Unavailable)?;
    let (username, staff): (String, bool) = tx
        .query_row(
            "SELECT username,is_staff FROM auth_user WHERE id=?1 AND password=?2 AND is_active=1",
            params![id, original],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or(Invalid)?;
    // A verified, transparent re-encoding keeps existing passkeys. A password
    // change goes through the operator CLI and deliberately invalidates them.
    if let Some(encoded) = &replacement
        && tx.table_exists(None, "cents_passkeys")?
    {
        tx.execute(
            "UPDATE cents_passkeys SET binding=?1 WHERE owner=?2 AND binding=?3",
            params![auth_hash(encoded), id, auth_hash(&original)],
        )?;
    }
    let require_staff = matches!(access, Access::Administration);
    if require_staff && !staff {
        // A valid Django password is upgraded even if staff access is denied.
        if let Some(encoded) = replacement {
            let count=tx.execute(
                "UPDATE auth_user SET password=?1 WHERE id=?2 AND password=?3 AND is_active=1 AND is_staff=0",
                params![encoded,id,original],
            )?;
            if count != 1 {
                return Err(Invalid);
            }
            tx.commit()?;
        }
        return Err(StaffRequired);
    }

    let now = Utc::now();
    let login = now.format("%Y-%m-%d %H:%M:%S%.f").to_string();
    let changed = if let Some(encoded) = &replacement {
        tx.execute(
            "UPDATE auth_user SET password=?1,last_login=?2 WHERE id=?3 AND password=?4 AND is_active=1 AND (?5=0 OR is_staff=1)",
            params![encoded,login,id,original,require_staff],
        )?
    } else {
        tx.execute(
            "UPDATE auth_user SET last_login=?1 WHERE id=?2 AND password=?3 AND is_active=1 AND (?4=0 OR is_staff=1)",
            params![login,id,original,require_staff],
        )?
    };
    if changed != 1 {
        return Err(Invalid);
    }
    if let Access::Application { previous } = access {
        remove(&tx, previous)?;
    }
    let effective_hash = replacement.as_deref().unwrap_or(&original);
    let result = insert_session(&tx, id, username, effective_hash, now, persistent)?;
    tx.commit()?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transparent_password_upgrade_keeps_only_the_owners_current_passkeys() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE auth_user(id INTEGER PRIMARY KEY, username TEXT, password TEXT, is_active INTEGER, is_staff INTEGER, last_login TEXT);
             CREATE TABLE django_session(session_key TEXT, session_data TEXT, expire_date TEXT);
             CREATE TABLE cents_passkeys(owner INTEGER, binding TEXT);",
        ).unwrap();
        let original = "pbkdf2_sha256$870000$salt$fNU/4lq8aS9EBEHOyuSw3sTkweBF0CRKmu1RBT6udfg=";
        let binding = auth_hash(original);
        db.execute(
            "INSERT INTO auth_user VALUES(1,'owner',?1,1,1,NULL)",
            [original],
        )
        .unwrap();
        db.execute(
            "INSERT INTO cents_passkeys VALUES(1,?1),(1,'revoked'),(2,?1)",
            [&binding],
        )
        .unwrap();
        assert!(
            start(
                &mut db,
                "owner",
                "test-password",
                Access::Application { previous: None },
                true
            )
            .is_ok()
        );
        let hash: String = db
            .query_row("SELECT password FROM auth_user", [], |r| r.get(0))
            .unwrap();
        assert_ne!(hash, original);
        let bindings: Vec<String> = db
            .prepare("SELECT binding FROM cents_passkeys ORDER BY rowid")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(bindings, [auth_hash(&hash), "revoked".into(), binding]);
    }
}
