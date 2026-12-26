use crate::{native, transaction_services::transaction_count};
use backend_rust::{
    attachments::UploadedAttachment,
    json_body::{ErrorPage, JsonResponse},
    transaction_api::{create_transaction_json, edit_transaction},
    transaction_queries::transaction_list_get_with_preference,
    transfers::post_transfer,
};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Barrier;

const A: &str = "da2100a5-377f-4f91-a032-000000000001";
const B: &str = "da2100a5-377f-4f91-a032-000000000002";
const C: &str = "da2100a5-377f-4f91-a032-000000000003";
fn coffee(key: &str) -> Value {
    json!({"idempotency_key":key,"amount":"2.80","description":"Coffee",
           "account":1,"date":"2026-03-20","kind":"expense","category":1})
}
fn submit(db: &mut Connection, data: &Value) -> JsonResponse {
    create_transaction_json(db, data, Path::new("."), Some(1)).unwrap()
}
fn patch(db: &mut Connection, data: &Value) -> JsonResponse {
    edit_transaction(db, 1, Ok(data), None, Path::new("."), Some(1)).unwrap()
}
fn current(db: &Connection) -> Value {
    let list = transaction_list_get_with_preference(db, "", Some(r#"include="actions""#));
    assert_eq!(list.status, 200, "{}", list.body);
    let row = list.body["results"][0].clone();
    assert!(row["edit_revision"].is_string(), "{row}");
    row
}

#[test]
fn one_key_is_bound_to_owner_content_operation_and_lifetime_of_the_ledger() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.sqlite");
    let mut db = native::copy_to_file(&native::with_expense_categories(), &path);
    let data = coffee(A);
    let mut legacy = data.clone();
    legacy.as_object_mut().unwrap().remove("idempotency_key");
    assert_eq!(submit(&mut db, &legacy).body["code"], "write_upgrade");
    for key in ["invalid", "da2100a-5377f-4f91-a032-000000000001"] {
        assert_eq!(submit(&mut db, &coffee(key)).status, 409);
    }
    let first = submit(&mut db, &data);
    assert_eq!(first.status, 201, "{}", first.body);
    drop(db);
    let mut db = Connection::open(path).unwrap();
    assert_eq!(submit(&mut db, &data).body, first.body);
    let compact = A.replace('-', "").to_ascii_uppercase();
    assert_eq!(submit(&mut db, &coffee(&compact)).body, first.body);
    assert_eq!(
        create_transaction_json(&mut db, &data, dir.path(), Some(2))
            .unwrap()
            .status,
        409
    );
    let mut other = data.clone();
    other["amount"] = json!("3.00");
    assert_eq!(submit(&mut db, &other).body["code"], "write_reused");
    let other = post_transfer(&mut db, data.to_string().as_bytes(), Some(1));
    assert_eq!(other.body["code"], "write_reused");
    assert_eq!(transaction_count(&db), 1);
    assert_eq!(submit(&mut db, &coffee(B)).status, 201);
    assert_eq!(transaction_count(&db), 2);
    db.execute("UPDATE ledger_transaction SET archived=1 WHERE id=1", [])
        .unwrap();
    assert_eq!(submit(&mut db, &data).status, 409);
    assert_eq!(transaction_count(&db), 2);
}

#[test]
fn competing_saves_commit_one_receipt_and_one_movement_or_pair() {
    for transfer in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("writers.db");
        let db = native::copy_to_file(&native::with_expense_categories(), &path);
        native::account(&db, 2, "Savings", "savings");
        db.pragma_update(None, "journal_mode", "WAL").unwrap();
        let barrier = Barrier::new(4);
        let write = || {
            let mut connection = Connection::open(&path).unwrap();
            connection
                .busy_timeout(std::time::Duration::from_secs(8))
                .unwrap();
            barrier.wait();
            let response = if transfer {
                let body = json!({"idempotency_key":A,"amount":"10","source_account":1,
                    "target_account":2,"date":"2026-03-20","description":"Savings"});
                post_transfer(&mut connection, body.to_string().as_bytes(), Some(1))
            } else {
                submit(&mut connection, &coffee(A))
            };
            assert_eq!(response.status, 201, "{}", response.body);
            response.body
        };
        std::thread::scope(|s| {
            let writers = (0..4).map(|_| s.spawn(write)).collect::<Vec<_>>();
            let receipts = writers
                .into_iter()
                .map(|t| t.join().unwrap())
                .collect::<Vec<_>>();
            assert!(receipts.iter().all(|r| r == &receipts[0]));
        });
        assert_eq!(transaction_count(&db), if transfer { 2 } else { 1 });
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM cents_write_receipt", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }
}

#[test]
fn all_orders_of_two_read_modify_writes_preserve_acknowledged_edits() {
    for order in ["AaBb", "BbAa", "ABab", "ABba", "BAab", "BAba"] {
        let mut db = native::with_expense_categories();
        native::movement(&db, 1, "expense", "12.00", "2026-03-20", Some(1), "Initial");
        let mut drafts = [Value::Null, Value::Null];
        let mut accepted = [false; 2];
        for action in order.chars() {
            let index = usize::from(action.eq_ignore_ascii_case(&'b'));
            if action.is_uppercase() {
                let row = current(&db);
                drafts[index] = json!({"expected_revision":row["edit_revision"],
                    "idempotency_key":([A,B][index]),"amount":if index==0 {json!("15.00")}else{row["amount"].clone()},
                    "description":if index==1 {json!("New")}else{row["description"].clone()}});
            } else {
                let response = patch(&mut db, &drafts[index]);
                if response.status == 200 {
                    accepted[index] = true;
                    assert_eq!(patch(&mut db, &drafts[index]).body, response.body);
                } else {
                    assert_eq!(response.status, 409, "{order} {}", response.body);
                    assert_eq!(response.body["code"], "write_stale");
                    assert_eq!(response.body["current"]["amount"], current(&db)["amount"]);
                }
            }
        }
        let row = current(&db);
        let [a, b] = accepted;
        assert!(a || b);
        assert_eq!(a && b, matches!(order, "AaBb" | "BbAa"));
        assert_eq!(row["amount"].as_f64(), Some(if a { 15.0 } else { 12.0 }));
        assert_eq!(row["description"], if b { "New" } else { "Initial" });
    }
}

#[test]
fn edit_snapshot_includes_tags_parts_contents_and_archive_even_without_a_new_timestamp() {
    let mut db = native::with_expense_categories();
    submit(&mut db, &coffee(A));
    assert_eq!(
        patch(&mut db, &json!({"idempotency_key":B,"notes":"changed"})).body["code"],
        "write_upgrade"
    );
    let first = current(&db);
    db.execute("UPDATE ledger_account SET name='Daily' WHERE id=1", [])
        .unwrap();
    assert_eq!(current(&db)["edit_revision"], first["edit_revision"]);
    let edit =
        json!({"expected_revision":first["edit_revision"],"idempotency_key":B,"notes":"changed"});
    db.execute("UPDATE ledger_transaction SET notes='other' WHERE id=1", [])
        .unwrap();
    assert_eq!(patch(&mut db, &edit).status, 409);
    let second = current(&db);
    let changes = json!({"expected_revision":second["edit_revision"],"idempotency_key":B,"tag_names":"lunch, evening"});
    assert_eq!(patch(&mut db, &changes).status, 200);
    let third = current(&db);
    assert_ne!(third["edit_revision"], second["edit_revision"]);
    let changes = json!({"expected_revision":third["edit_revision"],"idempotency_key":C,
        "expected_allocation_revision":0,"allocations":[{"category_id":1,"amount":"1.00"},{"category_id":2,"amount":"1.80"}]});
    let result = patch(&mut db, &changes);
    assert_eq!(result.status, 200, "{}", result.body);
    assert_ne!(current(&db)["edit_revision"], third["edit_revision"]);
    assert_eq!(patch(&mut db, &changes).status, 200);

    let split = current(&db);
    let tx = db.transaction().unwrap();
    // Bypass the writer so the allocation revision and purchase timestamp stay fixed.
    let changed = tx.execute(
        "UPDATE ledger_transactionallocation SET amount=CASE position WHEN 0 THEN 1.10 WHEN 1 THEN 1.70 END
         WHERE transaction_id=1",
        [],
    ).unwrap();
    assert_eq!(changed, 2);
    assert_eq!(
        native::allocation_rows(&tx),
        [(1, Some(1), 110, 0), (1, Some(2), 170, 1)]
    );
    let redistributed = current(&tx);
    assert_eq!(redistributed["amount"], 2.80);
    assert_eq!(
        redistributed["allocation_revision"],
        split["allocation_revision"]
    );
    assert_ne!(redistributed["edit_revision"], split["edit_revision"]);
    tx.rollback().unwrap();
    assert_eq!(current(&db)["edit_revision"], split["edit_revision"]);

    db.execute("UPDATE ledger_transaction SET archived=1 WHERE id=1", [])
        .unwrap();
    assert_eq!(patch(&mut db, &changes).status, 409);
}

#[test]
fn attachment_retries_and_ignored_receipt_writes_leave_no_extra_files() {
    let mut db = native::with_expense_categories();
    submit(&mut db, &coffee(A));
    let dir = tempfile::tempdir().unwrap();
    let mut upload = UploadedAttachment {
        name: "receipt.pdf".into(),
        content_type: "application/pdf".into(),
        bytes: b"%PDF-1.7 synthetic".to_vec(),
    };
    let before = current(&db);
    let data =
        json!({"idempotency_key":B,"expected_revision":before["edit_revision"],"notes":"new note"});
    let send = |db: &mut Connection, file: &UploadedAttachment| {
        edit_transaction(db, 1, Ok(&data), Some(file), dir.path(), Some(1))
    };
    let files = || {
        std::fs::read_dir(dir.path().join("tickets/2026/03"))
            .unwrap()
            .count()
    };
    for trigger in [
        "BEFORE INSERT ON cents_write_receipt BEGIN SELECT RAISE(IGNORE); END;",
        "AFTER INSERT ON cents_write_receipt BEGIN DELETE FROM cents_write_receipt WHERE key=NEW.key; END;",
        "AFTER INSERT ON ledger_attachment BEGIN UPDATE ledger_attachment SET file='missing.pdf' WHERE id=NEW.id; END;",
    ] {
        db.execute_batch(&format!("CREATE TRIGGER lost_write {trigger}"))
            .unwrap();
        assert_eq!(send(&mut db, &upload), Err(ErrorPage::Internal));
        assert_eq!(current(&db), before);
        assert_eq!(files(), 0);
        db.execute_batch("DROP TRIGGER lost_write").unwrap();
    }
    let result = send(&mut db, &upload).unwrap();
    assert_eq!(result.status, 200, "{}", result.body);
    assert_eq!(send(&mut db, &upload).unwrap().body, result.body);
    upload.bytes.push(0);
    assert_eq!(send(&mut db, &upload).unwrap().status, 409);
    assert_eq!(files(), 1);
    assert_eq!(current(&db)["attachments"].as_array().unwrap().len(), 1);
}
