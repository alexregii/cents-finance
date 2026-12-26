use super::{
    APPLY, Connection, Server, Value, get, included, json, seed_review_queues, submit, with_ledger,
};

const BANK: &str = "/api/bank-review/";
const CSV: &str = "/api/imports/1/rows/";

fn seed(db: &Connection) {
    seed_review_queues(db);
    db.execute_batch(
        "UPDATE ledger_banktransaction SET category_id=NULL, possible_duplicate=0 WHERE id=1;
         UPDATE ledger_importrow SET category_id=NULL, possible_duplicate=0, date='2026-01-02' WHERE id=1;
         UPDATE ledger_categoryrule SET active=0 WHERE id=2;",
    ).unwrap();
}

fn prediction(db: &Connection, category: i64, status: &str) {
    db.execute(
        "INSERT INTO ledger_categoryprediction
            (model_name,confidence,reason,status,created_at,updated_at,bank_transaction_id,category_id)
         VALUES ('local',0.85,'',?1,'2026-02-01','2026-02-01',1,?2)",
        rusqlite::params![status,category],
    ).unwrap();
}

fn row(server: &Server, source: &str) -> Value {
    let (path, key) = match source {
        "bank" => (BANK, "rows"),
        "csv" => (CSV, "results"),
        _ => unreachable!(),
    };
    let row = included(server, path, "review")[key]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|row| row["id"] == 1)
        .unwrap()
        .take();
    assert!(row.get("category_suggestion").is_some());
    row
}

fn acceptance(server: &Server, source: &str) -> Value {
    let row = row(server, source);
    assert_eq!(
        row["category_suggestion"],
        json!({"source":"rule", "rule_id":1})
    );
    let first = &row["category_rule_matches"][0];
    assert_eq!(first["id"], 1);
    let version = first["review_version"].as_str().unwrap();
    assert_eq!(version.len(), 64);
    json!({"source":source, "id":1, "version":version, "suggestion":true})
}

fn effects(db: &Connection) -> (Option<i64>, Option<i64>, i64, i64) {
    db.query_row(
        "SELECT
        (SELECT category_id FROM ledger_banktransaction WHERE id=1),
        (SELECT category_id FROM ledger_importrow WHERE id=1),
        (SELECT COUNT(*) FROM ledger_categoryruleapplication),
        (SELECT SUM(application_count) FROM ledger_categoryrule)",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )
    .unwrap()
}

fn stale(server: &Server, db: &Connection, selected: &Value) {
    let before = effects(db);
    let response = submit(server, "POST", APPLY, &json!({"rows":[selected]}));
    assert_eq!(response.status, 409, "{}", response.json());
    assert_eq!(effects(db), before);
}

#[test]
fn review_only_references_an_existing_match_without_selecting_it() {
    with_ledger(|server, db| {
        seed(db);
        for (path, key) in [(BANK, "rows"), (CSV, "results")] {
            let basic = get(server, path, 200);
            let mut review = included(server, path, "review");
            let reopened = &review[key][0];
            assert!(reopened["reopened_split"].is_object());
            assert!(reopened["reopened_refund"].is_object());
            assert_eq!(reopened.get("category_suggestion"), Some(&Value::Null));
            if path == BANK {
                assert_eq!(review["summary"]["suggestions"], 0);
                assert_eq!(
                    review["unlinked_transfers"][0].get("category_suggestion"),
                    Some(&Value::Null)
                );
            }
            let item = &mut review[key][1];
            assert_eq!(
                item["category_suggestion"],
                json!({"source":"rule","rule_id":1})
            );
            assert_eq!(item["category_rule_matches"][0]["category"]["id"], 2);
            assert_eq!(item["category_rule_matches"][0]["account_id"], 1);
            assert_eq!(item["category_rule_matches"][0]["amount_max"], 0.29);
            assert_eq!(item["review"]["can_select"], true);
            assert!(item["category"].is_null());
            assert!(item["prediction"].is_null());
            assert!(item["suggested_category"].is_null());
            for field in ["category_suggestion", "review", "comparison"] {
                item.as_object_mut().unwrap().remove(field);
            }
            item["category_rule_matches"][0]
                .as_object_mut()
                .unwrap()
                .remove("review_version");
            assert_eq!(*item, basic[key][1]);
        }
        assert_eq!(effects(db), (None, None, 0, 0));
    });
}

#[test]
fn only_the_first_matching_rule_can_be_suggested_and_all_destinations_must_agree() {
    with_ledger(|server, db| {
        seed(db);
        let selections = [acceptance(server, "bank"), acceptance(server, "csv")];
        db.execute(
            "UPDATE ledger_categoryrule SET active=1, category_id=2 WHERE id=2",
            [],
        )
        .unwrap();
        for selected in &selections {
            let current = row(server, selected["source"].as_str().unwrap());
            assert_eq!(
                current["category_suggestion"],
                json!({"source":"rule","rule_id":2})
            );
            assert_eq!(current["category_rule_matches"][0]["id"], 2);
            assert_eq!(
                current["category_rule_matches"][1]["review_version"],
                selected["version"]
            );
            stale(server, db, selected);
        }
        for destination in [4, 3] {
            db.execute(
                "UPDATE ledger_categoryrule SET category_id=?1 WHERE id=2",
                [destination],
            )
            .unwrap();
            for selected in &selections {
                let current = row(server, selected["source"].as_str().unwrap());
                assert!(current["category_suggestion"].is_null());
                let matches = &current["category_rule_matches"];
                assert_eq!(matches[0]["category"]["id"], destination);
                assert_eq!(matches[0].get("review_version").is_some(), destination == 4);
                assert_eq!(matches[1]["review_version"], selected["version"]);
                stale(server, db, selected);
            }
        }
        db.execute_batch("UPDATE ledger_categoryrule SET active=0 WHERE id IN (1,2);
            UPDATE ledger_transaction SET description='Pan del día',date='2025-11-01',category_id=2 WHERE id=1;").unwrap();
        prediction(db, 2, "accepted");
        for source in ["bank", "csv"] {
            let current = row(server, source);
            assert_eq!(current["category_rule_matches"], json!([]));
            assert!(current["category_suggestion"].is_null());
        }
        assert_eq!(row(server, "bank")["suggested_category"]["id"], 2);
        assert_eq!(effects(db), (None, None, 0, 0));
    });
}

#[test]
fn accepting_a_suggestion_does_not_reload_unrelated_rows() {
    with_ledger(|server, db| {
        seed(db);
        db.execute(
            "UPDATE ledger_categoryrule SET active=1,category_id=2,priority=10 WHERE id=2",
            [],
        )
        .unwrap();
        let bank = acceptance(server, "bank");
        let csv = acceptance(server, "csv");
        // These rows cannot be serialized by either collection.
        db.execute_batch(
            "UPDATE ledger_banktransaction SET amount='invalid' WHERE id=2;
            UPDATE ledger_importrow SET amount='invalid' WHERE id=2;",
        )
        .unwrap();
        for selected in [bank, csv] {
            assert_eq!(
                submit(server, "POST", APPLY, &json!({"rows":[selected]})).status,
                200
            );
        }
        assert_eq!(effects(db), (Some(2), Some(2), 2, 2));
    });
}

#[test]
fn suggestion_is_single_row_and_requires_a_real_boolean_and_the_matching_version() {
    with_ledger(|server, db| {
        seed(db);
        let bank = acceptance(server, "bank");
        let csv = acceptance(server, "csv");
        let manual = json!({"source":"csv","id":1,"version":csv["version"]});
        for body in [
            json!({"rows":[bank,csv]}),
            json!({"rows":[manual,bank]}),
            json!({"rows":[bank,manual]}),
            json!({"rows":[manual],"suggestion":true}),
            json!({"rows":[{"source":"bank","id":1,"suggestion":true}]}),
        ] {
            assert_eq!(submit(server, "POST", APPLY, &body).status, 400);
        }
        for invalid in [json!("true"), json!(1), json!(null), json!({})] {
            let mut wrong = bank.clone();
            wrong["suggestion"] = invalid;
            assert_eq!(
                submit(server, "POST", APPLY, &json!({"rows":[wrong]})).status,
                400
            );
        }
        let mut swapped = bank.clone();
        swapped["version"] = csv["version"].clone();
        stale(server, db, &swapped);
        assert_eq!(effects(db), (None, None, 0, 0));
        db.execute_batch(
            "CREATE TRIGGER reject_receipt BEFORE INSERT ON ledger_categoryruleapplication
            BEGIN SELECT RAISE(ABORT,'no receipt'); END;",
        )
        .unwrap();
        assert_eq!(
            submit(server, "POST", APPLY, &json!({"rows":[bank]})).status,
            500
        );
        assert_eq!(effects(db), (None, None, 0, 0));
    });
}

#[test]
fn both_queues_recheck_scope_destinations_and_dynamic_duplicates() {
    with_ledger(|server, db| {
        seed(db);
        let selections = [acceptance(server, "bank"), acceptance(server, "csv")];
        for change in [
            "UPDATE ledger_categoryrule SET active=0 WHERE id=1",
            "UPDATE ledger_categoryrule SET account_id=2 WHERE id=1",
            "UPDATE ledger_categoryrule SET amount_min=0.30 WHERE id=1",
            "UPDATE ledger_categoryrule SET amount_max=0.28 WHERE id=1",
            "UPDATE ledger_categoryrule SET description='   ' WHERE id=1",
            "UPDATE ledger_category SET active=0 WHERE id=2",
            "UPDATE ledger_category SET kind='income' WHERE id=2",
            "UPDATE ledger_category SET merged_into_id=4 WHERE id=2",
            "UPDATE ledger_account SET active=0 WHERE id=1",
            "UPDATE ledger_importrow SET fingerprint='x' WHERE id=1",
        ] {
            db.execute(change, []).unwrap();
            for selected in &selections {
                let current = row(server, selected["source"].as_str().unwrap());
                assert!(current["category_suggestion"].is_null(), "{change}");
                if change.contains("fingerprint") {
                    assert_eq!(current["possible_duplicate"], true);
                    assert!(current["comparison"].is_object());
                    assert_eq!(
                        current["category_rule_matches"][0]["review_version"],
                        selected["version"]
                    );
                }
                stale(server, db, selected);
            }
            db.execute_batch(
                "UPDATE ledger_categoryrule SET active=1,account_id=1,amount_min=0.29,
                amount_max=0.29,description=' Pan ' WHERE id=1;
                UPDATE ledger_category SET active=1, kind='expense', merged_into_id=NULL WHERE id=2;
                UPDATE ledger_account SET active=1 WHERE id=1;
                UPDATE ledger_importrow SET fingerprint='one' WHERE id=1;",
            )
            .unwrap();
        }
        db.execute("UPDATE ledger_categoryrule SET priority=10 WHERE id=1", [])
            .unwrap();
        for selected in &selections {
            assert_ne!(
                acceptance(server, selected["source"].as_str().unwrap())["version"],
                selected["version"]
            );
            stale(server, db, selected);
        }
        assert_eq!(effects(db), (None, None, 0, 0));
    });
}

#[test]
fn saved_categories_links_invalid_amounts_and_income_are_never_suggested() {
    with_ledger(|server, db| {
        seed(db);
        db.execute(
            "UPDATE ledger_categoryrule SET amount_min=NULL,amount_max=NULL WHERE id=1",
            [],
        )
        .unwrap();
        for (source, table, description) in [
            ("bank", "ledger_banktransaction", "  PAN   DEL   Día "),
            ("csv", "ledger_importrow", "Pan del día"),
        ] {
            let selected = acceptance(server, source);
            for change in [
                "category_id=4",
                "transaction_id=1",
                "possible_duplicate=1",
                "amount=0",
                "amount=-0.01",
                "amount=1000000000000",
                "kind='income',description='Abono'",
            ] {
                db.execute(&format!("UPDATE {table} SET {change} WHERE id=1"), [])
                    .unwrap();
                let current = row(server, source);
                assert!(
                    current["category_suggestion"].is_null(),
                    "{source} {change}"
                );
                assert_eq!(
                    current["category_rule_matches"].as_array().unwrap().len(),
                    1
                );
                stale(server, db, &selected);
                // A manual version for the changed row must not bypass the abstention.
                let matched = &current["category_rule_matches"][0];
                if let Some(version) = matched.get("review_version")
                    && *version != selected["version"]
                {
                    let mut forged = selected.clone();
                    forged["version"] = version.clone();
                    let path = format!("/api/category-rules/{}/review/", matched["id"]);
                    let response = submit(server, "POST", &path, &json!({"rows":[forged]}));
                    assert_eq!(response.status, 409, "{source} {change}");
                }
                db.execute(&format!("UPDATE {table} SET category_id=NULL,transaction_id=NULL,possible_duplicate=0,
                    amount=0.29,kind='expense',description=?1 WHERE id=1"),[description]).unwrap();
            }
            db.execute(&format!("UPDATE {table} SET amount=0.30 WHERE id=1"), [])
                .unwrap();
            assert_ne!(acceptance(server, source)["version"], selected["version"]);
            stale(server, db, &selected);
            db.execute(
                &format!("UPDATE {table} SET amount='invalid' WHERE id=1"),
                [],
            )
            .unwrap();
            stale(server, db, &selected);
            db.execute(
                &format!("UPDATE {table} SET status='skipped',amount=0.29 WHERE id=1"),
                [],
            )
            .unwrap();
            stale(server, db, &selected);
            if source == "csv" {
                assert!(row(server, source)["category_suggestion"].is_null());
            }
        }
        assert_eq!(effects(db), (None, None, 0, 0));
    });
}

#[test]
fn bank_warnings_and_prediction_conflicts_block_only_the_suggestion() {
    with_ledger(|server, db| {
        seed(db);
        let selected = acceptance(server, "bank");
        for change in [
            "possible_transfer=1",
            "balance_after_conflicted=1",
            "fee_transaction_id=2",
            "currency='USD'",
            "booking_date='2026-02-29'",
        ] {
            db.execute(
                &format!("UPDATE ledger_banktransaction SET {change} WHERE id=1"),
                [],
            )
            .unwrap();
            assert!(
                row(server, "bank")["category_suggestion"].is_null(),
                "{change}"
            );
            stale(server, db, &selected);
            db.execute(
                "UPDATE ledger_banktransaction SET possible_transfer=0,balance_after_conflicted=0,
                fee_transaction_id=NULL,currency='EUR',booking_date='2026-01-01' WHERE id=1",
                [],
            )
            .unwrap();
        }
        db.execute_batch("UPDATE ledger_banktransaction SET balance_after_amount=10,balance_after_currency='EUR' WHERE id=1;
            UPDATE ledger_banktransaction SET balance_after_amount=20,balance_after_currency='EUR',
                booking_date='2026-01-01',fingerprint='x' WHERE id=3;").unwrap();
        let current = row(server, "bank");
        assert_eq!(current["possibly_independent"], true);
        assert!(current["category_suggestion"].is_null());
        stale(server, db, &selected);
        db.execute(
            "UPDATE ledger_banktransaction SET balance_after_amount=NULL WHERE id=1",
            [],
        )
        .unwrap();
        prediction(db, 4, "suggested");
        let current = row(server, "bank");
        assert!(current["category_suggestion"].is_null());
        assert_eq!(current["prediction"]["category"]["id"], 4);
        assert_eq!(current["suggested_category"]["id"], 4);
        stale(server, db, &selected);
        let manual = json!({"source":"bank","id":1,"version":selected["version"]});
        assert_eq!(
            submit(server, "POST", APPLY, &json!({"rows":[manual]})).status,
            200
        );
        assert_eq!(effects(db), (Some(2), None, 1, 1));
        assert_eq!(row(server, "bank")["prediction"], current["prediction"]);
    });
}

#[test]
fn csv_rechecks_batch_state_and_booking_date() {
    with_ledger(|server, db| {
        seed(db);
        let selected = acceptance(server, "csv");
        db.execute(
            "UPDATE ledger_importrow SET date='2026-02-29' WHERE id=1",
            [],
        )
        .unwrap();
        assert!(row(server, "csv")["category_suggestion"].is_null());
        stale(server, db, &selected);
        db.execute_batch(
            "UPDATE ledger_importrow SET date='2026-01-02' WHERE id=1;
            UPDATE ledger_importbatch SET status='completed' WHERE id=1;",
        )
        .unwrap();
        assert!(row(server, "csv")["category_suggestion"].is_null());
        stale(server, db, &selected);
    });
}

#[test]
fn applying_one_suggestion_and_undoing_it_preserves_the_ledger_and_later_edits() {
    for (source, table) in [
        ("bank", "ledger_banktransaction"),
        ("csv", "ledger_importrow"),
    ] {
        with_ledger(|server, db| {
            seed(db);
            prediction(db, 2, "suggested");
            let check = |category: Option<i64>, count| {
                let expected = if source == "bank" {
                    (category, None)
                } else {
                    (None, category)
                };
                assert_eq!(effects(db), (expected.0, expected.1, count, count));
                assert_eq!(
                    get(server, "/api/accounts/1/", 200)["account"]["balance"],
                    -7.17
                );
                let preserved: bool = db.query_row("SELECT
                    (SELECT COUNT(*)=4 AND MIN(amount)=3.03 AND MAX(amount)=3.03 FROM ledger_transaction) AND
                    (SELECT COUNT(*)=4 FROM ledger_transactionallocation) AND
                    (SELECT status='pending' AND amount=0.29 AND transaction_id IS NULL AND fee_transaction_id IS NULL
                        FROM ledger_banktransaction WHERE id=1) AND
                    (SELECT status='pending' AND amount=0.29 AND transaction_id IS NULL FROM ledger_importrow WHERE id=1) AND
                    (SELECT category_id=2 AND status='pending' AND amount=0.30 FROM ledger_importrow WHERE id=3) AND
                    (SELECT status='skipped' AND possible_transfer=1 AND category_id=2 FROM ledger_banktransaction WHERE id=3) AND
                    (SELECT category_id=2 AND status='suggested' AND updated_at='2026-02-01' FROM ledger_categoryprediction
                        WHERE bank_transaction_id=1)", [], |r|r.get(0)).unwrap();
                assert!(preserved);
            };
            check(None, 0);
            for id in [1, 2] {
                let selected = acceptance(server, source);
                let reply = submit(server, "POST", APPLY, &json!({"rows":[selected]}));
                assert_eq!(reply.status, 200, "{}", reply.json());
                assert_eq!(
                    reply.json()["result"],
                    json!({
                        "application_id":id,"total":1,"transactions":0,
                        "bank_rows":i64::from(source=="bank"),"csv_rows":i64::from(source=="csv"),
                    })
                );
                check(Some(2), id);
                assert!(row(server, source)["category_suggestion"].is_null());
                stale(server, db, &selected);
                let record: String = db
                    .query_row(
                        "SELECT affected_records FROM ledger_categoryruleapplication
                     WHERE rule_id=1 AND id=?1 AND status='completed' AND reversible=1",
                        [id],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert_eq!(
                    serde_json::from_str::<Value>(&record).unwrap(),
                    json!([
                        {"type":source,"id":1,"previous_category":null,"new_category":2}
                    ])
                );
                let partial = id == 2;
                if partial {
                    db.execute(&format!("UPDATE {table} SET category_id=4 WHERE id=1"), [])
                        .unwrap();
                }
                for retry in [false, true] {
                    let undo = submit(
                        server,
                        "POST",
                        &format!("/api/category-rules/1/undo/{id}/"),
                        &json!({}),
                    );
                    assert_eq!(undo.status, 200);
                    assert_eq!(undo.json()["partial"], partial);
                    assert_eq!(undo.json()["idempotent"] == true, retry);
                    check(partial.then_some(4), id);
                }
                let history = get(server, "/api/category-rule-applications/", 200);
                let latest = &history["applications"][0];
                assert_eq!(latest["id"], id);
                assert_eq!(latest["status"], if partial { "partial" } else { "undone" });
                assert_eq!(latest["reversible"], false);
            }
        });
    }
}

#[test]
fn older_receipt_cannot_clear_a_later_acceptance_of_the_same_category() {
    with_ledger(|server, db| {
        seed(db);
        let accept = |source| {
            let selected = acceptance(server, source);
            let response = submit(server, "POST", APPLY, &json!({"rows":[selected]}));
            assert_eq!(response.status, 200);
            response.json()["result"]["application_id"]
                .as_i64()
                .unwrap()
        };
        let undo = |id| {
            let response = submit(
                server,
                "POST",
                &format!("/api/category-rules/1/undo/{id}/"),
                &json!({}),
            );
            assert_eq!(response.status, 200);
            response.json()
        };
        let bank = accept("bank");
        let first = accept("csv");
        let clear = submit(
            server,
            "POST",
            "/api/import-rows/1/category/",
            &json!({"category":null}),
        );
        assert_eq!(clear.status, 200, "{}", clear.json());
        let second = accept("csv");
        assert_eq!(effects(db), (Some(2), Some(2), 3, 3));
        assert_eq!(undo(first)["partial"], true);
        let repeated = undo(first);
        assert_eq!(repeated["partial"], true);
        assert_eq!(repeated["idempotent"], true);
        assert_eq!(effects(db), (Some(2), Some(2), 3, 3));
        // The bank row has the same numeric id but is a separate decision.
        assert_eq!(undo(bank)["partial"], false);
        assert_eq!(effects(db), (None, Some(2), 3, 3));
        assert_eq!(undo(second)["partial"], false);
        assert_eq!(effects(db), (None, None, 3, 3));
    });
}

#[test]
fn a_skipped_receipt_authorizes_no_category_write() {
    with_ledger(|server, db| {
        seed(db);
        db.execute_batch(
            "CREATE TRIGGER skip_receipt BEFORE INSERT ON ledger_categoryruleapplication
            BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
        for source in ["bank", "csv"] {
            let selected = acceptance(server, source);
            assert_eq!(
                submit(server, "POST", APPLY, &json!({"rows":[selected]})).status,
                500
            );
            assert_eq!(effects(db), (None, None, 0, 0));
        }
    });
}

#[test]
fn an_existing_duplicate_is_rejected_without_reserving_the_writer() {
    with_ledger(|server, db| {
        seed(db);
        let selected = acceptance(server, "csv");
        db.execute_batch(
            "INSERT INTO ledger_importrow (id,row_number,date,description,amount,kind,fingerprint,possible_duplicate,status,batch_id)
             VALUES (10,10,'2026-01-02','Pan del día',0.29,'expense',printf('%064x',10),0,'pending',1);
             BEGIN IMMEDIATE;",
        ).unwrap();
        let response = submit(server, "POST", APPLY, &json!({"rows":[selected]}));
        db.execute_batch("ROLLBACK").unwrap();
        assert_eq!(response.status, 409, "{}", response.json());
        assert_eq!(effects(db), (None, None, 0, 0));
    });
}

#[test]
fn version_binds_the_visible_destination_of_an_accepted_rule() {
    with_ledger(|server, db| {
        seed(db);
        for change in [
            "UPDATE ledger_category SET name='Otra finalidad' WHERE id=2",
            "UPDATE ledger_category SET parent_id=4 WHERE id=2",
            "UPDATE ledger_category SET name='Otro grupo' WHERE id=4",
            "UPDATE ledger_category SET exclude_from_analytics=1-exclude_from_analytics WHERE id=2",
        ] {
            let selections = [acceptance(server, "bank"), acceptance(server, "csv")];
            db.execute(change, []).unwrap();
            for selected in selections {
                stale(server, db, &selected);
                assert_ne!(
                    acceptance(server, selected["source"].as_str().unwrap())["version"],
                    selected["version"]
                );
            }
        }
    });
}

#[test]
fn one_acceptance_reconstructs_only_relevant_legacy_fingerprints() {
    with_ledger(|server, db| {
        seed(db);
        let bank = acceptance(server, "bank");
        let csv = acceptance(server, "csv");
        db.execute_batch(
          "WITH RECURSIVE n(i) AS (SELECT 10 UNION ALL SELECT i+1 FROM n WHERE i<4105)
           INSERT INTO ledger_importrow (id,row_number,date,description,amount,kind,fingerprint,possible_duplicate,status,batch_id)
           SELECT i,i,'2025-02-20','Unrelated '||i,0.29,'expense',printf('%064x',i),0,'pending',1 FROM n;"
        ).unwrap();
        let submit_one =
            |target: &Value| submit(server, "POST", APPLY, &json!({"rows":[target]})).status;
        // A divergent 64-character fingerprint from a previous import still blocks the decision.
        for (target, date) in [(&bank, "2026-01-01"), (&csv, "2026-01-02")] {
            db.execute(
                "UPDATE ledger_importrow SET date=?1, description='Pan del día' WHERE id=10",
                [date],
            )
            .unwrap();
            assert_eq!(submit_one(target), 409);
        }
        // An unrelated legacy entry is not decoded when evaluating a suggestion.
        db.execute_batch("UPDATE ledger_importrow SET date='2025-02-20', description=CAST(X'FF' AS TEXT) WHERE id=10;
            UPDATE ledger_importrow SET date='2026-01-01',kind='income',description=CAST(X'FF' AS TEXT) WHERE id=11;").unwrap();
        assert_eq!(submit_one(&bank), 200);
        assert_eq!(submit_one(&csv), 200);
        assert_eq!(effects(db), (Some(2), Some(2), 2, 2));
    });
}

#[test]
fn normal_and_bulk_confirmations_never_use_the_suggested_rule_as_a_fallback() {
    for action in ["confirm", "import_safe", "single", "batch"] {
        with_ledger(|server, db| {
            seed(db);
            acceptance(server, "bank");
            acceptance(server, "csv");
            let bulk = json!({"action":action,"rows":[1]});
            let individual = action == "single" || action == "batch";
            if individual {
                assert_eq!(
                    submit(server, "POST", "/api/bank-review/1/confirm/", &json!({})).status,
                    200
                );
            } else {
                let reply = submit(server, "POST", "/api/bank-review/bulk/", &bulk);
                assert_eq!(reply.status, 200);
                assert_eq!(reply.json()["removed"], json!([]));
                assert_eq!(reply.json()["failed"], json!([1]));
            }
            let csv = match action {
                "single" => submit(server, "POST", "/api/import-rows/1/confirm/", &json!({})),
                "batch" => submit(server, "POST", "/api/imports/1/confirm/", &json!({})),
                _ => submit(server, "POST", "/api/imports/1/bulk/", &bulk),
            };
            assert_eq!(csv.status, 200);
            assert_eq!(csv.json()["removed"], json!([1]));
            assert_eq!(effects(db), (None, None, 0, 0));
            let uncategorized: bool = db
                .query_row(
                    "SELECT
                (SELECT (status='imported')=?1 FROM ledger_banktransaction WHERE id=1) AND
                (SELECT status='imported' FROM ledger_importrow WHERE id=1) AND
                (SELECT COUNT(*)=1+?1 AND COUNT(category_id)=0 FROM ledger_transaction WHERE id>4)",
                    [individual],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(uncategorized, "{action}");
        });
    }
}
