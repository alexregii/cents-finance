//! A daily close is trustworthy only if every observed movement can be placed
//! on one unambiguous path of balances, regardless of provider order.

use super::money::{MAX_CENTS, cents, format_cents};
use chrono::NaiveDate;
use serde_json::{Map, Value};
use std::collections::HashMap;

#[derive(Debug, PartialEq, Eq)]
pub(super) struct BalanceEntry {
    pub(super) day: NaiveDate,
    pub(super) reference: String,
    pub(super) signed_cents: i128,
    pub(super) after_cents: Option<i128>,
}

pub(super) fn update_daily_closes(
    previous: &Value,
    entries: &[BalanceEntry],
    date_from: NaiveDate,
    before: NaiveDate,
) -> Value {
    let earliest = before
        .checked_sub_days(chrono::Days::new(90))
        .unwrap_or(NaiveDate::MIN);
    let mut closes = Map::new();
    if let Some(previous) = previous.as_object() {
        for (day_text, value) in previous {
            let Ok(day) = NaiveDate::parse_from_str(day_text, "%Y-%m-%d") else {
                continue;
            };
            let amount = match value {
                Value::String(text) => cents(text),
                Value::Number(number) => cents(&number.to_string()),
                _ => None,
            };
            let Some(amount) = amount else { continue };
            if day.to_string() == *day_text
                && amount.abs() <= MAX_CENTS
                && day >= earliest
                && day < date_from
            {
                closes.insert(day_text.clone(), Value::String(format_cents(amount)));
            }
        }
    }
    let from = date_from.max(earliest);
    let mut by_day: HashMap<NaiveDate, Vec<&BalanceEntry>> = HashMap::new();
    let mut references: HashMap<&str, &BalanceEntry> = HashMap::new();
    for entry in entries {
        if let Some(old) = references.insert(&entry.reference, entry) {
            if old != entry {
                return Value::Object(Map::new());
            }
            continue;
        }
        if entry.day >= from && entry.day < before {
            by_day.entry(entry.day).or_default().push(entry);
        }
    }
    for (day, movements) in by_day {
        if let Some(close) = unique_daily_close(&movements) {
            closes.insert(day.to_string(), Value::String(format_cents(close)));
        }
    }
    Value::Object(closes)
}

fn unique_daily_close(movements: &[&BalanceEntry]) -> Option<i128> {
    let mut edges: HashMap<i128, Vec<i128>> = HashMap::new();
    let mut degree: HashMap<i128, i64> = HashMap::new();
    for entry in movements {
        let after = entry.after_cents?;
        let before = after.checked_sub(entry.signed_cents)?;
        edges.entry(before).or_default().push(after);
        *degree.entry(before).or_default() += 1;
        *degree.entry(after).or_default() -= 1;
    }
    // Each edge adds +1 and -1. A unique start therefore implies one end.
    let mut start = None;
    for (node, excess) in degree {
        match excess {
            1 if start.is_none() => start = Some(node),
            0 | -1 => {}
            _ => return None,
        }
    }
    let start = start?;
    for choices in edges.values_mut() {
        choices.sort_unstable();
    }
    let high = balance_trail(edges.clone(), start);
    for choices in edges.values_mut() {
        choices.reverse();
    }
    if high.len() != movements.len() + 1 || high != balance_trail(edges, start) {
        return None;
    }
    high.last().copied()
}

fn balance_trail(mut edges: HashMap<i128, Vec<i128>>, start: i128) -> Vec<i128> {
    let mut active = vec![start];
    let mut trail = Vec::new();
    while let Some(node) = active.pop() {
        if let Some(after) = edges.get_mut(&node).and_then(Vec::pop) {
            active.extend([node, after]);
        } else {
            trail.push(node);
        }
    }
    trail.reverse();
    trail
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn close_agrees_with_enumerating_every_short_balance_path() {
        // Independent of the graph algorithm: group possible histories by the
        // multiset of receipts they would produce, even with repeated edges.
        let digits = |mut code: usize, n: u32, base| {
            (0..n)
                .map(|_| {
                    let i = code % base;
                    code /= base;
                    i
                })
                .collect::<Vec<_>>()
        };
        let edges = [(-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0)];
        for n in 1..=5 {
            let mut paths = HashMap::new();
            for code in 0..3usize.pow(n + 1) {
                let path = digits(code, n + 1, 3);
                let mut receipts: Vec<_> = path
                    .windows(2)
                    .map(|w| (w[0] as i128 - 1, w[1] as i128 - 1))
                    .collect();
                if receipts.iter().any(|(a, b)| a == b) {
                    continue;
                }
                let end = receipts.last().unwrap().1;
                receipts.sort_unstable();
                paths
                    .entry(receipts)
                    .and_modify(|result| *result = None)
                    .or_insert(Some(end));
            }
            for code in 0..6usize.pow(n) {
                let mut ordered: Vec<_> = digits(code, n, 6).iter().map(|&i| edges[i]).collect();
                let entries: Vec<_> = ordered
                    .iter()
                    .enumerate()
                    .map(|(i, &(from, to))| BalanceEntry {
                        day: NaiveDate::MIN,
                        reference: i.to_string(),
                        signed_cents: to - from,
                        after_cents: Some(to),
                    })
                    .collect();
                let close = unique_daily_close(&entries.iter().collect::<Vec<_>>());
                ordered.sort_unstable();
                assert_eq!(close, paths.get(&ordered).copied().flatten(), "{ordered:?}");
            }
        }
    }

    #[test]
    fn only_a_single_complete_balance_path_proves_a_daily_close() {
        let day = NaiveDate::from_ymd_opt(2024, 6, 10).unwrap();
        let close = |edges: &[(i128, i128)]| {
            let entries: Vec<_> = edges
                .iter()
                .enumerate()
                .map(|(i, &(from, to))| BalanceEntry {
                    day,
                    reference: i.to_string(),
                    signed_cents: to - from,
                    after_cents: Some(to),
                })
                .collect();
            unique_daily_close(&entries.iter().collect::<Vec<_>>())
        };
        assert_eq!(close(&[(50, 80), (100, 50)]), Some(80));
        assert_eq!(close(&[(1, 2), (2, 1), (1, 2)]), Some(2));
        assert_eq!(close(&[(1, 2), (2, 1)]), None);
        assert_eq!(close(&[(1, 2), (3, 4), (4, 3)]), None);
        assert_eq!(close(&[(1, 2), (1, 3)]), None);
        assert_eq!(close(&[(1, 2), (2, 1), (1, 3), (3, 1), (1, 4)]), None);
    }

    #[test]
    fn closes_respect_the_rolling_window_and_reject_conflicting_references() {
        let before = NaiveDate::from_ymd_opt(2024, 6, 11).unwrap();
        let from = before - chrono::Duration::days(7);
        let previous = json!({
            "2024-03-12":"2", "2024-03-13":"1.0", "2024-05-01":"1.001",
            "2024-06-02":10, "2024-06-03":"1000000000000", "2024-06-04":"2", "2024-06-10":"7"
        });
        let movement = |day, amount| BalanceEntry {
            day,
            reference: day.to_string(),
            signed_cents: 125,
            after_cents: amount,
        };
        let entries = [
            movement(from, Some(325)),
            movement(from, Some(325)),
            movement(before, Some(420)),
            movement(before.pred_opt().unwrap(), None),
        ];
        assert_eq!(
            update_daily_closes(&previous, &entries, from, before),
            json!({"2024-03-13":"1.00","2024-06-02":"10.00","2024-06-04":"3.25"})
        );
        assert_eq!(
            update_daily_closes(&previous, &entries, NaiveDate::MIN, NaiveDate::MIN),
            json!({})
        );
        let conflict = [movement(from, Some(325)), movement(from, Some(320))];
        assert_eq!(
            update_daily_closes(&previous, &conflict, from, before),
            json!({})
        );
    }
}
