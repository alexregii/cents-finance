use super::{Connection, Problem, Result, form_field, money, money_text, required_money};
use crate::{
    django_form::{REQUIRED, checkbox},
    ledger::{
        Cents, SqlCents, django_decimal_input, format_category_datetime, timestamp_utc, write,
    },
};
use chrono::Utc;
use rusqlite::{OptionalExtension, params};
use serde_json::{Map, Value, json};

pub fn get(db: &Connection) -> Result<Value> {
    let goal = load(db, true)?.unwrap_or_default();
    Ok(json!({"ok":true,"goal":goal.payload()}))
}

pub fn update(db: &mut Connection, fields: &Value) -> Result<Value> {
    let mut errors = Map::new();
    let percentage = form_field(&mut errors, "percentage", percentage(&fields["percentage"]));
    let minimum = form_field(
        &mut errors,
        "minimum",
        required_money(&fields["minimum"]).and_then(nonnegative),
    );
    let (Some(percentage), Some(minimum)) = (percentage, minimum) else {
        return Err(Problem::Fields(errors));
    };
    let goal = store(db, percentage, minimum, checkbox(&fields["active"]))?;
    Ok(json!({"ok":true,"goal":goal.payload()}))
}

struct SavingsGoal {
    id: Option<i64>,
    percentage: Cents,
    minimum: Cents,
    active: bool,
    updated: String,
}

impl Default for SavingsGoal {
    fn default() -> Self {
        Self {
            id: None,
            percentage: 2000,
            minimum: 0,
            active: true,
            updated: String::new(),
        }
    }
}

impl SavingsGoal {
    fn payload(&self) -> Value {
        let updated = timestamp_utc(&self.updated)
            .map(|date| {
                format_category_datetime(date.with_timezone(&crate::ledger::calendar::zone()))
            })
            .unwrap_or_default();
        json!({
            "id":self.id,"percentage":money(self.percentage),"minimum":money(self.minimum),
            "active":self.active,"updated_at":updated,
        })
    }
}

fn load(connection: &Connection, active_only: bool) -> rusqlite::Result<Option<SavingsGoal>> {
    connection.query_row(
        "SELECT id,CAST(percentage AS TEXT),CAST(minimum AS TEXT),active,updated_at
         FROM ledger_savingsgoal WHERE active=1 OR NOT ?1 ORDER BY active DESC,updated_at DESC LIMIT 1",
        [active_only],
        |row| Ok(SavingsGoal {
            id: Some(row.get(0)?),
            percentage: row.get::<_,SqlCents>(1)?.0,
            minimum: row.get::<_,SqlCents>(2)?.0,
            active:row.get(3)?,
            updated: row.get(4)?,
        }),
    ).optional()
}

pub(super) fn planned(connection: &Connection, target: Cents) -> rusqlite::Result<Value> {
    let Some(goal) = load(connection, false)? else {
        return Ok(
            json!({"configured":false,"active":false,"percentage":0,"minimum":0,"target":money(target)}),
        );
    };
    Ok(json!({
        "configured":true,"active":goal.active,"percentage":money(goal.percentage),
        "minimum":money(goal.minimum),"target":money(target)
    }))
}

fn store(
    connection: &mut Connection,
    percentage: Cents,
    minimum: Cents,
    active: bool,
) -> rusqlite::Result<SavingsGoal> {
    write(connection, |transaction| {
        let id = transaction
            .query_row(
                "SELECT id FROM ledger_savingsgoal WHERE active=1 ORDER BY updated_at DESC LIMIT 1",
                [],
                |row| row.get::<_, i64>(0),
            )
            .optional()?;
        let updated = Utc::now().format("%Y-%m-%d %H:%M:%S%.6f").to_string();
        transaction.execute(
            "UPDATE ledger_savingsgoal SET active=0 WHERE id IS NOT ?1",
            [id],
        )?;
        let bindings = (money_text(percentage), money_text(minimum));
        let id = if let Some(id) = id {
            transaction.execute(
            "UPDATE ledger_savingsgoal SET percentage=?1,minimum=?2,active=?3,updated_at=?4 WHERE id=?5",
            params![bindings.0, bindings.1, active, updated, id],
        )?;
            id
        } else {
            transaction.execute(
            "INSERT INTO ledger_savingsgoal (percentage,minimum,active,updated_at) VALUES (?1,?2,?3,?4)",
            params![bindings.0, bindings.1, active, updated],
        )?;
            transaction.last_insert_rowid()
        };
        Ok(SavingsGoal {
            id: Some(id),
            percentage,
            minimum,
            active,
            updated,
        })
    })
}

fn nonnegative(amount: Cents) -> std::result::Result<Cents, &'static str> {
    if amount < 0 {
        Err("Asegúrese de que este valor es mayor o igual a 0.")
    } else {
        Ok(amount)
    }
}

// SavingsGoal.percentage has five digits, two of them fractional.
fn percentage(input: &Value) -> std::result::Result<Cents, &'static str> {
    let value = django_decimal_input(Some(input))?.ok_or(REQUIRED)?;
    if value.digits > 5 {
        return Err("Asegúrese de que no haya más de 5 dígitos en total.");
    }
    if value.decimals > 2 {
        return Err("Asegúrese de que no haya más de 2 dígitos decimales.");
    }
    if value.digits - value.decimals > 3 {
        return Err("Asegúrese de que no haya más de 3 dígitos antes del punto decimal.");
    }
    let amount = value.exact_cents().map_err(|_| "Introduzca un número.")?;
    if amount > 10_000 {
        return Err("Asegúrese de que este valor es menor o igual a 100.");
    }
    nonnegative(amount)
}
