use super::{Connection, Details, Objective, invalid, money, name};
use crate::{ledger::Cents, recurrence_schedule::AnnualSchedule};
use chrono::{Datelike, NaiveDate};
use rusqlite::{Error, OptionalExtension, Row};
use serde_json::{Value, json};
use std::collections::HashMap;

pub(super) struct Rule {
    name: String,
    schedule: AnnualSchedule,
}

impl Rule {
    fn select() -> String {
        format!(
            "SELECT {}, r.name FROM {}",
            AnnualSchedule::COLUMNS,
            AnnualSchedule::SOURCE
        )
    }

    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            name: row.get("name")?,
            schedule: AnnualSchedule::read(row)?,
        })
    }
}

pub(super) fn linked(db: &Connection, rows: &[Objective]) -> rusqlite::Result<HashMap<i64, Rule>> {
    if rows.iter().all(|row| row.details.rule.is_none()) {
        return Ok(HashMap::new());
    }
    db.prepare(&format!(
        "{} WHERE r.id IN (SELECT recurring_rule_id FROM ledger_savingsobjective)",
        Rule::select()
    ))?
    .query_map([], |row| {
        let rule = Rule::read(row)?;
        Ok((rule.schedule.id, rule))
    })?
    .collect()
}

pub(super) fn new_reserve(db: &Connection, id: i64, today: NaiveDate) -> super::Result<Details> {
    let rule = db
        .query_row(
            &format!("{} WHERE r.id=?1", Rule::select()),
            [id],
            Rule::read,
        )
        .optional()?
        .ok_or_else(|| invalid("Ese pago recurrente ya no existe."))?;
    let schedule = &rule.schedule;
    if !schedule.annual_expense || !schedule.active {
        return Err(invalid(
            "Solo se puede preparar una reserva para un gasto anual activo.",
        ));
    }
    let due = schedule
        .next_due(db, today)?
        .ok_or_else(|| invalid("El pago anual no tiene un vencimiento futuro disponible."))?;
    Ok(Details {
        name: name(Some(&rule.name))?,
        target: schedule.amount,
        date: due,
        priority: 2,
        rule: Some(id),
        archived: false,
    })
}

pub(super) struct Reserve {
    pub target: Cents,
    pub due: Option<NaiveDate>,
    pub payload: Value,
}

impl Rule {
    pub(super) fn reserve(
        &self,
        db: &Connection,
        d: &Details,
        assigned: Cents,
        today: NaiveDate,
    ) -> rusqlite::Result<Reserve> {
        let schedule = &self.schedule;
        let objective_date = d.date;
        let (mut due, mut target) = (Some(objective_date), d.target);
        let (status, months, monthly) = if d.archived {
            ("archived", None, None)
        } else if !schedule.annual_expense {
            ("suspended", None, None)
        } else if !schedule.active {
            ("paused", None, None)
        } else {
            if let Some(date) = schedule.pending {
                due = Some(date);
                target = schedule.amount;
            } else if objective_date <= today
                && schedule
                    .next_due(db, today.succ_opt().ok_or(Error::InvalidQuery)?)?
                    .is_none()
            {
                due = None;
            } else if objective_date >= today {
                target = schedule.amount;
            }
            match due {
                None => ("ended", None, None),
                Some(date) if date < today => ("overdue", Some(0), Some(0)),
                Some(date) => {
                    let months = ((date.year() - today.year()) * 12 + date.month() as i32
                        - today.month() as i32)
                        .max(1);
                    let divisor = i128::from(months);
                    let remaining = (target - assigned).max(0);
                    (
                        "active",
                        Some(months),
                        Some((remaining + divisor - 1) / divisor),
                    )
                }
            }
        };
        Ok(Reserve {
            target,
            due,
            payload: json!({
                "rule_id":schedule.id,"rule_name":self.name,"status":status,
                "due_date":due.map(|date|date.to_string()).unwrap_or_default(),
                "months_remaining":months,"remaining_amount":money((target-assigned).max(0)),
                "monthly_amount":monthly.map(money)
            }),
        })
    }
}
