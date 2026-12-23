use super::*;
use std::fs;
use std::sync::atomic::{AtomicU64, Ordering};
static NEXT: AtomicU64 = AtomicU64::new(0);
fn temp_db(label: &str) -> std::path::PathBuf {
    loop {
        let dir = std::env::temp_dir().join(format!(
            "ledger-rust-migrations-{label}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        match fs::create_dir(&dir) {
            Ok(()) => return dir.join("db.sqlite3"),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => panic!("Cannot create migration fixture: {error}"),
        }
    }
}

fn schema_signature(path: &Path) -> BTreeMap<(String, String), String> {
    let connection = cents_storage::open(path).unwrap();
    let mut statement = connection.prepare(
        "SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','index') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'",
    ).unwrap();
    statement
        .query_map([], |row| {
            Ok((
                (row.get(0)?, row.get(1)?),
                normalize_sql(&row.get::<_, String>(2)?),
            ))
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

fn reference_schema_signature() -> BTreeMap<(String, String), String> {
    let latest: LatestSchema = serde_json::from_str(LATEST_SCHEMA).unwrap();
    latest
        .tables
        .iter()
        .map(|(name, sql)| (("table".into(), name.clone()), normalize_sql(sql)))
        .chain(
            latest
                .indexes
                .iter()
                .map(|(name, sql)| (("index".into(), name.clone()), normalize_sql(sql))),
        )
        .collect()
}

#[test]
fn a_new_database_uses_django_sqlite_defaults_and_restores_caller_pragmas() {
    let path = temp_db("connection-policy");
    let mut connection = cents_storage::open(&path).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
    connection
        .pragma_update(None, "busy_timeout", 4321)
        .unwrap();
    connection
        .execute_batch("PRAGMA synchronous=NORMAL")
        .unwrap();
    let defaults = ConnectionPolicy::from_values(None, None);
    assert_eq!(
        defaults,
        ConnectionPolicy {
            journal_mode: "WAL",
            synchronous: "FULL"
        }
    );
    let policy = ConnectionPolicy::from_env();
    assert_eq!(
        migrate(&mut connection).unwrap(),
        MigrationOutcome::Initialized
    );
    assert_eq!(
        connection
            .query_row("PRAGMA journal_mode", [], |row| row.get::<_, String>(0))
            .unwrap()
            .to_ascii_lowercase(),
        policy.journal_mode.to_ascii_lowercase()
    );
    assert_eq!(
        connection
            .query_row("PRAGMA foreign_keys", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        connection
            .query_row("PRAGMA busy_timeout", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        4321
    );
    assert_eq!(
        connection
            .query_row("PRAGMA synchronous", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        ConnectionPolicy::from_values(Some("delete"), Some("normal")),
        ConnectionPolicy {
            journal_mode: "DELETE",
            synchronous: "NORMAL"
        }
    );
    assert_eq!(
        ConnectionPolicy::from_values(Some("bogus"), Some("bogus")),
        ConnectionPolicy {
            journal_mode: "WAL",
            synchronous: "FULL"
        }
    );
    drop(connection);
    let _ = fs::remove_dir_all(path.parent().unwrap());

    let custom_path = temp_db("connection-policy-custom");
    let mut custom_connection = cents_storage::open(&custom_path).unwrap();
    let custom_policy = ConnectionPolicy::from_values(Some("delete"), Some("normal"));
    configure_new_database(&custom_connection, &custom_policy).unwrap();
    assert_eq!(
        custom_connection
            .query_row("PRAGMA synchronous", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        migrate_with_policy(&mut custom_connection, &custom_policy).unwrap(),
        MigrationOutcome::Initialized
    );
    assert_eq!(
        custom_connection
            .query_row("PRAGMA journal_mode", [], |row| row.get::<_, String>(0))
            .unwrap()
            .to_ascii_lowercase(),
        "delete"
    );
    drop(custom_connection);
    let _ = fs::remove_dir_all(custom_path.parent().unwrap());
}

#[test]
fn failed_begin_and_success_restore_foreign_key_pragma() {
    let path = temp_db("begin-failure");
    let mut connection = cents_storage::open(&path).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
    connection.execute_batch("BEGIN IMMEDIATE").unwrap();
    assert!(migrate(&mut connection).is_err());
    assert_eq!(
        connection
            .query_row("PRAGMA foreign_keys", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    connection.execute_batch("ROLLBACK").unwrap();
    assert_eq!(
        migrate(&mut connection).unwrap(),
        MigrationOutcome::Initialized
    );
    assert_eq!(
        connection
            .query_row("PRAGMA foreign_keys", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    drop(connection);
    let _ = fs::remove_dir_all(path.parent().unwrap());
}

fn snapshot_database(path: &Path, version: usize) {
    let history: History = serde_json::from_str(HISTORY).unwrap();
    let latest: LatestSchema = serde_json::from_str(LATEST_SCHEMA).unwrap();
    let initial: InitialData = serde_json::from_str(INITIAL_DATA).unwrap();
    let framework: FrameworkCatalog = serde_json::from_str(FRAMEWORK).unwrap();
    let mut connection = cents_storage::open(path).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "OFF")
        .unwrap();
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .unwrap();
    for (name, sql) in &latest.tables {
        if !name.starts_with("ledger_") {
            transaction.execute_batch(sql).unwrap();
        }
    }
    for object in &history.versions[version - 1].objects {
        if object.0 == "table" {
            transaction.execute_batch(&object.3).unwrap();
        }
    }
    for (_name, sql) in &latest.indexes {
        if !normalize_sql(sql).replace('"', "").contains(" on ledger_") {
            transaction.execute_batch(sql).unwrap();
        }
    }
    for object in &history.versions[version - 1].objects {
        if object.0 == "index" {
            transaction.execute_batch(&object.3).unwrap();
        }
    }
    insert_initial_data(&transaction, &initial).unwrap();
    for (app, name) in &framework.plan {
        if app != "ledger"
            || history.versions[..version]
                .iter()
                .any(|entry| &entry.migration == name)
        {
            transaction.execute(
                "INSERT INTO django_migrations(app,name,applied) VALUES (?1,?2,'2026-01-01 00:00:00')",
                params![app, name],
            ).unwrap();
        }
    }
    transaction.commit().unwrap();
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
}
#[test]
fn each_supported_ledger_version_migrates_to_the_latest_django_schema() {
    let expected = reference_schema_signature();
    for version in (1..=TARGET_VERSION).filter(|version| ![13, 24].contains(version)) {
        let path = temp_db(&format!("v{version}"));
        snapshot_database(&path, version);
        let mut connection = cents_storage::open(&path).unwrap();
        let result = migrate(&mut connection).unwrap();
        if version == TARGET_VERSION {
            assert_eq!(result, MigrationOutcome::AlreadyCurrent);
        } else {
            assert_eq!(
                result,
                MigrationOutcome::Migrated {
                    from: version,
                    to: TARGET_VERSION
                }
            );
        }
        drop(connection);
        assert_eq!(
            schema_signature(&path),
            expected,
            "ledger version {version:04}"
        );
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }
}
