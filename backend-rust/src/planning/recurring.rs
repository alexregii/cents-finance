use super::{
    Connection, Problem, References, Result, RuleProjection, canonical_integer, field_error,
    form_field, money_text, required_money,
};
use crate::{
    django_form::{self, INVALID_CHOICE, REQUIRED, checkbox},
    ledger::{
        Cents,
        account_summary::AccountSummary,
        calendar::{complete_date, month_start},
        category_summary::{CategorySummary, ParentName},
        django_form_date,
        transaction_summary::transaction_json_including_archived,
        write, write_one,
    },
    recurrence_schedule::{OccurrenceAction, apply_occurrence_action, refresh_rule_schedule},
};
use chrono::NaiveDate;
use rusqlite::{Error, OptionalExtension, Transaction, params};
use serde_json::{Map, Value, json};

pub fn create(db: &mut Connection, fields: &Value, today: NaiveDate) -> Result<Value> {
    write(db, |tx| save(tx, None, fields, None, today))
}

pub fn pause(db: &mut Connection, id: i64) -> Result<Value> {
    write(db, |tx| {
        if tx.execute("UPDATE ledger_recurringrule SET active=0 WHERE id=?1", [id])? == 0 {
            return Err(Problem::Missing);
        }
        Ok(json!({"ok":true,"paused":[id],"message":"Recurrente pausado."}))
    })
}

pub fn edit(
    db: &mut Connection,
    id: i64,
    today: NaiveDate,
    patch: impl FnOnce() -> std::result::Result<Value, String>,
) -> Result<Value> {
    write(db, |tx| {
        // A missing rule takes precedence over a malformed patch.
        let original = load_fields(tx, id)?.ok_or(Problem::Missing)?;
        let mut fields = original.as_object().unwrap().clone();
        let Value::Object(patch) = patch().map_err(Problem::Invalid)? else {
            return Err(Problem::Invalid(
                "El cuerpo JSON debe ser un objeto.".to_owned(),
            ));
        };
        fields.extend(patch);
        if (fields["frequency"] != "yearly" || fields["kind"] != "expense")
            && tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM ledger_savingsobjective WHERE recurring_rule_id=?1)",
                [id],
                |row| row.get::<_, bool>(0),
            )?
        {
            return Err(Problem::conflict(
                "annual_reserve_linked",
                "Desvincula primero la reserva anual antes de cambiar el tipo o la frecuencia.",
            ));
        }
        save(tx, Some(id), &Value::Object(fields), Some(&original), today)
    })
}

pub fn occurrence(db: &mut Connection, id: i64, action: &str) -> Result<Value> {
    // Matching may confirm other occurrences even when this one is still waiting.
    let outcome: Option<Value> = write(db, |tx| -> Result<_> {
        Ok(match apply_occurrence_action(tx, id, action)? {
            OccurrenceAction::Missing => return Err(Problem::Missing),
            OccurrenceAction::Invalid => {
                return Err(Problem::Invalid(
                    "No se pudo procesar la ocurrencia.".into(),
                ));
            }
            OccurrenceAction::Waiting => None,
            OccurrenceAction::Skipped => {
                Some(json!({"ok":true,"removed":[id],"message":"Ocurrencia omitida."}))
            }
            OccurrenceAction::Confirmed(movement_id) => {
                let movement = transaction_json_including_archived(tx, movement_id)
                    .map_err(|_| Error::InvalidQuery)?
                    .ok_or(Error::QueryReturnedNoRows)?;
                Some(json!({
                    "ok":true,"transaction":movement,"removed":[id],
                    "message":"Previsión conciliada con un movimiento real."
                }))
            }
        })
    })?;
    outcome.ok_or(Problem::Waiting)
}

fn load_fields(connection: &Connection, id: i64) -> rusqlite::Result<Option<Value>> {
    connection
        .query_row(&format!("{} WHERE id=?1", super::RULES), [id], |row| {
            let (start, end) = super::rule_dates(row)?;
            Ok(json!({
                "name": row.get::<_, String>("name")?,
                "kind": row.get::<_, String>("kind")?,
                "amount": row.get::<_, String>("amount")?,
                "account": row.get::<_, i64>("account_id")?,
                "category": row.get::<_, i64>("category_id")?,
                "frequency": row.get::<_, String>("frequency")?,
                "day_of_month": row.get::<_, i64>("day_of_month")?,
                "start_date": start,
                "end_date": end,
                "notes": row.get::<_, String>("notes")?,
                "active": row.get::<_, bool>("active")?,
            }))
        })
        .optional()
}

fn save(
    tx: &Transaction<'_>,
    id: Option<i64>,
    fields: &Value,
    original: Option<&Value>,
    today: NaiveDate,
) -> Result<Value> {
    let rule = RuleDraft::parse(tx, fields, original, today)?;
    let id = rule.persist(tx, id, today)?;
    let first = month_start(today);
    let saved = tx.query_row(&format!("{} WHERE id=?1", super::RULES), [id], |row| {
        let account =
            AccountSummary::load(tx, row.get("account_id")?)?.ok_or(Error::QueryReturnedNoRows)?;
        let category = CategorySummary::load(tx, row.get("category_id")?, ParentName::Optional)?;
        let accounts = [account];
        let categories = [category];
        let references = References::new(tx, &accounts, &categories)?;
        Ok(RuleProjection::read(row, &references, first, first, today)?.payload)
    })?;
    Ok(json!({"ok":true,"rule":saved}))
}

struct RuleDraft {
    name: String,
    kind: String,
    amount: Cents,
    account: i64,
    category: i64,
    frequency: String,
    day: i64,
    start: NaiveDate,
    end: Option<NaiveDate>,
    notes: String,
    active: bool,
}

impl RuleDraft {
    fn parse(
        connection: &Connection,
        fields: &Value,
        original: Option<&Value>,
        today: NaiveDate,
    ) -> Result<Self> {
        let mut errors = Map::new();
        let name = django_form::string(&fields["name"]);
        let notes = django_form::string(&fields["notes"]);
        let name = name.trim();
        let notes = notes.trim();
        let length = name.chars().count();
        if name.is_empty() {
            field_error(&mut errors, "name", REQUIRED);
        } else if length > 120 {
            field_error(
                &mut errors,
                "name",
                format!(
                    "Asegúrese de que este valor tenga como máximo 120 caracteres (tiene {length})."
                ),
            );
        }
        for (field, value) in [("name", name), ("notes", notes)] {
            if value.contains('\0') {
                field_error(
                    &mut errors,
                    field,
                    "Los caracteres nulos no están permitidos.",
                );
            }
        }
        let kind = choice(fields, "kind", &["income", "expense"], &mut errors);
        let frequency = choice(fields, "frequency", &["monthly", "yearly"], &mut errors);
        let amount = form_field(&mut errors, "amount", positive_amount(&fields["amount"]));
        let day = form_field(
            &mut errors,
            "day_of_month",
            day_of_month(&fields["day_of_month"]),
        );
        let start = form_field(
            &mut errors,
            "start_date",
            date_input(&fields["start_date"]).and_then(|date| date.ok_or(REQUIRED)),
        );
        let end = form_field(&mut errors, "end_date", date_input(&fields["end_date"])).flatten();
        let account = model_id(fields, "account", &mut errors);
        if let Some(id) = account
            && !connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM ledger_account WHERE id=?1)",
                [id],
                |row| row.get::<_, bool>(0),
            )?
        {
            field_error(&mut errors, "account", INVALID_CHOICE);
        }
        let category = model_id(fields, "category", &mut errors);
        let category_kind = if let Some(id) = category {
            let kind = connection
                .query_row(
                    "SELECT kind FROM ledger_category WHERE id=?1",
                    [id],
                    |row| row.get::<_, String>(0),
                )
                .optional()?;
            if kind.is_none() {
                field_error(&mut errors, "category", INVALID_CHOICE);
            }
            kind
        } else {
            None
        };
        let saved_kind = original
            .and_then(|rule| rule["kind"].as_str())
            .unwrap_or_default();
        let saved_start = original
            .and_then(|rule| rule["start_date"].as_str())
            .and_then(complete_date);
        if category_kind
            .as_deref()
            .is_some_and(|category| category != kind.as_deref().unwrap_or(saved_kind))
        {
            field_error(
                &mut errors,
                "__all__",
                "La categoría no corresponde al tipo del recurrente.",
            );
        } else if end.is_some_and(|end| end < start.or(saved_start).unwrap_or(today)) {
            field_error(
                &mut errors,
                "__all__",
                "La fecha final debe ser posterior a la inicial.",
            );
        }
        if !errors.is_empty() {
            return Err(Problem::Fields(errors));
        }
        Ok(Self {
            name: name.to_owned(),
            kind: kind.unwrap(),
            amount: amount.unwrap(),
            account: account.unwrap(),
            category: category.unwrap(),
            frequency: frequency.unwrap(),
            day: day.unwrap(),
            start: start.unwrap(),
            end,
            notes: notes.to_owned(),
            active: checkbox(&fields["active"]),
        })
    }

    fn persist(
        &self,
        transaction: &Transaction<'_>,
        id: Option<i64>,
        today: NaiveDate,
    ) -> rusqlite::Result<i64> {
        let sql = if id.is_some() {
            "UPDATE ledger_recurringrule SET name=?1,kind=?2,amount=?3,account_id=?4,category_id=?5,
                frequency=?6,day_of_month=?7,start_date=?8,end_date=?9,notes=?10,active=?11 WHERE id=?12"
        } else {
            "INSERT INTO ledger_recurringrule
                (name,kind,amount,account_id,category_id,frequency,day_of_month,start_date,end_date,notes,active,id)
                VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)"
        };
        write_one(
            transaction,
            sql,
            params![
                self.name,
                self.kind,
                money_text(self.amount),
                self.account,
                self.category,
                self.frequency,
                self.day,
                self.start.to_string(),
                self.end.map(|d| d.to_string()),
                self.notes,
                self.active,
                id
            ],
        )?;
        if let Some(id) = id {
            refresh_rule_schedule(transaction, id, today)?;
            Ok(id)
        } else {
            Ok(transaction.last_insert_rowid())
        }
    }
}

fn choice(
    fields: &Value,
    field: &str,
    values: &[&str],
    errors: &mut Map<String, Value>,
) -> Option<String> {
    let value = django_form::string(&fields[field]);
    if value.is_empty() {
        field_error(errors, field, REQUIRED);
        return None;
    }
    if values.contains(&value.as_ref()) {
        return Some(value.into_owned());
    }
    field_error(
        errors,
        field,
        format!("Escoja una opción válida. {value} no es una de las opciones disponibles."),
    );
    None
}

fn model_id(fields: &Value, field: &str, errors: &mut Map<String, Value>) -> Option<i64> {
    let id = django_form::model_id(&fields[field]).and_then(|id| id.ok_or(REQUIRED));
    form_field(errors, field, id)
}

fn date_input(value: &Value) -> std::result::Result<Option<NaiveDate>, &'static str> {
    if django_form::empty(value) {
        return Ok(None);
    }
    django_form_date(&django_form::string(value))
        .map(Some)
        .ok_or("Introduzca una fecha válida.")
}

fn positive_amount(value: &Value) -> std::result::Result<Cents, &'static str> {
    let amount = required_money(value)?;
    if amount <= 0 {
        return Err("Asegúrese de que este valor es mayor o igual a 0.01.");
    }
    Ok(amount)
}

fn day_of_month(value: &Value) -> std::result::Result<i64, &'static str> {
    if django_form::empty(value) {
        return Err(REQUIRED);
    }
    let raw = django_form::string(value);
    let raw = raw.trim();
    // Django's IntegerField also accepts a trailing dot or an all-zero fraction.
    let whole = raw.trim_end_matches('0').strip_suffix('.').unwrap_or(raw);
    let integer = canonical_integer(whole).ok_or("Introduzca un número entero.")?;
    match integer.parse::<i64>() {
        Ok(day @ 1..=31) => Ok(day),
        Ok(0) => Err("Asegúrese de que este valor es mayor o igual a 1."),
        _ if integer.starts_with('-') => Err("Asegúrese de que este valor es mayor o igual a 0."),
        _ => Err("Asegúrese de que este valor es menor o igual a 31."),
    }
}
