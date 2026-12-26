use super::{Connection, Problem as Failure, Result, ledger_balance, money, money_text};
use crate::{
    json_body::digest,
    ledger::{
        AmountParseError, Cents, SqlCents, calendar::complete_date, parse_form_amount, write,
        write_one,
    },
    recurrence_schedule::{materialize_rule_occurrence, read_date},
};
use chrono::NaiveDate;
use rusqlite::types::Value as SqlValue;
use rusqlite::{Error, ErrorCode, OptionalExtension, Transaction, params};
use serde_json::{Map, Value, json};

mod annual;

const MAX_NAME_LENGTH: usize = 100;

type Fields = Map<String, Value>;

pub enum Change {
    Create,
    Edit(i64),
    Assign(i64),
}

pub fn save(
    db: &mut Connection,
    change: Change,
    fields: &Value,
    today: NaiveDate,
) -> Result<(bool, Value)> {
    let fields = fields
        .as_object()
        .ok_or_else(|| invalid("El cuerpo JSON debe ser un objeto."))?;
    write(db, |tx| {
        let (id, created) = match change {
            Change::Create => {
                let (id, created) = create(tx, fields, today)?;
                (id, Some(created))
            }
            Change::Edit(id) => (edit(tx, id, fields)?, None),
            Change::Assign(id) => (allocate(tx, id, fields)?, None),
        };
        Ok((
            created == Some(true),
            action_payload(tx, id, today, created)?,
        ))
    })
}

fn invalid(message: impl Into<String>) -> Failure {
    Failure::Invalid(message.into())
}

#[derive(Clone, PartialEq, Eq)]
struct Details {
    name: String,
    target: Cents,
    date: NaiveDate,
    priority: i64,
    rule: Option<i64>,
    archived: bool,
}

struct Objective {
    id: i64,
    details: Details,
    assigned: Cents,
    revision: i64,
}

const SELECT: &str = "SELECT id, name, CAST(target_amount AS TEXT), target_date, priority,
    CAST(assigned_amount AS TEXT), archived, revision, recurring_rule_id FROM ledger_savingsobjective";

impl Objective {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            details: Details {
                name: row.get(1)?,
                target: row.get::<_, SqlCents>(2)?.0,
                date: read_date(&row.get::<_, String>(3)?)?,
                priority: row.get(4)?,
                archived: row.get(6)?,
                rule: row.get(8)?,
            },
            assigned: row.get::<_, SqlCents>(5)?.0,
            revision: row.get(7)?,
        })
    }

    fn all(db: &Connection) -> rusqlite::Result<Vec<Self>> {
        db.prepare(&format!(
            "{SELECT} ORDER BY archived,priority,target_date,id"
        ))?
        .query_map([], Self::read)?
        .collect()
    }
}

fn objective(db: &Connection, id: i64) -> Result<Objective> {
    db.query_row(&format!("{SELECT} WHERE id=?1"), [id], Objective::read)
        .optional()?
        .ok_or(Failure::Missing)
}

pub(super) fn list(
    db: &Connection,
    balance: Cents,
    today: NaiveDate,
) -> rusqlite::Result<(Vec<Value>, Value)> {
    let rows = Objective::all(db)?;
    let assigned = assigned_total(&rows, None)?;
    let summary = summary(db, balance, &rows, assigned)?;
    let rules = annual::linked(db, &rows)?;
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        let d = row.details;
        let reserve = d
            .rule
            .and_then(|id| rules.get(&id))
            .map(|rule| rule.reserve(db, &d, row.assigned, today))
            .transpose()?;
        let target = reserve.as_ref().map_or(d.target, |r| r.target);
        let date = reserve.as_ref().and_then(|r| r.due).unwrap_or(d.date);
        items.push(json!({
            "id":row.id,"name":d.name,"target_amount":money(target),"target_date":date,"priority":d.priority,
            "assigned_amount":money(row.assigned),"remaining_amount":money((target-row.assigned).max(0)),
            "archived":d.archived,"achieved":row.assigned>=target,"revision":row.revision,
            "recurring_rule_id":d.rule,"annual_reserve":reserve.map(|r|r.payload)
        }));
    }
    Ok((items, summary))
}

fn assigned_total(rows: &[Objective], proposed: Option<(i64, Cents)>) -> rusqlite::Result<Cents> {
    // Reactivating an archived goal counts its assignment in the proposed total.
    let mut total = proposed.map_or(0, |(_, amount)| amount);
    for row in rows {
        if !row.details.archived && proposed.is_none_or(|(id, _)| row.id != id) {
            total = total.checked_add(row.assigned).ok_or(Error::InvalidQuery)?;
        }
    }
    Ok(total)
}

fn summary(
    db: &Connection,
    balance: Cents,
    rows: &[Objective],
    assigned: Cents,
) -> rusqlite::Result<Value> {
    // A proposed total must always be confirmed against the original persisted rows.
    let mut snapshot = rows.iter().collect::<Vec<_>>();
    snapshot.sort_by_key(|row| row.id);
    let objectives = snapshot
        .into_iter()
        .map(|row| {
            json!({
                "archived":row.details.archived,"assigned":money_text(row.assigned),
                "id":row.id,"revision":row.revision
            })
        })
        .collect::<Vec<_>>();
    let token = digest(&json!({
        "ledger_balance":snapshot_money_text(balance,snapshot_balance_scale(db)?),
        "objectives":objectives
    }));
    let eligible = balance.max(0);
    Ok(json!({
        "ledger_balance":money(balance),"eligible_balance":money(eligible),
        "assigned_total":money(assigned),"free_to_assign":money((eligible-assigned).max(0)),
        "overallocated":assigned>eligible,"overallocated_by":money((assigned-eligible).max(0)),
        "confirmation_token":token
    }))
}

fn create(transaction: &Transaction<'_>, fields: &Fields, today: NaiveDate) -> Result<(i64, bool)> {
    enum Draft {
        Annual(i64),
        Manual(Details),
    }

    let key = idempotency_key(fields.get("idempotency_key").unwrap_or(&Value::Null))?;
    let (draft, digest) = if fields.len() == 2
        && let Some(value) = fields.get("recurring_rule_id")
    {
        let rule = value
            .as_i64()
            .filter(|id| *id > 0)
            .ok_or_else(|| invalid("recurring_rule_id: elige un pago anual válido."))?;
        let input = json!({"kind":"annual_reserve","recurring_rule_id":rule});
        (Draft::Annual(rule), digest(&input))
    } else {
        require_fields(
            fields,
            &[
                "name",
                "target_amount",
                "target_date",
                "priority",
                "idempotency_key",
            ],
            &[],
            "El cuerpo debe incluir nombre, importe, fecha, prioridad y clave idempotente.",
        )?;
        let details = Details {
            name: name(fields["name"].as_str())?,
            target: amount(&fields["target_amount"], "target_amount", true)?,
            date: date(&fields["target_date"])?,
            priority: priority(&fields["priority"])?,
            rule: None,
            archived: false,
        };
        let input = json!({
            "name":details.name,"priority":details.priority,
            "target_amount":money_text(details.target),"target_date":details.date,
        });
        (Draft::Manual(details), digest(&input))
    };
    let existing = transaction
        .query_row(
            "SELECT id,create_digest FROM ledger_savingsobjective WHERE idempotency_key=?1",
            [&key],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    if let Some((id, old_digest)) = existing {
        return if old_digest == digest {
            Ok((id, false))
        } else {
            Err(Failure::conflict(
                "idempotency_key_reused",
                "La clave de creación ya se usó con otros datos.",
            ))
        };
    }
    // A replay must not resolve the rule again: it may have changed since creation.
    let details = match draft {
        Draft::Annual(rule) => annual::new_reserve(transaction, rule, today)?,
        Draft::Manual(details) => details,
    };
    // SQLite enforces one objective per annual rule in the same write as the idempotency key.
    let create_failure = |error: Error| {
        if error.sqlite_error_code() != Some(ErrorCode::ConstraintViolation) {
            return Failure::Storage(error);
        }
        if details.rule.is_some() {
            Failure::conflict(
                "annual_rule_already_linked",
                "Ese pago anual ya tiene una meta vinculada.",
            )
        } else {
            Failure::conflict("concurrent_create", "La meta ya se creó en otra solicitud.")
        }
    };
    let target = money_text(details.target);
    write_one(transaction,
        "INSERT INTO ledger_savingsobjective
         (name,target_amount,target_date,priority,assigned_amount,recurring_rule_id,archived,idempotency_key,create_digest,revision)
         VALUES (?1,?2,?3,?4,0,?5,0,?6,?7,0)",
        params![details.name,target,details.date.to_string(),details.priority,details.rule,key,digest],
    ).map_err(create_failure)?;
    let id = transaction.last_insert_rowid();
    if let Some(rule) = details.rule {
        materialize_rule_occurrence(transaction, rule, &target, details.date)
            .map_err(create_failure)?;
    }
    Ok((id, true))
}

fn edit(transaction: &Transaction<'_>, id: i64, fields: &Fields) -> Result<i64> {
    let expected = fields
        .get("expected_revision")
        .ok_or_else(|| invalid("expected_revision es obligatorio."))
        .and_then(revision)?;
    let confirm = confirmation(fields)?;
    let current = objective(transaction, id)?;
    let updates = [
        "name",
        "target_amount",
        "target_date",
        "priority",
        "archived",
        "recurring_rule_id",
    ];
    let updates_valid = fields.keys().all(|key| {
        matches!(
            key.as_str(),
            "expected_revision" | "confirm_overallocation" | "confirmed_snapshot"
        ) || updates.contains(&key.as_str())
    });
    if !updates_valid || !updates.iter().any(|key| fields.contains_key(*key)) {
        return Err(invalid(
            "La actualización contiene campos no permitidos o está vacía.",
        ));
    }
    let mut desired = current.details.clone();
    if let Some(rule) = fields.get("recurring_rule_id") {
        if !rule.is_null() {
            return Err(invalid(
                "Para vincular una meta nueva, prepara la reserva desde el pago anual.",
            ));
        }
        desired.rule = None;
    }
    if desired.rule.is_some()
        && (fields.contains_key("target_amount") || fields.contains_key("target_date"))
    {
        return Err(invalid(
            "El importe y el vencimiento de una meta anual los controla su regla recurrente.",
        ));
    }
    if let Some(value) = fields.get("name") {
        desired.name = name(value.as_str())?;
    }
    if let Some(value) = fields.get("target_amount") {
        desired.target = amount(value, "target_amount", true)?;
    }
    if let Some(value) = fields.get("target_date") {
        desired.date = date(value)?;
    }
    if let Some(value) = fields.get("priority") {
        desired.priority = priority(value)?;
    }
    if let Some(value) = fields.get("archived") {
        desired.archived = value
            .as_bool()
            .ok_or_else(|| invalid("archived: debe ser verdadero o falso."))?;
    }
    validate_snapshot(fields)?;
    if !needs_write(
        current.revision,
        expected,
        current.details == desired,
        "guardar",
    )? {
        return Ok(id);
    }
    if current.details.archived && !desired.archived {
        check_allocation(transaction, id, current.assigned, confirm, fields)?;
    }
    write_one(transaction,
        "UPDATE ledger_savingsobjective
         SET name=?1,target_amount=?2,target_date=?3,priority=?4,recurring_rule_id=?5,archived=?6,revision=revision+1
         WHERE id=?7",
        params![desired.name,money_text(desired.target),desired.date.to_string(),desired.priority,desired.rule,desired.archived,id],
    )?;
    Ok(id)
}

fn allocate(transaction: &Transaction<'_>, id: i64, fields: &Fields) -> Result<i64> {
    require_fields(
        fields,
        &["expected_revision", "assigned_amount"],
        &["confirm_overallocation", "confirmed_snapshot"],
        "Se requieren importe asignado y revisión esperada.",
    )?;
    let expected = revision(&fields["expected_revision"])?;
    let amount = amount(&fields["assigned_amount"], "assigned_amount", false)?;
    let confirm = confirmation(fields)?;
    validate_snapshot(fields)?;
    let current = objective(transaction, id)?;
    if current.details.archived {
        return Err(Failure::conflict(
            "archived",
            "Reactiva la meta antes de cambiar su asignación.",
        ));
    }
    if !needs_write(
        current.revision,
        expected,
        current.assigned == amount,
        "asignar",
    )? {
        return Ok(id);
    }
    if amount > current.assigned {
        check_allocation(transaction, id, amount, confirm, fields)?;
    }
    write_one(
        transaction,
        "UPDATE ledger_savingsobjective SET assigned_amount=?1,revision=revision+1 WHERE id=?2",
        params![money_text(amount), id],
    )?;
    Ok(id)
}

fn needs_write(actual: i64, expected: i64, same: bool, action: &str) -> Result<bool> {
    if actual == expected {
        return Ok(!same);
    }
    if actual.checked_sub(1) == Some(expected) && same {
        return Ok(false);
    }
    Err(Failure::conflict(
        "stale_revision",
        format!("La meta cambió; recarga antes de {action}."),
    ))
}

fn check_allocation(
    connection: &Connection,
    id: i64,
    amount: Cents,
    confirm: bool,
    fields: &Fields,
) -> Result<()> {
    let balance = ledger_balance(connection, None)?;
    let rows = Objective::all(connection)?;
    let assigned = assigned_total(&rows, Some((id, amount)))?;
    if assigned <= balance.max(0) {
        return Ok(());
    }
    let summary = summary(connection, balance, &rows, assigned)?;
    let (code, message) = if confirm {
        let token = fields
            .get("confirmed_snapshot")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
            .ok_or_else(|| {
                invalid("confirmed_snapshot es obligatorio al confirmar una sobreasignación.")
            })?;
        if summary["confirmation_token"] == token {
            return Ok(());
        }
        (
            "allocation_snapshot_changed",
            "El saldo o las metas cambiaron; revisa el resumen actualizado antes de confirmar.",
        )
    } else {
        (
            "over_allocation_confirmation_required",
            "La asignación supera el saldo disponible para asignar.",
        )
    };
    Err(Failure::Conflict(code, message.to_owned(), Some(summary)))
}

fn action_payload(
    connection: &Connection,
    id: i64,
    today: NaiveDate,
    created: Option<bool>,
) -> rusqlite::Result<Value> {
    let (objectives, summary) = list(connection, ledger_balance(connection, None)?, today)?;
    let objective = objectives
        .into_iter()
        .find(|objective| objective["id"] == id)
        .ok_or(Error::QueryReturnedNoRows)?;
    let mut payload = json!({"ok":true,"objective":objective,"summary":summary});
    if let Some(created) = created {
        payload["created"] = json!(created);
    }
    Ok(payload)
}

fn require_fields(
    fields: &Fields,
    required: &[&str],
    optional: &[&str],
    message: &str,
) -> Result<()> {
    if required.iter().all(|key| fields.contains_key(*key))
        && fields
            .keys()
            .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
    {
        return Ok(());
    }
    Err(invalid(message))
}

fn name(value: Option<&str>) -> Result<String> {
    let value = value
        .ok_or_else(|| invalid("name: introduce un nombre."))?
        .trim();
    if value.is_empty() || value.chars().count() > MAX_NAME_LENGTH {
        return Err(invalid("name: debe contener entre 1 y 100 caracteres."));
    }
    Ok(value.to_owned())
}

fn date(value: &Value) -> Result<NaiveDate> {
    let value = value
        .as_str()
        .ok_or_else(|| invalid("target_date: introduce una fecha válida."))?;
    complete_date(value)
        .ok_or_else(|| invalid("target_date: introduce una fecha válida en formato AAAA-MM-DD."))
}

fn priority(value: &Value) -> Result<i64> {
    value
        .as_i64()
        .filter(|value| (1..=3).contains(value))
        .ok_or_else(|| invalid("priority: elige una prioridad de 1 a 3."))
}

fn revision(value: &Value) -> Result<i64> {
    value
        .as_i64()
        .filter(|value| *value >= 0)
        .ok_or_else(|| invalid("expected_revision: la revisión debe ser un entero no negativo."))
}

fn confirmation(fields: &Fields) -> Result<bool> {
    fields
        .get("confirm_overallocation")
        .map_or(Ok(false), |value| {
            value
                .as_bool()
                .ok_or_else(|| invalid("confirm_overallocation: debe ser verdadero o falso."))
        })
}

fn validate_snapshot(fields: &Fields) -> Result<()> {
    if fields
        .get("confirmed_snapshot")
        .is_some_and(|value| !value.is_string())
    {
        return Err(invalid("confirmed_snapshot no es válido."));
    }
    Ok(())
}

fn idempotency_key(value: &Value) -> Result<String> {
    let value = value
        .as_str()
        .ok_or_else(|| invalid("idempotency_key: se requiere un UUID."))?;
    let key = value
        .replace("urn:", "")
        .replace("uuid:", "")
        .trim_matches(['{', '}'])
        .replace('-', "");
    if key.len() != 32 || !key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(invalid("idempotency_key: se requiere un UUID válido."));
    }
    Ok(key.to_ascii_lowercase())
}

fn amount(value: &Value, field: &str, positive: bool) -> Result<Cents> {
    let raw = value
        .as_str()
        .map_or_else(|| value.to_string(), str::to_owned);
    let message = match parse_form_amount(&raw) {
        Ok(amount) if amount > 0 || !positive && amount == 0 => return Ok(amount),
        Ok(_) if positive => "debe ser mayor que cero.",
        Ok(_) => "no puede ser negativo.",
        Err(AmountParseError::Invalid) => "introduce un importe válido.",
        Err(AmountParseError::DecimalPlaces) => "el importe admite como máximo dos decimales.",
        Err(error) => error.form_message(),
    };
    Err(invalid(format!("{field}: {message}")))
}

fn snapshot_balance_scale(connection: &Connection) -> rusqlite::Result<usize> {
    let opening: SqlValue = connection.query_row(
        "SELECT SUM(opening_balance) FROM ledger_account WHERE active=1",
        [],
        |row| row.get(0),
    )?;
    let movement: SqlValue = connection.query_row(
        "SELECT SUM(CASE WHEN tx.kind IN ('expense','transfer_out') THEN -tx.amount ELSE tx.amount END) FROM ledger_transaction tx JOIN ledger_account account ON account.id=tx.account_id WHERE tx.archived=0 AND account.active=1",
        [],
        |row| row.get(0),
    )?;
    let opening_scale = sql_decimal_scale(&opening).unwrap_or(2);
    let movement_scale = sql_decimal_scale(&movement).unwrap_or(2);
    Ok(opening_scale.max(movement_scale))
}

fn sql_decimal_scale(value: &SqlValue) -> Option<usize> {
    match value {
        SqlValue::Null | SqlValue::Integer(0) | SqlValue::Real(0.0) => None,
        SqlValue::Integer(_) => Some(0),
        SqlValue::Real(value) => Some(python_decimal_scale(*value)),
        SqlValue::Text(_) | SqlValue::Blob(_) => None,
    }
}

fn python_decimal_scale(value: f64) -> usize {
    let fixed = format!("{value:.20}");
    let trimmed = fixed.trim_end_matches('0').trim_end_matches('.');
    let significant_digits = trimmed
        .chars()
        .filter(|character| character.is_ascii_digit())
        .skip_while(|character| *character == '0')
        .count();
    if significant_digits <= 15 {
        return trimmed
            .split_once('.')
            .map_or(0, |(_, fraction)| fraction.len());
    }
    let scientific = format!("{value:.14e}");
    let exponent = scientific
        .rsplit_once('e')
        .and_then(|(_, exponent)| exponent.parse::<i32>().ok())
        .unwrap_or(0);
    (14 - exponent).max(0) as usize
}

fn snapshot_money_text(cents: i128, scale: usize) -> String {
    let mut text = money_text(cents);
    match scale {
        0 => text.truncate(text.len() - 3),
        1 => text.truncate(text.len() - 1),
        _ => text.extend(std::iter::repeat_n('0', scale - 2)),
    }
    text
}

#[cfg(test)]
mod snapshot_tests {
    use super::{Failure, amount, json, python_decimal_scale, snapshot_money_text};

    #[test]
    fn objective_amount_distinguishes_range_precision_and_invalid_input() {
        assert_eq!(
            amount(&json!("123456789012"), "target_amount", true).unwrap(),
            12_345_678_901_200
        );
        for (input, message) in [
            ("1234567890123", "12 dígitos"),
            ("123456789012345", "14 dígitos"),
            ("1.234", "dos decimales"),
            ("NaN", "importe válido"),
            ("Infinity", "importe válido"),
        ] {
            assert!(
                matches!(amount(&json!(input), "assigned_amount", false),
                Err(Failure::Invalid(error)) if error.contains(message)),
                "{input}"
            );
        }
    }

    #[test]
    fn snapshot_balance_keeps_django_decimal_aggregate_scale() {
        assert_eq!(snapshot_money_text(2_016_995, 10), "20169.9500000000");
        assert_eq!(snapshot_money_text(131_050, 1), "1310.5");
        assert_eq!(snapshot_money_text(0, 2), "0.00");
        assert_eq!(snapshot_money_text(-7, 2), "-0.07");
        assert_eq!(snapshot_money_text(-50, 1), "-0.5");
        assert_eq!(python_decimal_scale(125.5), 1);
        assert_eq!(python_decimal_scale(14419.95), 10);
    }
}
