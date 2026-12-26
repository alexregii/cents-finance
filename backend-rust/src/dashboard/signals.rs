//! Attention rules and their links to the transaction list.
use super::reporting::subscription_filters;
use super::{
    DashboardError,
    reporting::{self, Movement},
};
use crate::dashboard_metrics::{
    CategoryTotal, CategoryWatchlistItem, DashboardMetricsError, Overview, median_half_cents,
};
use crate::ledger::rule_concept;
use crate::ledger::{Cents, calendar::month_start, money_json, round_div_even};
use crate::ledger::{half_cents_json, quarter_cents_json};
use crate::query::quote_plus;
use crate::subscriptions::{PendingSubscription, SubscriptionCharge};
use chrono::{Datelike, Months, NaiveDate};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};

enum Signal<'a> {
    Category(&'a CategoryWatchlistItem),
    Unusual {
        movement: Movement,
        baseline_half_cents: i128,
        difference_half_cents: i128,
    },
    Subscription {
        candidate: &'a PendingSubscription,
        difference_quarter_cents: i128,
    },
    MissingIncome {
        description: String,
        day: i128,
    },
    Generic(&'a CategoryTotal),
}

pub(super) fn attention_signals(
    connection: &Connection,
    today: NaiveDate,
    overview: &Overview,
    subscriptions: &[PendingSubscription],
) -> Result<Vec<Value>, DashboardError> {
    let metrics = &overview.metrics;
    let mut signals: Vec<_> = metrics
        .projection
        .category_watchlist
        .iter()
        .map(Signal::Category)
        .collect();
    let (unusual, missing) = movement_signals(connection, today)?;
    signals.extend(unusual);
    let month = month_start(today);
    for candidate in subscriptions {
        if let Some(difference_quarter_cents) = price_increase(&candidate.latest, month) {
            signals.push(Signal::Subscription {
                candidate,
                difference_quarter_cents,
            });
        }
    }
    signals.extend(missing);
    if metrics.expense > 0
        && let Some(other) = overview
            .current
            .iter()
            .find(|row| row.label.eq_ignore_ascii_case("otros gastos"))
        && other.amount > metrics.expense / 5
    {
        signals.push(Signal::Generic(other));
    }
    // A stable sort preserves Django's rule order on a tie. Delay URL and
    // display formatting until we know which five items will be returned.
    let mut ranked = signals
        .into_iter()
        .map(|signal| Ok((signal.rank(today.day())?, signal)))
        .collect::<Result<Vec<_>, DashboardError>>()?;
    ranked.sort_by_key(|(score, _)| Reverse(*score));
    Ok(ranked
        .into_iter()
        .take(5)
        .map(|(_, item)| item.api_json())
        .collect())
}

fn price_increase(charge: &SubscriptionCharge, month: NaiveDate) -> Option<i128> {
    let previous = charge.previous_median_quarters;
    if charge.exceptional || charge.date < month || previous <= 0 {
        return None;
    }
    let increase = charge.amount * 4 - previous;
    (increase >= 200 * 4 && increase > previous / 10).then_some(increase)
}

#[derive(Default)]
struct Income {
    first: (NaiveDate, i64),
    description: String,
    months: HashSet<NaiveDate>,
    day_sum: i128,
    count: i128,
}

fn movement_signals(
    db: &Connection,
    today: NaiveDate,
) -> Result<(Option<Signal<'static>>, Vec<Signal<'static>>), DashboardError> {
    let month = month_start(today);
    let mut current = Vec::new();
    let mut descriptions = HashSet::new();
    reporting::movements(db, Some(month), month + Months::new(1), None, |row| {
        if !row.is_refund {
            descriptions.insert(row.description.to_lowercase());
            current.push(row);
        }
    })?;

    let mut indices = HashMap::new();
    let mut incomes = Vec::<Income>::new();
    let mut record_income = |row: &Movement| {
        let concept = rule_concept(&row.description);
        let index = *indices.entry(concept).or_insert_with(|| {
            incomes.push(Income {
                first: (row.date, row.id),
                description: row.description.clone(),
                ..Income::default()
            });
            incomes.len() - 1
        });
        let income = &mut incomes[index];
        if (row.date, row.id) < income.first {
            income.first = (row.date, row.id);
            income.description.clone_from(&row.description);
        }
        income.months.insert(month_start(row.date));
        income.day_sum += i128::from(row.date.day());
        income.count += 1;
    };
    let income_start = month - Months::new(5);
    let mut history: HashMap<_, Vec<Cents>> = HashMap::new();
    reporting::signal_history(db, month, income_start, &descriptions, |row| {
        if row.kind == "income" && row.date >= income_start {
            record_income(&row);
        }
        // A recent income can also be present solely because of the six-month window.
        let description = row.description.to_lowercase();
        if descriptions.contains(&description) {
            history
                .entry((row.kind, description))
                .or_default()
                .push(row.amount);
        }
    })?;
    for row in current.iter().filter(|row| row.kind == "income") {
        record_income(row);
    }
    // Match the first booking's spelling and rule order, including backdated imports.
    incomes.sort_unstable_by_key(|item| item.first);
    let mut missing = Vec::new();
    for income in incomes {
        if income.months.len() < 4 || income.months.contains(&month) {
            continue;
        }
        let day =
            round_div_even(income.day_sum, income.count).map_err(DashboardMetricsError::from)?;
        if i128::from(today.day()) > day + 7 {
            missing.push(Signal::MissingIncome {
                description: income.description,
                day,
            });
        }
    }

    let medians = history
        .into_iter()
        .filter(|(_, amounts)| amounts.len() >= 5)
        .map(|(key, mut amounts)| Ok((key, median_half_cents(&mut amounts)?)))
        .collect::<Result<HashMap<_, _>, DashboardMetricsError>>()?;
    if medians.is_empty() {
        return Ok((None, missing));
    }
    current.sort_unstable_by_key(|row| Reverse((row.amount, row.date, row.id)));
    for row in current {
        let Some(&baseline) = medians.get(&(row.kind.clone(), row.description.to_lowercase()))
        else {
            continue;
        };
        let twice_amount = row
            .amount
            .checked_mul(2)
            .ok_or(DashboardMetricsError::Overflow)?;
        let difference = twice_amount - baseline;
        // Both thresholds are inclusive: 1.75 times the median and 25 euros higher.
        if difference >= 5_000 && difference >= baseline - baseline / 4 {
            return Ok((
                Some(Signal::Unusual {
                    movement: row,
                    baseline_half_cents: baseline,
                    difference_half_cents: difference,
                }),
                missing,
            ));
        }
    }
    Ok((None, missing))
}

impl Signal<'_> {
    /// Financial scores share a denominator of four times the elapsed days
    /// in cents. The missing-income notification has a fixed score of 60 euros.
    fn rank(&self, day: u32) -> Result<i128, DashboardError> {
        let day = i128::from(day);
        let (amount, scale) = match self {
            Self::Category(item) => (item.difference_numerator_half_cents, 2),
            Self::Unusual {
                difference_half_cents,
                ..
            } => (*difference_half_cents, 2 * day),
            Self::Subscription {
                difference_quarter_cents,
                ..
            } => (*difference_quarter_cents, day),
            Self::MissingIncome { .. } => (6000, 4 * day),
            Self::Generic(other) => (other.amount, 4 * day),
        };
        Ok(amount
            .checked_mul(scale)
            .ok_or(DashboardMetricsError::Overflow)?)
    }

    fn api_json(self) -> Value {
        let mut payload = match self {
            Self::Category(item) => {
                let item = item.api_json();
                json!({
                    "title": "Subida por categoría", "label": item["label"],
                    "value": item["difference"], "severity": item["difference"],
                    "detail": {"kind":"projection_vs_median","projected":item["projected"],"baseline":item["baseline"]},
                    "filters": item["filters"],
                })
            }
            Self::Unusual {
                movement,
                baseline_half_cents,
                difference_half_cents,
            } => json!({
                "title":"Movimiento inusual", "label":movement.description,
                "value":money_json(movement.amount), "severity":half_cents_json(difference_half_cents),
                "detail":{"kind":"above_historical_median","baseline":half_cents_json(baseline_half_cents)},
                "filters":{"description":movement.description,"kind":movement.kind,"analytics":"included"},
            }),
            Self::Subscription {
                candidate,
                difference_quarter_cents,
            } => json!({
                "title":"Suscripción encarecida", "label":candidate.description,
                "value":money_json(candidate.latest.amount), "severity":quarter_cents_json(difference_quarter_cents),
                "detail":{"kind":"previous_median", "baseline":quarter_cents_json(candidate.latest.previous_median_quarters),
                    "latest_amount":money_json(candidate.latest.amount), "date":candidate.latest.date},
                "filters":subscription_filters(candidate),
            }),
            Self::MissingIncome { description, day } => json!({
                "title":"Cobro recurrente ausente", "label":description, "severity":60,
                "value":format!("Día habitual {day}"),
                "detail":{"kind":"text","text":"Solía aparecer de forma recurrente y este mes aún no ha entrado."},
                "filters":{"description":description,"kind":"income","analytics":"included"},
            }),
            Self::Generic(other) => json!({
                "title":"Categoría demasiado genérica", "label":"Otros gastos",
                "value":money_json(other.amount),"severity":money_json(other.amount),
                "detail":{"kind":"text","text":"Concentra más del 20% de tu gasto del mes. Merece recategorización."},
                "filters":{"category":other.category_id,"kind":"expense","analytics":"included"},
            }),
        };
        payload["value_kind"] = if payload["value"].is_string() {
            "text"
        } else {
            "money"
        }
        .into();
        payload["url"] = transaction_url(&payload["filters"]).into();
        payload
    }
}

fn transaction_url(filters: &Value) -> String {
    let mut url = "/?tab=transactions".to_owned();
    for key in [
        "account",
        "category",
        "category_family",
        "description",
        "kind",
        "analytics",
    ] {
        let value = &filters[key];
        if !value.is_null() && !value.as_str().is_some_and(str::is_empty) {
            url.push('&');
            url.push_str(key);
            url.push('=');
            url.push_str(&value.as_str().map_or_else(|| value.to_string(), quote_plus));
        }
    }
    url
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subscription_price_uses_strict_ten_percent_and_inclusive_two_euros() {
        let start = "2024-06-01".parse().unwrap();
        let mut charge = SubscriptionCharge {
            date: start,
            amount: 2200,
            previous_median_quarters: 8000,
            exceptional: false,
        };
        assert_eq!(price_increase(&charge, start), None);
        charge.amount = 2201;
        assert_eq!(price_increase(&charge, start), Some(804));
        charge.previous_median_quarters = 4001;
        charge.amount = 1200;
        assert_eq!(price_increase(&charge, start), None);
        charge.previous_median_quarters = 4000;
        assert_eq!(price_increase(&charge, start), Some(800));
        charge.exceptional = true;
        assert_eq!(price_increase(&charge, start), None);
        charge.exceptional = false;
        charge.date = start.pred_opt().unwrap();
        assert_eq!(price_increase(&charge, start), None);
    }

    #[test]
    fn links_keep_filter_order_skip_blank_values_and_use_form_encoding() {
        let filters = json!({"analytics":"included","kind":"expense","category":null,
            "account":3,"description":"té + pan & café/*~","extra":5});
        assert_eq!(
            transaction_url(&filters),
            "/?tab=transactions&account=3&description=t%C3%A9+%2B+pan+%26+caf%C3%A9%2F%2A~&kind=expense&analytics=included"
        );
        assert_eq!(
            transaction_url(&json!({"description":"","category":42})),
            "/?tab=transactions&category=42"
        );
    }

    #[test]
    fn watchlist_and_signal_link_to_uncategorized_expenses_only() {
        let item = CategoryWatchlistItem {
            category_id: None,
            label: "Sin categoría".into(),
            projected_numerator_cents: 6000 * 30,
            projected_denominator_days: 15,
            baseline_half_cents: 2000,
            difference_numerator_half_cents: 22000 * 15,
            difference_denominator_days: 15,
        };
        let signal = Signal::Category(&item).api_json();
        assert_eq!(
            item.api_json()["filters"],
            json!({"category_family":"uncategorized","kind":"expense","analytics":"included"})
        );
        assert_eq!(signal["filters"], item.api_json()["filters"]);
        assert_eq!(
            signal["url"],
            "/?tab=transactions&category_family=uncategorized&kind=expense&analytics=included"
        );
    }

    fn movements_db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE ledger_transaction (
                id INTEGER PRIMARY KEY, date TEXT, kind TEXT, description TEXT, amount TEXT,
                category_id INTEGER, archived INTEGER DEFAULT 0, refund_for_id INTEGER
             );
             CREATE TABLE ledger_transactionallocation (
                id INTEGER PRIMARY KEY, transaction_id INTEGER, amount TEXT, category_id INTEGER, position INTEGER
             );
             CREATE TABLE ledger_category(id INTEGER PRIMARY KEY, exclude_from_analytics INTEGER);
             INSERT INTO ledger_category VALUES(1,0),(2,1);"
        ).unwrap();
        db
    }

    #[test]
    fn unusual_charges_use_only_included_parts_and_relevant_history_at_half_cent_precision() {
        let db = movements_db();
        db.execute_batch(
            "INSERT INTO ledger_transaction(id,date,kind,description,amount,category_id) VALUES
              (1,'2020-01-03','expense','TEATRO','39',1),
              (2,'2020-02-03','expense','Teatro','40',1),
              (3,'2020-03-03','expense','Teatro','40',1),
              (4,'2020-04-03','expense','Teatro','40.01',1),
              (5,'2020-05-03','expense','Teatro','41',1),
              (6,'2020-06-03','expense','Teatro','42',1),
              (7,'2020-07-03','expense','Otra cosa','unreadable',1),
              (8,'2024-06-30','expense','Teatro','100',NULL);
             INSERT INTO ledger_transactionallocation VALUES (1,8,'70',1,0),(2,8,'30',2,1);",
        )
        .unwrap();
        let today = NaiveDate::from_ymd_opt(2024, 6, 9).unwrap();
        let (unusual, _) = movement_signals(&db, today).unwrap();
        assert!(unusual.is_none());
        db.execute_batch("UPDATE ledger_transactionallocation SET amount=CASE id WHEN 1 THEN '70.01' ELSE '29.99' END;").unwrap();
        let (unusual, _) = movement_signals(&db, today).unwrap();
        let signal = unusual.unwrap().api_json();
        assert_eq!(signal["value"], json!(70.01));
        assert_eq!(signal["detail"]["baseline"], json!(40.005));
        assert_eq!(signal["severity"], json!(30.005));
        db.execute_batch("UPDATE ledger_transaction SET archived=1 WHERE id IN (1,2);")
            .unwrap();
        assert!(movement_signals(&db, today).unwrap().0.is_none());
    }

    #[test]
    fn missing_income_requires_four_months_and_more_than_seven_days_after_the_rounded_mean() {
        let db = movements_db();
        db.execute_batch(
            "INSERT INTO ledger_transaction(date,kind,description,amount,category_id,refund_for_id) VALUES
              ('2023-12-01','income','Nómina','unreadable',1,NULL),
              ('2024-02-03','income','NÓMINA','8',1,NULL),
              ('2024-01-02','income','Nómina','8',1,NULL),
              ('2024-03-02','income','nómina','8',1,NULL),
              ('2024-04-03','income','Nómina','8',1,NULL),
              ('2024-06-03','income','Nómina','8',1,1),
              ('2024-06-04','income','Nómina','8',2,NULL);"
        ).unwrap();
        let missing = |day| {
            movement_signals(&db, NaiveDate::from_ymd_opt(2024, 6, day).unwrap())
                .unwrap()
                .1
        };
        db.execute_batch(
            "UPDATE ledger_transaction SET date='2024-03-03' WHERE date='2024-04-03';",
        )
        .unwrap();
        assert!(missing(10).is_empty());
        db.execute_batch(
            "UPDATE ledger_transaction SET date='2024-04-03' WHERE date='2024-03-03';",
        )
        .unwrap();
        assert!(missing(9).is_empty());
        let alerts = missing(10);
        assert_eq!(alerts.len(), 1);
        let signal = alerts.into_iter().next().unwrap().api_json();
        assert_eq!(signal["label"], "Nómina");
        assert_eq!(signal["value"], "Día habitual 2");
        assert_eq!(signal["value_kind"], "text");
        // An income concept normalizes whitespace. The raw description in December
        // is not part of this month's separate, exact-description unusual history.
        db.execute_batch(
            "INSERT INTO ledger_transaction(date,kind,description,amount,category_id)
             VALUES('2024-06-20','income','  Nómina  ','8',1);",
        )
        .unwrap();
        assert!(missing(10).is_empty());
    }

    #[test]
    fn unusual_charges_ignore_unicode_case_but_keep_accents() {
        let db = movements_db();
        db.execute_batch(
            "INSERT INTO ledger_transaction(id,date,kind,description,amount,category_id) VALUES
              (1,'2020-01-03','expense','CAFÉ','40',1),
              (2,'2020-02-03','expense','CAFÉ','40',1),
              (3,'2020-03-03','expense','cafÉ','40',1),
              (4,'2020-04-03','expense','CAFÉ','40',1),
              (5,'2020-05-03','expense','CAFÉ','40',1),
              (6,'2024-06-10','expense','CAFÉ','70',1);",
        )
        .unwrap();
        let today = NaiveDate::from_ymd_opt(2024, 6, 15).unwrap();
        let (unusual, _) = movement_signals(&db, today).unwrap();
        let signal = unusual
            .expect("uppercase non-ASCII description should trigger alert")
            .api_json();
        assert_eq!(signal["title"], "Movimiento inusual");
        assert_eq!(signal["label"], "CAFÉ");
        assert_eq!(signal["value"], json!(70.0));
        assert_eq!(signal["detail"]["baseline"], json!(40.0));

        db.execute(
            "UPDATE ledger_transaction SET description='café' WHERE id < 6",
            [],
        )
        .unwrap();
        assert!(movement_signals(&db, today).unwrap().0.is_some());
        db.execute(
            "UPDATE ledger_transaction SET description='café' WHERE id=6",
            [],
        )
        .unwrap();
        db.execute(
            "UPDATE ledger_transaction SET description='CAFÉ' WHERE id=1",
            [],
        )
        .unwrap();
        assert!(movement_signals(&db, today).unwrap().0.is_some());

        // Losing the accent must leave only four matching observations.
        db.execute(
            "UPDATE ledger_transaction SET description='cafe' WHERE id=1",
            [],
        )
        .unwrap();
        assert!(movement_signals(&db, today).unwrap().0.is_none());
    }
}
