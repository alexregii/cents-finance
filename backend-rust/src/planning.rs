//! Monthly plan, calendar and changes to recurring payments and savings.
use crate::{
    dashboard_metrics::dashboard_metrics,
    django_form::{REQUIRED, decimal_integer},
    ledger::{
        Cents, SqlCents,
        account_summary::{AccountSummary, BankLink, bank_links},
        balances::parse_django_date,
        calendar::{month_end, month_start},
        category_api_datetime,
        category_summary::{CategoryList, CategorySummary},
        datetime_madrid, django_money_field, format_cents as money_text, money_json as money,
        read_snapshot, rule_concept,
    },
    recurrence_schedule::read_date,
    subscriptions,
};
use chrono::NaiveDate;
use rusqlite::{Connection, params};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

mod calendar;
pub use calendar::calendar;

pub mod liquidity;
pub mod recurring;
pub mod savings_goal;
pub mod savings_objectives;

#[derive(Debug)]
pub enum Problem {
    Missing,
    Invalid(String),
    Fields(Map<String, Value>),
    Waiting,
    Conflict(&'static str, String, Option<Value>),
    Storage(rusqlite::Error),
}

impl Problem {
    fn conflict(code: &'static str, message: impl Into<String>) -> Self {
        Self::Conflict(code, message.into(), None)
    }
}

impl From<rusqlite::Error> for Problem {
    fn from(error: rusqlite::Error) -> Self {
        Self::Storage(error)
    }
}

pub type Result<T = Value> = std::result::Result<T, Problem>;

/// Match Python's integer input limit before applying the field's own bounds.
fn canonical_integer(value: &str) -> Option<String> {
    let integer = decimal_integer(value.trim())?;
    let digits = integer.trim_start_matches(['+', '-']);
    if digits.len() > 4300 {
        return None;
    }
    let digits = digits.trim_start_matches('0');
    Some(if digits.is_empty() {
        "0".into()
    } else if integer.starts_with('-') {
        format!("-{digits}")
    } else {
        digits.into()
    })
}

fn required_money(value: &Value) -> std::result::Result<Cents, &'static str> {
    django_money_field(Some(value))?.ok_or(REQUIRED)
}

fn field_error(errors: &mut Map<String, Value>, field: &str, message: impl Into<String>) {
    let message = Value::String(message.into());
    if let Some(Value::Array(existing)) = errors.get_mut(field) {
        existing.push(message);
    } else {
        errors.insert(field.into(), Value::Array(vec![message]));
    }
}

fn form_field<T>(
    errors: &mut Map<String, Value>,
    field: &str,
    result: std::result::Result<T, &'static str>,
) -> Option<T> {
    match result {
        Ok(value) => Some(value),
        Err(message) => {
            field_error(errors, field, message);
            None
        }
    }
}

pub fn month(
    connection: &Connection,
    start: NaiveDate,
    today: NaiveDate,
) -> rusqlite::Result<Value> {
    let _snapshot = read_snapshot(connection)?;
    let end = month_end(start);
    let month = start.format("%Y-%m").to_string();
    let metrics = dashboard_metrics(connection, Some(&month), &today.to_string())
        .map_err(|_| rusqlite::Error::InvalidQuery)?;
    let accounts = AccountSummary::list(connection, None)?;
    let categories = CategoryList::ByName.load(connection)?;
    let references = References::new(connection, &accounts, &categories)?;
    let budgets = planning_budgets(connection, &month, &references.categories)?;
    let schedule = Schedule::load(connection, &references, start, end, today)?;
    let goal = savings_goal::planned(connection, metrics.savings_goal)?;
    let (objectives, summary) = savings_objectives::list(connection, metrics.total_balance, today)?;
    let subscription_candidates = subscriptions::candidates(
        connection,
        today,
        &references.accounts,
        &references.categories,
        &schedule.active_expenses,
    )?;
    // Keep catalog order for choices. Historical rules and budgets can still refer to inactive rows.
    let active_accounts = accounts
        .iter()
        .filter(|account| account.fields.active)
        .map(|account| references.account_json(account))
        .collect::<Vec<_>>();
    let active_categories = categories
        .iter()
        .filter(|category| category.active)
        .map(category_json)
        .collect::<Vec<_>>();
    let period_status = period_status(start, end, today);
    let projection = metrics.projection.api_json();
    Ok(json!({
        "period":{"month":month,"start":start.to_string(),"end":end.to_string(),"as_of":today.to_string(),"status":period_status,"partial":period_status == "current" && today < end},
        "goal":goal,
        "savings_objectives":{"items":objectives,"summary":summary},
        "margin":{"expected_income":money(metrics.expected_income),"confirmed_expense":money(metrics.expense),"pending_recurring":money(metrics.commitments),"savings_goal":money(metrics.savings_goal),"available":money(metrics.safe_to_spend)},
        "metrics":metrics.api_metrics_json(),
        "projection":projection,
        "subscription_candidates":subscription_candidates,
        "budget_progress":metrics.budget_items_json(),
        "budgets":budgets,
        "rules":schedule.rules,
        "occurrences":schedule.occurrences,
        "accounts":active_accounts,
        "categories":active_categories
    }))
}

fn planning_budgets(
    connection: &Connection,
    month: &str,
    categories: &HashMap<i64, &CategorySummary>,
) -> rusqlite::Result<Vec<Value>> {
    let mut statement = connection.prepare(
        "SELECT id,category_id,CAST(\"limit\" AS TEXT) FROM ledger_budget WHERE month=?1 ORDER BY id",
    )?;
    statement
        .query_map([format!("{month}-01")], |row| {
            let id: i64 = row.get(0)?;
            let category_id: i64 = row.get(1)?;
            let SqlCents(amount) = row.get(2)?;
            let category = categories.get(&category_id).copied().map(category_json);
            Ok(json!({"id":id,"month":month,"category":category,"limit":money(amount)}))
        })?
        .collect()
}

fn category_json(category: &CategorySummary) -> Value {
    category.api_json(&|raw| datetime_madrid(raw).unwrap_or_else(|| raw.to_owned()))
}

struct References<'a> {
    accounts: HashMap<i64, &'a AccountSummary>,
    categories: HashMap<i64, &'a CategorySummary>,
    links: HashMap<i64, BankLink>,
}

struct Schedule {
    rules: Vec<Value>,
    occurrences: Vec<Value>,
    active_expenses: HashSet<(i64, String)>,
}

struct RuleProjection {
    id: i64,
    payload: Value,
    affects_current: bool,
    active_expense: Option<(i64, String)>,
}

const RULES: &str = "SELECT id,name,kind,CAST(amount AS TEXT) AS amount,account_id,category_id,
    frequency,day_of_month,CAST(start_date AS TEXT) AS start_date,CAST(end_date AS TEXT) AS end_date,
    notes,active FROM ledger_recurringrule";

// SQLite can store compact dates as integers. Match Django's date conversion
// before serializing a rule or merging its saved fields with an edit.
fn rule_dates(row: &rusqlite::Row<'_>) -> rusqlite::Result<(String, Option<String>)> {
    let parse = |field: &str| {
        let value: Option<String> = row.get(field)?;
        parse_django_date(value.as_deref().unwrap_or_default())
            .map_err(|_| rusqlite::Error::InvalidQuery)
    };
    let start = parse("start_date")?.ok_or(rusqlite::Error::InvalidQuery)?;
    Ok((start, parse("end_date")?))
}

impl<'a> References<'a> {
    fn new(
        db: &Connection,
        accounts: &'a [AccountSummary],
        categories: &'a [CategorySummary],
    ) -> rusqlite::Result<Self> {
        let ids = accounts
            .iter()
            .map(|account| account.id)
            .collect::<Vec<_>>();
        Ok(Self {
            accounts: accounts
                .iter()
                .map(|account| (account.id, account))
                .collect(),
            categories: categories
                .iter()
                .map(|category| (category.id, category))
                .collect(),
            links: bank_links(db, &ids, &|raw| category_api_datetime(Some(raw)))?,
        })
    }

    fn account_json(&self, account: &AccountSummary) -> Value {
        account.api_json(0, self.links.get(&account.id))
    }
}

impl Schedule {
    fn load(
        db: &Connection,
        references: &References<'_>,
        start: NaiveDate,
        end: NaiveDate,
        today: NaiveDate,
    ) -> rusqlite::Result<Self> {
        let mut rules = Vec::new();
        let mut by_id = HashMap::new();
        let mut active_expenses = HashSet::new();
        let mut stmt = db.prepare(&format!("{RULES} ORDER BY day_of_month,name,id"))?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let rule = RuleProjection::read(row, references, start, end, today)?;
            active_expenses.extend(rule.active_expense);
            by_id.insert(rule.id, (rules.len(), rule.affects_current));
            rules.push(rule.payload);
        }
        let mut stmt = db.prepare(
            "SELECT o.id, o.due_date, CAST(o.amount AS TEXT), o.rule_id
             FROM ledger_recurringoccurrence o JOIN ledger_recurringrule r ON r.id=o.rule_id
             WHERE o.status='pending' AND r.active=1 AND o.due_date BETWEEN ?1 AND ?2
             ORDER BY o.due_date, o.id",
        )?;
        let occurrences = stmt
            .query_map(params![start.to_string(), end.to_string()], |row| {
                let id: i64 = row.get(0)?;
                let due: String = row.get(1)?;
                let SqlCents(amount) = row.get(2)?;
                let rule_id: i64 = row.get(3)?;
                let &(index, current) = by_id
                    .get(&rule_id)
                    .ok_or(rusqlite::Error::QueryReturnedNoRows)?;
                let mut rule = rules[index].clone();
                // The occurrence embeds the rule as of the first day of the current month.
                rule["affects_selected_month"] = json!(current);
                Ok(json!({
                    "id": id, "due_date": due, "amount": money(amount),
                    "status": "pending", "status_display": "Pendiente", "rule": rule
                }))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(Self {
            rules,
            occurrences,
            active_expenses,
        })
    }
}

impl RuleProjection {
    fn read(
        row: &rusqlite::Row<'_>,
        references: &References<'_>,
        period_start: NaiveDate,
        period_end: NaiveDate,
        today: NaiveDate,
    ) -> rusqlite::Result<Self> {
        let id: i64 = row.get(0)?;
        let name: String = row.get(1)?;
        let kind: String = row.get(2)?;
        let SqlCents(amount) = row.get(3)?;
        let account_id: i64 = row.get(4)?;
        let category_id: i64 = row.get(5)?;
        let frequency: String = row.get(6)?;
        let day: i64 = row.get(7)?;
        let (start_raw, end_raw) = rule_dates(row)?;
        let rule_start = read_date(&start_raw)?;
        let rule_end = end_raw.as_deref().map(read_date).transpose()?;
        let notes: String = row.get(10)?;
        let active_flag: i64 = row.get(11)?;
        let active = active_flag != 0;
        let account = references
            .accounts
            .get(&account_id)
            .map(|account| references.account_json(account));
        let category = references
            .categories
            .get(&category_id)
            .copied()
            .map(category_json);
        let lifecycle = if !active {
            "paused"
        } else if rule_end.is_some_and(|date| date < today) {
            "expired"
        } else {
            "active"
        };
        let affects =
            |first, last| active && rule_start <= last && rule_end.is_none_or(|date| date >= first);
        let current = month_start(today);
        Ok(Self {
            id,
            affects_current: affects(current, current),
            active_expense: (active_flag == 1 && kind == "expense")
                .then(|| (account_id, rule_concept(&name))),
            payload: json!({
                "id":id,"name":name,"kind":kind,"amount":money(amount),"account":account,"category":category,
                "frequency":frequency,"frequency_display":if frequency=="yearly"{"Anual"}else{"Mensual"},
                "day_of_month":day,"start_date":start_raw,"end_date":end_raw.unwrap_or_default(),"notes":notes,"active":active,
                "lifecycle":lifecycle,
                "affects_selected_month":affects(period_start,period_end)
            }),
        })
    }
}

fn add_cents(left: Cents, right: Cents) -> rusqlite::Result<Cents> {
    left.checked_add(right).ok_or(rusqlite::Error::InvalidQuery)
}

/// A zero net transfer is still activity. Keep absence distinct from zero.
#[derive(Default)]
struct CashFlow {
    net: Cents,
    income: Option<Cents>,
    expense: Option<Cents>,
    transfer: Option<Cents>,
}

impl CashFlow {
    fn record(
        &mut self,
        kind: &str,
        amount: Cents,
        signed: Cents,
        transfer: bool,
    ) -> rusqlite::Result<()> {
        self.net = add_cents(self.net, signed)?;
        let (total, change) = if transfer {
            (&mut self.transfer, signed)
        } else {
            match kind {
                "income" => (&mut self.income, amount),
                "expense" => (&mut self.expense, amount),
                _ => return Ok(()),
            }
        };
        *total = Some(add_cents(total.unwrap_or_default(), change)?);
        Ok(())
    }
}

#[derive(Default)]
struct DailyFlows {
    confirmed: CashFlow,
    projected: CashFlow,
}

impl DailyFlows {
    fn closing_balance(&self, opening: Cents) -> rusqlite::Result<Cents> {
        add_cents(opening, add_cents(self.confirmed.net, self.projected.net)?)
    }
}

fn ledger_balance(connection: &Connection, before: Option<NaiveDate>) -> rusqlite::Result<Cents> {
    let mut sql = String::from(
        "SELECT 'income',CAST(opening_balance AS TEXT) FROM ledger_account WHERE active=1
         UNION ALL SELECT t.kind, CAST(t.amount AS TEXT) FROM ledger_transaction t
         JOIN ledger_account a ON a.id=t.account_id WHERE t.archived=0 AND a.active=1",
    );
    if before.is_some() {
        sql.push_str(" AND t.date < ?1");
    }
    let mut statement = connection.prepare(&sql)?;
    let mut rows = statement.query(rusqlite::params_from_iter(
        before.map(|date| date.to_string()),
    ))?;
    let mut total: Cents = 0;
    while let Some(row) = rows.next()? {
        let kind: String = row.get(0)?;
        let SqlCents(amount) = row.get(1)?;
        total = add_cents(total, signed_kind(&kind, amount)?)?;
    }
    Ok(total)
}

fn signed_kind(kind: &str, amount: Cents) -> rusqlite::Result<Cents> {
    if matches!(kind, "income" | "transfer_in") {
        Ok(amount)
    } else {
        amount.checked_neg().ok_or(rusqlite::Error::InvalidQuery)
    }
}

fn period_status(start: NaiveDate, end: NaiveDate, today: NaiveDate) -> &'static str {
    if end < today {
        "past"
    } else if start > today {
        "future"
    } else {
        "current"
    }
}
