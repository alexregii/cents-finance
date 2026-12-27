//! Account and reconciliation operations shared by HTTP adapters.
//!
//! Domain errors and storage never carry an HTTP status. The compatibility
//! boundary owns the envelope for each route.
// Only exact importer messages may pass through to connection and run responses.
#[path = "../bank_conflicts.rs"]
mod conflict;
mod http;
pub use http::{
    account_detail_delete, account_detail_get, account_detail_get_with_actions,
    account_detail_patch, account_reconciliations_get, account_reconciliations_post, accounts_get,
    accounts_post,
};

use super::account_summary::{AccountFields, AccountSummary, bank_links};
use super::balances::{
    BalanceError, ReconciliationSnapshot, accumulate_movements, bank_daily_reconciliation,
    latest_reconciliation_snapshot, with_movements,
};
use super::transaction_summary::{TransactionQueryError, recent_transactions};
use super::{Cents, cents_from_sqlite_text, django_money_field, format_cents, money_json};
use crate::django_form::{REQUIRED, checkbox, invalid_choice, required_text, string};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap};

const DEPENDENCY_LABELS: [(&str, &str, &str); 7] = [
    (
        "transactions",
        "movimiento asociado",
        "movimientos asociados",
    ),
    (
        "import_batches",
        "lote de importación asociado",
        "lotes de importación asociados",
    ),
    (
        "recurring_rules",
        "regla recurrente asociada",
        "reglas recurrentes asociadas",
    ),
    (
        "category_rules",
        "regla de categorización asociada",
        "reglas de categorización asociadas",
    ),
    (
        "bank_connections",
        "conexión bancaria asociada",
        "conexiones bancarias asociadas",
    ),
    (
        "reconciliation_snapshots",
        "conciliación asociada",
        "conciliaciones asociadas",
    ),
    (
        "subscription_reviews",
        "revisión de suscripción asociada",
        "revisiones de suscripción asociadas",
    ),
];

#[derive(Debug)]
pub enum AccountError {
    Missing,
    Invalid(String),
    Fields(Map<String, Value>),
    Dependencies(BTreeMap<&'static str, i64>),
    NotPersisted,
    Database(rusqlite::Error),
    Balance(BalanceError),
    Transactions(TransactionQueryError),
    Overflow,
    InvalidMoney,
}

impl std::fmt::Display for AccountError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Missing => formatter.write_str("missing account"),
            Self::NotPersisted => formatter.write_str("account write could not be verified"),
            Self::Invalid(message) => formatter.write_str(message),
            Self::Fields(_) => formatter.write_str("invalid account form"),
            Self::Dependencies(_) => formatter.write_str("account is in use"),
            Self::Database(error) => write!(formatter, "{error}"),
            Self::Balance(error) => write!(formatter, "{error}"),
            Self::Transactions(error) => write!(formatter, "{error}"),
            Self::Overflow => {
                formatter.write_str("account calculation exceeds the supported range")
            }
            Self::InvalidMoney => formatter.write_str("stored money is not exact cents"),
        }
    }
}

impl std::error::Error for AccountError {}

impl From<rusqlite::Error> for AccountError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}

impl From<BalanceError> for AccountError {
    fn from(error: BalanceError) -> Self {
        Self::Balance(error)
    }
}

pub type AccountResult<T> = Result<T, AccountError>;

/// Parameters supplied by the caller so this library has no clock, settings,
/// or timezone dependency of its own.
pub struct AccountContext<'a> {
    /// Caller-local ISO date, matching Django `timezone.localdate()`.
    pub local_today: &'a str,
    /// Timestamp to write for a new snapshot, in Django SQLite UTC storage form.
    pub created_at_utc: &'a str,
    pub banking_configured: bool,
    /// Format stored timestamps like Django `api_datetime` in the active timezone.
    pub localize_datetime: &'a dyn Fn(&str) -> String,
}

/// Shared read model for the directory, account selectors and the dashboard.
/// Amounts and identifiers stay typed. JSON is only passed through to the view.
pub(crate) struct AccountCatalog {
    pub accounts: Vec<CatalogAccount>,
    pub connections: Vec<CatalogConnection>,
}

pub(crate) struct CatalogAccount {
    pub id: i64,
    pub balance: Cents,
    pub active: bool,
    pub connection_id: Option<i64>,
    pub payload: Value,
}

pub(crate) struct CatalogConnection {
    pub id: i64,
    pub has_error: bool,
    pub payload: Value,
}

pub fn active_account_options(
    connection: &Connection,
    localize: &dyn Fn(&str) -> String,
) -> AccountResult<Vec<Value>> {
    let _snapshot = super::read_snapshot(connection)?;
    let ids = connection
        .prepare("SELECT id FROM ledger_account WHERE active = 1")?
        .query_map([], |row| row.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    account_options(connection, Some(&ids), localize)
}

pub fn account_options(
    connection: &Connection,
    ids: Option<&[i64]>,
    localize_datetime: &dyn Fn(&str) -> String,
) -> AccountResult<Vec<Value>> {
    Ok(catalog(connection, ids, localize_datetime, false)?
        .into_iter()
        .map(|row| row.payload)
        .collect())
}

fn catalog(
    connection: &Connection,
    ids: Option<&[i64]>,
    localize: &dyn Fn(&str) -> String,
    include_counts: bool,
) -> AccountResult<Vec<CatalogAccount>> {
    if let Some([]) = ids {
        return Ok(Vec::new());
    }
    let _snapshot = super::read_snapshot(connection)?;
    let accounts = AccountSummary::list(connection, ids)?;
    let account_ids = accounts
        .iter()
        .map(|account| account.id)
        .collect::<Vec<_>>();
    let mut counts = HashMap::<i64, usize>::new();
    let opening = accounts
        .iter()
        .map(|account| (account.id, account.fields.opening_balance))
        .collect();
    let balances = if include_counts {
        accumulate_movements(connection, opening, |id| {
            *counts.entry(id).or_default() += 1
        })?
    } else {
        with_movements(connection, opening)?
    };
    let links = bank_links(connection, &account_ids, localize)?;
    Ok(accounts
        .into_iter()
        .map(|account| {
            let id = account.id;
            let balance = balances[&id];
            let link = links.get(&id);
            let mut payload = account.api_json(balance, link);
            if include_counts {
                payload["transaction_count"] = json!(counts.get(&id).copied().unwrap_or_default());
            }
            CatalogAccount {
                id,
                balance,
                active: account.fields.active,
                connection_id: link.map(|b| b.connection_id),
                payload,
            }
        })
        .collect())
}

impl AccountCatalog {
    pub fn active(&self) -> impl Iterator<Item = &CatalogAccount> {
        self.accounts.iter().filter(|row| row.active)
    }

    pub fn load(
        connection: &Connection,
        localize: &dyn Fn(&str) -> String,
        include_details: bool,
    ) -> AccountResult<Self> {
        let _snapshot = super::read_snapshot(connection)?;
        let accounts = catalog(connection, None, localize, include_details)?;
        let by_id: HashMap<_, _> = accounts.iter().map(|row| (row.id, &row.payload)).collect();
        let mut linked: HashMap<i64, Vec<&Value>> = HashMap::new();
        let mut query = connection.prepare(
            "SELECT connection_id, account_id FROM ledger_bankaccount ORDER BY display_name",
        )?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let id: i64 = row.get(1)?;
            linked
                .entry(row.get(0)?)
                .or_default()
                .push(by_id.get(&id).ok_or(BalanceError::MissingAccount(id))?);
        }
        let connections = connection_rows(connection)?
            .iter()
            .map(|row| {
                let references = linked.remove(&row.id).unwrap_or_default();
                CatalogConnection {
                    id: row.id,
                    has_error: !row.last_error.is_empty(),
                    payload: connection_json(row, &references, localize, include_details),
                }
            })
            .collect();
        Ok(Self {
            accounts,
            connections,
        })
    }
}

pub fn account_reference_json(
    connection: &Connection,
    account_id: i64,
    balance: Cents,
    localize_datetime: &dyn Fn(&str) -> String,
) -> AccountResult<Option<Value>> {
    let _snapshot = super::read_snapshot(connection)?;
    let Some(account) = AccountSummary::load(connection, account_id)? else {
        return Ok(None);
    };
    account_json(connection, &account, balance, localize_datetime).map(Some)
}

fn detail(
    connection: &Connection,
    account_id: i64,
    context: &AccountContext<'_>,
    include_actions: bool,
) -> AccountResult<Value> {
    let _snapshot = super::read_snapshot(connection)?;
    let Some(account) = AccountSummary::load(connection, account_id)? else {
        return Err(AccountError::Missing);
    };
    let balance = full_balance(connection, &account)?;
    let links = bank_links(connection, &[account_id], context.localize_datetime)?;
    let link = links.get(&account_id);
    let account = account.api_json(balance, link);
    let today = context.local_today;
    let period_start = super::calendar::complete_date(today)
        .map(super::calendar::month_start)
        .ok_or(AccountError::Overflow)?
        .to_string();
    let (income, expense) = period_totals(connection, account_id, &period_start, today)?;
    let recent = recent_transactions(connection, Some(account_id), context.localize_datetime)
        .map_err(AccountError::Transactions)?;
    let (connection_json, bank_daily) = if let Some(link) = link {
        let bank = linked_connection(
            connection,
            link.connection_id,
            context.localize_datetime,
            Some((account_id, &account)),
            include_actions,
        )?
        .ok_or(rusqlite::Error::QueryReturnedNoRows)?;
        let mut daily = bank_daily_json(bank_daily_reconciliation(connection, link.id, today)?);
        if include_actions {
            // last_transaction_date is the checkpoint, including empty windows.
            let booking: Option<String> = connection.query_row(
                "SELECT MAX(booking_date) FROM ledger_banktransaction WHERE bank_account_id=?1",
                [link.id],
                |row| row.get(0),
            )?;
            daily["last_booking_date"] = json!(booking);
        }
        (Some(bank), Some(daily))
    } else {
        (None, None)
    };
    let latest = latest_reconciliation_snapshot(connection, account_id)?
        .map(|snapshot| snapshot_json(&snapshot, context.localize_datetime));
    Ok(json!({
            "account": account,
            "period": {
                "start": period_start,
                "end": today,
                "income": money_json(income),
                "expense": money_json(expense),
            },
            "recent": recent,
            "connection": connection_json,
            "bank_daily_reconciliation": bank_daily,
            "latest_reconciliation": latest,
    }))
}

fn form(
    fields: &Map<String, Value>,
    current: Option<&AccountFields>,
) -> AccountResult<AccountFields> {
    let mut errors = Map::new();
    let text = |field: &str, original: Option<&str>| match fields.get(field) {
        Some(value) => string(value).into_owned(),
        None => original.unwrap_or_default().to_owned(),
    };
    let name = fields
        .get("name")
        .map(|v| string(v).trim().to_owned())
        .or_else(|| current.map(|row| row.name.clone()))
        .unwrap_or_default();
    let color = text("color", current.map(|row| row.color.as_str()))
        .trim()
        .to_owned();
    required_text("name", &name, 80, &mut errors);
    required_text("color", &color, 7, &mut errors);
    let kind = text("kind", current.map(|row| row.kind.as_str()));
    if kind.is_empty() {
        errors.insert("kind".into(), json!([REQUIRED]));
    } else if !matches!(kind.as_str(), "checking" | "savings") {
        errors.insert("kind".into(), json!([invalid_choice(&kind)]));
    }
    let opening = match fields.get("opening_balance") {
        Some(value) => django_money_field(Some(value)),
        None => Ok(current.map(|row| row.opening_balance)),
    };
    let active = fields
        .get("active")
        .map(checkbox)
        .unwrap_or_else(|| current.is_some_and(|row| row.active));
    match opening.and_then(|value| value.ok_or(REQUIRED)) {
        Ok(opening_balance) if errors.is_empty() => {
            return Ok(AccountFields {
                name,
                kind,
                color,
                active,
                opening_balance,
            });
        }
        Err(message) => {
            errors.insert("opening_balance".into(), json!([message]));
        }
        Ok(_) => {}
    }
    Err(AccountError::Fields(errors))
}

fn save(
    db: &mut Connection,
    id: Option<i64>,
    fields: Result<Map<String, Value>, String>,
    context: &AccountContext<'_>,
) -> AccountResult<Value> {
    let fields = fields.map_err(AccountError::Invalid);
    match id {
        None => {
            let input = form(&fields?, None)?;
            super::write(db, |tx| save_form(tx, None, input, context))
        }
        Some(id) => super::write(db, |tx| {
            let current = AccountSummary::load(tx, id)?.ok_or(AccountError::Missing)?;
            let input = form(&fields?, Some(&current.fields))?;
            save_form(tx, Some(id), input, context)
        }),
    }
}

fn save_form(
    db: &Connection,
    id: Option<i64>,
    input: AccountFields,
    context: &AccountContext<'_>,
) -> AccountResult<Value> {
    let opening = format_cents(input.opening_balance);
    let saved = match id {
        None => db.query_row(
            "INSERT INTO ledger_account (name,kind,opening_balance,active,color,created_at)
             VALUES (?1,?2,?3,?4,?5,?6) RETURNING id",
            params![
                input.name,
                input.kind,
                opening,
                input.active,
                input.color,
                context.created_at_utc
            ],
            |row| row.get(0),
        ),
        Some(id) => db.query_row(
            "UPDATE ledger_account SET name=?1,kind=?2,opening_balance=?3,active=?4,color=?5
             WHERE id=?6 RETURNING id",
            params![
                input.name,
                input.kind,
                opening,
                input.active,
                input.color,
                id
            ],
            |row| row.get(0),
        ),
    };
    let id = match saved {
        Err(error)
            if error.sqlite_error().is_some_and(|code| {
                code.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
            }) =>
        {
            let mut fields = Map::new();
            fields.insert("name".into(), json!(["Ya existe Cuenta con este Nombre."]));
            return Err(AccountError::Fields(fields));
        }
        id => id?,
    };
    let account = AccountSummary::load(db, id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
    if account.fields != input {
        return Err(AccountError::NotPersisted);
    }
    account_json(
        db,
        &account,
        full_balance(db, &account)?,
        context.localize_datetime,
    )
}

fn full_balance(connection: &Connection, account: &AccountSummary) -> AccountResult<Cents> {
    let balances = with_movements(
        connection,
        BTreeMap::from([(account.id, account.fields.opening_balance)]),
    )?;
    Ok(balances[&account.id])
}

fn remove(db: &mut impl super::WriteScope, id: i64) -> AccountResult<()> {
    let result = db.atomic(|tx| {
        let exists = || {
            tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM ledger_account WHERE id=?1)",
                [id],
                |row| row.get::<_, bool>(0),
            )
        };
        if !exists()? {
            return Err(AccountError::Missing);
        }
        let dependencies = account_dependencies(tx, id)?;
        if dependencies.values().any(|count| *count > 0) {
            return Err(AccountError::Dependencies(dependencies));
        }
        let previous_violations = unlisted_account_violations(tx)?;
        let affected = tx.execute("DELETE FROM ledger_account WHERE id=?1", [id])?;
        if affected != 1 || exists()? {
            return Err(AccountError::NotPersisted);
        }
        // A nested SAVEPOINT does not check deferred foreign keys at RELEASE.
        // Look only at extensions to the account catalogue, never rescan the ledger.
        if unlisted_account_violations(tx)? > previous_violations {
            return Err(AccountError::Dependencies(dependencies));
        }
        Ok(())
    });
    // References outside the known catalogue may only be rejected at COMMIT.
    match result {
        Err(AccountError::Database(error))
            if error.sqlite_error().is_some_and(|code| {
                code.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY
            }) =>
        {
            let unknown = DEPENDENCY_LABELS
                .iter()
                .map(|&(key, _, _)| (key, 0))
                .collect();
            Err(AccountError::Dependencies(unknown))
        }
        result => result,
    }
}

fn account_json(
    connection: &Connection,
    account: &AccountSummary,
    balance: Cents,
    localize_datetime: &dyn Fn(&str) -> String,
) -> AccountResult<Value> {
    let links = bank_links(connection, &[account.id], localize_datetime)?;
    Ok(account.api_json(balance, links.get(&account.id)))
}

struct ConnectionRow {
    id: i64,
    bank_name: String,
    bank_country: String,
    status: String,
    sync_status: String,
    sync_started_at: Option<String>,
    authorized_until: Option<String>,
    last_synced_at: Option<String>,
    last_error: String,
    last_attempt_at: Option<String>,
}

// One reverse lookup in the connection index, even with years of attempts.
// The monotonic run ID also breaks ties when two claims have the same timestamp.
const CONNECTION_COLUMNS: &str = "id, bank_name, bank_country, status, sync_status,
    sync_started_at, authorized_until, last_synced_at, last_error,
    (SELECT started_at FROM ledger_banksyncrun WHERE connection_id=ledger_bankconnection.id
     ORDER BY id DESC LIMIT 1)";

fn read_connection(row: &rusqlite::Row<'_>) -> rusqlite::Result<ConnectionRow> {
    Ok(ConnectionRow {
        id: row.get(0)?,
        bank_name: row.get(1)?,
        bank_country: row.get(2)?,
        status: row.get(3)?,
        sync_status: row.get(4)?,
        sync_started_at: row.get(5)?,
        authorized_until: row.get(6)?,
        last_synced_at: row.get(7)?,
        last_error: row.get(8)?,
        last_attempt_at: row.get(9)?,
    })
}

fn connection_rows(connection: &Connection) -> AccountResult<Vec<ConnectionRow>> {
    let mut statement = connection.prepare(&format!(
        "SELECT {CONNECTION_COLUMNS} FROM ledger_bankconnection ORDER BY bank_name, created_at DESC"
    ))?;
    statement
        .query_map([], read_connection)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(AccountError::Database)
}

pub fn bank_connection_json(
    connection: &Connection,
    id: i64,
    localize_datetime: &dyn Fn(&str) -> String,
) -> AccountResult<Option<Value>> {
    linked_connection(connection, id, localize_datetime, None, false)
}

fn linked_connection(
    connection: &Connection,
    id: i64,
    localize_datetime: &dyn Fn(&str) -> String,
    current: Option<(i64, &Value)>,
    include_actions: bool,
) -> AccountResult<Option<Value>> {
    let _snapshot = super::read_snapshot(connection)?;
    let row = connection
        .query_row(
            &format!("SELECT {CONNECTION_COLUMNS} FROM ledger_bankconnection WHERE id=?1"),
            [id],
            read_connection,
        )
        .optional()?;
    let Some(row) = row else { return Ok(None) };
    let ids = connection
        .prepare("SELECT account_id FROM ledger_bankaccount WHERE connection_id = ?1 ORDER BY display_name")?
        .query_map([id], |record| record.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let missing: Vec<_> = ids
        .iter()
        .copied()
        .filter(|&id| current.is_none_or(|(known, _)| id != known))
        .collect();
    let accounts = catalog(connection, Some(&missing), localize_datetime, false)?;
    let by_id: HashMap<_, _> = accounts
        .iter()
        .map(|row| (row.id, &row.payload))
        .chain(current)
        .collect();
    let linked = ids
        .iter()
        .map(|&id| {
            by_id
                .get(&id)
                .copied()
                .ok_or(BalanceError::MissingAccount(id))
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Some(connection_json(
        &row,
        &linked,
        localize_datetime,
        include_actions,
    )))
}

fn connection_json(
    row: &ConnectionRow,
    accounts: &[&Value],
    localize_datetime: &dyn Fn(&str) -> String,
    include_actions: bool,
) -> Value {
    let sync_started = row.sync_started_at.as_deref().map(localize_datetime);
    let last_synced = row.last_synced_at.as_deref().map(localize_datetime);
    let status_display = match row.status.as_str() {
        "authorized" => "Autorizada",
        "needs_reconnect" => "Necesita reconexión",
        "disconnected" => "Desconectada",
        _ => &row.status,
    };
    let sync_status_display = match row.sync_status.as_str() {
        "idle" => "Sincronizada",
        "syncing" => "Sincronizando",
        "error" => "Error de sincronización",
        _ => &row.sync_status,
    };
    let mut payload = json!({
        "id": row.id,
        "status": row.status,
        "status_display": status_display,
        "sync_status": row.sync_status,
        "sync_status_display": sync_status_display,
        "reconnect_required": row.status == "needs_reconnect",
        "sync_started_at": sync_started.as_deref().unwrap_or(""),
        "sync_started_at_display": sync_started.as_deref().map(display_time).unwrap_or_default(),
        "last_synced_at": last_synced.as_deref().unwrap_or(""),
        "last_synced_at_display": last_synced.as_deref().map(display_datetime).unwrap_or_else(|| "Nunca".to_owned()),
        "last_error": api_bank_error(&row.last_error),
        "bank_name": row.bank_name,
        "bank_country": row.bank_country,
        "authorized_until": row.authorized_until.as_deref().map(localize_datetime).unwrap_or_default(),
        "accounts": accounts,
    });
    if include_actions {
        payload["last_attempt_at"] = json!(
            row.last_attempt_at
                .as_deref()
                .map(localize_datetime)
                .unwrap_or_default()
        );
        payload["can_sync"] = json!(
            row.status == "authorized" && accounts.iter().any(|account| account["active"] == true)
        );
    }
    payload
}

pub fn api_bank_error(message: &str) -> &str {
    const CLOCK: &str =
        "El proveedor rechazó la hora del servidor. Se debe revisar la sincronización del reloj.";
    const LIMIT: &str = "El banco ha alcanzado su límite de consultas. Se reintentará mañana.";
    const SAFE: &[&str] = &[
        CLOCK,
        LIMIT,
        "No se pudo sincronizar con el banco. Inténtalo de nuevo.",
        "La sincronización tardó demasiado y se ha detenido. Vuelve a intentarlo.",
        conflict::DATE,
        conflict::AMOUNT,
        conflict::CURRENCY,
        conflict::DESCRIPTION,
        "El banco reutilizó una referencia para movimientos distintos; revisa la conexión.",
    ];
    if message.is_empty()
        || SAFE.contains(&message)
        || message == "La sincronización ha fallado."
        || message
            .strip_prefix("El banco ha alcanzado su límite de consultas. Reintento tras ")
            .and_then(|value| value.strip_suffix(" UTC."))
            .is_some_and(|stamp| {
                chrono::NaiveDateTime::parse_from_str(stamp, "%Y-%m-%d %H:%M").is_ok()
            })
    {
        return message;
    }
    if let Some(code) = message
        .strip_prefix("No se pudo sincronizar con el banco (HTTP ")
        .and_then(|value| value.strip_suffix(")."))
        && (code == "desconocido"
            || (code.len() == 3
                && code.bytes().all(|byte| byte.is_ascii_digit())
                && matches!(code.as_bytes()[0], b'1'..=b'5')))
    {
        return message;
    }
    SAFE[2]
}

fn display_time(value: &str) -> String {
    value.get(11..16).unwrap_or_default().to_owned()
}

fn display_datetime(value: &str) -> String {
    match (
        value.get(..4),
        value.get(5..7),
        value.get(8..10),
        value.get(11..16),
    ) {
        (Some(year), Some(month), Some(day), Some(time)) => format!("{day}/{month}/{year} {time}"),
        _ => "Nunca".into(),
    }
}

fn bank_daily_json(result: super::balances::BankDailyReconciliation) -> Value {
    let first_difference = result.first_difference.map(|difference| {
        json!({
            "date": difference.date,
            "bank_balance": money_json(difference.bank_balance),
            "ledger_balance": money_json(difference.ledger_balance),
            "difference": money_json(difference.difference),
        })
    });
    json!({"has_verified_closes": result.has_verified_closes, "first_difference": first_difference})
}

fn period_totals(
    connection: &Connection,
    account_id: i64,
    start: &str,
    end: &str,
) -> AccountResult<(Cents, Cents)> {
    let mut statement = connection.prepare(
        "SELECT kind, CAST(amount AS TEXT) FROM ledger_transaction WHERE account_id = ?1 AND archived = 0 AND transfer_group IS NULL AND date >= ?2 AND date <= ?3 AND kind IN ('income', 'expense')",
    )?;
    let mut rows = statement.query(params![account_id, start, end])?;
    let mut income = 0_i128;
    let mut expense = 0_i128;
    while let Some(row) = rows.next()? {
        let kind: String = row.get(0)?;
        let raw: String = row.get(1)?;
        let cents = cents_from_sqlite_text(&raw).map_err(|_| AccountError::InvalidMoney)?;
        let target = if kind == "income" {
            &mut income
        } else {
            &mut expense
        };
        *target = target.checked_add(cents).ok_or(AccountError::Overflow)?;
    }
    Ok((income, expense))
}

// An extension may have a deferred reference to an account that the caller
// will add later. Only new violations belong to this particular operation.
fn unlisted_account_violations(db: &Connection) -> rusqlite::Result<i64> {
    db.query_row(
        r#"SELECT count(*) FROM sqlite_schema AS child
           CROSS JOIN pragma_foreign_key_list(child.name) AS fk
           CROSS JOIN pragma_foreign_key_check(child.name) AS invalid
           WHERE child.type='table'
             AND child.name NOT IN ('ledger_transaction', 'ledger_importbatch',
                 'ledger_recurringrule', 'ledger_categoryrule', 'ledger_reconciliationsnapshot',
                 'ledger_subscriptionreview', 'ledger_bankaccount')
             AND fk."table"='ledger_account' AND invalid.fkid=fk.id"#,
        [],
        |row| row.get(0),
    )
}

fn account_dependencies(db: &Connection, id: i64) -> AccountResult<BTreeMap<&'static str, i64>> {
    Ok(db.query_row(
       "SELECT
          (SELECT COUNT(*) FROM ledger_transaction WHERE account_id=?1) AS transactions,
          (SELECT COUNT(*) FROM ledger_importbatch WHERE account_id=?1) AS import_batches,
          (SELECT COUNT(*) FROM ledger_recurringrule WHERE account_id=?1) AS recurring_rules,
          (SELECT COUNT(*) FROM ledger_categoryrule WHERE account_id=?1) AS category_rules,
          (SELECT COUNT(*) FROM ledger_reconciliationsnapshot WHERE account_id=?1) AS reconciliation_snapshots,
          (SELECT COUNT(*) FROM ledger_subscriptionreview WHERE account_id=?1) AS subscription_reviews,
          EXISTS(SELECT 1 FROM ledger_bankaccount WHERE account_id=?1) AS bank_connections",
       [id],
       |row| {
           DEPENDENCY_LABELS.iter()
               .map(|&(key,_,_)| Ok((key,row.get(key)?)))
               .collect::<rusqlite::Result<_>>()
       },
    )?)
}

fn snapshot_json(
    snapshot: &ReconciliationSnapshot,
    localize_datetime: &dyn Fn(&str) -> String,
) -> Value {
    json!({
        "id": snapshot.id,
        "date": snapshot.date,
        "statement_balance": money_json(snapshot.statement_balance),
        "ledger_balance": money_json(snapshot.ledger_balance),
        "difference": money_json(snapshot.difference),
        "status": snapshot.status,
        "status_display": snapshot.status_display,
        "current_ledger_balance": money_json(snapshot.current_ledger_balance),
        "ledger_change": money_json(snapshot.ledger_change),
        "stale": snapshot.stale,
        "diagnosis": snapshot.diagnosis,
        "created_at": localize_datetime(&snapshot.created_at),
    })
}

pub fn category_json(
    connection: &Connection,
    category_id: i64,
    localize_datetime: &dyn Fn(&str) -> String,
) -> Result<Value, AccountError> {
    use super::category_summary::{CategorySummary, ParentName};
    Ok(
        CategorySummary::load(connection, category_id, ParentName::Optional)?
            .api_json(localize_datetime),
    )
}
