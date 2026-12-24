use super::super::{DailyFlows, add_cents};
use crate::ledger::{Cents, money_json as money, signed_amount};
use chrono::{Days, NaiveDate};
use rusqlite::{Error, Result};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub(super) struct Event {
    pub date: NaiveDate,
    pub account_id: i64,
    pub kind: String,
    pub amount: Cents,
    pub state: &'static str,
    pub description: String,
    pub origin: String,
    pub source_id: i64,
    pub transfer_group: String,
}

impl Event {
    pub(super) fn signed(&self) -> Result<Cents> {
        signed_amount(&self.kind, self.amount).map_err(|_| Error::InvalidQuery)
    }

    fn payload(&self) -> Result<Value> {
        Ok(json!({
            "date": self.date.to_string(),
            "account_id": self.account_id,
            "kind": self.kind,
            "state": self.state,
            "amount": money(self.amount),
            "signed_amount": money(self.signed()?),
            "description": self.description,
            "origin": self.origin,
            "source_id": self.source_id,
            "transfer_group": self.transfer_group,
        }))
    }
}

pub(super) struct AccountForecast {
    pub id: i64,
    pub name: String,
    pub balance: Cents,
    pub provenance: Value,
    pub reasons: Vec<&'static str>,
    pub adjustments: Vec<Event>,
    pub events: BTreeMap<NaiveDate, Vec<Event>>,
}

impl AccountForecast {
    fn starting_balance(&self) -> Result<Option<Cents>> {
        if !self.reasons.is_empty() {
            return Ok(None);
        }
        self.adjustments
            .iter()
            .try_fold(self.balance, |amount, event| {
                add_cents(amount, event.signed()?)
            })
            .map(Some)
    }
}

struct BalanceSeries {
    running: Option<Cents>,
    minimum: Option<Cents>,
    minimum_date: Option<NaiveDate>,
    deficit: Option<NaiveDate>,
}

impl BalanceSeries {
    fn new(start: NaiveDate, balance: Option<Cents>) -> Self {
        Self {
            running: balance,
            minimum: balance,
            minimum_date: balance.map(|_| start),
            deficit: balance.filter(|amount| *amount < 0).map(|_| start),
        }
    }

    fn close(&mut self, date: NaiveDate, flows: &DailyFlows) -> Result<()> {
        if let Some(balance) = self.running.as_mut() {
            *balance = flows.closing_balance(*balance)?;
            if self.minimum.is_some_and(|minimum| *balance < minimum) {
                self.minimum = Some(*balance);
                self.minimum_date = Some(date);
            }
            if *balance < 0 {
                self.deficit.get_or_insert(date);
            }
        }
        Ok(())
    }

    fn day(&mut self, date: NaiveDate, events: &[Event]) -> Result<Value> {
        let mut flows = DailyFlows::default();
        for event in events {
            let flow = if event.state == "confirmed" {
                &mut flows.confirmed
            } else {
                &mut flows.projected
            };
            let transfer = matches!(event.kind.as_str(), "transfer_in" | "transfer_out");
            flow.record(&event.kind, event.amount, event.signed()?, transfer)?;
        }
        let opening = self.running;
        self.close(date, &flows)?;
        let confirmed = flows.confirmed;
        let forecast = flows.projected;
        Ok(json!({
            "date": date,
            "opening_balance": opening.map(money),
            "closing_balance": self.running.map(money),
            "confirmed_net_cashflow": money(confirmed.net),
            "forecast_net_cashflow": money(forecast.net),
            "confirmed_income": money(confirmed.income.unwrap_or_default()),
            "confirmed_expense": money(confirmed.expense.unwrap_or_default()),
            "confirmed_transfer_net": money(confirmed.transfer.unwrap_or_default()),
            "forecast_income": money(forecast.income.unwrap_or_default()),
            "forecast_expense": money(forecast.expense.unwrap_or_default()),
            "forecast_transfer_net": money(forecast.transfer.unwrap_or_default()),
            "cashflows": events.iter().map(Event::payload).collect::<Result<Vec<_>>>()?,
        }))
    }
}

struct AggregateDay {
    date: NaiveDate,
    events: Vec<Event>,
    accounts: Vec<Value>,
}

#[cfg(kani)]
mod proofs {
    use super::*;

    #[kani::proof]
    fn liquidity_prefix() {
        // Earlier dates are labels. Only the order of the updates matters.
        let earlier = NaiveDate::MIN;
        let today = NaiveDate::MAX;
        let mut flows = DailyFlows::default();
        flows.confirmed.net = kani::any();
        flows.projected.net = kani::any();

        let mut unknown = BalanceSeries::new(earlier, None);
        assert!(unknown.close(today, &flows).is_ok());
        assert!(unknown.running.is_none() && unknown.minimum.is_none());
        assert!(unknown.minimum_date.is_none() && unknown.deficit.is_none());

        let opening: Cents = kani::any();
        let low: Cents = kani::any();
        kani::assume(low <= opening);
        let mut series = BalanceSeries::new(earlier, Some(low));
        series.running = Some(opening);
        let result = series.close(today, &flows);
        let expected = flows
            .confirmed
            .net
            .checked_add(flows.projected.net)
            .and_then(|net| opening.checked_add(net));
        kani::cover!(expected.is_none());
        assert_eq!(result.is_ok(), expected.is_some());
        let Some(end) = expected else {
            assert!(series.running == Some(opening) && series.minimum == Some(low));
            return;
        };
        assert!(series.running == Some(end));
        assert!(series.minimum == Some(low.min(end)));
        assert!(series.minimum_date == Some(if low <= end { earlier } else { today }));
        let first = if low < 0 {
            Some(earlier)
        } else {
            (end < 0).then_some(today)
        };
        assert!(series.deficit == first);
        kani::cover!(low == end && low < 0 && opening > 0);
        kani::cover!(low == 0 && end == -1);
    }
}

pub(super) fn forecast_payload(
    start: NaiveDate,
    end: NaiveDate,
    accounts: impl ExactSizeIterator<Item = AccountForecast>,
) -> Result<Value> {
    let mut days = (0..=(end - start).num_days() as u64)
        .map(|offset| AggregateDay {
            date: start + Days::new(offset),
            events: Vec::new(),
            accounts: Vec::with_capacity(accounts.len()),
        })
        .collect::<Vec<_>>();
    let mut aggregate_start = Some(0);
    let mut account_results = Vec::new();
    for mut account in accounts {
        let balance = account.starting_balance()?;
        aggregate_start = aggregate_start
            .zip(balance)
            .map(|(total, value)| add_cents(total, value))
            .transpose()?;
        let status = if balance.is_some() {
            "known"
        } else {
            "unknown"
        };
        let mut series = BalanceSeries::new(start, balance);
        let mut records = Vec::with_capacity(days.len());
        for day in &mut days {
            let events = account.events.remove(&day.date).unwrap_or_default();
            records.push(series.day(day.date, &events)?);
            day.accounts.push(json!({
                "account_id": account.id, "status": status, "balance": series.running.map(money),
            }));
            day.events.extend(events);
        }
        let mut seen = BTreeSet::new();
        account.reasons.retain(|reason| seen.insert(*reason));
        account_results.push(json!({
            "account_id": account.id, "name": account.name, "status": status,
            "starting_balance": balance.map(money), "provenance": account.provenance,
            "unknown_reasons": account.reasons,
            "starting_adjustments": account.adjustments.iter().map(Event::payload).collect::<Result<Vec<_>>>()?,
            "minimum_balance": series.minimum.map(money),
            "minimum_date": series.minimum_date.map(|date| date.to_string()),
            "first_deficit_date": series.deficit.map(|date| date.to_string()),
            "daily_series": records,
        }));
    }
    let mut aggregate = BalanceSeries::new(start, aggregate_start);
    let mut daily_series = Vec::with_capacity(days.len());
    for day in days {
        let mut record = aggregate.day(day.date, &day.events)?;
        record["accounts"] = Value::Array(day.accounts);
        daily_series.push(record);
    }
    Ok(json!({
        "date_from": start.to_string(), "date_to": end.to_string(), "currency": "EUR",
        "status": if aggregate_start.is_some() { "known" } else { "unknown" },
        "accounts": account_results, "starting_balance": aggregate_start.map(money),
        "daily_series": daily_series, "minimum_balance": aggregate.minimum.map(money),
        "minimum_date": aggregate.minimum_date.map(|date| date.to_string()),
        "first_deficit_date": aggregate.deficit.map(|date| date.to_string()),
        "assumptions": [
            "Los movimientos confirmados anteriores al rango ya están incluidos en el saldo inicial.",
            "Las recurrencias pendientes son supuestos fechados; no crean movimientos.",
            "El objetivo de ahorro no es un flujo; solo un traspaso registrado mueve efectivo.",
            "Los saldos son de cierre diario; no se conoce el orden intradía de cargos y abonos.",
        ],
    }))
}
