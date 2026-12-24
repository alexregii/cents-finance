//! SQLite implementation of Django's monthly financial statistics read model.
//!
//! All money is represented as integer cents while calculating. Persisted JSON
//! uses the same fixed two-decimal strings as the Django implementation.

use crate::ledger::calendar::{month_end, month_start as first, months, stored_date};
use crate::ledger::{
    Cents, MAX_TRANSACTION_CENTS, allocate_refunds, cents_from_sqlite_text, format_cents as money,
    percentage_tenths,
    reporting::{self, Categories, CategoryFacts, Report},
};
use chrono::{Months, NaiveDate};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};

const BASES: [&str; 2] = ["analytics", "all"];
type ExpenseTarget = (String, HashMap<Option<i64>, String>, String);
pub type FinancialReadModelRows = Vec<(String, Value, Cents)>;

#[derive(Debug)]
pub enum FinancialReadModelError {
    Sql(rusqlite::Error),
    Ledger(crate::ledger::LedgerError),
    Allocation(crate::ledger::transactions::TransactionAllocationError),
    InvalidDate(String),
    Overflow,
    Json(serde_json::Error),
    InvalidPayload(&'static str),
    AggregateFieldOutOfRange {
        field: &'static str,
        month: String,
        basis: String,
    },
}

impl std::fmt::Display for FinancialReadModelError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Sql(error) => error.fmt(f),
            Self::Ledger(error) => error.fmt(f),
            Self::Allocation(error) => error.fmt(f),
            Self::InvalidDate(value) => write!(f, "invalid ISO date: {value}"),
            Self::Overflow => f.write_str("financial aggregate exceeds supported integer range"),
            Self::Json(error) => error.fmt(f),
            Self::InvalidPayload(message) => {
                write!(f, "financial aggregate payload is invalid: {message}")
            }
            Self::AggregateFieldOutOfRange {
                field,
                month,
                basis,
            } => write!(
                f,
                "monthly financial aggregate {field} exceeds Django DecimalField range for {month} ({basis})"
            ),
        }
    }
}
impl std::error::Error for FinancialReadModelError {}
impl From<rusqlite::Error> for FinancialReadModelError {
    fn from(value: rusqlite::Error) -> Self {
        if let Some(error) = reporting::money_error(&value) {
            Self::Ledger(error.clone())
        } else {
            Self::Sql(value)
        }
    }
}
impl From<crate::ledger::LedgerError> for FinancialReadModelError {
    fn from(value: crate::ledger::LedgerError) -> Self {
        Self::Ledger(value)
    }
}
impl From<crate::ledger::transactions::TransactionAllocationError> for FinancialReadModelError {
    fn from(value: crate::ledger::transactions::TransactionAllocationError) -> Self {
        Self::Allocation(value)
    }
}
impl From<serde_json::Error> for FinancialReadModelError {
    fn from(value: serde_json::Error) -> Self {
        Self::Json(value)
    }
}

fn checked_add(a: Cents, b: Cents) -> Result<Cents, FinancialReadModelError> {
    a.checked_add(b).ok_or(FinancialReadModelError::Overflow)
}
fn checked_sub(a: Cents, b: Cents) -> Result<Cents, FinancialReadModelError> {
    a.checked_sub(b).ok_or(FinancialReadModelError::Overflow)
}
fn parse_money(value: &str) -> Result<Cents, FinancialReadModelError> {
    Ok(cents_from_sqlite_text(value)?)
}
fn model_amount(value: &str) -> Result<Cents, FinancialReadModelError> {
    let amount = parse_money(value)?;
    if amount.unsigned_abs() > MAX_TRANSACTION_CENTS as u128 {
        return Err(FinancialReadModelError::Overflow);
    }
    Ok(amount)
}
fn validate_aggregate_field(
    field: &'static str,
    month: &str,
    basis: &str,
    value: Cents,
) -> Result<(), FinancialReadModelError> {
    if value.unsigned_abs() > MAX_TRANSACTION_CENTS as u128 {
        return Err(FinancialReadModelError::AggregateFieldOutOfRange {
            field,
            month: month.into(),
            basis: basis.into(),
        });
    }
    Ok(())
}
fn parse_date(value: &str) -> Result<NaiveDate, FinancialReadModelError> {
    stored_date(value).ok_or_else(|| FinancialReadModelError::InvalidDate(value.into()))
}

fn month(value: &str) -> Result<String, FinancialReadModelError> {
    Ok(first(parse_date(value)?).to_string())
}

fn months_between(start: &str, end: &str) -> Result<Vec<String>, FinancialReadModelError> {
    Ok(months(parse_date(start)?, parse_date(end)?)
        .map(|date| date.to_string())
        .collect())
}

pub fn invalidate_category_aggregates(db: &Connection) -> rusqlite::Result<()> {
    db.execute(
        "UPDATE ledger_monthlyfinancialaggregate SET dirty=1, dirty_version=dirty_version+1",
        [],
    )?;
    Ok(())
}

pub fn invalidate_aggregates(connection: &Connection, id: i64) -> rusqlite::Result<()> {
    invalidate_movement_aggregates(connection, id, None, true)
}

/// An edit may move across months, change the refunded purchase, or both.
pub fn invalidate_after_edit(
    connection: &Connection,
    id: i64,
    date: &str,
    purchase: Option<i64>,
) -> rusqlite::Result<()> {
    invalidate_movement_aggregates(connection, id, Some((date, purchase)), true)
}

pub(crate) fn invalidate_movement_aggregates(
    connection: &Connection,
    id: i64,
    previous: Option<(&str, Option<i64>)>,
    include_expense_refunds: bool,
) -> rusqlite::Result<()> {
    let previous_purchase = previous.and_then(|(_, purchase)| purchase);
    // Each month advances once per invalidation, even for several linked refunds.
    let mut statement = connection.prepare(
        // A refund competes with the other refunds of either purchase for the
        // original expense. Changing its link can change a later month's income.
        "WITH purchases(id) AS (
           SELECT refund_for_id FROM ledger_transaction WHERE id=?1 AND refund_for_id IS NOT NULL
           UNION SELECT ?3 WHERE ?3 IS NOT NULL
           UNION SELECT id FROM ledger_transaction WHERE ?2 AND id=?1 AND kind='expense' AND refund_for_id IS NULL
         )
         SELECT date FROM ledger_transaction WHERE id=?1 OR id IN purchases
         UNION SELECT date FROM ledger_transaction WHERE archived=0 AND refund_for_id IN purchases",
    )?;
    let dates = statement.query_map(
        params![id, include_expense_refunds, previous_purchase],
        |row| row.get::<_, String>(0),
    )?;
    let mut months = BTreeSet::new();
    for date in dates {
        months.insert(month_of(&date?)?.to_owned());
    }
    if months.is_empty() {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    if let Some((date, _)) = previous {
        months.insert(month_of(date)?.to_owned());
    }
    for month in months {
        connection.execute(
            "UPDATE ledger_monthlyfinancialaggregate SET dirty=1,
            dirty_version=dirty_version+1 WHERE month=?1",
            [format!("{month}-01")],
        )?;
    }
    Ok(())
}

fn month_of(date: &str) -> rusqlite::Result<&str> {
    date.get(..7)
        .filter(|prefix| prefix.as_bytes()[4] == b'-')
        .ok_or(rusqlite::Error::InvalidQuery)
}

// A clean monthly row written before complete refund history was used
// can depend on the batch in which it was rebuilt. Never reuse such a row.
const CALCULATION_VERSION: i64 = 2;

pub fn invalidate_legacy_aggregates(db: &Connection) -> rusqlite::Result<usize> {
    db.execute(
        "UPDATE ledger_monthlyfinancialaggregate SET dirty=1, dirty_version=dirty_version+1
         WHERE dirty=0 AND COALESCE(json_extract(payload,'$.calculation_version'), 1) < ?1",
        [CALCULATION_VERSION],
    )
}

fn empty_payload() -> Value {
    json!({"calculation_version": CALCULATION_VERSION, "days":{}})
}
fn day_mut<'a>(payload: &'a mut Value, day: &str) -> &'a mut Value {
    payload["days"].as_object_mut().unwrap().entry(day.to_owned()).or_insert_with(|| json!({"income":"0.00","gross_expense":"0.00","refunds_applied":"0.00","extra_income":"0.00","categories":{},"merchants":{},"uncategorized_expenses":{}}))
}
fn add(value: &mut Value, key: &str, amount: Cents) -> Result<(), FinancialReadModelError> {
    let old = decimal_string(&value[key])?;
    value[key] = json!(money(checked_add(old, amount)?));
    Ok(())
}

/// Recompute both bases. `expected_versions` enables the worker's dirty-version guard.
/// A normal call returns the number of rows written; guarded calls return `(written, conflicts)`.
pub fn recompute_monthly_financial_aggregates(
    connection: &mut Connection,
    start: Option<&str>,
    end: Option<&str>,
    expected_versions: Option<&HashMap<(String, String), i64>>,
) -> Result<(usize, usize), FinancialReadModelError> {
    let snapshot = connection.transaction()?;
    let (start, end) = match (start, end) {
        (Some(a), Some(b)) => (a.to_owned(), b.to_owned()),
        (a, b) => {
            let (min, max): (Option<String>, Option<String>) = snapshot.query_row(
                "SELECT MIN(date),MAX(date) FROM ledger_transaction WHERE archived=0",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            let (Some(min), Some(max)) = (min, max) else {
                return Ok((0, 0));
            };
            (
                a.map(str::to_owned).unwrap_or(min),
                b.map(str::to_owned).unwrap_or(max),
            )
        }
    };
    let start = parse_date(&start)?;
    let end = parse_date(&end)?;
    if start > end {
        return Ok((0, 0));
    }
    // A clean row represents a whole month, even if the caller specified days.
    let start = first(start).to_string();
    let end = month_end(end).to_string();
    let months = months_between(&start, &end)?;
    let (entries, refunds) = reporting::period(&snapshot, &start, &end, Report::Monthly)?;
    let mut movements = Vec::new();
    for row in entries.values() {
        let movement = &row.movement;
        if movement.amount.unsigned_abs() > MAX_TRANSACTION_CENTS as u128
            || movement
                .allocations
                .iter()
                .any(|part| part.amount.unsigned_abs() > MAX_TRANSACTION_CENTS as u128)
        {
            return Err(FinancialReadModelError::Overflow);
        }
        if !movement.archived
            && start <= movement.date
            && movement.date <= end
            && matches!(movement.kind.as_str(), "income" | "expense")
        {
            movements.push(row);
        }
    }
    // The first eligible expense supplies each day's merchant family.
    movements.sort_unstable_by_key(|row| {
        std::cmp::Reverse((
            &row.movement.date,
            &row.movement.created_at,
            row.movement.id,
        ))
    });
    let categories = Categories::load(&snapshot)?;
    let mut payloads: HashMap<(String, String), Value> = HashMap::new();
    let mut expense_meta: HashMap<(String, i64), ExpenseTarget> = HashMap::new();
    for basis in BASES {
        for month in &months {
            payloads.insert((basis.into(), month.clone()), empty_payload());
        }
    }
    for row in movements {
        let movement = &row.movement;
        let parts = &movement.allocations;
        for basis in BASES {
            let allowed = parts
                .iter()
                .filter(|part| categories.allows(part.category_id, basis))
                .collect::<Vec<_>>();
            if allowed.is_empty() {
                continue;
            }
            let month = month(&movement.date)?;
            let payload = payloads.get_mut(&(basis.into(), month)).unwrap();
            let day = day_mut(payload, &movement.date);
            if movement.kind == "income" {
                if row.refund_for_id.is_none() {
                    let sum = allowed
                        .iter()
                        .try_fold(0_i128, |s, p| checked_add(s, p.amount))?;
                    add(day, "income", sum)?;
                }
                continue;
            }
            let gross = allowed
                .iter()
                .try_fold(0_i128, |s, p| checked_add(s, p.amount))?;
            add(day, "gross_expense", gross)?;
            let mut category_keys = HashMap::new();
            let mut family_set = BTreeSet::new();
            for part in allowed {
                let key = part
                    .category_id
                    .map(|id| id.to_string())
                    .unwrap_or_else(|| "null".into());
                let facts = categories.facts(part.category_id);
                // The persisted format keeps orphan category ids as family keys.
                let family = facts.family_id.or(part.category_id);
                family_set.insert((family, facts.family_name.clone()));
                category_keys.insert(part.category_id, key.clone());
                let cats = day["categories"].as_object_mut().unwrap();
                let row = cats.entry(key).or_insert_with(|| json!({
                    "category_id":part.category_id, "category_name":facts.category_name,
                    "family_id":family, "family_name":facts.family_name, "color":facts.color,
                    "is_direct_family_expense":facts.direct, "gross_expense":"0.00", "refunds_applied":"0.00"
                }));
                add(row, "gross_expense", part.amount)?;
                if part.category_id.is_none() {
                    let unc=day["uncategorized_expenses"].as_object_mut().unwrap().entry(movement.id.to_string()).or_insert_with(||json!({"transaction_id":movement.id,"gross_expense":"0.00","refunds_applied":"0.00"}));
                    add(unc, "gross_expense", part.amount)?;
                }
            }
            let (family_id, family_name) = if family_set.len() == 1 {
                family_set.into_iter().next().unwrap()
            } else {
                (None, "Varias categorías".into())
            };
            let merchant_key = reporting::merchant_name(&row.description).to_owned();
            let merchant=day["merchants"].as_object_mut().unwrap().entry(merchant_key.clone()).or_insert_with(||json!({"description":merchant_key,"family_id":family_id,"family_name":family_name,"net_expense":"0.00","transaction_count":0,"last_date":movement.date}));
            add(merchant, "net_expense", gross)?;
            merchant["transaction_count"] =
                json!(merchant["transaction_count"].as_u64().unwrap_or(0) + 1);
            if movement.date.as_str() > merchant["last_date"].as_str().unwrap_or("") {
                merchant["last_date"] = json!(movement.date);
            }
            expense_meta.insert(
                (basis.into(), movement.id),
                (movement.date.clone(), category_keys, merchant_key),
            );
        }
    }
    for allocation in allocate_refunds(&refunds)? {
        for basis in BASES {
            let target = expense_meta.get(&(basis.into(), allocation.expense.id));
            if let Some((date, keys, merchant)) = target {
                let payload = payloads.get_mut(&(basis.into(), month(date)?)).unwrap();
                let day = day_mut(payload, date);
                let mut applied = 0;
                for (category_id, amount) in &allocation.category_applied {
                    if let Some(key) = keys.get(category_id) {
                        applied = checked_add(applied, *amount)?;
                        let cat = &mut day["categories"][key];
                        add(cat, "refunds_applied", *amount)?;
                        if category_id.is_none()
                            && let Some(unc) = day["uncategorized_expenses"]
                                .get_mut(allocation.expense.id.to_string())
                        {
                            add(unc, "refunds_applied", *amount)?;
                        }
                    }
                }
                add(day, "refunds_applied", applied)?;
                add(&mut day["merchants"][merchant], "net_expense", -applied)?;
            }
            let extra = allocation
                .extras(|id| categories.allows(id, basis))
                .try_fold(0_i128, |s, (_, v)| checked_add(s, v))?;
            if start <= allocation.refund.date && allocation.refund.date <= end && extra > 0 {
                let payload = payloads
                    .get_mut(&(basis.into(), month(&allocation.refund.date)?))
                    .unwrap();
                let day = day_mut(payload, &allocation.refund.date);
                add(day, "income", extra)?;
                add(day, "extra_income", extra)?;
            }
        }
    }
    let calculated_at: String =
        snapshot.query_row("SELECT strftime('%Y-%m-%d %H:%M:%f','now')", [], |r| {
            r.get(0)
        })?;
    // A guarded worker must compare against the latest versions. Full rebuilds
    // keep the same transaction so they cannot overwrite intervening writes.
    let tx = if expected_versions.is_some() {
        snapshot.commit()?;
        connection.transaction()?
    } else {
        snapshot
    };

    let mut written = 0;
    let mut conflicts = 0;
    for basis in BASES {
        for month in &months {
            let payload = payloads.get(&(basis.into(), month.clone())).unwrap();
            let mut income = 0;
            let mut gross = 0;
            let mut refunds_applied = 0;
            let mut extra = 0;
            if let Some(days) = payload["days"].as_object() {
                for day in days.values() {
                    income = checked_add(income, decimal_string(&day["income"])?)?;
                    extra = checked_add(extra, decimal_string(&day["extra_income"])?)?;
                    refunds_applied =
                        checked_add(refunds_applied, decimal_string(&day["refunds_applied"])?)?;
                    for row in day["categories"]
                        .as_object()
                        .into_iter()
                        .flatten()
                        .map(|(_, v)| v)
                    {
                        gross = checked_add(gross, decimal_string(&row["gross_expense"])?)?;
                    }
                }
            }
            validate_aggregate_field("income", month, basis, income)?;
            validate_aggregate_field("gross_expense", month, basis, gross)?;
            validate_aggregate_field("refunds_applied", month, basis, refunds_applied)?;
            validate_aggregate_field("extra_income", month, basis, extra)?;
            let payload_text = serde_json::to_string(payload)?;
            if let Some(expected) =
                expected_versions.and_then(|versions| versions.get(&(month.clone(), basis.into())))
            {
                let changed=tx.execute("UPDATE ledger_monthlyfinancialaggregate SET income=?1,gross_expense=?2,refunds_applied=?3,extra_income=?4,payload=?5,dirty=0,calculated_at=?6 WHERE month=?7 AND basis=?8 AND dirty=1 AND dirty_version=?9",params![money(income),money(gross),money(refunds_applied),money(extra),payload_text,calculated_at,month,basis,expected])?;
                if changed > 0 {
                    written += 1
                } else {
                    conflicts += 1
                }
            } else if expected_versions.is_none() {
                tx.execute("INSERT INTO ledger_monthlyfinancialaggregate(month,basis,income,gross_expense,refunds_applied,extra_income,payload,dirty,dirty_version,calculated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,0,0,?8) ON CONFLICT(month,basis) DO UPDATE SET income=excluded.income,gross_expense=excluded.gross_expense,refunds_applied=excluded.refunds_applied,extra_income=excluded.extra_income,payload=excluded.payload,dirty=0,calculated_at=excluded.calculated_at",params![month,basis,money(income),money(gross),money(refunds_applied),money(extra),payload_text,calculated_at])?;
                written += 1;
            }
        }
    }
    tx.commit()?;
    Ok((written, conflicts))
}

/// Rebuild up to `limit` dirty months, coalescing adjacent months and guarding versions.
pub fn rebuild_dirty_financial_aggregates(
    connection: &mut Connection,
    limit: usize,
    start: Option<&str>,
    end: Option<&str>,
) -> Result<Value, FinancialReadModelError> {
    let sql = "SELECT DISTINCT month FROM ledger_monthlyfinancialaggregate WHERE dirty=1 AND (?1 IS NULL OR month>=?1) AND (?2 IS NULL OR month<=?2) ORDER BY month LIMIT ?3";
    let lower = start.map(month).transpose()?;
    let upper = end.map(month).transpose()?;
    let months = {
        let mut statement = connection.prepare(sql)?;
        statement
            .query_map(params![lower, upper, limit.max(1) as i64], |r| {
                r.get::<_, String>(0)
            })?
            .collect::<Result<Vec<_>, _>>()?
    };
    let mut spans: Vec<(String, String)> = Vec::new();
    for m in months {
        if let Some(last) = spans.last_mut()
            && (first(parse_date(&last.1)?) + Months::new(1)).to_string() == m
        {
            last.1 = m;
            continue;
        }
        spans.push((m.clone(), m));
    }
    let mut batches = 0;
    let mut total_months = 0;
    let mut rebuilt = 0;
    let mut conflicts = 0;
    for (first, last) in spans {
        let rows = {
            let mut stmt=connection.prepare("SELECT month,basis,dirty_version FROM ledger_monthlyfinancialaggregate WHERE dirty=1 AND month BETWEEN ?1 AND ?2")?;
            stmt.query_map(params![first, last], |r| {
                Ok((
                    (r.get::<_, String>(0)?, r.get::<_, String>(1)?),
                    r.get::<_, i64>(2)?,
                ))
            })?
            .collect::<Result<HashMap<_, _>, _>>()?
        };
        if rows.is_empty() {
            continue;
        }
        let end_month = month_end(parse_date(&last)?).to_string();
        let (written, conflicted) = recompute_monthly_financial_aggregates(
            connection,
            Some(&first),
            Some(&end_month),
            Some(&rows),
        )?;
        batches += 1;
        total_months += rows.keys().map(|(m, _)| m).collect::<BTreeSet<_>>().len();
        rebuilt += written;
        conflicts += conflicted;
    }
    Ok(json!({"batches":batches,"months":total_months,"rebuilt":rebuilt,"conflicts":conflicts}))
}

fn decimal_string(value: &Value) -> Result<Cents, FinancialReadModelError> {
    match value {
        Value::String(value) => parse_money(value),
        Value::Number(value) => parse_money(&value.to_string()),
        _ => Err(FinancialReadModelError::InvalidPayload(
            "money value is not a decimal string or number",
        )),
    }
}
fn decimal_field(row: &Value, key: &str) -> Result<Cents, FinancialReadModelError> {
    row.get(key).map(decimal_string).unwrap_or(Ok(0))
}

/// Return persisted clean rows only when every month in the requested span exists.
/// Payload is returned as stored so callers can construct the established statistics response.
pub fn read_model_payload(
    connection: &Connection,
    start: &str,
    end: &str,
    basis: &str,
) -> Result<Option<FinancialReadModelRows>, FinancialReadModelError> {
    let months = months_between(start, end)?;
    let mut statement=connection.prepare("SELECT month,payload,CAST(extra_income AS TEXT) FROM ledger_monthlyfinancialaggregate WHERE basis=?1 AND month BETWEEN ?2 AND ?3 AND dirty=0 ORDER BY month")?;
    let rows = statement
        .query_map(params![basis, month(start)?, month(end)?], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    if rows.len() != months.len()
        || rows.iter().map(|r| r.0.as_str()).collect::<Vec<_>>()
            != months.iter().map(String::as_str).collect::<Vec<_>>()
    {
        return Ok(None);
    }
    let mut verified = Vec::with_capacity(rows.len());
    for (m, p, e) in rows {
        let payload: Value = serde_json::from_str(&p)?;
        if payload["calculation_version"] != CALCULATION_VERSION {
            return Ok(None);
        }
        verified.push((m, payload, model_amount(&e)?));
    }
    Ok(Some(verified))
}

/// Builds the statistics response from clean monthly rows, or returns `None` when coverage is incomplete/dirty.
/// Monetary JSON fields are fixed two-decimal strings and rates are one-decimal strings.
pub fn read_model_analysis(
    connection: &Connection,
    start: &str,
    end: &str,
    basis: &str,
) -> Result<Option<Value>, FinancialReadModelError> {
    parse_date(start)?;
    parse_date(end)?;
    if start > end {
        return Ok(None);
    }
    let Some(rows) = read_model_payload(connection, start, end, basis)? else {
        return Ok(None);
    };
    let mut by_date: BTreeMap<String, [Cents; 3]> = BTreeMap::new();
    let mut category_rows = BTreeMap::new();
    let mut merchants: BTreeMap<String, Value> = BTreeMap::new();
    let mut families: BTreeMap<String, Value> = BTreeMap::new();
    let mut uncategorized: BTreeMap<String, Value> = BTreeMap::new();
    let mut extra_income = 0;
    for (_month, payload, _) in rows {
        for (date, day) in payload["days"].as_object().into_iter().flatten() {
            parse_date(date)?;
            if date.as_str() < start || date.as_str() > end {
                continue;
            }
            extra_income = checked_add(extra_income, decimal_field(day, "extra_income")?)?;
            let amounts = by_date.entry(date.clone()).or_insert([0; 3]);
            for (index, field) in ["income", "gross_expense", "refunds_applied"]
                .iter()
                .enumerate()
            {
                amounts[index] = checked_add(amounts[index], decimal_field(day, field)?)?;
            }
            for (transaction_id, source) in day["uncategorized_expenses"]
                .as_object()
                .into_iter()
                .flatten()
            {
                let target=uncategorized.entry(transaction_id.clone()).or_insert_with(||json!({"transaction_id":source["transaction_id"],"gross_expense":"0.00","refunds_applied":"0.00","family_id":null}));
                for field in ["gross_expense", "refunds_applied"] {
                    let total = checked_add(
                        decimal_string(&target[field])?,
                        decimal_field(source, field)?,
                    )?;
                    target[field] = json!(money(total));
                }
            }
            for (key, source) in day["categories"].as_object().into_iter().flatten() {
                let target = category_rows
                    .entry(key.clone())
                    .or_insert_with(|| CategoryFacts {
                        category_id: source["category_id"].as_i64(),
                        category_name: source["category_name"]
                            .as_str()
                            .unwrap_or("Sin categoría")
                            .into(),
                        family_id: source["family_id"].as_i64(),
                        family_name: source["family_name"]
                            .as_str()
                            .unwrap_or("Sin categoría")
                            .into(),
                        color: source["color"].as_str().unwrap_or("#8e8e93").into(),
                        direct: source["is_direct_family_expense"] == true,
                        ..CategoryFacts::default()
                    });
                let gross = decimal_field(source, "gross_expense")?;
                let refunds = decimal_field(source, "refunds_applied")?;
                target.gross_expense = checked_add(target.gross_expense, gross)?;
                target.refunds_applied = checked_add(target.refunds_applied, refunds)?;
                let family_key = source["family_id"]
                    .as_i64()
                    .map_or_else(|| "null".into(), |id| id.to_string());
                let family=families.entry(family_key).or_insert_with(||json!({"family_id":source["family_id"],"family_name":source["family_name"],"net_expense":"0.00","months":{}}));
                let net = checked_sub(gross, refunds)?;
                family["net_expense"] = json!(money(checked_add(
                    decimal_string(&family["net_expense"])?,
                    net
                )?));
                if key
                    == &source["category_id"]
                        .as_i64()
                        .map(|id| id.to_string())
                        .unwrap_or_else(|| "null".into())
                {
                    let month_key = &date[..7];
                    let months = family["months"].as_object_mut().unwrap();
                    let old = months
                        .get(month_key)
                        .and_then(Value::as_str)
                        .map(parse_money)
                        .transpose()?
                        .unwrap_or(0);
                    months.insert(month_key.into(), json!(money(checked_add(old, net)?)));
                }
            }
            for (key, source) in day["merchants"].as_object().into_iter().flatten() {
                let target=merchants.entry(key.clone()).or_insert_with(||json!({"description":source["description"],"net_expense":"0.00","transaction_count":0,"last_date":source["last_date"],"months":{}}));
                let amount = decimal_field(source, "net_expense")?;
                target["net_expense"] = json!(money(checked_add(
                    decimal_string(&target["net_expense"])?,
                    amount
                )?));
                target["transaction_count"] = json!(
                    target["transaction_count"].as_u64().unwrap_or(0)
                        + source["transaction_count"].as_u64().unwrap_or(0)
                );
                if source["last_date"].as_str().unwrap_or("")
                    > target["last_date"].as_str().unwrap_or("")
                {
                    target["last_date"] = source["last_date"].clone();
                }
                let months = target["months"].as_object_mut().unwrap();
                let month_key = &date[..7];
                let old = months
                    .get(month_key)
                    .and_then(Value::as_str)
                    .map(parse_money)
                    .transpose()?
                    .unwrap_or(0);
                months.insert(month_key.into(), json!(money(checked_add(old, amount)?)));
            }
        }
    }
    let income = by_date
        .values()
        .try_fold(0, |sum, row| checked_add(sum, row[0]))?;
    let gross = by_date
        .values()
        .try_fold(0, |sum, row| checked_add(sum, row[1]))?;
    let refunds = by_date
        .values()
        .try_fold(0, |sum, row| checked_add(sum, row[2]))?;
    let net = checked_sub(gross, refunds)?;
    let result = checked_sub(income, net)?;
    let summary = json!({"income":money(income),"net_expense":money(net),"refunds_applied":money(refunds),"analytical_result":money(result),"savings_rate":if income!=0 {Value::String(crate::ledger::percent_text(percentage_tenths(result,income)?))} else {Value::Null}});
    let category_result = reporting::family_categories(category_rows.into_values(), |id| {
        id.map_or_else(|| "null".into(), |id| id.to_string())
    })?
    .iter()
    .map(|row| {
        row.json(
            |value| Value::String(money(value)),
            |p| Value::String(crate::ledger::percent_text(p)),
        )
    })
    .collect::<Vec<_>>();
    let by_date_json=by_date.into_iter().map(|(date,amounts)|(date,json!({"income":money(amounts[0]),"gross_expense":money(amounts[1]),"refunds_applied":money(amounts[2])}))).collect::<serde_json::Map<_,_>>();
    let merchants = merchants.into_values().collect::<Vec<_>>();
    let uncategorized = uncategorized
        .into_values()
        .map(|mut row| -> Result<Value, FinancialReadModelError> {
            let net = checked_sub(
                decimal_string(&row["gross_expense"])?,
                decimal_string(&row["refunds_applied"])?,
            )?;
            row["net_expense"] = json!(money(net));
            Ok(row)
        })
        .collect::<Result<Vec<_>, _>>()?;
    let expense_families = Value::Object(families.into_iter().collect());
    Ok(Some(
        json!({"summary":summary,"by_date":by_date_json,"categories":category_result,"drilldown_ids":[],"refund_attributions":{},"extra_income":money(extra_income),"expense_rows":uncategorized.clone(),"precomputed_expense_analysis":{"merchants":merchants,"families":expense_families,"uncategorized_expenses":uncategorized}}),
    ))
}

/// Calendar month utility exposed for worker adapters.
pub fn month_start(date: &str) -> Result<String, FinancialReadModelError> {
    month(date)
}
