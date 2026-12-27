//! Public ledger contracts on an isolated database, without the Python oracle.
use super::support::{Response, Server, command};
use rusqlite::Connection;
use serde_json::{Value, json};

fn with_ledger(test: impl FnOnce(&Server, &Connection)) {
    let dir = tempfile::tempdir().unwrap();
    let database = dir.path().join("ledger.sqlite3");
    let mut db = Connection::open(&database).unwrap();
    ledger_sqlite_migrations::migrate(&mut db).unwrap();
    db.execute_batch(
        "INSERT INTO ledger_account
           (id,name,kind,opening_balance,active,color,created_at) VALUES
           (1,'Uno','checking',-1.11,1,'#eee','2026-01-02'),
           (2,'Dos','savings',0.10,0,'#aaa','2026-01-02');
         INSERT INTO ledger_category
           (id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite,parent_id) VALUES
           (1,'Comida','expense','#ccc','food',1,0,2,1,NULL),
           (2,'Pan','expense','#eee','food',1,0,0,0,1),
           (3,'Pasta','expense','#bbb','food',0,1,1,0,1),
           (4,'Ocio','expense','#ddd','food',1,0,1,0,NULL),
           (5,'Alquiler','income','#aaa','house',1,0,1,0,NULL),
           (6,'Cine','expense','#aaa','film',1,0,1,0,4);",
    ).unwrap();
    let mut start = command(&database, "1", "native-test-only");
    start
        .current_dir(dir.path())
        .env_remove("APP_BASE_DIR")
        .env("SQLITE_BUSY_TIMEOUT_MS", "0")
        .env("DJANGO_REQUIRE_AUTH", "0");
    let server = Server::launch(&mut start, 5);
    test(&server, &db);
}

fn get(server: &Server, path: &str, status: u16) -> Value {
    let response = server.exchange("GET", path, None, &[], None, None);
    assert_eq!(response.status, status, "{path}: {}", response.json());
    assert_eq!(
        response.values("Cache-Control").collect::<Vec<_>>(),
        ["private, no-store"],
        "{path}"
    );
    assert_eq!(
        response.values("Vary").collect::<Vec<_>>(),
        ["Cookie"],
        "{path}"
    );
    response.json()
}

fn ids(rows: &Value) -> Vec<i64> {
    rows.as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_i64().unwrap())
        .collect()
}

fn seed_review_queues(db: &Connection) {
    db.execute_batch(
        "INSERT INTO ledger_bankconnection
           (id,bank_name,bank_country,session_id,status,last_error,created_at,sync_status)
           VALUES (1,'Prueba','ES','synthetic','active','','2026-01-02','');
         INSERT INTO ledger_bankaccount
           (id,remote_uid,display_name,currency,account_id,connection_id,
            remote_balance_currency,remote_balance_type,identification_hash,verified_daily_closes)
           VALUES (1,'test','Prueba','EUR',1,1,'EUR','','','[]');
         INSERT INTO ledger_importbatch(id,filename,status,created_at,account_id)
           VALUES (1,'prueba.csv','review','2026-01-02',1);
         INSERT INTO ledger_transaction
           (id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,
            updated_at,account_id,allocation_revision,category_id,refund_for_id) VALUES
           (1,'expense',3.03,'2026-01-01','Comisión','','manual','a',0,'2026-01-01','2026-01-01',1,0,2,NULL),
           (2,'expense',3.03,'2026-01-02','Compra','','manual','b',0,'2026-01-02','2026-01-02',1,0,2,NULL),
           (3,'income',3.03,'2026-01-03','Abono','','csv','c',1,'2026-01-03','2026-01-03',1,1,NULL,2),
           (4,'income',3.03,'2026-01-03','Abono','','enable_banking','d',1,'2026-01-03','2026-01-03',1,1,NULL,2);
         INSERT INTO ledger_transactionallocation(transaction_id,category_id,amount,position)
           VALUES (3,3,2.02,1),(3,2,1.01,0),(4,3,2.02,1),(4,2,1.01,0);
         INSERT INTO ledger_banktransaction
           (id,remote_id,booking_date,description,amount,kind,currency,fingerprint,
            possible_duplicate,possible_transfer,status,raw_summary,created_at,bank_account_id,
            balance_after_currency,balance_after_conflicted,transaction_id,fee_transaction_id,category_id)
         VALUES
           (1,'x','2026-01-01','  PAN   DEL   Día ',0.29,'expense','EUR','x',1,0,'pending','{}','2026-01-01',1,'',0,NULL,NULL,3),
           (2,'y','2026-01-03','Abono',3.03,'income','EUR','y',1,0,'pending','{}','2026-01-03',1,'',0,4,NULL,2),
           (3,'z','2026-01-02','Pan',0.29,'expense','EUR','z',1,1,'skipped','{}','2026-01-02',1,'',0,NULL,NULL,2),
           (4,'w','2026-01-02','Otra',8,'expense','EUR','w',1,1,'skipped','{}','2026-01-02',1,'',0,NULL,1,2);
         INSERT INTO ledger_importrow
           (id,row_number,date,description,amount,kind,fingerprint,possible_duplicate,status,batch_id,category_id,transaction_id)
         VALUES
           (1,2,'2026-01-01','Pan del día',0.29,'expense','one',1,'pending',1,3,NULL),
           (2,1,'2026-01-03','Abono',3.03,'income','two',1,'pending',1,2,3),
           (3,3,'2026-01-03','Pan del día',0.30,'expense','three',1,'pending',1,2,NULL);
         INSERT INTO ledger_categoryrule
           (id,description,normalized_description,kind,active,created_at,updated_at,category_id,
            priority,match_mode,account_id,amount_min,amount_max,last_test_result,application_count)
         VALUES
           (1,' Pan ','pan','expense',1,'2026-01-01','2026-01-01',2,9,'starts_with',1,0.29,0.29,'{}',0),
           (2,'DÍA','día','expense',1,'2026-01-01','2026-01-01',3,1,'ends_with',NULL,0.29,NULL,'{}',0),
           (3,'del','del','expense',1,'2026-01-01','2026-01-01',4,1,'contains',2,NULL,NULL,'{}',0),
           (4,'Abono','abono','income',1,'2026-01-01','2026-01-01',5,1,'exact',NULL,NULL,NULL,'{}',0);"
    ).unwrap();
}

mod accounts;
mod budgets;
mod csv_statements;
mod movement_writes;
mod purchase_detail;
mod review_rules;

#[test]
fn category_order_rejects_a_third_level_or_incompatible_parent() {
    with_ledger(|server, _| {
        for (id, parent) in [(1, 4), (2, 5)] {
            let order = json!({"order":[{"id":id, "parent_id":parent}]});
            let reply = submit(server, "PUT", "/api/categories/order/", &order);
            assert_eq!(reply.status, 400, "{order} returned {}", reply.json());
        }
    });
}

#[test]
fn category_edits_keep_children_one_level_below_a_root_of_the_same_kind() {
    with_ledger(|server, db| {
        let path = "/api/categories/1/";
        for edit in [json!({"parent": 4}), json!({"kind": "income"})] {
            let reply = submit(server, "PATCH", path, &edit);
            assert_eq!(reply.status, 400, "{edit} returned {}", reply.json());
        }
        let intact: bool = db
            .query_row(
                "SELECT parent_id IS NULL AND kind='expense' AND is_favorite FROM ledger_category WHERE id=1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(intact);
        let rename = json!({"name": "Alimentación", "is_favorite": true});
        assert_eq!(submit(server, "PATCH", path, &rename).status, 200);
        let moved = submit(server, "PATCH", "/api/categories/2/", &json!({"parent": 4}));
        assert_eq!(moved.status, 200);
        let stored: (String, i64) = db
            .query_row(
                "SELECT name,(SELECT parent_id FROM ledger_category WHERE id=2)
             FROM ledger_category WHERE id=1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(stored, ("Alimentación".into(), 4));
    });
}

#[test]
fn category_merge_rechecks_the_preview_before_writing_and_can_be_undone() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        let read = || {
            let input = json!({"source_ids":[6],"destination_id":4});
            let result = submit(server, "POST", "/api/categories/merge-preview/", &input);
            assert_eq!(result.status, 200);
            let preview = result.json();
            assert_eq!(preview["can_merge"], true);
            json!({"source_ids":[6],"destination_id":4, "expected":{
                "destination":preview["destination"],
                "sources":[preview["sources"][0]["category"]],
                "totals":preview["totals"]
            }})
        };
        let merge = |input: &Value| submit(server, "POST", "/api/categories/merge/", input);
        let input = read();
        db.execute("UPDATE ledger_transaction SET category_id=6 WHERE id=1", [])
            .unwrap();
        assert_eq!(merge(&input).status, 400);
        let input = read();
        assert_eq!(input["expected"]["totals"]["transactions"], 1);
        db.execute("UPDATE ledger_category SET name='Otra' WHERE id=4", [])
            .unwrap();
        assert_eq!(merge(&input).status, 400);
        let rows = || {
            db.query_row(
                "SELECT category_id FROM ledger_transaction WHERE id=1",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap()
        };
        assert_eq!(rows(), 6);
        let reply = merge(&read());
        assert_eq!(reply.status, 200, "{}", reply.json());
        assert_eq!(rows(), 4);
        let id = reply.json()["operation"]["id"].as_i64().unwrap();
        assert_eq!(undo_merge(server, id)["partial"], false);
        assert_eq!(rows(), 6);
    });
}

fn undo_merge(server: &Server, id: i64) -> Value {
    let undo = submit(
        server,
        "POST",
        &format!("/api/categories/merge/{id}/undo/"),
        &json!({}),
    );
    assert_eq!(undo.status, 200);
    undo.json()
}

mod settings_and_transfers;

fn included(server: &Server, path: &str, name: &str) -> Value {
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nPrefer: return=representation\r\nPrefer: wait=0, include=\"{name}\"\r\nConnection: close\r\n\r\n"
    );
    let response = server.send_http(&request, |_| {});
    assert_eq!(response.status, 200, "{path}");
    assert_eq!(response.header("Cache-Control"), Some("private, no-store"));
    response.json()
}

fn imports_csrf(server: &Server) -> String {
    server
        .exchange("GET", "/api/imports/", None, &[], None, None)
        .cookie("csrftoken")
}

fn submit(server: &Server, method: &str, path: &str, data: &Value) -> Response {
    submit_with_token(server, method, path, data, &imports_csrf(server))
}

fn submit_with_token(
    server: &Server,
    method: &str,
    path: &str,
    data: &Value,
    csrf: &str,
) -> Response {
    server.exchange(
        method,
        path,
        Some("application/json"),
        data.to_string().as_bytes(),
        Some(&format!("csrftoken={csrf}")),
        Some(csrf),
    )
}

#[test]
fn operation_lock_pauses_writes_and_banking_callback_but_keeps_read_only_routes() {
    with_ledger(|server, db| {
        let directory = std::path::Path::new(db.path().unwrap()).parent().unwrap();
        let lock = directory.join("data/recovery/operation.lock");
        std::fs::create_dir_all(&lock).unwrap();
        // Lock creation and publication of metadata are separate operations.
        for marker in [
            None,
            Some(b"not yet JSON".as_slice()),
            Some(br#"{"operation":"restore"}"#),
        ] {
            if let Some(content) = marker {
                std::fs::write(lock.join("operation.json"), content).unwrap();
            }
            for (method, path) in [
                ("GET", "/bancos/enable-banking/callback/"),
                ("POST", "/api/imports/upload/"),
                ("PUT", "/api/categories/order/"),
                ("PATCH", "/api/transactions/3/"),
                ("DELETE", "/api/imports/3/"),
            ] {
                let response = server.exchange(method, path, None, &[], None, None);
                assert_eq!(response.status, 503, "{method} {path}");
                assert!(
                    response.json()["error"]
                        .as_str()
                        .unwrap()
                        .contains("mantenimiento")
                );
                assert_eq!(response.values("Retry-After").collect::<Vec<_>>(), ["5"]);
            }
            get(server, "/api/imports/", 200);
            assert_eq!(
                server
                    .exchange("GET", "/health/", None, &[], None, None)
                    .status,
                200
            );
        }
        std::fs::remove_file(lock.join("operation.json")).unwrap();
        std::fs::remove_dir(lock).unwrap();
        assert_ne!(
            server
                .exchange("POST", "/api/imports/upload/", None, &[], None, None)
                .status,
            503
        );
    });
}

#[test]
fn failed_attachment_and_commit_keep_existing_receipts_and_no_uncommitted_files() {
    use backend_rust::{attachments::UploadedAttachment, transaction_api::create_transaction};
    use std::fs;

    with_ledger(|_, db| {
        let mut writer = Connection::open(db.path().unwrap()).unwrap();
        writer.pragma_update(None, "foreign_keys", true).unwrap();
        let media = tempfile::tempdir().unwrap();
        let tickets = media.path().join("tickets/2026/03");
        fs::create_dir_all(&tickets).unwrap();
        let old = tickets.join("receipt.pdf");
        fs::write(&old, b"%PDF- old").unwrap();
        let payload = json!({"kind":"expense","amount":"30.03","account":"1",
            "date":"2026-03-20","description":"Compra con ticket","tag_names":"uno, dos"});
        let upload = UploadedAttachment {
            name: "receipt.pdf".into(),
            content_type: "application/pdf".into(),
            bytes: b"%PDF- new".to_vec(),
        };
        writer.execute_batch("CREATE TABLE failed_link(id INTEGER REFERENCES ledger_transaction(id) DEFERRABLE INITIALLY DEFERRED);").unwrap();
        for action in [
            "SELECT RAISE(ABORT,'synthetic failure')",
            "INSERT INTO failed_link(id) VALUES (-1)",
        ] {
            writer.execute_batch(&format!("CREATE TRIGGER reject_receipt AFTER INSERT ON ledger_attachment BEGIN {action}; END;")).unwrap();
            let result =
                create_transaction(&mut writer, &payload, Some(&upload), media.path(), None);
            assert_eq!(result, Err(backend_rust::json_body::ErrorPage::Internal));
            assert!(writer.is_autocommit());
            for table in [
                "ledger_transaction",
                "ledger_attachment",
                "ledger_tag",
                "failed_link",
            ] {
                let count: i64 = writer
                    .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                        row.get(0)
                    })
                    .unwrap();
                assert_eq!(count, 0, "{table}");
            }
            assert_eq!(fs::read(&old).unwrap(), b"%PDF- old");
            assert_eq!(fs::read_dir(&tickets).unwrap().count(), 1, "{action}");
            writer.execute_batch("DROP TRIGGER reject_receipt").unwrap();
        }
        let saved =
            create_transaction(&mut writer, &payload, Some(&upload), media.path(), None).unwrap();
        assert_eq!(saved.status, 201);
        let path: String = writer
            .query_row("SELECT file FROM ledger_attachment", [], |row| row.get(0))
            .unwrap();
        assert_eq!(fs::read(media.path().join(path)).unwrap(), upload.bytes);
        assert_eq!(fs::read(&old).unwrap(), b"%PDF- old");
        assert_eq!(fs::read_dir(&tickets).unwrap().count(), 2);
    });
}

fn edit_movement(server: &Server, id: i64, data: &Value) -> (u16, Value) {
    let result = submit(server, "PATCH", &format!("/api/transactions/{id}/"), data);
    (result.status, result.json())
}

#[test]
fn unchanged_split_never_persists_a_second_category_on_the_movement() {
    with_ledger(|server, db| {
        db.execute_batch(
            "INSERT INTO ledger_transaction(id,kind,amount,account_id,date,description,category_id,notes,
                source,fingerprint,archived,created_at,updated_at,allocation_revision) VALUES
                (10,'expense',100,1,'2026-03-01','Prueba',NULL,'','manual','one',0,'2026-03-01','2026-03-01',1);
             INSERT INTO ledger_transactionallocation (id,category_id,amount,position,transaction_id) VALUES
                (31,1,60,0,10),(32,2,40,1,10);
             UPDATE ledger_category SET active=0 WHERE id=2;"
        ).unwrap();
        let data = json!({"category":4,"allocations":[{"category_id":1,"amount":"60.00"},{"category_id":2,"amount":"40.00"}],
            "expected_allocation_revision":1,"tag_names":"luz, gas, luz"});
        let (status, result) = edit_movement(server, 10, &data);
        assert_eq!(status, 200, "{result}");
        let snapshot = || {
            db.query_row(
            "SELECT category_id,allocation_revision,
                (SELECT group_concat(id) FROM (SELECT id FROM ledger_transactionallocation WHERE transaction_id=10 ORDER BY position)),
                (SELECT COUNT(*) FROM ledger_transaction_tags WHERE transaction_id=10)
            FROM ledger_transaction WHERE id=10",[],
            |r| Ok((r.get::<_,Option<i64>>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,i64>(3)?))
        ).unwrap()
        };
        assert_eq!(snapshot(), (None, 1, "31,32".into(), 2));
        assert_eq!(result["transaction"].get("category"), Some(&Value::Null));
        let mut retry = data;
        retry["expected_allocation_revision"] = json!(0);
        assert_eq!(edit_movement(server, 10, &retry).0, 200);
        assert_eq!(snapshot(), (None, 1, "31,32".into(), 2));
    });
}

#[test]
fn single_part_uses_the_pre_edit_revision_and_rejects_stale_category_or_amount() {
    with_ledger(|server, db| {
        db.execute_batch(
            "INSERT INTO ledger_transaction(id,kind,amount,account_id,date,description,category_id,notes,
                source,fingerprint,archived,created_at,updated_at,allocation_revision) VALUES
                (10,'expense',100,1,'2026-03-01','Prueba',1,'','manual','one',0,'2026-03-01','2026-03-01',2);
             INSERT INTO ledger_monthlyfinancialaggregate(month,basis,income,gross_expense,refunds_applied,extra_income,payload,dirty,dirty_version)
                VALUES ('2026-03-01','all',0,100,0,0,'{}',0,7);"
        ).unwrap();
        let stored = || {
            db.query_row(
            "SELECT category_id,amount,allocation_revision,
                    (SELECT count(*) FROM ledger_tag),(SELECT dirty FROM ledger_monthlyfinancialaggregate)
             FROM ledger_transaction WHERE id=10",[],
            |r| Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?,r.get::<_,i64>(3)?,r.get::<_,bool>(4)?))
        ).unwrap()
        };
        for (category, amount) in [(2, 100), (1, 80)] {
            let payload = json!({"category":category,"amount":amount,"tag_names":"obsoleta",
                "allocations":[{"category_id":category,"amount":amount}],"expected_allocation_revision":0});
            let (status, error) = edit_movement(server, 10, &payload);
            assert_eq!(status, 409, "{error}");
            assert_eq!(error["code"], "stale_allocation_revision");
            assert_eq!(stored(), (1, 100, 2, 0, false));
        }
        let payload = json!({"category":2,"amount":"80.00","tag_names":"real",
            "allocations":[{"category_id":2,"amount":"80.00"}],"expected_allocation_revision":2});
        for _ in 0..2 {
            assert_eq!(edit_movement(server, 10, &payload).0, 200);
            assert_eq!(stored(), (2, 80, 3, 1, true));
        }
    });
}

#[test]
fn an_inactive_category_can_be_kept_but_not_assigned_on_edit() {
    with_ledger(|server, db| {
        db.execute_batch(
            "INSERT INTO ledger_transaction(id,kind,amount,account_id,date,description,category_id,notes,
                source,fingerprint,archived,created_at,updated_at,allocation_revision) VALUES
                (10,'expense',100,1,'2026-03-01','Prueba',2,'','manual','one',0,'2026-03-01','2026-03-01',0);
             UPDATE ledger_category SET active=0 WHERE id=2;",
        ).unwrap();
        let (status, kept) = edit_movement(server, 10, &json!({"notes":"Revisado"}));
        assert_eq!(status, 200, "{kept}");
        assert_eq!(kept["transaction"]["category"]["id"], 2);
        assert_eq!(kept["transaction"]["notes"], "Revisado");
        assert_eq!(edit_movement(server, 10, &json!({"category":"2"})).0, 200);
        assert_eq!(edit_movement(server, 10, &json!({"category":""})).0, 200);
        assert_eq!(edit_movement(server, 10, &json!({"category":2})).0, 400);
    });
}

#[test]
fn missing_tag_updates_preserve_legacy_names_and_failed_replacements_roll_back() {
    with_ledger(|server, db| {
        db.execute_batch(
            "INSERT INTO ledger_transaction(id,kind,amount,account_id,date,description,category_id,notes,
                source,fingerprint,archived,created_at,updated_at,allocation_revision) VALUES
                (10,'expense',100,1,'2026-03-01','Prueba',1,'','manual','one',0,'2026-03-01','2026-03-01',2);
             INSERT INTO ledger_tag(id,name) VALUES (10,'Casa, campo');
             INSERT INTO ledger_transaction_tags(id,transaction_id,tag_id) VALUES (18,10,10);
             CREATE TRIGGER skip_tag BEFORE INSERT ON ledger_transaction_tags WHEN NEW.tag_id<>10
                BEGIN SELECT RAISE(IGNORE); END;"
        ).unwrap();
        let tags = || {
            db.query_row(
            "SELECT count(*),min(link.id),min(tag.name),min(t.description),(SELECT count(*) FROM ledger_tag)
             FROM ledger_transaction_tags link JOIN ledger_tag tag ON tag.id=link.tag_id
             JOIN ledger_transaction t ON t.id=link.transaction_id WHERE t.id=10",[],
            |r| Ok((r.get::<_,i64>(0)?,r.get::<_,Option<i64>>(1)?,r.get::<_,Option<String>>(2)?,r.get::<_,Option<String>>(3)?,r.get::<_,i64>(4)?))
        ).unwrap()
        };
        assert_eq!(
            edit_movement(server, 10, &json!({"description":"Editado"})).0,
            200
        );
        let kept = (
            1,
            Some(18),
            Some("Casa, campo".into()),
            Some("Editado".into()),
            1,
        );
        assert_eq!(tags(), kept);
        let edit = json!({"description":"Incompleto","tag_names":"gas,agua"});
        assert_eq!(edit_movement(server, 10, &edit).0, 500);
        assert_eq!(tags(), kept);
        assert_eq!(edit_movement(server, 10, &json!({"tag_names":""})).0, 200);
        assert_eq!(tags(), (0, None, None, None, 1));
    });
}

#[test]
fn recategorizing_a_batch_orders_deduplicates_and_rolls_back_ignored_updates() {
    with_ledger(|server, db| {
        db.execute_batch("INSERT INTO ledger_transaction (id,kind,amount,account_id,date,description,category_id,notes,
            source,fingerprint,archived,created_at,updated_at,allocation_revision) VALUES
            (1,'expense',1,1,'2026-03-01','uno',1,'','manual','one',0,'2026-03-01','2026-03-01',0),
            (2,'expense',2,1,'2026-03-02','dos',1,'','manual','two',0,'2026-03-01','2026-03-01',0);
            CREATE TRIGGER skip_second BEFORE UPDATE OF category_id ON ledger_transaction WHEN NEW.id=2
            BEGIN SELECT RAISE(IGNORE); END;").unwrap();
        let body = json!({"rows":["2",1,2],"category":"4"});
        let token = imports_csrf(server);
        let post = |value: &Value| {
            submit_with_token(
                server,
                "POST",
                "/api/transactions/bulk-category/",
                value,
                &token,
            )
        };
        assert_eq!(post(&body).status, 500);
        let first = || {
            db.query_row(
                "SELECT count(*) FROM ledger_transaction WHERE category_id=1",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap()
        };
        assert_eq!(first(), 2);
        db.execute_batch("DROP TRIGGER skip_second").unwrap();
        assert_eq!(post(&json!({"rows":["01"],"category":4})).status, 400);
        assert_eq!(post(&json!({"rows":[2,1,3],"category":4})).status, 400);
        assert_eq!(first(), 2);
        let response = post(&body);
        assert_eq!(response.status, 200);
        assert_eq!(
            response.json(),
            json!({"ok":true,"updated":[1,2],"message":"2 movimientos recategorizados."})
        );
        assert_eq!(first(), 0);
        let updated: i64 = db
            .query_row(
                "SELECT count(*) FROM ledger_transaction WHERE id IN (1,2) AND category_id=4",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(updated, 2);
    });
}

#[test]
fn csv_upload_keeps_last_file_and_validation_order_without_partial_batches() {
    with_ledger(|server, db| {
        let token = imports_csrf(server);
        let cookie = format!("csrftoken={token}");
        let post = |path, kind, body: &[u8]| {
            server.exchange("POST", path, Some(kind), body, Some(&cookie), Some(&token))
        };
        let profile = || {
            post(
                "/api/import-profiles/",
                "application/json",
                br#"{"name":"import-test"}"#,
            )
        };
        let created = profile();
        assert_eq!(created.status, 201);
        let profile_id = created.json()["profile"]["id"].as_i64().unwrap();
        let duplicate = profile();
        assert_eq!(duplicate.status, 400);
        assert_eq!(
            duplicate.json()["errors"]["__all__"][0],
            "Ya existe un perfil con ese nombre."
        );

        let upload = |account: i64, valid_last: bool, chunked: bool| {
            let mut body = b"--chunk\r\nContent-Disposition: form-data; name=file; filename=\"large.csv\"\r\n\r\n".to_vec();
            body.extend(std::iter::repeat_n(
                b'0',
                csv_import::MAX_UPLOAD_BYTES + 32 * 1024,
            ));
            if valid_last {
                body.extend_from_slice(b"\r\n--chunk\r\nContent-Disposition: form-data; name=file; filename=\"second.csv\"\r\n\r\ndate,description,amount,category,subcategory\n2026-03-20,Synthetic,-1.23,Comida,");
            }
            body.extend_from_slice(format!(
                "\r\n--chunk\r\nContent-Disposition: form-data; name=profile\r\n\r\n{profile_id}\r\n\
                --chunk\r\nContent-Disposition: form-data; name=account\r\n\r\n{account}\r\n--chunk--\r\n"
            ).as_bytes());
            if !chunked {
                return post(
                    "/api/imports/upload/",
                    "multipart/form-data; boundary=chunk",
                    &body,
                );
            }
            use std::io::Write;
            let headers = format!(
                "POST /api/imports/upload/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\
                 Transfer-Encoding: chunked\r\nContent-Type: multipart/form-data; boundary=chunk\r\n\
                 Cookie: {cookie}\r\nX-CSRFToken: {token}\r\n\r\n"
            );
            server.send_http(&headers, |stream| {
                for chunk in body.chunks(32 * 1024 - 1) {
                    write!(stream, "{:X}\r\n", chunk.len()).unwrap();
                    stream.write_all(chunk).unwrap();
                    stream.write_all(b"\r\n").unwrap();
                }
                stream.write_all(b"0\r\n\r\n").unwrap();
            })
        };
        let invalid = upload(2, false, false);
        assert_eq!(invalid.status, 400);
        assert_eq!(
            invalid.json()["errors"]["account"][0],
            "Selecciona una cuenta válida."
        );
        let large = upload(1, false, false);
        assert_eq!(large.status, 400);
        assert_eq!(
            large.json()["errors"]["file"][0],
            "El CSV no puede superar 5 MB."
        );
        let chunked = upload(1, false, true);
        assert_eq!(chunked.status, large.status);
        assert_eq!(chunked.json(), large.json());
        let batches = || {
            db.query_row("SELECT COUNT(*) FROM ledger_importbatch", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap()
        };
        assert_eq!(batches(), 0);
        let saved = upload(1, true, true);
        assert_eq!(saved.status, 201, "{}", saved.json());
        assert_eq!(saved.json()["batch"]["filename"], "second.csv");
        assert_eq!(batches(), 1);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM ledger_importrow", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );

        db.execute_batch(
            "CREATE TRIGGER broken_profile BEFORE INSERT ON ledger_importprofile
            BEGIN SELECT RAISE(FAIL,'profile write failed'); END;",
        )
        .unwrap();
        let failed = profile();
        assert_eq!(failed.status, 500, "{}", failed.json());
        let error = failed.json();
        assert_eq!(error["ok"], false);
        assert_eq!(error["code"], "csv_profile");
        assert_eq!(
            error["errors"]["__all__"][0],
            "No se pudo completar la revisión."
        );
        assert!(!error.to_string().contains("profile write failed"));
    });
}

#[test]
fn csv_http_distinguishes_invalid_rows_from_storage_errors_and_stale_edits() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        let token = imports_csrf(server);
        let post = |path, data: Value, status| {
            let response = submit_with_token(server, "POST", path, &data, &token);
            assert_eq!(response.status, status, "{path}: {}", response.json());
            assert_eq!(response.json()["ok"], status == 200);
            response.json()
        };
        let confirm = "/api/import-rows/1/force/";
        post("/api/import-rows/1/confirm/", json!({}), 400);
        post("/api/import-rows/99/force/", json!({}), 404);
        db.execute_batch(
            "CREATE TRIGGER unavailable BEFORE UPDATE OF status ON ledger_importrow
             WHEN NEW.id=3 BEGIN SELECT RAISE(ABORT, 'write failed'); END;",
        )
        .unwrap();
        post(
            "/api/imports/1/bulk/",
            json!({"action":"force","rows":[1,3]}),
            500,
        );
        let state = |id| {
            db.query_row(
            "SELECT status,category_id,transaction_id IS NOT NULL FROM ledger_importrow WHERE id=?1",
            [id], |r| Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,bool>(2)?))
        ).unwrap()
        };
        assert_eq!(state(1), ("pending".into(), 3, false));
        assert_eq!(state(3), ("pending".into(), 2, false));
        db.execute_batch("DROP TRIGGER unavailable;").unwrap();
        let first = post(confirm, json!({"category":1}), 200);
        assert_eq!(post(confirm, json!({"category":4}), 200), first);
        post("/api/import-rows/1/category/", json!({"category":4}), 409);
        assert_eq!(state(1), ("imported".into(), 1, true));

        // A previous import might have left a single allocation outside normal writes.
        db.execute(
            "DELETE FROM ledger_transactionallocation WHERE transaction_id=3 AND position=1",
            [],
        )
        .unwrap();
        post("/api/import-rows/2/category/", json!({"category":5}), 409);
        let bulk = post(
            "/api/imports/1/bulk/",
            json!({"action":"force","rows":[2],"categories":{"2":5}}),
            200,
        );
        assert_eq!(bulk["failed"], json!([2]));
        assert_eq!(state(2), ("pending".into(), 2, true));
    });
}

#[test]
fn latest_bank_attempt_is_separate_from_success_booking_and_each_account_checkpoint() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        db.execute_batch(
            "UPDATE ledger_bankconnection SET status='authorized', sync_status='error',
               last_synced_at='2026-01-03 15:00:00',last_error='Synthetic error';
             INSERT INTO ledger_banksyncrun(connection_id,status,imported_count,pending_count,error,started_at,finished_at)
               VALUES (1,'completed',4,2,'','2026-01-03 14:59:00','2026-01-03 15:00:00'),
                      (1,'failed',0,2,'Synthetic error','2026-01-04 23:01:00','2026-01-04 23:02:00');
             UPDATE ledger_bankaccount SET last_transaction_date='2026-01-05';
             INSERT INTO ledger_bankaccount
               (remote_uid,display_name,currency,account_id,connection_id,
                remote_balance_currency,remote_balance_type,identification_hash,verified_daily_closes)
               VALUES ('sibling','Otra','EUR',2,1,'EUR','','','[]');",
        ).unwrap();
        let basic = get(server, "/api/accounts/1/", 200);
        assert!(basic["connection"].get("last_attempt_at").is_none());
        assert!(
            basic["bank_daily_reconciliation"]
                .get("last_booking_date")
                .is_none()
        );
        let first = included(server, "/api/accounts/1/", "actions");
        let second = included(server, "/api/accounts/2/", "actions");
        let overview = included(server, "/api/bootstrap/", "overview");
        for bank in [
            &first["connection"],
            &second["connection"],
            &overview["connections"][0],
        ] {
            assert_eq!(bank["last_attempt_at"], "2026-01-05T00:01:00+01:00");
            assert_eq!(bank["last_synced_at"], "2026-01-03T16:00:00+01:00");
            assert_eq!(bank["sync_status"], "error");
        }
        assert_eq!(
            first["account"]["bank_link"]["last_transaction_date"],
            "2026-01-05"
        );
        assert_eq!(
            first["bank_daily_reconciliation"]["last_booking_date"],
            "2026-01-03"
        );
        assert_eq!(second["account"]["bank_link"]["last_transaction_date"], "");
        assert_eq!(
            second["bank_daily_reconciliation"].get("last_booking_date"),
            Some(&Value::Null)
        );
        assert_eq!(overview["metrics"]["total_balance"], -7.17);
    });
}

#[test]
fn extended_reads_are_explicit_and_keep_the_same_financial_values() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        let include = |path: &str, name: &str| included(server, path, name);
        let basic = get(server, "/api/bootstrap/", 200);
        let overview = include("/api/bootstrap/", "overview");
        assert!(basic.get("monthly_report").is_none());
        assert!(basic["accounts"][0].get("transaction_count").is_none());
        assert_eq!(overview["monthly_report"]["basis"], "all");
        assert_eq!(overview["metrics"], basic["metrics"]);
        assert_eq!(overview["metrics"]["total_balance"], -7.17);
        assert_eq!(overview["accounts"][0]["transaction_count"], 2);
        assert!(basic.get("inactive_accounts").is_none());
        assert_eq!(ids(&overview["accounts"]), [1]);
        assert_eq!(ids(&overview["inactive_accounts"]), [2]);
        assert_eq!(overview["inactive_accounts"][0]["transaction_count"], 0);
        assert_eq!(overview["inactive_accounts"][0]["active"], false);
        assert_eq!(overview["connections"][0]["can_sync"], false);
        assert!(
            get(server, "/api/accounts/1/", 200)["connection"]
                .get("can_sync")
                .is_none()
        );
        let detail = include("/api/accounts/1/", "actions");
        assert_eq!(detail["connection"]["can_sync"], false);
        assert_eq!(detail["account"]["balance"], -7.17);
        assert_eq!(
            detail["account"]["balance"],
            overview["accounts"][0]["balance"]
        );
        db.execute("UPDATE ledger_bankconnection SET status='authorized'", [])
            .unwrap();
        assert_eq!(
            include("/api/accounts/1/", "actions")["connection"]["can_sync"],
            true
        );

        let bank = include("/api/bank-review/", "review");
        let csv = include("/api/imports/1/rows/", "review");
        assert_eq!(bank["summary"]["net"], 2.74);
        for (path, rows, key) in [
            ("/api/bank-review/", &bank, "rows"),
            ("/api/imports/1/rows/", &csv, "results"),
        ] {
            let basic = get(server, path, 200);
            assert!(basic.get("summary").is_none());
            assert!(basic[key][0].get("comparison").is_none());
            assert!(basic[key][0].get("review").is_none());
            assert_eq!(ids(&rows[key]), ids(&basic[key]));
            assert!(rows[key][0].get("comparison").is_some());
            assert_eq!(rows[key][0]["review"]["can_select"], false);
        }
    });
}

#[test]
fn review_queues_preserve_split_refund_rule_bounds_and_source_order() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        let bank = get(server, "/api/bank-review/", 200);
        let csv = get(server, "/api/imports/1/rows/?page=99", 200);
        assert_eq!(ids(&bank["refund_candidates"]), [2, 1]);
        assert!(bank["refund_candidates"][1].get("can_allocate").is_none());
        assert_eq!(ids(&bank["unlinked_transfers"]), [3]);
        assert_eq!(ids(&bank["categories"]), [1, 2, 4, 5, 6]);
        assert_eq!(ids(&csv["categories"]), [1, 4, 2, 6, 5]);
        assert_eq!(ids(&bank["rows"]), [2, 1]);
        assert_eq!(ids(&csv["results"]), [2, 1, 3]);
        for rows in [&bank["rows"], &csv["results"]] {
            assert_eq!(rows[0].get("category"), Some(&Value::Null));
            assert_eq!(rows[0]["category_rule_matches"], json!([]));
            assert_eq!(rows[0]["reopened_refund"]["id"], 2);
            let parts = &rows[0]["reopened_split"]["allocations"];
            assert_eq!(parts[0]["amount"], 1.01);
            assert_eq!(parts[1]["category"]["id"], 3);
            assert_eq!(rows[1]["category"]["active"], false);
            let rules = &rows[1]["category_rule_matches"];
            assert_eq!(ids(rules), [2, 1]);
            assert_eq!(rules[1]["amount_max"], 0.29);
            assert_eq!(rules[0]["category"], rows[1]["category"]);
        }
        assert_eq!(ids(&csv["results"][2]["category_rule_matches"]), [2]);
        assert_eq!(bank["rows"][1]["suggested_category"]["id"], 3);
    });
}

#[test]
fn review_validates_only_bounds_of_matching_rules_and_respects_the_split_contract() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        db.execute_batch(
            "UPDATE ledger_categoryrule SET amount_min = 'invalid' WHERE id IN (3,4);
             UPDATE ledger_transactionallocation SET category_id = NULL WHERE position = 1;",
        )
        .unwrap();
        let bank = get(server, "/api/bank-review/", 200);
        let csv = get(server, "/api/imports/1/rows/", 200);
        for row in [&bank["rows"][0], &csv["results"][0]] {
            assert_eq!(row["id"], 2);
            assert_eq!(row.get("category"), Some(&Value::Null));
            assert_eq!(row["category_rule_matches"], json!([]));
            assert_eq!(row["reopened_refund"]["id"], 2);
            let parts = &row["reopened_split"]["allocations"];
            assert_eq!(parts.as_array().unwrap().len(), 2);
            assert_eq!(parts[0]["amount"], 1.01);
            assert_eq!(parts[0]["category"]["id"], 2);
            assert_eq!(parts[1]["amount"], 2.02);
            assert_eq!(parts.pointer("/1/category"), Some(&Value::Null));
        }
        db.execute(
            "DELETE FROM ledger_transactionallocation WHERE position=1",
            [],
        )
        .unwrap();
        get(server, "/api/imports/1/rows/", 500);
        db.execute("UPDATE ledger_categoryrule SET active=0 WHERE id=4", [])
            .unwrap();
        let csv = get(server, "/api/imports/1/rows/", 200);
        assert!(csv["results"][0].get("reopened_split").is_none());
        assert_eq!(csv["results"][0]["reopened_refund"]["id"], 2);
        db.execute(
            "UPDATE ledger_categoryrule SET amount_min='invalid' WHERE id=1",
            [],
        )
        .unwrap();
        get(server, "/api/bank-review/", 500);
        get(server, "/api/imports/1/rows/", 500);
    });
}

#[test]
fn dangling_refund_is_an_error_for_bank_review_and_omitted_from_csv() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        db.execute_batch(
            "PRAGMA foreign_keys = OFF;
             UPDATE ledger_transaction SET refund_for_id=999 WHERE id IN (3,4);
             PRAGMA foreign_keys = ON;",
        )
        .unwrap();
        get(server, "/api/bank-review/", 500);
        let csv = get(server, "/api/imports/1/rows/", 200);
        assert!(csv["results"][0].get("reopened_refund").is_none());
        assert_eq!(csv["results"][0]["reopened_split"]["transaction_id"], 3);
    });
}

#[test]
fn review_ignores_rule_admin_metadata_and_keeps_prediction_and_date_policies() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        db.execute_batch(
            "UPDATE ledger_categoryrule SET application_count='unknown', normalized_description='unrelated' WHERE id=2;
             UPDATE ledger_category SET deactivated_at='bad-time' WHERE id=3;
             INSERT INTO ledger_categoryprediction
               (model_name,confidence,reason,status,created_at,updated_at,bank_transaction_id,category_id)
             VALUES ('first',0.61,'texto','suggested','2026-03-16','2026-03-16',1,2),
                    ('split',0.81,'','suggested','2026-03-16','2026-03-16',2,1),
                    ('other',0.75,'','suggested','2026-03-16','2026-03-16',3,3);
             UPDATE ledger_banktransaction SET category_id=NULL WHERE id=3;
             UPDATE ledger_importrow SET status='imported' WHERE id=3;"
        ).unwrap();
        let csv = get(server, "/api/imports/1/rows/", 200);
        assert_eq!(ids(&csv["results"][1]["category_rule_matches"]), [2, 1]);
        assert_eq!(csv["results"][1]["category"]["deactivated_at"], "bad-time");
        assert_eq!(csv["results"][2]["category_rule_matches"], json!([]));
        let bank = get(server, "/api/bank-review/", 200);
        assert_eq!(bank["rows"][0].get("prediction"), Some(&Value::Null));
        assert_eq!(
            bank["rows"][0].get("suggested_category"),
            Some(&Value::Null)
        );
        let row = &bank["rows"][1];
        assert_eq!(row["category"]["deactivated_at"], "");
        assert_eq!(
            row["category_rule_matches"][0]["category"]["deactivated_at"],
            "bad-time"
        );
        assert_eq!(row["prediction"]["category"]["id"], 2);
        assert_eq!(row["suggested_category"]["id"], 3);
        assert_eq!(bank["unlinked_transfers"][0]["suggested_category"]["id"], 3);
        get(server, "/api/category-rules/", 500);
    });
}

#[test]
fn review_rejects_a_broken_account_link_instead_of_dropping_the_bank_row() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        db.execute_batch(
            "PRAGMA foreign_keys = OFF;
             UPDATE ledger_banktransaction SET bank_account_id=999 WHERE id=2;
             PRAGMA foreign_keys = ON;",
        )
        .unwrap();
        get(server, "/api/bank-review/", 500);
    });
}

#[test]
fn palette_search_finds_accented_names_and_keeps_wildcards_literal() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        db.execute_batch(
            "UPDATE ledger_account SET name='DÍA A DÍA' WHERE id=1;
             UPDATE ledger_category SET name='DÍA' WHERE id=1;
             UPDATE ledger_transaction SET description='DÍA 50%_extra' WHERE id=1;
             UPDATE ledger_transaction SET notes='DÍA 50xxx' WHERE id=2;",
        )
        .unwrap();
        let response = submit(server, "POST", "/api/search/", &json!({"query":"día"}));
        assert_eq!(response.status, 200);
        let result = response.json();
        let groups = result["groups"].as_array().unwrap();
        let names: Vec<_> = groups.iter().map(|g| g["id"].as_str().unwrap()).collect();
        assert_eq!(names, ["transactions", "accounts", "categories", "rules"]);
        assert_eq!(groups[0]["items"].as_array().unwrap().len(), 2);
        assert_eq!(groups[2]["items"].as_array().unwrap().len(), 3);
        let found = get(server, "/api/search/?q=50%25_", 200);
        assert_eq!(found["groups"][0]["items"].as_array().unwrap().len(), 1);
    });
}

#[test]
fn exact_description_matches_the_whole_concept_ignoring_accented_case() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        db.execute_batch(
            "UPDATE ledger_transaction SET description='CAFÉ' WHERE id=1;
             UPDATE ledger_transaction SET description='CAFÉ tercera planta' WHERE id=2;",
        )
        .unwrap();
        for filter in ["description=caf%C3%A9", "description=CAF%C3%89&q=caf"] {
            let rows = get(server, &format!("/api/transactions/?{filter}"), 200);
            assert_eq!(ids(&rows["results"]), [1], "{filter}");
        }
    });
}

#[test]
fn ledger_search_matches_tag_case_and_literal_backslashes() {
    with_ledger(|server, _| {
        for tags in [r"CAFÉ, viaje\tren", "viajetren"] {
            let payload = json!({"kind":"expense","amount":"10.03","description":"Billete",
                "account":1,"date":"2026-03-20","tag_names":tags});
            assert_eq!(
                submit(server, "POST", "/api/transactions/", &payload).status,
                201
            );
        }
        for q in ["viaje%5Ctren", "caf%C3%A9"] {
            let rows = get(server, &format!("/api/transactions/?q={q}"), 200);
            assert_eq!(ids(&rows["results"]), [1], "{q}");
            let found = get(server, &format!("/api/search/?q={q}"), 200);
            assert_eq!(found["groups"][0]["items"][0]["id"], "transaction:1");
        }
    });
}

#[test]
fn catalog_tree_and_active_options_have_distinct_orders_and_filters() {
    with_ledger(|server, db| {
        let catalog = get(server, "/api/categories/", 200);
        assert_eq!(ids(&catalog["categories"]), [4, 1, 6, 2, 3, 5]);
        assert_eq!(ids(&catalog["roots"]), [4, 1, 5]);
        assert_eq!(ids(&catalog["roots"][0]["children"]), [6]);
        assert_eq!(ids(&catalog["roots"][1]["children"]), [2, 3]);
        assert_eq!(catalog["roots"][2]["children"], json!([]));
        let options = get(server, "/api/options/", 200);
        assert_eq!(ids(&options["accounts"]), [1]);
        assert_eq!(ids(&options["categories"]), [1, 2, 4, 5, 6]);
        assert_eq!(options["categories"][1], catalog["categories"][3]);
        assert_eq!(options["categories"][1]["display_name"], "Comida · Pan");

        db.execute("UPDATE ledger_category SET name = '' WHERE id = 1", [])
            .unwrap();
        let options = get(server, "/api/options/", 200);
        assert_eq!(options["categories"][1]["display_name"], " · Pan");
        let matches = get(server, "/api/search/?q=pan", 200);
        assert_eq!(matches["groups"][0]["items"][0]["title"], " · Pan");
    });
}

#[test]
fn read_routes_apply_the_private_response_policy_to_successes_and_errors() {
    with_ledger(|server, _| {
        for (path, status) in [
            ("/api/accounts/", 200),
            ("/api/accounts/99/", 404),
            ("/api/budgets/copy-preview/", 400),
            ("/api/planning/?month=2026-01", 200),
            ("/api/statistics/", 200),
            ("/api/monthly-closes/?month=bad", 400),
            ("/api/subscription-reviews/", 405),
            ("/api/transactions/?q=%+f", 400),
        ] {
            get(server, path, status);
        }
    });
}

#[test]
fn recent_lists_bound_the_result_after_filtering_and_resolve_ties() {
    with_ledger(|server, db| {
        assert_eq!(get(server, "/api/accounts/1/", 200)["recent"], json!([]));
        db.execute_batch(
            "WITH RECURSIVE seq(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM seq WHERE id < 14)
             INSERT INTO ledger_transaction
               (id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,
                updated_at,account_id,allocation_revision,category_id,transfer_group)
             SELECT id,'expense',0.01,'2026-01-01','Prueba','','manual','limit-'||id,id=1,
                    CASE WHEN id=14 THEN '2026-01-02' ELSE '2026-01-01' END,
                    '2026-01-02',CASE WHEN id=3 THEN 2 ELSE 1 END,0,2,NULL FROM seq;
             UPDATE ledger_category SET deactivated_at='2026-07-01 09:00:00' WHERE id=2;",
        )
        .unwrap();
        let account = get(server, "/api/accounts/1/", 200);
        let home = get(server, "/api/bootstrap/", 200);
        assert_eq!(ids(&account["recent"]), [14, 2, 4, 5, 6, 7, 8, 9, 10, 11]);
        assert_eq!(ids(&home["recent"]), [14, 2, 3, 4, 5, 6, 7, 8]);
        assert_eq!(account["recent"][0]["account"]["balance"], 0.0);
        assert_eq!(account["account"]["balance"], -1.23);
        for response in [account, home] {
            assert_eq!(
                response["recent"][0]["category"]["deactivated_at"],
                "2026-07-01T11:00:00+02:00"
            );
        }
    });
}

#[test]
fn recent_lists_preserve_unrecognized_import_labels_and_stored_positions() {
    with_ledger(|server, db| {
        db.execute_batch(
            "INSERT INTO ledger_transaction
               (id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,
                updated_at,account_id,allocation_revision,transfer_group)
             VALUES (1,'expense',0.02,'2026-01-02','Importación','','old','legacy',0,'2026-01-01','2026-01-02',1,5,'');
             INSERT INTO ledger_transactionallocation(id,transaction_id,category_id,amount,position)
             VALUES (1,1,1,0.01,0),(2,1,2,0.01,70000);",
        ).unwrap();
        let account = get(server, "/api/accounts/1/", 200);
        let row = &account["recent"][0];
        assert_eq!(row["source_display"], "");
        assert_eq!(row["source"], "old");
        assert_eq!(row["is_transfer"], false);
        assert_eq!(row["allocation_revision"], 5);
        assert_eq!(row["allocations"][1]["position"], 70000);
        assert_eq!(row, &get(server, "/api/bootstrap/", 200)["recent"][0]);
    });
}

#[test]
fn linked_accounts_keep_bank_order_and_return_the_same_balance_in_detail() {
    with_ledger(|server, db| {
        db.execute_batch(
            "INSERT INTO ledger_bankconnection
               (id,bank_name,bank_country,session_id,status,last_error,created_at,sync_status)
               VALUES (1,'Prueba','ES','synthetic','active','','2026-01-02','');
             INSERT INTO ledger_bankaccount
               (id,remote_uid,display_name,currency,account_id,connection_id,
                remote_balance_currency,remote_balance_type,identification_hash,verified_daily_closes)
               VALUES (1,'a','Alfa','EUR',1,1,'EUR','','','[]'),
                      (2,'b','Zeta','EUR',2,1,'EUR','','','[]');",
        ).unwrap();
        let all = get(server, "/api/accounts/", 200);
        assert_eq!(ids(&all["accounts"]), [2, 1]);
        let linked = &all["connections"][0]["accounts"];
        assert_eq!(ids(linked), [1, 2]);
        assert!(linked[0].get("transaction_count").is_none());
        assert!(all["connections"][0].get("can_sync").is_none());
        for (index, account_id) in [1, 2].into_iter().enumerate() {
            let detail = get(server, &format!("/api/accounts/{account_id}/"), 200);
            assert_eq!(detail["connection"]["accounts"], *linked);
            assert_eq!(detail["account"], linked[index]);
        }
    });
}

#[test]
fn a_concurrent_commit_cannot_mix_old_allocations_with_a_new_transaction() {
    use backend_rust::transaction_queries::transaction_json_by_id;
    use rusqlite::functions::FunctionFlags;

    with_ledger(|_, db| {
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             INSERT INTO ledger_transaction
               (id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,
                updated_at,account_id,allocation_revision)
             VALUES (1,'expense',3.03,'2026-01-04','Antes','','manual','a',0,'2026-01-04','2026-01-04',1,1);
             INSERT INTO ledger_transactionallocation(id,transaction_id,category_id,amount,position)
               VALUES (1,1,2,3.03,0);",
        ).unwrap();
        let writer = Connection::open(db.path().unwrap()).unwrap();
        // Trigger the other connection inside the allocation read, before the
        // transaction row is selected. No sleeps or timing assumptions.
        db.create_scalar_function("commit_change", 1, FunctionFlags::SQLITE_UTF8, move |ctx| {
            writer.execute_batch(
                "BEGIN;
                 UPDATE ledger_transaction SET description='Después',allocation_revision=2 WHERE id=1;
                 UPDATE ledger_transactionallocation SET category_id=3 WHERE id=1;
                 COMMIT;"
            )?;
            ctx.get::<i64>(0)
        }).unwrap();
        db.execute_batch(
            "CREATE TEMP VIEW ledger_transactionallocation AS
             SELECT id,transaction_id,commit_change(category_id) AS category_id,amount,position
             FROM main.ledger_transactionallocation;",
        )
        .unwrap();
        let before = transaction_json_by_id(db, 1).unwrap().unwrap();
        assert_eq!(before["description"], "Antes");
        assert_eq!(before["allocations"][0]["category"]["id"], 2);
        db.execute_batch("DROP VIEW temp.ledger_transactionallocation")
            .unwrap();
        let after = transaction_json_by_id(db, 1).unwrap().unwrap();
        assert_eq!(after["description"], "Después");
        assert_eq!(after["allocations"][0]["category"]["id"], 3);
    });
}

#[test]
fn recent_movements_keep_their_own_order_permissions_and_related_rows() {
    with_ledger(|server, db| {
        db.execute_batch(
            "INSERT INTO ledger_bankconnection
               (id,bank_name,bank_country,session_id,status,last_error,created_at,sync_status)
               VALUES (1,'Prueba','ES','synthetic','active','','2026-01-02','');
             INSERT INTO ledger_bankaccount
               (id,remote_uid,display_name,currency,account_id,connection_id,
                remote_balance_currency,remote_balance_type,identification_hash,verified_daily_closes)
               VALUES (1,'test','Prueba','EUR',1,1,'EUR','','','[]');
             INSERT INTO ledger_tag(id,name) VALUES (1,'Fácil'),(2,'Casa');
             INSERT INTO ledger_transaction
               (id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,
                updated_at,account_id,allocation_revision,category_id,transfer_group,refund_for_id)
             VALUES
               (1,'expense',3.03,'2026-01-01','Comisión','','manual','a',0,'2026-01-01','2026-01-01',1,0,2,NULL,NULL),
               (2,'expense',3.03,'2026-01-02','Compra','','csv','b',0,'2026-01-02','2026-01-02',1,0,2,NULL,NULL),
               (3,'transfer_out',5,'2026-01-03','Traspaso','','manual','c',0,'2026-01-03','2026-01-03',1,0,NULL,'pair',NULL),
               (4,'transfer_in',5,'2026-01-03','Traspaso','','manual','d',0,'2026-01-03','2026-01-03',2,0,NULL,'pair',NULL),
               (5,'expense',3.03,'2026-01-04','Mixto','','enable_banking','e',0,'2026-01-04','2026-01-04',1,1,NULL,NULL,NULL),
               (6,'income',1,'2026-01-05','Devolución','','manual','f',0,'2026-01-05','2026-01-05',1,0,NULL,NULL,2),
               (7,'expense',12,'2026-01-06','Archivado','','manual','g',1,'2026-01-06','2026-01-06',1,0,2,NULL,NULL);
             INSERT INTO ledger_transactionallocation(id,transaction_id,category_id,amount,position)
               VALUES (1,5,3,2.02,1),(2,5,2,1.01,0);
             INSERT INTO ledger_attachment(id,file,original_name,content_type,uploaded_at,transaction_id)
               VALUES (1,'f','recibo.pdf','application/pdf','2026-01-02',5);
             INSERT INTO ledger_transaction_tags(transaction_id,tag_id) VALUES (5,1),(5,2);
             INSERT INTO ledger_banktransaction
               (id,remote_id,booking_date,description,amount,kind,currency,fingerprint,
                possible_duplicate,possible_transfer,status,raw_summary,created_at,bank_account_id,
                balance_after_currency,balance_after_conflicted,transaction_id,fee_transaction_id)
               VALUES (1,'test','2026-01-03','Banco',5,'expense','EUR','f',0,0,'imported','{}','2026-01-03',1,'',0,3,1);",
        ).unwrap();
        let account = get(server, "/api/accounts/1/", 200);
        let home = get(server, "/api/bootstrap/", 200);
        let ledger = get(server, "/api/transactions/", 200);
        let recent = &account["recent"];
        assert_eq!(ids(recent), [6, 5, 3, 2, 1]);
        assert_eq!(ids(&home["recent"]), [6, 5, 3, 4, 2, 1]);
        assert_eq!(recent[0]["refund_for_id"], 2);
        assert_eq!(recent[1]["signed_amount"], -3.03);
        assert_eq!(
            recent[1]["allocations"][0]["category"]["display_name"],
            "Comida · Pan"
        );
        assert_eq!(recent[1]["allocations"][1]["amount"], 2.02);
        assert_eq!(recent[1]["attachments"][0]["url"], "/adjuntos/1/");
        assert_eq!(recent[1]["tags"], json!(["Casa", "Fácil"]));
        assert_eq!(recent[1]["account"]["bank_link"]["display_name"], "Prueba");
        assert_eq!(recent[1]["can_reopen"], true);
        assert_eq!(recent[2]["can_reopen"], false);
        assert_eq!(recent[3]["can_reopen"], true);
        for row in recent.as_array().unwrap() {
            assert!(row.get("can_allocate").is_none());
            assert!(home["recent"].as_array().unwrap().contains(row));
            let mut item = ledger["results"]
                .as_array()
                .unwrap()
                .iter()
                .find(|other| other["id"] == row["id"])
                .unwrap()
                .clone();
            let fields = item.as_object_mut().unwrap();
            if row["id"] == 3 {
                assert_eq!(
                    fields.insert("can_reopen".into(), json!(false)),
                    Some(json!(true))
                );
            }
            if row["id"] == 1 {
                assert_eq!(fields.remove("can_allocate"), Some(json!(false)));
            }
            assert_eq!(item, *row);
        }
    });
}

#[test]
fn category_writes_never_report_success_before_commit_or_confuse_storage_with_duplicates() {
    with_ledger(|server, db| {
        let token = imports_csrf(server);
        let post = |name: &str| {
            let category =
                json!({"name":name, "kind":"expense","parent":1,"color":"#ccddee","active":true});
            submit_with_token(server, "POST", "/api/categories/", &category, &token)
        };
        let duplicate = post("Pan");
        assert_eq!(duplicate.status, 400);
        assert!(duplicate.json()["errors"]["name"].is_array());
        db.execute_batch(
            "CREATE TABLE commit_check(id INTEGER REFERENCES ledger_category(id) DEFERRABLE INITIALLY DEFERRED);
             CREATE TRIGGER reject_commit AFTER INSERT ON ledger_category WHEN NEW.name='Impago'
             BEGIN INSERT INTO commit_check VALUES (-1); END;
             CREATE TRIGGER reject_write BEFORE INSERT ON ledger_category WHEN NEW.name='Fallo'
             BEGIN SELECT RAISE(ABORT,'test storage error'); END;"
        ).unwrap();
        let commit = post("Impago");
        let unavailable = post("Fallo");
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM ledger_category", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            6
        );
        assert_eq!((commit.status, unavailable.status), (500, 500));
        assert_eq!(commit.json()["ok"], false);
        assert_eq!(unavailable.json()["ok"], false);
        let created = post("Café");
        assert_eq!(created.status, 201);
        assert_eq!(created.json()["category"]["name"], "Café");
        assert_eq!(created.json()["category"]["parent_id"], 1);
    });
}

#[test]
fn rule_changes_commit_only_after_readback_and_restore_the_order_on_failure() {
    with_ledger(|server, db| {
        let token = imports_csrf(server);
        let send =
            |method, route, body: Value| submit_with_token(server, method, route, &body, &token);
        let create = |description| {
            send(
                "POST",
                "/api/category-rules/",
                json!({
                    "description":description,"kind":"expense","category":2,"active":true,"priority":19
                }),
            )
        };
        db.execute_batch(
            "CREATE TRIGGER break_readback AFTER INSERT ON ledger_categoryrule
            WHEN NEW.description='No persistir' BEGIN
                UPDATE ledger_categoryrule SET application_count='illegible' WHERE id=NEW.id;
            END;",
        )
        .unwrap();
        let result = create("No persistir");
        assert_eq!(result.status, 500);
        assert_eq!(result.json()["error"], "Regla no disponible.");
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM ledger_categoryrule WHERE description='No persistir'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        let created = create("Conservar");
        assert_eq!(created.status, 201);
        let id = created.json()["rule"]["id"].as_i64().unwrap();
        for ids in [
            json!([id, 1234567]),
            json!([id, "01"]),
            json!([id, id.to_string()]),
        ] {
            let failed = send("PUT", "/api/category-rules/order/", json!({"rule_ids":ids}));
            assert_eq!(failed.status, 400);
            assert_eq!(
                db.query_row(
                    "SELECT priority FROM ledger_categoryrule WHERE id=?1",
                    [id],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
                19
            );
        }
    })
}

#[test]
fn monthly_close_commits_only_a_readable_version_and_recognizes_exact_retries() {
    with_ledger(|server, db| {
        db.execute_batch(
            "UPDATE ledger_account SET created_at='2026-01-02 00:00:00';
             CREATE TRIGGER reject_close BEFORE INSERT ON ledger_monthlyclose
             BEGIN SELECT RAISE(ABORT,'storage test'); END;
             CREATE TRIGGER break_version AFTER INSERT ON ledger_monthlyclose
             BEGIN UPDATE ledger_monthlyclose SET created_at='unreadable' WHERE id=NEW.id; END;",
        )
        .unwrap();
        let endpoint = "/api/monthly-closes/";
        let response = server.exchange(
            "GET",
            "/api/monthly-closes/?month=2026-02&basis=all",
            None,
            &[],
            None,
            None,
        );
        assert_eq!(response.status, 200, "{}", response.json());
        let token = response.cookie("csrftoken");
        let preview = &response.json()["preview"];
        let declarations = preview["issues"]
            .as_array()
            .unwrap()
            .iter()
            .map(|issue| {
                (
                    issue["key"].as_str().unwrap().to_owned(),
                    json!("Prueba mensual"),
                )
            })
            .collect::<serde_json::Map<_, _>>();
        let payload = json!({"month":"2026-02","basis":"all","idempotency_key":"00000000-0000-4000-8000-000000000005",
            "source_digest":preview["source_digest"],"declarations":declarations});
        let submit = |data: &Value| submit_with_token(server, "POST", endpoint, data, &token);
        let count = || {
            db.query_row("SELECT COUNT(*) FROM ledger_monthlyclose", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap()
        };
        let rejected = submit(&payload);
        assert_eq!(count(), 0);
        db.execute_batch("DROP TRIGGER reject_close;").unwrap();
        let inconsistent = submit(&payload);
        assert_eq!(
            (rejected.status, inconsistent.status, count()),
            (500, 500, 0)
        );
        db.execute_batch("DROP TRIGGER break_version;").unwrap();
        let created = submit(&payload);
        assert_eq!(created.status, 201, "{}", created.json());
        let retried = submit(&payload);
        assert_eq!(retried.status, 200);
        assert_eq!(retried.json()["created"], false);
        assert_eq!(created.json()["versions"], retried.json()["versions"]);
        assert_eq!(count(), 1);
        let current = || get(server, "/api/monthly-closes/?month=2026-02&basis=all", 200);
        assert_eq!(current()["versions"][0]["source_verification"], "current");
        db.execute_batch("UPDATE ledger_account SET opening_balance=2.03 WHERE id=1;")
            .unwrap();
        let next = current();
        assert_eq!(next["versions"][0]["source_verification"], "stale");
        let mut correction = payload.clone();
        correction["source_digest"] = next["preview"]["source_digest"].clone();
        assert_eq!(submit(&correction).status, 409);
        correction["idempotency_key"] = json!("7c6778fc-c564-4e8d-b81f-004474e46570");
        assert_eq!(submit(&correction).status, 400);
        correction["correction_reason"] = json!("Saldo inicial revisado");
        let revised = submit(&correction);
        assert_eq!(revised.status, 201, "{}", revised.json());
        let versions = &revised.json()["versions"];
        assert_eq!(versions[0]["source_verification"], "superseded");
        assert_eq!(
            versions[0]["report"],
            created.json()["versions"][0]["report"]
        );
        assert_eq!(versions[1]["version"], 2);
        assert_eq!(
            versions[1]["correction_reason"],
            correction["correction_reason"]
        );
        assert_eq!(versions[1]["source_verification"], "current");
        assert_eq!(submit(&correction).status, 200);
        assert_eq!(count(), 2);
        db.execute_batch(
            "UPDATE ledger_monthlyclose SET origin='portable_archive' WHERE version=2",
        )
        .unwrap();
        assert_eq!(current()["versions"][1]["source_verification"], "unknown");
    })
}

#[test]
fn monthly_close_includes_future_transfer_legs_but_ignores_archived_ones() {
    with_ledger(|server, db| {
        db.execute_batch(
            "UPDATE ledger_account SET created_at='2025-01-02 00:00:00';
             INSERT INTO ledger_transaction
             (id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,
              updated_at,account_id,allocation_revision,transfer_group) VALUES
             (1,'transfer_out',5.13,'2026-01-31','Salida','','manual','a',0,'2026-01-31','2026-01-31',1,0,'ABCDEF00112233445566778899001122'),
             (2,'transfer_in',5.13,'2026-02-01','Entrada','','manual','b',0,'2026-02-01','2026-02-01',2,0,'ABCDEF00112233445566778899001122');"
        ).unwrap();
        let preview =
            || get(server, "/api/monthly-closes/?month=2026-01&basis=all", 200)["preview"].clone();
        let transfers = |value: &Value| {
            value["issues"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|issue| issue["type"] == "transfer_inconsistent")
                .cloned()
                .collect::<Vec<_>>()
        };
        let complete = preview();
        assert!(transfers(&complete).is_empty());
        db.execute("UPDATE ledger_transaction SET amount=5.14 WHERE id=2", [])
            .unwrap();
        let mismatch = preview();
        assert_ne!(complete["source_digest"], mismatch["source_digest"]);
        let items = transfers(&mismatch);
        assert_eq!(items.len(), 1);
        assert_eq!(
            items[0]["key"],
            "transfer:abcdef00-1122-3344-5566-778899001122"
        );
        let legs = &items[0]["details"]["legs"];
        assert_eq!(legs[0]["amount"], "5.13");
        assert_eq!(legs[1]["amount"], "5.14");
        db.execute("UPDATE ledger_transaction SET archived=1 WHERE id=2", [])
            .unwrap();
        let incomplete = preview();
        assert_eq!(
            transfers(&incomplete)[0]["details"]["legs"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        db.execute(
            "UPDATE ledger_transaction SET archived=0,amount=5.13 WHERE id=2",
            [],
        )
        .unwrap();
        assert_eq!(complete, preview());
    })
}

#[test]
fn category_selection_errors_precede_write_contention() {
    with_ledger(|server, db| {
        let token = imports_csrf(server);
        db.execute_batch("BEGIN IMMEDIATE").unwrap();
        let statuses = [
            (
                "PUT",
                "/api/category-rules/order/",
                json!({"rule_ids":["01"]}),
            ),
            (
                "PUT",
                "/api/categories/order/",
                json!({"order":[{"id":2},{"id":"2"}]}),
            ),
            (
                "PUT",
                "/api/categories/favorites/",
                json!({"category_ids":[-1]}),
            ),
            (
                "POST",
                "/api/categories/merge/",
                json!({"source_ids":[3,3],"destination_id":2}),
            ),
            ("PUT", "/api/category-rules/order/", json!({"rule_ids":[1]})),
        ]
        .map(|(method, path, data)| submit_with_token(server, method, path, &data, &token).status);
        db.execute_batch("ROLLBACK").unwrap();
        assert_eq!(statuses, [400, 400, 400, 400, 503]);
    });
}

#[test]
fn failed_rule_readback_and_reorder_keep_the_json_contract() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        let token = imports_csrf(server);
        db.execute_batch(
            "CREATE TRIGGER disappear AFTER INSERT ON ledger_categoryrule
             BEGIN DELETE FROM ledger_categoryrule WHERE id=NEW.id; END;
             CREATE TRIGGER reject_order BEFORE UPDATE OF priority ON ledger_categoryrule
             BEGIN SELECT RAISE(ABORT,'storage test'); END;",
        )
        .unwrap();
        for (method, path, data) in [
            (
                "POST",
                "/api/category-rules/",
                json!({"kind":"expense","category":2,"description":"Efímera","active":true}),
            ),
            ("PUT", "/api/category-rules/order/", json!({"rule_ids":[1]})),
        ] {
            let response = submit_with_token(server, method, path, &data, &token);
            assert_eq!(response.status, 500);
            assert!(
                response
                    .header("Content-Type")
                    .unwrap()
                    .starts_with("application/json"),
                "{path}"
            );
            assert_eq!(response.json()["ok"], false);
        }
    })
}

#[test]
fn confirming_csv_invalidates_every_basis_for_the_movement_and_refunded_purchase_only() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        db.execute_batch(
            "UPDATE ledger_transaction SET date='2025-12-31' WHERE id=2;
             UPDATE ledger_importrow SET category_id=NULL WHERE id=2;
             INSERT INTO ledger_monthlyfinancialaggregate
               (month,basis,income,gross_expense,refunds_applied,extra_income,payload,dirty,dirty_version)
             SELECT m,b,0,0,0,0,'{}',0,7
               FROM (SELECT '2025-12-01' m UNION SELECT '2026-01-01' UNION SELECT '2026-02-01')
               CROSS JOIN (SELECT 'analytics' b UNION SELECT 'all');"
        ).unwrap();
        let token = imports_csrf(server);
        let confirm = |path| {
            let response = submit_with_token(server, "POST", path, &json!({}), &token);
            assert_eq!(response.status, 200, "{}", response.json());
        };
        let versions = || {
            db.prepare("SELECT dirty, dirty_version FROM ledger_monthlyfinancialaggregate ORDER BY month,basis")
            .unwrap().query_map([],|r|Ok((r.get::<_,bool>(0)?,r.get::<_,i64>(1)?))).unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap()
        };
        confirm("/api/import-rows/3/force/");
        let after_new = versions();
        confirm("/api/import-rows/2/force/");
        let after_refund = versions();
        confirm("/api/import-rows/2/force/");
        assert_eq!(versions(), after_refund);
        assert_eq!(
            after_new,
            [
                (false, 7),
                (false, 7),
                (true, 8),
                (true, 8),
                (false, 7),
                (false, 7)
            ]
        );
        assert_eq!(
            after_refund,
            [
                (true, 8),
                (true, 8),
                (true, 9),
                (true, 9),
                (false, 7),
                (false, 7)
            ]
        );
    })
}

fn seed_valid_months(db: &Connection) {
    db.execute_batch(
       "UPDATE ledger_account SET created_at='2025-01-01 00:00:00';
        INSERT INTO ledger_transaction(id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,account_id,allocation_revision,category_id,refund_for_id) VALUES
          (1,'expense',50,'2025-11-15','Zapatos','','manual','a',0,'2026-01-03','2026-01-03',1,0,2,NULL),
          (2,'expense',24,'2025-12-01','Pantalón','','manual','b',0,'2026-01-03','2026-01-03',1,0,2,NULL),
          (3,'income',20,'2026-01-10','Abono','','manual','c',0,'2026-01-10','2026-01-10',1,0,5,1),
          (4,'income',40,'2026-02-01','Otro abono','','manual','d',0,'2026-02-01','2026-02-01',1,0,5,1),
          (5,'income',12,'2026-03-01','Tercer abono','','manual','e',0,'2026-03-01','2026-03-01',1,0,5,2);
        INSERT INTO ledger_monthlyfinancialaggregate(month,basis,income,gross_expense,refunds_applied,extra_income,payload,dirty,dirty_version)
          SELECT m,b,0,0,0,0,'{}',0,4 FROM
              (SELECT '2025-11-01' m UNION SELECT '2025-12-01' UNION SELECT '2026-01-01'
               UNION SELECT '2026-02-01' UNION SELECT '2026-03-01' UNION SELECT '2026-04-01')
          CROSS JOIN (SELECT 'analytics' b UNION SELECT 'all');"
    ).unwrap();
}

#[test]
fn moving_a_refund_rebuilds_both_purchases_and_later_excess_income() {
    with_ledger(|server, db| {
        seed_valid_months(db);
        let check_income = |month: &str, expected: i64| {
            let report = get(
                server,
                "/api/statistics/?period=custom&date_from=2025-11-01&date_to=2026-03-31&basis=all",
                200,
            );
            let point = report["monthly_series"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["month"] == month)
                .unwrap();
            assert_eq!(point["income"], expected as f64);
            let detail = get(server, point["detail_url"].as_str().unwrap(), 200);
            assert_eq!(detail["summary"]["income"], point["income"]);
            assert_eq!(detail["daily_series"][0]["income"], point["income"]);
            let close = get(
                server,
                &format!("/api/monthly-closes/?month={month}&basis=all"),
                200,
            );
            let snapshot = &close["preview"]["report"];
            assert_eq!(snapshot["summary"]["income"], format!("{expected}.00"));
            let path = snapshot["source_movements_url"]
                .as_str()
                .unwrap()
                .replace("/?tab=transactions&", "/api/transactions/?");
            let page = get(server, &path, 200);
            assert_eq!(page["statistics_attribution"]["income"], point["income"]);
        };
        // The January refund of 20 initially consumes part of a 50 purchase.
        check_income("2026-02", 10);
        check_income("2026-03", 0);
        let token = imports_csrf(server);
        let reassign = |target: Value| {
            let response = submit_with_token(
                server,
                "PATCH",
                "/api/transactions/3/",
                &json!({"refund_for":target}),
                &token,
            );
            assert_eq!(response.status, 200, "{}", response.json());
            db.prepare(
                "SELECT substr(month,1,7) FROM ledger_monthlyfinancialaggregate WHERE dirty=1
                 AND dirty_version>4 GROUP BY month HAVING count(*)=2 ORDER BY month",
            )
            .unwrap()
            .query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
        };
        let moved = reassign(json!(2));
        // Move it to the 24 purchase. February's 40 now fits, March's 12 exceeds it by 8.
        check_income("2026-02", 0);
        check_income("2026-03", 8);
        let mut worker = Connection::open(db.path().unwrap()).unwrap();
        for _ in 0..5 {
            let result = backend_rust::financial_read_models::rebuild_dirty_financial_aggregates(
                &mut worker,
                1,
                None,
                None,
            )
            .unwrap();
            assert_eq!(result["rebuilt"], 2);
        }
        let march = backend_rust::financial_read_models::read_model_analysis(
            db,
            "2026-03-01",
            "2026-03-31",
            "all",
        )
        .unwrap()
        .unwrap();
        assert_eq!(march["summary"]["income"], "8.00");
        let cleared = reassign(Value::Null);
        check_income("2026-03", 0);
        assert_eq!(
            moved,
            ["2025-11", "2025-12", "2026-01", "2026-02", "2026-03"]
        );
        assert_eq!(cleared, ["2025-12", "2026-01", "2026-03"]);
    });
}

#[test]
fn changing_category_family_invalidates_reports_but_reordering_does_not() {
    with_ledger(|server, db| {
        seed_valid_months(db);
        let token = imports_csrf(server);
        db.execute("UPDATE ledger_category SET sort_order=3 WHERE id=2", [])
            .unwrap();
        let reorder = |parent| {
            let response = submit_with_token(
                server,
                "PUT",
                "/api/categories/order/",
                &json!({"order":[{"id":2,"parent_id":parent}]}),
                &token,
            );
            assert_eq!(response.status, 200, "{}", response.json());
            db.query_row("SELECT COUNT(*) FROM ledger_monthlyfinancialaggregate WHERE dirty=1 AND dirty_version=5",[],|row|row.get::<_,i64>(0)).unwrap()
        };
        assert_eq!(reorder(1), 0);
        let state: (i64, i64, i64) = db
            .query_row(
                "SELECT parent_id,sort_order,
                (SELECT count(*) FROM ledger_monthlyfinancialaggregate
                 WHERE dirty=0 AND dirty_version=4)
             FROM ledger_category WHERE id=2",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(state, (1, 0, 12));
        assert_eq!(reorder(4), 12);
        assert_eq!(reorder(4), 12);
    })
}

#[test]
fn close_keeps_integer_tenths_even_when_the_rate_exceeds_double_precision() {
    with_ledger(|server, db| {
        seed_valid_months(db);
        db.execute_batch("UPDATE ledger_transaction SET amount=300000000000.01 WHERE id=1;
             UPDATE ledger_transaction SET refund_for_id=NULL,amount=0.03,date='2025-11-15' WHERE id=3;
             UPDATE ledger_transaction SET archived=1 WHERE id=4;").unwrap();
        assert_eq!(
            backend_rust::ledger::balances::reconciliation_ledger_balance(db, 1, "2025-11-30")
                .unwrap(),
            -30000000000109
        );
        let stats = get(
            server,
            "/api/statistics/2025/11/?basis=all&date_from=2025-11-01&date_to=2025-11-30",
            200,
        );
        assert_eq!(
            stats["summary"]["savings_rate"].to_string(),
            "-999999999999933.3"
        );
        let data = get(server, "/api/monthly-closes/?month=2025-11&basis=all", 200);
        let report = &data["preview"]["report"];
        for level in [&report["summary"], &report["daily_series"][14]] {
            assert_eq!(level["income"], "0.03");
            assert_eq!(level["net_expense"], "300000000000.01");
            assert_eq!(level["savings_rate"], "-999999999999933.3");
        }
    })
}

#[test]
fn unavailable_ledger_does_not_turn_into_a_client_error_or_disclose_the_sql() {
    with_ledger(|server, db| {
        seed_valid_months(db);
        db.execute_batch("ALTER TABLE ledger_transaction RENAME TO movements_in_maintenance;")
            .unwrap();
        for path in [
            "/api/monthly-closes/?month=2025-11&basis=all",
            "/api/statistics/2025/11/?basis=all&date_from=2025-11-01&date_to=2025-11-30",
        ] {
            let reply = server.exchange("GET", path, None, &[], None, None);
            assert_eq!(reply.status, 500, "{path}");
            assert!(!String::from_utf8_lossy(&reply.body).contains("ledger_transaction"));
        }
    })
}

#[test]
fn admin_refund_edit_invalidates_the_former_purchase_inside_the_save() {
    use backend_rust_admin::{Identity, operator};
    with_ledger(|_, db| {
        seed_valid_months(db);
        db.execute_batch("INSERT INTO auth_user(id,password,is_superuser,username,last_name,email,is_staff,is_active,date_joined,first_name)
           VALUES(1,'!',1,'staff-test','','',1,1,'2025-11-15 00:00:00','');").unwrap();
        let mut writer = Connection::open(db.path().unwrap()).unwrap();
        let identity = Identity {
            user_id: 1,
            csrf_token: String::new(),
        };
        let form: operator::Form = [
            ("account", "1"),
            ("kind", "income"),
            ("amount", "20.00"),
            ("date", "2026-01-10"),
            ("description", "Abono"),
            ("category", "5"),
            ("source", "manual"),
            ("allocation_revision", "0"),
            ("refund_for", "2"),
        ]
        .into_iter()
        .map(|(key, value)| (key.to_owned(), vec![value.to_owned()]))
        .collect();
        match operator::save(
            &mut writer,
            &identity,
            ("ledger", "transaction"),
            Some(3),
            &form,
            None,
        )
        .unwrap()
        {
            operator::SaveResult::Saved { id, .. } => assert_eq!(id, 3),
            operator::SaveResult::Form(html) => panic!("{html}"),
        }
        let count:i64=db.query_row("SELECT COUNT(*) FROM ledger_monthlyfinancialaggregate WHERE dirty=1 AND dirty_version=5 AND month<'2026-04-01'",[],|row|row.get(0)).unwrap();
        assert_eq!(count, 10);
    })
}

#[test]
fn only_contention_invites_the_user_to_retry_a_subscription_decision() {
    with_ledger(|server, db| {
        let today = chrono::Utc::now()
            .with_timezone(&chrono_tz::Europe::Madrid)
            .date_naive();
        db.execute(
            "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<5)
             INSERT INTO ledger_transaction
             (kind,amount,date,description,notes,source,fingerprint,archived,created_at,
              updated_at,account_id,allocation_revision,category_id)
             SELECT 'expense',12,date(?1,'start of month','-'||i||' months'),'Cuota de cine',
                    '','manual','',0,?1,?1,1,0,1 FROM n",
            [today.to_string()],
        )
        .unwrap();
        let data = get(server, "/api/planning/", 200);
        let candidate = &data["subscription_candidates"][0];
        let decision = json!({
            "action":"dismiss", "account_id":1,
            "expected_revision":candidate["review_revision"],
            "normalized_description":candidate["normalized_description"],
            "evidence_signature":candidate["evidence_signature"],
        });
        let save = || submit(server, "POST", "/api/subscription-reviews/", &decision);
        db.execute_batch("BEGIN IMMEDIATE").unwrap();
        let busy = save();
        db.execute_batch("ROLLBACK").unwrap();
        assert_eq!(busy.status, 503);
        assert_eq!(busy.json()["code"], "review_busy");

        db.execute_batch(
            "CREATE TRIGGER reject_review BEFORE INSERT ON ledger_subscriptionreview
             BEGIN SELECT RAISE(ABORT,'invalid decision'); END;",
        )
        .unwrap();
        assert_eq!(save().status, 500);
        db.execute_batch("DROP TRIGGER reject_review").unwrap();
        assert_eq!(save().status, 201);
        assert_eq!(save().status, 200);
    });
}

#[test]
fn planning_keeps_the_selected_month_distinct_from_the_occurrence_cut() {
    with_ledger(|server, db| {
        db.execute_batch(
            "INSERT INTO ledger_recurringrule
             (id,name,kind,amount,account_id,category_id,frequency,day_of_month,start_date,end_date,notes,active)
             VALUES (1,'Uno','expense',10,1,1,'monthly',14,'2026-01-03','2026-01-31','',1),
                    (2,'Dos','expense',15,1,1,'monthly',14,'2026-01-03','2026-01-31','',1),
                    (3,'Pausa','expense',20,2,3,'monthly',10,'2026-01-03','2026-01-31','',0);
             INSERT INTO ledger_recurringoccurrence
             (id,rule_id,due_date,amount,status,reserve_consumed_amount,created_at)
             VALUES (20,1,'2026-01-14',10,'pending',0,'2026-01-01'),
                    (10,2,'2026-01-14',15,'pending',0,'2026-01-01'),
                    (30,3,'2026-01-10',20,'pending',0,'2026-01-01');
             INSERT INTO ledger_transaction
             (id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,
              updated_at,account_id,allocation_revision,category_id)
             VALUES (42,'expense',10,'2026-01-14','Uno','','manual','a',0,'2026-01-14','2026-01-14',1,0,1);"
        ).unwrap();
        let data = get(server, "/api/planning/?month=2026-01", 200);
        assert_eq!(ids(&data["accounts"]), [1]);
        assert_eq!(ids(&data["rules"]), [3, 2, 1]);
        assert_eq!(data["rules"][0]["category"]["id"], 3);
        assert_eq!(data["rules"][0]["account"]["id"], 2);
        assert_eq!(data["rules"][1]["affects_selected_month"], true);
        let pending = &data["occurrences"];
        assert_eq!(ids(pending), [10, 20]);
        let mut rule = data["rules"][1].clone();
        rule["affects_selected_month"] = json!(false);
        assert_eq!(pending[0]["rule"], rule);

        let token = imports_csrf(server);
        let send = |verb, path, body: &[u8]| {
            server.exchange(
                verb,
                path,
                Some("application/json"),
                body,
                Some(&format!("csrftoken={token}")),
                Some(&token),
            )
        };
        assert_eq!(send("PATCH", "/api/recurring-rules/99/", b"{").status, 404);
        assert_eq!(send("PATCH", "/api/recurring-rules/1/", b"{").status, 400);
        // Confirming Dos matches Uno on the same day. Its confirmation must survive Dos's 409.
        assert_eq!(
            send("POST", "/api/occurrences/10/confirm/", b"{}").status,
            409
        );
        let remaining = get(server, "/api/planning/?month=2026-01", 200);
        assert_eq!(ids(&remaining["occurrences"]), [10]);
        let matched = send("POST", "/api/occurrences/20/confirm/", b"{}");
        assert_eq!(matched.status, 200);
        assert_eq!(matched.json()["transaction"]["id"], 42);

        db.execute_batch(
            "CREATE TRIGGER broken_rule AFTER UPDATE OF name ON ledger_recurringrule
             BEGIN UPDATE ledger_recurringrule SET start_date='?' WHERE id=NEW.id; END;",
        )
        .unwrap();
        let response = send("PATCH", "/api/recurring-rules/1/", br#"{"name":"Cambio"}"#);
        assert_eq!(response.status, 500);
        let name: String = db
            .query_row(
                "SELECT name FROM ledger_recurringrule WHERE id=1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(name, "Uno");
    })
}

#[test]
fn savings_approval_signs_persisted_goals_and_rechecks_balance_before_writing() {
    with_ledger(|server, db| {
        db.execute_batch(
            "UPDATE ledger_account SET opening_balance=5 WHERE id=1;
             INSERT INTO ledger_savingsobjective
              (id,name,target_amount,target_date,priority,assigned_amount,archived,idempotency_key,revision,create_digest)
             VALUES (10,'Uno',8,'2027-01-31',3,1.25,0,'a',1,'a'),
                    (20,'Dos',9,'2027-02-28',1,1.75,0,'b',7,'b'),
                    (30,'Anterior',3,'2025-01-31',1,3.00,1,'c',2,'c');"
        ).unwrap();
        let response =
            server.exchange("GET", "/api/planning/?month=2026-01", None, &[], None, None);
        assert_eq!(response.status, 200);
        let token = imports_csrf(server);
        let goals = &response.json()["savings_objectives"];
        assert_eq!(ids(&goals["items"]), [20, 10, 30]);
        let original = &goals["summary"]["confirmation_token"];
        // SHA-256 of compact, sorted JSON in id order, including archived goals.
        assert_eq!(
            original,
            "f6a60dba0f14db94e99ac0f4775da834a432fa6d94b24d364d5b377d1068c4ab"
        );
        let allocate = |snapshot: Option<&Value>| {
            let mut fields = json!({"assigned_amount":"5.01","expected_revision":1});
            if let Some(value) = snapshot {
                fields["confirmed_snapshot"] = value.clone();
                fields["confirm_overallocation"] = json!(true);
            }
            submit_with_token(
                server,
                "PUT",
                "/api/planning/savings-objectives/10/allocation/",
                &fields,
                &token,
            )
        };
        let request = allocate(None);
        assert_eq!(request.status, 409);
        let proposed = &request.json()["summary"];
        assert_eq!(proposed["assigned_total"], json!(6.76));
        assert_eq!(proposed["confirmation_token"], *original);
        db.execute("UPDATE ledger_account SET opening_balance=6 WHERE id=1", [])
            .unwrap();
        let stale = allocate(Some(original));
        assert_eq!(stale.status, 409);
        assert_eq!(stale.json()["code"], "allocation_snapshot_changed");
        let revised = &stale.json()["summary"];
        assert_ne!(revised["confirmation_token"], *original);
        assert_eq!(revised["overallocated_by"], json!(0.76));
        let confirm = || allocate(Some(&revised["confirmation_token"]));
        let saved = confirm();
        assert_eq!(saved.status, 200);
        assert_eq!(saved.json()["objective"]["revision"], 2);
        assert_eq!(saved.json(), confirm().json());
    });
}
