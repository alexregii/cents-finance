use portable_rust::{PortableExportConfig, import_portable_file, write_portable_file};
use rusqlite::{Connection, types::ValueRef};
use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Barrier};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

fn zip_entries(path: &Path) -> Vec<(String, Vec<u8>)> {
    let mut archive = ZipArchive::new(File::open(path).unwrap()).unwrap();
    (0..archive.len())
        .map(|index| {
            let mut entry = archive.by_index(index).unwrap();
            let mut bytes = Vec::new();
            entry.read_to_end(&mut bytes).unwrap();
            (entry.name().unwrap().into_owned(), bytes)
        })
        .collect()
}

fn versioned_fixture(version: u8) -> Value {
    let ref_id = |kind: &str, id: i64| {
        if version < 6 {
            json!(id)
        } else {
            json!(format!("{kind}:{id}"))
        }
    };
    let account1 = ref_id("account", 1);
    let account2 = ref_id("account", 2);
    let food = ref_id("category", 1);
    let income = ref_id("category", 2);
    let tag = ref_id("tag", 1);
    let objective_id = json!("savings_objective:1");
    let refund_id = ref_id("transaction", 2);
    let expense_id = ref_id("transaction", 1);
    let transfer_out_id = ref_id("transaction", 3);
    let transfer_in_id = ref_id("transaction", 4);
    let expense = json!({
        "id": expense_id,
        "account": account1,
        "kind": "expense",
        "amount": "100.00",
        "date": "2026-11-05",
        "description": "Fixture expense",
        "category": food,
        "tags": [tag],
        "notes": "portable fixture",
        "source": "manual",
        "archived": false
    });
    let mut categories = vec![
        json!({"id": food,"name":"Food","kind":"expense","parent":null,"color":"#123456","active":true,"exclude_from_analytics":false}),
        json!({"id": income,"name":"Income","kind":"income","parent":null,"color":"#654321","active":true,"exclude_from_analytics":false}),
    ];
    let mut transactions = vec![
        expense,
        json!({"id":refund_id,"account":account1,"kind":"income","amount":"10.00","date":"2026-11-06","description":"Fixture refund","category":income,"refund_for":expense_id,"tags":[]}),
        json!({"id":transfer_out_id,"account":account1,"kind":"transfer_out","amount":"25.00","date":"2026-11-09","description":"Transfer out","transfer_group":"7f2a0aee-7073-4fdb-bd11-d86b52b098d1","tags":[]}),
        json!({"id":transfer_in_id,"account":account2,"kind":"transfer_in","amount":"25.00","date":"2026-11-09","description":"Transfer in","transfer_group":"7f2a0aee-7073-4fdb-bd11-d86b52b098d1","tags":[]}),
    ];
    let mut document = json!({
        "format":"miscuentas-portable",
        "version":version,
        "accounts":[
            {"id":account1,"name":"Fixture checking","kind":"checking","opening_balance":"1000.25","color":"#123456","active":true,"created_at":"2026-01-01T00:00:00+00:00"},
            {"id":account2,"name":"Fixture savings","kind":"savings","opening_balance":"-20.50","color":"#3478F6","active":true,"created_at":"2026-01-02T00:00:00+00:00"}
        ],
        "tags":[{"id":tag,"name":"fixture-tag"}],
        "reconciliation_snapshots":[{"account":account1,"date":"2026-11-30","statement_balance":"-12.25","ledger_balance":"-12.25","difference":"0.00","status":"reconciled"}],
        "monthly_closes":[{"month":"2026-11-01","basis":"all","version":1,"status_at_close":"clean","source_digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","idempotency_key":"00000000-0000-4000-8000-000000000008","request_digest":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","report":{"synthetic":true},"accounts":[],"issues":[],"declarations":[],"correction_reason":"fixture","created_at":"2026-12-01T12:30:45+00:00"}]
    });
    if version >= 3 {
        document["legacy_savings_goal"] =
            json!({"percentage":"20.00","minimum":"10.00","active":true});
        document["savings_objectives"] = json!([{"name":"Fixture reserve","target_amount":"160.00","target_date":"2027-01-05","priority":1,"assigned_amount":"30.00","archived":false}]);
    }
    if version >= 4 {
        categories.push(json!({"id":ref_id("category",3),"name":"Groceries","kind":"expense","parent":food,"active":true,"exclude_from_analytics":false}));
        let expense = transactions.first_mut().unwrap();
        expense["category"] = Value::Null;
        expense["allocations"] = json!([
            {"category":food,"amount":"60.00","position":0},
            {"category":ref_id("category",3),"amount":"40.00","position":1}
        ]);
    }
    if version >= 5 {
        let rule_id = ref_id("recurring_rule", 1);
        let occurrence_id = ref_id("recurring_occurrence", 1);
        document["annual_reserve_rules"] = json!([{
            "id":rule_id,"name":"Fixture annual reserve","kind":"expense","amount":"80.00","account":account1,"category":food,
            "frequency":"yearly","day_of_month":5,"start_date":"2026-01-05","end_date":"2028-01-05","active":true,"notes":"rule notes",
                "occurrences":[{"id":occurrence_id,"due_date":"2026-12-05","amount":"80.00","status":"confirmed","reserve_consumed_amount":"5.00","reserve_objective":objective_id}]
        }]);
        document["savings_objectives"][0]["id"] = objective_id;
        document["savings_objectives"][0]["recurring_rule"] = rule_id;
        transactions.push(json!({"id":ref_id("transaction",5),"account":account1,"kind":"expense","amount":"80.00","date":"2026-12-05","description":"Recurring payment","category":food,"source":"recurring","recurring_occurrence":occurrence_id,"tags":[]}));
    }
    document["transactions"] = Value::Array(transactions);
    document["categories"] = Value::Array(categories);
    if version == 6 {
        document["budgets"] = json!([{"month":"2026-11-01","category":food,"limit":"250.00"}]);
        document["automation_settings"] =
            json!([{"llm_enabled":false,"auto_apply_enabled":true,"confidence_threshold":"0.875"}]);
        document["dashboard_preferences"] = json!({"widget_order":["overview","budgets"],"hidden_widgets":["monthly-close"],"density":"compact","content_mode":"review","last_snapshot_month":"2026-11"});
        document["categories"][0]["icon"] = json!("food");
        document["categories"][0]["sort_order"] = json!(3);
        document["categories"][0]["is_favorite"] = json!(true);
        document["categories"][0]["merged_into"] = Value::Null;
        document["categories"][0]["deactivated_at"] = Value::Null;
        document["attachments"] = json!([{"transaction":expense_id,"path":"media/receipts/fixture.pdf","original_name":"fixture.pdf","content_type":"application/pdf","uploaded_at":"2026-12-01T00:00:00+00:00"}]);
    }
    document
}

fn write_fixture_archive(path: &Path, version: u8, attachment_bytes: &[u8]) {
    write_document_archive(path, &versioned_fixture(version), version, attachment_bytes);
}

fn write_document_archive(path: &Path, document: &Value, version: u8, attachment_bytes: &[u8]) {
    write_document_archive_in_zone(path, document, version, attachment_bytes, None);
}

fn write_document_archive_in_zone(
    path: &Path,
    document: &Value,
    version: u8,
    attachment_bytes: &[u8],
    zone: Option<&str>,
) {
    let file = File::create(path).unwrap();
    let mut zip = ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let includes = if version == 6 {
        vec!["data.json", "media/*"]
    } else {
        vec!["data.json"]
    };
    zip.start_file("manifest.json", options).unwrap();
    let mut manifest = json!({
        "format": "miscuentas-portable", "version": version,
        "created_at": "2026-12-01T00:00:00+00:00", "includes": includes
    });
    if let Some(zone) = zone {
        manifest["time_zone"] = json!(zone);
    }
    zip.write_all(&serde_json::to_vec(&manifest).unwrap())
        .unwrap();
    zip.start_file("data.json", options).unwrap();
    zip.write_all(&serde_json::to_vec(document).unwrap())
        .unwrap();
    if version == 6 {
        zip.start_file("media/receipts/fixture.pdf", options)
            .unwrap();
        zip.write_all(attachment_bytes).unwrap();
    }
    zip.finish().unwrap();
}

fn semantic_snapshot(database: &Path) -> Value {
    let db = Connection::open(database).unwrap();
    let queries = [
        (
            "accounts",
            "SELECT id,name,kind,opening_balance,active,color FROM ledger_account ORDER BY id",
        ),
        (
            "categories",
            "SELECT id,name,kind,parent_id,color,icon,active,exclude_from_analytics,sort_order,is_favorite,merged_into_id,deactivated_at FROM ledger_category ORDER BY id",
        ),
        ("tags", "SELECT id,name FROM ledger_tag ORDER BY id"),
        (
            "transactions",
            "SELECT id,kind,amount,date,description,notes,source,transfer_group,fingerprint,allocation_revision,archived,account_id,category_id,recurring_occurrence_id,refund_for_id,created_at FROM ledger_transaction ORDER BY id",
        ),
        (
            "refund_order",
            "SELECT c.name FROM ledger_transaction t JOIN ledger_category c ON t.category_id=c.id
             WHERE t.refund_for_id IS NOT NULL ORDER BY t.refund_for_id,t.date,t.created_at,t.id",
        ),
        (
            "allocations",
            "SELECT transaction_id,category_id,amount,position FROM ledger_transactionallocation ORDER BY transaction_id,position",
        ),
        (
            "rules",
            "SELECT id,name,kind,amount,frequency,day_of_month,start_date,end_date,active,notes,account_id,category_id FROM ledger_recurringrule ORDER BY id",
        ),
        (
            "occurrences",
            "SELECT id,due_date,amount,status,rule_id,reserve_consumed_amount,reserve_objective_id FROM ledger_recurringoccurrence ORDER BY id",
        ),
        (
            "objectives",
            "SELECT id,name,target_amount,target_date,priority,assigned_amount,archived,revision,recurring_rule_id FROM ledger_savingsobjective ORDER BY id",
        ),
        (
            "budgets",
            "SELECT month,\"limit\",category_id FROM ledger_budget ORDER BY id",
        ),
        (
            "attachments",
            "SELECT transaction_id,original_name,content_type FROM ledger_attachment ORDER BY id",
        ),
        (
            "goals",
            "SELECT percentage,minimum,active FROM ledger_savingsgoal ORDER BY id",
        ),
        (
            "automation",
            "SELECT llm_enabled,auto_apply_enabled,confidence_threshold FROM ledger_automationsettings ORDER BY id",
        ),
        (
            "preferences",
            "SELECT widget_order,hidden_widgets,density,content_mode,last_snapshot_month,user_id FROM ledger_dashboardpreferences ORDER BY id",
        ),
        (
            "snapshots",
            "SELECT date,statement_balance,ledger_balance,difference,status,account_id FROM ledger_reconciliationsnapshot ORDER BY id",
        ),
        (
            "closes",
            "SELECT month,basis,version,status_at_close,origin,source_digest,idempotency_key,request_digest,report,accounts,issues,declarations,correction_reason FROM ledger_monthlyclose ORDER BY id",
        ),
        (
            "aggregates",
            "SELECT month,basis,dirty,dirty_version FROM ledger_monthlyfinancialaggregate ORDER BY month,basis",
        ),
    ];
    let mut snapshot = serde_json::Map::new();
    for (name, query) in queries {
        let mut statement = db.prepare(query).unwrap();
        let columns = statement.column_count();
        let rows = statement
            .query_map([], |row| {
                let mut values = Vec::new();
                for index in 0..columns {
                    let value = match row.get_ref(index)? {
                        ValueRef::Null => Value::Null,
                        ValueRef::Integer(value) => json!(value),
                        ValueRef::Real(value) => json!(value),
                        ValueRef::Text(value) => json!(String::from_utf8_lossy(value).to_string()),
                        ValueRef::Blob(value) => json!(value),
                    };
                    let value = match (name, index, value) {
                        ("closes", 8..=11, Value::String(text))
                        | ("preferences", 0..=1, Value::String(text)) => {
                            serde_json::from_str(&text).unwrap_or(Value::String(text))
                        }
                        (_, _, value) => value,
                    };
                    values.push(value);
                }
                Ok(Value::Array(values))
            })
            .unwrap()
            .map(std::result::Result::unwrap)
            .collect::<Vec<_>>();
        snapshot.insert(name.to_owned(), Value::Array(rows));
    }
    Value::Object(snapshot)
}

#[test]
fn concurrent_importers_recheck_empty_destination_after_serializing() {
    let temp = tempfile::tempdir().unwrap();
    let database = temp.path().join("target.sqlite3");
    ledger_sqlite_migrations::migrate_path(&database).unwrap();
    let media = temp.path().join("media");
    fs::create_dir_all(&media).unwrap();
    let archive = temp.path().join("large-v1.zip");
    let mut document = versioned_fixture(1);
    document["tags"] = json!(
        (1..=2000)
            .map(|id| { json!({"id":id,"name":format!("concurrent-tag-{id}")}) })
            .collect::<Vec<_>>()
    );
    write_document_archive(&archive, &document, 1, &[]);
    assert_eq!(
        zip_entries(&archive)
            .iter()
            .map(|(name, _)| name.as_str())
            .collect::<Vec<_>>(),
        ["manifest.json", "data.json"]
    );

    let barrier = Arc::new(Barrier::new(3));
    let importers = (0..2)
        .map(|_| {
            let barrier = Arc::clone(&barrier);
            let archive = archive.clone();
            let database = database.clone();
            let media = media.clone();
            std::thread::spawn(move || {
                barrier.wait();
                import_portable_file(&archive, &database, &media)
            })
        })
        .collect::<Vec<_>>();
    barrier.wait();
    let results = importers
        .into_iter()
        .map(|importer| importer.join().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        results.iter().filter(|result| result.is_ok()).count(),
        1,
        "import results: {results:?}"
    );
    assert_eq!(
        results
            .iter()
            .filter_map(|result| result.as_ref().err())
            .filter(|error| error.http_status() == 409)
            .count(),
        1
    );
    let db = Connection::open(database).unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM ledger_account", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        2
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM ledger_tag", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        2000
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM ledger_transaction", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        4
    );
}

#[test]
fn occupied_destination_rolls_back_and_cleans_up_staging() {
    let temp = tempfile::tempdir().unwrap();
    let database = temp.path().join("target.sqlite3");
    ledger_sqlite_migrations::migrate_path(&database).unwrap();
    let media = temp.path().join("media");
    fs::create_dir_all(&media).unwrap();
    let archive = temp.path().join("fixture.zip");
    write_fixture_archive(&archive, 1, &[]);

    let locker = Connection::open(&database).unwrap();
    locker
        .execute(
            "INSERT INTO ledger_account(name,kind,opening_balance,active,color,created_at) VALUES('occupied','checking','1.00',1,'#3478F6','2026-01-01T00:00:00+00:00')",
            [],
        )
        .unwrap();
    let error = import_portable_file(&archive, &database, &media).unwrap_err();
    assert_eq!(
        error.to_string(),
        "La importación portable solo se admite en una instalación vacía."
    );
    assert_eq!(error.http_status(), 409);
    let db = Connection::open(&database).unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM ledger_account", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM ledger_category", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM ledger_transaction", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(fs::read_dir(&media).unwrap().count(), 0);
}

#[test]
fn portable_import_cli_persists_the_archive_and_reports_import_counts() {
    let temp = tempfile::tempdir().unwrap();
    let database = temp.path().join("target.sqlite3");
    ledger_sqlite_migrations::migrate_path(&database).unwrap();
    let media = temp.path().join("media");
    fs::create_dir_all(&media).unwrap();
    #[cfg(unix)]
    let archive = {
        use std::os::unix::ffi::OsStrExt;
        temp.path()
            .join(std::ffi::OsStr::from_bytes(b"fixture-\xff.zip"))
    };
    #[cfg(not(unix))]
    let archive = temp.path().join("fixture.zip");
    write_fixture_archive(&archive, 1, &[]);

    for (count, code) in [(2, 2), (3, 1), (4, 2)] {
        let failure = Command::new(env!("CARGO_BIN_EXE_portable-import"))
            .current_dir(temp.path())
            .args(&["absent.zip", "target.sqlite3", "media", "extra"][..count])
            .output()
            .unwrap();
        assert_eq!(failure.status.code(), Some(code));
    }
    let output = Command::new(env!("CARGO_BIN_EXE_portable-import"))
        .arg(&archive)
        .arg(&database)
        .arg(&media)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "portable-import failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        "Importadas 2 cuentas, 2 categorías y 4 movimientos."
    );
    assert_eq!(
        Connection::open(database)
            .unwrap()
            .query_row("SELECT COUNT(*) FROM ledger_transaction", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap(),
        4
    );
}

#[test]
fn legacy_ids_keep_their_type_and_resolve_forward_links() {
    for version in [1, 2] {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("empty.sqlite3");
        let archive = temp.path().join("legacy.zip");
        let media = temp.path().join("media");
        ledger_sqlite_migrations::migrate_path(&db).unwrap();
        let mut doc = versioned_fixture(version);
        doc["accounts"][1]["id"] = json!("1");
        doc["transactions"][3]["account"] = json!("1");
        doc["categories"].as_array_mut().unwrap().insert(
            0,
            json!({"id":"1","name":"Child","kind":"expense","parent":1}),
        );
        doc["transactions"][0]["category"] = json!("1");
        doc["transactions"].as_array_mut().unwrap().swap(0, 1);
        doc["attachments"] = json!([{"ignored": true}]);
        write_document_archive(&archive, &doc, version, &[]);

        let result = import_portable_file(&archive, &db, &media).unwrap();
        assert_eq!(result.transaction_allocations, None);
        let rows = semantic_snapshot(&db);
        assert_eq!(rows["categories"][2][3], 1);
        assert_eq!(rows["transactions"][0][14], 2);
        assert_eq!(rows["transactions"][1][12], 3);
        assert_eq!(rows["transactions"][3][11], 2);
        assert_eq!(rows["attachments"], json!([]));
    }
}

#[test]
fn invalid_relations_preserve_conflict_messages_and_rollback_every_row_and_file() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("empty.sqlite3");
    let archive = temp.path().join("invalid.zip");
    let media = temp.path().join("media");
    ledger_sqlite_migrations::migrate_path(&db).unwrap();
    let empty = semantic_snapshot(&db);
    for (field, value, message) in [
        (
            "/transactions/0/account",
            json!(1),
            "Una referencia portable no es válida.",
        ),
        (
            "/categories/1/id",
            json!("category:1"),
            "Los identificadores de categorías portables no son válidos.",
        ),
        (
            "/categories/2/parent",
            json!("absent"),
            "Categoría padre no encontrada o subcategoría no válida.",
        ),
        (
            "/transactions/0/tags",
            json!(["tag:1", "tag:1"]),
            "Las etiquetas de un movimiento portable no son válidas.",
        ),
        (
            "/transactions/0/allocations/1/position",
            json!(0),
            "El orden de las partidas de un movimiento portable no es válido.",
        ),
        (
            "/transactions/0/allocations/1/amount",
            json!("39.99"),
            "Las partidas de un movimiento portable no son válidas.",
        ),
        (
            "/transactions/0/archived",
            json!(true),
            "El vínculo de reembolso portable no es válido.",
        ),
        (
            "/transactions/1/refund_for",
            json!("absent"),
            "Movimiento de reembolso no encontrado.",
        ),
        (
            "/transactions/3/amount",
            json!("25.01"),
            "El par de traspaso portable no es válido.",
        ),
        (
            "/transactions/4/amount",
            json!("80.01"),
            "Una ocurrencia confirmada debe enlazar su único pago compatible.",
        ),
        (
            "/transactions/4/date",
            json!("2026-12-13"),
            "Una ocurrencia confirmada debe enlazar su único pago compatible.",
        ),
        (
            "/annual_reserve_rules/0/occurrences/0/reserve_objective",
            Value::Null,
            "No se encontró el objetivo de una reserva anual consumida.",
        ),
        (
            "/attachments",
            json!([
                {"transaction":"transaction:1","path":"receipts/fixture.pdf","original_name":"a.PDF"},
                {"transaction":"transaction:2","path":"media/receipts/fixture.pdf","original_name":"b.pdf"}
            ]),
            "El archivo portable contiene rutas duplicadas.",
        ),
        (
            "/dashboard_preferences/widget_order",
            json!([true]),
            "Las preferencias del dashboard portable no son válidas.",
        ),
    ] {
        let mut doc = versioned_fixture(6);
        *doc.pointer_mut(field).unwrap() = value;
        write_document_archive(&archive, &doc, 6, b"%PDF-1.7\n");
        let error = import_portable_file(&archive, &db, &media).unwrap_err();
        assert_eq!(error.http_status(), 409, "{field}");
        assert_eq!(error.to_string(), message, "{field}");
        assert_eq!(semantic_snapshot(&db), empty, "{field}");
        assert_eq!(fs::read_dir(&media).unwrap().count(), 0, "{field}");
    }
}

fn stored_zone(db: &Connection) -> String {
    db.query_row(
        "SELECT time_zone FROM cents_preferences WHERE id=1",
        [],
        |row| row.get(0),
    )
    .unwrap()
}

#[test]
fn failed_commit_preserves_the_zone_and_old_receipts_and_allows_retry() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("empty.sqlite3");
    let media = temp.path().join("media");
    let tickets = media.join("tickets");
    let archive = temp.path().join("receipts.zip");
    fs::create_dir_all(&tickets).unwrap();
    fs::write(tickets.join("existing.pdf"), b"keep").unwrap();
    write_document_archive_in_zone(
        &archive,
        &versioned_fixture(6),
        6,
        b"%PDF-1.7\n",
        Some("Pacific/Auckland"),
    );
    ledger_sqlite_migrations::migrate_path(&db).unwrap();
    let connection = Connection::open(&db).unwrap();
    connection.execute_batch(
        "CREATE TABLE cents_preferences(id INTEGER PRIMARY KEY, time_zone TEXT NOT NULL);
         INSERT INTO cents_preferences VALUES(1,'Asia/Tokyo');
         CREATE TABLE commit_check(id INTEGER REFERENCES ledger_account(id) DEFERRABLE INITIALLY DEFERRED);
         CREATE TRIGGER reject_commit AFTER INSERT ON ledger_attachment
         BEGIN INSERT INTO commit_check VALUES (-1); END;",
    ).unwrap();
    let empty = semantic_snapshot(&db);
    let error = import_portable_file(&archive, &db, &media).unwrap_err();
    assert_eq!(error.http_status(), 500);
    assert!(error.to_string().contains("FOREIGN KEY"));
    assert_eq!(semantic_snapshot(&db), empty);
    assert_eq!(stored_zone(&connection), "Asia/Tokyo");
    assert_eq!(fs::read_dir(&media).unwrap().count(), 1);
    assert_eq!(fs::read_dir(&tickets).unwrap().count(), 1);
    assert_eq!(fs::read(tickets.join("existing.pdf")).unwrap(), b"keep");

    connection
        .execute_batch("DROP TRIGGER reject_commit")
        .unwrap();
    import_portable_file(&archive, &db, &media).unwrap();
    assert_eq!(fs::read_dir(&tickets).unwrap().count(), 2);
    assert_eq!(stored_zone(&connection), "Pacific/Auckland");
}

#[test]
fn export_orders_children_per_parent_and_omits_absent_optional_links() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("empty.sqlite3");
    let media = temp.path().join("media");
    let archive = temp.path().join("source.zip");
    let export = temp.path().join("portable.zip");
    ledger_sqlite_migrations::migrate_path(&db).unwrap();
    let mut doc = versioned_fixture(6);
    for id in 3..=11 {
        doc["accounts"].as_array_mut().unwrap().push(json!({
            "id":format!("account:{id}"),"name":format!("Account {id}"),
            "kind":"checking","opening_balance":"0"
        }));
    }
    doc["tags"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"tag:2","name":"A"}));
    doc["transactions"][0]["tags"] = json!(["tag:1", "tag:2"]);
    doc["transactions"][4]["tags"] = json!(["tag:2"]);
    doc["transactions"][0]["allocations"]
        .as_array_mut()
        .unwrap()
        .reverse();
    let mut other = doc["annual_reserve_rules"][0].clone();
    other["id"] = json!("rule:second");
    other["name"] = json!("Second");
    other["occurrences"] = json!([]);
    let mut third = other.clone();
    third["id"] = json!("rule:third");
    third["name"] = json!("Third");
    third["occurrences"] = json!([{
        "id":"occ:third","due_date":"2026-01-05","amount":"2.00",
        "status":"pending","reserve_consumed_amount":"0"
    }]);
    doc["annual_reserve_rules"]
        .as_array_mut()
        .unwrap()
        .extend([other, third]);
    write_document_archive(&archive, &doc, 6, b"%PDF-1.7\n");
    import_portable_file(&archive, &db, &media).unwrap();
    let config = PortableExportConfig {
        database_path: db,
        media_root: media,
        user_id: Some(999),
        created_at: "2026-12-01T00:00:00+00:00".into(),
    };
    write_portable_file(&config, &export).unwrap();
    let entries = zip_entries(&export);
    let data: Value = serde_json::from_slice(&entries[1].1).unwrap();
    assert_eq!(data["accounts"][1]["id"], "account:2");
    assert_eq!(data["accounts"][9]["id"], "account:10");
    let tx = &data["transactions"];
    assert_eq!(tx[0]["tags"], json!(["tag:2", "tag:1"]));
    assert_eq!(tx[1]["tags"], json!([]));
    assert_eq!(tx[4]["tags"], json!(["tag:2"]));
    assert_eq!(tx[0]["allocations"][0]["amount"], "60.00");
    assert!(tx[1].get("allocations").is_none());
    assert!(tx[1].get("recurring_occurrence").is_none());
    assert_eq!(tx[4]["recurring_occurrence"], "recurring_occurrence:1");
    let rules = &data["annual_reserve_rules"];
    assert_eq!(rules[0]["occurrences"][0]["payment_kind"], "expense");
    assert!(rules[0]["occurrences"][1].get("payment_kind").is_none());
    assert_eq!(rules[0]["occurrences"][1]["due_date"], "2027-01-05");
    assert_eq!(rules[1]["occurrences"], json!([]));
    assert_eq!(rules[2]["occurrences"][0]["id"], "recurring_occurrence:3");
    assert_eq!(data["dashboard_preferences"], doc["dashboard_preferences"]);
    assert_eq!(entries[2].1, b"%PDF-1.7\n");
}

#[test]
fn empty_export_needs_no_media_and_uses_dashboard_defaults() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("empty.sqlite3");
    ledger_sqlite_migrations::migrate_path(&db).unwrap();
    let config = PortableExportConfig {
        database_path: db,
        media_root: dir.path().join("missing"),
        user_id: Some(12),
        created_at: "2026-03-01T10:30:45+00:00".into(),
    };
    let archive = dir.path().join("export.zip");
    write_portable_file(&config, &archive).unwrap();
    let entries = zip_entries(&archive);
    assert_eq!(entries.len(), 2);
    let manifest: Value = serde_json::from_slice(&entries[0].1).unwrap();
    assert_eq!(manifest["created_at"], config.created_at);
    assert_eq!(manifest["time_zone"], "Europe/Madrid");
    assert!(!config.media_root.exists());
    let data: Value = serde_json::from_slice(&entries[1].1).unwrap();
    assert_eq!(data["transactions"], json!([]));
    assert_eq!(data["attachments"], json!([]));
    assert_eq!(data["annual_reserve_rules"], json!([]));
    assert_eq!(data.get("legacy_savings_goal"), Some(&Value::Null));
    assert_eq!(
        data["dashboard_preferences"],
        json!({
            "widget_order": [], "hidden_widgets": [], "density": "normal",
            "content_mode": "full", "last_snapshot_month": ""
        })
    );
}

#[test]
fn rejects_inconsistent_statements_and_unreadable_closes_without_importing_rows_or_files() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("target.sqlite3");
    let archive = dir.path().join("portable.zip");
    let media = dir.path().join("media");
    ledger_sqlite_migrations::migrate_path(&target).unwrap();
    let empty = semantic_snapshot(&target);
    for (field, value) in [
        ("statement_balance", json!("100.00")),
        ("ledger_balance", json!("-10.01")),
        ("difference", json!("1.00")),
        ("status", json!("difference")),
        ("created_at", json!(false)),
        ("month", json!("2026-11-17")),
        ("report", json!([])),
        ("accounts", json!({})),
        ("issues", json!([null])),
        ("declarations", json!({})),
        ("source_digest", json!("")),
        ("request_digest", json!("z".repeat(64))),
        ("idempotency_key", json!("")),
        ("idempotency_key", json!(format!("-{}", "a".repeat(32)))),
        ("version", json!(0)),
    ] {
        let mut doc = versioned_fixture(6);
        let table =
            if doc["reconciliation_snapshots"][0].get(field).is_some() || field == "created_at" {
                "reconciliation_snapshots"
            } else {
                "monthly_closes"
            };
        doc[table][0][field] = value;
        write_document_archive(&archive, &doc, 6, b"%PDF-1.7\n");
        let err = import_portable_file(&archive, &target, &media).expect_err(field);
        assert_eq!(err.http_status(), 409, "{field}");
        assert_eq!(semantic_snapshot(&target), empty, "{field}");
        assert_eq!(fs::read_dir(&media).unwrap().count(), 0);
    }
}

#[test]
fn portable_export_restores_the_ledger_time_zone_and_bank_date() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("source.sqlite3");
    let target = dir.path().join("target.sqlite3");
    for path in [&source, &target] {
        ledger_sqlite_migrations::migrate_path(path).unwrap();
    }
    let archive = dir.path().join("portable.zip");
    let media = dir.path().join("media");
    let mut doc = versioned_fixture(6);
    let payment = &mut doc["transactions"][0];
    payment["source"] = json!("enable_banking");
    payment["date"] = json!("2026-11-01");
    payment["created_at"] = json!("2026-11-02T00:15:00");
    // This historical ledger balance intentionally differs from today's balance.
    let cut = &mut doc["reconciliation_snapshots"][0];
    cut["created_at"] = json!("2026-12-01T04:30:45.123456-05:00");
    cut["statement_balance"] = json!("80.00");
    cut["ledger_balance"] = json!("90.00");
    cut["difference"] = json!("-10.00");
    cut["status"] = json!("difference");
    write_document_archive_in_zone(&archive, &doc, 6, b"%PDF-1.7\n", Some("America/New_York"));
    import_portable_file(&archive, &source, &media).unwrap();
    write_portable_file(
        &PortableExportConfig {
            database_path: source,
            media_root: media,
            user_id: None,
            created_at: "2026-12-31T23:30:45+00:00".into(),
        },
        &archive,
    )
    .unwrap();
    let entries = zip_entries(&archive);
    let manifest: Value = serde_json::from_slice(&entries[0].1).unwrap();
    assert_eq!(manifest["time_zone"], "America/New_York");
    import_portable_file(&archive, &target, &dir.path().join("import")).unwrap();
    let restored = semantic_snapshot(&target);
    let db = Connection::open(&target).unwrap();
    let cut = db
        .query_row(
            "SELECT created_at,difference,status FROM ledger_reconciliationsnapshot",
            [],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(
        cut,
        (
            "2026-12-01 09:30:45.123456".into(),
            -10,
            "difference".into()
        )
    );
    let payment = &restored["transactions"][0];
    assert_eq!(payment[6], "enable_banking");
    assert_eq!(payment[3], "2026-11-01");
    assert_eq!(payment[15], "2026-11-02 05:15:00");
    assert_eq!(
        stored_zone(&Connection::open(target).unwrap()),
        "America/New_York"
    );
}

#[test]
fn legacy_v6_uses_madrid_for_skipped_and_repeated_times_unless_an_offset_is_given() {
    let mut doc = versioned_fixture(6);
    doc["transactions"][0]["created_at"] = json!("2026-03-29T02:30:00");
    doc["transactions"][1]["created_at"] = json!("2026-10-25T02:30:00");
    doc["transactions"][2]["created_at"] = json!("2026-10-25T02:30:00+01:00");
    let (_, restored) = roundtrip_v6(&doc, "");
    let rows = &restored["transactions"];
    assert_eq!(rows[0][15], "2026-03-29 01:30:00");
    assert_eq!(rows[1][15], "2026-10-25 00:30:00");
    assert_eq!(rows[2][15], "2026-10-25 01:30:00");
}

#[test]
fn export_cli_accepts_a_bare_filename_and_still_protects_database_and_media() {
    let dir = tempfile::tempdir().unwrap();
    ledger_sqlite_migrations::migrate_path(dir.path().join("ledger.sqlite3")).unwrap();
    fs::create_dir(dir.path().join("media")).unwrap();
    let created = "2026-03-01T10:30:45+01:00";
    let export = |path| {
        Command::new(env!("CARGO_BIN_EXE_portable-export"))
            .current_dir(dir.path())
            .args(["ledger.sqlite3", "media", path, created])
            .output()
            .unwrap()
    };
    let path = dir.path().join("out.zip");
    assert!(export("out.zip").status.success());
    let first = zip_entries(&path);
    assert_eq!(
        serde_json::from_slice::<Value>(&first[0].1).unwrap()["created_at"],
        created
    );
    assert!(export("./out.zip").status.success());
    assert_eq!(first, zip_entries(&path));
    for path in ["ledger.sqlite3", "media/out.zip"] {
        assert_eq!(export(path).status.code(), Some(1));
    }
    assert!(!dir.path().join("media/out.zip").exists());
}

fn roundtrip_v6(document: &Value, change: &str) -> (Value, Value) {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("source.sqlite3");
    let target = dir.path().join("target.sqlite3");
    for path in [&source, &target] {
        ledger_sqlite_migrations::migrate_path(path).unwrap();
    }
    let archive = dir.path().join("portable.zip");
    let media = dir.path().join("media");
    write_document_archive(&archive, document, 6, b"%PDF-1.7\n");
    import_portable_file(&archive, &source, &media).unwrap();
    Connection::open(&source)
        .unwrap()
        .execute_batch(change)
        .unwrap();
    let config = PortableExportConfig {
        database_path: source,
        media_root: media,
        user_id: None,
        created_at: "2026-12-01T00:00:00Z".into(),
    };
    write_portable_file(&config, &archive).unwrap();
    let entries = zip_entries(&archive);
    assert_eq!(entries[2].1, b"%PDF-1.7\n");
    import_portable_file(&archive, &target, &dir.path().join("restored")).unwrap();
    (
        serde_json::from_slice(&entries[1].1).unwrap(),
        semantic_snapshot(&target),
    )
}

#[test]
fn archived_refund_retains_its_archived_purchase_and_unicode_receipt() {
    let mut doc = versioned_fixture(6);
    doc["transactions"][0]["archived"] = json!(true);
    doc["transactions"][1]["archived"] = json!(true);
    let name = format!("{}.pdf", "é".repeat(126));
    doc["attachments"][0]["original_name"] = json!(name);
    let (_, restored) = roundtrip_v6(&doc, "");
    assert_eq!(restored["attachments"][0][1], name);
    let rows = &restored["transactions"];
    assert_eq!(rows[0][10], 1);
    assert_eq!(rows[1][10], 1);
    assert_eq!(rows[1][14], rows[0][0]);
}

#[test]
fn historical_active_twins_keep_separate_identifiers_through_empty_imports() {
    let mut doc = versioned_fixture(6);
    let categories = doc["categories"].as_array_mut().unwrap();
    for (id, name) in [(4, "Óptica"), (5, "óptica")] {
        categories.push(
            json!({"id":format!("category:{id}"),"name":name,"kind":"expense","active":true}),
        );
    }
    let (_, restored) = roundtrip_v6(&doc, "");
    let categories = restored["categories"].as_array().unwrap();
    let by_name = |name: &str| categories.iter().find(|row| row[1] == name).unwrap();
    assert_ne!(by_name("Óptica")[0], by_name("óptica")[0]);
}

#[test]
fn category_merges_keep_direct_links_and_signed_order_values() {
    let mut doc = versioned_fixture(6);
    let categories = doc["categories"].as_array_mut().unwrap();
    for id in 4..=6 {
        categories.push(json!({"id":format!("category:{id}"),"name":format!("Old {id}"),"kind":"expense","active":id==6}));
    }
    categories[3]["merged_into"] = json!("category:5");
    categories[4]["merged_into"] = json!("category:6");
    let orders = [
        2147483647_i64,
        2147483648,
        -2147483648,
        -2147483649,
        i64::MIN,
        i64::MAX,
    ];
    for (category, order) in categories.iter_mut().zip(orders) {
        category["sort_order"] = json!(order);
    }
    let (_, restored) = roundtrip_v6(&doc, "");
    let rows = restored["categories"].as_array().unwrap();
    let category = |name: &str| rows.iter().find(|row| row[1] == name).unwrap();
    for (original, order) in doc["categories"].as_array().unwrap().iter().zip(orders) {
        assert_eq!(category(original["name"].as_str().unwrap())[8], order);
    }
    assert_eq!(category("Old 4")[10], category("Old 5")[0]);
    assert_eq!(category("Old 5")[10], category("Old 6")[0]);
}

#[test]
fn historical_payment_survives_rule_kind_change_without_a_reserve() {
    let mut doc = versioned_fixture(6);
    let rule = &mut doc["annual_reserve_rules"][0];
    rule["frequency"] = json!("monthly");
    rule["kind"] = json!("income");
    rule["category"] = json!("category:2");
    rule["occurrences"][0]["reserve_consumed_amount"] = json!("0");
    rule["occurrences"][0]["reserve_objective"] = Value::Null;
    doc["savings_objectives"] = json!([]);
    let (export, restored) = roundtrip_v6(&doc, "");
    assert_eq!(
        export["annual_reserve_rules"][0]["occurrences"][0]["payment_kind"],
        "expense"
    );
    assert_eq!(restored["rules"][0][2], "income");
    assert_eq!(restored["occurrences"][0][3], "confirmed");
    assert_eq!(restored["transactions"][4][1], "expense");
    assert_eq!(
        restored["transactions"][4][13],
        restored["occurrences"][0][0]
    );
}

#[test]
fn effective_automation_is_independent_of_dashboard_and_later_settings() {
    let mut doc = versioned_fixture(6);
    doc.as_object_mut().unwrap().remove("dashboard_preferences");
    let (export, restored) = roundtrip_v6(
        &doc,
        "INSERT INTO ledger_automationsettings(llm_enabled,auto_apply_enabled,confidence_threshold,updated_at)
         VALUES(1,0,0.900,'2026-01-02')",
    );
    assert_eq!(export["automation_settings"], doc["automation_settings"]);
    assert_eq!(restored["automation"], json!([[0, 1, 0.875]]));
}

#[test]
fn same_day_refunds_retain_creation_instants_and_id_tie_breaks() {
    let mut doc = versioned_fixture(6);
    doc["categories"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"category:4","name":"Other","kind":"income"}));
    doc["transactions"][1]["amount"] = json!("80.00");
    let mut other = doc["transactions"][1].clone();
    other["id"] = json!("transaction:6");
    other["description"] = json!("Second refund");
    other["category"] = json!("category:4");
    doc["transactions"].as_array_mut().unwrap().push(other);
    let (_, restored) = roundtrip_v6(
        &doc,
        "
        UPDATE ledger_transaction SET created_at='2026-11-06 09:00:00.000002' WHERE id=2;
        UPDATE ledger_transaction SET created_at='2026-11-06T10:00:00.000001+01:00' WHERE id=6;",
    );
    let rows = &restored["transactions"];
    assert_eq!(rows[1][15], "2026-11-06 09:00:00.000002");
    assert_eq!(rows[5][15], "2026-11-06 09:00:00.000001");
    // The later refund (Income) still receives the excess after Other uses 80.
    assert_eq!(restored["refund_order"], json!([["Other"], ["Income"]]));
    let (_, tied) = roundtrip_v6(&doc, "");
    assert_eq!(tied["transactions"][1][15], tied["transactions"][5][15]);
    assert_eq!(tied["refund_order"], json!([["Income"], ["Other"]]));
}

#[test]
fn rejects_broken_merge_chains_payment_evidence_and_unscoped_automation() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("empty.sqlite3");
    let media = dir.path().join("media");
    let archive = dir.path().join("invalid.zip");
    ledger_sqlite_migrations::migrate_path(&db).unwrap();
    let empty = semantic_snapshot(&db);
    let reject = |doc: &Value, message: &str| {
        write_document_archive(&archive, doc, 6, b"%PDF-1.7\n");
        let err = import_portable_file(&archive, &db, &media).unwrap_err();
        assert_eq!(err.http_status(), 409);
        assert_eq!(err.to_string(), message);
        assert_eq!(semantic_snapshot(&db), empty);
        assert_eq!(fs::read_dir(&media).unwrap().count(), 0);
    };
    for target in [
        Value::Null,
        json!("category:1"),
        json!("category:3"),
        json!("category:2"),
        json!("missing"),
    ] {
        let mut doc = versioned_fixture(6);
        doc["categories"][0]["active"] = json!(false);
        doc["categories"][0]["merged_into"] = json!("category:3");
        doc["categories"][2]["active"] = json!(false);
        doc["categories"][2]["merged_into"] = target;
        reject(
            &doc,
            "Una categoría fusionada portable no tiene un destino válido.",
        );
    }
    let mut doc = versioned_fixture(6);
    doc["transactions"][1]["created_at"] = json!("invalid");
    reject(&doc, "Un movimiento portable no es válido.");
    let mut doc = versioned_fixture(6);
    doc["annual_reserve_rules"][0]["occurrences"][0]["payment_kind"] = json!("income");
    let incompatible = "Una ocurrencia confirmada debe enlazar su único pago compatible.";
    reject(&doc, incompatible);
    // Even a matching income cannot consume a reserve.
    doc["transactions"][4]["kind"] = json!("income");
    doc["transactions"][4]["category"] = json!("category:2");
    reject(&doc, incompatible);
    let mut doc = versioned_fixture(6);
    doc["transactions"][1]["recurring_occurrence"] = json!("recurring_occurrence:1");
    reject(
        &doc,
        "Una ocurrencia recurrente portable solo puede enlazarse a un movimiento.",
    );
    let mut doc = versioned_fixture(6);
    doc.as_object_mut().unwrap().remove("dashboard_preferences");
    doc["automation_settings"] =
        json!([doc["automation_settings"][0], doc["automation_settings"][0]]);
    reject(
        &doc,
        "La configuración de automatización portable no es válida.",
    );
}

#[test]
fn webp_export_preserves_the_full_payload_and_failed_replacement_is_atomic() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("ledger.sqlite3");
    let media = dir.path().join("media");
    let archive = dir.path().join("portable.zip");
    ledger_sqlite_migrations::migrate_path(&db).unwrap();
    let mut doc = versioned_fixture(6);
    doc["attachments"][0]["original_name"] = json!("image.webp");
    doc["attachments"][0]["content_type"] = json!("image/webp");
    let bytes = b"RIFF1234WEBPpayload";
    write_document_archive(&archive, &doc, 6, bytes);
    import_portable_file(&archive, &db, &media).unwrap();
    let path: String = Connection::open(&db)
        .unwrap()
        .query_row("SELECT file FROM ledger_attachment", [], |row| row.get(0))
        .unwrap();
    let config = PortableExportConfig {
        database_path: db,
        media_root: media,
        user_id: None,
        created_at: "2026-12-01T00:00:00Z".into(),
    };
    write_portable_file(&config, &archive).unwrap();
    assert_eq!(zip_entries(&archive)[2].1, bytes);
    let original = fs::read(&archive).unwrap();
    let mut short = vec![0; original.len() - 1];
    let output = std::io::Cursor::new(short.as_mut_slice());
    assert_eq!(
        portable_rust::write_portable(&config, output)
            .unwrap_err()
            .http_status(),
        500
    );
    fs::write(config.media_root.join(path), &bytes[..11]).unwrap();
    assert_eq!(
        write_portable_file(&config, &archive)
            .unwrap_err()
            .http_status(),
        409
    );
    assert_eq!(fs::read(&archive).unwrap(), original);
    assert!(!fs::read_dir(dir.path()).unwrap().any(|entry| {
        entry
            .unwrap()
            .path()
            .extension()
            .is_some_and(|ext| ext == "part")
    }));
}

#[test]
fn all_fixture_versions_import_with_their_original_references_and_collections() {
    for version in 1..=6 {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("ledger.sqlite3");
        ledger_sqlite_migrations::migrate_path(&db).unwrap();
        let doc = versioned_fixture(version);
        assert_eq!(doc["transactions"][0]["id"].is_number(), version < 6);
        let path = dir.path().join("fixture.zip");
        write_document_archive(&path, &doc, version, b"%PDF-1.7\n");
        let result = import_portable_file(&path, &db, &dir.path().join("media")).unwrap();
        assert_eq!(result.transactions, if version >= 5 { 5 } else { 4 });
        assert_eq!(result.categories, if version >= 4 { 3 } else { 2 });
        assert_eq!(result.transaction_allocations, (version >= 4).then_some(2));
        let rows = semantic_snapshot(&db);
        if version >= 4 {
            assert_eq!(rows["allocations"], json!([[1, 1, 60, 0], [1, 3, 40, 1]]));
        }
        assert_eq!(
            rows["categories"][0][5],
            if version == 6 { "food" } else { "" }
        );
        assert_eq!(
            rows["attachments"].as_array().unwrap().len(),
            usize::from(version == 6)
        );
    }
}
