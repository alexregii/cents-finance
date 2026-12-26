use super::{Server, Value, get, json, with_ledger};

fn budget_request(server: &Server, method: &str, path: &str, data: &Value, status: u16) -> Value {
    let response = super::submit(server, method, path, data);
    assert_eq!(
        response.status,
        status,
        "{method} {path}: {}",
        response.json()
    );
    response.json()
}

#[test]
fn budget_writes_verify_the_persisted_value_and_ignore_no_storage_errors() {
    with_ledger(|server, db| {
        let save = |category, limit: &str, status| {
            budget_request(
                server,
                "POST",
                "/api/budgets/",
                &json!({"month":"2026-03", "category":category,"limit":limit}),
                status,
            )
        };
        let id = save(1, "9.99", 201)["budget"]["id"].as_i64().unwrap();
        let path = format!("/api/budgets/{id}/");
        let patch =
            |status| budget_request(server, "PATCH", &path, &json!({"limit":"123.45"}), status);
        db.execute_batch(
            "CREATE TRIGGER missed BEFORE UPDATE ON ledger_budget BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
        assert_eq!(patch(500)["ok"], false);
        assert_eq!(save(1, "8.00", 500)["ok"], false);
        db.execute_batch(
            "DROP TRIGGER missed;
            CREATE TRIGGER altered AFTER UPDATE ON ledger_budget
            BEGIN UPDATE ledger_budget SET \"limit\"=42 WHERE id=NEW.id; END;",
        )
        .unwrap();
        assert_eq!(patch(500)["ok"], false);
        assert_eq!(
            db.query_row(
                "SELECT CAST(\"limit\" AS TEXT) FROM ledger_budget WHERE id=?1",
                [id],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "9.99"
        );
        db.execute_batch("DROP TRIGGER altered;ALTER TABLE ledger_budget RENAME TO inaccessible;")
            .unwrap();
        assert_eq!(patch(500)["ok"], false);
        db.execute_batch("ALTER TABLE inaccessible RENAME TO ledger_budget; ALTER TABLE ledger_category RENAME TO hidden;").unwrap();
        assert_eq!(save(2, "10.10", 500)["ok"], false);
    });
}

#[test]
fn budget_copy_rechecks_selection_in_order_and_rolls_back_the_whole_set() {
    with_ledger(|server, db| {
        let source = |category, amount| {
            budget_request(
                server,
                "POST",
                "/api/budgets/",
                &json!({"month":"2026-01","category":category,"limit":amount}),
                201,
            )
        };
        source(1, "10.03");
        source(2, "6.10");
        let preview = || {
            get(
                server,
                "/api/budgets/copy-preview/?source_month=2026-01&target_month=2026-02",
                200,
            )
        };
        let confirm = |token: &Value, selected: Value, status| {
            budget_request(
                server,
                "POST",
                "/api/budgets/copy/",
                &json!({"preview_token":token,"selected_category_ids":selected}),
                status,
            )
        };
        let first = preview();
        assert_eq!(
            first["items"][1]["category"]["display_name"],
            "Comida · Pan"
        );
        assert_eq!(first["items"][1]["source_limit"], "6.10");
        let token = &first["preview_token"];
        for selection in [json!([1, 1]), json!([]), json!(["1"]), json!([1, 4])] {
            assert_eq!(confirm(token, selection, 400)["ok"], false);
        }
        let targets = || {
            db.query_row(
                "SELECT COUNT(*) FROM ledger_budget WHERE month='2026-02-01'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
        };
        source(1, "12.34");
        let failed = confirm(token, json!([2, 1]), 409);
        assert_eq!(failed["code"], "stale_preview");
        assert_eq!(targets(), 0);
        let current = preview();
        let token = &current["preview_token"];
        db.execute_batch(
            "CREATE TRIGGER broken_copy AFTER INSERT ON ledger_budget WHEN NEW.category_id=1
            BEGIN UPDATE ledger_budget SET \"limit\"=90 WHERE id=NEW.id; END;",
        )
        .unwrap();
        let failure = confirm(token, json!([2, 1]), 500);
        assert_eq!(failure["ok"], false);
        assert_eq!(targets(), 0);
        db.execute_batch(
            "DROP TRIGGER broken_copy;
             CREATE TRIGGER refused BEFORE INSERT ON ledger_budget WHEN NEW.category_id=1
             BEGIN SELECT RAISE(ABORT,'constraint or locked are just words'); END;",
        )
        .unwrap();
        let storage = confirm(token, json!([2, 1]), 500);
        assert_eq!(storage["ok"], false);
        assert!(storage.get("code").is_none());
        assert_eq!(targets(), 0);
        db.execute_batch("DROP TRIGGER refused; BEGIN IMMEDIATE;")
            .unwrap();
        let busy = confirm(token, json!([2, 1]), 409);
        assert_eq!(busy["code"], "concurrent_change");
        db.execute_batch("ROLLBACK;").unwrap();
        assert_eq!(targets(), 0);

        let created = confirm(token, json!([2, 1]), 200);
        assert_eq!(created["created"], 2);
        let ids = created["budget_ids"].as_array().unwrap();
        for (index, category) in [2, 1].into_iter().enumerate() {
            assert_eq!(
                db.query_row(
                    "SELECT category_id FROM ledger_budget WHERE id=?1",
                    [ids[index].as_i64().unwrap()],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
                category
            );
        }
        let retry = confirm(token, json!([2, 1]), 200);
        assert_eq!(retry["unchanged"], 2);
        assert_eq!(retry["budget_ids"], created["budget_ids"]);
        assert_eq!(targets(), 2);

        // A mixed copy updates one destination and preserves the other.
        // A matching destination is idempotent even if the category was retired.
        source(1, "15.20");
        let preview_for_update = preview();
        assert_eq!(preview_for_update["items"][0]["status"], "existing");
        let token = &preview_for_update["preview_token"];
        db.execute_batch("UPDATE ledger_category SET active=0 WHERE id=2;")
            .unwrap();
        let update = confirm(token, json!([1, 2]), 200);
        assert_eq!(update["created"], 0);
        assert_eq!(update["updated"], 1);
        assert_eq!(update["unchanged"], 1);
        assert_eq!(update["budget_ids"][0], ids[1]);
        assert_eq!(update["budget_ids"][1], ids[0]);
        let retired = preview();
        assert_eq!(retired["items"][1]["status"], "inactive");
        assert_eq!(
            confirm(&retired["preview_token"], json!([2]), 409)["code"],
            "invalid_selection"
        );
        assert_eq!(
            confirm(&retired["preview_token"], json!([1]), 200)["unchanged"],
            1
        );
    })
}

#[test]
fn budget_form_reports_all_fields_and_preserves_partial_edits_and_collisions() {
    with_ledger(|server, db| {
        let save =
            |body: &Value, status| budget_request(server, "POST", "/api/budgets/", body, status);
        for category in [json!(3), json!(5), json!("01"), json!("+1"), json!(1.5)] {
            let error = save(
                &json!({"month":"2026-02-29","category":category,"limit":"0.001"}),
                400,
            );
            let fields = error["errors"].as_object().unwrap();
            assert_eq!(fields.len(), 3);
            for name in ["category", "month", "limit"] {
                assert!(fields[name][0].is_string());
            }
        }
        let valid = save(
            &json!({"month":"2024-02-29","category":"1","limit":"123.45"}),
            201,
        );
        let id = valid["budget"]["id"].as_i64().unwrap();
        let path = format!("/api/budgets/{id}/");
        let upsert = save(&json!({"month":"2024-02","category":1,"limit":"1.11"}), 201);
        assert_eq!(upsert["budget"]["id"], id);
        let adjusted = budget_request(server, "PATCH", &path, &json!({"category":2}), 200);
        assert_eq!(adjusted["budget"]["limit"], json!(1.11));
        assert_eq!(adjusted["budget"]["month"], "2024-02");
        save(&json!({"month":"2024-02","category":1,"limit":"9"}), 201);
        let duplicate = budget_request(server, "PATCH", &path, &json!({"category":1}), 400);
        assert!(duplicate["errors"]["__all__"][0].is_string());
        assert_eq!(
            db.query_row(
                "SELECT category_id FROM ledger_budget WHERE id=?1",
                [id],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            2
        );
        db.execute_batch(
            "CREATE TRIGGER missed BEFORE DELETE ON ledger_budget BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
        budget_request(server, "DELETE", &path, &json!({}), 500);
        db.execute_batch("DROP TRIGGER missed;").unwrap();
        budget_request(server, "DELETE", &path, &json!({}), 200);
        budget_request(server, "DELETE", &path, &json!({}), 404);
    });
}
