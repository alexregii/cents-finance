use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::path::Path;
use std::time::Duration;

mod native;
pub use native::{
    Collisions, begin_category_import, drop_native_indexes, finish_category_import, inventory,
};

const HISTORY: &str = include_str!("../django-5.2.15-history.json");
const LATEST_SCHEMA: &str = include_str!("../django-5.2.15-latest-schema.json");
const INITIAL_DATA: &str = include_str!("../django-5.2.15-initial-data.json");
const FRAMEWORK: &str = include_str!("../django-5.2.15-framework.json");
const TARGET_VERSION: usize = 27;

type SchemaObject = (String, String, String, String);
type NamedSql = (String, String);
type MigrationKey = (String, String);
const DJANGO_BUSY_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Debug, PartialEq, Eq)]
struct ConnectionPolicy {
    journal_mode: &'static str,
    synchronous: &'static str,
}

impl ConnectionPolicy {
    fn from_env() -> Self {
        Self::from_values(
            env::var("SQLITE_JOURNAL_MODE").ok().as_deref(),
            env::var("SQLITE_SYNCHRONOUS").ok().as_deref(),
        )
    }

    fn from_values(journal_mode: Option<&str>, synchronous: Option<&str>) -> Self {
        let journal_mode = match journal_mode.unwrap_or("WAL").to_ascii_uppercase().as_str() {
            "DELETE" => "DELETE",
            "WAL" => "WAL",
            "TRUNCATE" => "TRUNCATE",
            "PERSIST" => "PERSIST",
            "MEMORY" => "MEMORY",
            "OFF" => "OFF",
            _ => "WAL",
        };
        let synchronous = match synchronous.unwrap_or("FULL").to_ascii_uppercase().as_str() {
            "OFF" => "OFF",
            "NORMAL" => "NORMAL",
            "FULL" => "FULL",
            "EXTRA" => "EXTRA",
            _ => "FULL",
        };
        Self {
            journal_mode,
            synchronous,
        }
    }
}

#[derive(Clone, Copy)]
struct CallerPragmas {
    foreign_keys: i64,
    synchronous: i64,
    busy_timeout: i64,
}

#[derive(Deserialize)]
struct History {
    django: String,
    versions: Vec<Version>,
}

#[derive(Deserialize)]
struct Version {
    version: usize,
    migration: String,
    objects: Vec<SchemaObject>,
}

#[derive(Deserialize)]
struct LatestSchema {
    django: String,
    tables: Vec<NamedSql>,
    indexes: Vec<NamedSql>,
}

#[derive(Deserialize)]
struct InitialData {
    django: String,
    content_types: Vec<(String, String)>,
    permissions: Vec<(String, String, String, String)>,
    migrations: Vec<(String, String)>,
}

#[derive(Deserialize)]
struct FrameworkCatalog {
    django: String,
    apps: BTreeMap<String, Vec<FrameworkVersion>>,
    graph: Vec<MigrationNode>,
    plan: Vec<MigrationKey>,
    proxies: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
struct FrameworkVersion {
    version: usize,
    migration: Option<String>,
    objects: Vec<SchemaObject>,
}

#[derive(Deserialize)]
struct MigrationNode {
    app: String,
    name: String,
    dependencies: Vec<MigrationKey>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MigrationOutcome {
    Initialized,
    Migrated { from: usize, to: usize },
    AlreadyCurrent,
}

/// Opens or migrates a SQLite database to the latest supported ledger migration.
///
/// A brand-new empty file is initialized. A database already current is only
/// inspected when the Cents indexes are also current. Intermediate ledger versions must have an
/// exact, gap-free Django migration history and the schema Django 5.2.15 made
/// for that version.
pub fn migrate_path(path: impl AsRef<Path>) -> Result<MigrationOutcome, String> {
    let mut connection = cents_storage::open(path).map_err(sqlite_error)?;
    migrate(&mut connection)
}

/// Migrates one SQLite connection to the latest supported ledger migration.
pub fn migrate(connection: &mut Connection) -> Result<MigrationOutcome, String> {
    migrate_with_policy(connection, &ConnectionPolicy::from_env())
}

fn catalogs() -> Result<(History, LatestSchema, InitialData, FrameworkCatalog), String> {
    let history: History = serde_json::from_str(HISTORY).map_err(|error| error.to_string())?;
    let latest: LatestSchema =
        serde_json::from_str(LATEST_SCHEMA).map_err(|error| error.to_string())?;
    let initial: InitialData =
        serde_json::from_str(INITIAL_DATA).map_err(|error| error.to_string())?;
    let framework: FrameworkCatalog =
        serde_json::from_str(FRAMEWORK).map_err(|error| error.to_string())?;
    if history.django != "5.2.15"
        || latest.django != history.django
        || initial.django != history.django
        || framework.django != history.django
        || history.versions.len() != TARGET_VERSION
    {
        return Err(format!(
            "Los artefactos SQLite no corresponden a Django 5.2.15 / ledger {TARGET_VERSION:04}."
        ));
    }
    for (index, version) in history.versions.iter().enumerate() {
        if version.version != index + 1 {
            return Err("La referencia de migraciones del ledger no es consecutiva.".into());
        }
    }

    validate_catalog(&history, &initial, &framework)?;
    Ok((history, latest, initial, framework))
}

/// Verify a current snapshot without creating objects, migrating it or changing its journal.
pub fn verify_snapshot(connection: &Connection) -> Result<usize, String> {
    let (history, latest, _, framework) = catalogs()?;
    ensure_migration_recorder(connection)?;
    let applied = read_applied_migrations(connection, &framework)?;
    let version = ledger_version(&applied, &history)?;
    if version != TARGET_VERSION || applied.len() != framework.plan.len() {
        return Err("El historial de migraciones está incompleto. Usa la versión de Cents que creó la copia para actualizarla.".into());
    }
    validate_current_schema(connection, version, &applied, &history, &framework, &latest)?;
    ensure_integrity(connection, "PRAGMA integrity_check")?;
    // The recorder itself is not a model.
    Ok(latest.tables.len() - 1)
}

fn migrate_with_policy(
    connection: &mut Connection,
    policy: &ConnectionPolicy,
) -> Result<MigrationOutcome, String> {
    cents_storage::category::register(connection).map_err(sqlite_error)?;
    let (history, latest, initial, framework) = catalogs()?;
    let caller_pragmas = CallerPragmas {
        foreign_keys: pragma_i64(connection, "foreign_keys")?,
        synchronous: pragma_i64(connection, "synchronous")?,
        busy_timeout: pragma_i64(connection, "busy_timeout")?,
    };
    let preparation = (|| {
        connection
            .busy_timeout(DJANGO_BUSY_TIMEOUT)
            .map_err(sqlite_error)?;
        if is_empty_database(connection)? {
            configure_new_database(connection, policy)?;
        }
        connection
            .pragma_update(None, "foreign_keys", "OFF")
            .map_err(sqlite_error)
    })();
    if let Err(error) = preparation {
        return restore_caller_pragmas(connection, caller_pragmas, Err(error));
    }
    let transaction_result = connection.transaction_with_behavior(TransactionBehavior::Immediate);
    if transaction_result.is_err() {
        let error = transaction_result.as_ref().err().unwrap().to_string();
        drop(transaction_result);
        return restore_caller_pragmas(connection, caller_pragmas, Err(error));
    }
    let transaction = transaction_result.unwrap();
    let result =
        migrate_locked(&transaction, &history, &latest, &initial, &framework).and_then(|outcome| {
            native::install(&transaction)?;
            Ok(outcome)
        });
    let transaction_result = finish_transaction(transaction, result);
    restore_caller_pragmas(connection, caller_pragmas, transaction_result)
}

fn pragma_i64(connection: &Connection, pragma: &str) -> Result<i64, String> {
    connection
        .pragma_query_value(None, pragma, |row| row.get(0))
        .map_err(sqlite_error)
}

fn is_empty_database(connection: &Connection) -> Result<bool, String> {
    let count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type IN ('table','index','view','trigger') AND name NOT GLOB 'sqlite_*'",
            [],
            |row| row.get(0),
        )
        .map_err(sqlite_error)?;
    Ok(count == 0)
}

fn configure_new_database(
    connection: &Connection,
    policy: &ConnectionPolicy,
) -> Result<(), String> {
    let mode: String = connection
        .query_row(
            &format!("PRAGMA journal_mode = {}", policy.journal_mode),
            [],
            |row| row.get(0),
        )
        .map_err(sqlite_error)?;
    if !mode.eq_ignore_ascii_case(policy.journal_mode) {
        return Err(format!(
            "SQLite no pudo establecer journal_mode={} en la base nueva (quedó {mode}).",
            policy.journal_mode
        ));
    }
    connection
        .execute_batch(&format!("PRAGMA synchronous = {}", policy.synchronous))
        .map_err(sqlite_error)
}

fn restore_caller_pragmas<T>(
    connection: &Connection,
    caller: CallerPragmas,
    result: Result<T, String>,
) -> Result<T, String> {
    let restore = restore_pragma(connection, "foreign_keys", caller.foreign_keys)
        .and_then(|()| restore_pragma(connection, "synchronous", caller.synchronous))
        .and_then(|()| restore_pragma(connection, "busy_timeout", caller.busy_timeout));
    match (result, restore) {
        (Ok(value), Ok(())) => Ok(value),
        (Err(error), Ok(())) => Err(error),
        (Ok(_), Err(error)) => Err(format!(
            "Migración finalizada, no se restauraron PRAGMAs: {error}"
        )),
        (Err(error), Err(restore_error)) => Err(format!(
            "{error}; no se restauraron PRAGMAs: {restore_error}"
        )),
    }
}

fn restore_pragma(connection: &Connection, pragma: &str, value: i64) -> Result<(), String> {
    if pragma_i64(connection, pragma)? == value {
        return Ok(());
    }
    if pragma == "synchronous" {
        connection
            .execute_batch(&format!("PRAGMA synchronous = {value}"))
            .map_err(sqlite_error)
    } else {
        connection
            .pragma_update(None, pragma, value)
            .map_err(sqlite_error)
    }
}

fn initialize_empty(
    transaction: &Transaction<'_>,
    history: &History,
    latest: &LatestSchema,
    initial: &InitialData,
    framework: &FrameworkCatalog,
) -> Result<(), String> {
    for (_, sql) in &latest.tables {
        transaction.execute_batch(sql).map_err(sqlite_error)?;
    }
    for (_, sql) in &latest.indexes {
        transaction.execute_batch(sql).map_err(sqlite_error)?;
    }
    insert_initial_data(transaction, initial)?;
    for key in &framework.plan {
        record_migration(transaction, key)?;
    }
    let applied = framework.plan.iter().cloned().collect();
    validate_current_schema(
        transaction,
        TARGET_VERSION,
        &applied,
        history,
        framework,
        latest,
    )?;
    ensure_integrity(transaction, "PRAGMA quick_check")
}

fn migrate_locked(
    transaction: &Transaction<'_>,
    history: &History,
    latest: &LatestSchema,
    initial: &InitialData,
    framework: &FrameworkCatalog,
) -> Result<MigrationOutcome, String> {
    if is_empty_database(transaction)? {
        initialize_empty(transaction, history, latest, initial, framework)?;
        return Ok(MigrationOutcome::Initialized);
    }

    ensure_migration_recorder(transaction)?;
    let mut applied = read_applied_migrations(transaction, framework)?;
    let current_ledger = ledger_version(&applied, history)?;
    validate_current_schema(
        transaction,
        current_ledger,
        &applied,
        history,
        framework,
        latest,
    )?;
    ensure_integrity(transaction, "PRAGMA quick_check")?;
    let originally_applied = applied.len();
    if originally_applied == framework.plan.len() {
        return Ok(MigrationOutcome::AlreadyCurrent);
    }

    let mut ledger_version = current_ledger;
    let mut app_versions = framework_app_versions(framework, &applied)?;
    for key in &framework.plan {
        if applied.contains(key) {
            continue;
        }
        match key.0.as_str() {
            "ledger" => {
                let target = ledger_version + 1;
                let expected = history
                    .versions
                    .get(target - 1)
                    .ok_or_else(|| format!("Migración ledger no soportada: {}.", key.1))?;
                if expected.migration != key.1 {
                    return Err(format!(
                        "El plan Django y el catálogo ledger discrepan en {}.",
                        key.1
                    ));
                }
                if target == 14 {
                    collapse_duplicate_active_sync_runs(transaction)?;
                }
                let previous_objects = if target == 1 {
                    &[][..]
                } else {
                    history.versions[target - 2].objects.as_slice()
                };
                apply_schema_delta(
                    transaction,
                    previous_objects,
                    &expected.objects,
                    target,
                    &key.1,
                )?;
                if key.1 == "0027_refresh_merchant_families" {
                    transaction
                        .execute(
                            "UPDATE ledger_monthlyfinancialaggregate SET dirty=1, dirty_version=dirty_version+1",
                            [],
                        )
                        .map_err(sqlite_error)?;
                }
                ledger_version = target;
            }
            app => {
                let versions = framework
                    .apps
                    .get(app)
                    .ok_or_else(|| format!("Aplicación Django no soportada: {app}."))?;
                let target = app_versions.get(app).copied().unwrap_or(0) + 1;
                let expected = versions
                    .get(target)
                    .ok_or_else(|| format!("Versión de {app} no soportada: {}.", key.1))?;
                if expected.migration.as_deref() != Some(&key.1) {
                    return Err(format!(
                        "El plan Django y el snapshot de {app} discrepan en {}.",
                        key.1
                    ));
                }
                let previous = &versions[target - 1];
                apply_schema_delta(transaction, &previous.objects, &expected.objects, 0, &key.1)?;
                app_versions.insert(app.to_string(), target);
            }
        }
        record_migration(transaction, key)?;
        applied.insert(key.clone());
    }
    if ledger_version != TARGET_VERSION || applied.len() != framework.plan.len() {
        return Err("El plan Django no alcanzó todas las migraciones objetivo.".into());
    }
    insert_initial_data(transaction, initial)?;
    validate_current_schema(
        transaction,
        ledger_version,
        &applied,
        history,
        framework,
        latest,
    )?;
    ensure_integrity(transaction, "PRAGMA quick_check")?;
    Ok(MigrationOutcome::Migrated {
        from: current_ledger,
        to: TARGET_VERSION,
    })
}

fn finish_transaction<T>(
    transaction: Transaction<'_>,
    result: Result<T, String>,
) -> Result<T, String> {
    match result {
        Ok(value) => {
            transaction.commit().map_err(sqlite_error)?;
            Ok(value)
        }
        Err(error) => {
            let rollback = transaction.rollback().map_err(sqlite_error);
            match rollback {
                Ok(()) => Err(error),
                Err(rollback_error) => Err(format!("{error}; rollback falló: {rollback_error}")),
            }
        }
    }
}

fn apply_schema_delta(
    transaction: &Transaction<'_>,
    from_objects: &[SchemaObject],
    to_objects: &[SchemaObject],
    target_version: usize,
    migration: &str,
) -> Result<(), String> {
    let old = object_map(from_objects);
    let new = object_map(to_objects);
    for (name, (kind, _, sql)) in &new {
        match old.get(name) {
            None if kind == "table" => transaction.execute_batch(sql).map_err(sqlite_error)?,
            None => {}
            Some((old_kind, _, old_sql))
                if kind == "table" && old_kind == "table" && old_sql != sql =>
            {
                rebuild_table(transaction, name, sql, target_version)?;
            }
            Some(_) => {}
        }
    }
    for (name, (kind, _, _)) in &old {
        if kind == "table" && !new.contains_key(name) {
            return Err(format!(
                "La migración {migration} elimina la tabla inesperada {name}."
            ));
        }
    }
    let index_exists = |name: &str| {
        transaction
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='index' AND name=?1)",
                [name],
                |row| row.get::<_, bool>(0),
            )
            .map_err(sqlite_error)
    };
    for (name, (kind, _, old_sql)) in &old {
        if kind == "index"
            && new
                .get(name)
                .is_none_or(|(new_kind, _, new_sql)| new_kind != "index" || new_sql != old_sql)
            && index_exists(name)?
        {
            transaction
                .execute_batch(&format!("DROP INDEX {}", quote_identifier(name)))
                .map_err(sqlite_error)?;
        }
    }
    for (name, (kind, _, sql)) in &new {
        if kind == "index" && !index_exists(name)? {
            transaction.execute_batch(sql).map_err(sqlite_error)?;
        }
    }
    Ok(())
}

fn rebuild_table(
    transaction: &Transaction<'_>,
    table: &str,
    target_sql: &str,
    target_version: usize,
) -> Result<(), String> {
    let temporary = format!("__rust_migration_{table}");
    let mut create_sql = target_sql.to_string();
    let needle = format!("CREATE TABLE \"{table}\"");
    let replacement = format!("CREATE TABLE \"{temporary}\"");
    if let Some(position) = create_sql.find(&needle) {
        create_sql.replace_range(position..position + needle.len(), &replacement);
    } else {
        return Err(format!("No se puede reconstruir el SQL de {table}."));
    }
    transaction
        .execute_batch(&create_sql)
        .map_err(sqlite_error)?;

    let old_columns = column_names(transaction, table)?;
    let new_columns = column_names(transaction, &temporary)?;
    let (mut destinations, added): (Vec<_>, Vec<_>) = new_columns
        .into_iter()
        .partition(|column| old_columns.contains(column));
    let old_count: i64 = transaction
        .query_row(
            &format!("SELECT COUNT(*) FROM {}", quote_identifier(table)),
            [],
            |row| row.get(0),
        )
        .map_err(sqlite_error)?;
    if old_count > 0 && destinations.is_empty() {
        return Err(format!("No hay columnas comunes para preservar {table}."));
    }

    let mut expressions = destinations
        .iter()
        .map(|column| quote_identifier(column))
        .collect::<Vec<_>>();
    for column in added {
        let default = added_column_default(target_version, table, &column).ok_or_else(|| {
            format!("Falta el valor histórico de {table}.{column} al aplicar la migración {target_version:04}.")
        })?;
        destinations.push(column);
        expressions.push(default.to_string());
    }
    // Seed the copy before inserting rows so deleted IDs stay reserved even for an empty table.
    if target_sql.contains("AUTOINCREMENT") {
        transaction
            .execute(
                "INSERT INTO main.sqlite_sequence(name, seq) SELECT ?1, seq FROM main.sqlite_sequence WHERE name=?2",
                params![temporary, table],
            )
            .map_err(sqlite_error)?;
    }
    if old_count > 0 {
        let sql = format!(
            "INSERT INTO {} ({}) SELECT {} FROM {}",
            quote_identifier(&temporary),
            destinations
                .iter()
                .map(|c| quote_identifier(c))
                .collect::<Vec<_>>()
                .join(", "),
            expressions.join(", "),
            quote_identifier(table)
        );
        transaction.execute(&sql, []).map_err(sqlite_error)?;
    }
    let new_count: i64 = transaction
        .query_row(
            &format!("SELECT COUNT(*) FROM {}", quote_identifier(&temporary)),
            [],
            |row| row.get(0),
        )
        .map_err(sqlite_error)?;
    if old_count != new_count {
        return Err(format!(
            "La reconstrucción de {table} cambió el número de filas ({old_count} -> {new_count})."
        ));
    }
    transaction
        .execute_batch(&format!(
            "DROP TABLE {}; ALTER TABLE {} RENAME TO {};",
            quote_identifier(table),
            quote_identifier(&temporary),
            quote_identifier(table)
        ))
        .map_err(sqlite_error)?;
    Ok(())
}

fn added_column_default(version: usize, table: &str, column: &str) -> Option<&'static str> {
    Some(match (version, table, column) {
        (2, "ledger_importprofile", "category_column") => "'category'",
        (2, "ledger_importprofile", "subcategory_column") => "'subcategory'",
        (4, "ledger_category", "exclude_from_analytics") => "0",
        (5, "ledger_transaction", "refund_for_id") => "NULL",
        (6, "ledger_bankconnection", "sync_status") => "'idle'",
        (6, "ledger_bankconnection", "sync_started_at") => "NULL",
        (8, "ledger_category", "sort_order") => "0",
        (8, "ledger_category", "is_favorite") => "0",
        (8, "ledger_category", "deactivated_at") => "NULL",
        (8, "ledger_category", "merged_into_id") => "NULL",
        (8, "ledger_categoryrule", "priority") => "100",
        (8, "ledger_categoryrule", "match_mode") => "'exact'",
        (8, "ledger_categoryrule", "account_id") => "NULL",
        (8, "ledger_categoryrule", "amount_min") => "NULL",
        (8, "ledger_categoryrule", "amount_max") => "NULL",
        (8, "ledger_categoryrule", "last_tested_at") => "NULL",
        (8, "ledger_categoryrule", "last_test_result") => "'{}'",
        (8, "ledger_categoryrule", "application_count") => "0",
        (14, "ledger_monthlyfinancialaggregate", "dirty_version") => "0",
        (15, "ledger_banktransaction", "fee_transaction_id") => "NULL",
        (16, "ledger_bankaccount", "balance_provenance_updated_at") => "NULL",
        (16, "ledger_bankaccount", "remote_balance_currency") => "''",
        (16, "ledger_bankaccount", "remote_balance_reference_date") => "NULL",
        (16, "ledger_bankaccount", "remote_balance_type") => "''",
        (19, "ledger_subscriptionreview", "revision") => "0",
        (21, "ledger_savingsobjective", "create_digest") => "''",
        (22, "ledger_transaction", "allocation_revision") => "0",
        (23, "ledger_recurringoccurrence", "reserve_consumed_amount") => "'0.00'",
        (23, "ledger_recurringoccurrence", "reserve_objective_id") => "NULL",
        (23, "ledger_savingsobjective", "recurring_rule_id") => "NULL",
        (24, "ledger_bankaccount", "identification_hash") => "''",
        (25, "ledger_bankaccount", "verified_daily_closes") => "'{}'",
        (25, "ledger_banktransaction", "balance_after_amount") => "NULL",
        (25, "ledger_banktransaction", "balance_after_currency") => "''",
        (26, "ledger_banktransaction", "balance_after_conflicted") => "0",
        _ => return None,
    })
}

fn collapse_duplicate_active_sync_runs(transaction: &Transaction<'_>) -> Result<(), String> {
    let mut statement = transaction
        .prepare(
            "SELECT id, connection_id FROM ledger_banksyncrun WHERE connection_id IS NOT NULL AND status IN ('queued','running') ORDER BY connection_id, started_at, id",
        )
        .map_err(sqlite_error)?;
    let rows = statement
        .query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))
        .map_err(sqlite_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sqlite_error)?;
    drop(statement);
    let mut seen = BTreeSet::new();
    let now: String = transaction
        .query_row("SELECT strftime('%Y-%m-%d %H:%M:%f','now')", [], |row| {
            row.get(0)
        })
        .map_err(sqlite_error)?;
    for (id, connection_id) in rows {
        if !seen.insert(connection_id) {
            transaction
                .execute(
                    "UPDATE ledger_banksyncrun SET status='failed', error=?1, finished_at=?2 WHERE id=?3",
                    params!["Ejecución activa duplicada cerrada durante la migración.", now, id],
                )
                .map_err(sqlite_error)?;
        }
    }
    Ok(())
}

fn insert_initial_data(transaction: &Transaction<'_>, initial: &InitialData) -> Result<(), String> {
    for (app, model) in &initial.content_types {
        transaction
            .execute(
                "INSERT INTO django_content_type(app_label, model) SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM django_content_type WHERE app_label=?1 AND model=?2)",
                params![app, model],
            )
            .map_err(sqlite_error)?;
    }
    for (app, model, codename, name) in &initial.permissions {
        transaction
            .execute(
                "INSERT INTO auth_permission(content_type_id, codename, name) SELECT ct.id, ?3, ?4 FROM django_content_type ct WHERE ct.app_label=?1 AND ct.model=?2 AND NOT EXISTS (SELECT 1 FROM auth_permission WHERE content_type_id=ct.id AND codename=?3)",
                params![app, model, codename, name],
            )
            .map_err(sqlite_error)?;
    }
    Ok(())
}

fn record_migration(
    transaction: &Transaction<'_>,
    (app, name): &MigrationKey,
) -> Result<(), String> {
    transaction
        .execute(
            "INSERT INTO django_migrations(app,name,applied) VALUES (?1,?2,strftime('%Y-%m-%d %H:%M:%f','now'))",
            params![app, name],
        )
        .map_err(sqlite_error)?;
    Ok(())
}

fn ensure_migration_recorder(tx: &Connection) -> Result<(), String> {
    let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='django_migrations')", [], |row| row.get(0)).map_err(sqlite_error)?;
    if exists {
        Ok(())
    } else {
        Err("La base contiene objetos pero carece de django_migrations; no se puede inferir su estado.".into())
    }
}

fn validate_catalog(
    history: &History,
    initial: &InitialData,
    framework: &FrameworkCatalog,
) -> Result<(), String> {
    let nodes = framework
        .graph
        .iter()
        .map(|n| ((n.app.clone(), n.name.clone()), n))
        .collect::<BTreeMap<_, _>>();
    let plan = framework.plan.iter().cloned().collect::<BTreeSet<_>>();
    if nodes.len() != framework.graph.len()
        || plan.len() != framework.plan.len()
        || plan != nodes.keys().cloned().collect()
    {
        return Err(
            "El catálogo del grafo Django contiene migraciones duplicadas o incompletas.".into(),
        );
    }
    let mut seen = BTreeSet::new();
    for key in &framework.plan {
        let node = nodes.get(key).unwrap();
        if node
            .dependencies
            .iter()
            .any(|dependency| !seen.contains(dependency))
        {
            return Err(format!(
                "El plan Django no respeta las dependencias de {}.{}.",
                key.0, key.1
            ));
        }
        seen.insert(key.clone());
    }
    if initial.migrations.iter().cloned().collect::<BTreeSet<_>>() != plan {
        return Err("El historial inicial y el grafo Django no coinciden.".into());
    }
    let ledger = history
        .versions
        .iter()
        .map(|v| ("ledger".into(), v.migration.clone()))
        .collect::<Vec<MigrationKey>>();
    if ledger.len() != TARGET_VERSION
        || framework
            .plan
            .iter()
            .filter(|key| key.0 == "ledger")
            .cloned()
            .collect::<Vec<_>>()
            != ledger
    {
        return Err(format!(
            "El grafo Django y el catálogo ledger 0001–{TARGET_VERSION:04} no coinciden."
        ));
    }
    for (app, versions) in &framework.apps {
        if versions
            .first()
            .is_none_or(|v| v.version != 0 || v.migration.is_some() || !v.objects.is_empty())
        {
            return Err(format!("Snapshot vacío inválido para {app}."));
        }
        let expected = framework
            .plan
            .iter()
            .filter(|key| &key.0 == app)
            .cloned()
            .collect::<Vec<_>>();
        let snapshots = versions
            .iter()
            .skip(1)
            .enumerate()
            .map(|(i, v)| {
                (
                    app.clone(),
                    v.migration.clone().unwrap_or_default(),
                    v.version == i + 1,
                )
            })
            .collect::<Vec<_>>();
        if expected
            != snapshots
                .iter()
                .map(|(app, name, _)| (app.clone(), name.clone()))
                .collect::<Vec<_>>()
            || snapshots.iter().any(|(_, _, consecutive)| !consecutive)
        {
            return Err(format!("Grafo y snapshots de {app} no coinciden."));
        }
    }
    if !framework.proxies.is_empty() {
        return Err("El catálogo proxy no coincide con los modelos proxy de Django 5.2.15.".into());
    }
    Ok(())
}

fn read_applied_migrations(
    tx: &Connection,
    framework: &FrameworkCatalog,
) -> Result<BTreeSet<MigrationKey>, String> {
    let nodes = framework
        .graph
        .iter()
        .map(|n| ((n.app.clone(), n.name.clone()), n))
        .collect::<BTreeMap<_, _>>();
    let mut statement = tx
        .prepare("SELECT app,name FROM django_migrations ORDER BY id")
        .map_err(sqlite_error)?;
    let rows = statement
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(sqlite_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sqlite_error)?;
    let mut applied = BTreeSet::new();
    let mut repeated_bank_sync_status = false;
    for key in rows {
        let node = nodes
            .get(&key)
            .ok_or_else(|| format!("Migración desconocida/no soportada: {}.{}.", key.0, key.1))?;
        if node.dependencies.iter().any(|dep| !applied.contains(dep)) {
            return Err(format!(
                "Historial imposible: {}.{} precede a una dependencia.",
                key.0, key.1
            ));
        }
        if !applied.insert(key.clone()) {
            // Historical installations can have two receipts for this one migration.
            if key.0 == "ledger"
                && key.1 == "0006_bankconnection_sync_status"
                && !repeated_bank_sync_status
            {
                repeated_bank_sync_status = true;
                continue;
            }
            return Err(format!("Migración duplicada: {}.{}.", key.0, key.1));
        }
    }
    Ok(applied)
}

fn ledger_version(applied: &BTreeSet<MigrationKey>, history: &History) -> Result<usize, String> {
    let mut version = 0;
    for (i, entry) in history.versions.iter().enumerate() {
        let key = ("ledger".to_string(), entry.migration.clone());
        if applied.contains(&key) {
            version += 1;
        } else if history.versions[i + 1..]
            .iter()
            .any(|v| applied.contains(&("ledger".into(), v.migration.clone())))
        {
            return Err(format!(
                "Historial ledger con huecos antes de {}.",
                entry.migration
            ));
        }
    }
    Ok(version)
}

fn framework_app_versions(
    framework: &FrameworkCatalog,
    applied: &BTreeSet<MigrationKey>,
) -> Result<BTreeMap<String, usize>, String> {
    let mut result = BTreeMap::new();
    for (app, versions) in &framework.apps {
        let mut count = 0;
        for version in versions.iter().skip(1) {
            let key = (app.clone(), version.migration.clone().unwrap());
            if applied.contains(&key) {
                count += 1;
            } else if versions.iter().skip(version.version + 1).any(|later| {
                later
                    .migration
                    .as_ref()
                    .is_some_and(|n| applied.contains(&(app.clone(), n.clone())))
            }) {
                return Err(format!("Historial con huecos en {app}."));
            }
        }
        result.insert(app.clone(), count);
    }
    Ok(result)
}

fn validate_current_schema(
    connection: &Connection,
    ledger_version: usize,
    applied: &BTreeSet<MigrationKey>,
    history: &History,
    framework: &FrameworkCatalog,
    latest: &LatestSchema,
) -> Result<(), String> {
    for (name, ddl) in [
        ("cents_preferences", cents_storage::schema::PREFERENCES),
        ("cents_write_receipt", cents_storage::schema::WRITE_RECEIPT),
        ("cents_passkeys", cents_storage::schema::PASSKEYS),
        (
            "cents_csv_category_choice",
            cents_storage::schema::CSV_CHOICES,
        ),
    ] {
        let sql: Option<String> = connection
            .query_row(
                "SELECT sql FROM sqlite_schema WHERE name=?1 COLLATE NOCASE",
                [name],
                |r| r.get(0),
            )
            .optional()
            .map_err(sqlite_error)?;
        if let Some(sql) = sql
            && normalize_sql(&sql) != normalize_sql(&ddl.replacen("IF NOT EXISTS ", "", 1))
        {
            return Err(format!(
                "La estructura de {name} está incompleta o es incompatible."
            ));
        }
    }

    let mut expected = Vec::new();
    let (name, sql) = latest
        .tables
        .iter()
        .find(|(n, _)| n == "django_migrations")
        .ok_or_else(|| "El snapshot no contiene django_migrations.".to_string())?;
    expected.push(("table".into(), name.clone(), name.clone(), sql.clone()));
    expected.extend(
        latest
            .indexes
            .iter()
            .filter(|(_, sql)| {
                normalize_sql(sql)
                    .replace('"', "")
                    .contains(" on django_migrations")
            })
            .map(|(name, sql)| {
                (
                    "index".into(),
                    name.clone(),
                    "django_migrations".into(),
                    sql.clone(),
                )
            }),
    );
    if ledger_version > 0 {
        expected.extend(history.versions[ledger_version - 1].objects.iter().cloned());
    }
    let versions = framework_app_versions(framework, applied)?;
    for (app, snapshots) in &framework.apps {
        expected.extend(snapshots[versions[app]].objects.iter().cloned());
    }

    let expected = object_map(&expected);
    let mut stmt = connection.prepare(
        "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('table','index','trigger') AND
         (tbl_name LIKE 'ledger!_%' ESCAPE '!' OR tbl_name LIKE 'auth!_%' ESCAPE '!' OR tbl_name IN ('django_migrations','django_content_type','django_admin_log','django_session')) ORDER BY type,name"
    ).map_err(sqlite_error)?;
    let actual = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })
        .map_err(sqlite_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sqlite_error)?;
    let actual = object_map(&actual);
    let incompatible_schema = || {
        format!(
            "El esquema SQLite no corresponde al historial aplicado (ledger {ledger_version:04})."
        )
    };
    for (name, (kind, table, sql)) in &expected {
        let (actual_kind, actual_table, actual_sql) = actual
            .get(name)
            .ok_or_else(|| format!("Falta {name} en el esquema SQLite de la copia."))?;
        if actual_kind != kind
            || actual_table != table
            || normalize_sql(actual_sql) != normalize_sql(sql)
        {
            return Err(format!(
                "La definición de {name} no corresponde al historial aplicado."
            ));
        }
    }
    let remaining = framework.plan.len() - applied.len();
    if remaining == 0 {
        native::verify(connection)?;
    }
    let only_data_migration_remains = remaining == 1
        && ledger_version + 1 == TARGET_VERSION
        && history.versions[ledger_version - 1].objects == history.versions[ledger_version].objects;
    for (name, (kind, table, _)) in &actual {
        if expected.contains_key(name)
            || (remaining == 0 && kind == "index" && native::indexes().any(|i| i.name == name))
        {
            continue;
        }
        // A pending schema migration can rebuild the table and drop a local index.
        if (remaining > 0 && !only_data_migration_remains)
            || kind != "index"
            || !connection
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM pragma_index_list(?2)
                       WHERE name=?1 AND origin='c' AND [unique]=0 AND partial=0
                         AND NOT EXISTS(SELECT 1 FROM pragma_index_xinfo(?1)
                           WHERE key=1 AND (cid<0 OR upper(coll) NOT IN ('BINARY','NOCASE','RTRIM'))))",
                    params![name, table],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(sqlite_error)?
        {
            return Err(incompatible_schema());
        }
    }
    Ok(())
}

fn ensure_integrity(connection: &Connection, pragma: &str) -> Result<(), String> {
    let check: String = connection
        .query_row(pragma, [], |row| row.get(0))
        .map_err(sqlite_error)?;
    if check != "ok" {
        return Err(format!("Integridad SQLite inválida: {check}"));
    }
    let mut statement = connection
        .prepare("PRAGMA foreign_key_check")
        .map_err(sqlite_error)?;
    if statement.exists([]).map_err(sqlite_error)? {
        return Err("La base contiene referencias foráneas inválidas.".into());
    }
    Ok(())
}

fn column_names(connection: &Connection, table: &str) -> Result<Vec<String>, String> {
    let mut statement = connection
        .prepare(&format!("PRAGMA table_info({})", quote_identifier(table)))
        .map_err(sqlite_error)?;
    statement
        .query_map([], |row| row.get(1))
        .map_err(sqlite_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sqlite_error)
}

fn object_map(objects: &[SchemaObject]) -> BTreeMap<String, (String, String, String)> {
    objects
        .iter()
        .map(|(kind, name, table, sql)| (name.clone(), (kind.clone(), table.clone(), sql.clone())))
        .collect()
}

fn normalize_sql(mut sql: &str) -> String {
    let mut tokens = Vec::new();
    loop {
        sql = sql.trim_start_matches(|c: char| c.is_ascii_whitespace());
        let Some(&first) = sql.as_bytes().first() else {
            return tokens.join(" ");
        };
        let word =
            |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$' | 128..=255);
        let bytes = sql.as_bytes();
        let length = if matches!(first, b'\'' | b'"' | b'`' | b'[') {
            let close = if first == b'[' { b']' } else { first };
            let mut end = 1;
            while let Some(&byte) = bytes.get(end) {
                end += 1;
                if byte == close {
                    if first == b'[' || bytes.get(end) != Some(&close) {
                        break;
                    }
                    end += 1;
                }
            }
            end
        } else if word(first) {
            bytes
                .iter()
                .position(|byte| !word(*byte))
                .unwrap_or(bytes.len())
        } else {
            ["->>", "->", "||", "==", "!=", "<>", "<=", ">=", "<<", ">>"]
                .iter()
                .find(|operator| sql.starts_with(**operator))
                .map_or(1, |operator| operator.len())
        };
        let token = &sql[..length];
        tokens.push(match first {
            b'\'' => token.to_owned(),
            b'"' | b'`' | b'[' if token.len() > 1 => {
                let identifier = &token[1..token.len() - 1];
                let identifier = match first {
                    b'"' => identifier.replace("\"\"", "\""),
                    b'`' => identifier.replace("``", "`"),
                    _ => identifier.to_owned(),
                };
                canonical_identifier(&identifier)
            }
            _ => token.to_ascii_lowercase(),
        });
        sql = &sql[length..];
    }
}

fn canonical_identifier(identifier: &str) -> String {
    let mut bytes = identifier.bytes();
    if identifier.len() <= 255
        && bytes.next().is_some_and(|byte| byte.is_ascii_alphabetic() || byte == b'_')
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        && !identifier.eq_ignore_ascii_case("true")
        && !identifier.eq_ignore_ascii_case("false")
        // SQLite checks exactly this byte slice and does not require a terminator.
        && unsafe {
            rusqlite::ffi::sqlite3_keyword_check(identifier.as_ptr().cast(), identifier.len() as i32)
        } == 0
    {
        identifier.to_ascii_lowercase()
    } else {
        quote_identifier(&identifier.to_ascii_lowercase())
    }
}

fn quote_identifier(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

fn sqlite_error(error: rusqlite::Error) -> String {
    error.to_string()
}

#[cfg(test)]
mod tests;
