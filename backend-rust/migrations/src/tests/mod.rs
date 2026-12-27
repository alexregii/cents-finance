use super::*;
use std::fs;
use std::path::PathBuf;

struct TempDb(PathBuf);

impl Drop for TempDb {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(self.0.parent().unwrap());
    }
}

fn temp_db() -> TempDb {
    let id = u128::from_ne_bytes(cents_storage::random().unwrap());
    let dir = env::temp_dir().join(format!("ledger-migrations-{id:x}"));
    fs::create_dir(&dir).unwrap();
    TempDb(dir.join("db.sqlite3"))
}

fn schema_signature(path: &Path) -> BTreeMap<(String, String), String> {
    let connection = cents_storage::open(path).unwrap();
    let mut statement = connection.prepare(
        "SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','index') AND sql IS NOT NULL AND name NOT GLOB 'sqlite_*'",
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
        .chain(native::indexes().map(|index| {
            (
                ("index".into(), index.name.into()),
                normalize_sql(&index.sql()),
            )
        }))
        .collect()
}

#[test]
fn a_new_database_uses_django_sqlite_defaults_and_restores_caller_pragmas() {
    let TempDb(ref path) = temp_db();
    let mut connection = cents_storage::open(path).unwrap();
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

    let TempDb(ref custom_path) = temp_db();
    let mut custom_connection = cents_storage::open(custom_path).unwrap();
    let custom_policy = ConnectionPolicy::from_values(Some("delete"), Some("normal"));
    configure_new_database(&custom_connection, &custom_policy).unwrap();
    assert_eq!(
        custom_connection
            .query_row("PRAGMA synchronous", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        1
    );
    let mode: String = custom_connection
        .query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))
        .unwrap();
    assert_eq!(mode, "wal");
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
}

#[test]
fn failed_begin_and_success_restore_foreign_key_pragma() {
    let TempDb(ref path) = temp_db();
    let mut connection = cents_storage::open(path).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
    connection
        .execute_batch("PRAGMA busy_timeout=4321; BEGIN IMMEDIATE")
        .unwrap();
    // An empty database fails during preparation, before attempting the nested BEGIN.
    assert!(migrate(&mut connection).is_err());
    assert_eq!(pragma_i64(&connection, "busy_timeout").unwrap(), 4321);
    connection
        .execute_batch("CREATE TABLE occupied(id)")
        .unwrap();
    let error = migrate(&mut connection).unwrap_err();
    assert!(
        error.contains("cannot start a transaction within a transaction"),
        "{error}"
    );
    assert_eq!(pragma_i64(&connection, "busy_timeout").unwrap(), 4321);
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
    for version in 1..=TARGET_VERSION {
        let TempDb(ref path) = temp_db();
        snapshot_database(path, version);
        let mut connection = cents_storage::open(path).unwrap();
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
            schema_signature(path),
            expected,
            "ledger version {version:04}"
        );
    }
}

#[test]
fn user_tables_require_migration_history_even_when_named_sqlitex() {
    for name in ["sqliteX", "ordinary"] {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(&format!("CREATE TABLE {name}(id)"))
            .unwrap();
        let error = migrate(&mut db).unwrap_err();
        assert!(error.contains("carece de django_migrations"), "{error}");
        let only_table: String = db
            .query_row(
                "SELECT group_concat(name) FROM sqlite_master WHERE type='table'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(only_table, name);
    }
}

#[test]
fn django_prefixes_require_a_literal_underscore() {
    let TempDb(ref path) = temp_db();
    let mut db = cents_storage::open(path).unwrap();
    assert_eq!(migrate(&mut db).unwrap(), MigrationOutcome::Initialized);
    for name in [
        "author",
        "ledgerX",
        "writer",
        "auth_extra",
        "ledger_extra",
        "AUTH_extra",
    ] {
        db.execute_batch(&format!("CREATE TABLE {name}(id)"))
            .unwrap();
        let outcome = migrate(&mut db);
        if name.contains('_') {
            assert!(outcome.unwrap_err().contains("esquema SQLite"));
        } else {
            assert_eq!(outcome.unwrap(), MigrationOutcome::AlreadyCurrent);
        }
        db.execute_batch(&format!("DROP TABLE {name}")).unwrap();
    }
}

#[test]
fn rebuild_preserves_deleted_transaction_ids_with_or_without_surviving_rows() {
    for keep in [0, 1] {
        let TempDb(ref path) = temp_db();
        snapshot_database(path, 21);
        let mut db = cents_storage::open(path).unwrap();
        db.execute_batch(
            "INSERT INTO ledger_account VALUES(1,'Test','checking',0,1,'#112233','2026-01-01');
             INSERT INTO ledger_transaction(kind,amount,date,description,notes,fingerprint,archived,created_at,updated_at,account_id,source)
             SELECT 'expense',42,'2026-01-01','Test','',column1,0,'2026-01-01','2026-01-01',1,'manual'
             FROM (VALUES ('a'), ('b'));"
        ).unwrap();
        db.execute("DELETE FROM ledger_transaction WHERE id > ?1", [keep])
            .unwrap();
        assert_eq!(
            migrate(&mut db).unwrap(),
            MigrationOutcome::Migrated {
                from: 21,
                to: TARGET_VERSION
            }
        );
        let preserved: i64 = db.query_row(
            "SELECT count(*) FROM ledger_transaction WHERE id=1 AND amount=42 AND allocation_revision=0",
            [], |r| r.get(0)
        ).unwrap();
        assert_eq!(preserved, keep);
        db.execute(
            "INSERT INTO ledger_transaction(kind,amount,date,description,notes,fingerprint,archived,created_at,updated_at,account_id,source,allocation_revision)
             VALUES('expense',10,'2026-01-02','Test','','c',0,'2026-01-02','2026-01-02',1,'manual',0)",
            []
        ).unwrap();
        assert_eq!(db.last_insert_rowid(), 3);
    }
}

#[test]
fn migration_receipts_are_appended_once_and_in_order() {
    let framework: FrameworkCatalog = serde_json::from_str(FRAMEWORK).unwrap();
    for upgrade in [false, true] {
        let TempDb(ref path) = temp_db();
        let mut expected = framework.plan.clone();
        if upgrade {
            snapshot_database(path, 26);
            let last = expected.remove(
                expected
                    .iter()
                    .position(|key| key.1.starts_with("0027_"))
                    .unwrap(),
            );
            expected.push(last);
        }
        let mut db = cents_storage::open(path).unwrap();
        if upgrade {
            db.execute_batch("CREATE TEMP TRIGGER reject_receipt BEFORE INSERT ON django_migrations BEGIN SELECT RAISE(ABORT, 'receipt rejected'); END").unwrap();
            assert!(migrate(&mut db).unwrap_err().contains("receipt rejected"));
            db.execute_batch("DROP TRIGGER reject_receipt").unwrap();
        }
        migrate(&mut db).unwrap();
        let receipts = db
            .prepare("SELECT app,name FROM django_migrations ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<MigrationKey>, _>>()
            .unwrap();
        assert_eq!(receipts, expected);
        if upgrade {
            let unchanged: i64 = db
                .query_row(
                    "SELECT count(*) FROM django_migrations WHERE applied='2026-01-01 00:00:00'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(unchanged, 44);
        }
    }
}

fn add_category(
    db: &Connection,
    name: &str,
    kind: &str,
    parent: Option<i64>,
    active: bool,
) -> rusqlite::Result<i64> {
    db.prepare("INSERT INTO ledger_category(name,kind,parent_id,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
        VALUES(?1,?2,?3,'','',?4,0,0,0)")?.insert(params![name,kind,parent,active])
}

#[test]
fn active_identity_and_null_defaults_are_unique_and_reversible_without_replaying_data() {
    let TempDb(ref path) = temp_db();
    snapshot_database(path, TARGET_VERSION);
    let mut db = cents_storage::open(path).unwrap();
    let before = schema_signature(path);
    assert_eq!(verify_snapshot(&db), Ok(39));
    migrate(&mut db).unwrap();
    let id = add_category(&db, "Óptica", "expense", None, true).unwrap();
    let other = add_category(&db, "Optica", "expense", None, true).unwrap();
    add_category(&db, "Óptica", "income", None, true).unwrap();
    for variant in ["Óptica", "óptica", "O\u{301}ptica", "  ÓPTICA "] {
        assert_eq!(
            add_category(&db, variant, "expense", None, true)
                .unwrap_err()
                .sqlite_error()
                .unwrap()
                .extended_code,
            rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
        );
    }
    let off = add_category(&db, "Óptica", "expense", None, false).unwrap();
    assert!(
        db.execute("UPDATE ledger_category SET active=1 WHERE id=?1", [off])
            .is_err()
    );
    let child = add_category(&db, "Gafas   de sol", "expense", Some(id), true).unwrap();
    assert!(add_category(&db, "Gafas de sol", "expense", Some(id), true).is_err());
    add_category(&db, "Gafas de sol", "expense", Some(other), true).unwrap();
    assert!(
        db.execute(
            "UPDATE ledger_category SET parent_id=?1 WHERE id=?2",
            [other, child]
        )
        .is_err()
    );
    assert!(
        db.execute(
            "UPDATE ledger_category SET name='óptica' WHERE id=?1",
            [other]
        )
        .is_err()
    );
    for sql in [
        "INSERT INTO ledger_dashboardpreferences(widget_order,hidden_widgets,density,content_mode,last_snapshot_month,created_at,updated_at) VALUES('[]','[]','normal','summary','',datetime('now'),datetime('now'))",
        "INSERT INTO ledger_monthlydashboardsnapshot(month,payload,captured_at) VALUES('2026-01','{}',datetime('now'))",
    ] {
        db.execute(sql, []).unwrap();
        assert_eq!(
            db.execute(sql, [])
                .unwrap_err()
                .sqlite_error()
                .unwrap()
                .extended_code,
            rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
        );
    }
    let changes = db.total_changes();
    migrate(&mut db).unwrap();
    drop_native_indexes(&mut db).unwrap();
    assert_eq!(schema_signature(path), before);
    assert_eq!(changes, db.total_changes());
    assert_eq!(
        db.query_row(
            "SELECT name,parent_id FROM ledger_category WHERE id=?1",
            [child],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        )
        .unwrap(),
        ("Gafas   de sol".into(), id)
    );
    drop_native_indexes(&mut db).unwrap();
    migrate(&mut db).unwrap();
    assert_eq!(schema_signature(path), reference_schema_signature());
}

#[test]
fn bank_activity_index_preserves_older_backups_and_rejects_mismatched_definitions() {
    let TempDb(ref path) = temp_db();
    let mut db = cents_storage::open(path).unwrap();
    migrate(&mut db).unwrap();
    db.execute("DROP INDEX cents_v1_bank_activity", []).unwrap();
    let previous = schema_signature(path);
    assert_eq!(verify_snapshot(&db), Ok(39));
    assert_eq!(schema_signature(path), previous);
    migrate(&mut db).unwrap();
    let mut current = schema_signature(path);
    assert_eq!(
        current.remove(&("index".into(), "cents_v1_bank_activity".into())),
        Some(normalize_sql(
            "CREATE INDEX cents_v1_bank_activity ON ledger_banktransaction(bank_account_id,booking_date,status)"
        ))
    );
    assert_eq!(current, previous);
    db.execute_batch("DROP INDEX cents_v1_bank_activity; CREATE INDEX cents_v1_bank_activity ON ledger_banktransaction(created_at)").unwrap();
    assert!(verify_snapshot(&db).is_err());
    assert!(migrate(&mut db).is_err());
    assert!(drop_native_indexes(&mut db).is_err());
}

#[test]
fn legacy_collisions_survive_until_resolved_and_renamed_indexes_do_not_override_the_catalog() {
    let TempDb(ref path) = temp_db();
    snapshot_database(path, TARGET_VERSION);
    let mut db = cents_storage::open(path).unwrap();
    let one = add_category(&db, "Comida", "expense", None, true).unwrap();
    let two = add_category(&db, " COMIDA ", "expense", None, true).unwrap();
    db.execute_batch("INSERT INTO ledger_monthlydashboardsnapshot(month,payload,captured_at) VALUES('2026-01','{}',datetime('now')),('2026-01','{}',datetime('now'))").unwrap();
    assert_eq!(
        inventory(&db).unwrap(),
        Collisions {
            category_paths: 1,
            shared_months: 1,
            ..Default::default()
        }
    );
    let changes = db.total_changes();
    migrate(&mut db).unwrap();
    assert_eq!(changes, db.total_changes());
    assert_eq!(
        cents_storage::category::matches(&db, "expense", None, "comida")
            .unwrap()
            .active,
        [one, two]
    );
    assert_eq!(verify_snapshot(&db), Ok(39));
    db.execute("UPDATE ledger_category SET name='Cenas' WHERE id=?1", [two])
        .unwrap();
    migrate(&mut db).unwrap();
    assert!(add_category(&db, "Comida", "expense", None, true).is_err());
    db.execute_batch("DROP INDEX cents_v1_account_balance; CREATE INDEX cents_v1_account_balance ON ledger_transaction(date)").unwrap();
    assert!(verify_snapshot(&db).is_err());
    assert!(migrate(&mut db).is_err());
    assert!(drop_native_indexes(&mut db).is_err());
    assert!(schema_signature(path).contains_key(&("index".into(), "cents_v1_active_root".into())));
}
