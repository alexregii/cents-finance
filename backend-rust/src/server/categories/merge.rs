//! Category merge, persisted before-images and conditional undo.
use super::{
    Error, Result, category, error_field, id_list, impact, invalidate_category_aggregates,
    strict_id,
};
use backend_rust::financial_read_models::invalidate_aggregates;
use backend_rust::ledger::{
    Cents, cents_from_sqlite_text, format_cents as decimal_text, read_snapshot,
};
use chrono::{DateTime, NaiveDateTime, SecondsFormat, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

struct Selection {
    sources: Vec<i64>,
    destination: i64,
}

impl Selection {
    fn parse(payload: &Value) -> Result<Self> {
        let items = match payload.get("source_ids") {
            None => Some(Vec::new()),
            Some(values) => values
                .as_array()
                .and_then(|values| values.iter().map(strict_id).collect()),
        };
        let Some(sources) = items else {
            return Err(error_field(
                "source_ids",
                "La selección de categorías no es válida.",
            ));
        };
        if sources.iter().collect::<HashSet<_>>().len() != sources.len() {
            return Err(error_field(
                "source_ids",
                "La selección contiene categorías repetidas.",
            ));
        }
        let Some(destination) = strict_id(&payload["destination_id"]) else {
            return Err(error_field(
                "destination_id",
                "Selecciona una categoría de destino válida.",
            ));
        };
        Ok(Self {
            sources,
            destination,
        })
    }
}

fn validate(db: &Connection, selection: &Selection, preview: bool) -> Result {
    let destination = category(db, selection.destination)?;
    if preview && destination.is_null() {
        return Err(Error::Missing);
    }
    if selection.sources.contains(&selection.destination) {
        return Err(error_field(
            "source_ids",
            "La categoría de destino no puede incluirse entre los orígenes.",
        ));
    }
    if destination.is_null() {
        return Err(Error::MissingDestination);
    }
    let ids = json!(selection.sources).to_string();
    let (found, inactive, wrong_kind, has_children): (i64,bool,bool,bool) = db.query_row(
        "SELECT COUNT(*), COUNT(*) FILTER(WHERE NOT active)>0, COUNT(*) FILTER(WHERE kind<>?2)>0,
          EXISTS(SELECT 1 FROM ledger_category WHERE parent_id IN (SELECT value FROM json_each(?1)) AND active)
         FROM ledger_category WHERE id IN (SELECT value FROM json_each(?1))",
        params![ids, destination["kind"].as_str()],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    if found != selection.sources.len() as i64 {
        return Err(error_field(
            "source_ids",
            "Una categoría seleccionada ya no existe.",
        ));
    }
    if found == 0 {
        return Err(error_field(
            "source_ids",
            "Selecciona al menos una categoría para fusionar.",
        ));
    }
    if destination["active"] != true || inactive {
        return Err(error_field(
            "source_ids",
            "Solo se pueden fusionar categorías activas.",
        ));
    }
    if wrong_kind {
        return Err(error_field(
            "destination_id",
            "No se pueden mezclar ingresos y gastos.",
        ));
    }
    if has_children {
        return Err(error_field(
            "source_ids",
            "No se puede fusionar una categoría con subcategorías activas.",
        ));
    }
    Ok(destination)
}

fn conflicts(
    db: &Connection,
    selection: &Selection,
) -> rusqlite::Result<(Vec<String>, Vec<String>)> {
    let mut ids = selection.sources.clone();
    ids.push(selection.destination);
    let list = json!(ids).to_string();
    let values = |sql: &str| {
        db.prepare(sql)?
            .query_map([&list], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()
    };
    Ok((
        values("SELECT substr(month,1,7) FROM ledger_budget WHERE category_id IN (SELECT value FROM json_each(?1))
            GROUP BY month HAVING count(*)>1 ORDER BY month")?,
        values("SELECT normalized_description || ' · ' || kind FROM ledger_categoryrule WHERE category_id IN (SELECT value FROM json_each(?1))
            GROUP BY normalized_description,kind HAVING count(*)>1 ORDER BY normalized_description,kind")?,
    ))
}

const TOTALS: &[&str] = &[
    "transactions",
    "budgets",
    "rules",
    "imports",
    "bank_transactions",
    "predictions",
];

pub fn preview(db: &Connection, payload: &Value) -> Result {
    let selection = &Selection::parse(payload)?;
    let _snapshot = read_snapshot(db)?;
    let mut result = preview_for(db, selection)?;
    if payload["include_impact_version"] == true {
        result["impact_version"] = impact_version(db, selection)?.into();
    }
    Ok(result)
}

fn preview_for(db: &Connection, selection: &Selection) -> Result {
    let destination = validate(db, selection, true)?;
    let ids = id_list(
        db,
        "SELECT c.id FROM ledger_category c LEFT JOIN ledger_category p ON p.id=c.parent_id
         WHERE c.id IN (SELECT value FROM json_each(?1)) ORDER BY c.kind,p.name,c.name",
        [json!(selection.sources).to_string()],
    )?;
    let sources = ids
        .into_iter()
        .map(|id| impact(db, id))
        .collect::<Result<Vec<_>>>()?;
    let totals: serde_json::Map<_, _> = TOTALS
        .iter()
        .map(|&key| {
            (
                key.to_owned(),
                json!(
                    sources
                        .iter()
                        .filter_map(|row| row[key].as_i64())
                        .sum::<i64>()
                ),
            )
        })
        .collect();
    let (budgets, rules) = conflicts(db, selection)?;
    Ok(
        json!({"ok":true,"destination":destination,"sources":sources,
        "totals":totals,"budget_conflicts":budgets,"rule_conflicts":rules,"can_merge":budgets.is_empty() && rules.is_empty()}),
    )
}

struct Reference {
    key: &'static str,
    table: &'static str,
    order: &'static str,
    updated: bool,
}

const REFERENCES: &[Reference] = &[
    Reference {
        key: "budgets",
        table: "ledger_budget",
        order: "month DESC",
        updated: false,
    },
    Reference {
        key: "rules",
        table: "ledger_categoryrule",
        order: "description",
        updated: false,
    },
    Reference {
        key: "imports",
        table: "ledger_importrow",
        order: "row_number",
        updated: false,
    },
    Reference {
        key: "bank_transactions",
        table: "ledger_banktransaction",
        order: "booking_date DESC,created_at DESC",
        updated: false,
    },
    Reference {
        key: "predictions",
        table: "ledger_categoryprediction",
        order: "id",
        updated: true,
    },
];

impl Reference {
    // Older before-images omit lifecycle information. Treat only ordinary,
    // unlinked pending rows as unchanged when the field is absent.
    fn review_state(&self) -> Option<&'static str> {
        match self.key {
            "imports" => {
                Some("NULLIF(json_array(status,transaction_id),json_array('pending',NULL))")
            }
            "bank_transactions" => Some(
                "NULLIF(json_array(status,transaction_id,fee_transaction_id),json_array('pending',NULL,NULL))",
            ),
            _ => None,
        }
    }
}

// One ordered pass over affected movements and all their parts. A different
// allocation to a third category can turn a split into a single category.
fn impact_version(db: &Connection, selection: &Selection) -> rusqlite::Result<String> {
    let ids = json!(selection.sources).to_string();
    let mut digest = Sha256::new();
    digest.update(json!(selection.destination).to_string());
    let mut scan = |sql: &str| -> rusqlite::Result<()> {
        let mut statement = db.prepare(sql)?;
        let mut rows = statement.query([&ids])?;
        while let Some(row) = rows.next()? {
            digest.update(row.get::<_, String>(0)?);
        }
        Ok(())
    };
    scan("WITH sources(id) AS (SELECT value FROM json_each(?1)),
            affected(id) AS (
              SELECT id FROM ledger_transaction WHERE category_id IN sources
              UNION SELECT transaction_id FROM ledger_transactionallocation WHERE category_id IN sources)
          SELECT json_array(t.id,t.category_id,t.kind,t.amount,t.date,t.account_id,t.archived,t.description,
                    t.allocation_revision,a.id,a.position,a.category_id,a.amount)
          FROM affected f JOIN ledger_transaction t ON t.id=f.id
          LEFT JOIN ledger_transactionallocation a ON a.transaction_id=t.id
          ORDER BY t.id,a.position,a.id")?;
    for reference in REFERENCES {
        let state = reference.review_state().unwrap_or("NULL");
        scan(&format!(
            "SELECT json_array('{}',id,category_id,{state}) FROM {}
                       WHERE category_id IN (SELECT value FROM json_each(?1)) ORDER BY id",
            reference.key, reference.table
        ))?;
    }
    Ok(format!("{:x}", digest.finalize()))
}

fn utc_db() -> String {
    datetime_for_db(Utc::now())
}

fn datetime_for_db(time: DateTime<Utc>) -> String {
    let format = if time.timestamp_subsec_micros() == 0 {
        "%Y-%m-%d %H:%M:%S"
    } else {
        "%Y-%m-%d %H:%M:%S%.6f"
    };
    time.format(format).to_string()
}

fn cents(amount: &str) -> rusqlite::Result<Cents> {
    cents_from_sqlite_text(amount).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })
}

fn instant(value: &str) -> rusqlite::Result<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .map(|value| value.to_utc())
        .or_else(|_| {
            NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f")
                .map(|value| value.and_utc())
        })
        .map_err(|_| rusqlite::Error::InvalidQuery)
}

fn datetime_for_snapshot(value: &str) -> rusqlite::Result<String> {
    let time = instant(value)?;
    let format = if time.timestamp_subsec_micros() == 0 {
        SecondsFormat::Secs
    } else {
        SecondsFormat::Micros
    };
    Ok(time.to_rfc3339_opts(format, false))
}

struct Movement {
    category: Option<i64>,
    kind: String,
    amount: String,
    revision: i64,
}

fn movement(db: &Connection, id: i64) -> rusqlite::Result<Option<Movement>> {
    db.query_row("SELECT category_id,kind,CAST(amount AS TEXT),allocation_revision FROM ledger_transaction WHERE id=?1", [id],
        |row| Ok(Movement { category:row.get(0)?, kind:row.get(1)?, amount:row.get(2)?, revision:row.get(3)? }))
        .optional()
}

fn movement_snapshot(db: &Connection, id: i64) -> rusqlite::Result<Value> {
    let movement = movement(db, id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
    Ok(
        json!({"id":id,"category":movement.category,"kind":movement.kind,
        "amount":decimal_text(cents(&movement.amount)?),"allocations":[]}),
    )
}

fn allocations(db: &Connection, id: i64) -> rusqlite::Result<Vec<Value>> {
    db.prepare("SELECT category_id,CAST(amount AS TEXT),position FROM ledger_transactionallocation WHERE transaction_id=?1 ORDER BY position,id")?
        .query_map([id], |row| Ok((row.get::<_, Option<i64>>(0)?,row.get::<_, String>(1)?,row.get::<_, i64>(2)?)))?
        .map(|row| {
            let (category,amount,position) = row?;
            Ok(json!({"category":category,"amount":decimal_text(cents(&amount)?),"position":position}))
        }).collect()
}

fn field_id(value: &Value) -> rusqlite::Result<i64> {
    value.as_i64().ok_or(rusqlite::Error::InvalidQuery)
}

fn array(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn record_movement(
    db: &Connection,
    id: i64,
    indexes: &mut HashMap<i64, usize>,
    records: &mut Vec<Value>,
    with_allocations: bool,
) -> rusqlite::Result<()> {
    let index = match indexes.entry(id) {
        std::collections::hash_map::Entry::Occupied(entry) => *entry.get(),
        std::collections::hash_map::Entry::Vacant(entry) => {
            let index = *entry.insert(records.len());
            records.push(movement_snapshot(db, id)?);
            index
        }
    };
    if with_allocations && array(&records[index]["allocations"]).is_empty() {
        records[index]["allocations"] = json!(allocations(db, id)?);
    }
    Ok(())
}

fn replace_parts(db: &Connection, id: i64, parts: &[Value]) -> rusqlite::Result<()> {
    db.execute(
        "DELETE FROM ledger_transactionallocation WHERE transaction_id=?1",
        [id],
    )?;
    for part in parts {
        let amount = part["amount"]
            .as_str()
            .ok_or(rusqlite::Error::InvalidQuery)?;
        db.execute("INSERT INTO ledger_transactionallocation (transaction_id,category_id,amount,position) VALUES (?1,?2,?3,?4)",
            params![id,part["category"].as_i64(),amount,field_id(&part["position"])?])?;
    }
    Ok(())
}

fn set_movement_category(
    db: &Connection,
    id: i64,
    category: Option<i64>,
    changed_parts: bool,
) -> rusqlite::Result<()> {
    db.execute("UPDATE ledger_transaction SET category_id=?1,allocation_revision=allocation_revision+?2,updated_at=?3 WHERE id=?4",
        params![category,changed_parts,utc_db(),id])?;
    invalidate_aggregates(db, id)
}

fn merge_parts(parts: &[Value], selection: &Selection) -> rusqlite::Result<Vec<Value>> {
    let mut groups = Vec::<(Option<i64>, Cents, i64)>::new();
    for part in parts {
        let mut id = part["category"].as_i64();
        if id.is_some_and(|id| selection.sources.contains(&id)) {
            id = Some(selection.destination);
        }
        let amount = cents(
            part["amount"]
                .as_str()
                .ok_or(rusqlite::Error::InvalidQuery)?,
        )?;
        let position = field_id(&part["position"])?;
        if let Some(group) = groups.iter_mut().find(|group| group.0 == id) {
            group.1 += amount;
            group.2 = group.2.min(position);
        } else {
            groups.push((id, amount, position));
        }
    }
    groups.sort_by_key(|group| group.2);
    Ok(groups
        .into_iter()
        .enumerate()
        .map(|(position, (category, amount, _))| {
            json!({
                "category":category,"amount":decimal_text(amount),"position":position
            })
        })
        .collect())
}

pub fn apply(db: &mut Connection, payload: &Value, user: Option<i64>) -> Result {
    let selection = Selection::parse(payload)?;
    super::write(db, |tx| {
        // Older callers do not send a preview. When present it must still
        // describe the categories and counts the user just reviewed.
        if let Some(expected) = payload.get("expected") {
            let current = preview_for(tx, &selection)?;
            let sources = array(&current["sources"])
                .iter()
                .map(|row| &row["category"])
                .collect::<Vec<_>>();
            if expected["destination"] != current["destination"]
                || expected["sources"] != json!(sources)
                || expected["totals"] != current["totals"]
                || (expected.get("impact_version").is_some()
                    && expected["impact_version"] != impact_version(tx, &selection)?)
            {
                return Err(Error::Invalid(
                    "Las categorías o su uso han cambiado. Revisa el impacto de nuevo.".into(),
                ));
            }
        }
        merge(tx, &selection, user)
    })
}

fn merge(tx: &Connection, selection: &Selection, user: Option<i64>) -> Result {
    validate(tx, selection, false)?;
    let (budgets, rules) = conflicts(tx, selection)?;
    if !budgets.is_empty() || !rules.is_empty() {
        let mut errors = serde_json::Map::new();
        if !budgets.is_empty() {
            errors.insert(
                "budgets".into(),
                json!(["Resuelve los presupuestos duplicados antes de fusionar."]),
            );
        }
        if !rules.is_empty() {
            errors.insert(
                "rules".into(),
                json!(["Resuelve las reglas duplicadas antes de fusionar."]),
            );
        }
        return Err(Error::Conflicts(errors));
    }
    let mut snapshot = json!({"categories":[],"transactions":[],"budgets":[],"rules":[],"imports":[],"bank_transactions":[],"predictions":[]});
    let mut records = Vec::new();
    let mut indexes = HashMap::new();
    let mut sources = selection.sources.clone();
    sources.sort_unstable();
    let destination = selection.destination;
    for id in sources {
        let (active, previous, deactivated): (bool, Option<i64>, Option<String>) = tx.query_row(
            "SELECT active,merged_into_id,deactivated_at FROM ledger_category WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        let deactivated = deactivated
            .as_deref()
            .map(datetime_for_snapshot)
            .transpose()?;
        snapshot["categories"].as_array_mut().expect("snapshot categories are an array")
            .push(json!({"id":id,"active":active,"merged_into":previous,"deactivated_at":deactivated}));
        for movement in id_list(
            tx,
            "SELECT id FROM ledger_transaction WHERE category_id=?1 ORDER BY date DESC,created_at DESC",
            [id],
        )? {
            record_movement(tx, movement, &mut indexes, &mut records, false)?;
        }
        for movement in id_list(
            tx,
            "SELECT DISTINCT transaction_id FROM ledger_transactionallocation WHERE category_id=?1 ORDER BY transaction_id",
            [id],
        )? {
            record_movement(tx, movement, &mut indexes, &mut records, true)?;
        }
        for reference in REFERENCES {
            let state = reference.review_state().unwrap_or("NULL");
            let select = format!(
                "SELECT id,{state} FROM {} WHERE category_id=?1 ORDER BY {}",
                reference.table, reference.order
            );
            let entries = snapshot[reference.key]
                .as_array_mut()
                .expect("snapshot references are arrays");
            let mut statement = tx.prepare(&select)?;
            for item in statement.query_map([id], |row| {
                let mut item = json!({"id":row.get::<_,i64>(0)?,"category":id});
                if let Some(state) = row.get::<_, Option<String>>(1)? {
                    item["review_state"] = state.into();
                }
                Ok(item)
            })? {
                entries.push(item?);
            }
            if reference.updated {
                tx.execute("UPDATE ledger_categoryprediction SET category_id=?1,updated_at=?2 WHERE category_id=?3", params![destination,utc_db(),id])?;
            } else {
                let update = format!(
                    "UPDATE {} SET category_id=?1 WHERE category_id=?2",
                    reference.table
                );
                tx.execute(&update, params![destination, id])?;
            }
        }
        tx.execute(
            "UPDATE ledger_category SET active=0,merged_into_id=?1,deactivated_at=?2 WHERE id=?3",
            params![destination, utc_db(), id],
        )?;
        invalidate_category_aggregates(tx)?;
    }
    for record in &mut records {
        let id = field_id(&record["id"])?;
        let previous = movement(tx, id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
        let original_parts = array(&record["allocations"]);
        let mut merged_category = previous.category;
        if !original_parts.is_empty() {
            let parts = merge_parts(original_parts, selection)?;
            merged_category = if parts.len() == 1 {
                parts[0]["category"].as_i64()
            } else {
                None
            };
            replace_parts(tx, id, if parts.len() == 1 { &[] } else { &parts })?;
            set_movement_category(tx, id, merged_category, true)?;
            record["merged_allocation_revision"] = json!(previous.revision + 1);
        } else if previous
            .category
            .is_some_and(|category| selection.sources.contains(&category))
        {
            merged_category = Some(destination);
            set_movement_category(tx, id, merged_category, false)?;
        }
        record["merged_category"] = json!(merged_category);
    }
    snapshot["transactions"] = json!(records);
    tx.execute(
        "INSERT INTO ledger_categorymergeoperation (source_categories,destination_id,operation_type,created_at,transaction_count,budget_count,rule_count,import_count,user_id,status,reversible,snapshot)
         VALUES (?1,?2,'category_merge',?3,?4,?5,?6,?7,?8,'completed',1,?9)",
        params![json!(selection.sources).to_string(),destination,utc_db(),records.len() as i64,array(&snapshot["budgets"]).len() as i64,
            array(&snapshot["rules"]).len() as i64,array(&snapshot["imports"]).len() as i64,user,snapshot.to_string()],
    )?;
    let id = tx.last_insert_rowid();
    let destination = category(tx, destination)?;
    Ok(json!({"ok":true,"operation":{"id":id,"reversible":true},"category":destination}))
}

fn restore_movement(
    db: &Connection,
    record: &Value,
    sources: &HashSet<i64>,
    restorable: &HashSet<i64>,
) -> rusqlite::Result<bool> {
    let id = field_id(&record["id"])?;
    let Some(current) = movement(db, id)? else {
        return Ok(false);
    };
    let original_category = record["category"].as_i64();
    let parts = array(&record["allocations"]);
    let unavailable = |id: i64| sources.contains(&id) && !restorable.contains(&id);
    if current.category != record["merged_category"].as_i64() {
        return Ok(false);
    }
    if parts.is_empty() {
        if original_category.is_some_and(unavailable) {
            return Ok(false);
        }
    } else {
        if parts
            .iter()
            .filter_map(|part| part["category"].as_i64())
            .any(unavailable)
            || record["merged_allocation_revision"].as_i64() != Some(current.revision)
            || record["kind"]
                .as_str()
                .is_some_and(|kind| kind != current.kind)
        {
            return Ok(false);
        }
        if let Some(amount) = record["amount"].as_str()
            && cents(amount)? != cents(&current.amount)?
        {
            return Ok(false);
        }
        replace_parts(db, id, parts)?;
    }
    set_movement_category(db, id, original_category, !parts.is_empty())?;
    Ok(true)
}

pub fn undo(tx: &Connection, id: i64) -> Result {
    let operation = tx.query_row(
        "SELECT destination_id,source_categories,status,reversible,snapshot FROM ledger_categorymergeoperation WHERE id=?1",[id],
        |row| Ok((row.get::<_,i64>(0)?,row.get::<_,String>(1)?,row.get::<_,String>(2)?,row.get::<_,bool>(3)?,row.get::<_,String>(4)?))
    ).optional()?;
    let Some((destination, source_ids, status, reversible, snapshot)) = operation else {
        return Err(Error::Missing);
    };
    if status != "completed" || !reversible {
        return Err(Error::Invalid("La fusión ya no es reversible.".into()));
    }
    let source_ids: HashSet<i64> =
        serde_json::from_str(&source_ids).map_err(|_| rusqlite::Error::InvalidQuery)?;
    let snapshot: Value =
        serde_json::from_str(&snapshot).map_err(|_| rusqlite::Error::InvalidQuery)?;
    let restorable: HashSet<_> = id_list(
        tx,
        "SELECT id FROM ledger_category WHERE NOT active AND merged_into_id=?1",
        [destination],
    )?
    .into_iter()
    .collect();
    let mut partial = false;
    for record in array(&snapshot["transactions"]) {
        partial |= !restore_movement(tx, record, &source_ids, &restorable)?;
    }
    for reference in REFERENCES {
        for item in array(&snapshot[reference.key]) {
            let source = field_id(&item["category"])?;
            if !restorable.contains(&source) {
                partial = true;
                continue;
            }
            let id = field_id(&item["id"])?;
            let matched = if let Some(state) = reference.review_state() {
                let sql = format!(
                    "UPDATE {} SET category_id=?1 WHERE id=?2 AND category_id=?3 AND {state} IS ?4",
                    reference.table
                );
                tx.execute(
                    &sql,
                    params![source, id, destination, item["review_state"].as_str()],
                )?
            } else if reference.updated {
                tx.execute("UPDATE ledger_categoryprediction SET category_id=?1,updated_at=?2 WHERE id=?3 AND category_id=?4",params![source,utc_db(),id,destination])?
            } else {
                let sql = format!(
                    "UPDATE {} SET category_id=?1 WHERE id=?2 AND category_id=?3",
                    reference.table
                );
                tx.execute(&sql, params![source, id, destination])?
            };
            partial |= matched == 0;
        }
    }
    for item in array(&snapshot["categories"]) {
        let source = field_id(&item["id"])?;
        if !restorable.contains(&source) {
            partial = true;
            continue;
        }
        let time = item["deactivated_at"]
            .as_str()
            .map(|value| instant(value).map(datetime_for_db))
            .transpose()?;
        tx.execute(
            "UPDATE ledger_category SET active=?1,merged_into_id=?2,deactivated_at=?3 WHERE id=?4",
            params![
                item["active"].as_bool().unwrap_or(false),
                item["merged_into"].as_i64(),
                time,
                source
            ],
        )?;
        invalidate_category_aggregates(tx)?;
    }
    tx.execute(
        "UPDATE ledger_categorymergeoperation SET status=?1,reversible=0 WHERE id=?2",
        params![if partial { "partial" } else { "undone" }, id],
    )?;
    Ok(json!({"ok":true,"partial":partial}))
}
