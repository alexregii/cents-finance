use super::analysis::{Analysis, Summary, analysis_for_period, percentage_tenths, report_analysis};
use super::{Date, percent_text, selected_month};
use crate::ledger::calendar::{month_end, months as calendar_months};
use crate::ledger::format_cents;
use chrono::{Datelike, Months};

use super::{StatisticsAnalysisSource, StatisticsError, money_number, percent_number};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{
    cmp::Reverse,
    collections::{BTreeMap, HashMap},
};

fn partial_month(start: Date, end: Date) -> bool {
    start.day() != 1 || end != month_end(end)
}
fn day_range(start: Date, end: Date) -> impl Iterator<Item = Date> {
    start.iter_days().take_while(move |date| *date <= end)
}

impl Summary {
    fn has_activity(&self) -> bool {
        self.income != 0 || self.net_expense != 0 || self.refunds_applied != 0
    }

    fn activity(&self) -> &'static str {
        if self.has_activity() {
            "recorded"
        } else {
            "unknown"
        }
    }

    fn json(&self) -> Value {
        self.render(money_number, percent_number)
    }

    fn snapshot(&self) -> Value {
        self.render(
            |n| Value::String(format_cents(n)),
            |n| Value::String(percent_text(n)),
        )
    }

    fn render(&self, money: fn(i128) -> Value, percent: fn(i128) -> Value) -> Value {
        json!({
            "income":money(self.income),
            "net_expense":money(self.net_expense),
            "refunds_applied":money(self.refunds_applied),
            "analytical_result":money(self.analytical_result),
            "savings_rate":self.savings_rate_tenths.map(percent)
        })
    }
}

fn months(analysis: &Analysis, start: Date, end: Date) -> Result<Vec<Value>, StatisticsError> {
    let mut result = Vec::new();
    let mut previous: Option<Summary> = None;
    for month in calendar_months(start, end) {
        let from = start.max(month);
        let to = end.min(month_end(month));
        let partial = partial_month(from, to);
        let summary = analysis.between(from, to)?;
        let comparable = !partial && summary.has_activity();
        let mut row = summary.json();
        row["month"] = json!(month.format("%Y-%m").to_string());
        row["date_from"] = json!(from.to_string());
        row["date_to"] = json!(to.to_string());
        row["activity_status"] = json!(summary.activity());
        row["is_partial"] = json!(partial);
        row["is_complete"] = json!(!partial);
        row["result_change"] = Value::Null;
        row["expense_change"] = Value::Null;
        if comparable && let Some(last) = previous {
            row["result_change"] = money_number(summary.analytical_result - last.analytical_result);
            row["expense_change"] = money_number(summary.net_expense - last.net_expense);
        }
        previous = comparable.then_some(summary);
        result.push(row);
    }
    Ok(result)
}

fn category_rows(analysis: &Analysis) -> Vec<Value> {
    analysis
        .categories
        .iter()
        .map(|row| row.json(money_number, percent_number))
        .collect()
}

pub(super) fn statistics_report(
    connection: &Connection,
    start: Date,
    end: Date,
    basis: &str,
    source: &dyn StatisticsAnalysisSource,
    include_income: bool,
) -> Result<Value, StatisticsError> {
    // A cached month lacks income splits and can group legacy orphan categories
    // differently. Compare both periods and both bases using the same source.
    let source = if include_income {
        &super::MovementAnalysisSource
    } else {
        source
    };
    let current = report_analysis(connection, start, end, basis, source, include_income)?;
    let other_basis = if basis == "all" { "analytics" } else { "all" };
    let alternate = analysis_for_period(connection, start, end, other_basis, source)?;
    let days = end - start;
    let previous_end = start
        .pred_opt()
        .filter(|date| date.year() > 0)
        .ok_or_else(|| {
            StatisticsError::new("No existe un periodo anterior comparable para esas fechas.")
        })?;
    let previous_start = previous_end
        .checked_sub_signed(days)
        .filter(|date| date.year() > 0)
        .ok_or_else(|| {
            StatisticsError::new("No existe un periodo anterior comparable para esas fechas.")
        })?;
    let previous = analysis_for_period(connection, previous_start, previous_end, basis, source)?;
    let cur = &current.summary;
    let prev = &previous.summary;
    let series = months(&current, start, end)?;
    let categories = category_rows(&current);
    let mut families = BTreeMap::new();
    for family in &current.categories {
        families
            .entry(family.family_id)
            .or_insert((Some(family), None));
    }
    for family in &previous.categories {
        families
            .entry(family.family_id)
            .or_insert((None, None))
            .1
            .get_or_insert(family);
    }
    let mut changes = Vec::new();
    for (id, (now, before)) in families {
        let n = now.map_or(0, |f| f.net_expense);
        let p = before.map_or(0, |f| f.net_expense);
        if n != p {
            let name = now
                .or(before)
                .map_or("Sin categoría", |f| f.family_name.as_str());
            changes.push((id, name, n, p, n - p));
        }
    }
    changes.sort_by_key(|&(_, name, _, _, delta)| (Reverse(delta.unsigned_abs()), name));
    let mut drivers = Vec::new();
    let mut variations = Vec::with_capacity(changes.len());
    for (id, name, n, p, delta) in changes {
        let mut row = json!({"family_id":id,"family_name":name,"current_net_expense":money_number(n),"previous_net_expense":money_number(p),"change":money_number(delta)});
        if drivers.len() < 3 {
            drivers.push(row.clone());
        }
        row["percentage"] = if p == 0 {
            Value::Null
        } else {
            percent_number(percentage_tenths(delta, p.abs())?)
        };
        variations.push(row);
    }
    let prev_series = months(&previous, previous_start, previous_end)?;
    let savings_rate_change = match (
        current.summary.savings_rate_tenths,
        previous.summary.savings_rate_tenths,
    ) {
        (Some(current), Some(previous)) => percent_number(current - previous),
        _ => Value::Null,
    };
    let comparison = json!({"scope":{"date_from":previous_start.to_string(),"date_to":previous_end.to_string(),"label":format!("{} – {}",previous_start.format("%d/%m/%Y"),previous_end.format("%d/%m/%Y"))},"previous":prev.json(),"changes":{"income":change(cur.income,prev.income)?,"net_expense":change(cur.net_expense,prev.net_expense)?,"analytical_result":change(cur.analytical_result,prev.analytical_result)?,"savings_rate":{"percentage_points":savings_rate_change}},"category_drivers":drivers,"category_variations":variations,"previous_activity_status":prev.activity(),"is_comparable":series.iter().chain(prev_series.iter()).all(|v|v["activity_status"]=="recorded")});
    let (all, analytics) = if basis == "all" {
        (&current, &alternate)
    } else {
        (&alternate, &current)
    };
    let all_s = all.between(start, end)?;
    let analytics_s = analytics.between(start, end)?;
    let mut excluded = Vec::new();
    for family in &all.categories {
        let net = family.net_expense
            - analytics
                .categories
                .iter()
                .find(|x| x.family_id == family.family_id)
                .map(|x| x.net_expense)
                .unwrap_or(0);
        if net > 0 {
            excluded.push(json!({"family_id":family.family_id,"family_name":family.family_name,"net_expense":money_number(net)}));
        }
    }
    excluded.sort_by(|a, b| {
        b["net_expense"]
            .as_f64()
            .unwrap_or(0.0)
            .total_cmp(&a["net_expense"].as_f64().unwrap_or(0.0))
    });
    let reconciliation = json!({"excluded_summary":{"income":money_number(all_s.income-analytics_s.income),"net_expense":money_number(all_s.net_expense-analytics_s.net_expense),"analytical_result":money_number(all_s.analytical_result-analytics_s.analytical_result)},"excluded_categories":excluded});
    let analysis = expense_analysis(&current, &series)?;
    let quality = data_quality(connection, start, end, basis, &current)?;
    let money_map = money_map(&current);
    let mut payload = json!({"scope":{"basis":basis,"basis_label":basis_label(basis),"basis_description":if basis=="all"{"Incluye también los movimientos de categorías excluidas del análisis."}else{"Excluye los movimientos de categorías marcadas para no analizar."},"date_from":start.to_string(),"date_to":end.to_string(),"label":format!("{} – {}",start.format("%d/%m/%Y"),end.format("%d/%m/%Y")),"is_partial":partial_month(start,end)},"summary":cur.json(),"activity_status":cur.activity(),"comparison":comparison,"monthly_series":series,"categories":categories,"basis_reconciliation":reconciliation,"analysis":analysis,"data_quality":quality,"money_map":money_map});
    if let Some(families) = &current.income_categories {
        let mut rows = Vec::with_capacity(families.len());
        for family in families {
            rows.push(json!({
                "family_id": family.family_id,
                "family_name": family.family_name,
                "income": money_number(family.income),
                "percentage": percent_number(percentage_tenths(family.income, cur.income)?),
            }));
        }
        payload["income_categories"] = Value::Array(rows);
    }
    Ok(payload)
}
fn change(x: i128, y: i128) -> Result<Value, StatisticsError> {
    Ok(
        json!({"amount":money_number(x-y),"percentage":if y==0{Value::Null}else{percent_number(percentage_tenths(x-y,y.abs())?)}}),
    )
}
fn expense_analysis(a: &Analysis, series: &[Value]) -> Result<Value, StatisticsError> {
    let total = a.merchants.iter().map(|m| m.net_expense).sum::<i128>();
    let mut ranked = a
        .merchants
        .iter()
        .filter(|m| m.net_expense > 0)
        .collect::<Vec<_>>();
    ranked.sort_by_key(|m| (Reverse(m.net_expense), &m.description));
    let render = |m: &&super::analysis::Merchant| -> Result<Value, StatisticsError> {
        let typical = if m.months.is_empty() {
            json!(0)
        } else {
            median_json(m.months.values().copied().collect())
        };
        Ok(json!({
            "description":m.description, "net_expense":money_number(m.net_expense),
            "transaction_count":m.transaction_count, "last_date":m.last_date.to_string(),
            "percentage":if total==0{json!(0)}else{percent_number(percentage_tenths(m.net_expense,total)?)},
            "active_months":m.months.len(), "typical_monthly_expense":typical
        }))
    };
    let merchants = ranked
        .iter()
        .take(8)
        .map(render)
        .collect::<Result<Vec<_>, _>>()?;
    ranked.retain(|m| m.months.len() >= 3);
    ranked.sort_by_key(|m| Reverse(m.months.len()));
    let recurring = ranked
        .iter()
        .take(8)
        .map(render)
        .collect::<Result<Vec<_>, _>>()?;
    let mut families = a.family_expenses.iter().collect::<Vec<_>>();
    families.sort_by_key(|f| Reverse(f.net_expense));
    let rows = families.into_iter().take(12).map(|f| {
        let values = series.iter().map(|s| {
            let month = s["month"].as_str().unwrap_or_default();
            json!({"month":month,"net_expense":money_number(*f.months.get(month).unwrap_or(&0))})
        }).collect::<Vec<_>>();
        json!({"family_id":f.family_id,"family_name":f.family_name,"net_expense":money_number(f.net_expense),"values":values})
    }).collect::<Vec<_>>();
    Ok(
        json!({"merchants":merchants,"recurring":recurring,"category_matrix":{"months":series.iter().map(|s|json!({"month":s["month"],"is_partial":s["is_partial"],"activity_status":s["activity_status"]})).collect::<Vec<_>>(),"rows":rows}}),
    )
}
// Twice the median, in cents. An even sample can have a half-cent median.
fn median_twice(mut values: Vec<i128>) -> Option<i128> {
    values.sort_unstable();
    let middle = values.len() / 2;
    let high = values.get(middle)?;
    Some(high + values[(values.len() - 1) / 2])
}

fn median_json(values: Vec<i128>) -> Value {
    median_twice(values).map_or(Value::Null, crate::ledger::half_cents_json)
}

fn money_map(a: &Analysis) -> Value {
    let income = a.summary.income;
    let expense = a.summary.net_expense;
    let mut fs = a
        .categories
        .iter()
        .filter(|f| f.net_expense > 0)
        .collect::<Vec<_>>();
    fs.sort_by_key(|family| std::cmp::Reverse(family.net_expense));
    let tail = fs.iter().skip(8).collect::<Vec<_>>();
    let mut nodes = vec![
        json!({"id":"income","label":"Ingresos","kind":"source","value":money_number(income)}),
    ];
    let mut links = Vec::new();
    for f in fs.iter().take(8) {
        let id = f
            .family_id
            .map(|x| format!("category:{x}"))
            .unwrap_or_else(|| "category:uncategorized".into());
        nodes.push(json!({"id":id,"label":f.family_name,"kind":"category","value":money_number(f.net_expense)}));
        links.push(json!({"source":"income","target":id,"value":money_number(f.net_expense),"category_family":f.family_id,"category_families":[f.family_id]}));
    }
    if !tail.is_empty() {
        let amount = tail.iter().map(|f| f.net_expense).sum::<i128>();
        nodes.push(json!({"id":"category:other","label":"Otros","kind":"category","value":money_number(amount)}));
        links.push(json!({"source":"income","target":"category:other","value":money_number(amount),"category_family":Value::Null,"category_families":tail.iter().map(|f|f.family_id).collect::<Vec<_>>()}));
    }
    nodes.push(json!({"id":"expenses","label":"Gasto neto","kind":"destination","value":money_number(expense)}));
    for link in links.clone() {
        links.push(json!({"source":link["target"],"target":"expenses","value":link["value"],"category_family":link["category_family"],"category_families":link["category_families"]}));
    }
    let result = a.summary.analytical_result;
    if result >= 0 {
        nodes.push(json!({"id":"surplus","label":"Margen restante","kind":"surplus","value":money_number(result)}));
        links.push(json!({"source":"income","target":"surplus","value":money_number(result),"category_family":Value::Null,"category_families":[]}));
    } else {
        nodes.push(json!({"id":"deficit","label":"Déficit","kind":"deficit","value":money_number(-result)}));
        links.push(json!({"source":"deficit","target":"expenses","value":money_number(-result),"category_family":Value::Null,"category_families":[]}));
    }
    json!({"nodes":nodes,"links":links,"grouping":"Familias con gasto neto positivo."})
}
fn data_quality(
    conn: &Connection,
    start: Date,
    end: Date,
    basis: &str,
    a: &Analysis,
) -> Result<Value, StatisticsError> {
    let rows = a
        .expense_rows
        .iter()
        .filter(|r| r.family_id.is_none() && r.net_expense > 0)
        .collect::<Vec<_>>();
    let dates = rusqlite::params![start.to_string(), end.to_string()];
    let transfer: i64 = conn.query_row(
        "SELECT count(DISTINCT transfer_group) FROM ledger_transaction
         WHERE archived=0 AND kind IN ('transfer_in','transfer_out')
           AND transfer_group IS NOT NULL AND date BETWEEN ?1 AND ?2",
        dates,
        |row| row.get(0),
    )?;
    let possible: i64 = conn.query_row(
        "SELECT count(*) FROM ledger_banktransaction
         WHERE status='pending' AND possible_transfer=1 AND booking_date BETWEEN ?1 AND ?2",
        dates,
        |row| row.get(0),
    )?;
    Ok(
        json!({"uncategorized":{"count":rows.iter().map(|r|r.transaction_id).collect::<std::collections::BTreeSet<_>>().len(),"net_expense":money_number(rows.iter().map(|r|r.net_expense).sum())},"transfers_excluded":{"count":transfer},"possible_bank_transfers":{"count":possible},"basis":basis}),
    )
}

fn basis_label(basis: &str) -> &'static str {
    if basis == "all" {
        "Todas las categorías"
    } else {
        "Categorías analíticas"
    }
}

fn daily_series(
    analysis: &Analysis,
    start: Date,
    end: Date,
    render: fn(&Summary) -> Value,
) -> Result<Vec<Value>, StatisticsError> {
    day_range(start, end)
        .map(|day| {
            let mut item = render(&analysis.between(day, day)?);
            item["date"] = json!(day.to_string());
            Ok(item)
        })
        .collect()
}

/// Close only the requested month. Live comparison panels, URLs, and floats
/// do not belong in the persisted report or its digest.
pub(crate) fn month_snapshot(
    conn: &Connection,
    start: Date,
    end: Date,
    basis: &str,
) -> Result<Value, StatisticsError> {
    super::validate_statistics_range(start, end, end)?;
    let analysis = super::analysis::analyze_period(conn, start, end, basis, false)?;
    let categories = analysis
        .categories
        .iter()
        .map(|family| {
            let children = family
                .subcategories
                .iter()
                .map(|sub| {
                    json!({
                        "name":sub.name,
                        "gross_expense":format_cents(sub.gross_expense),
                        "refunds_applied":format_cents(sub.refunds_applied),
                        "net_expense":format_cents(sub.net_expense),
                    })
                })
                .collect::<Vec<_>>();
            json!({
                "family_name":family.family_name,
                "gross_expense":format_cents(family.gross_expense),
                "refunds_applied":format_cents(family.refunds_applied),
                "net_expense":format_cents(family.net_expense),
                "subcategories":children,
            })
        })
        .collect::<Vec<_>>();
    Ok(json!({
        "scope":{"month":start.format("%Y-%m").to_string(),"date_from":start.to_string(),
                 "date_to":end.to_string(),"cutoff":end.to_string(),"basis":basis,"basis_label":basis_label(basis)},
        "activity_status":analysis.summary.activity(),
        "summary":analysis.summary.snapshot(),
        "daily_series":daily_series(&analysis,start,end,Summary::snapshot)?,
        "categories":categories,
    }))
}

pub(super) fn statistics_month_report(
    conn: &Connection,
    year: i32,
    month: u32,
    active_start: Date,
    active_end: Date,
    basis: &str,
    source: &dyn StatisticsAnalysisSource,
) -> Result<Value, StatisticsError> {
    let selected = selected_month(year, month)?;
    let start = selected.max(active_start);
    let end = month_end(selected).min(active_end);
    if start > end {
        return Err(StatisticsError::new(
            "El mes no pertenece al periodo activo.",
        ));
    }
    let analysis = analysis_for_period(conn, start, end, basis, source)?;
    let daily = daily_series(&analysis, start, end, Summary::json)?;
    let categories = category_rows(&analysis);
    let insights = month_insights(conn, selected, start, end, basis, &analysis, source)?;
    Ok(
        json!({"scope":{"basis":basis,"basis_label":basis_label(basis),"basis_description":if basis=="all"{"Incluye también los movimientos de categorías excluidas del análisis."}else{"Excluye los movimientos de categorías marcadas para no analizar."},"selected_month":selected.format("%Y-%m").to_string(),"date_from":start.to_string(),"date_to":end.to_string(),"label":format!("{} – {}",start.format("%d/%m/%Y"),end.format("%d/%m/%Y")),"is_partial":partial_month(start,end)},"activity_status":analysis.summary.activity(),"summary":analysis.summary.json(),"daily_series":daily,"categories":categories,"insights":insights}),
    )
}

fn month_insights(
    conn: &Connection,
    selected: Date,
    start: Date,
    end: Date,
    basis: &str,
    current: &Analysis,
    source: &dyn StatisticsAnalysisSource,
) -> Result<Value, StatisticsError> {
    let mut histories = Vec::new();
    for back in (1..=12).rev() {
        let Some(month) = selected
            .checked_sub_months(Months::new(back))
            .filter(|date| date.year() > 0)
        else {
            continue;
        };
        if u32::from(month.num_days_in_month()) < end.day() {
            continue;
        }
        let analysis = analysis_for_period(conn, month, month_end(month), basis, source)?;
        histories.push((month, analysis));
    }
    let mut points = Vec::new();
    for date in day_range(start, end) {
        let current_summary = current.between(start, date)?;
        let mut values = [Vec::new(), Vec::new(), Vec::new()];
        for (month, history) in &histories {
            let Some(to) = month.with_day(date.day()) else {
                continue;
            };
            let from = month
                .with_day(start.day())
                .expect("selected history covers the active dates");
            let s = history.between(from, to)?;
            values[0].push(s.income);
            values[1].push(s.net_expense);
            values[2].push(s.analytical_result);
        }
        let [income, expense, result] = values.map(median_json);
        points.push(json!({"date":date.to_string(),"income":money_number(current_summary.income),"net_expense":money_number(current_summary.net_expense),"analytical_result":money_number(current_summary.analytical_result),"median_income":income,"median_net_expense":expense,"median_analytical_result":result}));
    }
    let mut samples = HashMap::<Option<i64>, Vec<i128>>::new();
    for (month, _) in &histories {
        let sample_start = month
            .with_day(start.day())
            .ok_or_else(|| StatisticsError::internal("invalid historical comparison start"))?;
        let sample_end = month
            .with_day(end.day())
            .ok_or_else(|| StatisticsError::internal("invalid historical comparison end"))?;
        let sample = analysis_for_period(conn, sample_start, sample_end, basis, source)?;
        for family in &sample.categories {
            samples
                .entry(family.family_id)
                .or_default()
                .push(family.net_expense);
        }
    }
    let mut spikes = Vec::new();
    let mut available = 0;
    for family in &current.categories {
        let values = samples.get(&family.family_id).cloned().unwrap_or_default();
        available = available.max(values.len());
        if values.len() < 3 {
            continue;
        }
        let doubled = median_twice(values).expect("at least three samples");
        if doubled <= 0 || family.net_expense * 4 < doubled * 3 {
            continue;
        }
        let change2 = family.net_expense * 2 - doubled;
        let increase = percentage_tenths(change2, doubled)?;
        spikes.push(json!({"family_id":family.family_id,"family_name":family.family_name,"current_net_expense":money_number(family.net_expense),"median_net_expense":crate::ledger::half_cents_json(doubled),"increase_percentage":percent_number(increase)}));
    }
    spikes.sort_by(|a, b| {
        b["increase_percentage"]
            .as_f64()
            .unwrap_or(0.0)
            .total_cmp(&a["increase_percentage"].as_f64().unwrap_or(0.0))
    });
    Ok(
        json!({"rhythm":{"comparison_months":histories.len(),"points":points},"spikes":{"comparison_months":histories.len(),"available_sample_months":available,"minimum_sample_size":3,"items":spikes}}),
    )
}
