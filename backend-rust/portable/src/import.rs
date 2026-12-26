use crate::{
    BAD_ATTACHMENT, DATA_ENTRY, MANIFEST_ENTRY, PORTABLE_FORMAT, PORTABLE_VERSION, PortableError,
    Result, UNSAFE_PATH, ZipDirectoryError, add_attachment_size, check_attachment_name,
    copy_attachment,
    history::{self, compact_uuid},
    invalid, open_validated_zip, safe_relative_path, validate_attachment,
};
use chrono::{
    DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Timelike, Utc,
};
use chrono_tz::Tz;
use rusqlite::{Connection, ErrorCode, OpenFlags, TransactionBehavior, params};
use serde_json::{Value, json};
#[path = "../../src/transaction_fingerprint.rs"]
mod transaction_fingerprint;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::Path;
use tempfile::{NamedTempFile, TempDir, TempPath};
use transaction_fingerprint::{is_python_whitespace, transaction_fingerprint};
use unicode_general_category::{GeneralCategory, get_general_category};
use zip::ZipArchive;

const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
const MAX_DATA_BYTES: u64 = 512 * 1024 * 1024;
const DUPLICATE_PATH: &str = "El archivo portable contiene rutas duplicadas.";
const BAD_ATTACHMENTS: &str = "La lista de adjuntos de un movimiento portable no es válida.";
const BAD_PREFERENCES: &str = "Las preferencias del dashboard portable no son válidas.";
const BAD_CATEGORY: &str = "Una categoría portable no es válida.";
const BAD_TRANSACTION: &str = "Un movimiento portable no es válido.";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PortableImportResult {
    pub accounts: usize,
    pub categories: usize,
    pub transactions: usize,
    pub legacy_savings_goal: Option<usize>,
    pub savings_objectives: Option<usize>,
    pub transaction_allocations: Option<usize>,
}

/// Import into a migrated, empty database. Validate the archive before creating
/// media, then hold the SQLite write lock from the empty check through commit.
pub fn import_portable_file(
    archive_path: &Path,
    database_path: &Path,
    media_root: &Path,
) -> Result<PortableImportResult> {
    if !archive_path.is_file() || !database_path.is_file() {
        return Err(invalid(
            "El archivo portable o la base de destino no existen.",
        ));
    }
    if paths_overlap(archive_path, database_path) || paths_overlap(archive_path, media_root) {
        return Err(invalid(
            "El archivo portable no puede ser el destino de importación.",
        ));
    }
    let mut archive =
        open_validated_zip(File::open(archive_path)?, None).map_err(|error| match error {
            ZipDirectoryError::DuplicateNames => invalid(DUPLICATE_PATH),
            ZipDirectoryError::Invalid(error) => PortableError::Zip(error),
            ZipDirectoryError::TooManyEntries => {
                invalid("El archivo portable tiene demasiadas entradas.")
            }
        })?;
    let entries = validate_archive_names(&mut archive)?;
    let manifest = read_json_entry(&mut archive, MANIFEST_ENTRY, MAX_MANIFEST_BYTES)?;
    if !manifest.is_object() {
        return Err(invalid("El manifiesto portable no es válido."));
    }
    let Value::Object(mut data) = read_json_entry(&mut archive, DATA_ENTRY, MAX_DATA_BYTES)? else {
        return Err(invalid("El documento portable debe ser un objeto JSON."));
    };
    let metadata = |key: &str| manifest.get(key).or_else(|| data.get(key));
    let version = metadata("version")
        .and_then(Value::as_u64)
        .filter(|v| (1..=u64::from(PORTABLE_VERSION)).contains(v))
        .filter(|_| metadata("format").and_then(Value::as_str) == Some(PORTABLE_FORMAT))
        .ok_or_else(|| invalid("Formato portable no compatible."))? as u8;

    // Historical versions still validate the shape of lists they don't import.
    let mut rows = |name: &str| match data.remove(name) {
        None => Ok(Vec::new()),
        Some(Value::Array(rows)) if rows.iter().all(Value::is_object) => Ok(rows),
        _ => Err(invalid("Una lista portable no es válida.")),
    };
    let accounts = rows("accounts")?;
    let categories = rows("categories")?;
    let budgets = rows("budgets")?;
    let automation = rows("automation_settings")?;
    let attachments = rows("attachments")?;
    let tags = rows("tags")?;
    let mut transactions = rows("transactions")?;
    let snapshots = rows("reconciliation_snapshots")?;
    let closes = rows("monthly_closes")?;
    let annual = rows("annual_reserve_rules")?;
    let recurring = rows("recurring_rules")?;
    let objectives = rows("savings_objectives")?;
    let rules = if version == 6 && !recurring.is_empty() {
        recurring
    } else {
        annual
    };
    let dashboard = data.get("dashboard_preferences").filter(|_| version == 6);
    if dashboard.is_some_and(|value| !value.is_object()) {
        return Err(invalid(BAD_PREFERENCES));
    }
    if version == 6 && !attachments.is_empty() {
        link_attachments(&mut transactions, attachments)?;
    }
    fs::create_dir_all(media_root)?;
    let root = fs::canonicalize(media_root)?;
    let mut media = Media {
        archive,
        entries,
        directory: tempfile::tempdir_in(&root)?,
        staged: Vec::new(),
        total: 0,
    };
    let mut db = cents_storage::open_with_flags(database_path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(std::time::Duration::from_secs(20))?;
    db.execute_batch("PRAGMA foreign_keys=ON")?;
    let tx = begin_import(&mut db)?;
    // v6 archives made before time zone selection used Madrid for naive timestamps.
    let zone = match manifest.get("time_zone").filter(|_| version == 6) {
        Some(value) => {
            let zone = value
                .as_str()
                .and_then(|s| s.parse::<Tz>().ok())
                .ok_or_else(|| invalid("La zona horaria de la copia no es válida."))?;
            crate::ledger_zone::save(&tx, zone)?;
            zone
        }
        None => chrono_tz::Europe::Madrid,
    };
    let import = Import {
        zone,
        db: &tx,
        version,
        now: format_import_datetime(
            DateTime::<Utc>::from(std::time::SystemTime::now()).naive_utc(),
        ),
    };
    let result = (|| {
        let accounts = import.accounts(&accounts)?;
        let categories = import.categories(&categories, &budgets)?;
        let mut schedule = import.rules(&rules, &objectives, &accounts, &categories)?;
        let tags = import.tags(&tags)?;
        let allocations = import.transactions(
            &transactions,
            &accounts,
            &categories,
            &tags,
            &mut schedule,
            &mut media,
        )?;
        import.reconciliations(&snapshots, &closes, &accounts)?;
        let goal = data.get("legacy_savings_goal").filter(|v| !v.is_null());
        if version >= 3 {
            import.savings(goal, &objectives, schedule)?;
        }
        if version == 6 {
            import.preferences(&automation, dashboard)?;
        }
        Ok(PortableImportResult {
            accounts: accounts.len(),
            categories: categories.len(),
            transactions: transactions.len(),
            legacy_savings_goal: (version >= 3).then_some(usize::from(goal.is_some())),
            savings_objectives: (version >= 3).then_some(objectives.len()),
            transaction_allocations: (version >= 4).then_some(allocations),
        })
    })()
    .map_err(map_import_error)?;
    media.commit(&root, tx)?;
    Ok(result)
}

// Borrow exchange IDs so a legacy integer and its textual spelling remain distinct.
type Index<'a, T> = HashMap<&'a Value, T>;

struct Import<'a> {
    db: &'a Connection,
    version: u8,
    zone: Tz,
    now: String,
}

#[derive(Clone, Copy)]
struct Category<'a> {
    pk: i64,
    kind: &'a str,
    active: bool,
    child: bool,
}

#[derive(Clone, Copy)]
struct Movement<'a> {
    pk: i64,
    kind: &'a str,
    cents: i64,
    date: NaiveDate,
    archived: bool,
    grouped: bool,
}

#[derive(Default)]
struct Schedule<'a> {
    rules: Index<'a, (i64, bool)>,
    ids: Index<'a, usize>,
    occurrences: Vec<Occurrence<'a>>,
}

struct Occurrence<'a> {
    pk: i64,
    rule: i64,
    payment_kind: Option<&'a str>,
    due: NaiveDate,
    cents: i64,
    confirmed: bool,
    consumed: Decimal,
    objective: &'a Value,
    payment: Option<Movement<'a>>,
}

impl Import<'_> {
    // Prepare optional relations on first use. Some legacy archives have none.
    fn repeat(
        &self,
        sql: &'static str,
    ) -> impl FnMut(&[&dyn rusqlite::ToSql]) -> rusqlite::Result<usize> {
        let mut prepared = None;
        move |params| {
            let statement = match &mut prepared {
                Some(statement) => statement,
                None => prepared.insert(self.db.prepare(sql)?),
            };
            statement.execute(params)
        }
    }

    fn reference<'a>(&self, id: &'a Value) -> Result<&'a Value> {
        if id.as_str().is_some_and(|s| !s.is_empty())
            || self.version < 6 && id.as_i64().is_some_and(|n| n > 0)
        {
            Ok(id)
        } else {
            Err(invalid("Una referencia portable no es válida."))
        }
    }

    fn new_id<'a, T>(&self, row: &'a Value, ids: &Index<T>, message: &str) -> Result<&'a Value> {
        let id = self.reference(&row["id"])?;
        if ids.contains_key(id) {
            return Err(invalid(message));
        }
        Ok(id)
    }

    fn resolve<T: Copy>(&self, ids: &Index<T>, id: &Value, message: &str) -> Result<T> {
        ids.get(self.reference(id)?)
            .copied()
            .ok_or_else(|| invalid(message))
    }

    fn optional<T: Copy>(&self, ids: &Index<T>, id: &Value, message: &str) -> Result<Option<T>> {
        if id.is_null() {
            Ok(None)
        } else {
            self.resolve(ids, id, message).map(Some)
        }
    }

    fn accounts<'a>(&self, rows: &'a [Value]) -> Result<Index<'a, i64>> {
        const BAD: &str = "Una cuenta portable no es válida.";
        let mut insert = self.db.prepare(
            "INSERT INTO ledger_account(name,kind,opening_balance,active,color,created_at)
             VALUES(?1,?2,?3,?4,?5,?6)",
        )?;
        let mut accounts = Index::with_capacity(rows.len());
        for row in rows {
            let id = self.new_id(row, &accounts, BAD)?;
            let name = bounded(&row["name"], 80, BAD)?;
            let kind = choice(&row["kind"], &["checking", "savings"], BAD)?;
            let opening = money(&row["opening_balance"], Any)?;
            let color = color(&row["color"], "#3478F6", BAD)?;
            let active = boolean(row.get("active"), true)?;
            let created = timestamp(self.zone, &row["created_at"], &self.now, BAD)?;
            let pk = insert.insert(params![name, kind, opening, active, color, created])?;
            accounts.insert(id, pk);
        }
        Ok(accounts)
    }

    fn tags<'a>(&self, rows: &'a [Value]) -> Result<Index<'a, i64>> {
        const BAD: &str = "Una etiqueta portable no es válida.";
        let mut insert = self.db.prepare("INSERT INTO ledger_tag(name) VALUES(?1)")?;
        let mut tags = Index::with_capacity(rows.len());
        for row in rows {
            let id = self.new_id(row, &tags, BAD)?;
            tags.insert(id, insert.insert([bounded(&row["name"], 40, BAD)?])?);
        }
        Ok(tags)
    }

    fn categories<'a>(
        &self,
        rows: &'a [Value],
        budgets: &[Value],
    ) -> Result<Index<'a, Category<'a>>> {
        let mut ids = HashSet::with_capacity(rows.len());
        for row in rows {
            if !ids.insert(self.reference(&row["id"])?) {
                return Err(invalid(
                    "Los identificadores de categorías portables no son válidos.",
                ));
            }
        }
        drop(ids);
        let mut insert = self.db.prepare(
            "INSERT INTO ledger_category(name,kind,color,icon,active,exclude_from_analytics,
                sort_order,is_favorite,parent_id,deactivated_at,merged_into_id)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,NULLIF(?10,''),NULL)",
        )?;
        let mut categories: Index<Category> = Index::with_capacity(rows.len());
        let roots = rows.iter().filter(|row| row["parent"].is_null());
        let children = rows.iter().filter(|row| !row["parent"].is_null());
        for row in roots.chain(children) {
            let parent = self.optional(
                &categories,
                &row["parent"],
                "Categoría padre no encontrada o subcategoría no válida.",
            )?;
            let message = if parent.is_some() {
                "Una subcategoría portable no es válida."
            } else {
                BAD_CATEGORY
            };
            let name = bounded(&row["name"], 80, message)?;
            let kind = choice(&row["kind"], &["income", "expense"], message)?;
            if parent.is_some_and(|p| p.child || p.kind != kind) {
                return Err(invalid(message));
            }
            let color = color(&row["color"], "#8E8E93", message)?;
            let active = boolean(row.get("active"), true)?;
            let excluded = boolean(row.get("exclude_from_analytics"), false)?;

            // Earlier versions use the defaults even if a newer field was supplied.
            let extra = if self.version == 6 { row } else { &Value::Null };
            let icon = optional_text(&extra["icon"], "")?;
            if icon.chars().count() > 30 {
                return Err(invalid(message));
            }
            let order = match extra.get("sort_order") {
                None => 0,
                value => integer(value, i64::MIN, i64::MAX)?,
            };
            let favorite = boolean(extra.get("is_favorite"), false)?;
            let deactivated = timestamp(self.zone, &extra["deactivated_at"], "", BAD_CATEGORY)?;
            let pk = insert.insert(params![
                name,
                kind,
                color,
                icon,
                active,
                excluded,
                order,
                favorite,
                parent.map(|p| p.pk),
                deactivated,
            ])?;
            categories.insert(
                &row["id"],
                Category {
                    pk,
                    kind,
                    active,
                    child: parent.is_some(),
                },
            );
        }
        let mut saves = categories.len();
        if self.version == 6 {
            const BAD_MERGE: &str = "Una categoría fusionada portable no tiene un destino válido.";
            let mut sources = HashMap::<i64, Vec<i64>>::new();
            let mut destinations = Vec::new();
            for row in rows.iter().filter(|row| !row["merged_into"].is_null()) {
                let source = categories[&row["id"]];
                let target = self.resolve(&categories, &row["merged_into"], BAD_MERGE)?;
                if source.active || source.kind != target.kind {
                    return Err(invalid(BAD_MERGE));
                }
                sources.entry(target.pk).or_default().push(source.pk);
                if target.active {
                    destinations.push(target.pk);
                }
            }
            // Walk backwards from active destinations, retaining each direct link.
            // Cycles and chains ending at an inactive, unmerged category remain unreachable.
            let mut merge = self.repeat("UPDATE ledger_category SET merged_into_id=?1 WHERE id=?2");
            while let Some(target) = destinations.pop() {
                if let Some(ids) = sources.remove(&target) {
                    for source in ids {
                        merge(params![target, source])?;
                        saves += 1;
                        destinations.push(source);
                    }
                }
            }
            if !sources.is_empty() {
                return Err(invalid(BAD_MERGE));
            }
            for row in budgets {
                const BAD: &str = "Un presupuesto portable no es válido.";
                let category = self.resolve(
                    &categories,
                    &row["category"],
                    "No se encontró la categoría de un presupuesto portable.",
                )?;
                if category.kind != "expense" {
                    return Err(invalid(BAD));
                }
                let month = calendar_date(text(&row["month"], BAD)?, true)?;
                self.db.execute(
                    "INSERT INTO ledger_budget(month,\"limit\",category_id) VALUES(?1,?2,?3)",
                    params![
                        month.format("%Y-%m-01").to_string(),
                        money(&row["limit"], Positive)?,
                        category.pk
                    ],
                )?;
            }
        }
        if saves > 0 {
            self.db.execute(
                "UPDATE ledger_monthlyfinancialaggregate SET dirty=1, dirty_version=dirty_version+?1",
                [saves as i64],
            )?;
        }
        Ok(categories)
    }

    fn rules<'a>(
        &self,
        rows: &'a [Value],
        objectives: &[Value],
        accounts: &Index<i64>,
        categories: &Index<Category>,
    ) -> Result<Schedule<'a>> {
        const BAD: &str = "Una regla recurrente portable no es válida.";
        const BAD_OCCURRENCE: &str = "Una ocurrencia recurrente portable no es válida.";
        let mut schedule = Schedule::default();
        if self.version < 5 {
            return Ok(schedule);
        }
        let mut targets: Index<Vec<&Value>> = Index::new();
        for goal in objectives {
            if !goal["recurring_rule"].is_null() {
                let id = self.reference(&goal["recurring_rule"])?;
                targets.entry(id).or_default().push(&goal["target_date"]);
            }
        }
        let mut insert_rule = self.db.prepare(
            "INSERT INTO ledger_recurringrule(name,kind,amount,frequency,day_of_month,start_date,
                end_date,active,notes,account_id,category_id)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
        )?;
        let mut insert = self.db.prepare(
            "INSERT INTO ledger_recurringoccurrence(due_date,amount,status,created_at,
                 rule_id,reserve_consumed_amount,reserve_objective_id)
             VALUES(?1,?2,?3,?4,?5,'0.00',NULL)",
        )?;
        for row in rows {
            let id = self.new_id(row, &schedule.rules, BAD)?;
            let account = self.resolve(accounts, &row["account"], BAD)?;
            let category = self.resolve(categories, &row["category"], BAD)?;
            let kind = choice(&row["kind"], &["income", "expense"], BAD)?;
            if category.kind != kind {
                return Err(invalid(BAD));
            }
            let frequency = choice(&row["frequency"], &["monthly", "yearly"], BAD)?;
            let start = date(&row["start_date"])?;
            let end = row.get("end_date").ok_or_else(|| invalid(BAD))?;
            let end = if json_truthy(end) {
                Some(
                    parse_import_date(text(end, BAD)?)
                        .filter(|d| *d >= start)
                        .ok_or_else(|| invalid(BAD))?
                        .to_string(),
                )
            } else {
                None
            };
            let active = required_bool(&row["active"], BAD)?;
            let name = bounded(&row["name"], 120, BAD)?;
            let amount = money(&row["amount"], Positive)?;
            let day = integer(row.get("day_of_month"), 1, 31)?;
            let notes = optional_text(&row["notes"], "")?;
            let rule = insert_rule.insert(params![
                name,
                kind,
                amount,
                frequency,
                day,
                start.to_string(),
                end,
                active,
                notes,
                account,
                category.pk,
            ])?;
            schedule
                .rules
                .insert(id, (rule, kind == "expense" && frequency == "yearly"));
            let items = row["occurrences"].as_array().ok_or_else(|| {
                invalid("La lista de ocurrencias recurrentes portable no es válida.")
            })?;
            for item in items {
                let key = self.new_id(item, &schedule.ids, BAD_OCCURRENCE)?;
                let due = date(&item["due_date"])?;
                let amount = money(&item["amount"], Positive)?;
                let status = choice(
                    &item["status"],
                    &["pending", "confirmed", "skipped"],
                    BAD_OCCURRENCE,
                )?;
                // A rule can be edited after confirmation. Older archives only
                // record the historical kind on the linked payment itself.
                let payment_kind = match item.get("payment_kind") {
                    None => None,
                    Some(value) if status == "confirmed" => {
                        Some(choice(value, &["income", "expense"], BAD_OCCURRENCE)?)
                    }
                    Some(_) => return Err(invalid(BAD_OCCURRENCE)),
                };
                let consumed = money(&item["reserve_consumed_amount"], NonNegative)?;
                if consumed.units > amount.units {
                    return Err(invalid(BAD_OCCURRENCE));
                }
                let pk = insert.insert(params![due.to_string(), amount, status, self.now, rule])?;
                schedule.ids.insert(key, schedule.occurrences.len());
                schedule.occurrences.push(Occurrence {
                    pk,
                    rule,
                    payment_kind,
                    due,
                    cents: amount.units,
                    confirmed: status == "confirmed",
                    consumed,
                    objective: &item["reserve_objective"],
                    payment: None,
                });
            }
            // Django generates missing targets before inserting the next rule's occurrences.
            if active && let Some(dates) = targets.get(id) {
                for target in dates {
                    self.db.execute(
                        "INSERT INTO ledger_recurringoccurrence(due_date,amount,status,created_at,
                            rule_id,reserve_consumed_amount,reserve_objective_id)
                         SELECT ?1,?2,'pending',?3,?4,'0.00',NULL WHERE NOT EXISTS(
                             SELECT 1 FROM ledger_recurringoccurrence WHERE rule_id=?4 AND due_date=?1)",
                        params![date(target)?.to_string(), amount, self.now, rule],
                    )?;
                }
            }
        }
        Ok(schedule)
    }

    fn transactions<'a>(
        &self,
        rows: &'a [Value],
        accounts: &Index<i64>,
        categories: &Index<Category>,
        tags: &Index<i64>,
        schedule: &mut Schedule<'a>,
        media: &mut Media,
    ) -> Result<usize> {
        const MISSING: &str = "La cuenta o categoría del movimiento portable no existe.";
        const FINANCIAL: &str = "Un movimiento portable no cumple las reglas financieras.";
        const BAD_TAGS: &str = "Las etiquetas de un movimiento portable no son válidas.";
        let mut insert = self.db.prepare(
            "INSERT INTO ledger_transaction(kind,amount,date,description,notes,source,transfer_group,
                fingerprint,archived,created_at,updated_at,account_id,category_id,recurring_occurrence_id,
                allocation_revision,refund_for_id)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,0,NULL)",
        )?;
        let mut add_tag =
            self.repeat("INSERT INTO ledger_transaction_tags(transaction_id,tag_id) VALUES(?1,?2)");
        let mut add_part = self.repeat(
            "INSERT INTO ledger_transactionallocation(amount,position,category_id,transaction_id)
             VALUES(?1,?2,?3,?4)",
        );
        let mut movements = Index::with_capacity(rows.len());
        let mut refunds = Vec::new();
        let mut allocations = 0;
        for row in rows {
            let id = self.new_id(row, &movements, BAD_TRANSACTION)?;
            let account = self.resolve(accounts, &row["account"], MISSING)?;
            let category = self.optional(categories, &row["category"], MISSING)?;
            let kind = choice(
                &row["kind"],
                &["income", "expense", "transfer_in", "transfer_out"],
                FINANCIAL,
            )?;
            let transfer = matches!(kind, "transfer_in" | "transfer_out");
            if category.is_some_and(|c| transfer || c.kind != kind) {
                return Err(invalid(FINANCIAL));
            }
            let category = category.map(|c| c.pk);
            let amount = money(&row["amount"], Positive)?;
            let date = django_date(&row["date"])?;
            let description = bounded(&row["description"], 180, BAD_TRANSACTION)?;
            let notes = optional_text(&row["notes"], "")?;
            let source = optional_text(&row["source"], "manual")?;
            if !matches!(source, "manual" | "csv" | "recurring" | "enable_banking") {
                return Err(invalid("Un valor portable no es válido."));
            }
            let archived = boolean(row.get("archived"), false)?;
            let group = match &row["transfer_group"] {
                Value::Null if transfer => return Err(invalid(FINANCIAL)),
                Value::Null => None,
                value => Some(
                    compact_uuid(text(value, BAD_TRANSACTION)?)
                        .ok_or_else(|| invalid("Un identificador UUID portable no es válido."))?,
                ),
            };
            let occurrence = if self.version >= 5 {
                self.optional(
                    &schedule.ids,
                    &row["recurring_occurrence"],
                    "No se encontró la ocurrencia recurrente del movimiento portable.",
                )?
            } else {
                None
            };
            if occurrence.is_some_and(|i| schedule.occurrences[i].payment.is_some()) {
                return Err(invalid(
                    "Una ocurrencia recurrente portable solo puede enlazarse a un movimiento.",
                ));
            }
            let created = if self.version == 6 {
                self.creation_time(row, BAD_TRANSACTION)?
            } else {
                self.now.clone()
            };
            let date_text = date.to_string();
            let fingerprint =
                transaction_fingerprint(account, &date_text, description, amount.units, kind);
            let pk = insert.insert(params![
                kind,
                amount,
                date_text,
                description,
                notes,
                source,
                group,
                fingerprint,
                archived,
                created,
                self.now,
                account,
                category,
                occurrence.map(|i| schedule.occurrences[i].pk),
            ])?;
            let movement = Movement {
                pk,
                kind,
                cents: amount.units,
                date,
                archived,
                grouped: group.is_some(),
            };
            movements.insert(id, movement);
            if !row["refund_for"].is_null() {
                refunds.push((movement, &row["refund_for"]));
            }
            if let Some(i) = occurrence {
                schedule.occurrences[i].payment = Some(movement);
            }

            if let Some(values) = row.get("tags") {
                let mut seen = HashSet::new();
                for key in values.as_array().ok_or_else(|| invalid(BAD_TAGS))? {
                    let tag = self.resolve(tags, key, BAD_TAGS)?;
                    if !seen.insert(tag) {
                        return Err(invalid(BAD_TAGS));
                    }
                    add_tag(params![pk, tag])?;
                }
            }
            if self.version >= 4
                && let Some(parts) = row.get("allocations")
            {
                let parts = self.allocations(movement, category, categories, parts)?;
                allocations += parts.len();
                for (position, (part, amount)) in parts.into_iter().enumerate() {
                    add_part(params![amount, position as i64, part, pk])?;
                }
            }
            if self.version == 6
                && let Some(items) = row.get("attachments")
            {
                for attachment in items.as_array().ok_or_else(|| invalid(BAD_ATTACHMENTS))? {
                    media.stage(self, pk, attachment)?;
                }
            }
        }
        self.db.execute(
            "WITH imported(month, saves) AS (
                 SELECT substr(date,1,7)||'-01',sum(1+allocation_revision)
                 FROM ledger_transaction GROUP BY substr(date,1,7)
             )
             UPDATE ledger_monthlyfinancialaggregate AS aggregate
             SET dirty=1, dirty_version=dirty_version+imported.saves
             FROM imported WHERE imported.month=aggregate.month",
            [],
        )?;
        let mut link_refund =
            self.repeat("UPDATE ledger_transaction SET refund_for_id=?1 WHERE id=?2");
        let mut invalidate = self.repeat(
            "UPDATE ledger_monthlyfinancialaggregate SET dirty=1,dirty_version=dirty_version+1
             WHERE month IN (substr(?1,1,7)||'-01',substr(?2,1,7)||'-01')",
        );
        for (movement, id) in refunds {
            let target = self.resolve(&movements, id, "Movimiento de reembolso no encontrado.")?;
            if movement.kind != "income"
                || target.kind != "expense"
                || target.grouped
                || (target.archived && !movement.archived)
                || movement.date < target.date
            {
                return Err(invalid("El vínculo de reembolso portable no es válido."));
            }
            link_refund(params![target.pk, movement.pk])?;
            invalidate(params![movement.date.to_string(), target.date.to_string()])?;
        }
        let invalid_pair: bool = self.db.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM ledger_transaction
                WHERE transfer_group IS NOT NULL OR kind IN ('transfer_in','transfer_out')
                GROUP BY transfer_group
                HAVING transfer_group IS NULL OR count(*) != 2
                    OR sum(kind='transfer_in') != 1 OR sum(kind='transfer_out') != 1
                    OR min(amount) != max(amount) OR min(archived) != max(archived)
                    OR min(account_id) = max(account_id))",
            [],
            |row| row.get(0),
        )?;
        if invalid_pair {
            return Err(invalid("El par de traspaso portable no es válido."));
        }
        Ok(allocations)
    }

    fn allocations(
        &self,
        movement: Movement,
        category: Option<i64>,
        categories: &Index<Category>,
        values: &Value,
    ) -> Result<Vec<(Option<i64>, Decimal)>> {
        const BAD: &str = "Las partidas de un movimiento portable no son válidas.";
        let parts = values.as_array().ok_or_else(|| {
            invalid("La lista de partidas de un movimiento portable no es válida.")
        })?;
        if !(1..=20).contains(&parts.len())
            || matches!(movement.kind, "transfer_in" | "transfer_out")
        {
            return Err(invalid(BAD));
        }
        let mut ordered = BTreeMap::new();
        for part in parts {
            let position = integer(part.get("position"), 0, u16::MAX.into())?;
            if ordered.insert(position, part).is_some() {
                return Err(invalid(
                    "El orden de las partidas de un movimiento portable no es válido.",
                ));
            }
        }
        let mut parsed = Vec::new();
        let mut sum = 0;
        for part in ordered.into_values() {
            let part_category = self.optional(
                categories,
                &part["category"],
                "No se encontró la categoría de una partida portable.",
            )?;
            if part_category.is_some_and(|c| c.kind != movement.kind) {
                return Err(invalid(BAD));
            }
            let pk = part_category.map(|c| c.pk);
            let amount = money(&part["amount"], Positive)?;
            if parsed.iter().any(|(id, _)| *id == pk) {
                return Err(invalid(BAD));
            }
            sum += amount.units;
            parsed.push((pk, amount));
        }
        if sum != movement.cents || parsed.len() > 1 && category.is_some() {
            return Err(invalid(BAD));
        }
        // A single part stays on the transaction. Splits get consecutive positions.
        let category = if parsed.len() == 1 {
            let only = parsed.remove(0).0;
            if only == category {
                return Ok(parsed);
            }
            only
        } else {
            None
        };
        self.db.execute(
            "UPDATE ledger_transaction SET category_id=?1, allocation_revision=1 WHERE id=?2",
            params![category, movement.pk],
        )?;
        Ok(parsed)
    }

    fn reconciliations(
        &self,
        snapshots: &[Value],
        closes: &[Value],
        accounts: &Index<i64>,
    ) -> Result<()> {
        for (index, row) in snapshots.iter().enumerate() {
            let account = self.resolve(
                accounts,
                &row["account"],
                "Cuenta de conciliación no encontrada en el export.",
            )?;
            let bad = || {
                invalid(&format!(
                    "La conciliación {} del historial no cuadra.",
                    index + 1
                ))
            };
            let statement = money(&row["statement_balance"], Any)?;
            let ledger = money(&row["ledger_balance"], Any)?;
            let difference = money(&row["difference"], Any)?;
            let (expected, status) =
                history::reconciliation(statement.units.into(), ledger.units.into())
                    .ok_or_else(bad)?;
            // Compare the two original balances. Later edits can legitimately change today's ledger.
            if expected != i128::from(difference.units) || row["status"] != status {
                return Err(bad());
            }
            let created = self.creation_time(row, "La hora de la conciliación no es válida.")?;
            self.db.execute(
                "INSERT INTO ledger_reconciliationsnapshot(date,statement_balance,ledger_balance,
                    difference,status,created_at,account_id) VALUES(?1,?2,?3,?4,?5,?6,?7)",
                params![
                    date(&row["date"])?.to_string(),
                    statement,
                    ledger,
                    difference,
                    status,
                    created,
                    account
                ],
            )?;
        }
        for (index, row) in closes.iter().enumerate() {
            let message = format!(
                "El cierre mensual {} del historial no es válido.",
                index + 1
            );
            let bad = || invalid(&message);
            let month = date(&row["month"]).map_err(|_| bad())?;
            let version = row["version"].as_i64().filter(|v| *v > 0).ok_or_else(bad)?;
            let source = text(&row["source_digest"], &message)?;
            let request = text(&row["request_digest"], &message)?;
            let key = text(&row["idempotency_key"], &message)?;
            let canonical = history::canonical_uuid(key)
                .filter(|uuid| key.eq_ignore_ascii_case(uuid) || key.len() == 32)
                .ok_or_else(bad)?;
            if month.day() != 1 || !history::valid_digest(source) || !history::valid_digest(request)
            {
                return Err(bad());
            }
            let created = self.creation_time(row, &message)?;
            // Earlier archives could omit the documents. A supplied value must be readable.
            let document = |key: &str| {
                let Some(value) = row.get(key) else {
                    if self.version == 6 {
                        return Err(bad());
                    }
                    return Ok(if key == "report" { "{}" } else { "[]" }.to_string());
                };
                if (key == "report" && value.is_object())
                    || (key != "report"
                        && value
                            .as_array()
                            .is_some_and(|rows| rows.iter().all(Value::is_object)))
                {
                    Ok(value.to_string())
                } else {
                    Err(bad())
                }
            };
            self.db.execute(
                "INSERT INTO ledger_monthlyclose(month,basis,version,status_at_close,origin,
                    source_digest,idempotency_key,request_digest,report,accounts,issues,declarations,
                    correction_reason,created_at)
                 VALUES(?1,?2,?3,?4,'portable_archive',?5,?6,?7,?8,?9,?10,?11,?12,?13)",
                params![
                    month.to_string(),
                    choice(&row["basis"], &["analytics","all"], &message)?,
                    version,
                    choice(&row["status_at_close"], &["clean","declared"], &message)?,
                    source, canonical, request,
                    document("report")?, document("accounts")?, document("issues")?, document("declarations")?,
                    optional_text(&row["correction_reason"], "")?, created,
                ],
            )?;
        }
        Ok(())
    }

    fn creation_time(&self, row: &Value, bad: &str) -> Result<String> {
        match row.get("created_at") {
            Some(value) => parse_import_datetime(text(value, bad)?, self.zone)
                .map(format_import_datetime)
                .ok_or_else(|| invalid(bad)),
            None => Ok(self.now.clone()),
        }
    }

    fn savings(&self, goal: Option<&Value>, rows: &[Value], schedule: Schedule) -> Result<()> {
        if let Some(goal) = goal {
            const BAD: &str = "Configuración legacy de ahorro no válida.";
            let active = required_bool(&goal["active"], BAD)?;
            let percentage = decimal_field(&goal["percentage"], 5, 2, NonNegative)?;
            if percentage.units > 10_000 {
                return Err(invalid(BAD));
            }
            self.db.execute(
                "INSERT INTO ledger_savingsgoal(percentage,minimum,active,updated_at) VALUES(?1,?2,?3,?4)",
                params![percentage, money(&goal["minimum"], NonNegative)?, active, self.now],
            )?;
        }
        let mut objectives = Index::new();
        let mut linked = HashSet::new();
        for row in rows {
            const BAD: &str = "Una meta de ahorro portable no es válida.";
            let id = (self.version >= 5)
                .then(|| {
                    self.new_id(
                        row,
                        &objectives,
                        "El identificador portable de la meta no es válido.",
                    )
                })
                .transpose()?;
            let archived = required_bool(&row["archived"], BAD)?;
            let rule = if self.version >= 5 && !row["recurring_rule"].is_null() {
                let (rule, eligible) = self.resolve(
                    &schedule.rules,
                    &row["recurring_rule"],
                    "No se encontró la regla anual de la meta portable.",
                )?;
                if !eligible {
                    return Err(invalid(
                        "Una meta portable solo puede vincularse a una regla anual de gasto.",
                    ));
                }
                if !linked.insert(rule) {
                    return Err(invalid(
                        "Una regla anual portable solo puede vincularse a una meta.",
                    ));
                }
                Some(rule)
            } else {
                None
            };
            let target = django_date(&row["target_date"])?;
            self.db.execute(
                "INSERT INTO ledger_savingsobjective(name,target_amount,target_date,priority,
                    assigned_amount,archived,idempotency_key,revision,create_digest,recurring_rule_id)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,0,'',?8)",
                params![
                    bounded(&row["name"], 100, BAD)?, money(&row["target_amount"], Positive)?,
                    target.to_string(), integer(row.get("priority"), 1, 3)?,
                    money(&row["assigned_amount"], NonNegative)?, archived, uuid_hex()?, rule,
                ],
            )?;
            if let Some(id) = id {
                objectives.insert(id, (self.db.last_insert_rowid(), rule));
            }
        }

        for occurrence in &schedule.occurrences {
            const MISSING: &str = "No se encontró el objetivo de una reserva anual consumida.";
            let Some((pk, rule)) = self.optional(&objectives, occurrence.objective, MISSING)?
            else {
                if occurrence.consumed.units > 0 {
                    return Err(invalid(MISSING));
                }
                continue;
            };
            if rule.is_some_and(|id| id != occurrence.rule) {
                return Err(invalid(
                    "El vínculo portable entre reserva, ocurrencia y meta no es válido.",
                ));
            }
            if occurrence.consumed.units > 0 && !occurrence.confirmed {
                return Err(invalid(
                    "Una reserva consumida requiere una ocurrencia confirmada.",
                ));
            }
            self.db.execute(
                "UPDATE ledger_recurringoccurrence
                 SET reserve_objective_id=?1,reserve_consumed_amount=?2 WHERE id=?3",
                params![pk, occurrence.consumed, occurrence.pk],
            )?;
        }
        for occurrence in schedule.occurrences {
            if occurrence.confirmed {
                let compatible = occurrence.payment.is_some_and(|tx| {
                    !tx.archived
                        && !tx.grouped
                        && matches!(tx.kind, "income" | "expense")
                        && occurrence.payment_kind.is_none_or(|kind| tx.kind == kind)
                        && tx.cents == occurrence.cents
                        && (tx.date - occurrence.due).num_days().abs() <= 7
                        && (occurrence.consumed.units == 0 || tx.kind == "expense")
                });
                if !compatible {
                    return Err(invalid(
                        "Una ocurrencia confirmada debe enlazar su único pago compatible.",
                    ));
                }
            } else if occurrence.payment.is_some() {
                return Err(invalid(
                    "Solo una ocurrencia confirmada puede enlazarse a un pago portable.",
                ));
            }
        }
        Ok(())
    }

    fn preferences(&self, automation: &[Value], dashboard: Option<&Value>) -> Result<()> {
        const BAD: &str = "La configuración de automatización portable no es válida.";
        if automation.len() > 1 {
            return Err(invalid(BAD));
        }
        for item in automation {
            self.db.execute(
                "INSERT INTO ledger_automationsettings(llm_enabled,auto_apply_enabled,confidence_threshold,updated_at)
                 VALUES(?1,?2,?3,?4)",
                params![
                    required_bool(&item["llm_enabled"], BAD)?,
                    required_bool(&item["auto_apply_enabled"], BAD)?,
                    decimal_field(&item["confidence_threshold"], 4, 3, Any)?, self.now,
                ],
            )?;
        }
        let Some(row) = dashboard else { return Ok(()) };
        for key in ["widget_order", "hidden_widgets"] {
            if !row[key]
                .as_array()
                .is_some_and(|items| items.iter().all(Value::is_string))
            {
                return Err(invalid(BAD_PREFERENCES));
            }
        }
        let density = choice(&row["density"], &["normal", "compact"], BAD_PREFERENCES)?;
        let content = choice(
            &row["content_mode"],
            &["full", "balance", "review"],
            BAD_PREFERENCES,
        )?;
        let month = text(&row["last_snapshot_month"], BAD_PREFERENCES)?;
        if !month.is_empty()
            && (month.len() != 7 || calendar_date(&format!("{month}-01"), true).is_err())
        {
            return Err(invalid(BAD_PREFERENCES));
        }
        self.db.execute(
            "INSERT INTO ledger_dashboardpreferences(widget_order,hidden_widgets,density,content_mode,
                last_snapshot_month,created_at,updated_at,user_id) VALUES(?1,?2,?3,?4,?5,?6,?6,NULL)",
            params![
                serde_json::to_string(&row["widget_order"])?, serde_json::to_string(&row["hidden_widgets"])?,
                density, content, month, self.now,
            ],
        )?;
        Ok(())
    }
}

fn media_name(name: &str) -> bool {
    name.starts_with("media/") || name.starts_with("attachments/")
}

fn link_attachments(transactions: &mut [Value], attachments: Vec<Value>) -> Result<()> {
    const UNLINKED: &str = "El adjunto portable no está vinculado a un movimiento.";
    let mut by_id: HashMap<_, _> = transactions
        .iter_mut()
        .filter_map(|row| Some((row["id"].as_str()?.to_owned(), row)))
        .collect();
    for mut item in attachments {
        let id = text(&item["transaction"], UNLINKED)?;
        let row = by_id.get_mut(id).ok_or_else(|| invalid(UNLINKED))?;
        let path = text(&item["path"], BAD_ATTACHMENT)?;
        if !media_name(path) {
            item["path"] = Value::String(format!("media/{path}"));
        }
        if item.get("content_type").is_none() {
            item["content_type"] = json!("");
        }
        if row.get("attachments").is_none() {
            row["attachments"] = json!([]);
        }
        row["attachments"]
            .as_array_mut()
            .ok_or_else(|| invalid(BAD_ATTACHMENTS))?
            .push(item);
    }
    Ok(())
}

struct Media {
    archive: ZipArchive<File>,
    entries: HashMap<String, Option<usize>>,
    directory: TempDir,
    staged: Vec<(TempPath, String)>,
    total: u64,
}

impl Media {
    fn stage(&mut self, import: &Import, transaction: i64, item: &Value) -> Result<()> {
        const MISSING: &str = "Falta un fichero adjunto declarado por la exportación portable.";
        let path = text(&item["path"], BAD_ATTACHMENT)?;
        if !media_name(path) {
            return Err(invalid(BAD_ATTACHMENT));
        }
        let index = self
            .entries
            .get_mut(path)
            .ok_or_else(|| invalid(MISSING))?
            .take()
            .ok_or_else(|| invalid(DUPLICATE_PATH))?;
        let name = text(&item["original_name"], BAD_ATTACHMENT)?;
        let content_type = text(&item["content_type"], BAD_ATTACHMENT)?;
        check_attachment_name(name, content_type)?;
        let mut source = self.archive.by_index(index).map_err(|_| invalid(MISSING))?;
        let size = source.size();
        self.total = add_attachment_size(self.total, size)?;
        let mut prefix = [0; 12];
        let prefix = &mut prefix[..size.min(12) as usize];
        source.read_exact(prefix)?;
        let (mime, extension) = validate_attachment(name, content_type, prefix)?;
        let relative = format!("tickets/{}.{extension}", uuid_hex()?);
        let mut output = NamedTempFile::new_in(&self.directory)?;
        let mut content = Vec::new();
        copy_attachment(
            source,
            &mut content,
            prefix,
            size,
            "Un adjunto portable tiene un tamaño no válido.",
        )?;
        std::io::Write::write_all(
            &mut output,
            &cents_storage::encode(cents_storage::MEDIA, &content)?,
        )?;
        output.as_file().sync_all()?;
        import.db.execute(
            "INSERT INTO ledger_attachment(file,original_name,content_type,uploaded_at,transaction_id)
             VALUES(?1,?2,?3,?4,?5)",
            params![relative, name, mime, import.now, transaction],
        )?;
        self.staged.push((output.into_temp_path(), relative));
        Ok(())
    }

    fn commit(self, root: &Path, tx: rusqlite::Transaction<'_>) -> Result<()> {
        let mut promoted = Vec::new();
        if !self.staged.is_empty() {
            let tickets = root.join("tickets");
            fs::create_dir_all(&tickets)?;
            if !fs::canonicalize(tickets)?.starts_with(root) {
                return Err(invalid(UNSAFE_PATH));
            }
        }
        for (temporary, name) in self.staged {
            let destination = root.join(name);
            temporary
                .persist_noclobber(&destination)
                .map_err(|failure| {
                    if failure.error.kind() == std::io::ErrorKind::AlreadyExists {
                        invalid("La ruta del adjunto portable ya existe.")
                    } else {
                        failure.error.into()
                    }
                })?;
            // Keep each promoted path under automatic cleanup until SQLite commits.
            promoted.push(TempPath::try_from_path(destination)?);
        }
        tx.commit()?;
        for mut file in promoted {
            file.disable_cleanup(true);
        }
        Ok(())
    }
}

fn validate_archive_names(
    archive: &mut ZipArchive<File>,
) -> Result<HashMap<String, Option<usize>>> {
    let mut entries = HashMap::new();
    for index in 0..archive.len() {
        let entry = archive.by_index(index)?;
        let name = entry.name()?;
        if name != MANIFEST_ENTRY
            && name != DATA_ENTRY
            && (!media_name(&name) || safe_relative_path(&name).is_err())
        {
            return Err(invalid("El archivo portable contiene una ruta no segura."));
        }
        entries.insert(name.into_owned(), Some(index));
    }
    if !entries.contains_key(MANIFEST_ENTRY) || !entries.contains_key(DATA_ENTRY) {
        return Err(invalid("El archivo portable no es válido."));
    }
    Ok(entries)
}

fn read_json_entry<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    name: &str,
    limit: u64,
) -> Result<Value> {
    let entry = archive.by_name(name)?;
    let size = entry.size();
    if size > limit {
        return Err(invalid("El documento portable supera el límite permitido."));
    }
    let mut input = entry.take(size);
    let value = serde_json::from_reader(BufReader::new(&mut input))?;
    if input.limit() != 0 || input.into_inner().read(&mut [0])? != 0 {
        return Err(invalid("El documento portable tiene un tamaño no válido."));
    }
    Ok(value)
}

fn begin_import(db: &mut Connection) -> Result<rusqlite::Transaction<'_>> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    validate_empty_destination(&tx)?;
    Ok(tx)
}

fn validate_empty_destination(db: &Connection) -> Result<()> {
    let tables = [
        "ledger_account",
        "ledger_category",
        "ledger_transaction",
        "ledger_reconciliationsnapshot",
        "ledger_monthlyclose",
        "ledger_savingsgoal",
        "ledger_savingsobjective",
        "ledger_budget",
        "ledger_dashboardpreferences",
        "ledger_attachment",
        "ledger_automationsettings",
        "ledger_recurringrule",
        "ledger_recurringoccurrence",
        "ledger_tag",
    ];
    let mut migrated = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1")?;
    for table in tables {
        if !migrated.exists([table])? {
            return Err(invalid(
                "La base de destino debe tener las migraciones de Django aplicadas.",
            ));
        }
        if db.prepare(&format!("SELECT 1 FROM {table}"))?.exists([])? {
            return Err(invalid(
                "La importación portable solo se admite en una instalación vacía.",
            ));
        }
    }
    Ok(())
}

fn text<'a>(value: &'a Value, message: &str) -> Result<&'a str> {
    value.as_str().ok_or_else(|| invalid(message))
}

fn bounded<'a>(value: &'a Value, max: usize, message: &str) -> Result<&'a str> {
    value
        .as_str()
        .filter(|s| !s.is_empty() && s.chars().count() <= max)
        .ok_or_else(|| invalid(message))
}

fn optional_text<'a>(value: &'a Value, default: &'a str) -> Result<&'a str> {
    match value {
        Value::Null => Ok(default),
        Value::String(s) => Ok(s),
        _ => Err(invalid("Un campo de texto portable no es válido.")),
    }
}

fn color<'a>(value: &'a Value, default: &'a str, message: &str) -> Result<&'a str> {
    let color = optional_text(value, default)?;
    if color.is_empty() || color.chars().count() > 7 {
        return Err(invalid(message));
    }
    Ok(color)
}

fn choice<'a>(value: &'a Value, choices: &[&str], message: &str) -> Result<&'a str> {
    value
        .as_str()
        .filter(|s| choices.contains(s))
        .ok_or_else(|| invalid(message))
}

fn required_bool(value: &Value, message: &str) -> Result<bool> {
    value.as_bool().ok_or_else(|| invalid(message))
}

fn boolean(value: Option<&Value>, default: bool) -> Result<bool> {
    match value {
        None => Ok(default),
        Some(v) => required_bool(v, "Un valor booleano portable no es válido."),
    }
}

fn timestamp(zone: Tz, value: &Value, default: &str, message: &str) -> Result<String> {
    if !json_truthy(value) {
        return Ok(default.to_owned());
    }
    value
        .as_str()
        .and_then(|s| parse_import_datetime(s, zone))
        .map(format_import_datetime)
        .ok_or_else(|| invalid(message))
}

fn json_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(value) => !value.is_empty(),
        Value::Object(value) => !value.is_empty(),
    }
}

fn format_import_datetime(value: NaiveDateTime) -> String {
    let format = if value.nanosecond() < 1_000 {
        "%Y-%m-%d %H:%M:%S"
    } else {
        "%Y-%m-%d %H:%M:%S%.6f"
    };
    value.format(format).to_string()
}

fn parse_import_datetime(value: &str, zone: Tz) -> Option<NaiveDateTime> {
    let bytes = value.as_bytes();
    let date_len = match bytes.get(4) {
        Some(b'-') if bytes.get(5) == Some(&b'W') && bytes.get(8) != Some(&b'-') => 8,
        Some(b'-') => 10,
        Some(b'W') if !bytes.get(7).is_some_and(u8::is_ascii_digit) => 7,
        _ => 8,
    };
    let date = parse_import_date(value.get(..date_len)?)?;
    let mut rest = value[date_len..].chars();
    let (time, offset) = if rest.next().is_none() {
        (NaiveTime::MIN, None)
    } else {
        // Python accepts any single Unicode character as the date/time separator.
        let clock = rest.as_str();
        if let Some(time) = clock.strip_suffix('Z') {
            (parse_import_time(time)?, Some(0))
        } else if let Some(index) = clock.rfind(['+', '-']) {
            let (time, offset) = clock.split_at(index);
            (
                parse_import_time(time)?,
                Some(parse_utc_offset_micros(offset)?),
            )
        } else {
            (parse_import_time(clock)?, None)
        }
    };
    let local = date.and_time(time);
    let utc = if let Some(micros) = offset {
        local.checked_sub_signed(Duration::microseconds(micros))?
    } else {
        local_datetime_to_utc(local, zone)?
    };
    (1..=9999).contains(&utc.year()).then_some(utc)
}

fn parse_import_date(value: &str) -> Option<NaiveDate> {
    let exact = |text: &str, format: &str| {
        NaiveDate::parse_from_str(text, format).ok().filter(|date| {
            (1..=9999).contains(&date.year()) && date.format(format).to_string() == text
        })
    };
    match (value.len(), value.as_bytes().get(4..6)) {
        // An ISO week without a weekday starts on Monday.
        (7, Some([b'W', _])) => exact(&format!("{value}1"), "%GW%V%u"),
        (8, Some(b"-W")) => exact(&format!("{value}-1"), "%G-W%V-%u"),
        (8, Some([b'W', _])) => exact(value, "%GW%V%u"),
        (10, Some(b"-W")) => exact(value, "%G-W%V-%u"),
        (8, _) => exact(value, "%Y%m%d"),
        (10, _) => exact(value, "%Y-%m-%d"),
        _ => None,
    }
}

fn local_datetime_to_utc(local: NaiveDateTime, zone: Tz) -> Option<NaiveDateTime> {
    if let Some(time) = zone.from_local_datetime(&local).earliest() {
        return Some(time.naive_utc());
    }
    // Python ZoneInfo assigns the pre-transition offset to a nonexistent local time.
    let before_gap = local.checked_sub_signed(Duration::hours(3))?;
    let prior = zone.from_local_datetime(&before_gap).earliest()?;
    local.checked_sub_signed(prior.naive_local() - prior.naive_utc())
}

// The syntax is shared, but offsets may normalize overflowing minutes or seconds.
fn parse_clock_parts(value: &str) -> Option<(u32, u32, u32, u32)> {
    let (base, micros) = match value.rfind(['.', ',']) {
        Some(index) => {
            let fraction = value.get(index + 1..)?;
            if fraction.is_empty() || !fraction.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let retained = &fraction[..fraction.len().min(6)];
            let micros = retained.parse::<u32>().ok()? * 10u32.pow((6 - retained.len()) as u32);
            (value.get(..index)?, micros)
        }
        None => (value, 0),
    };
    let pair = |index| match base.as_bytes().get(index..index + 2)? {
        [a, b] if a.is_ascii_digit() && b.is_ascii_digit() => {
            Some(u32::from((a - b'0') * 10 + b - b'0'))
        }
        _ => None,
    };
    let (minute, second) = match base.len() {
        2 => (0, 0),
        4 => (pair(2)?, 0),
        6 => (pair(2)?, pair(4)?),
        5 if base.as_bytes()[2] == b':' => (pair(3)?, 0),
        8 if base.as_bytes()[2] == b':' && base.as_bytes()[5] == b':' => (pair(3)?, pair(6)?),
        _ => return None,
    };
    Some((pair(0)?, minute, second, micros))
}

fn parse_import_time(value: &str) -> Option<NaiveTime> {
    let (hour, minute, second, micros) = parse_clock_parts(value)?;
    NaiveTime::from_hms_micro_opt(hour, minute, second, micros)
}

fn parse_utc_offset_micros(value: &str) -> Option<i64> {
    let sign = match value.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let (hour, minute, second, micros) = parse_clock_parts(&value[1..])?;
    let seconds = (hour * 60 + minute) * 60 + second;
    (seconds < 86_400).then_some(sign * (i64::from(seconds) * 1_000_000 + i64::from(micros)))
}

fn integer(value: Option<&Value>, min: i64, max: i64) -> Result<i64> {
    let value = value
        .and_then(Value::as_i64)
        .ok_or_else(|| invalid(&format!("Un entero portable no es válido: {value:?}")))?;
    if value < min || value > max {
        return Err(invalid("Un entero portable no es válido."));
    }
    Ok(value)
}
#[derive(Clone, Copy)]
enum DecimalMinimum {
    Any,
    NonNegative,
    Positive,
}
use DecimalMinimum::{Any, NonNegative, Positive};

struct Decimal {
    text: String,
    units: i64,
}

impl rusqlite::ToSql for Decimal {
    fn to_sql(&self) -> rusqlite::Result<rusqlite::types::ToSqlOutput<'_>> {
        self.text.to_sql()
    }
}

fn money(value: &Value, minimum: DecimalMinimum) -> Result<Decimal> {
    decimal_field(value, 14, 2, minimum)
}

fn decimal_field(
    value: &Value,
    max_digits: i64,
    places: i64,
    minimum: DecimalMinimum,
) -> Result<Decimal> {
    let bad = || invalid("Un importe portable no es válido.");
    let text = match value {
        Value::String(value) => normalize_decimal_text(value),
        Value::Number(value) => value.to_string(),
        _ => return Err(bad()),
    };
    let (mantissa, exponent) = match text.split_once(['e', 'E']) {
        Some((base, exp)) => (base, exp.parse::<i32>().map_err(|_| bad())?),
        None => (text.as_str(), 0),
    };
    let unsigned = mantissa.strip_prefix(['+', '-']).unwrap_or(mantissa);
    let (whole, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    // A nonzero coefficient may use at most max_digits - shift digits.
    // Cap it while reading: no second copy of a potentially very long mantissa.
    let shift = places + i64::from(exponent) - fraction.len() as i64;
    if shift < 0 || whole.is_empty() && fraction.is_empty() {
        return Err(bad());
    }
    let limit = 10_i64.pow((max_digits - shift).max(0) as u32);
    let mut units = 0_i64;
    for digit in whole.bytes().chain(fraction.bytes()) {
        if !digit.is_ascii_digit() {
            return Err(bad());
        }
        units = units * 10 + i64::from(digit - b'0');
        if units >= limit {
            return Err(bad());
        }
    }
    // Zero is valid even for an exponent too large to represent as a power of ten.
    if units != 0 {
        units *= 10_i64.pow(shift as u32);
    }
    if mantissa.starts_with('-') {
        units = -units;
    }
    if matches!(minimum, NonNegative) && units < 0 || matches!(minimum, Positive) && units <= 0 {
        return Err(bad());
    }
    Ok(Decimal { text, units })
}

fn normalize_decimal_text(value: &str) -> String {
    value
        .trim_matches(is_python_whitespace)
        .chars()
        .filter(|&ch| ch != '_')
        .map(ascii_digit)
        .collect()
}

fn ascii_digit(character: char) -> char {
    if character.is_ascii() || get_general_category(character) != GeneralCategory::DecimalNumber {
        return character;
    }
    // Contiguous Unicode Nd runs cycle through 0-9; UCD category data marks their boundaries.
    let mut start = character as u32;
    while let Some(previous) = start.checked_sub(1).and_then(char::from_u32) {
        if get_general_category(previous) != GeneralCategory::DecimalNumber {
            break;
        }
        start -= 1;
    }
    char::from(b'0' + ((character as u32 - start) % 10) as u8)
}

fn calendar_date(value: &str, strict: bool) -> Result<NaiveDate> {
    let bad = || invalid("Una fecha portable no es válida.");
    let (year, rest) = value.split_once('-').ok_or_else(bad)?;
    let (month, day) = rest.split_once('-').ok_or_else(bad)?;
    if year.len() != 4
        || !(1..=2).contains(&month.len())
        || !(1..=2).contains(&day.len())
        || strict && value.len() != 10
        || !value.bytes().all(|b| b.is_ascii_digit() || b == b'-')
    {
        return Err(bad());
    }
    value
        .parse::<NaiveDate>()
        .ok()
        .filter(|date| date.year() > 0)
        .ok_or_else(bad)
}

fn date(value: &Value) -> Result<NaiveDate> {
    calendar_date(value.as_str().unwrap_or_default(), true)
}

fn django_date(value: &Value) -> Result<NaiveDate> {
    calendar_date(value.as_str().unwrap_or_default(), false)
}

fn map_import_error(error: PortableError) -> PortableError {
    match error {
        PortableError::Sqlite(rusqlite::Error::SqliteFailure(sqlite_error, _))
            if sqlite_error.code == ErrorCode::ConstraintViolation =>
        {
            invalid("El documento portable incumple una restricción de integridad.")
        }
        other => other,
    }
}
fn uuid_hex() -> Result<String> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(|error| {
        invalid(&format!(
            "No se pudo generar un identificador portable: {error}"
        ))
    })?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn paths_overlap(first: &Path, second: &Path) -> bool {
    let first = fs::canonicalize(first).unwrap_or_else(|_| first.to_path_buf());
    let second = fs::canonicalize(second).unwrap_or_else(|_| second.to_path_buf());
    first == second || first.starts_with(&second)
}

#[cfg(test)]
mod money_tests {
    use super::{
        Any, NonNegative, Positive, date, decimal_field, django_date, money,
        transaction_fingerprint,
    };
    use serde_json::Value;

    fn value(text: &str) -> Value {
        Value::String(text.to_owned())
    }

    fn cents(text: &str) -> super::Result<i64> {
        Ok(money(&value(text), Any)?.units)
    }

    #[test]
    fn decimal_validation_matches_django_field_precision_without_float_rounding() {
        assert_eq!(money(&value("1E+2"), Positive).unwrap().text, "1E+2");
        assert_eq!(cents("1E+2").unwrap(), 10_000);
        assert_eq!(cents("1.2300E+2").unwrap(), 12_300);
        assert_eq!(
            money(&value(" 1_000.00 "), Positive).unwrap().text,
            "1000.00"
        );
        assert_eq!(money(&value("0E+99"), NonNegative).unwrap().text, "0E+99");
        assert_eq!(money(&value("١٢.٣٤"), Positive).unwrap().text, "12.34");
        assert_eq!(cents("١٢.٣٤").unwrap(), 1_234);
        assert_eq!(money(&value("١_٠٠٠.٥٠"), Positive).unwrap().text, "1000.50");
        assert_eq!(money(&value("١E+٢"), Positive).unwrap().text, "1E+2");
        assert_eq!(
            money(&value("-999999999999.99"), Any).unwrap().text,
            "-999999999999.99"
        );
        assert!(money(&value("1000000000000.00"), Positive).is_err());
        assert!(money(&value("1.001"), Positive).is_err());
        for raw in [r#""1.0000000000000001""#, "1.0000000000000001"] {
            assert!(money(&serde_json::from_str(raw).unwrap(), Positive).is_err());
        }
        assert_eq!(
            money(&serde_json::from_str("1.01").unwrap(), Positive)
                .unwrap()
                .units,
            101
        );
        assert!(money(&value("NaN"), Positive).is_err());
        assert!(money(&value("Infinity"), Positive).is_err());
        assert!(money(&value("0"), Positive).is_err());
        assert!(decimal_field(&value("0.875"), 4, 3, Any).is_ok());
        assert!(decimal_field(&value("-0.125"), 4, 3, Any).is_ok());
        assert!(decimal_field(&value("1.0000"), 4, 3, Any).is_err());
        assert!(decimal_field(&value("-0.125"), 4, 3, NonNegative).is_err());
        assert!(decimal_field(&value("0"), 4, 3, Positive).is_err());
    }

    #[test]
    fn exact_units_cover_signed_bounds_exponents_and_precision() {
        assert_eq!(cents("-999999999999.99").unwrap(), -99_999_999_999_999);
        assert_eq!(cents("0e2147483647").unwrap(), 0);
        assert_eq!(cents("+.01").unwrap(), 1);
        assert_eq!(cents(&format!("{}1.20", "0".repeat(10_000))).unwrap(), 120);
        assert!(cents(&"9".repeat(10_000)).is_err());
        assert_eq!(cents("1e11").unwrap(), 10_000_000_000_000);
        assert!(cents("1e12").is_err());
        assert_eq!(cents("-0").unwrap(), 0);
        assert!(money(&value("-0"), NonNegative).is_ok());
        assert!(money(&value("-0"), Positive).is_err());
        for text in [
            "1e2147483647",
            "0e-2147483648",
            "1.000",
            "1e2e3",
            "--1",
            "1.+2",
            "1..0",
            ".",
        ] {
            assert!(cents(text).is_err(), "{text}");
        }
    }

    #[test]
    fn fingerprint_and_dates_match_django_semantics() {
        assert_eq!(
            transaction_fingerprint(
                1,
                "2026-11-05",
                "  Café\t\u{00a0}CON\x1fLECHE\u{3000}Σ  ",
                cents("100").unwrap(),
                "expense",
            ),
            "ec324a63ee2eeb4701c12912ce35d9d4ea6a4f06e8255c2d50b152d2abc2bcf8"
        );
        assert_eq!(
            transaction_fingerprint(
                2,
                "2026-11-05",
                "İSTANBUL  STRASSE  ΟΣ",
                cents("1E+2").unwrap(),
                "income",
            ),
            "9c8c2a55289ea986398268fa6da4644abe05cf50a3eda1352beee782a02bae95"
        );
        assert_eq!(
            transaction_fingerprint(
                1,
                "2025-08-08",
                "Compra supermercado E2E",
                cents("320.00").unwrap(),
                "expense",
            ),
            "f5ad2f24a648d8497ac056815ef4eb421b0cf0479983ae0fa14ef73c64187f12"
        );
        assert_eq!(
            transaction_fingerprint(
                4,
                "2026-11-05",
                "Unicode Nd amount",
                cents("١٢.٣٤").unwrap(),
                "expense",
            ),
            "bc31906273b525058faaf929290ade63089b335f5f04537fe49ba53b17d80f89"
        );
        assert_eq!(
            date(&value("2024-02-29")).unwrap().to_string(),
            "2024-02-29"
        );
        assert!(date(&value("2026-02-29")).is_err());
        assert!(date(&value("2026-04-31")).is_err());
        assert!(date(&value("2026-13-01")).is_err());
        assert!(date(&value("2026-11-5")).is_err());
        assert_eq!(
            django_date(&value("2026-11-5")).unwrap().to_string(),
            "2026-11-05"
        );
        assert!(django_date(&value("2026-02-29")).is_err());
    }
}

#[cfg(test)]
mod clock_tests {
    use super::{parse_import_datetime, parse_import_time, parse_utc_offset_micros};

    #[test]
    fn distinguishes_times_from_offsets_and_keeps_fractional_seconds() {
        for invalid in [
            "+1",
            "12:+1",
            "12:3456",
            "12::34",
            "12:3",
            "12:34:5",
            "12:34:56.",
        ] {
            assert!(parse_import_time(invalid).is_none(), "{invalid}");
        }
        for time in ["123456", "12:34:56", "123456.0000007"] {
            assert_eq!(parse_import_time(time).unwrap().to_string(), "12:34:56");
        }
        assert!(parse_import_time("01:60").is_none());
        assert_eq!(parse_utc_offset_micros("+01:60"), Some(7_200_000_000));
        assert_eq!(parse_utc_offset_micros("-000000,5000009"), Some(-500_000));
        assert_eq!(
            parse_utc_offset_micros("+23:59:59.999999"),
            Some(86_399_999_999)
        );
        assert!(parse_utc_offset_micros("+23:60").is_none());
        assert!(parse_utc_offset_micros("+00:00:00.").is_none());
        assert_eq!(
            parse_import_datetime("2026-01-01T00:00:00+00:00:00.5", chrono_tz::Europe::Madrid)
                .unwrap()
                .format("%F %T%.6f")
                .to_string(),
            "2025-12-31 23:59:59.500000"
        );
    }
}

#[cfg(test)]
mod media_tests {
    use super::*;
    use zip::ZipWriter;

    #[test]
    fn collision_after_first_promotion_rolls_back_without_overwriting() {
        let root = tempfile::tempdir().unwrap();
        let tickets = root.path().join("tickets");
        fs::create_dir(&tickets).unwrap();
        fs::write(tickets.join("occupied.pdf"), b"keep").unwrap();
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE receipts(id INTEGER)")
            .unwrap();
        let tx = db.transaction().unwrap();
        tx.execute("INSERT INTO receipts VALUES (1)", []).unwrap();

        let directory = tempfile::tempdir_in(&root).unwrap();
        let mut staged = Vec::new();
        for path in ["tickets/new.pdf", "tickets/occupied.pdf"] {
            let temporary = NamedTempFile::new_in(&directory).unwrap().into_temp_path();
            fs::write(&temporary, b"new").unwrap();
            staged.push((temporary, path.to_owned()));
        }
        let empty = ZipWriter::new(tempfile::tempfile().unwrap())
            .finish()
            .unwrap();
        let media = Media {
            archive: ZipArchive::new(empty).unwrap(),
            entries: HashMap::new(),
            directory,
            staged,
            total: 6,
        };
        let error = media
            .commit(&fs::canonicalize(&root).unwrap(), tx)
            .unwrap_err();
        assert_eq!(error.http_status(), 409);
        assert_eq!(error.to_string(), "La ruta del adjunto portable ya existe.");
        assert_eq!(fs::read(tickets.join("occupied.pdf")).unwrap(), b"keep");
        assert!(!tickets.join("new.pdf").exists());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        assert_eq!(
            db.query_row("SELECT count(*) FROM receipts", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
}

#[test]
fn import_rechecks_destination_after_waiting_for_an_external_writer() {
    use std::{sync::mpsc::channel, time::Duration};

    let dir = tempfile::tempdir().unwrap();
    let database = dir.path().join("destination.sqlite3");
    ledger_sqlite_migrations::migrate_path(&database).unwrap();
    let mut writer = Connection::open(&database).unwrap();
    let lock = writer
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .unwrap();
    lock.execute(
        "INSERT INTO ledger_account(name,kind,opening_balance,active,color,created_at)
                  VALUES('occupied','checking',1,1,'#3478F6','2026-01-01T00:00:00Z')",
        [],
    )
    .unwrap();
    let (blocked, wait_for_lock) = channel();
    let (commit, wait_for_commit) = channel();
    let timeout = Duration::from_secs(10);
    let importer = std::thread::spawn(move || {
        let mut db = Connection::open(database).unwrap();
        db.busy_handler(Some(move |attempt| {
            attempt == 0
                && blocked.send(()).is_ok()
                && wait_for_commit.recv_timeout(timeout).is_ok()
        }))
        .unwrap();
        begin_import(&mut db).err()
    });
    wait_for_lock
        .recv_timeout(timeout)
        .expect("importer never waited for SQLite");
    lock.commit().unwrap();
    commit.send(()).unwrap();
    let error = importer
        .join()
        .unwrap()
        .expect("import proceeded on an occupied database");
    assert_eq!(error.http_status(), 409);
    assert_eq!(
        error.to_string(),
        "La importación portable solo se admite en una instalación vacía."
    );
}
