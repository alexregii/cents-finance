use super::{Errors, Form, INVALID_CHOICE, form_value, integer, text, users};
use crate::catalog::{Field, Kind, Kind::*, Model};
use backend_rust::ledger::{AmountParseError, parse_form_amount};
use chrono::{Datelike, NaiveDate, NaiveTime, Utc};
use chrono_tz::Europe::Madrid;
use rusqlite::{Connection, params, types::Value};
use std::collections::BTreeMap;

const PAYMENT_CHANGE: &str =
    "Gestiona el pago recurrente desde la aplicación para actualizar el vencimiento y su reserva.";

pub(super) fn parse_date(value: &str) -> Option<NaiveDate> {
    ["%Y-%m-%d", "%d/%m/%Y", "%d/%m/%y"]
        .into_iter()
        .find_map(|format| NaiveDate::parse_from_str(value, format).ok())
}

pub(super) fn parse_datetime(form: &Form, name: &str) -> Result<Value, &'static str> {
    let date = form_value(form, &format!("{name}_0")).trim();
    let time = form_value(form, &format!("{name}_1")).trim();
    if date.is_empty() && time.is_empty() {
        return Ok(Value::Null);
    }
    let date = parse_date(date).ok_or("Introduzca una fecha válida.")?;
    let time = NaiveTime::parse_from_str(time, "%H:%M:%S")
        .or_else(|_| NaiveTime::parse_from_str(time, "%H:%M"))
        .map_err(|_| "Introduzca una hora válida.")?;
    let local = date
        .and_time(time)
        .and_local_timezone(Madrid)
        .single()
        .ok_or("Introduzca una fecha y hora válidas.")?;
    Ok(Value::Text(
        local
            .with_timezone(&Utc)
            .format("%Y-%m-%d %H:%M:%S")
            .to_string(),
    ))
}

fn amount(value: &str) -> Result<i128, &'static str> {
    parse_form_amount(value).map_err(AmountParseError::form_message)
}

pub(super) fn parse_field(
    model: &Model,
    field: &Field,
    form: &Form,
) -> Result<Value, &'static str> {
    let text = form_value(form, field.name()).trim();
    if text.is_empty() && field.required && !matches!(field.kind, DateTime) {
        return Err("Este campo es obligatorio.");
    }
    match field.kind {
        Text(limit) if text.chars().count() > limit => Err(if model.name == "tag" {
            "el nombre no puede superar 40 caracteres"
        } else {
            "El valor supera la longitud máxima."
        }),
        Text(_) | TextArea => Ok(Value::Text(text.into())),
        Choice(choices) if choices.iter().any(|(key, _)| *key == text) => {
            Ok(Value::Text(text.into()))
        }
        Choice(_) => Err("Escoja una opción válida."),
        Check => Ok(Value::Integer(i64::from(
            !text.is_empty() && !text.eq_ignore_ascii_case("false"),
        ))),
        Number(nonnegative) => {
            let value = text
                .parse::<i64>()
                .map_err(|_| "Introduzca un número entero.")?;
            if nonnegative && value < 0 {
                Err("Asegúrese de que este valor es mayor o igual a 0.")
            } else {
                Ok(Value::Integer(value))
            }
        }
        Money(_) | Date | Uuid | Related(_) if text.is_empty() => Ok(Value::Null),
        Money(positive) => {
            let value = amount(text)?;
            if positive && value < 1 {
                return Err("Asegúrese de que este valor es mayor o igual a 0.01.");
            }
            Ok(Value::Text(backend_rust::ledger::format_cents(value)))
        }
        Kind::Thousandths => thousandths(text),
        Kind::Json if text.is_empty() || text == "null" => Ok(Value::Text(field.initial.into())),
        Kind::Json => serde_json::from_str::<serde_json::Value>(text)
            .map(|json| Value::Text(json.to_string()))
            .map_err(|_| "Introduzca un valor JSON válido."),
        Date => parse_date(text)
            .and_then(|date| {
                if model.name == "budget" {
                    date.with_day(1)
                } else {
                    Some(date)
                }
            })
            .map(|date| Value::Text(date.to_string()))
            .ok_or("Introduzca una fecha válida."),
        DateTime => {
            let value = parse_datetime(form, field.name())?;
            if field.required && value == Value::Null {
                Err("Este campo es obligatorio.")
            } else {
                Ok(value)
            }
        }
        Uuid => {
            let value = text.trim_matches(['{', '}']).replace('-', "");
            if value.len() != 32 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err("Introduzca un UUID válido.");
            }
            Ok(Value::Text(value.to_ascii_lowercase()))
        }
        Related(_) => text.parse().map(Value::Integer).map_err(|_| INVALID_CHOICE),
        Kind::File | Multiple(_) => unreachable!("files and relations are parsed separately"),
    }
}

fn thousandths(raw: &str) -> Result<Value, &'static str> {
    let invalid = "Introduzca un número.";
    let whole_digits = "Asegúrese de que no haya más de 1 dígito antes del punto decimal.";
    let (mantissa, exponent) = match raw.split_once(['e', 'E']) {
        Some((mantissa, exponent)) => (mantissa, exponent.parse::<i64>().map_err(|_| invalid)?),
        None => (raw, 0),
    };
    // At one power of ten higher the shared two-place parser returns thousandths.
    let shifted = exponent.checked_add(1).ok_or(invalid)?;
    let value =
        parse_form_amount(&format!("{mantissa}e{shifted}")).map_err(|error| match error {
            AmountParseError::Invalid => invalid,
            AmountParseError::DecimalPlaces => {
                "Asegúrese de que no haya más de 3 dígitos decimales."
            }
            AmountParseError::Digits | AmountParseError::WholeDigits => {
                "Asegúrese de que no haya más de 4 dígitos en total."
            }
        })?;
    let magnitude = value.abs();
    if magnitude >= 10_000 {
        return Err(whole_digits);
    }
    let sign = if value < 0 { "-" } else { "" };
    Ok(Value::Text(format!(
        "{sign}{}.{:03}",
        magnitude / 1000,
        magnitude % 1000
    )))
}

fn validate_unique(
    connection: &Connection,
    model: &Model,
    id: Option<i64>,
    desired: &BTreeMap<&str, Value>,
    errors: &mut Errors,
) -> rusqlite::Result<()> {
    for field in model.columns().filter(|field| field.unique) {
        let value = &desired[field.column];
        if value != &Value::Null
            && connection.query_row(
                &format!(
                    "SELECT EXISTS(SELECT 1 FROM {} WHERE {}=?1 AND id IS NOT ?2)",
                    model.table(),
                    field.column
                ),
                params![value, id],
                |row| row.get::<_, bool>(0),
            )?
        {
            let label = model.singular;
            let message = match model.name {
                "account" | "importprofile" | "group" => {
                    format!("{label} con este Nombre ya existe.")
                }
                "tag" => "Ya existe una etiqueta con este nombre.".into(),
                _ => format!("Ya existe {label} con este {}.", field.label),
            };
            errors.insert(field.name(), message);
        }
    }

    let pair = match model.name {
        "budget" if !errors.contains_key("__all__") => ["month", "category"],
        "importrow" => ["batch", "row_number"],
        "recurringoccurrence" => ["rule", "due_date"],
        "banktransaction" => ["bank_account", "remote_id"],
        _ => return Ok(()),
    };
    let [left, right] = pair.map(|name| model.field(name).expect("catalogued unique field"));
    let sql = format!(
        "SELECT EXISTS(SELECT 1 FROM {} WHERE {}=?1 AND {}=?2 AND id IS NOT ?3)",
        model.table(),
        left.column,
        right.column
    );
    let values = params![desired[left.column], desired[right.column], id];
    if connection.query_row(&sql, values, |row| row.get::<_, bool>(0))? {
        let message = format!(
            "{} con este {} y {} ya existe.",
            model.singular, left.label, right.label
        );
        errors.insert("__all__", message);
    }
    Ok(())
}

pub(super) fn validate_record(
    connection: &Connection,
    model: &Model,
    id: Option<i64>,
    values: &BTreeMap<&str, Value>,
    previous: &BTreeMap<&str, Value>,
    errors: &mut Errors,
) -> rusqlite::Result<()> {
    match model.name {
        "transaction" => validate_transaction(connection, id, values, previous, errors)?,
        "user" => users::validate_edit(connection, id, values, errors)?,
        "banksyncrun" if matches!(text(values, "status"), "queued" | "running") => {
            if connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM ledger_banksyncrun
                 WHERE connection_id=?1 AND status IN ('queued','running') AND id IS NOT ?2)",
                params![integer(values, "connection_id"), id],
                |row| row.get::<_, bool>(0),
            )? {
                errors.insert(
                    "__all__",
                    "La restricción «unique_active_bank_sync_connection» se ha violado.".into(),
                );
            }
        }
        "category" => {
            if integer(values, "active") == Some(1)
                && cents_storage::category::conflicts(
                    connection,
                    id,
                    text(values, "kind"),
                    integer(values, "parent_id"),
                    text(values, "name"),
                )?
            {
                errors.insert(
                    "name",
                    "Ya existe una categoría activa con este nombre, tipo y categoría principal."
                        .into(),
                );
            }
            if let Some(id) = id
                && (previous["kind"] != values["kind"]
                    || previous["parent_id"] != values["parent_id"])
                && super::references(connection, "ledger_category", "parent_id", id)?
            {
                errors.insert("__all__", "Para cambiar el tipo o la categoría principal, mueve primero las subcategorías.".into());
            } else if let Some(id) = id
                && previous["kind"] != values["kind"]
                && (previous["merged_into_id"] != Value::Null
                    || super::has_protected_refs(connection, model, id)?
                    || super::references(connection, "ledger_budget", "category_id", id)?
                    || super::references(
                        connection,
                        "ledger_categoryprediction",
                        "category_id",
                        id,
                    )?)
            {
                errors.insert("kind", "Para cambiar el tipo, resuelve primero los registros y las fusiones de esta categoría.".into());
            } else if let Some(parent) = integer(values, "parent_id") {
                let (kind, has_parent): (String, bool) = connection.query_row(
                    "SELECT kind, parent_id IS NOT NULL FROM ledger_category WHERE id=?1",
                    [parent],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                let error = if has_parent {
                    Some("Solo se admite un nivel de subcategorías.")
                } else if kind != text(values, "kind") {
                    Some("La subcategoría debe tener el mismo tipo que su categoría principal.")
                } else if id == Some(parent) {
                    Some("Una categoría no puede depender de sí misma.")
                } else if connection.query_row(
                    "SELECT EXISTS(SELECT 1 FROM ledger_category
                     WHERE name=?1 AND kind=?2 AND parent_id=?3 AND id IS NOT ?4)",
                    params![text(values, "name"), kind, parent, id],
                    |row| row.get::<_, bool>(0),
                )? {
                    Some("Ya existe Categoría con estos Nombre, Tipo y Categoría principal.")
                } else {
                    None
                };
                if let Some(error) = error {
                    errors.insert("__all__", error.into());
                }
            }
        }
        "budget" if category_kind(connection, values)? != "expense" => {
            errors.insert(
                "__all__",
                "Solo se pueden presupuestar categorías de gasto.".into(),
            );
        }
        "savingsgoal" => {
            let percentage = persisted_money(values, "percentage")?;
            let minimum = persisted_money(values, "minimum")?;
            for (name, amount) in [("percentage", percentage), ("minimum", minimum)] {
                if amount < 0 {
                    errors.insert(
                        name,
                        "Asegúrese de que este valor es mayor o igual a 0.".into(),
                    );
                }
            }
            if percentage > 10_000 {
                errors.insert(
                    "percentage",
                    "Asegúrese de que este valor es menor o igual a 100.".into(),
                );
            }
        }
        "recurringrule" => {
            if let Some(id) = id
                && values != previous
                && super::has_payment(connection, model, id)?
            {
                errors.insert("__all__", PAYMENT_CHANGE.into());
            }
            let kind = category_kind(connection, values)?;
            if kind != text(values, "kind") {
                errors.insert(
                    "__all__",
                    "La categoría no corresponde al tipo del recurrente.".into(),
                );
            } else if values["end_date"] != Value::Null
                && text(values, "end_date") < text(values, "start_date")
            {
                errors.insert(
                    "__all__",
                    "La fecha final debe ser posterior a la inicial.".into(),
                );
            }
            match integer(values, "day_of_month") {
                Some(0) => {
                    errors.insert(
                        "day_of_month",
                        "Asegúrese de que este valor es mayor o igual a 1.".into(),
                    );
                }
                Some(32..) => {
                    errors.insert(
                        "day_of_month",
                        "Asegúrese de que este valor es menor o igual a 31.".into(),
                    );
                }
                _ => {}
            }
        }
        "recurringoccurrence" => {
            let consumed = persisted_money(values, "reserve_consumed_amount")?;
            let linked = id
                .map(|id| super::has_payment(connection, model, id))
                .transpose()?
                .unwrap_or(false);
            if consumed < 0 {
                errors.insert(
                    "reserve_consumed_amount",
                    "El importe consumido debe ser un decimal finito no negativo.".into(),
                );
            } else if consumed > persisted_money(values, "amount")? {
                errors.insert(
                    "reserve_consumed_amount",
                    "No puede superar el importe de la ocurrencia.".into(),
                );
            } else if consumed > 0 && values["reserve_objective_id"] == Value::Null {
                errors.insert(
                    "reserve_objective",
                    "La reserva consumida requiere su objetivo de origen.".into(),
                );
            } else if (linked || consumed > 0) && values != previous {
                errors.insert("__all__", PAYMENT_CHANGE.into());
            }
        }
        _ => {}
    }
    validate_unique(connection, model, id, values, errors)
}

fn persisted_money(values: &BTreeMap<&str, Value>, key: &str) -> rusqlite::Result<i128> {
    amount(text(values, key)).map_err(|_| rusqlite::Error::InvalidQuery)
}

fn category_kind(
    connection: &Connection,
    values: &BTreeMap<&str, Value>,
) -> rusqlite::Result<String> {
    connection.query_row(
        "SELECT kind FROM ledger_category WHERE id=?1",
        [integer(values, "category_id")],
        |row| row.get(0),
    )
}

fn validate_transaction(
    connection: &Connection,
    id: Option<i64>,
    desired: &BTreeMap<&str, Value>,
    previous: &BTreeMap<&str, Value>,
    errors: &mut Errors,
) -> rusqlite::Result<()> {
    let kind = text(desired, "kind");
    let date = text(desired, "date");
    if previous
        .get("transfer_group")
        .is_some_and(|group| *group != Value::Null)
    {
        errors.insert("__all__", "Los traspasos enlazados se gestionan juntos. Archiva el traspaso desde la aplicación y crea uno nuevo.".into());
        return Ok(());
    }
    if desired["transfer_group"] != Value::Null
        || (kind.starts_with("transfer_") && kind != text(previous, "kind"))
    {
        errors.insert(
            "transfer_group",
            "Crea el traspaso entre las dos cuentas desde la aplicación.".into(),
        );
        return Ok(());
    }
    let occurrence = integer(previous, "recurring_occurrence_id");
    let changed = |key: &str| previous.get(key) != desired.get(key);
    if occurrence != integer(desired, "recurring_occurrence_id")
        || (occurrence.is_some()
            && ["archived", "amount", "kind", "date", "account_id"]
                .into_iter()
                .any(changed))
    {
        errors.insert("recurring_occurrence", PAYMENT_CHANGE.into());
        return Ok(());
    }
    if let Some(id) = id
        && ["amount", "kind", "category_id", "allocation_revision"]
            .into_iter()
            .any(changed)
        && super::references(
            connection,
            "ledger_transactionallocation",
            "transaction_id",
            id,
        )?
    {
        errors.insert(
            "__all__",
            "Edita el movimiento junto con sus partidas desde la aplicación.".into(),
        );
        return Ok(());
    }
    if integer(desired, "category_id").is_some() {
        let category_kind = category_kind(connection, desired)?;
        let error = if kind.starts_with("transfer_") {
            Some("Los traspasos no llevan categoría.")
        } else if kind != category_kind {
            Some("La categoría no corresponde al tipo de movimiento.")
        } else {
            None
        };
        if let Some(error) = error {
            errors.insert("__all__", error.into());
            return Ok(());
        }
    }
    if let Some(refund) = integer(desired, "refund_for_id") {
        let (target_kind, target_date, transfer, target_archived): (String, String, bool, bool) =
            connection.query_row(
                "SELECT kind, date, transfer_group IS NOT NULL, archived
                 FROM ledger_transaction WHERE id=?1",
                [refund],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?;
        let old = integer(previous, "refund_for_id");
        let error = if kind != "income" {
            Some("Solo un ingreso puede marcarse como reembolso.")
        } else if id == Some(refund) {
            Some("Un movimiento no puede reembolsarse a sí mismo.")
        } else if target_kind != "expense" {
            Some("El reembolso debe apuntar a un gasto.")
        } else if transfer {
            Some("No puedes asociar un reembolso a un traspaso.")
        } else if target_archived && old != Some(refund) {
            Some("No puedes asociar un reembolso a un gasto archivado.")
        } else {
            None
        };
        if let Some(error) = error {
            errors.insert("refund_for", error.into());
            return Ok(());
        }
        if date < target_date.as_str() && (old != Some(refund) || text(previous, "date") != date) {
            errors.insert(
                "date",
                "El reembolso no puede ser anterior al gasto original.".into(),
            );
            return Ok(());
        }
    }
    if let Some(id) = id {
        let (first, active): (Option<String>, bool) = connection.query_row(
            "SELECT MIN(date), COALESCE(MAX(archived=0),0)
             FROM ledger_transaction WHERE refund_for_id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if let Some(first) = first {
            if kind != "expense" {
                errors.insert(
                    "kind",
                    "Un gasto con reembolsos asociados no puede convertirse en ingreso.".into(),
                );
            } else if date > first.as_str() {
                errors.insert(
                    "date",
                    "La fecha del gasto no puede ser posterior a uno de sus reembolsos.".into(),
                );
            } else if integer(desired, "archived") == Some(1)
                && integer(previous, "archived") == Some(0)
                && active
            {
                errors.insert(
                    "archived",
                    "Archiva primero los reembolsos asociados a este gasto.".into(),
                );
            }
        }
    }
    Ok(())
}

#[test]
fn money_errors_follow_the_ledger_form() {
    use AmountParseError::*;
    for (input, error) in [
        ("x", Invalid),
        ("1.001", DecimalPlaces),
        ("1234567890123", WholeDigits),
        ("123456789012345", Digits),
    ] {
        assert_eq!(amount(input), Err(error.form_message()));
    }
}
