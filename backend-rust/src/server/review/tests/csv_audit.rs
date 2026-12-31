use super::{Error, count, csv, csv_ledger};
use backend_rust::transaction_allocations::replace_transaction_allocations;
use backend_rust::transaction_fingerprint::transaction_fingerprint;
use backend_rust::transaction_services::reopen_imported_transaction;
use serde_json::json;

#[test]
fn csv_preview_counts_the_entire_batch_and_rechecks_before_writing() {
    let (_dir, mut db) = csv_ledger();
    db.execute_batch(
        "WITH RECURSIVE n(i) AS (VALUES(5) UNION ALL SELECT i+1 FROM n WHERE i<202)
         INSERT INTO ledger_importrow
             (id,row_number,date,description,amount,kind,fingerprint,possible_duplicate,status,batch_id)
         SELECT i,i,'2026-03-04','Compra '||i,1,'expense','fp'||i,i=5,'pending',1 FROM n;
         UPDATE ledger_importrow SET fingerprint='a' WHERE id=202;",
    ).unwrap();
    let first = csv::rows(&db, 1, "pending", 1, true).unwrap();
    assert_eq!(first["num_pages"], 3);
    assert!(
        csv::batch_detail(&db, 1, false)
            .unwrap()
            .get("safe_count")
            .is_none()
    );
    let preview = csv::batch_detail(&db, 1, true).unwrap();
    assert_eq!(preview["batch"]["pending_count"], 201);
    assert_eq!(preview["safe_count"], 198); // One stored warning and a pair across pages.
    db.execute_batch("UPDATE ledger_importrow SET status='skipped' WHERE id=201;")
        .unwrap();
    assert!(matches!(
        csv::confirm_safe_batch(&mut db, 1, Some(198)),
        Err(Error::Conflict(_))
    ));
    assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 0);
    let latest = csv::batch_detail(&db, 1, true).unwrap();
    assert_eq!(latest["safe_count"], 197);
    let result = csv::confirm_safe_batch(&mut db, 1, Some(197)).unwrap();
    assert_eq!(result["imported"], 197);
    assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 197);
    assert_eq!(
        csv::batch_detail(&db, 1, true).unwrap()["batch"]["pending_count"],
        3
    );
    assert_eq!(csv::batch_detail(&db, 2, true).unwrap()["safe_count"], 1);
}

#[test]
fn reopened_split_keeps_optional_categories_and_verified_edits() {
    let (_dir, mut db) = csv_ledger();
    db.execute_batch("UPDATE ledger_importrow SET amount=10 WHERE id=1")
        .unwrap();
    csv::row_action(&mut db, 1, "confirm", &Default::default()).unwrap();
    let parts = json!([{"category_id":1,"amount":6},{"category_id":null,"amount":4}]);
    replace_transaction_allocations(&mut db, 1, &parts, Some(0)).unwrap();
    for description in ["Fin", "Editado"] {
        let fingerprint = transaction_fingerprint(1, "2026-03-03", description, 1000, "expense");
        if description != "Fin" {
            db.execute(
                "UPDATE ledger_transaction SET description=?1 WHERE id=1",
                [description],
            )
            .unwrap();
        }
        reopen_imported_transaction(&mut db, 1).unwrap();
        if description != "Fin" {
            assert!(matches!(
                csv::row_action(&mut db, 1, "force", &Default::default()),
                Err(Error::Invalid(_))
            ));
            db.execute(
                "UPDATE ledger_transaction SET fingerprint=?1 WHERE id=1",
                [&fingerprint],
            )
            .unwrap();
        }
        let row = &csv::rows(&db, 1, "pending", 1, true).unwrap()["results"][2];
        assert_eq!(row["description"], description);
        let split = &row["reopened_split"]["allocations"];
        assert_eq!(split[0]["category"]["id"], 1);
        assert_eq!(split[0]["amount"], 6.0);
        assert_eq!(split[1], json!({"amount":4.0,"position":1,"category":null}));
        csv::row_action(&mut db, 1, "confirm", &Default::default()).unwrap();
        assert!(
            db.query_row(
                "SELECT archived=0 AND description=?1 AND fingerprint=?2
             AND (SELECT COUNT(*) FROM ledger_transactionallocation WHERE transaction_id=1)=2
             FROM ledger_transaction WHERE id=1",
                rusqlite::params![description, fingerprint],
                |r| r.get::<_, bool>(0)
            )
            .unwrap()
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_importrow WHERE id=1 AND description='Fin' AND status='imported'"
            ),
            1
        );
    }
}

#[test]
fn inactive_categories_require_a_historical_link() {
    let (_dir, mut db) = csv_ledger();
    db.execute_batch(
        "UPDATE ledger_importrow SET category_id=1 WHERE id=4;
        UPDATE ledger_category SET active=0 WHERE id=1;",
    )
    .unwrap();
    let category = json!({"category":1});
    for input in [&category, &json!({"new_category":"Comida"}), &json!({})] {
        assert!(matches!(
            csv::row_action(&mut db, 4, "confirm", input.as_object().unwrap()),
            Err(Error::Invalid(_))
        ));
    }
    assert!(matches!(
        csv::confirm_safe_batch(&mut db, 2, None),
        Err(Error::Invalid(_))
    ));
    assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 0);
    db.execute_batch("UPDATE ledger_category SET active=1")
        .unwrap();
    assert_eq!(
        csv::confirm_safe_batch(&mut db, 2, None).unwrap()["removed"],
        json!([4])
    );
    db.execute_batch("UPDATE ledger_category SET active=0")
        .unwrap();
    reopen_imported_transaction(&mut db, 1).unwrap();
    csv::row_action(&mut db, 4, "confirm", category.as_object().unwrap()).unwrap();
    assert_eq!(
        count(
            &db,
            "SELECT COUNT(*) FROM ledger_transaction WHERE id=1 AND category_id=1 AND archived=0"
        ),
        1
    );
}

#[test]
fn category_names_are_checked_before_selection_and_never_lose_a_child() {
    let (_dir, mut db) = csv_ledger();
    let bad = json!({"new_subcategory":3,"category":false});
    assert!(
        matches!(csv::row_action(&mut db, 1, "category", bad.as_object().unwrap()), Err(Error::Invalid(message)) if message.contains("nombre"))
    );
    let orphan = json!({"category":"","new_category":" ", "new_subcategory":"Libros"});
    for action in ["category", "confirm"] {
        assert!(
            matches!(csv::row_action(&mut db, 1, action, orphan.as_object().unwrap()), Err(Error::Invalid(message)) if message.contains("principal"))
        );
    }
    assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 0);
    let empty = json!({"new_category":null,"new_subcategory":" "});
    let saved = csv::row_action(&mut db, 1, "category", empty.as_object().unwrap()).unwrap();
    assert!(saved["row"]["category"].is_null());
    let names = json!({"new_category":" Ocio ", "new_subcategory":" Libros "});
    csv::row_action(&mut db, 1, "confirm", names.as_object().unwrap()).unwrap();
    assert_eq!(
        count(
            &db,
            "SELECT COUNT(*) FROM ledger_transaction t
        JOIN ledger_category c ON c.id=t.category_id JOIN ledger_category p ON p.id=c.parent_id
        WHERE c.name='Libros' AND p.name='Ocio'"
        ),
        1
    );
}

#[test]
fn profiles_accept_only_readable_delimiters() {
    let (_dir, mut db) = csv_ledger();
    for delimiter in ["", "\"", "\n", "\r", ";;"] {
        let input = json!({"name":"Invalid", "delimiter": delimiter});
        assert!(
            matches!(csv::create_profile(&mut db, input.as_object().unwrap()), Err(Error::Invalid(message)) if message.contains("delimiter"))
        );
    }
    for (index, delimiter) in [",", "\t", "é"].into_iter().enumerate() {
        let input = json!({"name":format!("Profile {index}"), "delimiter": delimiter});
        let saved = csv::create_profile(&mut db, input.as_object().unwrap()).unwrap();
        assert_eq!(saved["profile"]["delimiter"], delimiter);
    }
}

#[test]
fn completed_history_limit_keeps_older_pending_batches_and_direct_reads() {
    let (_dir, db) = csv_ledger();
    for id in 3..=23 {
        db.execute(
            "INSERT INTO ledger_importbatch(id,filename,status,created_at,account_id)
            VALUES (?1,'done.csv','completed','2026-04-01',1)",
            [id],
        )
        .unwrap();
    }
    let payload = csv::collection(&db).unwrap();
    let batches = payload["batches"].as_array().unwrap();
    assert_eq!(batches.len(), 22);
    assert_eq!(batches[19]["id"], 4);
    assert_eq!(batches[21]["id"], 1);
    assert_eq!(batches[21]["pending_count"], 3);
    assert_eq!(csv::batch_json(&db, 3).unwrap()["id"], 3);
}

#[test]
fn missing_batches_are_distinct_from_retries_and_foreign_row_ids() {
    let (_dir, mut db) = csv_ledger();
    csv::delete_batch(&mut db, 2).unwrap();
    csv::confirm_safe_batch(&mut db, 1, None).unwrap();
    for action in ["confirm", "import_safe"] {
        let input = json!({"action":action,"rows":[1,4]});
        let payload = input.as_object().unwrap();
        assert!(
            matches!(csv::bulk_action(&mut db, 2, payload), Err(Error::Missing(message)) if message=="Lote no encontrado.")
        );
        let reply = csv::bulk_action(&mut db, 1, payload).unwrap();
        assert_eq!(reply["removed"], json!([]));
        assert_eq!(reply["failed"], json!([]));
    }
}

#[test]
fn skip_failures_rollback_selection_and_preserve_legacy_ids() {
    let (_dir, mut db) = csv_ledger();
    db.execute_batch(
        "CREATE TEMP TRIGGER stop_skip BEFORE UPDATE OF status ON ledger_importrow
        WHEN OLD.id=2 BEGIN SELECT RAISE(IGNORE); END;",
    )
    .unwrap();
    let category = json!({"category":1});
    assert!(matches!(
        csv::row_action(&mut db, 2, "skip", category.as_object().unwrap()),
        Err(Error::Storage(_))
    ));
    let input = json!({"action":"skip", "rows":["02","+2",3],"categories":{"3":1,"2":"0"}});
    assert!(matches!(
        csv::bulk_action(&mut db, 1, input.as_object().unwrap()),
        Err(Error::Storage(_))
    ));
    assert_eq!(
        count(
            &db,
            "SELECT COUNT(*) FROM ledger_importrow WHERE category_id IS NULL AND status='pending'"
        ),
        4
    );
    db.execute_batch("DROP TRIGGER stop_skip").unwrap();
    for id in [json!(0), json!(true), json!(" 2")] {
        let bad = json!({"action":"skip","rows":[id]});
        assert!(matches!(
            csv::bulk_action(&mut db, 1, bad.as_object().unwrap()),
            Err(Error::Invalid(_))
        ));
    }
    assert_eq!(
        csv::bulk_action(&mut db, 1, input.as_object().unwrap()).unwrap()["removed"],
        json!([3, 2])
    );
    assert_eq!(csv::batch_json(&db, 1).unwrap()["status"], "review");
    csv::row_action(&mut db, 1, "skip", &Default::default()).unwrap();
    assert_eq!(csv::batch_json(&db, 1).unwrap()["status"], "completed");
}

#[test]
fn csv_routes_distinguish_missing_and_unknown_actions() {
    let routes = crate::server::application_routes().unwrap();
    assert!(routes.resolve("POST", "/api/import-rows/1//").is_none());
    let route = routes
        .resolve("POST", "/api/import-rows/1/unknown/")
        .unwrap();
    let (_dir, mut db) = csv_ledger();
    assert!(matches!(
        csv::row_action(
            &mut db,
            route.params.pk.unwrap(),
            route.params.action.unwrap(),
            &Default::default()
        ),
        Err(Error::Invalid(_))
    ));
    assert!(matches!(
        csv::row_action(&mut db, 99, "force", &Default::default()),
        Err(Error::Missing(_))
    ));
    assert!(
        matches!(csv::rows(&db, 99, "", 1, false), Err(Error::Missing(message)) if message=="Lote no encontrado.")
    );
}
