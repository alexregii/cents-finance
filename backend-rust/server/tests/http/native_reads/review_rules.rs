use super::{
    Connection, Server, Value, get, included, json, seed_review_queues, submit, with_ledger,
};

mod suggestions;

const APPLY: &str = "/api/category-rules/1/review/";

fn selection(server: &Server) -> Value {
    let bank = included(server, "/api/bank-review/", "review");
    let csv = included(server, "/api/imports/1/rows/", "review");
    let selected = |row: &Value, source: &str| {
        assert_eq!(row["id"], 1);
        let matches = &row["category_rule_matches"];
        assert!(matches[0].get("review_version").is_none());
        assert_eq!(matches[1]["id"], 1);
        let version = matches[1]["review_version"].as_str().unwrap();
        json!({"source":source, "id":1, "version":version})
    };
    json!([
        selected(&bank["rows"][1], "bank"),
        selected(&csv["results"][1], "csv")
    ])
}

fn state(db: &Connection) -> (i64, i64, i64, i64) {
    db.query_row(
        "SELECT
        (SELECT category_id FROM ledger_banktransaction WHERE id=1),
        (SELECT category_id FROM ledger_importrow WHERE id=1),
        (SELECT COUNT(*) FROM ledger_categoryruleapplication),
        (SELECT application_count FROM ledger_categoryrule WHERE id=1)",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )
    .unwrap()
}

#[test]
fn pending_rule_changes_only_selected_categories_and_can_be_undone() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        // A historical match and a second matching CSV row must remain untouched.
        db.execute_batch("UPDATE ledger_transaction SET description='Pan', amount=0.29, category_id=4 WHERE id=1;
            UPDATE ledger_importrow SET amount=0.29, category_id=4 WHERE id=3;").unwrap();
        let basic = get(server, "/api/bank-review/", 200);
        let row = &basic["rows"][1];
        assert_eq!(row["id"], 1);
        let matched = &row["category_rule_matches"][1];
        assert_eq!(matched["id"], 1);
        assert!(matched.get("review_version").is_none());
        let rows = selection(server);
        let reply = submit(server, "POST", APPLY, &json!({"rows":rows}));
        assert_eq!(reply.status, 200, "{}", reply.json());
        assert_eq!(state(db), (2, 2, 1, 1));
        assert_eq!(
            reply.json()["result"],
            json!({
                "total":2, "bank_rows":1, "csv_rows":1, "transactions":0, "application_id":1
            })
        );
        let preserved = db.query_row("SELECT
            (SELECT COUNT(*) FROM ledger_transaction)=4 AND
            (SELECT category_id FROM ledger_transaction WHERE id=1)=4 AND
            (SELECT category_id FROM ledger_importrow WHERE id=3)=4 AND
            (SELECT status='pending' AND possible_duplicate=1 FROM ledger_importrow WHERE id=1) AND
            (SELECT status='pending' AND possible_duplicate=1 FROM ledger_banktransaction WHERE id=1)",
            [], |r| r.get::<_, bool>(0)).unwrap();
        assert!(preserved);
        assert_eq!(
            submit(server, "POST", APPLY, &json!({"rows":rows})).status,
            409
        );
        let undo = submit(server, "POST", "/api/category-rules/1/undo/1/", &json!({}));
        assert_eq!(undo.status, 200);
        assert_eq!(undo.json()["partial"], false);
        assert_eq!(state(db), (3, 3, 1, 1));

        let one = submit(server, "POST", APPLY, &json!({"rows":[rows[1]]}));
        assert_eq!(one.status, 200);
        assert_eq!(state(db), (3, 2, 2, 2));
        db.execute(
            "UPDATE ledger_importrow SET status='skipped' WHERE id=1",
            [],
        )
        .unwrap();
        let undo = submit(server, "POST", "/api/category-rules/1/undo/2/", &json!({}));
        assert_eq!(undo.json()["partial"], true);
        assert_eq!(state(db), (3, 2, 2, 2));
    });
}

#[test]
fn pending_rule_rechecks_the_whole_selection_before_writing() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        let rows = selection(server);
        let post = |rows: Value| submit(server, "POST", APPLY, &json!({"rows":rows})).status;
        for invalid in [
            json!([]),
            json!([rows[1], rows[1]]),
            json!([{"id":1,"source":"transaction","version":rows[1]["version"]}]),
            json!([{"id":1,"source":"csv"}]),
        ] {
            assert_eq!(post(invalid), 400);
        }
        let mut swapped = rows.clone();
        swapped[1]["version"] = rows[0]["version"].clone();
        assert_eq!(post(swapped), 409);
        for change in [
            "UPDATE ledger_importrow SET status='skipped' WHERE id=1",
            "UPDATE ledger_importrow SET transaction_id=1 WHERE id=1",
            "UPDATE ledger_importrow SET date='2026-02-01' WHERE id=1",
            "UPDATE ledger_importrow SET amount=0.30 WHERE id=1",
            "UPDATE ledger_importrow SET category_id=4 WHERE id=1",
            "UPDATE ledger_categoryrule SET active=0 WHERE id=1",
            "UPDATE ledger_categoryrule SET amount_max=NULL WHERE id=1",
            "UPDATE ledger_categoryrule SET category_id=4 WHERE id=1",
            "UPDATE ledger_category SET active=0 WHERE id=2",
            "UPDATE ledger_account SET active=0 WHERE id=1",
        ] {
            db.execute(change, []).unwrap();
            let before = state(db);
            assert_eq!(post(rows.clone()), 409, "{change}");
            assert_eq!(state(db), before, "{change}");
            db.execute_batch("UPDATE ledger_importrow SET status='pending', transaction_id=NULL, date='2026-01-01', amount=0.29, category_id=3 WHERE id=1;
              UPDATE ledger_categoryrule SET active=1, category_id=2, amount_max=0.29 WHERE id=1;
              UPDATE ledger_category SET active=1 WHERE id=2;
              UPDATE ledger_account SET active=1 WHERE id=1;").unwrap();
            assert_eq!(state(db), (3, 3, 0, 0));
        }
        db.execute_batch(
            "CREATE TRIGGER stop_review BEFORE UPDATE OF category_id ON ledger_importrow
            BEGIN SELECT RAISE(ABORT,'write failed'); END;",
        )
        .unwrap();
        assert_eq!(post(rows), 500);
        assert_eq!(state(db), (3, 3, 0, 0));
    });
}

#[test]
fn historical_rule_preview_detects_replaced_matches_even_when_totals_are_equal() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        let preview = "/api/category-rules/1/preview/";
        let apply = "/api/category-rules/1/apply/";
        let input = json!({"expected_category":2});
        let before = state(db);
        let response = submit(server, "POST", preview, &json!({}));
        assert_eq!(response.status, 200);
        let legacy = response.json();
        assert_eq!(legacy["result"]["total"], 2);
        assert!(legacy["result"].get("impact_version").is_none());
        assert_eq!(
            submit(server, "POST", preview, &json!({"expected_category":4})).status,
            409
        );
        let original = submit(server, "POST", preview, &input).json();
        let version = &original["result"]["impact_version"];
        assert_eq!(version.as_str().unwrap().len(), 64);
        db.execute_batch("UPDATE ledger_importrow SET amount=CASE id WHEN 1 THEN 0.30 ELSE 0.29 END WHERE id IN (1,3)").unwrap();
        let latest = submit(server, "POST", preview, &input).json();
        assert_eq!(original["result"]["total"], latest["result"]["total"]);
        assert_ne!(*version, latest["result"]["impact_version"]);
        assert_eq!(
            submit(server, "POST", apply, &json!({"impact_version":version})).status,
            409
        );
        assert_eq!(state(db), before);
        let current = json!({"impact_version":latest["result"]["impact_version"]});
        db.execute(
            "UPDATE ledger_categoryrule SET category_id=4 WHERE id=1",
            [],
        )
        .unwrap();
        assert_eq!(submit(server, "POST", apply, &current).status, 409);
        assert_eq!(state(db), before);
        db.execute(
            "UPDATE ledger_categoryrule SET category_id=2 WHERE id=1",
            [],
        )
        .unwrap();
        assert_eq!(submit(server, "POST", apply, &current).status, 200);
        assert_eq!(state(db).2, 1);
    });
}

fn preview_response(server: &Server) -> super::Response {
    submit(
        server,
        "POST",
        "/api/category-rules/1/preview/",
        &json!({"expected_category":2}),
    )
}

fn preview_version(server: &Server) -> String {
    let response = preview_response(server);
    assert_eq!(response.status, 200);
    let data = response.json();
    let version = data["result"]["impact_version"].as_str().unwrap();
    assert_eq!(version.len(), 64);
    version.to_owned()
}

#[test]
fn historical_rule_rechecks_the_destination_before_preview_and_apply() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        let version = preview_version(server);
        let data = json!({"impact_version":version});
        let before = state(db);
        for change in ["active=0", "kind='income'", "merged_into_id=4"] {
            db.execute(
                &format!("UPDATE ledger_category SET {change} WHERE id=2"),
                [],
            )
            .unwrap();
            assert_eq!(
                submit(server, "POST", "/api/category-rules/1/apply/", &data).status,
                409,
                "{change}"
            );
            assert_eq!(preview_response(server).status, 409);
            assert_eq!(before, state(db));
            db.execute(
                "UPDATE ledger_category SET active=1,kind='expense',merged_into_id=NULL WHERE id=2",
                [],
            )
            .unwrap();
        }
        db.execute(
            "UPDATE ledger_category SET exclude_from_analytics=1 WHERE id=2",
            [],
        )
        .unwrap();
        assert_eq!(
            submit(server, "POST", "/api/category-rules/1/apply/", &data).status,
            409
        );
        assert_eq!(before, state(db));
        assert_ne!(version, preview_version(server));
    });
}

#[test]
fn historical_rule_drops_reopened_rows_and_rejects_the_original_preview() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        let preview = || preview_response(server).json();
        let original = preview();
        assert_eq!(original["result"]["total"], 2);
        let before = state(db);
        db.execute_batch(
            "UPDATE ledger_transaction SET archived=1,source='csv' WHERE id=2;
            UPDATE ledger_importrow SET transaction_id=2 WHERE id=1;",
        )
        .unwrap();
        let stale = json!({"impact_version":original["result"]["impact_version"]});
        assert_eq!(
            submit(server, "POST", "/api/category-rules/1/apply/", &stale).status,
            409
        );
        let current = preview();
        assert_eq!(current["result"]["csv_rows"], 0);
        assert_eq!(current["result"]["bank_rows"], 1);
        db.execute(
            "UPDATE ledger_banktransaction SET transaction_id=2 WHERE id=1",
            [],
        )
        .unwrap();
        assert_eq!(preview()["result"]["total"], 0);
        db.execute(
            "UPDATE ledger_banktransaction SET transaction_id=NULL,fee_transaction_id=2 WHERE id=1",
            [],
        )
        .unwrap();
        assert_eq!(preview()["result"]["bank_rows"], 0);
        assert_eq!(state(db), before);
    });
}

fn merge_proposal(server: &Server) -> Value {
    let payload = json!({"source_ids":[6],"destination_id":4,"include_impact_version":true});
    let reply = submit(server, "POST", "/api/categories/merge-preview/", &payload);
    assert_eq!(reply.status, 200);
    let preview = reply.json();
    assert_eq!(preview["can_merge"], true);
    json!({"source_ids":[6],"destination_id":4, "expected":{
        "destination":preview["destination"],
        "sources":[preview["sources"][0]["category"]],
        "totals":preview["totals"],
        "impact_version":preview["impact_version"]
    }})
}

#[test]
fn category_merge_detects_a_changed_split_with_the_same_source_count_and_amount() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        db.execute_batch("UPDATE ledger_transaction SET category_id=NULL,amount=60,allocation_revision=1 WHERE id=1;
            INSERT INTO ledger_transactionallocation(transaction_id,category_id,amount,position)
            VALUES (1,6,10,0),(1,4,20,1),(1,2,30,2);").unwrap();
        let input = merge_proposal(server);
        db.execute_batch("DELETE FROM ledger_transactionallocation WHERE transaction_id=1 AND category_id=2;
            UPDATE ledger_transactionallocation SET amount=50 WHERE transaction_id=1 AND category_id=4;
            UPDATE ledger_transaction SET allocation_revision=2 WHERE id=1;").unwrap();
        let next = merge_proposal(server);
        assert_eq!(input["expected"]["totals"], next["expected"]["totals"]);
        assert_eq!(
            submit(server, "POST", "/api/categories/merge/", &input).status,
            400
        );
        assert_ne!(
            input["expected"]["impact_version"],
            next["expected"]["impact_version"]
        );
        assert_eq!(
            next["expected"]["impact_version"].as_str().unwrap().len(),
            64
        );
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM ledger_transactionallocation WHERE transaction_id=1",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            2
        );
        assert_eq!(
            submit(server, "POST", "/api/categories/merge/", &next).status,
            200
        );
    });
}

#[test]
fn category_merge_keeps_rows_imported_after_confirmation_and_reports_partial_undo() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        db.execute_batch(
            "UPDATE ledger_importrow SET category_id=6 WHERE id IN (1,3);
            UPDATE ledger_banktransaction SET category_id=6 WHERE id IN (1,3,4);",
        )
        .unwrap();
        let input = merge_proposal(server);
        let result = submit(server, "POST", "/api/categories/merge/", &input);
        assert_eq!(result.status, 200);
        let id = result.json()["operation"]["id"].as_i64().unwrap();
        db.execute_batch(
            "UPDATE ledger_transaction SET category_id=4 WHERE id IN (1,2);
            UPDATE ledger_importrow SET status='imported',transaction_id=1 WHERE id=1;
            UPDATE ledger_banktransaction SET status='pending',transaction_id=2 WHERE id=1;
            UPDATE ledger_banktransaction SET status='pending' WHERE id=3;",
        )
        .unwrap();
        assert_eq!(super::undo_merge(server, id)["partial"], true);
        assert_eq!(state(db), (4, 4, 0, 0));
        // A status-only edit is preserved. An unchanged linked row is restored.
        assert_eq!(
            db.query_row(
                "SELECT
            (SELECT category_id FROM ledger_banktransaction WHERE id=3),
            (SELECT category_id FROM ledger_banktransaction WHERE id=4)",
                [],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            )
            .unwrap(),
            (4, 6)
        );
        assert_eq!(
            db.query_row(
                "SELECT category_id FROM ledger_importrow WHERE id=3",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            6
        );
    });
}
