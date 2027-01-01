//! Recurring charges in the last six months. Medians use quarters of a cent
//! until the presentation boundary. A split is a single charge with ordered evidence.
mod review;
use crate::json_body::digest;
use crate::{
    ledger::{
        Cents, SqlCents,
        account_summary::AccountSummary,
        calendar::{complete_date, stored_date},
        category_summary::CategorySummary,
        format_category_datetime, format_cents as money_text, money_json as money, quantize_django,
        quarter_cents_json, read_snapshot, round_div_even, rule_concept, timestamp_utc,
    },
    query::quote_plus,
};
use chrono::{DateTime, Datelike, Months, NaiveDate, Utc};
pub use review::{ReviewError, review};
use rusqlite::{Connection, Error, Row, params};
use serde_json::{Value, json};
use std::{
    cmp::Reverse,
    collections::{BTreeMap, HashMap, HashSet},
};

#[derive(Clone, Copy)]
enum View<'a> {
    Overview,
    Planning,
    Review { account: i64, concept: &'a str },
}

struct Charge {
    id: i64,
    date: NaiveDate,
    description: String,
    split: bool,
    amount: Cents,
    parts: Vec<(Option<i64>, Cents)>,
}

impl Charge {
    fn category(&self) -> Option<i64> {
        let category = self.parts[0].0?;
        self.parts
            .iter()
            .all(|(id, _)| *id == Some(category))
            .then_some(category)
    }

    fn evidence(&self) -> Value {
        let mut item = json!({
            "id": self.id, "date": self.date.to_string(), "description": self.description,
            "category_id": if self.split { None } else { self.parts[0].0 },
            "amount": money_text(self.amount),
        });
        if self.split {
            item["allocations"] = json!(
                self.parts
                    .iter()
                    .map(|(category, amount)| json!({
                        "category_id": category, "amount": money_text(*amount),
                    }))
                    .collect::<Vec<_>>()
            );
        }
        item
    }
}

type Identity = (i64, String);

fn identity_json(pairs: &[&Identity]) -> rusqlite::Result<String> {
    serde_json::to_string(pairs).map_err(|error| Error::ToSqlConversionFailure(Box::new(error)))
}

fn charges_by_identity(
    connection: &Connection,
    today: NaiveDate,
    view: View<'_>,
) -> rusqlite::Result<Vec<(Identity, Vec<Charge>)>> {
    let month = today.with_day(1).unwrap();
    let start = (month - Months::new(5)).to_string();
    let next = (month + Months::new(1)).to_string();
    // Planning can use a parent category when a split lacks one. Overview
    // treats that part as unclassified, and needs an existing category.
    let (part, category) = match view {
        View::Planning | View::Review { .. } => (
            "COALESCE(a.category_id,t.category_id)",
            "COALESCE(a.category_id,t.category_id)",
        ),
        View::Overview => (
            "CASE WHEN a.id IS NULL THEN t.category_id ELSE a.category_id END",
            "c.id",
        ),
    };
    let account_filter = match view {
        View::Review { .. } => "AND t.account_id=?3",
        _ => "",
    };
    let mut statement = connection.prepare(&format!(
        "SELECT t.id,t.account_id,t.date,t.description,a.id IS NOT NULL,
                {category}, CAST(COALESCE(a.amount,t.amount) AS TEXT)
         FROM ledger_transaction t
         LEFT JOIN ledger_transactionallocation a ON a.transaction_id=t.id
         LEFT JOIN ledger_category c ON c.id={part}
         WHERE t.archived=0 AND t.kind='expense' AND t.date>=?1 AND t.date<?2
           AND COALESCE(c.exclude_from_analytics,0)=0 {account_filter}
         ORDER BY t.date,t.id,a.position,a.id",
    ))?;
    let mut rows = match view {
        View::Review { account, .. } => statement.query(params![start, next, account])?,
        _ => statement.query(params![start, next])?,
    };
    let mut indices = HashMap::new();
    let mut groups: Vec<(Identity, Vec<Charge>)> = Vec::new();
    while let Some(row) = rows.next()? {
        let id = row.get(0)?;
        let account: i64 = row.get(1)?;
        let description: String = row.get(3)?;
        let concept = rule_concept(&description);
        // SQLite's lower() does not implement rule_concept's Unicode normalization.
        if concept.is_empty()
            || matches!(view, View::Review { concept: target, .. } if target != concept)
        {
            continue;
        }
        let identity = (account, concept);
        let index = *indices.entry(identity.clone()).or_insert_with(|| {
            groups.push((identity, Vec::new()));
            groups.len() - 1
        });
        let charges = &mut groups[index].1;
        let amount = row.get::<_, SqlCents>(6)?.0;
        let part = (row.get(5)?, amount);
        if let Some(last) = charges.last_mut()
            && last.id == id
        {
            last.amount = last.amount.checked_add(amount).ok_or(Error::InvalidQuery)?;
            last.parts.push(part);
        } else {
            let raw: String = row.get(2)?;
            let date = match view {
                View::Planning | View::Review { .. } => stored_date(&raw),
                View::Overview => NaiveDate::parse_from_str(&raw, "%Y-%m-%d").ok(),
            }
            .ok_or(Error::InvalidQuery)?;
            charges.push(Charge {
                id,
                date,
                description,
                amount,
                split: row.get(4)?,
                parts: vec![part],
            });
        }
    }
    for (_, charges) in &mut groups {
        charges.retain(|charge| charge.amount > 0);
        // Leave headroom for annual projections, medians in quarters of a cent and percentage tests.
        if charges
            .iter()
            .any(|charge| charge.amount > i128::MAX / 1000)
        {
            return Err(Error::InvalidQuery);
        }
    }
    Ok(groups)
}

struct Pattern {
    // Two levels of medians can leave a quarter of a cent.
    median: Cents,
    latest_median: Cents,
    previous_median: Cents,
    months_seen: usize,
    typical_day: i128,
    exceptional_charge: bool,
    confirmed_step: bool,
}

impl Pattern {
    fn annual_cost(&self) -> Cents {
        // Twelve months times a quarter of a cent.
        self.median * 3
    }

    fn review_amount(&self) -> ReviewAmount {
        let quarters = if self.exceptional_charge {
            self.median
        } else {
            self.latest_median
        };
        ReviewAmount(quarters * 25)
    }
}

fn categorized_pattern(charges: &[Charge], today: NaiveDate) -> Option<(i64, Pattern)> {
    Some((charges.last()?.category()?, detect(charges, today)?))
}

fn evidence_signature(charges: &[Charge]) -> String {
    let evidence = json!(charges.iter().map(Charge::evidence).collect::<Vec<_>>());
    digest(&evidence)
}

fn detect(charges: &[Charge], today: NaiveDate) -> Option<Pattern> {
    let month = today.with_day(1)?;
    let latest = charges.last()?;
    let last_month = latest.date.with_day(1)?;
    let mut months = BTreeMap::<NaiveDate, Vec<Cents>>::new();
    let mut day_sum = 0;
    for charge in charges {
        months
            .entry(charge.date.with_day(1)?)
            .or_default()
            .push(charge.amount * 4);
        day_sum += i128::from(charge.date.day());
    }
    let seen = months.len();
    let typical_day = round_even(day_sum, charges.len() as i128);
    let allowance =
        usize::from(!months.contains_key(&month) && i128::from(today.day()) <= typical_day + 7);
    if seen < 4 || seen + 1 + allowance < 6 {
        return None;
    }
    let latest_month_values = months.remove(&last_month)?;
    let latest_median = median(&latest_month_values);
    let mut previous = months
        .values()
        .map(|amounts| median(amounts))
        .collect::<Vec<_>>();
    let mut previous_median = median(&previous);
    let previous_month = *previous.last()?;
    let mut confirmed_step = false;
    if !stable(&previous, previous_median) {
        if previous.len() < 4 {
            return None;
        }
        let older = &previous[..previous.len() - 1];
        let older_median = median(older);
        if !stable(older, older_median)
            || !material_change(previous_month, older_median)
            || material_change(latest_median, previous_month)
        {
            return None;
        }
        confirmed_step = true;
        previous_median = older_median;
    }
    let exceptional_charge = latest.amount * 8 > previous_median * 3
        && latest_median * 2 > previous_median * 3
        && previous_month * 2 <= previous_median * 3;
    let stability_values = if exceptional_charge {
        &latest_month_values[..latest_month_values.len() - 1]
    } else {
        latest_month_values.as_slice()
    };
    let stability_median = median(stability_values);
    if stability_median != 0 && !stable(stability_values, stability_median) {
        return None;
    }
    previous.push(latest_median);
    Some(Pattern {
        median: median(&previous),
        latest_median,
        previous_median,
        months_seen: seen,
        typical_day,
        exceptional_charge,
        confirmed_step,
    })
}

fn median(values: &[Cents]) -> Cents {
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    let middle = sorted.len() / 2;
    match sorted.len() {
        0 => 0,
        length if length % 2 == 0 => (sorted[middle - 1] + sorted[middle]) / 2,
        _ => sorted[middle],
    }
}

fn exceeds_threshold(delta: i128, baseline: i128) -> bool {
    // All values are integral in the same unit. A change of exactly 15% is stable.
    delta > baseline * 15 / 100
}

fn material_change(amount: i128, baseline: i128) -> bool {
    exceeds_threshold((amount - baseline).abs(), baseline)
}

fn stable(values: &[Cents], center: Cents) -> bool {
    let spread = values.iter().max().unwrap() - values.iter().min().unwrap();
    !exceeds_threshold(spread, center)
}

fn round_even(amount: Cents, divisor: Cents) -> Cents {
    round_div_even(amount, divisor).expect("positive subscription divisor")
}

/// Hundredths of a cent, the precision persisted by subscription reviews.
#[derive(Clone, Copy)]
struct ReviewAmount(i128);

impl ReviewAmount {
    fn read(raw: Option<String>) -> rusqlite::Result<Option<Self>> {
        let Some(raw) = raw else {
            return Ok(None);
        };
        quantize_django(&raw, 4)
            .map(|amount| amount.map(Self))
            .map_err(|error| Error::ToSqlConversionFailure(Box::new(error)))
    }

    fn sql(self) -> String {
        crate::ledger::format_ten_thousandths(self.0)
    }
}

struct Review {
    status: String,
    amount: Option<ReviewAmount>,
    months: Option<u16>,
    next_date: Option<String>,
    periodicity: bool,
    annual_cost: Option<Cents>,
    revision: i64,
    reviewed_at: DateTime<Utc>,
    signature: String,
}

const REVIEW_FIELDS: &str =
    "status,CAST(reviewed_monthly_amount AS TEXT),reviewed_months_seen,next_review_date,
     monthly_periodicity_confirmed,CAST(confirmed_annual_cost AS TEXT),revision,reviewed_at,evidence_signature";

impl Review {
    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            status: row.get(0)?,
            amount: ReviewAmount::read(row.get(1)?)?,
            months: row.get(2)?,
            next_date: row.get(3)?,
            periodicity: row.get(4)?,
            annual_cost: row.get::<_, Option<SqlCents>>(5)?.map(|amount| amount.0),
            revision: row.get(6)?,
            reviewed_at: timestamp_utc(&row.get::<_, String>(7)?).ok_or(Error::InvalidQuery)?,
            signature: row.get(8)?,
        })
    }
}

fn review_query() -> String {
    // Keep the requested pairs on the outside of the indexed lookup, even after ANALYZE.
    format!(
        "SELECT {REVIEW_FIELDS}, r.account_id, r.normalized_description
         FROM json_each(?1) wanted CROSS JOIN ledger_subscriptionreview r
         ON r.account_id = (wanted.value ->> 0) AND r.normalized_description = (wanted.value ->> 1)"
    )
}

fn reviews_for<'a>(
    db: &Connection,
    identities: impl Iterator<Item = &'a Identity>,
) -> rusqlite::Result<HashMap<Identity, Review>> {
    let pairs = identities.collect::<Vec<_>>();
    if pairs.is_empty() {
        return Ok(HashMap::new());
    }
    db.prepare(&review_query())?
        .query_map([identity_json(&pairs)?], |row| {
            let key = (row.get("account_id")?, row.get("normalized_description")?);
            Ok((key, Review::read(row)?))
        })?
        .collect()
}

fn pending_reason(
    pattern: &Pattern,
    review: Option<&Review>,
    today: NaiveDate,
) -> Option<&'static str> {
    let Some(review) = review else {
        return Some("new");
    };
    // Historical negative baselines never exceeded a positive relative threshold.
    let price_changed = review
        .amount
        .is_none_or(|amount| amount.0 >= 0 && material_change(pattern.review_amount().0, amount.0));
    let cadence_changed = review
        .months
        .is_some_and(|seen| seen.abs_diff(pattern.months_seen as u16) >= 2);
    if price_changed || cadence_changed {
        Some("material_change")
    } else if review.status == "accepted"
        && review
            .next_date
            .as_deref()
            .and_then(complete_date)
            .is_none_or(|date| date <= today)
    {
        Some("review_due")
    } else {
        None
    }
}

// Keep different concepts with the same long prefix distinct within the rule name limit.
fn recurring_name<'a>(description: &'a str, concept: &'a str) -> std::borrow::Cow<'a, str> {
    if description.chars().count() <= 120 {
        return description.into();
    }
    if concept.chars().count() <= 120 {
        return concept.into();
    }
    let prefix = concept.chars().take(102).collect::<String>();
    format!("{prefix}… {}", &digest(&json!(concept))[..16]).into()
}

struct PlanningCandidate<'a> {
    identity: Identity,
    account: &'a AccountSummary,
    category: &'a CategorySummary,
    charges: Vec<Charge>,
    pattern: Pattern,
}

impl PlanningCandidate<'_> {
    fn rule_ids(&self, recurring: &HashMap<Identity, Vec<i64>>) -> Vec<i64> {
        let (account, concept) = &self.identity;
        let name = recurring_name(&self.charges[0].description, concept);
        let mut ids = recurring.get(&self.identity).cloned().unwrap_or_default();
        let short = rule_concept(&name);
        if short != *concept
            && let Some(other) = recurring.get(&(*account, short))
        {
            ids.extend(other);
        }
        ids
    }

    fn calendar_entry(&self, review: &Review, rule_ids: &[i64]) -> Value {
        let latest = self.charges.last().expect("a detected pattern has charges");
        let previous = round_even(self.pattern.previous_median, 4);
        // A split can contain excluded categories. Its evidence is not the full calendar amount.
        let changed = !latest.split && latest.amount != previous;
        json!({
            "rule_ids": rule_ids,
            "transaction_ids": self.charges.iter().map(|charge| charge.id.to_string()).collect::<Vec<_>>(),
            "annual_cost": money(review.annual_cost.unwrap_or_else(|| self.pattern.annual_cost())),
            "annual_cost_confirmed": review.annual_cost.is_some(),
            "changed_id": changed.then(|| latest.id.to_string()),
            "previous_median": money(previous),
        })
    }

    fn payload(
        &self,
        today: NaiveDate,
        review: Option<&Review>,
        pending_reason: Option<&str>,
        has_recurring_rule: bool,
        has_category_rule: bool,
    ) -> Value {
        let Self {
            identity: (account_id, concept),
            account,
            category,
            charges,
            pattern,
        } = self;
        let last = charges.last().expect("a detected pattern has charges");
        let status = match (review, pending_reason) {
            (Some(review), None) => &review.status,
            _ => "pending",
        };
        let reason = pending_reason.unwrap_or_default();
        let median_cents = round_even(pattern.median, 4);
        let annual = pattern.annual_cost();
        let description = &charges[0].description;
        let description_filter = quote_plus(concept);
        let name = recurring_name(description, concept);
        json!({
            "key": format!("{account_id}:{concept}"), "normalized_description": concept,
            "evidence_signature": evidence_signature(charges),
            "description": description, "median_amount": money(median_cents),
            "annual_cost": money(annual), "confirmed_annual_cost": review.and_then(|row| row.annual_cost).map(money),
            "monthly_periodicity_confirmed": review.is_some_and(|row| row.periodicity),
            "months_seen": pattern.months_seen, "typical_day": pattern.typical_day as i64,
            "last_date": last.date.to_string(), "latest_amount": money(last.amount),
            "latest_month_median": quarter_cents_json(pattern.latest_median),
            "previous_median": quarter_cents_json(pattern.previous_median),
            "exceptional_charge": pattern.exceptional_charge, "confirmed_step_change": pattern.confirmed_step,
            "review_status": status, "review_reason": reason, "reviewed_status": review.map(|row| &row.status),
            "review_revision": review.map_or(0, |row| row.revision),
            "next_review_date": review.and_then(|row| row.next_date.as_ref()),
            "reviewed_at": review.map(|row| format_category_datetime(row.reviewed_at.with_timezone(&crate::ledger::calendar::zone()))),
            "account": {"id": account.id, "name": account.fields.name},
            "category": {"id": category.id, "name": category.name, "display_name": category.display_name},
            "movements_url": format!("/?tab=transactions&account={account_id}&exact_description={description_filter}&kind=expense&analytics=included&match_subscription=1"),
            "has_recurring_rule": has_recurring_rule,
            "has_category_rule": has_category_rule,
            "category_rule_input": {
                "description": description, "kind": "expense", "category": category.id,
                "priority": 100, "match_mode": "exact", "account": account_id,
                "amount_min": money(round_even(median_cents * 85, 100)),
                "amount_max": money(round_even(median_cents * 115, 100)), "active": true,
            },
            "recurring_rule_input": {
                "name": name, "kind": "expense", "amount": money(median_cents),
                "account": account_id, "category": category.id, "frequency": "monthly",
                "day_of_month": pattern.typical_day as i64, "start_date": today.to_string(), "end_date": "",
                "notes": "Candidato detectado a partir de movimientos confirmados.", "active": true,
            },
        })
    }
}

const PLAN_LIMIT: usize = 8;

#[derive(Default)]
pub(crate) struct PlanningSubscriptions {
    pub cards: Vec<Value>,
    pub calendar: Vec<Value>,
}

pub(crate) fn candidates(
    connection: &Connection,
    today: NaiveDate,
    accounts: &HashMap<i64, &AccountSummary>,
    categories: &HashMap<i64, &CategorySummary>,
    recurring: &HashMap<Identity, Vec<i64>>,
) -> rusqlite::Result<PlanningSubscriptions> {
    let mut detected = Vec::new();
    for ((account_id, concept), charges) in charges_by_identity(connection, today, View::Planning)?
    {
        let Some(account) = accounts
            .get(&account_id)
            .filter(|account| account.fields.active)
        else {
            continue;
        };
        let Some((category_id, pattern)) = categorized_pattern(&charges, today) else {
            continue;
        };
        let Some(category) = categories
            .get(&category_id)
            .filter(|category| category.active)
        else {
            continue;
        };
        detected.push(PlanningCandidate {
            identity: (account_id, concept),
            account,
            category,
            charges,
            pattern,
        });
    }
    if detected.is_empty() {
        return Ok(PlanningSubscriptions::default());
    }
    let reviews = reviews_for(connection, detected.iter().map(|item| &item.identity))?;
    let mut calendar = Vec::new();
    let mut ranked = detected
        .into_iter()
        .map(|item| {
            let review = reviews.get(&item.identity);
            let reason = pending_reason(&item.pattern, review, today);
            // Keep accepted patterns even when newer suggestions fill the review panel.
            let ids = item.rule_ids(recurring);
            if let Some(review) = review.filter(|r| r.status == "accepted") {
                calendar.push(item.calendar_entry(review, &ids));
            }
            (item, review, reason, !ids.is_empty())
        })
        .collect::<Vec<_>>();
    // Preserve first-seen order on ties. Only the displayed rows need a signature and rule inputs.
    ranked.sort_by_key(|(item, _, reason, _)| {
        (reason.is_none(), Reverse(item.pattern.annual_cost()))
    });
    ranked.truncate(PLAN_LIMIT);
    let displayed = ranked
        .iter()
        .map(|(item, ..)| &item.identity)
        .collect::<Vec<_>>();
    let category_rules = connection
        .prepare(CATEGORY_RULES)?
        .query_map([identity_json(&displayed)?], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?
        .collect::<rusqlite::Result<HashSet<Identity>>>()?;
    let cards = ranked
        .into_iter()
        .map(|(item, review, reason, has_rule)| {
            item.payload(
                today,
                review,
                reason,
                has_rule,
                category_rules.contains(&item.identity),
            )
        })
        .collect();
    Ok(PlanningSubscriptions { cards, calendar })
}

// Indicators refer to existing rules, regardless of the charge's date, amount or match mode.
const CATEGORY_RULES: &str = "SELECT wanted.value ->> 0, r.normalized_description
     FROM json_each(?1) wanted CROSS JOIN ledger_categoryrule r
     ON r.normalized_description = (wanted.value ->> 1) AND r.kind='expense'
     WHERE r.active=1 AND (r.account_id IS NULL OR r.account_id = (wanted.value ->> 0))";

/// Inputs shared by the ranked subscription cards and price alerts. Medians
/// retain quarters of a cent through both levels of aggregation.
pub struct PendingSubscription {
    pub account_id: i64,
    pub category_id: Option<i64>,
    pub description: String,
    pub median_quarters: i128,
    pub annual_cost: Cents,
    pub months_seen: usize,
    pub typical_day: i128,
    pub latest: SubscriptionCharge,
}

pub struct SubscriptionCharge {
    pub date: NaiveDate,
    pub amount: Cents,
    pub previous_median_quarters: i128,
    pub exceptional: bool,
}

pub fn pending_subscriptions(
    connection: &Connection,
    today: NaiveDate,
) -> rusqlite::Result<Vec<PendingSubscription>> {
    let _snapshot = read_snapshot(connection)?;
    pending_in_view(connection, today, View::Overview)
}

pub(crate) fn plan_pending_count(
    connection: &Connection,
    today: NaiveDate,
    overview: &[PendingSubscription],
    active: impl Fn(i64, i64) -> bool,
) -> rusqlite::Result<usize> {
    // Only legacy splits with an inherited category can change Plan's evidence.
    let month = today.with_day(1).unwrap();
    let inherited: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_transaction t
         JOIN ledger_transactionallocation a ON a.transaction_id=t.id
         WHERE t.archived=0 AND t.kind='expense' AND t.date>=?1 AND t.date<?2
           AND t.category_id IS NOT NULL AND a.category_id IS NULL)",
        params![
            (month - Months::new(5)).to_string(),
            (month + Months::new(1)).to_string()
        ],
        |row| row.get(0),
    )?;
    let planning;
    let pending = if inherited {
        planning = pending_in_view(connection, today, View::Planning)?;
        &planning[..]
    } else {
        overview
    };
    Ok(pending
        .iter()
        .filter(|item| {
            item.category_id
                .is_some_and(|id| active(item.account_id, id))
        })
        .take(PLAN_LIMIT)
        .count())
}

fn pending_in_view(
    connection: &Connection,
    today: NaiveDate,
    view: View<'_>,
) -> rusqlite::Result<Vec<PendingSubscription>> {
    let detected = charges_by_identity(connection, today, view)?
        .into_iter()
        .filter_map(|(identity, charges)| {
            let pattern = detect(&charges, today)?;
            Some((identity, charges, pattern))
        })
        .collect::<Vec<_>>();
    let reviews = reviews_for(connection, detected.iter().map(|(identity, _, _)| identity))?;
    let mut candidates = Vec::new();
    for (identity, charges, pattern) in detected {
        if pending_reason(&pattern, reviews.get(&identity), today).is_none() {
            continue;
        }
        let first = &charges[0];
        let last = charges.last().unwrap();
        let item = PendingSubscription {
            account_id: identity.0,
            category_id: last.category(),
            description: first.description.clone(),
            median_quarters: pattern.median,
            annual_cost: pattern.annual_cost(),
            months_seen: pattern.months_seen,
            typical_day: pattern.typical_day,
            latest: SubscriptionCharge {
                date: last.date,
                amount: last.amount,
                previous_median_quarters: pattern.previous_median,
                exceptional: pattern.exceptional_charge,
            },
        };
        candidates.push(((Reverse(item.annual_cost), first.date, first.id), item));
    }
    candidates.sort_by_key(|(key, _)| *key);
    Ok(candidates.into_iter().map(|(_, item)| item).collect())
}

#[cfg(test)]
mod tests {
    use super::{CATEGORY_RULES, pending_subscriptions, review_query};
    use rusqlite::{Connection, StatementStatus};
    use serde_json::json;

    fn subscription_ledger() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Connection::open(dir.path().join("subscriptions.sqlite3")).unwrap();
        ledger_sqlite_migrations::migrate(&mut db).unwrap();
        db.execute_batch(
            "INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
             VALUES (1,'Cuenta','checking',0,1,'#eee','2026-01-01');
             INSERT INTO ledger_category(id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
             VALUES (1,'Servicios','expense','#ccc','home',1,0,1,0);"
        ).unwrap();
        (dir, db)
    }

    #[test]
    fn replayed_review_timestamps_preserve_utc_and_microseconds() {
        let (_dir, mut db) = subscription_ledger();
        let today = "2026-06-05".parse().unwrap();
        let signature = "a".repeat(64);
        db.execute(
            "INSERT INTO ledger_subscriptionreview(account_id,normalized_description,status,evidence_signature,
             reviewed_monthly_amount,reviewed_months_seen,monthly_periodicity_confirmed,reviewed_at,updated_at,revision)
             VALUES(1,'video','dismissed',?1,10,5,0,'2026-06-05 10:00:00','2026-06-05',1)",
            [&signature],
        ).unwrap();
        let decision = json!({"action":"dismiss", "account_id":1, "normalized_description":"video",
            "expected_revision":1, "evidence_signature":signature});
        for (stored, expected) in [("", ""), (".123", ".123000"), (".123456", ".123456")] {
            db.execute(
                "UPDATE ledger_subscriptionreview SET reviewed_at=?1",
                [format!("2026-06-05 10:00:00{stored}")],
            )
            .unwrap();
            let (_, response) = super::review(&mut db, &decision, today).unwrap();
            assert_eq!(
                response["review"]["reviewed_at"],
                format!("2026-06-05T10:00:00{expected}+00:00")
            );
        }
    }

    #[test]
    fn plan_links_and_recurring_rules_keep_the_full_subscription_identity() {
        let (_dir, mut db) = subscription_ledger();
        let prefix = "Á".repeat(120);
        let first = format!("{prefix}A");
        let other = format!("{prefix}B");
        for description in [&prefix, &first, &other, "Video mensual"] {
            db.execute(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5)
                 INSERT INTO ledger_transaction(kind,amount,date,description,notes,source,fingerprint,
                    archived,created_at,updated_at,account_id,category_id,allocation_revision)
                 SELECT 'expense',10,printf('2026-%02d-05',i),
                    CASE WHEN i=1 AND ?1='Video mensual' THEN 'Video  mensual' ELSE ?1 END,
                    '','manual','',0,'2026-01-01','2026-01-01',1,1,0 FROM n",
                [description],
            ).unwrap();
        }
        let today = "2026-06-05".parse().unwrap();
        let candidates = |db: &Connection| {
            crate::planning::month(db, "2026-06-01".parse().unwrap(), today).unwrap()["subscription_candidates"].take()
        };
        let initial = candidates(&db);
        let find = |items: &serde_json::Value, description: &str| {
            items
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["description"] == description)
                .unwrap()
                .clone()
        };
        let video = find(&initial, "Video  mensual");
        assert_eq!(video["months_seen"], 5);
        assert_eq!(
            video["movements_url"],
            "/?tab=transactions&account=1&exact_description=video+mensual&kind=expense&analytics=included&match_subscription=1"
        );
        let short = find(&initial, &prefix);
        assert_eq!(short["recurring_rule_input"]["name"], prefix);
        let long = find(&initial, &first);
        assert_eq!(
            long["recurring_rule_input"]["name"]
                .as_str()
                .unwrap()
                .chars()
                .count(),
            120
        );
        assert_ne!(
            long["recurring_rule_input"]["name"],
            find(&initial, &other)["recurring_rule_input"]["name"]
        );
        for row in [short, long] {
            assert_eq!(row["has_recurring_rule"], false);
            crate::planning::recurring::create(&mut db, &row["recurring_rule_input"], today)
                .unwrap();
        }
        let after = candidates(&db);
        assert_eq!(find(&after, &prefix)["has_recurring_rule"], true);
        assert_eq!(find(&after, &first)["has_recurring_rule"], true);
        assert_eq!(find(&after, &other)["has_recurring_rule"], false);

        let now = "2026-06-05T08:00:00Z".parse().unwrap();
        let dashboard =
            || crate::dashboard::bootstrap(&db, None, now, false).unwrap()["dashboard"].take();
        let panel = dashboard();
        assert_eq!(panel["subscriptions"].as_array().unwrap().len(), 3);
        assert_eq!(panel["pending_subscription_count"], 4);
        db.execute("UPDATE ledger_category SET active=0", [])
            .unwrap();
        assert_eq!(dashboard()["pending_subscription_count"], 0);
        assert_eq!(candidates(&db), json!([]));
        db.execute_batch(
            "UPDATE ledger_category SET active=1;
             INSERT INTO ledger_transactionallocation(transaction_id,amount,position,category_id)
             SELECT id,10,0,NULL FROM ledger_transaction WHERE date='2026-05-05';",
        )
        .unwrap();
        assert!(
            pending_subscriptions(&db, today)
                .unwrap()
                .iter()
                .all(|item| item.category_id.is_none())
        );
        assert_eq!(dashboard()["pending_subscription_count"], 4);
        assert_eq!(candidates(&db).as_array().unwrap().len(), 4);
    }

    #[test]
    fn sparse_review_lookups_use_the_migrated_indexes() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Connection::open(dir.path().join("lookup.sqlite3")).unwrap();
        ledger_sqlite_migrations::migrate(&mut db).unwrap();
        db.execute_batch(
            "INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
             VALUES (1,'Uno','checking',0,1,'#eee','2026-01-01'),(2,'Dos','checking',0,1,'#fff','2026-01-01');
             INSERT INTO ledger_category(id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
             VALUES (1,'Servicios','expense','#ccc','home',1,0,1,0);
             WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<8192)
             INSERT INTO ledger_subscriptionreview
                (account_id, normalized_description, status, evidence_signature, reviewed_monthly_amount,
                 reviewed_months_seen,monthly_periodicity_confirmed,reviewed_at,updated_at,revision)
             SELECT 1+i%2, 'service-'||i,'dismissed','',10.50,5,0,'2026-01-01 00:00:00','2026-01-01',1 FROM n;
             INSERT INTO ledger_categoryrule
                (description,normalized_description,kind,active,created_at,updated_at,category_id,
                 priority,match_mode,last_test_result,application_count)
             SELECT normalized_description,normalized_description,'expense',1,'2026-01-01','2026-01-01',1,
                    100,'exact','{}',0 FROM ledger_subscriptionreview;",
        ).unwrap();
        let keys = json!([(1, "service-2"), (2, "service-8191"), (1, "absent")]).to_string();
        let query = review_query();
        for analyze in [false, true] {
            if analyze {
                db.execute_batch("ANALYZE").unwrap();
            }
            for sql in [query.as_str(), CATEGORY_RULES] {
                let mut statement = db.prepare(sql).unwrap();
                let matches = statement
                    .query_map([&keys], |_| Ok(1_usize))
                    .unwrap()
                    .sum::<rusqlite::Result<usize>>()
                    .unwrap();
                assert_eq!(matches, 2);
                assert_eq!(statement.get_status(StatementStatus::FullscanStep), 0);
                assert_eq!(statement.get_status(StatementStatus::AutoIndex), 0);
                // Even a seek by account alone would walk 4,096 unrelated reviews.
                assert!(statement.get_status(StatementStatus::VmStep) < 8192);
            }
        }
    }

    #[test]
    fn detects_real_monthly_rows_and_respects_review_state_without_fabrication() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE ledger_category (id INTEGER PRIMARY KEY, exclude_from_analytics INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE ledger_transaction (
                     id INTEGER PRIMARY KEY, kind TEXT NOT NULL, amount NUMERIC NOT NULL,
                     category_id INTEGER, allocation_revision INTEGER NOT NULL DEFAULT 0,
                     updated_at TEXT NOT NULL DEFAULT '', date TEXT NOT NULL,
                     refund_for_id INTEGER, archived INTEGER NOT NULL DEFAULT 0,
                     account_id INTEGER NOT NULL, description TEXT NOT NULL
                 );
                 CREATE TABLE ledger_transactionallocation (
                     id INTEGER PRIMARY KEY, category_id INTEGER, amount NUMERIC NOT NULL,
                     position INTEGER NOT NULL, transaction_id INTEGER NOT NULL
                 );
                 CREATE TABLE ledger_subscriptionreview (
                     account_id INTEGER NOT NULL, normalized_description TEXT NOT NULL,
                     status TEXT NOT NULL, reviewed_monthly_amount NUMERIC,
                     reviewed_months_seen INTEGER, next_review_date TEXT,
                     monthly_periodicity_confirmed INTEGER DEFAULT 0, confirmed_annual_cost NUMERIC,
                     revision INTEGER DEFAULT 1, reviewed_at TEXT DEFAULT '2026-06-01 12:00:00',
                     evidence_signature TEXT DEFAULT ''
                 );
                 INSERT INTO ledger_transaction (id,kind,amount,date,account_id,description) VALUES
                     (1,'expense',10.00,'2026-02-05',1,'  Video   mensual '),
                     (2,'expense',10.00,'2026-03-05',1,'  Video   mensual '),
                     (3,'expense',10.00,'2026-04-05',1,'  Video   mensual '),
                     (4,'expense',10.00,'2026-05-05',1,'  Video   mensual ');",
            )
            .unwrap();
        let today = "2026-06-10".parse().unwrap();
        let pending = || pending_subscriptions(&connection, today).unwrap();
        let detected = pending();
        assert_eq!(detected.len(), 1);
        assert_eq!(detected[0].description, "  Video   mensual ");
        assert_eq!(detected[0].median_quarters, 4000);
        assert_eq!(detected[0].months_seen, 4);

        connection
            .execute(
                "INSERT INTO ledger_subscriptionreview
                 (account_id, normalized_description, status, reviewed_monthly_amount, reviewed_months_seen)
                 VALUES (1, 'video mensual', 'dismissed', 10.00, 4)",
                [],
            )
            .unwrap();
        let dismissed = pending();
        assert!(dismissed.is_empty());

        connection
            .execute_batch(
                "DELETE FROM ledger_subscriptionreview;
                 DELETE FROM ledger_transaction;
                 INSERT INTO ledger_category(id) VALUES(3),(6);
                 WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<11)
                 INSERT INTO ledger_transaction(id,kind,amount,date,description,account_id,category_id)
                 SELECT 100+i,'expense',10+(i%2)*0.01,
                        printf('2026-%02d-%02d',1+i/2,6+i%2),'Mi servicio',1,3 FROM n;
                 INSERT INTO ledger_transactionallocation(id,amount,position,category_id,transaction_id) VALUES
                    (1,5,0,3,111),(2,5.01,1,6,111);",
            )
            .unwrap();
        let detected = pending();
        assert_eq!(detected.len(), 1);
        assert_eq!(detected[0].median_quarters, 4002);
        assert_eq!(detected[0].annual_cost, 12006);
        assert_eq!(detected[0].typical_day, 6);
        assert_eq!(detected[0].category_id, None);
        // Planning stores the median of two charges, which can include a half cent.
        connection.execute(
            "INSERT INTO ledger_subscriptionreview
             (account_id, normalized_description, status, reviewed_monthly_amount, reviewed_months_seen)
             VALUES (1, 'mi servicio', 'dismissed', 10.005, 6)",
            [],
        ).unwrap();
        assert!(pending().is_empty());
        connection.execute(
            "UPDATE ledger_subscriptionreview SET status='accepted',next_review_date='2026-06-10'", [],
        ).unwrap();
        assert_eq!(pending().len(), 1);

        connection
            .execute_batch("DELETE FROM ledger_subscriptionreview; DELETE FROM ledger_transaction;")
            .unwrap();
        let empty = pending();
        assert!(empty.is_empty());
    }
}
