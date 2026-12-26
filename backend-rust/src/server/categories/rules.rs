//! Rules, matching history and rollback. HTTP status and cookie handling live in the catalog adapter.
use super::{Error, Result as Outcome, django_form, strict_id};
use crate::server::review::rules::{Rule, StoredRule, load_rule, load_rules, stored_cents};
use backend_rust::json_body::body_json;
use backend_rust::ledger::{
    accounts::{account_reference_json, category_json},
    django_form_integer, django_money_field, format_cents as amount_text, money_json,
    read_snapshot, timestamp_utc, write_one,
};
use chrono::{NaiveDateTime, Utc};
use django_form::{INVALID_CHOICE, REQUIRED};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

pub fn list(db: &Connection) -> Outcome {
    let _snapshot = read_snapshot(db)?;
    let rules = load_rules(db, false)?
        .iter()
        .map(|record| rule_json(db, record))
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"rules":rules}))
}

fn rule_json(db: &Connection, record: &StoredRule) -> Result<Value, rusqlite::Error> {
    let rule = &record.rule;
    let category = api_category(db, rule.category_id)?;
    let account = match rule.account_id {
        Some(id) => account_json(db, id)?,
        None => Value::Null,
    };
    Ok(json!({
        "id":rule.id,"description":rule.description,"kind":rule.kind,"category":category,
        "active":record.active,"updated_at":api_datetime(record.updated_at.as_deref()),
        "priority":rule.priority,"match_mode":rule.match_mode,"account":account,
        "amount_min":rule.amount_min.as_deref().and_then(money),"amount_max":rule.amount_max.as_deref().and_then(money),
        "last_tested_at":api_datetime(record.last_tested_at.as_deref()),"last_test_result":record.last_test_result,
        "application_count":record.application_count
    }))
}

fn api_category(db: &Connection, id: i64) -> Result<Value, rusqlite::Error> {
    category_json(db, id, &localize_datetime).map_err(|_| rusqlite::Error::InvalidQuery)
}

fn account_json(db: &Connection, id: i64) -> Result<Value, rusqlite::Error> {
    account_reference_json(db, id, 0, &localize_datetime)
        .map_err(|_| rusqlite::Error::InvalidQuery)?
        .ok_or(rusqlite::Error::QueryReturnedNoRows)
}

fn money(raw: &str) -> Option<Value> {
    stored_cents(raw).map(money_json)
}

fn localize_datetime(raw: &str) -> String {
    api_datetime(Some(raw))
}

fn api_datetime(raw: Option<&str>) -> String {
    let Some(raw) = raw else {
        return String::new();
    };
    timestamp_utc(raw)
        .or_else(|| {
            NaiveDateTime::parse_from_str(raw, "%Y-%m-%dT%H:%M:%S%.f")
                .ok()
                .map(|dt| dt.and_utc())
        })
        .map(|value| {
            value
                .with_timezone(&backend_rust::ledger::calendar::zone())
                .format("%Y-%m-%dT%H:%M:%S%.f%:z")
                .to_string()
        })
        .unwrap_or_else(|| raw.to_owned())
}

pub fn history(db: &Connection, limit: i64, offset: i64) -> Outcome {
    if !(1..=50).contains(&limit) || offset < 0 {
        return Err(Error::Invalid("Paginación fuera de rango.".into()));
    }
    let mut applications=db.prepare(
        "SELECT a.id,rule_id,applied_at,filters_used,affected_records,status,reversible,r.description
         FROM ledger_categoryruleapplication a LEFT JOIN ledger_categoryrule r ON a.rule_id=r.id
         ORDER BY applied_at DESC,a.id DESC LIMIT ?1 OFFSET ?2"
    )?.query_map(params![limit+1,offset], application_json)?.collect::<rusqlite::Result<Vec<_>>>()?;
    let has_more = applications.len() as i64 > limit;
    applications.truncate(limit as usize);
    Ok(json!({"applications":applications,"next_offset":has_more.then(||offset+limit)}))
}

fn counts<'a>(kinds: impl Iterator<Item = &'a str>) -> Value {
    let (mut transactions, mut bank, mut csv) = (0, 0, 0);
    for kind in kinds {
        match kind {
            "transaction" => transactions += 1,
            "bank" => bank += 1,
            "csv" => csv += 1,
            _ => {}
        }
    }
    json!({"transactions":transactions,"bank_rows":bank,"csv_rows":csv,"total":transactions+bank+csv})
}

fn application_json(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let filters: Value =
        serde_json::from_str(&row.get::<_, String>("filters_used")?).unwrap_or_default();
    let records: Value =
        serde_json::from_str(&row.get::<_, String>("affected_records")?).unwrap_or_default();
    let mut result = counts(
        records
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|r| r["type"].as_str()),
    );
    let status: String = row.get("status")?;
    let description: Option<String> = row.get("description")?;
    result["id"] = row.get::<_, i64>("id")?.into();
    result["rule_id"] = json!(row.get::<_, Option<i64>>("rule_id")?);
    result["rule_description"] = filters["description"]
        .as_str()
        .or(description.as_deref())
        .unwrap_or("Regla eliminada")
        .into();
    result["applied_at"] =
        api_datetime(row.get::<_, Option<String>>("applied_at")?.as_deref()).into();
    result["reversible"] = json!(row.get::<_, bool>("reversible")? && status == "completed");
    result["status"] = status.into();
    result["target_category_id"] = filters
        .get("category_id")
        .filter(|id| !id.is_null())
        .unwrap_or(&records[0]["new_category"])
        .clone();
    Ok(result)
}

pub fn save(tx: &Connection, body: &[u8], id: Option<i64>) -> Outcome {
    let unavailable = |_| Error::Unavailable("Regla no disponible.");
    let existing = match id {
        Some(id) => Some(
            load_rule(tx, id)
                .map_err(unavailable)?
                .ok_or(Error::Missing)?,
        ),
        None => None,
    };
    let mut payload = input(body)?;
    if let Some(record) = &existing {
        let rule = &record.rule;
        let fields = payload
            .as_object_mut()
            .expect("body_json validates an object");
        for (key, value) in [
            ("account", json!(rule.account_id)),
            ("kind", json!(rule.kind)),
            ("category", json!(rule.category_id)),
            ("active", json!(record.active)),
        ] {
            fields.entry(key).or_insert(value);
        }
    }
    let mut errors = Map::new();
    let existing = existing.map(|record| record.rule);
    let (description, normalized) = match (&existing, payload.get("description")) {
        (Some(rule), None) => (rule.description.clone(), rule.normalized.clone()),
        _ => {
            let text = super::text_field(
                &payload["description"],
                "description",
                180,
                true,
                &mut errors,
            );
            let normalized = backend_rust::ledger::rule_concept(&text);
            (text, normalized)
        }
    };
    let kind = super::kind_field(&payload["kind"], &mut errors);
    let category_id = rule_relation(tx, &payload["category"], "category", None, &mut errors)?;
    let account_id = rule_relation(
        tx,
        &payload["account"],
        "account",
        existing.as_ref().and_then(|rule| rule.account_id),
        &mut errors,
    )?;
    let active = django_form::checkbox(&payload["active"]);
    let priority = match payload.get("priority").filter(|v| !django_form::empty(v)) {
        None => Some(existing.as_ref().map_or(100, |rule| rule.priority)),
        Some(value) => {
            let raw = django_form::string(value);
            match django_form_integer(&raw, true) {
                Ok(value) if value >= 0 => Some(value),
                other => {
                    let message = match other {
                        Ok(_) => "Asegúrese de que este valor es mayor o igual a 0.",
                        Err(message) if message.ends_with("-9223372036854775808.") => {
                            "Asegúrese de que este valor es mayor o igual a 0."
                        }
                        Err(message) => message,
                    };
                    errors.insert("priority".into(), json!([message]));
                    None
                }
            }
        }
    };
    let match_mode = payload
        .get("match_mode")
        .map(django_form::string)
        .unwrap_or_else(|| {
            existing
                .as_ref()
                .map_or("exact", |rule| &rule.match_mode)
                .into()
        });
    if match_mode.is_empty() {
        errors.insert("match_mode".into(), json!([REQUIRED]));
    } else if !matches!(
        match_mode.as_ref(),
        "exact" | "contains" | "starts_with" | "ends_with"
    ) {
        errors.insert(
            "match_mode".into(),
            json!([django_form::invalid_choice(&match_mode)]),
        );
    }
    let amount_min = parse_optional_amount(
        &payload,
        "amount_min",
        existing.as_ref().and_then(|r| r.amount_min.as_deref()),
        &mut errors,
    );
    let amount_max = parse_optional_amount(
        &payload,
        "amount_max",
        existing.as_ref().and_then(|r| r.amount_max.as_deref()),
        &mut errors,
    );

    let model_kind = if errors.contains_key("kind") {
        existing.as_ref().map_or("", |rule| &rule.kind)
    } else {
        &kind
    };
    let model_id = if errors.contains_key("category") {
        existing.as_ref().map(|rule| rule.category_id)
    } else {
        category_id
    };
    let model_account = if errors.contains_key("account") {
        existing.as_ref().and_then(|rule| rule.account_id)
    } else {
        account_id
    };
    let category = model_id
        .map(|id| {
            tx.query_row(
                "SELECT kind, active FROM ledger_category WHERE id=?1",
                [id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?)),
            )
            .optional()
        })
        .transpose()?
        .flatten();
    let account_active = model_account
        .map(|id| {
            tx.query_row(
                "SELECT active FROM ledger_account WHERE id=?1",
                [id],
                |row| row.get::<_, bool>(0),
            )
            .optional()
        })
        .transpose()?
        .flatten();
    let minimum = amount_min.as_deref().and_then(stored_cents);
    let maximum = amount_max.as_deref().and_then(stored_cents);
    if category
        .as_ref()
        .is_some_and(|(category_kind, _)| category_kind != model_kind)
    {
        errors.insert(
            "__all__".into(),
            json!(["La categoría de la regla debe coincidir con el tipo."]),
        );
    } else if minimum.zip(maximum).is_some_and(|(min, max)| min > max) {
        errors
            .entry("amount_max")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .expect("validation errors are arrays")
            .push(json!(
                "El importe máximo debe ser mayor o igual que el mínimo."
            ));
    } else if category.is_some_and(|(_, active)| !active || account_active == Some(false)) {
        errors.insert(
            "__all__".into(),
            json!(["La regla solo puede usar categorías y cuentas activas."]),
        );
    }
    if !errors.is_empty() {
        return Err(Error::Fields(errors));
    }
    let sql = if id.is_some() {
        "UPDATE ledger_categoryrule SET description=?1, normalized_description=?2, kind=?3,
            category_id=?4, active=?5, priority=?6, match_mode=?7, account_id=?8,
            amount_min=?9, amount_max=?10, updated_at=?11 WHERE id=?12"
    } else {
        "INSERT INTO ledger_categoryrule (description, normalized_description, kind, category_id,
            active, priority, match_mode, account_id, amount_min, amount_max, last_test_result,
            application_count, created_at, updated_at, id)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'{}',0,?11,?11,?12)"
    };
    tx.execute(
        sql,
        params![
            description,
            normalized,
            kind.as_ref(),
            category_id,
            active,
            priority,
            match_mode.as_ref(),
            account_id,
            amount_min,
            amount_max,
            now_db(),
            id
        ],
    )
    .map_err(|error| match error.sqlite_error() {
        Some(e) if e.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE => {
            super::error_field(
                "description",
                "Ya existe una regla con esta descripción y tipo.",
            )
        }
        _ => error.into(),
    })?;
    let id = id.unwrap_or_else(|| tx.last_insert_rowid());
    let saved = load_rule(tx, id)
        .map_err(unavailable)?
        .ok_or(Error::Unavailable("Regla no disponible."))?;
    let rule = rule_json(tx, &saved).map_err(unavailable)?;
    Ok(json!({"ok":true,"rule":rule}))
}

fn rule_relation(
    db: &Connection,
    value: &Value,
    field: &str,
    retained: Option<i64>,
    errors: &mut Map<String, Value>,
) -> rusqlite::Result<Option<i64>> {
    let required = field == "category";
    let table = if required {
        "ledger_category"
    } else {
        "ledger_account"
    };
    let message = match django_form::model_id(value) {
        Ok(Some(id)) => {
            let select = format!("SELECT active FROM {table} WHERE id=?1");
            let active = db
                .query_row(&select, [id], |row| row.get::<_, bool>(0))
                .optional()?;
            if active == Some(true) || (active == Some(false) && retained == Some(id)) {
                return Ok(Some(id));
            }
            INVALID_CHOICE
        }
        Ok(None) if required => REQUIRED,
        Ok(None) => return Ok(None),
        Err(message) => message,
    };
    errors.insert(field.into(), json!([message]));
    Ok(None)
}

fn parse_optional_amount(
    payload: &Value,
    key: &str,
    previous: Option<&str>,
    errors: &mut Map<String, Value>,
) -> Option<String> {
    let Some(value) = payload.get(key) else {
        return previous.map(str::to_owned);
    };
    match django_money_field(Some(value)) {
        Ok(value) => value.map(amount_text),
        Err(message) => {
            errors.insert(key.into(), json!([message]));
            previous.map(str::to_owned)
        }
    }
}

pub fn delete(db: &Connection, id: i64) -> Outcome {
    if db.execute(
        "UPDATE ledger_categoryrule SET active=0,updated_at=?1 WHERE id=?2",
        params![now_db(), id],
    )? == 0
    {
        return Err(Error::Missing);
    }
    Ok(
        json!({"ok":true,"removed":[id],"removed_type":"category_rule","message":"Regla eliminada."}),
    )
}

pub fn order(db: &mut Connection, payload: &Value) -> Outcome {
    let ids = super::strict_ids(payload.get("rule_ids"))
        .ok_or_else(|| Error::Invalid("El orden de reglas no es válido.".into()))?;
    if ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len() {
        return Err(Error::Invalid(
            "Cada regla solo puede aparecer una vez.".into(),
        ));
    }
    super::write(db, |tx| {
        let mut update = tx.prepare("UPDATE ledger_categoryrule SET priority=?1 WHERE id=?2")?;
        for (index, id) in ids.into_iter().enumerate() {
            if update.execute(params![index as i64 + 1, id])? == 0 {
                return Err(Error::Invalid(
                    "Una de las reglas seleccionadas ya no existe.".into(),
                ));
            }
        }
        Ok(json!({"ok":true}))
    })
    .map_err(|error| error.storage("Reglas no disponibles."))
}

// A combined pattern must fit in the 180 characters kept by rule_concept.
fn can_join(left: &str, right: &str) -> bool {
    let right_len = right.chars().count();
    left.chars().count() + right_len <= 180
        || left
            .char_indices()
            .enumerate()
            .take_while(|(prefix_len, _)| prefix_len + right_len <= 180)
            .any(|(_, (i, _))| right.starts_with(&left[i..]))
}

fn patterns_overlap(a: &Rule, b: &Rule) -> bool {
    let x = &a.normalized;
    let y = &b.normalized;
    match (a.match_mode.as_str(), b.match_mode.as_str()) {
        ("exact", _) => b.applies_to(x, &b.kind, b.account_id),
        (_, "exact") => a.applies_to(y, &a.kind, a.account_id),
        ("starts_with", "starts_with") => x.starts_with(y) || y.starts_with(x),
        ("ends_with", "ends_with") => x.ends_with(y) || y.ends_with(x),
        ("starts_with", "ends_with") => can_join(x, y),
        ("ends_with", "starts_with") => can_join(y, x),
        ("contains", "contains") => {
            x.contains(y) || y.contains(x) || can_join(x, y) || can_join(y, x)
        }
        ("starts_with", "contains") => x.contains(y) || can_join(x, y),
        ("contains", "starts_with") => y.contains(x) || can_join(y, x),
        ("ends_with", "contains") => x.contains(y) || can_join(y, x),
        ("contains", "ends_with") => y.contains(x) || can_join(x, y),
        _ => false,
    }
}

pub fn conflicts(db: &Connection) -> Outcome {
    let _snapshot = read_snapshot(db)?;
    let rules = load_rules(db, true)?;
    let mut conflicts = Vec::new();
    for i in 0..rules.len() {
        for j in i + 1..rules.len() {
            let a = &rules[i].rule;
            let b = &rules[j].rule;
            let same_scope = a.kind == b.kind
                && (a.account_id.is_none()
                    || b.account_id.is_none()
                    || a.account_id == b.account_id);
            let ranges = a
                .amount_min
                .as_deref()
                .and_then(stored_cents)
                .zip(b.amount_max.as_deref().and_then(stored_cents))
                .is_none_or(|(min, max)| min <= max)
                && b.amount_min
                    .as_deref()
                    .and_then(stored_cents)
                    .zip(a.amount_max.as_deref().and_then(stored_cents))
                    .is_none_or(|(min, max)| min <= max);
            if same_scope && ranges && a.category_id != b.category_id && patterns_overlap(a, b) {
                let rule_a = rule_json(db, &rules[i])?;
                let rule_b = rule_json(db, &rules[j])?;
                conflicts.push(json!({"rule_a":rule_a,"rule_b":rule_b,"reason":"Condiciones solapadas con categorías distintas."}));
            }
        }
    }
    Ok(json!({"conflicts":conflicts}))
}

pub fn from_transaction(db: &Connection, id: i64) -> Outcome {
    db.query_row(
        "SELECT description, kind, category_id, account_id, CAST(amount AS TEXT)
         FROM ledger_transaction WHERE id=?1",
        [id],
        |row| {
            let raw: String = row.get(4)?;
            let amount = stored_cents(&raw).map(amount_text).unwrap_or(raw);
            let kind: String = row.get(1)?;
            Ok(json!({"ok":true,"prefill":{
                "description":row.get::<_,String>(0)?,
                "kind":if kind=="expense" {"expense"}else{"income"},
                "category":row.get::<_,Option<i64>>(2)?,
                "account":row.get::<_,i64>(3)?,
                "amount_min":amount, "amount_max":amount
            }}))
        },
    )
    .optional()?
    .ok_or(Error::Missing)
}

struct MatchRecord {
    kind: &'static str,
    id: i64,
    description: String,
    amount: String,
    category_id: Option<i64>,
    account_id: Option<i64>,
    date: Option<String>,
}

fn matching_records(db: &Connection, rule: &Rule) -> Result<Vec<MatchRecord>, rusqlite::Error> {
    // Reopened rows retain a link. As in restore_record, only unlinked pending rows can be changed.
    let exclude_choices = if cents_storage::schema::has_csv_choices(db)? {
        "AND NOT EXISTS(SELECT 1 FROM cents_csv_category_choice WHERE row_id=r.id)"
    } else {
        ""
    };
    let csv = format!(
        "SELECT r.id, r.description, CAST(r.amount AS TEXT), r.category_id, b.account_id, r.date
             FROM ledger_importrow r JOIN ledger_importbatch b ON b.id=r.batch_id
             WHERE r.status='pending' AND r.kind=?1 AND r.transaction_id IS NULL {exclude_choices}
             ORDER BY r.row_number"
    );
    let queries = [
        ("transaction",
            "SELECT t.id, t.description, CAST(t.amount AS TEXT), t.category_id, t.account_id, t.date
             FROM ledger_transaction t
             WHERE t.archived=0 AND t.transfer_group IS NULL AND t.kind=?1
               AND NOT EXISTS(SELECT 1 FROM ledger_transactionallocation a WHERE a.transaction_id=t.id)
             ORDER BY t.date DESC, t.created_at DESC"),
        ("bank",
            "SELECT b.id, b.description, CAST(b.amount AS TEXT), b.category_id, a.account_id, b.booking_date
             FROM ledger_banktransaction b JOIN ledger_bankaccount a ON a.id=b.bank_account_id
             WHERE b.status='pending' AND b.kind=?1 AND b.transaction_id IS NULL AND b.fee_transaction_id IS NULL
             ORDER BY b.booking_date DESC, b.created_at DESC"),
        ("csv",csv.as_str()),
    ];
    let mut matching = Vec::new();
    for (kind, query) in queries {
        let mut statement = db.prepare(query)?;
        let rows = statement.query_map([&rule.kind], |row| {
            Ok(MatchRecord {
                kind,
                id: row.get(0)?,
                description: row.get(1)?,
                amount: row.get(2)?,
                category_id: row.get(3)?,
                account_id: row.get(4)?,
                date: row.get(5)?,
            })
        })?;
        for row in rows {
            let record = row?;
            let cents = stored_cents(&record.amount).ok_or(rusqlite::Error::InvalidQuery)?;
            if rule.matches_preview(&record.description, cents, record.account_id) {
                matching.push(record);
            }
        }
    }
    Ok(matching)
}

fn checked_destination(tx: &Connection, rule: &Rule) -> Outcome {
    let category = super::category(tx, rule.category_id)?;
    if category["active"] != true
        || category["kind"] != rule.kind
        || !category["merged_into"].is_null()
    {
        return Err(Error::RuleDestinationUnavailable);
    }
    Ok(category)
}

// Counts alone cannot distinguish two different selections of the same size.
fn impact_version(stored: &StoredRule, destination: &Value, records: &[MatchRecord]) -> String {
    let mut digest = Sha256::new();
    digest.update(
        json!([
            stored.active,
            stored.rule.pattern_snapshot(),
            destination["display_name"],
            destination["parent_id"],
            destination["exclude_from_analytics"]
        ])
        .to_string(),
    );
    for r in records {
        digest.update(
            json!([
                r.kind,
                r.id,
                r.category_id,
                r.description,
                r.amount,
                r.account_id,
                r.date
            ])
            .to_string(),
        );
    }
    format!("{:x}", digest.finalize())
}

fn input(body: &[u8]) -> Outcome {
    body_json(body).map_err(Error::Invalid)
}

pub fn preview(tx: &Connection, id: i64, body: &[u8]) -> Outcome {
    let stored = load_rule(tx, id)?.ok_or(Error::Missing)?;
    let rule = &stored.rule;
    let input = input(body)?;
    if let Some(expected) = input.get("expected_category")
        && strict_id(expected) != Some(rule.category_id)
    {
        return Err(Error::RuleImpactChanged);
    }
    let destination = checked_destination(tx, rule)?;
    let records = matching_records(tx, rule)?;
    let mut result = counts(records.iter().map(|r| r.kind));
    let changes = records
        .iter()
        .filter(|r| r.category_id != Some(rule.category_id))
        .count();
    result["changes"] = json!(changes);
    result["already_categorized"] = json!(records.len() - changes);
    result["examples"] = records
        .iter()
        .take(10)
        .map(|row| {
            let amount = stored_cents(&row.amount)
                .map(amount_text)
                .unwrap_or_else(|| row.amount.clone());
            json!({"description":row.description,"amount":amount})
        })
        .collect();
    tx.execute(
        "UPDATE ledger_categoryrule SET last_tested_at=?1,last_test_result=?2,updated_at=?1 WHERE id=?3",
        params![now_db(),result.to_string(),id])?;
    // Keep this temporary condition out of the rule's saved last_test_result.
    if input.get("expected_category").is_some() {
        result["impact_version"] = impact_version(&stored, &destination, &records).into();
    }
    Ok(json!({"ok":true,"result":result}))
}

pub fn apply(tx: &Connection, id: i64, body: &[u8]) -> Outcome {
    let stored = load_rule(tx, id)?.ok_or(Error::Missing)?;
    let destination = checked_destination(tx, &stored.rule)?;
    let records = matching_records(tx, &stored.rule)?;
    if let Some(expected) = input(body)?.get("impact_version")
        && expected.as_str() != Some(impact_version(&stored, &destination, &records).as_str())
    {
        return Err(Error::RuleImpactChanged);
    }
    apply_records(
        tx,
        &stored.rule,
        records.iter().map(|r| (r.kind, r.id, r.category_id)),
    )
}

type ReviewSelection = (Rule, Vec<(&'static str, i64, Option<i64>)>);

fn invalid_selection() -> Error {
    Error::Invalid("Selecciona filas pendientes de banco o CSV sin repetirlas.".into())
}

/// A distinct route keeps older servers from treating a pending-only request
/// as an unrestricted historical application.
pub fn apply_review(db: &mut Connection, id: i64, body: &[u8]) -> Outcome {
    let input = input(body)?;
    let rows = input["rows"]
        .as_array()
        .filter(|v| !v.is_empty())
        .ok_or_else(invalid_selection)?;
    if input.get("suggestion").is_some()
        || rows.iter().any(|row| match row.get("suggestion") {
            None | Some(Value::Bool(false)) => false,
            Some(Value::Bool(true)) => rows.len() != 1,
            _ => true,
        })
    {
        return Err(invalid_selection());
    }
    if rows[0]["suggestion"] == true {
        return apply_suggestion(db, |snapshot| review_selection(snapshot, id, rows));
    }
    super::write(db, |tx| {
        let (rule, edits) = review_selection(tx, id, rows)?;
        apply_records(tx, &rule, edits.iter().copied())
    })
}

// Older CSV and bank tables lack date indexes. Scan for legacy duplicates
// in a read snapshot, then reserve the writer only to verify and save it.
// Both data_version reads must use the same connection, with no local writes
// between them. Any intervening external commit invalidates the whole decision.
fn apply_suggestion(
    db: &mut Connection,
    prepare: impl FnOnce(&Connection) -> Result<ReviewSelection, Error>,
) -> Outcome {
    let version =
        |db: &Connection| db.query_row("PRAGMA main.data_version", [], |row| row.get::<_, i64>(0));
    let (before, (rule, edits)) = {
        let _snapshot = read_snapshot(db)?;
        (version(db)?, prepare(db)?)
    };
    super::write(db, |tx| {
        if version(tx)? != before {
            return Err(Error::ReviewChanged);
        }
        apply_records(tx, &rule, edits.iter().copied())
    })
}

fn review_selection(tx: &Connection, id: i64, rows: &[Value]) -> Result<ReviewSelection, Error> {
    use crate::server::review::{
        bank, csv,
        rules::{applicable_queue_rule, queue_rules},
    };

    let rule = applicable_queue_rule(tx, id)?.ok_or(Error::ReviewChanged)?;
    let destination = api_category(tx, rule.category_id)?;
    let queue = (rows[0]["suggestion"] == true)
        .then(|| queue_rules(tx))
        .transpose()?;
    let mut visible =
        tx.prepare("SELECT EXISTS(SELECT 1 FROM ledger_account WHERE id=?1 AND active=1)")?;
    let mut edits = Vec::with_capacity(rows.len());
    let mut seen = std::collections::HashSet::with_capacity(rows.len());
    for row in rows {
        let row_id = strict_id(&row["id"]).ok_or_else(invalid_selection)?;
        let version = row["version"]
            .as_str()
            .filter(|v| v.len() == 64)
            .ok_or_else(invalid_selection)?;
        let (source, edit) = match row["source"].as_str() {
            Some("bank") => (
                "bank",
                bank::check_rule_target(
                    tx,
                    row_id,
                    &rule,
                    &destination,
                    version,
                    queue.as_deref(),
                )?,
            ),
            Some("csv") => (
                "csv",
                csv::check_rule_target(tx, row_id, &rule, &destination, version, queue.as_deref())?,
            ),
            _ => return Err(invalid_selection()),
        };
        if !seen.insert((source, row_id)) {
            return Err(invalid_selection());
        }
        let edit = edit.ok_or(Error::ReviewChanged)?;
        if !visible.query_row([edit.account], |row| row.get::<_, bool>(0))? {
            return Err(Error::ReviewChanged);
        }
        edits.push((source, row_id, edit.previous));
    }
    Ok((rule, edits))
}

fn apply_records(
    tx: &Connection,
    rule: &Rule,
    records: impl ExactSizeIterator<Item = (&'static str, i64, Option<i64>)> + Clone,
) -> Outcome {
    let id = rule.id;
    let mut result = counts(records.clone().map(|(source, _, _)| source));
    let mut affected = Vec::with_capacity(records.len());
    for (source, row_id, previous) in records {
        if previous == Some(rule.category_id) {
            continue;
        }
        write_category(tx, source, row_id, Some(rule.category_id))?;
        affected.push(json!({
            "type": source, "id": row_id,
            "previous_category": previous, "new_category": rule.category_id
        }));
    }
    let now = now_db();
    let changes = affected.len();
    let affected = Value::Array(affected).to_string();
    write_one(
        tx,
        "INSERT INTO ledger_categoryruleapplication
            (rule_id, applied_at, filters_used, affected_records, previous_values, new_values, status, reversible)
         VALUES (?1, ?2, ?3, ?4, ?4, ?4, 'completed', 1)",
        params![
            id, now,
            json!({"match_mode":rule.match_mode,"description":rule.description}).to_string(),
            affected
        ],
    )?;
    let application_id = tx.last_insert_rowid();
    write_one(
        tx,
        "UPDATE ledger_categoryrule SET application_count=application_count+1, updated_at=?1 WHERE id=?2",
        params![now, id],
    )?;
    result["application_id"] = json!(application_id);
    Ok(
        json!({"ok":true,"result":result,"message":format!("Regla aplicada. {changes} registros actualizados.")}),
    )
}

pub fn undo(tx: &Connection, rule_id: i64, application_id: i64) -> Outcome {
    let claimed = tx.execute(
        "UPDATE ledger_categoryruleapplication SET reversible=0
             WHERE id=?1 AND rule_id=?2 AND status='completed' AND reversible=1",
        params![application_id, rule_id],
    )?;
    let application = tx.query_row(
            "SELECT status, affected_records FROM ledger_categoryruleapplication WHERE id=?1 AND rule_id=?2",
            params![application_id, rule_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        ).optional()?;
    let Some((status, raw_records)) = application else {
        return Err(Error::Missing);
    };
    if claimed == 0 {
        return match status.as_str() {
            "undone" | "partial" => Ok(
                json!({"ok":true,"partial":status=="partial","application_id":application_id,"idempotent":true}),
            ),
            _ => Err(Error::NotReversible),
        };
    }
    let records = application_records(&raw_records)?;
    // A row can return to the same category after being cleared and accepted
    // a second time. In that case the more recent receipt owns the decision.
    let mut eligible: std::collections::HashSet<_> =
        records.iter().filter_map(record_key).collect();
    let mut later = tx.prepare(
        "SELECT affected_records FROM ledger_categoryruleapplication
         WHERE id>?1 AND status='completed' ORDER BY id DESC",
    )?;
    for raw in later.query_map([application_id], |row| row.get::<_, String>(0))? {
        for key in application_records(&raw?)?.iter().filter_map(record_key) {
            eligible.remove(&key);
        }
        if eligible.is_empty() {
            break;
        }
    }
    let mut partial = false;
    for record in &records {
        partial |= !record_key(record).is_some_and(|key| eligible.contains(&key))
            || !restore_record(tx, record)?;
    }
    let status = if partial { "partial" } else { "undone" };
    write_one(
        tx,
        "UPDATE ledger_categoryruleapplication SET status=?1 WHERE id=?2",
        params![status, application_id],
    )?;
    Ok(json!({"ok":true,"partial":partial,"application_id":application_id}))
}

fn application_records(raw: &str) -> rusqlite::Result<Vec<Value>> {
    serde_json::from_str::<Option<Vec<Value>>>(raw)
        .map(Option::unwrap_or_default)
        .map_err(|_| rusqlite::Error::InvalidQuery)
}

fn record_key(item: &Value) -> Option<(&'static str, i64)> {
    let source = ["transaction", "bank", "csv"]
        .into_iter()
        .find(|source| item["type"] == *source)?;
    Some((source, item["id"].as_i64()?))
}

fn restore_record(db: &Connection, item: &Value) -> Result<bool, rusqlite::Error> {
    let (Some(kind), Some(id), Some(previous), Some(applied)) = (
        item["type"].as_str(),
        item["id"].as_i64(),
        item.get("previous_category"),
        item.get("new_category"),
    ) else {
        return Ok(false);
    };
    let (previous_id, applied_id) = (previous.as_i64(), applied.as_i64());
    if (!previous.is_null() && previous_id.is_none())
        || (!applied.is_null() && applied_id.is_none())
    {
        return Ok(false);
    }
    let sql = match kind {
        "transaction" => "SELECT kind FROM ledger_transaction WHERE id=?1 AND category_id IS ?2",
        "bank" => {
            "SELECT kind FROM ledger_banktransaction WHERE id=?1 AND category_id IS ?2
                   AND status='pending' AND transaction_id IS NULL AND fee_transaction_id IS NULL"
        }
        "csv" => {
            "SELECT kind FROM ledger_importrow WHERE id=?1 AND category_id IS ?2
                  AND status='pending' AND transaction_id IS NULL"
        }
        _ => return Ok(false),
    };
    let record_kind = db
        .query_row(sql, params![id, applied_id], |row| row.get::<_, String>(0))
        .optional()?;
    let Some(record_kind) = record_kind else {
        return Ok(false);
    };
    if let Some(previous_id) = previous_id {
        let valid: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM ledger_category WHERE id=?1 AND kind=?2 AND merged_into_id IS NULL)",
            params![previous_id, record_kind],
            |row| row.get(0),
        )?;
        if !valid {
            return Ok(false);
        }
    }
    write_category(db, kind, id, previous_id)?;
    Ok(true)
}

fn write_category(
    db: &Connection,
    kind: &str,
    id: i64,
    category: Option<i64>,
) -> Result<(), rusqlite::Error> {
    match kind {
        "bank" => write_one(
            db,
            "UPDATE ledger_banktransaction SET category_id=?1 WHERE id=?2",
            params![category, id],
        )?,
        "csv" => write_one(
            db,
            "UPDATE ledger_importrow SET category_id=?1 WHERE id=?2",
            params![category, id],
        )?,
        "transaction" => {
            write_one(
                db,
                "UPDATE ledger_transaction SET category_id=?1, updated_at=?2 WHERE id=?3",
                params![category, now_db(), id],
            )?;
            backend_rust::financial_read_models::invalidate_aggregates(db, id)?;
            return Ok(());
        }
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    Ok(())
}

fn now_db() -> String {
    Utc::now().format("%Y-%m-%d %H:%M:%S%.6f").to_string()
}

#[cfg(test)]
mod tests;
