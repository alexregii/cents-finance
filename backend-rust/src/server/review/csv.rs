//! Import profiles, CSV batch projections and review decisions.
use super::super::datetime_madrid as localize_datetime;
use super::{Error, Review, ReviewDuplicates, Source, storage};
use backend_rust::ledger::{
    Cents, accounts, cents_from_sqlite_text, money_json, read_snapshot, write_one,
};
use backend_rust::legacy_duplicates::Pending;
use backend_rust::transaction_fingerprint::transaction_fingerprint;
use csv_import::{
    CsvIssue, ImportError, get_or_create_import_category, load_profile, parse_csv_upload,
    parse_template_upload, preview_csv,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params, params_from_iter};
use serde_json::{Map, Value, json};

impl From<ImportError> for Error {
    fn from(error: ImportError) -> Self {
        match error {
            ImportError::Invalid(message) => Self::Invalid(message),
            ImportError::Csv(issue) => Self::Invalid(issue.message),
            ImportError::Database(error) => storage(error),
        }
    }
}

pub fn collection(connection: &Connection) -> Result<Value, Error> {
    let _snapshot = read_snapshot(connection)?;
    let profiles = profiles(connection, None)?;
    let default_profile_id = profiles
        .iter()
        .find(|p| matches!(p["name"].as_str(), Some("CSV genérico" | "Generic CSV")))
        .or_else(|| {
            // Setup seeds the first profile only. A matching name on a custom
            // profile must never change an existing ledger's default.
            profiles.first().filter(|p| {
                matches!(p["name"].as_str(), Some("CSV générique" | "Standard-CSV"))
                    && FIELDS[1..]
                        .iter()
                        .all(|&(key, default, _)| p[key] == default)
            })
        })
        .map(|p| &p["id"]);
    let batches = batches(connection, None, &profiles)?;
    let accounts =
        accounts::active_account_options(connection, &localize_datetime).map_err(storage)?;
    Ok(json!({
        "profiles": profiles, "default_profile_id": default_profile_id,
        "batches": batches, "accounts": accounts,
    }))
}

const FIELDS: [(&str, &str, usize); 8] = [
    ("name", "", 80),
    ("delimiter", ",", 1),
    ("date_format", "%Y-%m-%d", 30),
    ("date_column", "date", 80),
    ("description_column", "description", 80),
    ("amount_column", "amount", 80),
    ("category_column", "category", 80),
    ("subcategory_column", "subcategory", 80),
];

pub fn create_profile(
    connection: &mut Connection,
    payload: &Map<String, Value>,
) -> Result<Value, Error> {
    let mut values = Vec::new();
    for (field, default, max_len) in FIELDS {
        let value = payload
            .get(field)
            .and_then(Value::as_str)
            .unwrap_or(default);
        if value.chars().count() > max_len
            || (field == "name" && value.trim().is_empty())
            || (field == "delimiter" && matches!(value, "" | "\"" | "\r" | "\n"))
        {
            return Err(Error::Invalid(format!("El campo {field} no es válido.")));
        }
        values.push(value);
    }
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    write_one(
        &tx,
        "INSERT INTO ledger_importprofile(name, delimiter, date_format, date_column,
            description_column, amount_column, category_column, subcategory_column)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
        params_from_iter(values),
    )
    .map_err(|error| {
        if error
            .sqlite_error()
            .is_some_and(|e| e.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE)
        {
            Error::Invalid("Ya existe un perfil con ese nombre.".into())
        } else {
            storage(error)
        }
    })?;
    let profile = profiles(&tx, Some(tx.last_insert_rowid()))?
        .pop()
        .ok_or(rusqlite::Error::QueryReturnedNoRows)?;
    tx.commit()?;
    Ok(json!({"ok":true, "profile":profile}))
}

fn profiles(db: &Connection, id: Option<i64>) -> rusqlite::Result<Vec<Value>> {
    db.prepare(
        "SELECT id, name, delimiter, date_format, date_column, description_column,
                amount_column, category_column, subcategory_column
         FROM ledger_importprofile WHERE ?1 IS NULL OR id = ?1 ORDER BY id",
    )?
    .query_map([id], |row| {
        let mut profile = json!({"id": row.get::<_, i64>(0)?});
        for (key, _, _) in FIELDS {
            profile[key] = Value::String(row.get(key)?);
        }
        Ok(profile)
    })?
    .collect()
}

pub enum FormError {
    Field(&'static str, Error),
    File(CsvIssue),
}

impl From<ImportError> for FormError {
    fn from(error: ImportError) -> Self {
        match error {
            ImportError::Csv(issue) => Self::File(issue),
            ImportError::Invalid(message) => Self::Field(
                "file",
                Error::Invalid(format!("No se pudo leer el CSV: {message}")),
            ),
            ImportError::Database(error) => Self::Field("file", storage(error)),
        }
    }
}

pub fn file_error(reason: &'static str, message: impl Into<String>) -> FormError {
    FormError::File(CsvIssue {
        reason,
        row: None,
        message: message.into(),
    })
}

fn missing_file() -> FormError {
    file_error("empty", "Este campo es obligatorio.")
}

pub fn preview(file: Option<(&str, &[u8])>) -> Result<Value, FormError> {
    let (name, bytes) = file.ok_or_else(missing_file)?;
    let preview = preview_csv(name, bytes)?;
    let rows: Vec<_> = preview.rows.into_iter().map(|r| json!({
        "row":r.row, "date":r.date, "description":r.description, "amount_cents":r.amount_cents,
    })).collect();
    Ok(json!({
        "ok":true, "template":preview.template, "row_count":preview.row_count,
        "ambiguous_dates":preview.ambiguous_dates, "split_amounts":preview.split_amounts,
        "fees":preview.fees, "currency_column":preview.currency_column, "rows":rows,
    }))
}

mod statement;
pub use statement::statement;

pub fn upload(
    db: &mut Connection,
    fields: &Map<String, Value>,
    file: Option<(&str, &[u8])>,
) -> Result<Value, FormError> {
    enum Selection<'a> {
        Manual(i64),
        Template(&'a str),
    }
    let invalid_account = || {
        FormError::Field(
            "account",
            Error::Invalid("Selecciona una cuenta válida.".into()),
        )
    };
    let invalid_profile = || {
        FormError::Field(
            "profile",
            Error::Invalid("Selecciona un perfil válido.".into()),
        )
    };
    let account_id = field_id(fields, "account").ok_or_else(invalid_account)?;
    let selection = match (fields.get("template"), fields.get("confirmed")) {
        (None, None) => Selection::Manual(field_id(fields, "profile").ok_or_else(invalid_profile)?),
        (Some(Value::String(template)), Some(confirmed))
            if !fields.contains_key("profile") && confirmed == "true" =>
        {
            Selection::Template(template)
        }
        _ => return Err(file_error("confirmation", "Confirma el formato del CSV.")),
    };
    let (name, bytes) = file.ok_or_else(missing_file)?;
    let active: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM ledger_account WHERE id=?1 AND active=1)",
            [account_id],
            |row| row.get(0),
        )
        .map_err(|error| FormError::Field("file", storage(error)))?;
    if !active {
        return Err(invalid_account());
    }
    let batch = match selection {
        Selection::Manual(profile_id) => {
            let profile = load_profile(db, profile_id)
                .optional()
                .map_err(|error| FormError::Field("file", storage(error)))?
                .ok_or_else(invalid_profile)?;
            parse_csv_upload(db, account_id, &profile, name, bytes)?
        }
        Selection::Template(template) => {
            parse_template_upload(db, account_id, template, name, bytes)?
        }
    };
    let payload = batch_json(db, batch.id).map_err(|e| FormError::Field("file", e))?;
    Ok(json!({"ok":true, "batch":payload}))
}

pub fn batch_json(db: &Connection, id: i64) -> Result<Value, Error> {
    let _snapshot = read_snapshot(db)?;
    let profile_id = db
        .query_row(
            "SELECT profile_id FROM ledger_importbatch WHERE id = ?1",
            [id],
            |row| row.get::<_, Option<i64>>(0),
        )
        .optional()?
        .flatten();
    let profiles = match profile_id {
        Some(id) => profiles(db, Some(id))?,
        None => Vec::new(),
    };
    batches(db, Some(id), &profiles)?
        .pop()
        .ok_or_else(|| Error::Missing("Lote no encontrado.".into()))
}

fn batches(db: &Connection, id: Option<i64>, profiles: &[Value]) -> Result<Vec<Value>, Error> {
    let mut statement = db.prepare(
        "SELECT b.id, b.filename, b.account_id, b.profile_id, b.status, b.created_at,
           (SELECT COUNT(*) FROM ledger_importrow WHERE batch_id = b.id AND status = 'pending'),
           (SELECT COUNT(*) FROM ledger_importrow WHERE batch_id = b.id)
         FROM ledger_importbatch b
         WHERE b.id = ?1 OR (?1 IS NULL AND (
           b.status = 'review' OR b.id IN (
             SELECT id FROM ledger_importbatch WHERE status <> 'review'
             ORDER BY created_at DESC, id DESC LIMIT 20)))
         ORDER BY b.created_at DESC, b.id DESC",
    )?;
    let mut accounts = std::collections::HashMap::new();
    let mut rows = statement.query([id])?;
    let mut result = Vec::new();
    while let Some(row) = rows.next()? {
        let account_id: i64 = row.get(2)?;
        if let std::collections::hash_map::Entry::Vacant(slot) = accounts.entry(account_id) {
            let account = accounts::account_reference_json(db, account_id, 0, &localize_datetime)
                .map_err(storage)?
                .ok_or_else(|| Error::Storage("Cuenta no encontrada.".into()))?;
            slot.insert(account);
        }
        let profile_id: Option<i64> = row.get(3)?;
        let profile = profile_id
            .map(|id| {
                profiles
                    .iter()
                    .find(|p| p["id"] == id)
                    .ok_or(rusqlite::Error::QueryReturnedNoRows)
            })
            .transpose()?;
        let status: String = row.get(4)?;
        let display = match status.as_str() {
            "review" => "En revisión",
            "completed" => "Completada",
            _ => "",
        };
        result.push(json!({
            "id":row.get::<_, i64>(0)?,
            "filename":row.get::<_, String>(1)?,
            "account":accounts[&account_id], "profile":profile, "status":status,
            "status_display":display,
            "created_at":localize_datetime(&row.get::<_, String>(5)?),
            "pending_count":row.get::<_, i64>(6)?,
            "row_count":row.get::<_, i64>(7)?,
        }));
    }
    Ok(result)
}

pub fn rows(
    connection: &Connection,
    batch_id: i64,
    status: &str,
    requested: i64,
    include_review: bool,
) -> Result<Value, Error> {
    let _snapshot = read_snapshot(connection)?;
    let batch = batch_json(connection, batch_id)?;
    let rows: i64 = connection.query_row(
        "SELECT COUNT(*) FROM ledger_importrow WHERE batch_id=?1 AND (?2='' OR status=?2)",
        params![batch_id, status],
        |r| r.get(0),
    )?;
    let pages = (rows + 99) / 100;
    let page = if pages == 0 { 1 } else { requested.min(pages) };
    let mut review = Review::new(connection, Source::Csv);
    let categories = review.active_categories()?;
    let query = row_select(connection)?;
    let sql = format!(
        "{query}
        WHERE row.batch_id = ?1 AND (?2 = '' OR row.status = ?2)
        ORDER BY row.row_number LIMIT 100 OFFSET ?3"
    );
    let mut statement = connection.prepare(&sql)?;
    let page_rows = statement
        .query_map(params![batch_id, status, (page - 1) * 100], read_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let reopened = review.reopened(page_rows.iter().filter_map(|row| row.transaction_id))?;
    let mut result = Vec::with_capacity(page_rows.len());
    for row in page_rows {
        let linked = row.transaction_id.and_then(|id| reopened.get(&id));
        result.push(row_json(
            &mut review,
            &row,
            linked.unwrap_or(&super::Reopened::default()),
            include_review,
        )?);
    }
    Ok(json!({
        "batch": batch, "count": rows, "page": page, "num_pages": pages.max(1),
        "has_next": page < pages, "has_previous": page > 1, "results": result, "categories": categories,
    }))
}

fn row_json(
    review: &mut Review,
    row: &Row,
    reopened: &super::Reopened,
    include_review: bool,
) -> Result<Value, Error> {
    let cents = cents_from_sqlite_text(&row.amount)?;
    let canonical = row.canonical(cents);
    let pending = row.status == "pending";
    let comparison = if pending && include_review {
        review.duplicates.comparison(
            review.db,
            row.account_id,
            Pending::Csv(row.id),
            &row.fingerprint,
            &canonical,
        )?
    } else {
        None
    };
    let duplicate = if pending && include_review {
        row.possible_duplicate || comparison.is_some()
    } else {
        row.duplicate(review.db, &mut review.duplicates, &canonical)?
    };
    let warnings: &[&str] = if duplicate {
        &["possible-duplicate"]
    } else {
        &[]
    };
    let category = match (reopened.split(), row.category_id) {
        (false, Some(id)) => review.category(id)?,
        _ => Value::Null,
    };
    let status_display = match row.status.as_str() {
        "pending" => "Pendiente",
        "imported" => "Importada",
        "skipped" => "Omitida",
        _ => "",
    };
    let (matches, category_suggestion) = if pending && row.choice.is_none() && !reopened.split() {
        review.matching_rules(row.rule_target(cents, !duplicate), include_review)?
    } else {
        Default::default()
    };
    let mut payload = json!({
        "id": row.id, "batch_id": row.batch_id, "row_number": row.row_number,
        "date": row.date, "description": row.description, "amount": money_json(cents),
        "kind": row.kind, "category": category, "category_rule_matches": matches,
        "possible_duplicate": duplicate, "status": row.status,
        "status_display": status_display, "transaction_id": row.transaction_id,
    });
    if include_review {
        payload["category_suggestion"] = category_suggestion;
        payload["comparison"] = comparison.unwrap_or(Value::Null);
        payload["review"] = super::policy(
            Source::Csv,
            pending,
            reopened.split(),
            &row.kind,
            warnings,
            false,
        );
    }
    if let Some((parent, child)) = &row.choice {
        let roots = cents_storage::category::matches(review.db, &row.kind, None, parent)?.active;
        let mut ids = Vec::new();
        if !child.is_empty() {
            for root in &roots {
                ids.extend(
                    cents_storage::category::matches(review.db, &row.kind, Some(*root), child)?
                        .active,
                );
            }
        }
        if ids.is_empty() || roots.len() > 1 {
            ids.extend(roots);
        }
        payload["category_choice"] = json!({"parent":parent,"child":child,"ids":ids});
        if include_review {
            payload["review"]["requires_category"] = true.into();
            payload["review"]["can_select"] = false.into();
        }
    }
    Ok(reopened.apply(row.transaction_id, payload))
}

pub fn delete_batch(connection: &mut Connection, id: i64) -> Result<Value, Error> {
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let filename: String = tx
        .query_row(
            "SELECT filename FROM ledger_importbatch WHERE id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Error::Missing("Lote no encontrado.".into()))?;
    let linked: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_importrow WHERE batch_id=?1 AND transaction_id IS NOT NULL)",
        [id],
        |r| r.get(0),
    )?;
    if linked {
        return Err(Error::Invalid(
            "No se puede eliminar un lote CSV que ya creó movimientos.".into(),
        ));
    }
    cents_storage::schema::clear_batch_choices(&tx, id)?;
    tx.execute("DELETE FROM ledger_importrow WHERE batch_id=?1", [id])?;
    write_one(&tx, "DELETE FROM ledger_importbatch WHERE id=?1", [id])?;
    tx.commit()?;
    Ok(json!({"ok":true,"message":format!("Lote CSV {filename} eliminado.")}))
}

fn safe_row_ids(
    db: &Connection,
    batch_id: i64,
    duplicates: &mut ReviewDuplicates,
) -> Result<Vec<i64>, Error> {
    let query = row_select(db)?;
    let mut stmt = db.prepare(&format!(
        "{query} WHERE row.batch_id=?1 AND row.status='pending' AND row.possible_duplicate=0
         ORDER BY row.row_number"
    ))?;
    let mut ids = Vec::new();
    for row in stmt.query_map([batch_id], read_row)? {
        let row = row?;
        let canonical = row.canonical(cents_from_sqlite_text(&row.amount)?);
        if row.choice.is_none() && !row.duplicate(db, duplicates, &canonical)? {
            ids.push(row.id);
        }
    }
    Ok(ids)
}

fn require_batch(db: &Connection, batch_id: i64) -> Result<(), Error> {
    db.query_row(
        "SELECT 1 FROM ledger_importbatch WHERE id=?1",
        [batch_id],
        |_| Ok(()),
    )
    .optional()?
    .ok_or_else(|| Error::Missing("Lote no encontrado.".into()))
}

// Only the confirmation sheet needs a full-file scan. Keep ordinary page reads bounded.
pub fn batch_detail(db: &Connection, batch_id: i64, review: bool) -> Result<Value, Error> {
    let _snapshot = read_snapshot(db)?;
    let mut detail = json!({"batch":batch_json(db, batch_id)?});
    if review {
        let ids = safe_row_ids(db, batch_id, &mut ReviewDuplicates::default())?;
        detail["safe_count"] = ids.len().into();
    }
    Ok(detail)
}

pub fn confirm_safe_batch(
    connection: &mut Connection,
    batch_id: i64,
    expected_count: Option<u64>,
) -> Result<Value, Error> {
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    require_batch(&tx, batch_id)?;
    let mut duplicates = ReviewDuplicates::default();
    let removed = safe_row_ids(&tx, batch_id, &mut duplicates)?;
    if expected_count.is_some_and(|expected| expected != removed.len() as u64) {
        return Err(Error::Conflict(
            "Ha cambiado el número de filas sin avisos. Actualiza la revisión antes de importar."
                .into(),
        ));
    }
    for &id in &removed {
        let row = load_row(&tx, id)?.ok_or_else(|| Error::Invalid("Fila no encontrada.".into()))?;
        confirm_one(&tx, &row, false, &mut duplicates)?;
    }
    let imported = removed.len();
    complete_batch_if_done(&tx, batch_id)?;
    tx.commit()?;
    let message = if imported == 1 {
        "1 fila importada.".to_owned()
    } else {
        format!("{imported} filas importadas.")
    };
    Ok(json!({"ok":true,"message":message,"imported":imported,"removed":removed}))
}

pub fn row_action(
    connection: &mut Connection,
    row_id: i64,
    action: &str,
    payload: &Map<String, Value>,
) -> Result<Value, Error> {
    if !["category", "force", "confirm", "skip"].contains(&action) {
        return Err(Error::Invalid("Acción de importación no válida.".into()));
    }
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut row = load_row(&tx, row_id)?.ok_or(Error::Missing("Fila no encontrada.".into()))?;
    let processed = json!({"ok":true,"removed":[row_id],"message":format!("Fila {} procesada.",row.row_number)});
    if row.status != "pending" {
        if action == "category" {
            return Err(Error::Conflict("La fila ya no está pendiente.".into()));
        }
        return Ok(processed);
    }
    let name = |field: &str| match payload.get(field) {
        None | Some(Value::Null) => Ok(""),
        Some(Value::String(value)) => Ok(value.trim()),
        _ => Err(Error::Invalid(
            "El nombre de la categoría no es válido.".into(),
        )),
    };
    let new_category = name("new_category")?;
    let new_subcategory = name("new_subcategory")?;
    let requested = payload
        .get("category")
        .filter(|v| !v.is_null() && v.as_str() != Some(""))
        .map(parse_value_id)
        .transpose()
        .map_err(Error::Invalid)?;
    let mut review = Review::new(&tx, Source::Csv);
    let links = review.reopened(row.transaction_id.into_iter())?;
    let empty = super::Reopened::default();
    let reopened = row
        .transaction_id
        .and_then(|id| links.get(&id))
        .unwrap_or(&empty);
    let category_requested = action == "category"
        || (matches!(action, "confirm" | "force")
            && (requested.is_some() || !new_category.is_empty() || !new_subcategory.is_empty()));
    if reopened.allocated && category_requested {
        return Err(Error::Conflict(
            "El reparto existente se conserva al reconfirmar y no admite una categoría única."
                .into(),
        ));
    }
    if payload.contains_key("category") {
        row.select_category(&tx, requested)?;
    }
    if !new_category.is_empty() || !new_subcategory.is_empty() {
        let category =
            get_or_create_import_category(&tx, &row.kind, new_category, new_subcategory)?;
        row.select_category(&tx, category)?;
    }
    if action == "category" {
        if row.choice.is_some() {
            return Err(Error::Invalid(CATEGORY_REQUIRED.into()));
        }
        let value = row_json(&mut review, &row, reopened, false)?;
        tx.commit()?;
        return Ok(
            json!({"ok":true,"row":value,"message":format!("Categoría de la fila {} actualizada.",row.row_number)}),
        );
    }
    if action == "skip" {
        skip_row(&tx, &row)?;
    } else {
        confirm_one(
            &tx,
            &row,
            action == "force",
            &mut ReviewDuplicates::default(),
        )?;
    }
    complete_batch_if_done(&tx, row.batch_id)?;
    tx.commit()?;
    Ok(processed)
}

fn skip_row(db: &Connection, row: &Row) -> rusqlite::Result<()> {
    row.clear_choice(db)?;
    write_one(
        db,
        "UPDATE ledger_importrow SET status='skipped' WHERE id=?1 AND status='pending'",
        [row.id],
    )
}

pub fn bulk_action(
    connection: &mut Connection,
    batch_id: i64,
    payload: &Map<String, Value>,
) -> Result<Value, Error> {
    let action = payload.get("action").and_then(Value::as_str).unwrap_or("");
    if !["confirm", "force", "skip", "import_safe"].contains(&action) {
        return Err(Error::Invalid("Acción de importación no válida.".into()));
    }
    let mut tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    require_batch(&tx, batch_id)?;
    let mut duplicates = ReviewDuplicates::default();
    let ids = if action == "import_safe" {
        safe_row_ids(&tx, batch_id, &mut duplicates)?
    } else {
        let values = payload
            .get("rows")
            .and_then(Value::as_array)
            .filter(|v| !v.is_empty())
            .ok_or(Error::Invalid("Selecciona al menos una fila.".into()))?;
        let selected = values
            .iter()
            .map(parse_value_id)
            .collect::<Result<Vec<_>, _>>()
            .map_err(Error::Invalid)?;
        tx.prepare(
            "SELECT r.id FROM json_each(?1) selected
                    JOIN ledger_importrow r ON r.id=selected.value
                    WHERE r.batch_id=?2 AND r.status='pending'
                    GROUP BY r.id ORDER BY r.row_number, MIN(selected.key)",
        )?
        .query_map(params![json!(selected).to_string(), batch_id], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<i64>>>()?
    };
    let mut removed = Vec::new();
    let mut failed = Vec::new();
    let categories = match payload.get("categories") {
        None => None,
        Some(Value::Object(categories)) => Some(categories),
        _ => {
            return Err(Error::Invalid(
                "Las categorías de las filas no son válidas.".into(),
            ));
        }
    };
    for id in ids {
        let Some(mut row) = load_row(&tx, id)? else {
            continue;
        };
        if row.batch_id != batch_id || row.status != "pending" {
            continue;
        }
        let category = categories
            .and_then(|values| values.get(&id.to_string()))
            .filter(|v| {
                !v.is_null()
                    && v.as_str() != Some("")
                    && v.as_str() != Some("0")
                    && v.as_i64() != Some(0)
            })
            .map(parse_value_id)
            .transpose()
            .map_err(Error::Invalid)?;
        let savepoint = tx.savepoint()?;
        let outcome = (|| -> Result<(), Error> {
            if let Some(category) = category {
                if let Some(link) = row.transaction_id
                    && savepoint.query_row(
                        "SELECT COUNT(*) > 0 FROM ledger_transaction t
                        JOIN ledger_transactionallocation a ON a.transaction_id=t.id
                        WHERE t.id=?1 AND t.source='csv' AND t.archived=1",
                        [link],
                        |r| r.get::<_, bool>(0),
                    )?
                {
                    return Err(Error::Invalid("La fila pertenece a un movimiento repartido que debe conservar sus partidas.".into()));
                }
                row.select_category(&savepoint, Some(category))?;
            }
            if action == "skip" {
                skip_row(&savepoint, &row)?;
            } else {
                confirm_one(&savepoint, &row, action == "force", &mut duplicates)?;
            }
            Ok(())
        })();
        match outcome {
            Ok(()) => {
                savepoint.commit()?;
                removed.push(id);
            }
            Err(error @ Error::Storage(_)) => return Err(error),
            Err(_) => {
                // A rejected row rolls back independently. A failed rollback aborts the batch.
                savepoint.finish()?;
                failed.push(id);
            }
        }
    }
    complete_batch_if_done(&tx, batch_id)?;
    tx.commit()?;
    let mut message = format!("{} filas procesadas.", removed.len());
    if !failed.is_empty() {
        message.push_str(&format!(" {} requieren revisión individual.", failed.len()));
    }
    Ok(json!({"ok":true,"removed":removed,"failed":failed,"message":message}))
}

struct Row {
    id: i64,
    choice: Option<(String, String)>,
    batch_id: i64,
    batch_in_review: bool,
    row_number: i64,
    date: String,
    description: String,
    amount: String,
    kind: String,
    fingerprint: String,
    possible_duplicate: bool,
    status: String,
    account_id: i64,
    category_id: Option<i64>,
    transaction_id: Option<i64>,
}

impl Row {
    fn canonical(&self, cents: Cents) -> String {
        transaction_fingerprint(
            self.account_id,
            &self.date,
            &self.description,
            cents,
            &self.kind,
        )
    }

    fn duplicate(
        &self,
        db: &Connection,
        duplicates: &mut ReviewDuplicates,
        canonical: &str,
    ) -> rusqlite::Result<bool> {
        Ok(self.possible_duplicate
            || duplicates.matches(
                db,
                self.account_id,
                Pending::Csv(self.id),
                &self.fingerprint,
                canonical,
            )?)
    }

    fn validate_category(&self, db: &Connection, category: Option<i64>) -> Result<(), Error> {
        if let Some(id) = category
            && !db.query_row(
                "SELECT EXISTS(SELECT 1 FROM ledger_category WHERE id=?1 AND kind=?2
                 AND (active=1 OR EXISTS(SELECT 1 FROM ledger_transaction
                     WHERE id=?3 AND source='csv' AND archived=1 AND category_id=?1)))",
                params![id, self.kind, self.transaction_id],
                |row| row.get::<_, bool>(0),
            )?
        {
            return Err(Error::Invalid(
                "La categoría seleccionada no está disponible para esta fila.".into(),
            ));
        }
        Ok(())
    }

    fn clear_choice(&self, db: &Connection) -> rusqlite::Result<()> {
        if self.choice.is_some() {
            write_one(
                db,
                "DELETE FROM cents_csv_category_choice WHERE row_id=?1",
                [self.id],
            )?;
        }
        Ok(())
    }

    fn select_category(&mut self, db: &Connection, category: Option<i64>) -> Result<(), Error> {
        self.validate_category(db, category)?;
        write_one(
            db,
            "UPDATE ledger_importrow SET category_id=?1 WHERE id=?2 AND status='pending'",
            params![category, self.id],
        )?;
        if category.is_some() {
            self.clear_choice(db)?;
            self.choice = None;
        }
        self.category_id = category;
        Ok(())
    }
}

fn row_select(db: &Connection) -> rusqlite::Result<String> {
    let (columns, join) = if cents_storage::schema::has_csv_choices(db)? {
        (
            "choice.parent,choice.child",
            "LEFT JOIN cents_csv_category_choice choice ON choice.row_id=row.id",
        )
    } else {
        ("NULL,NULL", "")
    };
    Ok(format!("
    SELECT row.id, row.batch_id, row.row_number, row.date, row.description, CAST(row.amount AS TEXT),
           row.kind, row.fingerprint, row.possible_duplicate, row.status, batch.account_id,
           row.category_id, row.transaction_id, edited.description, edited.fingerprint,
           batch.status='review', {columns}
    FROM ledger_importrow row JOIN ledger_importbatch batch ON batch.id = row.batch_id
    LEFT JOIN ledger_transaction edited ON edited.id=row.transaction_id AND row.status='pending'
        AND edited.source='csv' AND edited.archived=1 AND edited.description<>row.description
        AND (SELECT COUNT(*) FROM ledger_transactionallocation WHERE transaction_id=edited.id)>1 {join}"))
}

fn read_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Row> {
    let mut row = Row {
        id: r.get(0)?,
        batch_id: r.get(1)?,
        row_number: r.get(2)?,
        date: r.get(3)?,
        description: r.get(4)?,
        amount: r.get(5)?,
        kind: r.get(6)?,
        fingerprint: r.get(7)?,
        possible_duplicate: r.get(8)?,
        status: r.get(9)?,
        account_id: r.get(10)?,
        category_id: r.get(11)?,
        transaction_id: r.get(12)?,
        batch_in_review: r.get(15)?,
        choice: r.get::<_, Option<String>>(16)?.zip(r.get(17)?),
    };
    // A real split edit updates the movement fingerprint, leaving the original CSV intact.
    if let Some(edited) = r.get::<_, Option<String>>(13)?
        && let Ok(cents) = cents_from_sqlite_text(&row.amount)
        && transaction_fingerprint(row.account_id, &row.date, &edited, cents, &row.kind)
            == r.get::<_, String>(14)?
    {
        row.description = edited;
    }
    Ok(row)
}

impl Row {
    fn rule_target(&self, amount: Cents, no_warnings: bool) -> super::rules::RuleTarget<'_> {
        super::rules::RuleTarget {
            source: "csv",
            id: self.id,
            container: self.batch_id,
            account: self.account_id,
            date: &self.date,
            description: &self.description,
            amount,
            kind: &self.kind,
            category: self.category_id,
            pending_unlinked: self.status == "pending" && self.transaction_id.is_none(),
            can_suggest: no_warnings && self.batch_in_review,
            predicted_category: None,
        }
    }
}

pub fn check_rule_target(
    connection: &Connection,
    id: i64,
    rule: &super::rules::Rule,
    destination: &Value,
    version: &str,
    suggestion_rules: Option<&[super::rules::Rule]>,
) -> rusqlite::Result<Option<super::rules::RuleEdit>> {
    let Some(row) = load_row(connection, id)? else {
        return Ok(None);
    };
    if row.choice.is_some() {
        return Ok(None);
    }
    let Ok(amount) = cents_from_sqlite_text(&row.amount) else {
        return Ok(None);
    };
    let no_warnings = suggestion_rules.is_some()
        && !row.possible_duplicate
        && !ReviewDuplicates::matches_one(
            connection,
            row.account_id,
            Pending::Csv(row.id),
            &row.fingerprint,
            &row.canonical(amount),
            &row.date,
            &row.kind,
        )?;
    Ok(row
        .rule_target(amount, no_warnings)
        .check(rule, destination, version, suggestion_rules))
}

fn load_row(connection: &Connection, id: i64) -> rusqlite::Result<Option<Row>> {
    connection
        .query_row(
            &format!("{} WHERE row.id = ?1", row_select(connection)?),
            [id],
            read_row,
        )
        .optional()
}

const CATEGORY_REQUIRED: &str = "Hay varias categorías con ese nombre. Elige una de la lista.";

fn confirm_one(
    tx: &Connection,
    row: &Row,
    force: bool,
    duplicates: &mut ReviewDuplicates,
) -> Result<(), Error> {
    let id = row.id;
    if row.choice.is_some() {
        return Err(Error::Invalid(CATEGORY_REQUIRED.into()));
    }
    if backend_rust::ledger::calendar::complete_date(&row.date).is_none() {
        return Err(Error::Invalid(
            "La fecha de la fila CSV no es válida.".into(),
        ));
    }
    let active_account: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_account WHERE id=?1 AND active=1)",
        [row.account_id],
        |result| result.get(0),
    )?;
    if !active_account {
        return Err(Error::Invalid(
            "La cuenta de la importación ya no existe.".into(),
        ));
    }
    let row_cents = cents_from_sqlite_text(&row.amount)?;
    if !super::valid_booking(&row.kind, row_cents) {
        return Err(Error::Invalid(format!(
            "La fila {} tiene un importe fuera del rango permitido.",
            row.row_number
        )));
    }
    let fingerprint = row.canonical(row_cents);
    if !force && row.duplicate(tx, duplicates, &fingerprint)? {
        return Err(Error::Invalid(
            "La fila coincide con otro movimiento o una importación pendiente y requiere revisión."
                .into(),
        ));
    }
    row.validate_category(tx, row.category_id)?;
    let category = row.category_id;
    let mut has_allocations = false;
    let transaction_id = if let Some(existing) = row.transaction_id {
        let current = tx
            .query_row(
                "SELECT account_id,kind,CAST(amount AS TEXT),date,description,
                    EXISTS(SELECT 1 FROM ledger_transactionallocation WHERE transaction_id=?1)
             FROM ledger_transaction WHERE id=?1 AND source='csv' AND archived=1",
                [existing],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, bool>(5)?,
                    ))
                },
            )
            .optional()?
            .ok_or_else(|| {
                Error::Invalid(
                    "El movimiento reabierto ya no está disponible para esta fila CSV.".into(),
                )
            })?;
        let (account, kind, amount, date, description, allocated) = current;
        has_allocations = allocated;
        let current_cents = cents_from_sqlite_text(&amount)?;
        if allocated
            && (account != row.account_id
                || kind != row.kind
                || current_cents != row_cents
                || date != row.date
                || description != row.description)
        {
            return Err(Error::Invalid(
                "La fila CSV cambió; no se pueden conservar las partidas del movimiento reabierto."
                    .into(),
            ));
        }
        let restored_category = if has_allocations { None } else { category };
        write_one(tx,
            "UPDATE ledger_transaction SET archived=0,account_id=?1,kind=?2,amount=?3,date=?4,
             description=?5,category_id=?6,fingerprint=?7,updated_at=strftime('%Y-%m-%d %H:%M:%f','now')
             WHERE id=?8 AND source='csv' AND archived=1",
            params![row.account_id,row.kind,row.amount,row.date,row.description,restored_category,fingerprint,existing],
        )?;
        existing
    } else {
        tx.prepare(
            "INSERT INTO ledger_transaction
             (kind,amount,account_id,date,description,category_id,refund_for_id,notes,source,transfer_group,
              recurring_occurrence_id,fingerprint,archived,created_at,updated_at,allocation_revision)
             VALUES (?1,?2,?3,?4,?5,?6,NULL,'','csv',NULL,NULL,?7,0,
              strftime('%Y-%m-%d %H:%M:%f','now'),strftime('%Y-%m-%d %H:%M:%f','now'),0)",
        )?.insert(params![row.kind,row.amount,row.account_id,row.date,row.description,category,fingerprint])?
    };
    backend_rust::recurrence_schedule::match_recurring_occurrence(tx, transaction_id)?;
    write_one(
        tx,
        "UPDATE ledger_importrow SET status='imported',transaction_id=?1,
         possible_duplicate=CASE WHEN ?2 THEN 0 ELSE possible_duplicate END,
         category_id=CASE WHEN ?3 THEN NULL ELSE category_id END WHERE id=?4 AND status='pending'",
        params![transaction_id, force, has_allocations, id],
    )?;
    backend_rust::financial_read_models::invalidate_aggregates(tx, transaction_id)?;
    Ok(())
}

fn complete_batch_if_done(tx: &rusqlite::Transaction<'_>, batch_id: i64) -> rusqlite::Result<()> {
    let done: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_importbatch WHERE id=?1 AND status<>'completed'
           AND NOT EXISTS(SELECT 1 FROM ledger_importrow WHERE batch_id=?1 AND status='pending'))",
        [batch_id],
        |r| r.get(0),
    )?;
    if done {
        write_one(
            tx,
            "UPDATE ledger_importbatch SET status='completed' WHERE id=?1",
            [batch_id],
        )?;
    }
    Ok(())
}

fn field_id(payload: &Map<String, Value>, field: &str) -> Option<i64> {
    payload
        .get(field)
        .and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse().ok()))
}
fn parse_value_id(value: &Value) -> Result<i64, String> {
    value
        .as_i64()
        .or_else(|| value.as_str().and_then(|s| s.parse().ok()))
        .filter(|id| *id > 0)
        .ok_or_else(|| "El identificador no es válido.".to_owned())
}
