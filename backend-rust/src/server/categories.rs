//! Changes to the category tree and its historical references.
use super::django_form::{self, INVALID_CHOICE, REQUIRED};
use backend_rust::financial_read_models::invalidate_category_aggregates;
use backend_rust::json_body::strict_id;
use backend_rust::ledger::category_summary::{CategoryList, CategorySummary, ParentName};
pub use backend_rust::ledger::write;
use backend_rust::ledger::{SqlCents, django_form_integer, money_json, read_snapshot};
use backend_rust::transaction_queries::transaction_json_for_ids;
use chrono::{TimeDelta, Utc};
use rusqlite::{Connection, OptionalExtension, Params, params};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

pub mod merge;
pub mod rules;

pub enum Error {
    Invalid(String),
    Fields(Map<String, Value>),
    Missing,
    MissingDestination,
    NotReversible,
    ReviewChanged,
    RuleImpactChanged,
    RuleDestinationUnavailable,
    Conflicts(Map<String, Value>),
    Busy,
    Unavailable(&'static str),
    Storage,
}
pub type Result<T = Value> = std::result::Result<T, Error>;

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        if backend_rust::ledger::is_contention(&error) {
            Self::Busy
        } else {
            Self::Storage
        }
    }
}

impl Error {
    pub fn storage(self, message: &'static str) -> Self {
        if matches!(self, Self::Storage) {
            Self::Unavailable(message)
        } else {
            self
        }
    }
}

fn error_field(field: &str, message: &str) -> Error {
    Error::Fields(Map::from_iter([(field.to_owned(), json!([message]))]))
}

fn id_list(db: &Connection, sql: &str, params: impl Params) -> rusqlite::Result<Vec<i64>> {
    db.prepare(sql)?
        .query_map(params, |row| row.get(0))?
        .collect()
}

fn payload(row: &CategorySummary) -> Value {
    row.api_json(&super::accounts::localize_datetime)
}

fn category(db: &Connection, id: i64) -> rusqlite::Result<Value> {
    CategorySummary::load(db, id, ParentName::BlankIfMissing)
        .optional()
        .map(|row| row.as_ref().map_or(Value::Null, payload))
}

fn updated(db: &Connection, id: i64) -> Result {
    let category = category(db, id)?;
    if category.is_null() {
        return Err(Error::Storage);
    }
    Ok(json!({"ok":true,"category":category}))
}

pub fn list(db: &Connection) -> Result {
    let rows = CategoryList::Settings
        .load(db)
        .map_err(|_| Error::Unavailable("Catálogo no disponible."))?;
    let mut children = HashMap::<i64, Vec<Value>>::new();
    let mut cats = Vec::with_capacity(rows.len());
    for row in &rows {
        let payload = payload(row);
        if let Some(parent) = row.parent_id {
            children.entry(parent).or_default().push(payload.clone());
        }
        cats.push(payload);
    }
    let roots: Vec<_> = rows
        .iter()
        .zip(&cats)
        .filter(|(row, _)| row.parent_id.is_none())
        .map(|(row, payload)| {
            let mut root = payload.clone();
            root["children"] = Value::Array(children.remove(&row.id).unwrap_or_default());
            root
        })
        .collect();
    Ok(json!({"categories":cats,"roots":roots}))
}

// Creation accepts the original JSON scalar forms. PATCH also accepts
// Django form values and trims text. Their validation messages differ.
pub fn create(db: &mut Connection, v: &Value) -> Result {
    let mut errors = Map::new();
    let text = |key: &str| v[key].as_str().unwrap_or_default();
    let (name, kind, color, icon) = (text("name"), text("kind"), text("color"), text("icon"));
    for (field, raw, len, limit) in [
        ("name", name, name.len(), 80),
        ("color", color, color.chars().count(), 7),
    ] {
        if raw.is_empty() {
            errors.insert(field.into(), json!([REQUIRED]));
        } else if len > limit {
            errors.insert(field.into(), json!([too_long(limit, raw.chars().count())]));
        }
    }
    if !matches!(kind, "income" | "expense") {
        errors.insert(
            "kind".into(),
            json!(["Seleccione una opción válida. income no es una de las opciones disponibles."]),
        );
    }
    if icon.len() > 30 {
        errors.insert(
            "icon".into(),
            json!(["Asegúrese de que este valor tenga como máximo 30 caracteres."]),
        );
    }
    let number = |raw: &Value| match raw {
        Value::Null => Some(None),
        Value::String(s) if s.is_empty() => Some(None),
        Value::String(s) => s.parse::<i64>().ok().map(Some),
        _ => raw.as_i64().map(Some),
    };
    let invalid_parent = |id: &str| {
        format!("Seleccione una opción válida. {id} no es una de las opciones disponibles.")
    };
    let parent = number(&v["parent"]);
    if parent.is_none() {
        let raw = &v["parent"];
        errors.insert(
            "parent".into(),
            json!([invalid_parent(raw.as_str().unwrap_or(&raw.to_string()))]),
        );
    }
    let sort_order = number(&v["sort_order"]);
    if sort_order.is_none() {
        errors.insert("sort_order".into(), json!(["Introduzca un número entero."]));
    }
    if !errors.is_empty() {
        return Err(Error::Fields(errors));
    }
    let parent = parent.flatten();
    let tx = db.transaction_with_behavior(super::transaction_behavior())?;
    if let Some(id)=parent && !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_category WHERE id=?1 AND kind=?2 AND parent_id IS NULL)",
        params![id,kind],|row|row.get::<_,bool>(0))? {
        return Err(error_field("parent",&invalid_parent(&id.to_string())));
    }
    let flag = |name: &str| match &v[name] {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_i64().is_some_and(|n| n != 0),
        Value::String(value) => {
            !matches!(value.as_str(), "" | "0" | "false" | "False" | "off" | "no")
        }
        _ => true,
    };
    tx.execute("INSERT INTO ledger_category(name,kind,parent_id,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",params![name,kind,parent,color,icon,flag("active"),
        flag("exclude_from_analytics"),sort_order.flatten().unwrap_or_default(),flag("is_favorite")])
        .map_err(|error|match error.sqlite_error() {
            Some(e) if e.extended_code==rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE=>
                error_field("name","Ya existe una categoría con este nombre y tipo en esta categoría principal."),
            _=>error.into()
        })?;
    let result = updated(&tx, tx.last_insert_rowid())?;
    tx.commit()?;
    Ok(result)
}

pub fn edit(tx: &Connection, id: i64, body: &[u8]) -> Result {
    let current = category(tx, id)?;
    if current.is_null() {
        return Err(Error::Missing);
    }
    let payload = backend_rust::json_body::body_json(body).map_err(Error::Invalid)?;
    let field = |key| payload.get(key).unwrap_or(&current[key]);
    let mut errors = Map::new();
    let name = text_field(field("name"), "name", 80, true, &mut errors);
    let color = text_field(field("color"), "color", 7, true, &mut errors);
    let icon = text_field(field("icon"), "icon", 30, false, &mut errors);
    let kind = django_form::string(field("kind"));
    if kind.is_empty() {
        errors.insert("kind".into(), json!([REQUIRED]));
    } else if !matches!(kind.as_ref(), "income" | "expense") {
        errors.insert(
            "kind".into(),
            json!([format!(
                "Escoja una opción válida. {kind} no es una de las opciones disponibles."
            )]),
        );
    }
    let parent = match django_form::model_id(payload.get("parent").unwrap_or(&current["parent_id"]))
    {
        Ok(Some(parent)) if !category(tx, parent)?.is_null() => Some(parent),
        Ok(None) => None,
        _ => {
            errors.insert("parent".into(), json!([INVALID_CHOICE]));
            current["parent_id"].as_i64()
        }
    };
    if let Some(parent_id) = parent {
        let parent_category = category(tx, parent_id)?;
        let effective_kind = if errors.contains_key("kind") {
            current["kind"].as_str().unwrap_or_default()
        } else {
            &kind
        };
        let error = if !parent_category["parent_id"].is_null() {
            Some("Solo se admite un nivel de subcategorías.")
        } else if parent_category["kind"].as_str() != Some(effective_kind) {
            Some("La subcategoría debe tener el mismo tipo que su categoría principal.")
        } else if parent_id == id {
            Some("Una categoría no puede depender de sí misma.")
        } else {
            None
        };
        if let Some(error) = error {
            errors.insert("__all__".into(), json!([error]));
        }
        if !["name", "kind", "parent"].iter().any(|key| errors.contains_key(*key))
            && tx.query_row("SELECT EXISTS(SELECT 1 FROM ledger_category WHERE id<>?1 AND name=?2 AND kind=?3 AND parent_id=?4)",
                params![id, name, kind.as_ref(), parent_id], |row| row.get::<_, bool>(0))?
        {
            errors.entry("__all__").or_insert_with(|| json!([])).as_array_mut()
                .expect("form errors are arrays")
                .push(json!("Categoría con este Nombre, Tipo y Categoría principal ya existe."));
        }
    }
    let sort_order = match payload.get("sort_order") {
        None => current["sort_order"].as_i64(),
        Some(value) if django_form::empty(value) => None,
        Some(value) => match django_form_integer(&django_form::string(value), true) {
            Ok(value) => Some(value),
            Err(message) => {
                errors.insert("sort_order".into(), json!([message]));
                None
            }
        },
    };
    if !errors.is_empty() {
        return Err(Error::Fields(errors));
    }
    if current["child_count"].as_i64().unwrap_or_default() > 0
        && (parent != current["parent_id"].as_i64() || current["kind"] != kind.as_ref())
    {
        return Err(error_field(
            "__all__",
            "Para cambiar el tipo o la categoría principal, mueve primero las subcategorías.",
        ));
    }
    tx.execute(
        "UPDATE ledger_category SET name=?1,kind=?2,parent_id=?3,color=?4,icon=?5,active=?6,exclude_from_analytics=?7,sort_order=?8,is_favorite=?9 WHERE id=?10",
        params![name, kind.as_ref(), parent, color, icon, django_form::checkbox(field("active")),
            django_form::checkbox(field("exclude_from_analytics")), sort_order, django_form::checkbox(&payload["is_favorite"]), id],
    )?;
    invalidate_category_aggregates(tx)?;

    updated(tx, id)
}

fn too_long(limit: usize, size: usize) -> String {
    format!(
        "Asegúrese de que este valor tenga como máximo {limit} caracteres (tiene {size} caracteres)."
    )
}

fn text_field(
    value: &Value,
    field: &str,
    limit: usize,
    required: bool,
    errors: &mut Map<String, Value>,
) -> String {
    let value = django_form::string(value);
    let text = value.trim();
    let size = text.chars().count();
    if required && text.is_empty() {
        errors.insert(field.into(), json!([REQUIRED]));
    } else if size > limit {
        errors.insert(field.into(), json!([too_long(limit, size)]));
    }
    text.to_owned()
}

pub fn impact(db: &Connection, id: i64) -> Result {
    let _snapshot = read_snapshot(db)?;
    let category = category(db, id)?;
    if category.is_null() {
        return Err(Error::Missing);
    }
    let mut statement = db.prepare(
        "SELECT CAST(amount AS TEXT), id, 0 FROM ledger_transaction WHERE category_id=?1 AND transfer_group IS NULL
         UNION ALL SELECT CAST(a.amount AS TEXT), t.id, 1 FROM ledger_transactionallocation a
         JOIN ledger_transaction t ON t.id=a.transaction_id WHERE a.category_id=?1 AND t.transfer_group IS NULL",
    )?;
    let mut total = 0i128;
    let mut transaction_ids = HashSet::new();
    for row in statement.query_map([id], |row| {
        Ok((
            row.get::<_, SqlCents>(0)?.0,
            row.get::<_, i64>(1)?,
            row.get::<_, bool>(2)?,
        ))
    })? {
        let (amount, transaction, allocated) = row?;
        total = total.checked_add(amount).ok_or(Error::Storage)?;
        transaction_ids.insert((transaction, allocated));
    }
    let counts = db.query_row(
        "SELECT (SELECT COUNT(*) FROM ledger_budget WHERE category_id=?1),
                (SELECT COUNT(*) FROM ledger_categoryrule WHERE category_id=?1),
                (SELECT COUNT(*) FROM ledger_importrow WHERE category_id=?1),
                (SELECT COUNT(*) FROM ledger_banktransaction WHERE category_id=?1),
                (SELECT COUNT(*) FROM ledger_categoryprediction WHERE category_id=?1),
                (SELECT COUNT(*) FROM ledger_category WHERE parent_id=?1 AND active)",
        [id],
        |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, i64>(5)?,
            ))
        },
    )?;
    Ok(
        json!({"category":category,"transactions":transaction_ids.len(),
        "transaction_total":money_json(total),"budgets":counts.0,"rules":counts.1,"imports":counts.2,
        "bank_transactions":counts.3,"predictions":counts.4,"children":counts.5}),
    )
}

pub fn deactivate(tx: &Connection, id: i64) -> Result {
    if category(tx, id)?.is_null() {
        return Err(Error::Missing);
    }
    let active_children = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_category WHERE parent_id=?1 AND active)",
        [id],
        |row| row.get::<_, bool>(0),
    )?;
    if active_children {
        return Err(error_field(
            "category",
            "Resuelve primero las subcategorías activas.",
        ));
    }
    let now = Utc::now().format("%Y-%m-%d %H:%M:%S%.6f").to_string();
    tx.execute(
        "UPDATE ledger_category SET active=0, deactivated_at=?1 WHERE id=?2",
        params![now, id],
    )?;
    invalidate_category_aggregates(tx)?;
    updated(tx, id)
}

pub fn order(db: &mut Connection, payload: &Value) -> Result {
    let parsed = |item: &Value| {
        let id = strict_id(&item["id"])?;
        let parent = if item["parent_id"].is_null() {
            None
        } else {
            Some(strict_id(&item["parent_id"])?)
        };
        Some((id, parent))
    };
    let order = match payload.get("order") {
        None => Some(Vec::new()),
        Some(value) => value
            .as_array()
            .and_then(|items| items.iter().map(parsed).collect::<Option<Vec<_>>>()),
    };
    let Some(order) = order else {
        return Err(error_field("order", "El orden de categorías no es válido."));
    };
    if order.iter().map(|(id, _)| id).collect::<HashSet<_>>().len() != order.len() {
        return Err(error_field(
            "order",
            "Cada categoría solo puede aparecer una vez.",
        ));
    }
    write(db, |tx| {
        let mut proposed: HashMap<i64, (Option<i64>, String)> = tx
            .prepare("SELECT id,parent_id,kind FROM ledger_category")?
            .query_map([], |row| Ok((row.get(0)?, (row.get(1)?, row.get(2)?))))?
            .collect::<rusqlite::Result<_>>()?;
        let missing = || error_field("order", "La categoría indicada no existe.");
        let mut changed_family = false;
        for &(id, parent) in &order {
            let (current, _) = proposed.get_mut(&id).ok_or_else(missing)?;
            changed_family |= *current != parent;
            *current = parent;
        }
        for (parent, kind) in proposed.values() {
            let Some(parent) = parent else { continue };
            let (grandparent, parent_kind) = proposed.get(parent).ok_or_else(missing)?;
            if grandparent.is_some() {
                return Err(error_field(
                    "order",
                    "Una categoría no puede depender de sí misma ni de una subcategoría.",
                ));
            }
            if kind != parent_kind {
                return Err(error_field(
                    "order",
                    "La subcategoría debe tener el mismo tipo que su categoría principal.",
                ));
            }
        }
        for (index, (id, parent)) in order.into_iter().enumerate() {
            tx.execute(
                "UPDATE ledger_category SET sort_order=?1,parent_id=?2 WHERE id=?3",
                params![index as i64, parent, id],
            )?;
        }
        if changed_family {
            invalidate_category_aggregates(tx)?;
        }
        Ok(json!({"ok":true}))
    })
}

pub fn favorites(db: &mut Connection, payload: &Value) -> Result {
    let ids = match payload.get("category_ids") {
        None => Some(HashSet::new()),
        Some(value) => value
            .as_array()
            .and_then(|items| items.iter().map(strict_id).collect::<Option<HashSet<_>>>()),
    };
    let Some(ids) = ids else {
        return Err(Error::Invalid(
            "La selección de categorías no es válida.".into(),
        ));
    };
    db.execute(
        "UPDATE ledger_category SET is_favorite=CASE WHEN active AND id IN (SELECT value FROM json_each(?1)) THEN 1 ELSE 0 END",
        [json!(ids).to_string()],
    )?;
    Ok(json!({"ok":true}))
}

pub fn duplicates(db: &Connection) -> Result {
    let _snapshot = read_snapshot(db)?;
    let mut stmt = db.prepare(
        "SELECT json_group_array(id ORDER BY id) FROM ledger_category GROUP BY kind,parent_id,name
         HAVING COUNT(*)>1 ORDER BY kind,parent_id,name",
    )?;
    let groups = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .map(|row| -> Result<_> {
            let ids: Vec<i64> = serde_json::from_str(&row?).map_err(|_| Error::Storage)?;
            category_list(db, &ids)
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(json!({"groups":groups}))
}

fn category_list(db: &Connection, ids: &[i64]) -> Result<Vec<Value>> {
    let mut rows = CategorySummary::for_ids(db, ids, ParentName::BlankIfMissing)?;
    rows.sort_by_key(|r| r.id);
    Ok(rows.iter().map(payload).collect())
}

pub fn unused(db: &Connection, days: Option<i64>) -> Result {
    let _snapshot = read_snapshot(db)?;
    let cutoff = days.and_then(TimeDelta::try_days).and_then(|days| {
        Utc::now()
            .with_timezone(&backend_rust::ledger::calendar::zone())
            .date_naive()
            .checked_sub_signed(days)
    });
    let Some(cutoff) = cutoff.filter(|date| (1..=9999).contains(&chrono::Datelike::year(date)))
    else {
        return Err(Error::Storage);
    };
    let ids = id_list(
        db,
        "SELECT c.id FROM ledger_category c
         WHERE NOT EXISTS(SELECT 1 FROM ledger_transaction WHERE category_id=c.id)
           AND NOT EXISTS(SELECT 1 FROM ledger_transactionallocation WHERE category_id=c.id)
           AND NOT EXISTS(SELECT 1 FROM ledger_budget WHERE category_id=c.id)
           AND NOT EXISTS(SELECT 1 FROM ledger_categoryrule WHERE category_id=c.id)
           AND NOT EXISTS(SELECT 1 FROM ledger_importrow WHERE category_id=c.id)
         ORDER BY c.id",
        [],
    )?;
    Ok(json!({"categories":category_list(db,&ids)?,"cutoff":cutoff.to_string()}))
}

pub fn transactions(db: &Connection, id: i64) -> Result {
    let _snapshot = read_snapshot(db)?;
    if category(db, id)?.is_null() {
        return Err(Error::Missing);
    }
    let ids = id_list(db,
        "SELECT t.id FROM ledger_transaction t WHERE NOT t.archived AND
         (t.category_id=?1 OR EXISTS (SELECT 1 FROM ledger_transactionallocation a WHERE a.transaction_id=t.id AND a.category_id=?1))
         ORDER BY t.date DESC LIMIT 100", [id])?;
    let rows = transaction_json_for_ids(db, &ids).map_err(|_| Error::Storage)?;
    Ok(json!({"transactions":rows}))
}
