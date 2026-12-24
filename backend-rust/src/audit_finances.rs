//! Read-only financial reconciliation with an independent ledger oracle.

use crate::ledger::{
    AllocationPart, Cents, LinkedRefund, MAX_TRANSACTION_CENTS, Movement, PeriodTotals,
    allocate_refunds, cents_from_sqlite_text, period_totals,
};
use chrono::{Datelike, Months, NaiveDate, Utc};
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::path::{Path, PathBuf};

const ACCOUNT_BALANCE_CHUNK_SIZE: usize = 500;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct AuditOptions {
    pub all_history: bool,
    pub fail_on_drift: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PeriodSummary {
    pub income: Cents,
    pub net_expense: Cents,
    pub refunds_applied: Cents,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AuditReport {
    pub all_history: bool,
    pub months_checked: usize,
    pub account_balance_drift: usize,
    pub service_month_drift: usize,
    pub statistics_month_drift: usize,
    pub malformed_transfer_groups: usize,
    pub legacy_ungrouped_transfers: usize,
    pub active_refund_links: usize,
    pub recurring_links_to_review: i64,
}

impl AuditReport {
    pub fn drift_count(&self) -> usize {
        self.account_balance_drift
            + self.service_month_drift
            + self.statistics_month_drift
            + self.malformed_transfer_groups
    }

    pub fn write_to(&self, output: &mut impl Write) -> std::io::Result<()> {
        writeln!(
            output,
            "scope={}",
            if self.all_history {
                "all-history"
            } else {
                "current-month"
            }
        )?;
        writeln!(output, "months_checked:{}", self.months_checked)?;
        writeln!(
            output,
            "account_balance_drift:{}",
            self.account_balance_drift
        )?;
        writeln!(output, "service_month_drift:{}", self.service_month_drift)?;
        writeln!(
            output,
            "statistics_month_drift:{}",
            self.statistics_month_drift
        )?;
        writeln!(
            output,
            "malformed_transfer_groups:{}",
            self.malformed_transfer_groups
        )?;
        writeln!(
            output,
            "legacy_ungrouped_transfers:{}",
            self.legacy_ungrouped_transfers
        )?;
        if self.all_history {
            writeln!(
                output,
                "recurring_links_to_review:{}",
                self.recurring_links_to_review
            )?;
        }
        writeln!(output, "active_refund_links:{}", self.active_refund_links)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuditError(&'static str);

impl AuditError {
    fn invalid_ledger() -> Self {
        Self("La base contiene apuntes financieros no válidos.")
    }

    fn statistics() -> Self {
        Self("No se pudo evaluar la estadística financiera.")
    }

    fn database() -> Self {
        Self("No se pudo leer la base SQLite.")
    }

    pub fn message(&self) -> &'static str {
        self.0
    }
}

impl std::fmt::Display for AuditError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.0)
    }
}

impl std::error::Error for AuditError {}

impl From<rusqlite::Error> for AuditError {
    fn from(_: rusqlite::Error) -> Self {
        Self::database()
    }
}

#[derive(Clone, Debug)]
struct LedgerRow {
    movement: AuditMovement,
    refund_for_id: Option<i64>,
    target: Option<AuditMovement>,
}

#[derive(Clone, Debug)]
struct AuditMovement {
    id: i64,
    account_id: i64,
    kind: String,
    amount: Cents,
    date: String,
    created_at: Option<String>,
    archived: bool,
    transfer_group: Option<String>,
}

#[derive(Clone, Debug)]
struct AccountRow {
    id: i64,
    opening_balance: Cents,
}

struct QueryOnlyGuard<'a> {
    connection: &'a mut Connection,
    restore_off: bool,
}

impl<'a> QueryOnlyGuard<'a> {
    fn enter(connection: &'a mut Connection) -> Result<Self, AuditError> {
        let previous: i64 = connection
            .pragma_query_value(None, "query_only", |row| row.get(0))
            .map_err(|_| AuditError::database())?;
        let restore_off = previous == 0;
        if restore_off {
            connection
                .pragma_update(None, "query_only", "ON")
                .map_err(|_| AuditError::database())?;
        }
        Ok(Self {
            connection,
            restore_off,
        })
    }

    fn finish(mut self) -> Result<(), AuditError> {
        if self.restore_off {
            self.restore_off = false;
            self.connection
                .pragma_update(None, "query_only", "OFF")
                .map_err(|_| AuditError::database())?;
        }
        Ok(())
    }
}

impl Drop for QueryOnlyGuard<'_> {
    fn drop(&mut self) {
        if self.restore_off {
            let _ = self.connection.pragma_update(None, "query_only", "OFF");
        }
    }
}

pub fn open_read_only(path: &Path) -> Result<Connection, AuditError> {
    let connection = cents_storage::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| AuditError::database())?;
    connection
        .busy_timeout(std::time::Duration::from_secs(20))
        .map_err(|_| AuditError::database())?;
    Ok(connection)
}

/// The callback is the product statistics owner. Keeping it injectable lets the
/// audit detect a controlled drift without sharing its own oracle calculation.
pub fn audit_with_statistics(
    connection: &mut Connection,
    options: AuditOptions,
    today: NaiveDate,
    mut statistics_summary: impl FnMut(&Connection, &str, &str) -> Result<PeriodSummary, AuditError>,
) -> Result<AuditReport, AuditError> {
    let guard = QueryOnlyGuard::enter(connection)?;
    let outcome = {
        let snapshot = guard
            .connection
            .transaction_with_behavior(TransactionBehavior::Deferred)
            .map_err(|_| AuditError::database())?;
        let result = audit_snapshot(&snapshot, options, today, &mut statistics_summary);
        let rollback = snapshot.rollback().map_err(|_| AuditError::database());
        match (result, rollback) {
            (Ok(report), Ok(())) => Ok(report),
            (Err(error), _) => Err(error),
            (Ok(_), Err(error)) => Err(error),
        }
    };
    let restored = guard.finish();
    match (outcome, restored) {
        (Ok(report), Ok(())) => Ok(report),
        (Err(error), _) => Err(error),
        (Ok(_), Err(error)) => Err(error),
    }
}

pub fn audit(
    connection: &mut Connection,
    options: AuditOptions,
    today: NaiveDate,
) -> Result<AuditReport, AuditError> {
    audit_with_statistics(connection, options, today, productive_statistics_summary)
}

fn productive_statistics_summary(
    connection: &Connection,
    start: &str,
    end: &str,
) -> Result<PeriodSummary, AuditError> {
    let value = crate::statistics::statistics_period_summary(connection, start, end, "all")
        .map_err(|_| AuditError::statistics())?;
    Ok(PeriodSummary {
        income: json_cents(&value["income"]).ok_or_else(AuditError::statistics)?,
        net_expense: json_cents(&value["net_expense"]).ok_or_else(AuditError::statistics)?,
        refunds_applied: json_cents(&value["refunds_applied"])
            .ok_or_else(AuditError::statistics)?,
    })
}

fn json_cents(value: &serde_json::Value) -> Option<Cents> {
    let raw = value
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| value.to_string());
    cents_from_sqlite_text(&raw).ok()
}

fn audit_snapshot(
    connection: &Connection,
    options: AuditOptions,
    today: NaiveDate,
    statistics_summary: &mut impl FnMut(&Connection, &str, &str) -> Result<PeriodSummary, AuditError>,
) -> Result<AuditReport, AuditError> {
    let rows = read_active_rows(connection)?;
    let accounts = read_accounts(connection)?;
    let product_balances = product_account_balances(connection, &accounts)?;
    let oracle_account_balances = oracle_balances(&rows, &accounts)?;
    let account_balance_drift = count_balance_drift(&oracle_account_balances, &product_balances);
    let (malformed_transfer_groups, legacy_ungrouped_transfers) = transfer_counts(connection)?;
    let active_refund_links = rows
        .iter()
        .filter(|row| row.refund_for_id.is_some())
        .count();

    let months = months_to_check(&rows, options.all_history, today)?;
    // Historical rules may have been reassigned. Flag a mismatch for review
    // without treating the new rule as evidence of a past posting error.
    let recurring_links_to_review = if options.all_history {
        connection.query_row(
            "SELECT count(*) FROM ledger_recurringoccurrence o
             LEFT JOIN ledger_recurringrule r ON r.id=o.rule_id
             LEFT JOIN ledger_transaction t ON t.recurring_occurrence_id=o.id
             WHERE (o.status!='confirmed' AND t.archived=0)
                OR o.status='confirmed' AND (r.id IS NULL OR t.id IS NULL OR t.archived!=0
                 OR t.transfer_group IS NOT NULL OR t.account_id!=r.account_id OR t.kind!=r.kind
                 OR t.amount!=o.amount OR COALESCE(abs(julianday(t.date)-julianday(o.due_date)),8)>7)",
            [], |r| r.get(0)
        ).map_err(|_| AuditError::database())?
    } else {
        0
    };
    let mut report = AuditReport {
        all_history: options.all_history,
        months_checked: months.len(),
        account_balance_drift,
        malformed_transfer_groups,
        legacy_ungrouped_transfers,
        active_refund_links,
        recurring_links_to_review,
        ..AuditReport::default()
    };
    for (start, end) in months {
        let oracle = oracle_period(&rows, &start, &end)?;
        let service = product_service_period(&rows, &start, &end)?;
        report.service_month_drift += usize::from(service != oracle);
        let statistics = statistics_summary(connection, &start, &end)?;
        report.statistics_month_drift += usize::from(statistics != oracle);
    }
    Ok(report)
}

fn product_account_balances(
    connection: &Connection,
    accounts: &[AccountRow],
) -> Result<BTreeMap<i64, Cents>, AuditError> {
    let account_ids: Vec<i64> = accounts.iter().map(|account| account.id).collect();
    let mut balances = BTreeMap::new();
    for chunk in account_ids.chunks(ACCOUNT_BALANCE_CHUNK_SIZE) {
        let chunk_balances = crate::ledger::balances::account_balances(connection, Some(chunk))
            .map_err(|_| AuditError::database())?;
        balances.extend(chunk_balances);
    }
    Ok(balances)
}

fn count_balance_drift(oracle: &BTreeMap<i64, Cents>, product: &BTreeMap<i64, Cents>) -> usize {
    oracle
        .iter()
        .filter(|(id, balance)| product.get(id) != Some(balance))
        .count()
}

fn read_accounts(connection: &Connection) -> Result<Vec<AccountRow>, AuditError> {
    let mut statement = connection
        .prepare("SELECT id, CAST(opening_balance AS TEXT) FROM ledger_account ORDER BY id")?;
    statement
        .query_map([], |row| {
            Ok(AccountRow {
                id: row.get(0)?,
                opening_balance: cents_from_sqlite_text(&row.get::<_, String>(1)?)
                    .map_err(|_| rusqlite::Error::InvalidQuery)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()
        .map_err(Into::into)
}

// The joined transaction and its optional refund target use the same eight columns.
fn read_movement(
    row: &rusqlite::Row<'_>,
    offset: usize,
    id: i64,
) -> rusqlite::Result<AuditMovement> {
    Ok(AuditMovement {
        id,
        account_id: row.get(offset + 1)?,
        kind: row.get(offset + 2)?,
        amount: cents_from_sqlite_text(&row.get::<_, String>(offset + 3)?)
            .map_err(|_| rusqlite::Error::InvalidQuery)?,
        date: row.get(offset + 4)?,
        created_at: row.get(offset + 5)?,
        archived: row.get::<_, i64>(offset + 6)? != 0,
        transfer_group: row.get(offset + 7)?,
    })
}

fn read_active_rows(connection: &Connection) -> Result<Vec<LedgerRow>, AuditError> {
    let sql = "SELECT t.id,t.account_id,t.kind,CAST(t.amount AS TEXT),t.date,t.created_at,t.archived,t.transfer_group,t.refund_for_id,\
               r.id,r.account_id,r.kind,CAST(r.amount AS TEXT),r.date,r.created_at,r.archived,r.transfer_group \
               FROM ledger_transaction t LEFT JOIN ledger_transaction r ON r.id=t.refund_for_id \
               WHERE t.archived=0 ORDER BY t.refund_for_id,t.date,t.created_at,t.id";
    let mut statement = connection.prepare(sql)?;
    statement
        .query_map([], |row| {
            let target = row
                .get::<_, Option<i64>>(9)?
                .map(|id| read_movement(row, 9, id))
                .transpose()?;
            Ok(LedgerRow {
                movement: read_movement(row, 0, row.get(0)?)?,
                refund_for_id: row.get(8)?,
                target,
            })
        })?
        .collect::<Result<Vec<_>, _>>()
        .map_err(Into::into)
}

fn oracle_balances(
    rows: &[LedgerRow],
    accounts: &[AccountRow],
) -> Result<BTreeMap<i64, Cents>, AuditError> {
    let mut balances: BTreeMap<_, _> = accounts
        .iter()
        .map(|account| (account.id, account.opening_balance))
        .collect();
    for LedgerRow { movement: row, .. } in rows {
        let signed = match row.kind.as_str() {
            "income" | "transfer_in" => Some(row.amount),
            "expense" | "transfer_out" => row.amount.checked_neg(),
            _ => return Err(AuditError::invalid_ledger()),
        }
        .ok_or_else(AuditError::invalid_ledger)?;
        let balance = balances
            .get_mut(&row.account_id)
            .ok_or_else(AuditError::invalid_ledger)?;
        *balance = balance
            .checked_add(signed)
            .ok_or_else(AuditError::invalid_ledger)?;
    }
    Ok(balances)
}

fn months_to_check(
    rows: &[LedgerRow],
    all_history: bool,
    today: NaiveDate,
) -> Result<Vec<(String, String)>, AuditError> {
    let Some((head, rest)) = rows.split_first() else {
        return Ok(Vec::new());
    };
    let (first, last) = if all_history {
        let first = parse_date(&head.movement.date)?;
        let (mut first, mut last) = (first, first);
        for row in rest {
            let date = parse_date(&row.movement.date)?;
            first = first.min(date);
            last = last.max(date);
        }
        (first, last)
    } else {
        (today, today)
    };
    let mut month = first.with_day(1).ok_or_else(AuditError::invalid_ledger)?;
    let final_month = last.with_day(1).ok_or_else(AuditError::invalid_ledger)?;
    let mut months = Vec::new();
    while month <= final_month {
        let next = month
            .checked_add_months(Months::new(1))
            .ok_or_else(AuditError::invalid_ledger)?;
        let end = next.pred_opt().ok_or_else(AuditError::invalid_ledger)?;
        months.push((month.to_string(), end.to_string()));
        month = next;
    }
    Ok(months)
}

fn parse_date(value: &str) -> Result<NaiveDate, AuditError> {
    NaiveDate::parse_from_str(value, "%Y-%m-%d").map_err(|_| AuditError::invalid_ledger())
}

fn oracle_period(rows: &[LedgerRow], start: &str, end: &str) -> Result<PeriodSummary, AuditError> {
    let in_range = |date: &str| date >= start && date <= end;
    let mut income = 0_i128;
    let mut gross_expense = 0_i128;
    let mut refunds_applied = 0_i128;
    let mut by_target = BTreeMap::<i64, Vec<&LedgerRow>>::new();
    for entry in rows {
        let row = &entry.movement;
        if let Some(target_id) = entry.refund_for_id {
            by_target.entry(target_id).or_default().push(entry);
        } else if in_range(&row.date) && row.kind == "income" {
            income = checked_add(income, row.amount)?;
        }
        if in_range(&row.date) && row.kind == "expense" {
            gross_expense = checked_add(gross_expense, row.amount)?;
        }
    }
    for refunds in by_target.values() {
        let first = refunds.first().ok_or_else(AuditError::invalid_ledger)?;
        let target = first.target.as_ref();
        let target_kind = target.map(|item| item.kind.as_str()).unwrap_or_default();
        let target_date = target.map(|item| item.date.as_str()).unwrap_or_default();
        let target_amount = target.map(|item| item.amount).unwrap_or_default();
        let target_active = target.is_some_and(|item| !item.archived);
        let mut remaining = target_amount;
        for entry in refunds {
            let refund = &entry.movement;
            if target_kind != "expense" || refund.date.as_str() < target_date {
                if in_range(&refund.date) {
                    income = checked_add(income, refund.amount)?;
                }
                continue;
            }
            let applied = refund.amount.min(remaining.max(0));
            remaining = remaining
                .checked_sub(applied)
                .ok_or_else(AuditError::invalid_ledger)?;
            if target_active && in_range(target_date) {
                refunds_applied = checked_add(refunds_applied, applied)?;
            }
            let extra = refund
                .amount
                .checked_sub(applied)
                .ok_or_else(AuditError::invalid_ledger)?;
            if extra != 0 && in_range(&refund.date) {
                income = checked_add(income, extra)?;
            }
        }
    }
    Ok(PeriodSummary {
        income,
        net_expense: gross_expense
            .checked_sub(refunds_applied)
            .ok_or_else(AuditError::invalid_ledger)?,
        refunds_applied,
    })
}

fn product_service_period(
    rows: &[LedgerRow],
    start: &str,
    end: &str,
) -> Result<PeriodSummary, AuditError> {
    let mut income = 0_i128;
    let mut gross_expense = 0_i128;
    let mut refunds = Vec::new();
    for entry in rows {
        let row = &entry.movement;
        if let Some(target_id) = entry.refund_for_id {
            let target = entry
                .target
                .as_ref()
                .map(movement)
                .unwrap_or_else(|| Movement {
                    id: target_id,
                    kind: String::new(),
                    amount: 0,
                    date: String::new(),
                    created_at: None,
                    account_id: row.account_id,
                    archived: false,
                    transfer_group: None,
                    category_id: None,
                    allocations: Vec::<AllocationPart>::new(),
                });
            refunds.push(LinkedRefund {
                refund: movement(row),
                expense: target,
            });
        } else if row.kind == "income" && row.date.as_str() >= start && row.date.as_str() <= end {
            income = checked_add(income, row.amount)?;
        }
        if row.kind == "expense" && row.date.as_str() >= start && row.date.as_str() <= end {
            gross_expense = checked_add(gross_expense, row.amount)?;
        }
    }
    let mut refunds_applied = 0_i128;
    for allocation in allocate_refunds(&refunds).map_err(|_| AuditError::invalid_ledger())? {
        if allocation.refund.date.as_str() >= start && allocation.refund.date.as_str() <= end {
            income = checked_add(income, allocation.extra)?;
        }
        if !allocation.expense.archived
            && allocation.expense.kind == "expense"
            && allocation.expense.date.as_str() >= start
            && allocation.expense.date.as_str() <= end
        {
            refunds_applied = checked_add(refunds_applied, allocation.applied)?;
        }
    }
    let totals = period_totals(income, gross_expense, refunds_applied)
        .map_err(|_| AuditError::invalid_ledger())?;
    Ok(summary(totals))
}

fn movement(row: &AuditMovement) -> Movement {
    Movement {
        id: row.id,
        kind: row.kind.clone(),
        amount: row.amount,
        date: row.date.clone(),
        created_at: row.created_at.clone(),
        account_id: row.account_id,
        archived: row.archived,
        transfer_group: row.transfer_group.clone(),
        category_id: None,
        allocations: Vec::new(),
    }
}

fn summary(totals: PeriodTotals) -> PeriodSummary {
    PeriodSummary {
        income: totals.income,
        net_expense: totals.net_expense,
        refunds_applied: totals.refunds_applied,
    }
}

fn checked_add(left: Cents, right: Cents) -> Result<Cents, AuditError> {
    left.checked_add(right)
        .ok_or_else(AuditError::invalid_ledger)
}

#[derive(Clone, Default)]
struct TransferGroup {
    kinds: Vec<String>,
    amounts: Vec<Cents>,
    invalid_date: bool,
    accounts: Vec<i64>,
    archived: Vec<bool>,
}

fn normalize_transfer_group(raw: String) -> String {
    let bytes = raw.as_bytes();
    if bytes.len() == 32 && bytes.iter().all(u8::is_ascii_hexdigit) {
        return raw.to_ascii_lowercase();
    }
    if bytes.len() == 36
        && bytes[8] == b'-'
        && bytes[13] == b'-'
        && bytes[18] == b'-'
        && bytes[23] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(i, b)| matches!(i, 8 | 13 | 18 | 23) || b.is_ascii_hexdigit())
    {
        return raw
            .bytes()
            .filter(|b| *b != b'-')
            .map(|b| (b as char).to_ascii_lowercase())
            .collect();
    }
    raw
}

fn transfer_counts(connection: &Connection) -> Result<(usize, usize), AuditError> {
    let mut statement = connection.prepare(
        "SELECT kind,CAST(amount AS TEXT),date,account_id,transfer_group,archived \
         FROM ledger_transaction WHERE kind IN ('transfer_in','transfer_out') ORDER BY id",
    )?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                cents_from_sqlite_text(&row.get::<_, String>(1)?)
                    .map_err(|_| rusqlite::Error::InvalidQuery)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, i64>(5)? != 0,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut groups = HashMap::<String, TransferGroup>::new();
    let mut ungrouped = 0;
    for (kind, amount, date, account, group, archived) in rows {
        let Some(group) = group else {
            ungrouped += 1;
            continue;
        };
        let entry = groups.entry(normalize_transfer_group(group)).or_default();
        entry.kinds.push(kind);
        entry.amounts.push(amount);
        // The two banks can book different days, even in different months.
        entry.invalid_date |= crate::ledger::calendar::complete_date(&date).is_none();
        entry.accounts.push(account);
        entry.archived.push(archived);
    }
    let malformed = groups
        .iter()
        .filter(|(key, group)| {
            key.is_empty()
                || group.invalid_date
                || group.kinds.len() != 2
                || !group.kinds.iter().any(|kind| kind == "transfer_in")
                || !group.kinds.iter().any(|kind| kind == "transfer_out")
                || group.amounts.first().is_none_or(|first| {
                    !(1..=MAX_TRANSACTION_CENTS).contains(first)
                        || group.amounts.iter().any(|x| x != first)
                })
                || group
                    .accounts
                    .first()
                    .is_none_or(|first| group.accounts.iter().filter(|x| *x == first).count() != 1)
                || group
                    .archived
                    .first()
                    .is_none_or(|first| group.archived.iter().any(|x| x != first))
        })
        .count();
    Ok((malformed, ungrouped))
}

pub fn today_local() -> NaiveDate {
    Utc::now()
        .with_timezone(&crate::ledger::calendar::zone())
        .date_naive()
}

pub fn parse_options(args: &[String]) -> Result<(AuditOptions, PathBuf), &'static str> {
    let mut options = AuditOptions::default();
    let mut database: Option<PathBuf> = None;
    let mut index = 0;
    while index < args.len() {
        let argument = args[index].as_str();
        if let Some(value) = argument
            .strip_prefix("--database=")
            .or_else(|| argument.strip_prefix("--db="))
        {
            if value.is_empty() || database.is_some() {
                return Err("Indica una única ruta después de --database.");
            }
            database = Some(PathBuf::from(value));
        } else {
            match argument {
                "--all-history" => options.all_history = true,
                "--fail-on-drift" => options.fail_on_drift = true,
                "--database" | "--db" => {
                    index += 1;
                    if index == args.len()
                        || args[index].is_empty()
                        || args[index].starts_with('-')
                        || database.is_some()
                    {
                        return Err("Indica una única ruta después de --database.");
                    }
                    database = Some(PathBuf::from(&args[index]));
                }
                "-h" | "--help" => return Err("help"),
                _ => return Err("Argumento no reconocido."),
            }
        }
        index += 1;
    }
    let path = match database {
        Some(path) => path,
        None => default_database_path()?,
    };
    Ok((options, path))
}

fn default_database_path() -> Result<PathBuf, &'static str> {
    if let Some(path) = std::env::var_os("DATABASE_PATH").filter(|value| !value.is_empty()) {
        return Ok(PathBuf::from(path));
    }
    let base = match std::env::var_os("APP_BASE_DIR").filter(|value| !value.is_empty()) {
        Some(path) => PathBuf::from(path),
        None => std::env::current_dir().map_err(|_| "No se pudo resolver la ruta de la base.")?,
    };
    Ok(base.join("data").join("db.sqlite3"))
}

pub fn run(args: &[String], stdout: &mut impl Write, stderr: &mut impl Write) -> i32 {
    run_with_statistics(args, stdout, stderr, None, productive_statistics_summary)
}

pub fn run_with_statistics(
    args: &[String],
    stdout: &mut impl Write,
    stderr: &mut impl Write,
    today: impl Into<Option<NaiveDate>>,
    mut statistics_summary: impl FnMut(&Connection, &str, &str) -> Result<PeriodSummary, AuditError>,
) -> i32 {
    if args
        .iter()
        .any(|argument| argument == "--help" || argument == "-h")
    {
        let _ = write_help(stdout);
        return 0;
    }
    let (options, path) = match parse_options(args) {
        Ok(parsed) => parsed,
        Err(error) => {
            let _ = writeln!(stderr, "CommandError: {error}");
            let _ = write_help(stderr);
            return 2;
        }
    };
    let mut connection = match open_read_only(&path) {
        Ok(connection) => connection,
        Err(error) => {
            let _ = writeln!(stderr, "CommandError: {error}");
            return 1;
        }
    };
    if crate::ledger::calendar::use_ledger_zone(&connection).is_err() {
        let _ = writeln!(stderr, "CommandError: No se pudo leer la zona horaria.");
        return 1;
    }
    let today = today.into().unwrap_or_else(today_local);
    let report =
        match audit_with_statistics(&mut connection, options, today, &mut statistics_summary) {
            Ok(report) => report,
            Err(error) => {
                let _ = writeln!(stderr, "CommandError: {error}");
                return 1;
            }
        };
    if report.write_to(stdout).is_err() {
        let _ = writeln!(stderr, "CommandError: No se pudo escribir el informe.");
        return 1;
    }
    if options.fail_on_drift && report.drift_count() > 0 {
        let _ = writeln!(
            stderr,
            "CommandError: Se detectaron {} discrepancias exactas.",
            report.drift_count()
        );
        return 1;
    }
    0
}

fn write_help(output: &mut impl Write) -> std::io::Result<()> {
    writeln!(
        output,
        "Uso: audit_finances [--database PATH] [--all-history] [--fail-on-drift]"
    )?;
    writeln!(output, "La base se puede indicar mediante DATABASE_PATH.")
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use sha2::{Digest, Sha256};
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static TEMP_NONCE: AtomicU64 = AtomicU64::new(0);

    fn fresh_path() -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let seq = TEMP_NONCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "audit-finances-{}-{nonce}-{seq}.sqlite3",
            std::process::id()
        ))
    }

    fn seed(connection: &Connection) {
        connection
            .execute_batch(
                "CREATE TABLE ledger_account(id INTEGER PRIMARY KEY,name TEXT,opening_balance NUMERIC,active INTEGER);
                 CREATE TABLE ledger_transaction(id INTEGER PRIMARY KEY,account_id INTEGER,kind TEXT,amount NUMERIC,date TEXT,created_at TEXT,archived INTEGER,transfer_group TEXT,refund_for_id INTEGER,recurring_occurrence_id INTEGER);
                 CREATE TABLE ledger_recurringrule(id INTEGER PRIMARY KEY,account_id INTEGER,kind TEXT);
                 CREATE TABLE ledger_recurringoccurrence(id INTEGER PRIMARY KEY,rule_id INTEGER,status TEXT,amount NUMERIC,due_date TEXT);
                 INSERT INTO ledger_account VALUES(1,'synthetic-a',0,1),(2,'synthetic-b',0,0);",
            )
            .unwrap();
        let movements = [
            (1, 1, "expense", "10.00", "2025-01-15", 0, None, None),
            (2, 1, "income", "5.00", "2025-02-02", 0, None, Some(1)),
            (
                3,
                1,
                "transfer_out",
                "1.00",
                "2025-01-16",
                0,
                Some("00000000-0000-0000-0000-000000000001"),
                None,
            ),
            (
                4,
                2,
                "transfer_in",
                "1.00",
                "2025-01-16",
                0,
                Some("00000000000000000000000000000001"),
                None,
            ),
            (
                5,
                1,
                "transfer_out",
                "0.10",
                "2025-01-17",
                0,
                Some("bad"),
                None,
            ),
            (
                6,
                2,
                "transfer_in",
                "0.10",
                "2025-01-17",
                1,
                Some("bad"),
                None,
            ),
            (7, 2, "transfer_in", "0.01", "2025-02-03", 1, None, None),
        ];
        for (id, account, kind, amount, date, archived, group, refund_for) in movements {
            connection
                .execute(
                    "INSERT INTO ledger_transaction(id,account_id,kind,amount,date,created_at,archived,transfer_group,refund_for_id) VALUES(?1,?2,?3,?4,?5,'2025-01-01 00:00:00',?6,?7,?8)",
                    params![id, account, kind, amount, date, archived, group, refund_for],
                )
                .unwrap();
        }
    }

    fn expected_statistics(
        _: &Connection,
        start: &str,
        _: &str,
    ) -> Result<PeriodSummary, AuditError> {
        Ok(if start == "2025-01-01" {
            PeriodSummary {
                income: 0,
                net_expense: 500,
                refunds_applied: 500,
            }
        } else {
            PeriodSummary::default()
        })
    }

    #[test]
    fn empty_groups_and_invalid_dates_are_not_valid_transfer_pairs() {
        let db = Connection::open_in_memory().unwrap();
        seed(&db);
        // Keep the existing malformed pair and ungrouped leg as controls.
        assert_eq!(super::transfer_counts(&db).unwrap(), (1, 1));
        db.execute(
            "UPDATE ledger_transaction SET date='2025-02-29' WHERE id IN (3,4)",
            [],
        )
        .unwrap();
        assert_eq!(super::transfer_counts(&db).unwrap(), (2, 1));
        db.execute(
            "UPDATE ledger_transaction SET date='2025-02-28',transfer_group='' WHERE id IN (3,4)",
            [],
        )
        .unwrap();
        assert_eq!(super::transfer_counts(&db).unwrap(), (2, 1));
    }

    #[test]
    fn all_history_matches_independent_oracle_and_counts_archived_transfers() {
        let mut connection = Connection::open_in_memory().unwrap();
        seed(&connection);
        let report = audit_with_statistics(
            &mut connection,
            AuditOptions {
                all_history: true,
                fail_on_drift: false,
            },
            NaiveDate::from_ymd_opt(2025, 2, 15).unwrap(),
            expected_statistics,
        )
        .unwrap();
        assert_eq!(report.months_checked, 2);
        assert_eq!(report.account_balance_drift, 0);
        assert_eq!(report.service_month_drift, 0);
        assert_eq!(report.statistics_month_drift, 0);
        assert_eq!(report.malformed_transfer_groups, 1);
        assert_eq!(report.legacy_ungrouped_transfers, 1);
        assert_eq!(report.active_refund_links, 1);
        assert_eq!(report.drift_count(), 1);
    }

    #[test]
    fn independent_oracle_detects_balance_drift_without_sharing_product_balances() {
        let connection = Connection::open_in_memory().unwrap();
        seed(&connection);
        let rows = read_active_rows(&connection).unwrap();
        let accounts = read_accounts(&connection).unwrap();
        let oracle = oracle_balances(&rows, &accounts).unwrap();
        let mut tampered_product = product_account_balances(&connection, &accounts).unwrap();
        assert_eq!(count_balance_drift(&oracle, &tampered_product), 0);
        assert_eq!(oracle.get(&1), Some(&-610));
        assert_eq!(oracle.get(&2), Some(&100));
        *tampered_product.get_mut(&2).unwrap() += 1;
        assert_eq!(count_balance_drift(&oracle, &tampered_product), 1);
    }

    #[test]
    fn query_only_is_restored_on_borrowed_connections_for_success_error_and_preexisting_on() {
        let mut connection = Connection::open_in_memory().unwrap();
        seed(&connection);

        audit_with_statistics(
            &mut connection,
            AuditOptions {
                all_history: true,
                fail_on_drift: false,
            },
            NaiveDate::from_ymd_opt(2025, 2, 15).unwrap(),
            expected_statistics,
        )
        .unwrap();
        let query_only: i64 = connection
            .pragma_query_value(None, "query_only", |row| row.get(0))
            .unwrap();
        assert_eq!(query_only, 0);
        connection
            .execute(
                "INSERT INTO ledger_account VALUES(3,'post-success',0,1)",
                [],
            )
            .unwrap();

        let err = audit_with_statistics(
            &mut connection,
            AuditOptions {
                all_history: true,
                fail_on_drift: false,
            },
            NaiveDate::from_ymd_opt(2025, 2, 15).unwrap(),
            |_, _, _| Err(AuditError::statistics()),
        )
        .unwrap_err();
        assert_eq!(err, AuditError::statistics());
        let query_only_after_err: i64 = connection
            .pragma_query_value(None, "query_only", |row| row.get(0))
            .unwrap();
        assert_eq!(query_only_after_err, 0);
        connection
            .execute("INSERT INTO ledger_account VALUES(4,'post-error',0,1)", [])
            .unwrap();

        connection.pragma_update(None, "query_only", "ON").unwrap();
        audit_with_statistics(
            &mut connection,
            AuditOptions {
                all_history: true,
                fail_on_drift: false,
            },
            NaiveDate::from_ymd_opt(2025, 2, 15).unwrap(),
            expected_statistics,
        )
        .unwrap();
        let query_only_preserved: i64 = connection
            .pragma_query_value(None, "query_only", |row| row.get(0))
            .unwrap();
        assert_eq!(query_only_preserved, 1);
    }

    #[test]
    fn injected_statistics_drift_reaches_fail_on_drift_cli_path_without_amounts() {
        let path = fresh_path();
        let connection = Connection::open(&path).unwrap();
        seed(&connection);
        drop(connection);
        let before = Sha256::digest(fs::read(&path).unwrap());
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let code = run_with_statistics(
            &[
                "--database".into(),
                path.to_string_lossy().into_owned(),
                "--all-history".into(),
                "--fail-on-drift".into(),
            ],
            &mut stdout,
            &mut stderr,
            NaiveDate::from_ymd_opt(2025, 2, 15).unwrap(),
            |_, _, _| Ok(PeriodSummary::default()),
        );
        let stdout = String::from_utf8(stdout).unwrap();
        let stderr = String::from_utf8(stderr).unwrap();
        assert_eq!(code, 1);
        assert!(stdout.contains("statistics_month_drift:1"));
        assert!(stderr.contains("CommandError: Se detectaron 2 discrepancias exactas."));
        assert!(!stdout.contains("10.00"));
        assert!(!stdout.contains("5.00"));
        assert!(!stderr.contains("10.00"));
        assert_eq!(before, Sha256::digest(fs::read(&path).unwrap()));
        assert!(!path.with_extension("sqlite3-journal").exists());
        assert!(!path.with_extension("sqlite3-wal").exists());
        assert!(!path.with_extension("sqlite3-shm").exists());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn absent_database_is_not_created_and_statistics_errors_propagate() {
        let path = fresh_path();
        assert!(!path.exists());
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let code = run_with_statistics(
            &["--database".into(), path.to_string_lossy().into_owned()],
            &mut stdout,
            &mut stderr,
            NaiveDate::from_ymd_opt(2025, 2, 15).unwrap(),
            |_, _, _| Ok(PeriodSummary::default()),
        );
        assert_eq!(code, 1);
        assert!(!path.exists());

        let mut connection = Connection::open_in_memory().unwrap();
        seed(&connection);
        let error = audit_with_statistics(
            &mut connection,
            AuditOptions {
                all_history: true,
                fail_on_drift: false,
            },
            NaiveDate::from_ymd_opt(2025, 2, 15).unwrap(),
            |_, _, _| Err(AuditError::statistics()),
        )
        .unwrap_err();
        assert_eq!(error, AuditError::statistics());
    }

    #[test]
    fn invalid_amounts_and_unknown_kinds_fail_closed() {
        let mut connection = Connection::open_in_memory().unwrap();
        seed(&connection);
        connection
            .execute(
                "INSERT INTO ledger_transaction VALUES(8,1,'unexpected','1.001','2025-02-04','2025-01-01',0,NULL,NULL,NULL)",
                [],
            )
            .unwrap();
        let error = audit_with_statistics(
            &mut connection,
            AuditOptions {
                all_history: true,
                fail_on_drift: false,
            },
            NaiveDate::from_ymd_opt(2025, 2, 15).unwrap(),
            expected_statistics,
        )
        .unwrap_err();
        assert_eq!(error, AuditError::database());
    }

    #[test]
    fn max_model_amount_round_trips_as_exact_cents() {
        assert_eq!(
            json_cents(&serde_json::json!(999_999_999_999.99)),
            Some(99_999_999_999_999)
        );
        assert_eq!(json_cents(&serde_json::json!("123.45")), Some(12_345));
    }

    #[test]
    fn cli_rejects_bad_options_and_supports_help_and_equals_flag() {
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        assert_eq!(run(&["--help".into()], &mut stdout, &mut stderr), 0);
        assert!(String::from_utf8(stdout).unwrap().contains("--all-history"));
        assert_eq!(run(&["--unknown".into()], &mut Vec::new(), &mut stderr), 2);
        assert!(
            String::from_utf8(stderr)
                .unwrap()
                .contains("Argumento no reconocido.")
        );
        assert_eq!(
            parse_options(&["--database".into()]).unwrap_err(),
            "Indica una única ruta después de --database."
        );
        assert_eq!(
            parse_options(&["--database=".into()]).unwrap_err(),
            "Indica una única ruta después de --database."
        );
        let (opts, path) = parse_options(&[
            "--database=/tmp/sample.sqlite3".into(),
            "--all-history".into(),
            "--fail-on-drift".into(),
        ])
        .unwrap();
        assert!(opts.all_history);
        assert!(opts.fail_on_drift);
        assert_eq!(path, PathBuf::from("/tmp/sample.sqlite3"));
    }
}
