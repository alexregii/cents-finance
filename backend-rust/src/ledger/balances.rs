use super::format_cents;
use super::{Cents, MAX_TRANSACTION_CENTS, django_decimal_input, signed_amount};
use chrono::{Datelike, Days, NaiveDate, Weekday};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub(super) const MAX_SNAPSHOTS: usize = 12;
const BANK_HISTORY_DAYS: u64 = 90;

#[derive(Debug)]
pub enum BalanceError {
    Database(rusqlite::Error),
    MissingAccount(i64),
    MissingBankAccount(i64),
    InvalidDateOrBalance,
    FutureStatementDate,
    InvalidStatementBalance,
    InvalidStoredMoney,
    SnapshotNotPersisted,
    Overflow,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DjangoDateError {
    ImpossibleDate,
}

impl BalanceError {
    pub fn api_message(&self) -> &'static str {
        match self {
            Self::InvalidDateOrBalance => "Indica una fecha y un saldo de extracto válidos.",
            Self::FutureStatementDate => "La fecha de extracto debe ser hoy o anterior.",
            Self::InvalidStatementBalance => {
                "Indica un saldo de extracto válido con un máximo de dos decimales."
            }
            Self::MissingAccount(_) | Self::MissingBankAccount(_) => "La cuenta no existe.",
            Self::Database(_)
            | Self::InvalidStoredMoney
            | Self::SnapshotNotPersisted
            | Self::Overflow => "No se pudo calcular el saldo de la cuenta.",
        }
    }
}

impl std::fmt::Display for BalanceError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Database(error) => write!(formatter, "{error}"),
            Self::MissingAccount(id) => write!(formatter, "account {id} does not exist"),
            Self::MissingBankAccount(id) => write!(formatter, "bank account {id} does not exist"),
            Self::InvalidDateOrBalance
            | Self::FutureStatementDate
            | Self::InvalidStatementBalance => formatter.write_str(self.api_message()),
            Self::InvalidStoredMoney => formatter.write_str("stored money is not exact cents"),
            Self::SnapshotNotPersisted => {
                formatter.write_str("reconciliation write could not be verified")
            }
            Self::Overflow => formatter.write_str("ledger amount exceeds the supported range"),
        }
    }
}

impl std::error::Error for BalanceError {}

impl From<rusqlite::Error> for BalanceError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}

pub type BalanceResult<T> = Result<T, BalanceError>;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountBalance {
    pub account_id: i64,
    pub balance: Cents,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FirstDifference {
    pub date: String,
    pub bank_balance: Cents,
    pub ledger_balance: Cents,
    pub difference: Cents,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BankDailyReconciliation {
    pub has_verified_closes: bool,
    pub first_difference: Option<FirstDifference>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconciliationDiagnosis {
    pub pending_bank: i64,
    pub pending_imports: i64,
    pub possible_duplicates: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconciliationSnapshot {
    pub id: i64,
    pub date: String,
    pub statement_balance: Cents,
    pub ledger_balance: Cents,
    pub difference: Cents,
    pub status: String,
    pub status_display: String,
    pub current_ledger_balance: Cents,
    pub ledger_change: Cents,
    pub stale: bool,
    pub diagnosis: ReconciliationDiagnosis,
    /// Raw SQLite storage timestamp (UTC without an offset); HTTP adapters localize it.
    pub created_at: String,
}

pub fn account_balance(connection: &Connection, account_id: i64) -> BalanceResult<Cents> {
    account_balances(connection, Some(&[account_id]))?
        .get(&account_id)
        .copied()
        .ok_or(BalanceError::MissingAccount(account_id))
}

/// With `None`, returns active accounts; explicit ids include inactive accounts.
pub fn account_balances(
    connection: &Connection,
    account_ids: Option<&[i64]>,
) -> BalanceResult<BTreeMap<i64, Cents>> {
    if let Some([]) = account_ids {
        return Ok(BTreeMap::new());
    }
    let _snapshot = super::read_snapshot(connection)?;
    let ids = account_ids.map(|ids| serde_json::json!(ids).to_string());
    let filter = if ids.is_some() {
        "id IN (SELECT value FROM json_each(?1))"
    } else {
        "active = 1"
    };
    let mut statement = connection.prepare(&format!(
        "SELECT id, CAST(opening_balance AS TEXT) FROM ledger_account WHERE {filter}"
    ))?;
    let mut rows = statement.query(rusqlite::params_from_iter(ids))?;
    let mut balances = BTreeMap::new();
    while let Some(row) = rows.next()? {
        balances.insert(row.get(0)?, parse_stored_cents(&row.get::<_, String>(1)?)?);
    }
    if let Some(ids) = account_ids {
        for id in ids {
            if !balances.contains_key(id) {
                return Err(BalanceError::MissingAccount(*id));
            }
        }
    }
    with_movements(connection, balances)
}

/// Reuse known opening balances instead of querying the same account twice.
pub(super) fn with_movements(
    connection: &Connection,
    balances: BTreeMap<i64, Cents>,
) -> BalanceResult<BTreeMap<i64, Cents>> {
    accumulate_movements(connection, balances, |_| {})
}

/// Let the account catalog count transactions in the existing balance pass.
pub(super) fn accumulate_movements(
    connection: &Connection,
    mut balances: BTreeMap<i64, Cents>,
    mut visit: impl FnMut(i64),
) -> BalanceResult<BTreeMap<i64, Cents>> {
    if balances.is_empty() {
        return Ok(balances);
    }
    let ids = serde_json::json!(balances.keys().collect::<Vec<_>>()).to_string();
    let mut statement = connection.prepare(
        "SELECT kind, CAST(amount AS TEXT), account_id FROM ledger_transaction
         WHERE archived = 0 AND account_id IN (SELECT value FROM json_each(?1))",
    )?;
    let mut rows = statement.query([ids])?;
    while let Some(row) = rows.next()? {
        let id: i64 = row.get(2)?;
        let balance = balances
            .get_mut(&id)
            .ok_or(BalanceError::MissingAccount(id))?;
        *balance = add_movement(*balance, row)?;
        visit(id);
    }
    Ok(balances)
}

pub fn total_balance(connection: &Connection) -> BalanceResult<Cents> {
    account_balances(connection, None)?
        .values()
        .try_fold(0_i128, |total, balance| {
            total.checked_add(*balance).ok_or(BalanceError::Overflow)
        })
}

pub fn reconciliation_ledger_balance(
    connection: &Connection,
    account_id: i64,
    statement_date: &str,
) -> BalanceResult<Cents> {
    let _snapshot = super::read_snapshot(connection)?;
    let day = stored_day(statement_date)?;
    balance_on(connection, account_id, &day)
}

fn stored_day(value: &str) -> BalanceResult<String> {
    parse_django_date(value)
        .ok()
        .flatten()
        .ok_or(BalanceError::InvalidDateOrBalance)
}

fn opening_balance(db: &Connection, id: i64) -> BalanceResult<Cents> {
    let value: String = db
        .query_row(
            "SELECT CAST(opening_balance AS TEXT) FROM ledger_account WHERE id=?1",
            [id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or(BalanceError::MissingAccount(id))?;
    parse_stored_cents(&value)
}

fn balance_on(db: &Connection, account_id: i64, day: &str) -> BalanceResult<Cents> {
    let mut balance = opening_balance(db, account_id)?;
    let mut statement = db.prepare(
        "SELECT kind, CAST(amount AS TEXT) FROM ledger_transaction
         WHERE account_id=?1 AND archived=0 AND date<=?2",
    )?;
    let mut rows = statement.query(params![account_id, day])?;
    while let Some(row) = rows.next()? {
        balance = add_movement(balance, row)?;
    }
    Ok(balance)
}

fn add_movement(balance: Cents, row: &rusqlite::Row<'_>) -> BalanceResult<Cents> {
    let kind: String = row.get(0)?;
    let amount = parse_stored_cents(&row.get::<_, String>(1)?)?;
    let amount = signed_amount(&kind, amount).map_err(|_| BalanceError::Overflow)?;
    balance.checked_add(amount).ok_or(BalanceError::Overflow)
}

/// Process consecutive dates in one pass. Stop as soon as the bank reports
/// a discrepancy, without requiring any later movement to be readable.
fn visit_balances<T>(
    db: &Connection,
    account_id: i64,
    days: &mut BTreeMap<String, T>,
    mut visit: impl FnMut(&str, &mut T, Cents) -> BalanceResult<std::ops::ControlFlow<()>>,
) -> BalanceResult<()> {
    use std::ops::ControlFlow::Break;
    let Some((latest, _)) = days.last_key_value() else {
        return Ok(());
    };
    let mut balance = opening_balance(db, account_id)?;
    let mut statement = db.prepare(
        "SELECT kind, CAST(amount AS TEXT), date FROM ledger_transaction
         WHERE account_id=?1 AND archived=0 AND date<=?2 ORDER BY date, id",
    )?;
    let mut movements = statement.query(params![account_id, latest])?;
    let mut next = movements.next()?;
    for (date, cut) in days {
        while let Some(row) = next {
            if row.get::<_, String>(2)?.as_str() > date.as_str() {
                break;
            }
            balance = add_movement(balance, row)?;
            next = movements.next()?;
        }
        if let Break(()) = visit(date, cut, balance)? {
            break;
        }
    }
    Ok(())
}

/// Compares the verified rolling window ending before caller-supplied local `today`.
pub fn bank_daily_reconciliation(
    connection: &Connection,
    bank_account_id: i64,
    today: &str,
) -> BalanceResult<BankDailyReconciliation> {
    let _snapshot = super::read_snapshot(connection)?;
    let today = super::calendar::complete_date(today).ok_or(BalanceError::InvalidDateOrBalance)?;
    let (account_id, currency, closes_json): (i64, String, String) = connection
        .query_row(
            "SELECT account_id, currency, verified_daily_closes FROM ledger_bankaccount WHERE id = ?1",
            [bank_account_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?
        .ok_or(BalanceError::MissingBankAccount(bank_account_id))?;
    let closes: serde_json::Value = match serde_json::from_str(&closes_json) {
        Ok(value) => value,
        Err(_) => return Ok(no_verified_closes()),
    };
    if currency != "EUR" {
        return Ok(no_verified_closes());
    }
    let Some(closes) = closes.as_object() else {
        return Ok(no_verified_closes());
    };
    let earliest = today
        .checked_sub_days(Days::new(BANK_HISTORY_DAYS))
        .filter(|date| date.year() > 0)
        .ok_or(BalanceError::InvalidDateOrBalance)?;
    let mut valid_closes = BTreeMap::new();
    for (date, value) in closes {
        let Some(date) = parse_iso_date(date) else {
            return Ok(no_verified_closes());
        };
        let Some(raw_balance) = json_money_text(value) else {
            return Ok(no_verified_closes());
        };
        let Some(balance) = parse_decimal_cents(&raw_balance) else {
            return Ok(no_verified_closes());
        };
        if balance.unsigned_abs() > MAX_TRANSACTION_CENTS as u128 {
            return Ok(no_verified_closes());
        }
        if date >= earliest && date < today {
            valid_closes
                .entry(date.to_string())
                .or_insert_with(Vec::new)
                .push(balance);
        }
    }
    use std::ops::ControlFlow;
    let mut result = BankDailyReconciliation {
        has_verified_closes: !valid_closes.is_empty(),
        first_difference: None,
    };
    visit_balances(
        connection,
        account_id,
        &mut valid_closes,
        |day, bank, ledger_balance| {
            let Some(&bank_balance) = bank.iter().find(|&&amount| amount != ledger_balance) else {
                return Ok(ControlFlow::Continue(()));
            };
            let difference = bank_balance
                .checked_sub(ledger_balance)
                .ok_or(BalanceError::Overflow)?;
            result.first_difference = Some(FirstDifference {
                date: day.to_owned(),
                bank_balance,
                ledger_balance,
                difference,
            });
            Ok(ControlFlow::Break(()))
        },
    )?;
    Ok(result)
}

pub fn latest_reconciliation_snapshot(
    connection: &Connection,
    account_id: i64,
) -> BalanceResult<Option<ReconciliationSnapshot>> {
    Ok(reconciliation_snapshots(connection, account_id, 1)?
        .into_iter()
        .next())
}

pub fn reconciliation_snapshots(
    connection: &Connection,
    account_id: i64,
    limit: usize,
) -> BalanceResult<Vec<ReconciliationSnapshot>> {
    let _snapshot = super::read_snapshot(connection)?;
    account_exists(connection, account_id)?;
    let mut statement = connection.prepare(&format!(
        "{SNAPSHOTS} WHERE account_id=?1 ORDER BY date DESC, created_at DESC, id DESC LIMIT ?2",
    ))?;
    let mut query = statement.query(params![account_id, limit.min(MAX_SNAPSHOTS) as i64])?;
    let mut stored = Vec::new();
    let mut days = BTreeMap::new();
    while let Some(row) = query.next()? {
        let record = StoredSnapshot::read(row)?;
        let day = stored_day(&record.date)?;
        days.entry(day.clone())
            .or_insert_with(StatementDay::default);
        stored.push((record, day));
    }
    visit_balances(connection, account_id, &mut days, |_, cut, balance| {
        cut.balance = balance;
        Ok(std::ops::ControlFlow::Continue(()))
    })?;
    describe_pending(connection, account_id, &mut days)?;
    stored
        .into_iter()
        .map(|(record, day)| record.report(&days[&day]))
        .collect()
}

const SNAPSHOTS: &str =
    "SELECT id, date, CAST(statement_balance AS TEXT), CAST(ledger_balance AS TEXT),
            CAST(difference AS TEXT), status, created_at FROM ledger_reconciliationsnapshot";

/// The signed-off values never change as the live ledger evolves.
#[derive(PartialEq)]
struct StoredSnapshot {
    id: i64,
    date: String,
    statement_balance: Cents,
    ledger_balance: Cents,
    difference: Cents,
    status: String,
    created_at: String,
}

impl StoredSnapshot {
    fn read(row: &rusqlite::Row<'_>) -> BalanceResult<Self> {
        Ok(Self {
            id: row.get(0)?,
            date: row.get(1)?,
            statement_balance: parse_stored_cents(&row.get::<_, String>(2)?)?,
            ledger_balance: parse_stored_cents(&row.get::<_, String>(3)?)?,
            difference: parse_stored_cents(&row.get::<_, String>(4)?)?,
            status: row.get(5)?,
            created_at: row.get(6)?,
        })
    }

    fn report(self, cut: &StatementDay) -> BalanceResult<ReconciliationSnapshot> {
        let ledger_change = cut
            .balance
            .checked_sub(self.ledger_balance)
            .ok_or(BalanceError::Overflow)?;
        let stale = ledger_change != 0;
        let status_display = if stale {
            "Requiere nueva conciliación"
        } else if self.status == "reconciled" {
            "Reconciliada"
        } else {
            "Con diferencia"
        };
        Ok(ReconciliationSnapshot {
            id: self.id,
            date: self.date,
            statement_balance: self.statement_balance,
            ledger_balance: self.ledger_balance,
            difference: self.difference,
            status: if stale { "stale".into() } else { self.status },
            status_display: status_display.into(),
            current_ledger_balance: cut.balance,
            ledger_change,
            stale,
            diagnosis: cut.diagnosis.clone(),
            created_at: self.created_at,
        })
    }
}

#[derive(Default)]
struct StatementDay {
    balance: Cents,
    diagnosis: ReconciliationDiagnosis,
}

impl ReconciliationDiagnosis {
    fn add(&mut self, other: &Self) -> BalanceResult<()> {
        self.pending_bank = self
            .pending_bank
            .checked_add(other.pending_bank)
            .ok_or(BalanceError::Overflow)?;
        self.pending_imports = self
            .pending_imports
            .checked_add(other.pending_imports)
            .ok_or(BalanceError::Overflow)?;
        self.possible_duplicates = self
            .possible_duplicates
            .checked_add(other.possible_duplicates)
            .ok_or(BalanceError::Overflow)?;
        Ok(())
    }
}

/// Bucket each day's pending rows at the next statement cutoff, then sum the
/// buckets. Multiple statements on the same day share the current diagnosis.
fn describe_pending(
    db: &Connection,
    account_id: i64,
    days: &mut BTreeMap<String, StatementDay>,
) -> BalanceResult<()> {
    let Some((latest, _)) = days.last_key_value() else {
        return Ok(());
    };
    let mut stmt = db.prepare(
        "SELECT bt.booking_date, COUNT(*), 0, COUNT(*) FILTER(WHERE bt.possible_duplicate)
           FROM ledger_banktransaction bt JOIN ledger_bankaccount ba ON ba.id=bt.bank_account_id
          WHERE ba.account_id=?1 AND bt.booking_date<=?2 AND bt.status='pending'
          GROUP BY bt.booking_date
          UNION ALL
         SELECT ir.date, 0, COUNT(*), COUNT(*) FILTER(WHERE ir.possible_duplicate)
           FROM ledger_importrow ir JOIN ledger_importbatch ib ON ib.id=ir.batch_id
          WHERE ib.account_id=?1 AND ir.date<=?2 AND ir.status='pending'
          GROUP BY ir.date",
    )?;
    let mut pending = stmt.query(params![account_id, latest])?;
    while let Some(row) = pending.next()? {
        let date = row.get::<_, String>(0)?;
        if let Some((_, cut)) = days.range_mut(date..).next() {
            cut.diagnosis.add(&ReconciliationDiagnosis {
                pending_bank: row.get(1)?,
                pending_imports: row.get(2)?,
                possible_duplicates: row.get(3)?,
            })?;
        }
    }
    let mut totals = ReconciliationDiagnosis::default();
    for cut in days.values_mut() {
        totals.add(&cut.diagnosis)?;
        cut.diagnosis = totals.clone();
    }
    Ok(())
}

// The statement has already passed input validation. Both remaining columns
// must fit the signed monetary range before a snapshot can be recorded.
pub(super) fn statement_difference(statement: Cents, ledger: Cents) -> Option<Cents> {
    if ledger.unsigned_abs() > MAX_TRANSACTION_CENTS as u128 {
        return None;
    }
    let difference = statement.checked_sub(ledger)?;
    (difference.unsigned_abs() <= MAX_TRANSACTION_CENTS as u128).then_some(difference)
}

/// Creates the same stored snapshot as the API POST; the caller supplies local `today`
/// and a Django SQLite UTC `created_at` value so the domain layer needs no clock.
pub fn create_reconciliation(
    connection: &mut impl super::WriteScope,
    account_id: i64,
    statement_date: &str,
    statement_balance: &str,
    today: &str,
    created_at: &str,
) -> BalanceResult<ReconciliationSnapshot> {
    connection.atomic(|tx| {
        // Preserve the missing-account response even for invalid statements.
        account_exists(tx, account_id)?;
        let input = serde_json::Value::String(statement_balance.to_owned());
        let statement_balance = match django_decimal_input(Some(&input)) {
            Ok(Some(value)) => statement_cents(value),
            _ if is_non_finite(statement_balance) => None,
            _ => return Err(BalanceError::InvalidDateOrBalance),
        };
        let statement_date = match parse_django_date(statement_date) {
            Ok(Some(date)) => date,
            Ok(None) => return Err(BalanceError::FutureStatementDate),
            Err(_) => return Err(BalanceError::InvalidDateOrBalance),
        };
        let today = super::calendar::complete_date(today)
            .ok_or(BalanceError::InvalidDateOrBalance)?
            .to_string();
        if statement_date > today {
            return Err(BalanceError::FutureStatementDate);
        }
        let statement_balance = statement_balance.ok_or(BalanceError::InvalidStatementBalance)?;
        if statement_balance.unsigned_abs() > MAX_TRANSACTION_CENTS as u128 {
            return Err(BalanceError::InvalidStatementBalance);
        }
        let created_at = normalize_utc_timestamp(created_at)?;
        let ledger_balance = balance_on(tx, account_id, &statement_date)?;
        let difference = statement_difference(statement_balance, ledger_balance)
            .ok_or(BalanceError::Overflow)?;
        let status = if difference == 0 {
            "reconciled"
        } else {
            "difference"
        };
        let id = tx.query_row(
            "INSERT INTO ledger_reconciliationsnapshot
           (account_id,date,statement_balance,ledger_balance,difference,status,created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7) RETURNING id",
            params![
                account_id,
                statement_date,
                format_cents(statement_balance),
                format_cents(ledger_balance),
                format_cents(difference),
                status,
                created_at
            ],
            |row| row.get::<_, i64>(0),
        )?;
        let expected = StoredSnapshot {
            id,
            date: statement_date,
            statement_balance,
            ledger_balance,
            difference,
            status: status.to_owned(),
            created_at,
        };
        let stored = {
            let mut stmt = tx.prepare(&format!("{SNAPSHOTS} WHERE id=?1 AND account_id=?2"))?;
            let mut rows = stmt.query(params![id, account_id])?;
            StoredSnapshot::read(rows.next()?.ok_or(BalanceError::SnapshotNotPersisted)?)?
        };
        if stored != expected {
            return Err(BalanceError::SnapshotNotPersisted);
        }
        let mut days = BTreeMap::from([(
            stored.date.clone(),
            StatementDay {
                balance: ledger_balance,
                ..Default::default()
            },
        )]);
        describe_pending(tx, account_id, &mut days)?;
        expected.report(&days[&stored.date])
    })
}

fn account_exists(connection: &Connection, account_id: i64) -> BalanceResult<()> {
    let exists: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_account WHERE id = ?1)",
        [account_id],
        |row| row.get(0),
    )?;
    if exists {
        Ok(())
    } else {
        Err(BalanceError::MissingAccount(account_id))
    }
}

fn no_verified_closes() -> BankDailyReconciliation {
    BankDailyReconciliation {
        has_verified_closes: false,
        first_difference: None,
    }
}

fn json_money_text(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::String(value) => Some(value.clone()),
        serde_json::Value::Number(value) if value.is_i64() || value.is_u64() => {
            Some(value.to_string())
        }
        serde_json::Value::Number(value) => {
            let float = value.as_f64()?;
            (exact_decimal_scale(float)? <= 2).then(|| value.to_string())
        }
        serde_json::Value::Bool(value) => Some(if *value { "1" } else { "0" }.to_owned()),
        _ => None,
    }
}

fn exact_decimal_scale(value: f64) -> Option<u32> {
    if !value.is_finite() {
        return None;
    }
    let bits = value.to_bits();
    let exponent_bits = ((bits >> 52) & 0x7ff) as i32;
    let fraction = bits & ((1_u64 << 52) - 1);
    if exponent_bits == 0 && fraction == 0 {
        return Some(1);
    }
    let (mantissa, binary_exponent) = if exponent_bits == 0 {
        (fraction, -1022 - 52)
    } else {
        ((1_u64 << 52) | fraction, exponent_bits - 1023 - 52)
    };
    let fractional_bits = if binary_exponent < 0 {
        (-binary_exponent) as u32
    } else {
        0
    };
    Some(fractional_bits.saturating_sub(mantissa.trailing_zeros()))
}

fn parse_stored_cents(value: &str) -> BalanceResult<Cents> {
    super::cents_from_sqlite_text(value).map_err(|_| BalanceError::InvalidStoredMoney)
}

/// Verified close JSON uses ASCII syntax. Unlike a split it forbids even a
/// trailing fractional zero beyond scale two.
fn parse_decimal_cents(value: &str) -> Option<Cents> {
    statement_cents(super::parse_normalized_decimal(value.trim().to_owned())?)
}

fn statement_cents(input: super::DjangoDecimalInput) -> Option<Cents> {
    if input.decimals > 2 {
        return None;
    }
    if let Some((_, exponent)) = input.normalized.split_once(['e', 'E']) {
        exponent.parse::<i32>().ok()?;
    }
    input.exact_cents().ok()
}

fn normalize_utc_timestamp(value: &str) -> BalanceResult<String> {
    let invalid = BalanceError::InvalidDateOrBalance;
    let (date, time) = value.trim().split_once(['T', ' ']).ok_or(invalid)?;
    let timestamp = parse_iso_date(date)
        .and_then(|date| super::clock_utc(date, time))
        .filter(|timestamp| (1..=9999).contains(&timestamp.year()))
        .ok_or(BalanceError::InvalidDateOrBalance)?;
    Ok(timestamp.format("%Y-%m-%d %H:%M:%S%.6f").to_string())
}

fn is_non_finite(value: &str) -> bool {
    matches!(
        value
            .trim()
            .trim_start_matches(['+', '-'])
            .to_ascii_lowercase()
            .as_str(),
        "nan" | "snan" | "infinity" | "inf"
    )
}

/// Parse a date using Django's `dateparse.parse_date` format rules.
///
/// Returns `Ok(None)` when the input does not match an accepted date format and
/// `Err(DjangoDateError::ImpossibleDate)` when it matches the fallback format
/// but contains an impossible date. The returned string is normalized to
/// `YYYY-MM-DD`.
pub fn parse_django_date(value: &str) -> Result<Option<String>, DjangoDateError> {
    if let Some(date) = parse_iso_date(value) {
        return Ok(Some(date.to_string()));
    }
    let candidate = value.strip_suffix('\n').unwrap_or(value);
    let mut parts = candidate.split('-');
    let (Some(year_part), Some(month_part), Some(day_part), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Ok(None);
    };
    let (Some(year), Some(month), Some(day)) = (
        parse_unicode_decimal(year_part, 4, 4),
        parse_unicode_decimal(month_part, 1, 2),
        parse_unicode_decimal(day_part, 1, 2),
    ) else {
        return Ok(None);
    };
    NaiveDate::from_ymd_opt(year as i32, month, day)
        .filter(|date| date.year() > 0)
        .map(|date| Some(date.to_string()))
        .ok_or(DjangoDateError::ImpossibleDate)
}

fn parse_unicode_decimal(part: &str, min_digits: usize, max_digits: usize) -> Option<u32> {
    let mut count = 0_usize;
    let mut value = 0_u32;
    for character in part.chars() {
        let digit = crate::django_form::decimal_digit_value(character)?;
        count += 1;
        if count > max_digits {
            return None;
        }
        value = value * 10 + u32::from(digit);
    }
    (count >= min_digits).then_some(value)
}

/// Python `date.fromisoformat`, used for verified close keys (a stricter contract
/// than Django's parser): extended/basic calendar dates and ISO week dates
/// (with or without explicit weekday; omitted weekday defaults to Monday).
fn parse_iso_date(value: &str) -> Option<NaiveDate> {
    if !value.is_ascii() {
        return None;
    }
    if value.len() == 10 && !value.contains('W') {
        return super::calendar::complete_date(value);
    }
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    if value.len() == 8 && digits(value) {
        return NaiveDate::parse_from_str(value, "%Y%m%d")
            .ok()
            .filter(|date| date.year() > 0);
    }
    let (year, week) = value.split_once('W')?;
    let extended = year.ends_with('-');
    let year = year.strip_suffix('-').unwrap_or(year);
    if year.len() != 4 || !digits(year) || year == "0000" {
        return None;
    }
    let (week, weekday) = match (extended, week.len()) {
        (_, 2) => (week, "1"),
        (false, 3) => week.split_at(2),
        (true, 4) => week.split_once('-').filter(|(w, _)| w.len() == 2)?,
        _ => return None,
    };
    if !digits(week) || !digits(weekday) {
        return None;
    }
    let weekday = Weekday::try_from(weekday.parse::<u8>().ok()?.checked_sub(1)?).ok()?;
    NaiveDate::from_isoywd_opt(year.parse().ok()?, week.parse().ok()?, weekday)
        .filter(|date| (1..=9999).contains(&date.year()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconciliation_converts_both_sides_of_midnight_and_keeps_microseconds() {
        for (local, utc) in [
            ("2026-03-01 01:00:00+02:00", "2026-02-28 23:00:00.000000"),
            (
                "2024-02-28T23:59:59.999999-01:30",
                "2024-02-29 01:29:59.999999",
            ),
            ("2025-12-31T23:15:00.12-01:00", "2026-01-01 00:15:00.120000"),
            ("2026W031 15:30:45.Z", "2026-01-12 15:30:45.000000"),
            (" 20260101T12:00:01.5 ", "2026-01-01 12:00:01.500000"),
            ("2026-07-12T12:00:01.000015Z", "2026-07-12 12:00:01.000015"),
        ] {
            assert_eq!(normalize_utc_timestamp(local).unwrap(), utc, "{local}");
        }
        for invalid in [
            "2026-03-01T04:05:06.1000001",
            "2026-03-01T12:59:60Z",
            "2026-01-01 12:00:00z",
            "2026-04-04T24:00:00",
            "2026-04-04T23:60:00",
            "2026-04-01 31:00:00",
            "2026-01-01T11:00:00+24:00",
            "2026-01-01 11:00:00-03:60",
            "2026-04-04T4:00:00",
            "2026-01-01 00:00:00+0000",
            "0001-01-01 01:00:00+02:00",
            "9999-12-31T23:30:00-01:00",
            "2026-01-01 12:00:00.١",
            "2026-01-01 12:00:00.0123+00:0A",
        ] {
            assert!(normalize_utc_timestamp(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn reconciliation_keeps_strict_scales_for_verified_closes() {
        for value in [
            "1.000",
            "1.023",
            "001.00e-1",
            "1.0000000000000001",
            "1_000.00",
            "١٢.٠١",
            "0e2147483648",
        ] {
            assert_eq!(parse_decimal_cents(value), None, "{value}");
        }
        for (value, expected) in [
            ("1.020e1", 1020),
            (" -1.02 ", -102),
            ("0e+50", 0),
            ("-.01", -1),
            ("999999999999.99", MAX_TRANSACTION_CENTS),
        ] {
            assert_eq!(parse_decimal_cents(value), Some(expected), "{value}");
        }
    }
}
