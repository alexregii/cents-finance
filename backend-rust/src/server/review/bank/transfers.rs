//! Linking a staged bank row to either a pending counterpart or an existing transfer.
use super::{BankRow, Error, load_bank_row, parse_optional_id, storage};
use backend_rust::ledger::calendar::complete_date;
use backend_rust::ledger::{
    Cents, Movement, bank_transfer_fee, cents_from_sqlite_text, format_cents,
    is_valid_transfer_pair, money_json as amount_json, write_one,
};
use backend_rust::legacy_duplicates::movement_description;
use backend_rust::transaction_fingerprint::transaction_fingerprint;
use backend_rust::transaction_services::load_movement;
use chrono::NaiveDate;
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::{Map, Value, json};

pub fn transfer_candidates(connection: &Connection, id: i64) -> Result<Vec<Value>, Error> {
    let _snapshot = backend_rust::ledger::read_snapshot(connection)?;
    let row = load_bank_row(connection, id)?
        .ok_or_else(|| Error::Missing("Movimiento bancario no encontrado.".into()))?;
    if !reviewable_transfer_row(&row) {
        return Err(Error::Transfer {
            status: 409,
            code: "transfer_unavailable",
            message: "Este apunte ya no está disponible para vincularlo.",
        });
    }
    let origin_amount = cents_from_sqlite_text(&row.amount)?;
    if !can_link(&row, origin_amount) {
        return Ok(Vec::new());
    }
    let date = NaiveDate::parse_from_str(&row.booking_date, "%Y-%m-%d").map_err(storage)?;
    let start = (date - chrono::Duration::days(7)).to_string();
    let end = (date + chrono::Duration::days(7)).to_string();
    let opposite = if row.kind == "expense" {
        "income"
    } else {
        "expense"
    };
    let mut stmt=connection.prepare("SELECT b.id,b.bank_account_id,a.id,a.name,ba.display_name,b.booking_date,b.description,CAST(b.amount AS TEXT),b.kind,b.status,b.possible_transfer,b.transaction_id,b.fee_transaction_id,b.currency FROM ledger_banktransaction b JOIN ledger_bankaccount ba ON ba.id=b.bank_account_id JOIN ledger_account a ON a.id=ba.account_id WHERE a.active=1 AND b.booking_date BETWEEN ?1 AND ?2 AND b.currency=?3 AND b.kind=?4 AND b.status IN ('pending','skipped') AND (b.status='pending' OR b.possible_transfer=1) AND b.id<>?5 AND a.id<>?6 AND b.transaction_id IS NULL AND b.fee_transaction_id IS NULL")?;
    let rows = stmt
        .query_map(
            params![start, end, row.currency, opposite, id, row.account_id],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                ))
            },
        )?
        .collect::<Result<Vec<_>, _>>()?;
    let mut candidates = Vec::new();
    for (other_id, _bank, account_id, account_name, booking, description, amount, _kind) in rows {
        if complete_date(&booking).is_none() {
            continue;
        }
        let other_amount = cents_from_sqlite_text(&amount)?;
        let (debit, credit) = if row.kind == "expense" {
            (origin_amount, other_amount)
        } else {
            (other_amount, origin_amount)
        };
        let Some(fee) = bank_transfer_fee(debit, credit) else {
            continue;
        };
        let origin = side(
            row.account_id,
            &row.account_name,
            &row.booking_date,
            &row.description,
            origin_amount,
            Some(id),
            row.transaction_id,
        );
        let other = side(
            account_id,
            &account_name,
            &booking,
            &description,
            other_amount,
            Some(other_id),
            None,
        );
        let (outgoing, incoming) = if row.kind == "expense" {
            (origin, other)
        } else {
            (other, origin)
        };
        let days = (NaiveDate::parse_from_str(&booking, "%Y-%m-%d").map_err(storage)? - date)
            .num_days()
            .unsigned_abs();
        candidates.push(json!({"candidate_type":"bank_row","candidate_id":other_id.to_string(),"source":"bank","outgoing":outgoing,"incoming":incoming,"transfer_amount":amount_json(credit),"fee_amount":amount_json(fee),"requires_fee_confirmation":fee>0,"days_apart":days}));
    }
    candidates.extend(existing_transfer_candidates(
        connection,
        &row,
        origin_amount,
        date,
        &start,
        &end,
    )?);
    candidates.sort_by_key(|item| {
        (
            item["requires_fee_confirmation"].as_bool().unwrap_or(false),
            item["days_apart"].as_u64().unwrap_or_default(),
            (item["fee_amount"].as_f64().unwrap_or_default() * 100.0).round() as i64,
            item["candidate_type"].as_str().unwrap_or("").to_owned(),
            item["candidate_id"].as_str().unwrap_or("").to_owned(),
        )
    });
    Ok(candidates)
}

fn existing_transfer_candidates(
    connection: &Connection,
    row: &BankRow,
    amount: Cents,
    row_date: NaiveDate,
    start: &str,
    end: &str,
) -> Result<Vec<Value>, Error> {
    let (kind, amount_clause) = if row.kind == "expense" {
        ("transfer_out", "CAST(amount AS REAL)<=CAST(?1 AS REAL)")
    } else {
        ("transfer_in", "amount=?1")
    };
    let sql = format!(
        "SELECT DISTINCT transfer_group FROM ledger_transaction WHERE account_id=?2 AND kind=?3 AND transfer_group IS NOT NULL AND archived=0 AND date BETWEEN ?4 AND ?5 AND {amount_clause} ORDER BY transfer_group"
    );
    let mut groups_stmt = connection.prepare(&sql)?;
    let groups = groups_stmt
        .query_map(params![row.amount, row.account_id, kind, start, end], |r| {
            r.get::<_, String>(0)
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(groups_stmt);
    let mut candidates = Vec::new();
    for group in groups {
        // A stale or malformed group is not a candidate. Keep storage errors
        // visible, and still reject that group if selected directly.
        let pair = match load_transfer_pair(connection, &group) {
            Err(Error::Transfer { status: 409, .. }) => continue,
            result => result?,
        };
        let matched = transfer_leg(row, &pair);
        let matched_date = NaiveDate::parse_from_str(&matched.date, "%Y-%m-%d").map_err(storage)?;
        if (row_date - matched_date).num_days().unsigned_abs() > 7 {
            continue;
        }
        if transfer_leg_claimed(connection, row.id, matched.id)? {
            continue;
        }
        let Some(fee) = bank_transfer_fee(amount, matched.amount) else {
            continue;
        };
        if row.kind == "income" && fee != 0 {
            continue;
        }
        let outgoing = transfer_movement_side(connection, &pair.0)?;
        let incoming = transfer_movement_side(connection, &pair.1)?;
        let days = abs_date_days(&pair.0.date, &pair.1.date)?;
        candidates.push(json!({
            "candidate_type":"transfer_group", "candidate_id":canonical_uuid(&group), "source":"existing_pair",
            "outgoing":outgoing, "incoming":incoming, "transfer_amount":amount_json(pair.1.amount),
            "fee_amount":amount_json(fee), "requires_fee_confirmation":fee>0,
            "days_apart":days,
        }));
    }
    Ok(candidates)
}

fn transfer_movement_side(connection: &Connection, movement: &Movement) -> Result<Value, Error> {
    let (name, description): (String, String) = connection.query_row(
        "SELECT account.name, movement.description FROM ledger_transaction movement
         JOIN ledger_account account ON account.id=movement.account_id WHERE movement.id=?1",
        [movement.id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(side(
        movement.account_id,
        &name,
        &movement.date,
        &description,
        movement.amount,
        None,
        Some(movement.id),
    ))
}

fn transfer_leg_claimed(connection: &Connection, row_id: i64, leg_id: i64) -> Result<bool, Error> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_banktransaction WHERE transaction_id=?1 AND id<>?2)",
        params![leg_id, row_id], |row| row.get(0),
    ).map_err(Error::from)
}

fn abs_date_days(left: &str, right: &str) -> Result<u64, Error> {
    let left = NaiveDate::parse_from_str(left, "%Y-%m-%d").map_err(storage)?;
    let right = NaiveDate::parse_from_str(right, "%Y-%m-%d").map_err(storage)?;
    Ok((left - right).num_days().unsigned_abs())
}

fn compact_group(value: &str) -> String {
    value
        .trim_matches(['{', '}'])
        .replace('-', "")
        .to_ascii_lowercase()
}

fn canonical_uuid(value: &str) -> String {
    backend_rust::ledger::canonical_uuid(value.trim_matches(['{', '}']))
        .unwrap_or_else(|| value.to_owned())
}
pub(super) fn transfer_action(
    connection: &mut Connection,
    id: i64,
    payload: &Map<String, Value>,
) -> Result<(Vec<i64>, String, String), Error> {
    let confirm_fee = payload
        .get("confirm_fee")
        .map(Value::as_bool)
        .unwrap_or(Some(false))
        .ok_or(Error::Transfer {
            status: 400,
            code: "transfer_fee_confirmation",
            message: "La confirmación de la comisión no es válida.",
        })?;
    let candidate_type = payload
        .get("candidate_type")
        .and_then(Value::as_str)
        .unwrap_or("");
    let raw_candidate = payload.get("candidate_id");
    let candidate = raw_candidate.and_then(Value::as_str);
    let other_id = if candidate_type == "bank_row" {
        Some(
            parse_optional_id(raw_candidate, "La fila bancaria seleccionada no es válida.")?
                .ok_or_else(invalid_entry)?,
        )
    } else {
        None
    };
    let mut tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let origin = load_bank_row(&tx, id)?
        .ok_or_else(|| Error::Missing("Movimiento bancario no encontrado.".into()))?;
    // A retry must identify the other leg, even after both rows were imported.
    if other_id == Some(id) {
        return Err(Error::Transfer {
            status: 400,
            code: "transfer_same_entry",
            message: "Selecciona un apunte bancario distinto.",
        });
    }
    let origin_group = linked_transfer_group(&tx, &origin)?;
    if !reviewable_transfer_row(&origin) {
        if origin.status == "imported"
            && let Some(group) = origin_group
        {
            let pair = load_transfer_pair(&tx, &group)?;
            validate_transfer_origin(&origin, &pair)?;
            // The public retry contract only recognizes the emitted canonical identifier.
            if candidate_type == "transfer_group"
                && candidate == Some(canonical_uuid(&group).as_str())
            {
                return Ok((
                    vec![id],
                    "El traspaso ya estaba enlazado.".into(),
                    String::new(),
                ));
            }
            if let Some(other_id) = other_id {
                let other = load_bank_row(&tx, other_id)?.ok_or(Error::Transfer {
                    status: 409,
                    code: "transfer_other_unavailable",
                    message: "El otro apunte bancario ya no está disponible.",
                })?;
                if other.status == "imported" && matches_transfer_leg(&other, &pair) {
                    return Ok((
                        vec![id, other_id],
                        "El traspaso ya estaba enlazado.".into(),
                        String::new(),
                    ));
                }
            }
        }
        return Err(Error::Transfer {
            status: 409,
            code: "transfer_unavailable",
            message: "Este apunte ya no está disponible para vincularlo.",
        });
    }
    let origin_amount = cents_from_sqlite_text(&origin.amount)?;
    validate_entry(&origin, origin_amount)?;
    if candidate_type == "transfer_group" {
        let invalid = || Error::Transfer {
            status: 400,
            code: "transfer_invalid",
            message: "El traspaso seleccionado no es válido.",
        };
        let group = compact_group(candidate.ok_or_else(invalid)?);
        if group.len() != 32 || !group.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(invalid());
        }
        let pair = load_transfer_pair(&tx, &group)?;
        link_existing_transfer(&tx, &origin, &pair, confirm_fee)?;
        tx.commit()?;
        return Ok((
            vec![id],
            "Origen bancario enlazado al traspaso existente.".into(),
            String::new(),
        ));
    }
    let other_id = other_id.ok_or(Error::Transfer {
        status: 400,
        code: "transfer_select",
        message: "Selecciona otro apunte bancario o un traspaso existente.",
    })?;
    let other = load_bank_row(&tx, other_id)?.ok_or(Error::Transfer {
        status: 409,
        code: "transfer_other_unavailable",
        message: "El otro apunte bancario ya no está disponible.",
    })?;
    // Check both rows before handling a partially linked transfer.
    let other_amount = cents_from_sqlite_text(&other.amount)?;
    validate_entry(&other, other_amount)?;
    let other_group = linked_transfer_group(&tx, &other)?;
    if origin.transaction_id.is_some() || other.transaction_id.is_some() {
        if origin.transaction_id.is_some()
            && other.transaction_id.is_some()
            && (origin_group.is_none() || origin_group != other_group)
        {
            return Err(Error::Transfer {
                status: 409,
                code: "transfer_already_linked",
                message: "Estos apuntes ya están vinculados a otros movimientos.",
            });
        }
        let group = origin_group.or(other_group).ok_or(Error::Transfer {
            status: 409,
            code: "transfer_individual",
            message: "Uno de los apuntes ya se importó como movimiento individual.",
        })?;
        let pair = load_transfer_pair(&tx, &group)?;
        // A stored link can be stale. Recheck both sides in this transaction
        // and finish any pending rows before telling the client to remove them.
        for row in [&origin, &other] {
            if row.transaction_id.is_some() {
                validate_transfer_origin(row, &pair)?;
            }
            link_existing_transfer(&tx, row, &pair, confirm_fee)?;
        }
        tx.commit()?;
        return Ok((
            vec![id, other_id],
            "Las dos filas quedaron enlazadas al par existente.".into(),
            String::new(),
        ));
    }
    if !reviewable_transfer_row(&other) {
        return Err(Error::Transfer {
            status: 409,
            code: "transfer_reviewed",
            message: "Uno de los apuntes ya no está pendiente de revisión.",
        });
    }
    if origin.kind == other.kind || origin.account_id == other.account_id {
        return Err(Error::Transfer {
            status: 400,
            code: "transfer_direction",
            message: "Selecciona un cargo y un abono de cuentas distintas.",
        });
    }
    let date1 = NaiveDate::parse_from_str(&origin.booking_date, "%Y-%m-%d").map_err(storage)?;
    let date2 = NaiveDate::parse_from_str(&other.booking_date, "%Y-%m-%d").map_err(storage)?;
    if (date1 - date2).num_days().unsigned_abs() > 7 {
        return Err(Error::Transfer {
            status: 400,
            code: "transfer_dates",
            message: "Las fechas de los dos apuntes difieren en más de 7 días.",
        });
    }
    let (out, inc, out_c, in_c) = if origin.kind == "expense" {
        (&origin, &other, origin_amount, other_amount)
    } else {
        (&other, &origin, other_amount, origin_amount)
    };
    let fee = bank_transfer_fee(out_c, in_c).ok_or(Error::Transfer {
        status: 400,
        code: "transfer_negative_fee",
        message: "El abono supera al cargo. La diferencia no puede ser una comisión.",
    })?;
    if fee > 0 && !confirm_fee {
        return Err(Error::Transfer {
            status: 400,
            code: "transfer_confirm_fee",
            message: "Confirma que la diferencia entre el cargo y el abono es una comisión bancaria.",
        });
    }
    let amount_cents = i64::try_from(in_c).map_err(storage)?;
    let description = movement_description(&out.description);
    let (out_tx, in_tx, _group) = backend_rust::transaction_services::create_transfer(
        &mut tx,
        backend_rust::transaction_services::TransferInput {
            source_account: out.account_id,
            target_account: inc.account_id,
            amount_cents,
            date: &out.booking_date,
            target_date: Some(&inc.booking_date),
            description: &description,
            notes: "",
            source: "enable_banking",
        },
    )?;
    let fee_id = create_transfer_fee(&tx, out, fee)?;
    link_bank_transfer_row(&tx, out, out_tx, fee_id)?;
    link_bank_transfer_row(&tx, inc, in_tx, None)?;
    tx.commit()?;
    Ok((
        vec![origin.id, other.id],
        if fee == 0 {
            "Traspaso bancario enlazado.".into()
        } else {
            "Traspaso enlazado; comisión registrada como gasto.".into()
        },
        String::new(),
    ))
}

pub(super) fn invalid_entry() -> Error {
    Error::Transfer {
        status: 400,
        code: "transfer_entry_invalid",
        message: "El apunte bancario seleccionado no es válido.",
    }
}

fn validate_entry(row: &BankRow, amount: Cents) -> Result<(), Error> {
    if row.currency != "EUR" {
        return Err(Error::Transfer {
            status: 400,
            code: "transfer_currency",
            message: "Solo puedes vincular traspasos en euros.",
        });
    }
    if !row.valid_booking(amount) {
        return Err(invalid_entry());
    }
    Ok(())
}

pub(super) fn can_link(row: &BankRow, amount: Cents) -> bool {
    reviewable_transfer_row(row)
        && validate_entry(row, amount).is_ok()
        && row.transaction_id.is_none()
        && row.fee_transaction_id.is_none()
}

fn reviewable_transfer_row(row: &BankRow) -> bool {
    row.status == "pending" || (row.status == "skipped" && row.possible_transfer)
}

fn linked_transfer_group(connection: &Connection, row: &BankRow) -> Result<Option<String>, Error> {
    let Some(id) = row.transaction_id else {
        return Ok(None);
    };
    connection
        .query_row(
            "SELECT transfer_group FROM ledger_transaction WHERE id=?1",
            [id],
            |result| result.get(0),
        )
        .map_err(Error::from)
}

fn load_transfer_pair(connection: &Connection, group: &str) -> Result<(Movement, Movement), Error> {
    let invalid = || Error::Transfer {
        status: 409,
        code: "transfer_changed",
        message: "El traspaso seleccionado ya no es válido.",
    };
    let mut statement = connection.prepare(
        "SELECT id FROM ledger_transaction WHERE lower(replace(transfer_group,'-',''))=?1 ORDER BY id LIMIT 3"
    )?;
    let ids = statement
        .query_map([compact_group(group)], |row| row.get::<_, i64>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let &[first, second] = ids.as_slice() else {
        return Err(invalid());
    };
    let first = load_movement(connection, first).map_err(storage)?;
    let second = load_movement(connection, second).map_err(storage)?;
    let (outgoing, incoming) = if first.kind == "transfer_out" {
        (first, second)
    } else {
        (second, first)
    };
    if !is_valid_transfer_pair(&outgoing, &incoming)
        || complete_date(&outgoing.date).is_none()
        || complete_date(&incoming.date).is_none()
    {
        return Err(invalid());
    }
    if outgoing.archived {
        return Err(Error::Transfer {
            status: 409,
            code: "transfer_archived",
            message: "No puedes vincular un traspaso archivado.",
        });
    }
    Ok((outgoing, incoming))
}

fn transfer_leg<'a>(row: &BankRow, pair: &'a (Movement, Movement)) -> &'a Movement {
    if row.kind == "expense" {
        &pair.0
    } else {
        &pair.1
    }
}

fn matches_transfer_leg(row: &BankRow, pair: &(Movement, Movement)) -> bool {
    let leg = transfer_leg(row, pair);
    row.transaction_id == Some(leg.id) && row.account_id == leg.account_id
}

fn validate_transfer_origin(row: &BankRow, pair: &(Movement, Movement)) -> Result<(), Error> {
    if !matches_transfer_leg(row, pair) {
        return Err(Error::Transfer {
            status: 409,
            code: "transfer_wrong_entry",
            message: "El apunte importado no corresponde a este traspaso.",
        });
    }
    Ok(())
}

fn link_existing_transfer(
    tx: &Connection,
    row: &BankRow,
    pair: &(Movement, Movement),
    confirm_fee: bool,
) -> Result<(), Error> {
    let matched = transfer_leg(row, pair);
    if matched.account_id != row.account_id {
        return Err(Error::Transfer {
            status: 409,
            code: "transfer_account",
            message: "El traspaso no corresponde a la cuenta de este apunte.",
        });
    }
    if abs_date_days(&row.booking_date, &matched.date)? > 7 {
        return Err(Error::Transfer {
            status: 409,
            code: "transfer_date_changed",
            message: "La fecha del apunte difiere en más de 7 días de la del traspaso.",
        });
    }
    let row_amount = cents_from_sqlite_text(&row.amount)?;
    if row.kind == "income" && row_amount != matched.amount {
        return Err(Error::Transfer {
            status: 400,
            code: "transfer_credit",
            message: "El importe del abono no coincide con el traspaso registrado manualmente.",
        });
    }
    let fee = bank_transfer_fee(row_amount, matched.amount).ok_or(Error::Transfer {
        status: 400,
        code: "transfer_debit",
        message: "El cargo bancario es menor que el importe del traspaso registrado manualmente.",
    })?;
    if transfer_leg_claimed(tx, row.id, matched.id)? {
        return Err(Error::Transfer {
            status: 409,
            code: "transfer_claimed",
            message: "Este apunte del traspaso ya está vinculado a otro movimiento bancario.",
        });
    }
    if row.transaction_id.is_some_and(|id| id != matched.id) {
        return Err(Error::Transfer {
            status: 409,
            code: "transfer_linked",
            message: "Este apunte ya está vinculado a otro movimiento.",
        });
    }
    let imported = row.status == "imported" && row.transaction_id == Some(matched.id);
    let mismatch = || Error::Transfer {
        status: 409,
        code: "transfer_fee_mismatch",
        message: "La comisión vinculada no coincide con la vista previa.",
    };
    if let Some(fee_id) = row.fee_transaction_id {
        let movement = load_movement(tx, fee_id).map_err(storage)?;
        if fee == 0
            || movement.amount != fee
            || movement.archived
            || movement.kind != "expense"
            || movement.account_id != row.account_id
        {
            return Err(mismatch());
        }
    } else if imported && fee > 0 {
        return Err(mismatch());
    }
    if imported {
        return Ok(());
    }
    if fee > 0 && !confirm_fee {
        return Err(Error::Transfer {
            status: 400,
            code: "transfer_confirm_fee",
            message: "Confirma que la diferencia entre el cargo y el abono es una comisión bancaria.",
        });
    }
    let fee_id = match row.fee_transaction_id {
        Some(id) => Some(id),
        None => create_transfer_fee(tx, row, fee)?,
    };
    link_bank_transfer_row(tx, row, matched.id, fee_id)
}

fn create_transfer_fee(tx: &Connection, row: &BankRow, fee: Cents) -> Result<Option<i64>, Error> {
    if fee == 0 {
        return Ok(None);
    }
    let description = if row.description.is_empty() {
        "Comisión del traspaso".to_owned()
    } else {
        movement_description(&format!("Comisión del traspaso: {}", row.description))
    };
    let fp = transaction_fingerprint(
        row.account_id,
        &row.booking_date,
        &description,
        fee,
        "expense",
    );
    let fee_id = tx.prepare(
        "INSERT INTO ledger_transaction (kind,amount,account_id,date,description,category_id,refund_for_id,notes,
            source,transfer_group,recurring_occurrence_id,fingerprint,archived,created_at,updated_at,allocation_revision)
         VALUES ('expense',?1,?2,?3,?4,NULL,NULL,'','enable_banking',NULL,NULL,?5,0,
               strftime('%Y-%m-%d %H:%M:%f','now'),strftime('%Y-%m-%d %H:%M:%f','now'),0)",
    )?
    .insert(params![format_cents(fee), row.account_id, row.booking_date, description, fp])?;
    backend_rust::financial_read_models::invalidate_aggregates(tx, fee_id).map_err(storage)?;
    Ok(Some(fee_id))
}

fn link_bank_transfer_row(
    tx: &Connection,
    row: &BankRow,
    transaction_id: i64,
    fee_id: Option<i64>,
) -> Result<(), Error> {
    if !reviewable_transfer_row(row) {
        return Err(Error::Transfer {
            status: 409,
            code: "transfer_unavailable",
            message: "Este apunte ya no está disponible para vincularlo.",
        });
    }
    write_one(
        tx,
        "UPDATE ledger_banktransaction
             SET transaction_id=?1,fee_transaction_id=?2,status='imported',possible_transfer=0
             WHERE id=?3 AND transaction_id IS ?4 AND fee_transaction_id IS ?5
               AND (status='pending' OR (status='skipped' AND possible_transfer=1))",
        params![
            transaction_id,
            fee_id,
            row.id,
            row.transaction_id,
            row.fee_transaction_id
        ],
    )?;
    Ok(())
}

fn side(
    account_id: i64,
    account_name: &str,
    date: &str,
    description: &str,
    amount: Cents,
    bank_id: Option<i64>,
    transaction_id: Option<i64>,
) -> Value {
    json!({"bank_transaction_id":bank_id,"transaction_id":transaction_id,"account":{"id":account_id,"name":account_name},"booking_date":date,"description":description,"amount":amount_json(amount)})
}
