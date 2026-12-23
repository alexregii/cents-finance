use super::Date;
use super::{StatisticsAnalysisSource, StatisticsError, money_value};
use crate::ledger::calendar::complete_date;
use crate::ledger::{
    Cents, allocate_refunds, period_totals,
    reporting::{self, Categories, CategoryFacts, Family, Report, Subcategory},
};
use rusqlite::Connection;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};

#[derive(Clone, Debug)]
pub(super) struct Summary {
    pub income: Cents,
    pub net_expense: Cents,
    pub refunds_applied: Cents,
    pub analytical_result: Cents,
    pub savings_rate_tenths: Option<i128>,
}

#[derive(Clone, Debug, Default)]
pub(super) struct DailyAmounts {
    pub income: Cents,
    pub gross_expense: Cents,
    pub refunds_applied: Cents,
}

#[derive(Clone, Debug)]
pub(super) struct ExpenseRow {
    pub transaction_id: i64,
    pub date: Date,
    pub description: String,
    pub family_id: Option<i64>,
    pub family_name: String,
    pub net_expense: Cents,
    pub gross_expense: Cents,
    pub refunds_applied: Cents,
}

#[derive(Clone, Debug)]
pub(super) struct Merchant {
    pub description: String,
    pub net_expense: Cents,
    pub transaction_count: usize,
    pub last_date: Date,
    pub months: BTreeMap<String, Cents>,
}

#[derive(Clone, Debug)]
pub(super) struct FamilyExpense {
    pub family_id: Option<i64>,
    pub family_name: String,
    pub net_expense: Cents,
    pub months: BTreeMap<String, Cents>,
}

#[derive(Clone, Debug)]
pub(super) struct FamilyIncome {
    pub family_id: Option<i64>,
    pub family_name: String,
    pub income: Cents,
}

#[derive(Clone, Debug)]
pub(super) struct Analysis {
    pub summary: Summary,
    pub by_date: BTreeMap<Date, DailyAmounts>,
    pub categories: Vec<Family>,
    pub income_categories: Option<Vec<FamilyIncome>>,
    pub expense_rows: Vec<ExpenseRow>,
    pub merchants: Vec<Merchant>,
    pub family_expenses: Vec<FamilyExpense>,
}

impl Analysis {
    pub fn between(&self, start: Date, end: Date) -> Result<Summary, StatisticsError> {
        summarize(sum_days(
            self.by_date.range(start..=end).map(|(_, day)| day),
        )?)
    }

    pub fn from_payload(payload: &Value) -> Result<Self, StatisticsError> {
        let summary_value = &payload["summary"];
        let income = money_value(&summary_value["income"])?;
        let net_expense = money_value(&summary_value["net_expense"])?;
        let refunds_applied = money_value(&summary_value["refunds_applied"])?;
        let analytical_result = money_value(&summary_value["analytical_result"])?;
        let savings_rate_tenths = if summary_value["savings_rate"].is_null() {
            None
        } else {
            Some(percent_tenths(&summary_value["savings_rate"])?)
        };

        let mut by_date = BTreeMap::new();
        if let Some(days) = payload["by_date"].as_object() {
            for (raw_date, value) in days {
                let date = complete_date(raw_date)
                    .ok_or_else(|| StatisticsError::internal("invalid analysis date"))?;
                by_date.insert(
                    date,
                    DailyAmounts {
                        income: money_value(&value["income"])?,
                        gross_expense: money_value(&value["gross_expense"])?,
                        refunds_applied: money_value(&value["refunds_applied"])?,
                    },
                );
            }
        }

        let mut categories = Vec::new();
        if let Some(rows) = payload["categories"].as_array() {
            for row in rows {
                let mut subcategories = Vec::new();
                if let Some(children) = row["subcategories"].as_array() {
                    for child in children {
                        subcategories.push(Subcategory {
                            category_id: child["category_id"].as_i64(),
                            name: child["name"].as_str().unwrap_or("").to_string(),
                            gross_expense: money_value(&child["gross_expense"])?,
                            refunds_applied: money_value(&child["refunds_applied"])?,
                            net_expense: money_value(&child["net_expense"])?,
                            percentage_tenths: percent_tenths(&child["percentage_of_family"])?,
                        });
                    }
                }
                categories.push(Family {
                    family_id: row["family_id"].as_i64(),
                    family_name: row["family_name"].as_str().unwrap_or("").to_string(),
                    color: row["color"].as_str().unwrap_or("#8e8e93").to_string(),
                    gross_expense: money_value(&row["gross_expense"])?,
                    refunds_applied: money_value(&row["refunds_applied"])?,
                    net_expense: money_value(&row["net_expense"])?,
                    percentage_tenths: percent_tenths(&row["percentage"])?,
                    subcategories,
                });
            }
        }

        let mut expense_rows = Vec::new();
        if let Some(rows) = payload["expense_rows"].as_array() {
            for row in rows {
                let date = row["date"]
                    .as_str()
                    .and_then(complete_date)
                    .unwrap_or_else(|| Date::from_ymd_opt(1, 1, 1).unwrap());
                expense_rows.push(ExpenseRow {
                    transaction_id: row["transaction_id"].as_i64().unwrap_or(0),
                    date,
                    description: row["description"].as_str().unwrap_or("").to_string(),
                    family_id: row["family_id"].as_i64(),
                    family_name: row["family_name"]
                        .as_str()
                        .unwrap_or("Sin categoría")
                        .to_string(),
                    net_expense: money_value(&row["net_expense"])?,
                    gross_expense: money_value(&row["gross_expense"])?,
                    refunds_applied: money_value(&row["refunds_applied"])?,
                });
            }
        }

        let precomputed = &payload["precomputed_expense_analysis"];
        let mut merchants = Vec::new();
        if let Some(rows) = precomputed["merchants"].as_array() {
            for row in rows {
                let mut months = BTreeMap::new();
                if let Some(values) = row["months"].as_object() {
                    for (month, value) in values {
                        months.insert(month.clone(), money_value(value)?);
                    }
                }
                merchants.push(Merchant {
                    description: row["description"].as_str().unwrap_or("").to_string(),
                    net_expense: money_value(&row["net_expense"])?,
                    transaction_count: row["transaction_count"].as_u64().unwrap_or(0) as usize,
                    last_date: row["last_date"]
                        .as_str()
                        .and_then(complete_date)
                        .unwrap_or_else(|| Date::from_ymd_opt(1, 1, 1).unwrap()),
                    months,
                });
            }
        }

        let mut family_expenses = Vec::new();
        if let Some(rows) = precomputed["families"].as_object() {
            for row in rows.values() {
                let mut months = BTreeMap::new();
                if let Some(values) = row["months"].as_object() {
                    for (month, value) in values {
                        months.insert(month.clone(), money_value(value)?);
                    }
                }
                family_expenses.push(FamilyExpense {
                    family_id: row["family_id"].as_i64(),
                    family_name: row["family_name"].as_str().unwrap_or("").to_string(),
                    net_expense: money_value(&row["net_expense"])?,
                    months,
                });
            }
        }
        Ok(Self {
            summary: Summary {
                income,
                net_expense,
                refunds_applied,
                analytical_result,
                savings_rate_tenths,
            },
            by_date,
            categories,
            income_categories: None,
            expense_rows,
            merchants,
            family_expenses,
        })
    }
}

fn summarize(amounts: DailyAmounts) -> Result<Summary, StatisticsError> {
    let totals = period_totals(
        amounts.income,
        amounts.gross_expense,
        amounts.refunds_applied,
    )
    .map_err(|error| StatisticsError::internal(error.to_string()))?;
    let savings_rate_tenths = if totals.income == 0 {
        None
    } else {
        Some(percentage_tenths(totals.analytical_result, totals.income)?)
    };
    Ok(Summary {
        income: totals.income,
        net_expense: totals.net_expense,
        refunds_applied: totals.refunds_applied,
        analytical_result: totals.analytical_result,
        savings_rate_tenths,
    })
}

pub(super) fn analyze_period(
    connection: &Connection,
    start: Date,
    end: Date,
    basis: &str,
    include_income: bool,
) -> Result<Analysis, StatisticsError> {
    let (from, to) = (start.to_string(), end.to_string());
    let (movements, linked_refunds) =
        reporting::period(connection, &from, &to, Report::Statistics)?;
    let in_period = |date: &str| from.as_str() <= date && date <= to.as_str();

    let categories = Categories::load(connection)?;
    let allowed = |id| categories.allows(id, basis);
    let mut by_date: BTreeMap<Date, DailyAmounts> = BTreeMap::new();
    let mut category_rows: BTreeMap<Option<i64>, CategoryFacts> = BTreeMap::new();
    let mut expense_rows: BTreeMap<(i64, Option<i64>), ExpenseRow> = BTreeMap::new();
    let mut period_expense_ids = BTreeSet::new();
    // Collect only contributions already admitted to the current period's income.
    let mut income_by_category = include_income.then(BTreeMap::new);
    let mut record_income = |id: Option<i64>, amount| -> Result<(), StatisticsError> {
        if let Some(rows) = &mut income_by_category {
            let income = rows.entry(id).or_default();
            *income = add(*income, amount)?;
        }
        Ok(())
    };

    for entry in movements.values() {
        let movement = &entry.movement;
        if movement.archived || !in_period(&movement.date) {
            continue;
        }
        if movement.kind == "expense" {
            let parts = movement
                .allocations
                .iter()
                .filter(|part| allowed(part.category_id))
                .collect::<Vec<_>>();
            if parts.is_empty() {
                continue;
            }
            period_expense_ids.insert(movement.id);
            let date = complete_date(&movement.date)
                .ok_or_else(|| StatisticsError::internal("invalid transaction date"))?;
            let daily = by_date.entry(date).or_default();
            for part in parts {
                daily.gross_expense = add(daily.gross_expense, part.amount)?;
                let row = category_rows
                    .entry(part.category_id)
                    .or_insert_with(|| categories.facts(part.category_id));
                row.gross_expense = add(row.gross_expense, part.amount)?;
                let expense_row = expense_rows
                    .entry((movement.id, part.category_id))
                    .or_insert_with(|| ExpenseRow {
                        transaction_id: movement.id,
                        date,
                        description: entry.description.clone(),
                        family_id: row.family_id,
                        family_name: row.family_name.clone(),
                        net_expense: 0,
                        gross_expense: 0,
                        refunds_applied: 0,
                    });
                expense_row.gross_expense = add(expense_row.gross_expense, part.amount)?;
                expense_row.net_expense = add(expense_row.net_expense, part.amount)?;
            }
        }
    }

    let allocations = allocate_refunds(&linked_refunds)
        .map_err(|error| StatisticsError::internal(error.to_string()))?;
    for allocation in &allocations {
        let expense_id = allocation.expense.id;
        let expense_date = complete_date(&allocation.expense.date)
            .ok_or_else(|| StatisticsError::internal("invalid transaction date"))?;
        let mut applied_parts = Vec::new();
        let mut applied = 0;
        if period_expense_ids.contains(&expense_id) {
            for (category_id, amount) in &allocation.category_applied {
                if allowed(*category_id) {
                    applied_parts.push((*category_id, *amount));
                    applied = add(applied, *amount)?;
                }
            }
            if applied != 0 {
                let daily = by_date.entry(expense_date).or_default();
                daily.refunds_applied = add(daily.refunds_applied, applied)?;
                for (category_id, amount) in &applied_parts {
                    if let Some(row) = category_rows.get_mut(category_id) {
                        row.refunds_applied = add(row.refunds_applied, *amount)?;
                    }
                    if let Some(row) = expense_rows.get_mut(&(expense_id, *category_id)) {
                        row.refunds_applied = add(row.refunds_applied, *amount)?;
                        row.net_expense =
                            row.net_expense.checked_sub(*amount).ok_or_else(|| {
                                StatisticsError::internal("statistics amount overflow")
                            })?;
                    }
                }
            }
        }
    }
    for (movement, (category, amount)) in
        reporting::income_parts(&movements, &allocations, &from, &to, allowed)
    {
        let date = complete_date(&movement.date)
            .ok_or_else(|| StatisticsError::internal("invalid income date"))?;
        let daily = by_date.entry(date).or_default();
        daily.income = add(daily.income, amount)?;
        record_income(category, amount)?;
    }

    let summary = summarize(sum_days(by_date.values())?)?;
    let rows = expense_rows.into_values().collect::<Vec<_>>();
    let (merchants, family_expenses) = expense_groups(&rows)?;
    let income_categories = income_by_category
        .map(|amounts| income_families(amounts, &categories))
        .transpose()?;
    let categories = reporting::family_categories(category_rows.into_values(), |id| id)
        .map_err(|error| StatisticsError::internal(error.to_string()))?;
    Ok(Analysis {
        summary,
        by_date,
        categories,
        income_categories,
        expense_rows: rows,
        merchants,
        family_expenses,
    })
}

pub(super) fn analysis_for_period(
    connection: &Connection,
    start: Date,
    end: Date,
    basis: &str,
    source: &dyn StatisticsAnalysisSource,
) -> Result<Analysis, StatisticsError> {
    report_analysis(connection, start, end, basis, source, false)
}

pub(super) fn report_analysis(
    connection: &Connection,
    start: Date,
    end: Date,
    basis: &str,
    source: &dyn StatisticsAnalysisSource,
    include_income: bool,
) -> Result<Analysis, StatisticsError> {
    if let Some(payload) =
        source.read_analysis(connection, &start.to_string(), &end.to_string(), basis)?
    {
        return Analysis::from_payload(&payload);
    }
    analyze_period(connection, start, end, basis, include_income)
}

fn income_families(
    amounts: BTreeMap<Option<i64>, Cents>,
    categories: &Categories,
) -> Result<Vec<FamilyIncome>, StatisticsError> {
    let mut families = BTreeMap::new();
    for (id, amount) in amounts {
        if amount == 0 {
            continue;
        }
        let facts = categories.facts(id);
        let row = families
            .entry(facts.family_id)
            .or_insert_with(|| FamilyIncome {
                family_id: facts.family_id,
                family_name: facts.family_name,
                income: 0,
            });
        row.income = add(row.income, amount)?;
    }
    let mut rows = families.into_values().collect::<Vec<_>>();
    rows.sort_by(|a, b| {
        b.income
            .cmp(&a.income)
            .then_with(|| a.family_name.cmp(&b.family_name))
    });
    Ok(rows)
}

fn expense_groups(
    rows: &[ExpenseRow],
) -> Result<(Vec<Merchant>, Vec<FamilyExpense>), StatisticsError> {
    let mut merchants = BTreeMap::<String, Merchant>::new();
    let mut merchant_ids = HashMap::<String, BTreeSet<i64>>::new();
    let mut families = BTreeMap::<Option<i64>, FamilyExpense>::new();
    for row in rows {
        if row.net_expense <= 0 {
            continue;
        }
        let merchant_name = reporting::merchant_name(&row.description).to_owned();
        let merchant = merchants
            .entry(merchant_name.clone())
            .or_insert_with(|| Merchant {
                description: merchant_name.clone(),
                net_expense: 0,
                transaction_count: 0,
                last_date: row.date,
                months: BTreeMap::new(),
            });
        merchant.net_expense = add(merchant.net_expense, row.net_expense)?;
        merchant.last_date = merchant.last_date.max(row.date);
        let month = row.date.format("%Y-%m").to_string();
        let month_sum = merchant.months.entry(month.clone()).or_default();
        *month_sum = add(*month_sum, row.net_expense)?;
        merchant_ids
            .entry(merchant_name)
            .or_default()
            .insert(row.transaction_id);

        let family = families
            .entry(row.family_id)
            .or_insert_with(|| FamilyExpense {
                family_id: row.family_id,
                family_name: row.family_name.clone(),
                net_expense: 0,
                months: BTreeMap::new(),
            });
        family.net_expense = add(family.net_expense, row.net_expense)?;
        let month_sum = family.months.entry(month).or_default();
        *month_sum = add(*month_sum, row.net_expense)?;
    }
    for (name, ids) in merchant_ids {
        if let Some(item) = merchants.get_mut(&name) {
            item.transaction_count = ids.len();
        }
    }
    Ok((
        merchants.into_values().collect(),
        families.into_values().collect(),
    ))
}

fn sum_days<'a>(
    mut rows: impl Iterator<Item = &'a DailyAmounts>,
) -> Result<DailyAmounts, StatisticsError> {
    rows.try_fold(DailyAmounts::default(), |mut total, row| {
        total.income = add(total.income, row.income)?;
        total.gross_expense = add(total.gross_expense, row.gross_expense)?;
        total.refunds_applied = add(total.refunds_applied, row.refunds_applied)?;
        Ok(total)
    })
}

fn add(left: Cents, right: Cents) -> Result<Cents, StatisticsError> {
    left.checked_add(right)
        .ok_or_else(|| StatisticsError::internal("statistics amount overflow"))
}

fn percent_tenths(value: &Value) -> Result<i128, StatisticsError> {
    if let Some(raw) = value.as_str() {
        let raw = raw.trim();
        let (negative, raw) = raw
            .strip_prefix('-')
            .map_or((false, raw), |value| (true, value));
        let (whole, fraction) = raw.split_once('.').unwrap_or((raw, ""));
        let whole = whole
            .parse::<i128>()
            .map_err(|_| StatisticsError::internal("invalid analysis percentage"))?;
        let mut fraction = fraction.chars().take(1).collect::<String>();
        if fraction.is_empty() {
            fraction.push('0');
        }
        let amount = whole
            .checked_mul(10)
            .and_then(|v| v.checked_add(fraction.parse::<i128>().ok()?))
            .ok_or_else(|| StatisticsError::internal("statistics percentage overflow"))?;
        return Ok(if negative { -amount } else { amount });
    }
    if let Some(number) = value.as_f64() {
        return Ok((number * 10.0).round() as i128);
    }
    Err(StatisticsError::internal("invalid analysis percentage"))
}

pub(super) fn percentage_tenths(
    numerator: Cents,
    denominator: Cents,
) -> Result<i128, StatisticsError> {
    crate::ledger::percentage_tenths(numerator, denominator)
        .map_err(|_| StatisticsError::internal("statistics percentage overflow"))
}
