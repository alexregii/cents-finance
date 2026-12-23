//! The preview and confirmation read the same source, destination and category.
//! A retry may find the requested limit already in place. A different change
//! requires another preview, even if it affects the last item in the selection.
use super::{Budget, Error, Result, month};
use crate::ledger::category_summary::ParentName;
use crate::ledger::{Cents, SqlCents, cents_from_sqlite_text, format_cents, write};
use crate::signed_json::SignedJson;
use chrono::NaiveDate;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Debug)]
pub(super) enum Conflict {
    BadPreview,
    ChangedPreview,
    Source,
    Destination,
    InvalidSelection,
    Inactive,
    Busy,
    Concurrent,
}

#[derive(Deserialize, Serialize)]
struct Preview {
    version: u8,
    source_month: String,
    target_month: String,
    source: Vec<Source>,
    target: Vec<Destination>,
}

#[derive(Deserialize, Serialize)]
struct Source {
    category_id: i64,
    budget_id: i64,
    limit: String,
    active: bool,
    kind: String,
}

#[derive(Deserialize, Serialize)]
struct Destination {
    category_id: i64,
    budget_id: Option<i64>,
    limit: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
struct Amount {
    id: i64,
    limit: Cents,
}

struct Pair {
    category_id: i64,
    name: String,
    active: bool,
    kind: String,
    source: Amount,
    target: Option<Amount>,
}

impl Pair {
    fn eligible(&self) -> bool {
        self.active && self.kind == "expense"
    }

    fn item(&self) -> Value {
        let status = if !self.active {
            "inactive"
        } else if self.kind != "expense" {
            "unsupported"
        } else if self.target.is_some() {
            "existing"
        } else {
            "new"
        };
        json!({
            "category":{"id":self.category_id,"display_name":self.name,"active":self.active,"kind":self.kind},
            "source_limit":format_cents(self.source.limit),
            "destination_limit":self.target.map(|t|format_cents(t.limit)),
            "status":status,"can_copy":self.eligible(),
            "selected_by_default":self.eligible() && self.target.is_none(),
        })
    }
}

fn pairs(
    db: &Connection,
    source: NaiveDate,
    target: NaiveDate,
    selection: Option<&[i64]>,
) -> rusqlite::Result<Vec<Pair>> {
    let clause = if selection.is_some() {
        "AND src.category_id IN (SELECT value FROM json_each(?3))"
    } else {
        "ORDER BY c.name,c.id,src.id"
    };
    let sql=format!(
        "SELECT src.id,src.category_id,CAST(src.\"limit\" AS TEXT),c.name,c.parent_id,p.name,c.active,c.kind,
                dst.id,CAST(dst.\"limit\" AS TEXT)
         FROM ledger_budget src
         JOIN ledger_category c ON c.id=src.category_id
         LEFT JOIN ledger_category p ON p.id=c.parent_id
         LEFT JOIN ledger_budget dst ON dst.category_id=src.category_id AND dst.month=?2
         WHERE src.month=?1 {clause}"
    );
    let values = [source.to_string(), target.to_string()]
        .into_iter()
        .chain(selection.map(|ids| json!(ids).to_string()));
    db.prepare(&sql)?
        .query_map(rusqlite::params_from_iter(values), |row| {
            let name = ParentName::Optional.display(
                &row.get::<_, String>(3)?,
                row.get(4)?,
                row.get::<_, Option<String>>(5)?.as_deref(),
            )?;
            let source = Amount {
                id: row.get(0)?,
                limit: row.get::<_, SqlCents>(2)?.0,
            };
            let target = match row.get(8)? {
                Some(id) => Some(Amount {
                    id,
                    limit: row.get::<_, SqlCents>(9)?.0,
                }),
                None => None,
            };
            Ok(Pair {
                source,
                target,
                category_id: row.get(1)?,
                name,
                active: row.get(6)?,
                kind: row.get(7)?,
            })
        })?
        .collect()
}

pub(super) fn preview(db: &Connection, source: &str, target: &str, secret: &str) -> Result<Value> {
    let (Some(from), Some(to)) = (month(source), month(target)) else {
        return Err(Error::Invalid(
            "Elige meses válidos para el origen y destino.",
        ));
    };
    if from == to {
        return Err(Error::Invalid(
            "El mes de origen y destino deben ser distintos.",
        ));
    }
    let mut snapshot = Preview {
        version: 1,
        source_month: source.to_owned(),
        target_month: target.to_owned(),
        source: Vec::new(),
        target: Vec::new(),
    };
    let mut items = Vec::new();
    for row in pairs(db, from, to, None)? {
        items.push(row.item());
        snapshot.source.push(Source {
            category_id: row.category_id,
            budget_id: row.source.id,
            limit: format_cents(row.source.limit),
            active: row.active,
            kind: row.kind,
        });
        snapshot.target.push(Destination {
            category_id: row.category_id,
            budget_id: row.target.map(|t| t.id),
            limit: row.target.map(|t| format_cents(t.limit)),
        });
    }
    let token = SignedJson::BudgetCopy
        .sign(&json!(snapshot), secret)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    Ok(
        json!({"ok":true,"source_month":source,"target_month":target,"preview_token":token,"items":items}),
    )
}

struct Selection {
    from: NaiveDate,
    to: NaiveDate,
    categories: Vec<i64>,
    source: HashMap<i64, Source>,
    target: HashMap<i64, Destination>,
}

impl Selection {
    fn parse(body: &Value, secret: &str) -> Result<Self> {
        if !body.is_object() {
            return Err(Error::Invalid("La solicitud de copia no es válida."));
        }
        let (Some(token), Some(ids)) = (
            body["preview_token"].as_str(),
            body["selected_category_ids"].as_array(),
        ) else {
            return Err(Error::Invalid(
                "Genera una vista previa y selecciona presupuestos.",
            ));
        };
        let categories = ids
            .iter()
            .map(|value| {
                value
                    .as_i64()
                    .filter(|id| *id > 0)
                    .ok_or(Error::Invalid("La selección de categorías no es válida."))
            })
            .collect::<Result<Vec<_>>>()?;
        if categories.is_empty() {
            return Err(Error::Invalid("Selecciona al menos un presupuesto."));
        }
        if categories.iter().collect::<HashSet<_>>().len() != categories.len() {
            return Err(Error::Invalid("No repitas una categoría en la selección."));
        }
        let value = SignedJson::BudgetCopy
            .verify(token, secret)
            .ok_or(Error::Conflict(Conflict::BadPreview))?;
        let snapshot: Preview =
            serde_json::from_value(value).map_err(|_| Error::Conflict(Conflict::ChangedPreview))?;
        let from =
            month(&snapshot.source_month).ok_or(Error::Conflict(Conflict::ChangedPreview))?;
        let to = month(&snapshot.target_month).ok_or(Error::Conflict(Conflict::ChangedPreview))?;
        if snapshot.version != 1 || from == to {
            return Err(Error::Conflict(Conflict::ChangedPreview));
        }
        let source: HashMap<_, _> = snapshot
            .source
            .into_iter()
            .map(|s| (s.category_id, s))
            .collect();
        let target: HashMap<_, _> = snapshot
            .target
            .into_iter()
            .map(|t| (t.category_id, t))
            .collect();
        if categories
            .iter()
            .any(|id| !source.contains_key(id) || !target.contains_key(id))
        {
            return Err(Error::Invalid(
                "La selección no coincide con la vista previa.",
            ));
        }
        Ok(Self {
            from,
            to,
            categories,
            source,
            target,
        })
    }

    fn read(&self, db: &Connection) -> rusqlite::Result<HashMap<i64, Pair>> {
        Ok(pairs(db, self.from, self.to, Some(&self.categories))?
            .into_iter()
            .map(|pair| (pair.category_id, pair))
            .collect())
    }

    fn already_applied(&self, row: &Pair) -> Result<Option<i64>> {
        let source = &self.source[&row.category_id];
        if source.budget_id != row.source.id
            || cents_from_sqlite_text(&source.limit).ok() != Some(row.source.limit)
        {
            return Err(Error::Conflict(Conflict::Source));
        }
        if !source.active || source.kind != "expense" {
            return Err(Error::Conflict(Conflict::InvalidSelection));
        }
        if let Some(t) = row.target
            && t.limit == row.source.limit
        {
            return Ok(Some(t.id));
        }
        if !row.eligible() {
            return Err(Error::Conflict(Conflict::Inactive));
        }
        let expected = &self.target[&row.category_id];
        let unchanged = match (expected.budget_id, row.target) {
            (None, None) => true,
            (Some(id), Some(current)) => {
                id == current.id
                    && expected
                        .limit
                        .as_deref()
                        .and_then(|value| cents_from_sqlite_text(value).ok())
                        == Some(current.limit)
            }
            _ => false,
        };
        if !unchanged {
            return Err(Error::Conflict(Conflict::Destination));
        }
        Ok(None)
    }

    fn apply(&self, db: &Connection) -> Result<Value> {
        let current = self.read(db)?;
        let mut ids = Vec::with_capacity(self.categories.len());
        let mut created = 0usize;
        let mut updated = 0usize;
        for category in &self.categories {
            let row = current
                .get(category)
                .ok_or(Error::Conflict(Conflict::Source))?;
            if let Some(id) = self.already_applied(row)? {
                ids.push(id);
                continue;
            }
            let budget = Budget {
                month: self.to,
                category: *category,
                limit: row.source.limit,
            };
            ids.push(budget.save(db, row.target.map(|t| t.id))?);
            if row.target.is_some() {
                updated += 1;
            } else {
                created += 1;
            }
        }
        // Verify the whole selection after the last operation, including unchanged
        // rows. A silent or partial write must never yield a successful receipt.
        let saved = self.read(db)?;
        for (&category, &id) in self.categories.iter().zip(&ids) {
            let expected = current[&category].source;
            if !saved.get(&category).is_some_and(|row| {
                row.source == expected
                    && row.target
                        == Some(Amount {
                            id,
                            limit: expected.limit,
                        })
            }) {
                return Err(rusqlite::Error::InvalidQuery.into());
            }
        }
        Ok(
            json!({"ok":true,"created":created,"updated":updated,"unchanged":ids.len()-created-updated,"budget_ids":ids}),
        )
    }
}

pub(super) fn confirm(db: &mut Connection, body: &Value, secret: &str) -> Result<Value> {
    let selection = Selection::parse(body, secret)?;
    match write(db, |tx| selection.apply(tx)) {
        Err(Error::Storage(e)) if crate::ledger::is_contention(&e) => {
            Err(Error::Conflict(Conflict::Busy))
        }
        Err(Error::Storage(e)) => match e.sqlite_error() {
            Some(err)
                if matches!(
                    err.extended_code,
                    rusqlite::ffi::SQLITE_CONSTRAINT_PRIMARYKEY
                        | rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
                ) =>
            {
                Err(Error::Conflict(Conflict::Concurrent))
            }
            _ => Err(Error::Storage(e)),
        },
        result => result,
    }
}
