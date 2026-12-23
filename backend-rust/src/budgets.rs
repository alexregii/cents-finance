//! Expense budgets, edited individually or copied after a reviewed preview.
//! Money is compared in cents, including the readback before commit.
mod copy;
mod http;

pub use http::{copy, create, delete, preview_copy, update};

use crate::django_form::{INVALID_CHOICE, REQUIRED};
use crate::json_body::strict_id;
use crate::ledger::calendar::{complete_date, month_start};
use crate::ledger::category_summary::{CategorySummary, ParentName};
use crate::ledger::{
    Cents, SqlCents, datetime_madrid_or_empty, django_money_field, format_cents, money_json, write,
};
use chrono::NaiveDate;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value, json};

#[derive(Debug)]
enum Error {
    Invalid(&'static str),
    Fields(Map<String, Value>),
    Missing,
    Conflict(copy::Conflict),
    Storage(rusqlite::Error),
}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        Self::Storage(error)
    }
}
type Result<T> = std::result::Result<T, Error>;

fn month(raw: &str) -> Option<NaiveDate> {
    if raw.len() != 7 {
        return None;
    }
    complete_date(&format!("{raw}-01"))
}

fn form_month(raw: &str) -> Option<NaiveDate> {
    month(raw).or_else(|| complete_date(raw).map(month_start))
}

fn budget_limit(value: Option<&Value>) -> std::result::Result<Cents, &'static str> {
    let cents = django_money_field(value)?.ok_or(REQUIRED)?;
    if cents < 1 {
        return Err("Asegúrese de que este valor es mayor o igual a 0.01.");
    }
    Ok(cents)
}

#[derive(PartialEq)]
struct Budget {
    month: NaiveDate,
    category: i64,
    limit: Cents,
}

impl Budget {
    fn load(db: &Connection, id: i64) -> rusqlite::Result<Option<Self>> {
        db.query_row(
            "SELECT month,category_id,CAST(\"limit\" AS TEXT) FROM ledger_budget WHERE id=?1",
            [id],
            |row| {
                let raw: String = row.get(0)?;
                Ok(Self {
                    month: complete_date(&raw).ok_or(rusqlite::Error::InvalidQuery)?,
                    category: row.get(1)?,
                    limit: row.get::<_, SqlCents>(2)?.0,
                })
            },
        )
        .optional()
    }

    fn from_form(db: &Connection, body: &Value, previous: Option<&Self>) -> Result<Self> {
        let mut errors = Map::new();
        let month = match body.get("month") {
            Some(value) => value.as_str().and_then(form_month),
            None => previous.map(|row| month_start(row.month)),
        };
        let category = match body.get("category") {
            Some(value) => strict_id(value),
            None => previous.map(|row| row.category),
        };
        let limit = match (body.get("limit"), previous) {
            (None, Some(row)) => budget_limit(Some(&json!(format_cents(row.limit)))),
            (value, _) => budget_limit(value),
        };
        let active = if let Some(id) = category {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM ledger_category WHERE id=?1 AND active=1 AND kind='expense')",
                [id],|row|row.get::<_,bool>(0)
            )?
        } else {
            false
        };
        if let (Some(month), Some(category), Ok(limit), true) = (month, category, limit, active) {
            return Ok(Self {
                month,
                category,
                limit,
            });
        }
        if month.is_none() {
            errors.insert("month".into(), json!(["Introduce una fecha válida."]));
        }
        if !active {
            errors.insert("category".into(), json!([INVALID_CHOICE]));
        }
        if let Err(message) = limit {
            errors.insert("limit".into(), json!([message]));
        }
        Err(Error::Fields(errors))
    }

    fn save(&self, db: &Connection, id: Option<i64>) -> rusqlite::Result<i64> {
        let month = self.month.to_string();
        let amount = format_cents(self.limit);
        if let Some(id) = id {
            db.query_row(
                "UPDATE ledger_budget SET month=?1,category_id=?2,\"limit\"=?3 WHERE id=?4 RETURNING id",
                params![month,self.category,amount,id],|row|row.get(0))
        } else {
            db.query_row(
                "INSERT INTO ledger_budget(month,category_id,\"limit\") VALUES(?1,?2,?3) RETURNING id",
                params![month,self.category,amount],|row|row.get(0))
        }
    }

    fn payload(&self, db: &Connection, id: i64) -> rusqlite::Result<Value> {
        let category = CategorySummary::load(db, self.category, ParentName::IgnoreEmpty)?;
        Ok(json!({
            "id":id, "month":self.month.format("%Y-%m").to_string(),
            "limit":money_json(self.limit),
            "category":category.api_json(&datetime_madrid_or_empty),
        }))
    }
}

fn save(db: &mut Connection, id: Option<i64>, body: &Value) -> Result<Value> {
    if id.is_some_and(|id| id <= 0) {
        return Err(Error::Missing);
    }
    if !body.is_object() {
        return Err(Error::Invalid("El cuerpo JSON debe ser un objeto."));
    }
    write(db, |tx| {
        let previous = match id {
            Some(id) => Some(Budget::load(tx, id)?.ok_or(Error::Missing)?),
            None => None,
        };
        let input = Budget::from_form(tx, body, previous.as_ref())?;
        // A create for an existing month/category replaces the limit, without
        // allocating an unused autoincrement ID on each repeat submission.
        let destination = match id {
            Some(id) => Some(id),
            None => tx
                .query_row(
                    "SELECT id FROM ledger_budget WHERE month=?1 AND category_id=?2",
                    params![input.month.to_string(), input.category],
                    |row| row.get(0),
                )
                .optional()?,
        };
        let saved = match input.save(tx, destination) {
            Err(e)
                if id.is_some()
                    && e.sqlite_error().is_some_and(|e| {
                        e.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
                    }) =>
            {
                let mut fields = Map::new();
                fields.insert(
                    "__all__".into(),
                    json!(["Budget with this Month and Category already exists."]),
                );
                return Err(Error::Fields(fields));
            }
            result => result?,
        };
        if Budget::load(tx, saved)?.as_ref() != Some(&input) {
            return Err(rusqlite::Error::InvalidQuery.into());
        }
        Ok(input.payload(tx, saved)?)
    })
}

fn remove(db: &mut impl crate::ledger::WriteScope, id: i64) -> Result<()> {
    db.atomic(|tx| {
        let removed = tx.execute("DELETE FROM ledger_budget WHERE id=?1", [id])?;
        if tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM ledger_budget WHERE id=?1)",
            [id],
            |row| row.get::<_, bool>(0),
        )? {
            return Err(rusqlite::Error::StatementChangedRows(removed).into());
        }
        if removed == 0 {
            return Err(Error::Missing);
        }
        Ok(())
    })
}
