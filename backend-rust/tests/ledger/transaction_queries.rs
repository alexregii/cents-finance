use crate::native;

use backend_rust::transaction_queries;
use rusqlite::Connection;
use serde_json::{Value, json};
use std::collections::HashMap;

fn db() -> Connection {
    let db = native::with_expense_categories();
    native::movement(&db, 10, "expense", "12.34", "2025-06-02", Some(1), "Lunch");
    native::movement(&db, 11, "income", "20.00", "2025-06-03", Some(1), "Pay");
    db
}

#[test]
fn search_uses_labels_without_fetching_transaction_history_for_each_match() {
    use backend_rust::ledger::catalog::search;
    let mut db = db();
    // Keep orphaned labels visible until rollback and fail if search loads allocations.
    let c = db.transaction().unwrap();
    c.execute_batch(
        "DROP TABLE ledger_transactionallocation;
         UPDATE ledger_category SET name='Café con leche',parent_id=999 WHERE id=1;
         UPDATE ledger_category SET name='Viaje',parent_id=1 WHERE id=2;
         INSERT INTO ledger_categoryrule
           (id,category_id,description,active,priority,normalized_description,kind,created_at,
            updated_at,match_mode,last_test_result,application_count)
         VALUES (1,2,'Café con leche',1,1,'café con leche','expense','2025-01-01','2025-01-01','exact','{}',0),
                (2,999,'Café con leche diario',1,2,'café con leche diario','expense','2025-01-01','2025-01-01','exact','{}',0);
         UPDATE ledger_transaction SET description='Café con leche *~+ 50%_\\' WHERE id=10;",
    ).unwrap();
    let result = search(&c, "   Café\ncon  leche  ").unwrap();
    assert_eq!(result["query"], "Café con leche");
    let groups = &result["groups"];
    assert_eq!(groups.as_array().unwrap().len(), 3);
    assert_eq!(groups[0]["id"], "transactions");
    assert_eq!(
        groups[0]["items"][0]["href"],
        "/?tab=transactions&q=Caf%C3%A9+con+leche+%2A~%2B+50%25_%5C"
    );
    let categories = &groups[1]["items"];
    assert_eq!(categories[0]["title"], " · Café con leche");
    assert_eq!(categories[1]["title"], "Café con leche · Viaje");
    assert_eq!(groups[2]["items"][0]["detail"], categories[1]["title"]);
    assert_eq!(groups[2]["items"][1]["detail"], "");
    assert_eq!(search(&c, "50%_\\").unwrap()["groups"][0], groups[0]);
    assert_eq!(search(&c, "%_x").unwrap()["groups"], json!([]));
}

#[test]
fn recent_and_canonical_projections_do_not_share_legacy_fallbacks() {
    let mut db = db();
    // Deferred foreign keys permit dangling references inside this transaction.
    let c = db.transaction().unwrap();
    let recent = || transaction_queries::recent_transactions(&c, None, &str::to_owned);
    let canonical = || {
        transaction_queries::transaction_json_by_id(&c, 11)
            .unwrap()
            .unwrap()
    };
    c.execute_batch(
        "PRAGMA ignore_check_constraints=ON;
         UPDATE ledger_transaction SET kind='legacy',allocation_revision=-1 WHERE id=11;
         PRAGMA ignore_check_constraints=OFF;",
    )
    .unwrap();
    let entry = &recent().unwrap()[0];
    assert_eq!(entry["kind_display"], "");
    assert_eq!(entry["allocation_revision"], -1);
    assert_eq!(canonical()["kind_display"], "legacy");
    assert!(canonical().get("allocation_revision").is_none());

    c.execute_batch("UPDATE ledger_transaction SET category_id=999 WHERE id=11")
        .unwrap();
    assert!(recent().is_err());
    assert_eq!(canonical().get("category"), Some(&Value::Null));
    c.execute_batch(
        "UPDATE ledger_transaction SET category_id=NULL WHERE id=11;
         INSERT INTO ledger_transactionallocation(transaction_id,category_id,amount,position)
         VALUES (11,999,20,0)",
    )
    .unwrap();
    assert!(recent().is_err());
    assert_eq!(
        canonical()["allocations"][0].get("category"),
        Some(&Value::Null)
    );
}

#[test]
fn recent_reads_hold_the_snapshot_through_metadata_and_leave_the_caller_in_control() {
    let mut c = db();
    c.execute_batch("UPDATE ledger_category SET deactivated_at='2025-01-01' WHERE id=1")
        .unwrap();
    let localized = |db: &Connection| {
        let localize = |raw: &str| {
            assert!(
                !db.is_autocommit(),
                "metadata must still use the same snapshot"
            );
            format!("local-{raw}")
        };
        let row = &transaction_queries::recent_transactions(db, None, &localize).unwrap()[0];
        assert_eq!(row["category"]["deactivated_at"], "local-2025-01-01");
    };
    localized(&c);
    assert!(c.is_autocommit());
    let tx = c.transaction().unwrap();
    tx.execute_batch("UPDATE ledger_transaction SET description='local'")
        .unwrap();
    localized(&tx);
    tx.rollback().unwrap();
    assert_eq!(
        transaction_queries::transaction_json_by_id(&c, 11)
            .unwrap()
            .unwrap()["description"],
        "Pay"
    );
}

#[test]
fn exact_balance_overflow_is_an_error_not_an_approximation() {
    let c = db();
    // Text storage avoids SQLite coercing this fixture to REAL.
    c.execute_batch(
        "ALTER TABLE ledger_account RENAME COLUMN opening_balance TO unused;
         ALTER TABLE ledger_account ADD COLUMN opening_balance TEXT;
         UPDATE ledger_account SET opening_balance='1701411834604692317316873037158841057.27';",
    )
    .unwrap();
    let error = transaction_queries::transaction_list_json(&c, &HashMap::new()).unwrap_err();
    assert!(
        error.to_string().contains("account balance overflow"),
        "{error}"
    );
    assert!(c.is_autocommit());
}

#[test]
fn list_returns_cents_backed_summary_and_filters() {
    let c = db();
    let params = HashMap::new();
    let result = transaction_queries::transaction_list_json(&c, &params).unwrap();
    assert_eq!(result["count"], 2);
    assert_eq!(result["results"][0]["id"], 11);
    assert_eq!(
        result["summary"],
        json!({"income":20.0,"expense":12.34,"net":7.66,"excluded":0.0,"count":2})
    );
    assert_eq!(result["filters"]["kinds"].as_array().unwrap().len(), 4);
}

#[test]
fn no_matches_keep_filters_and_empty_summary_even_on_a_late_page() {
    let c = db();
    let first = transaction_queries::transaction_list_get(&c, "").body;
    let empty = transaction_queries::transaction_list_get(&c, "q=missing_unrelated_text&page=508");
    assert_eq!(empty.status, 200);
    let r = empty.body;
    assert_eq!(r["count"], 0);
    assert_eq!(r["page"], 1);
    assert_eq!(r["results"], json!([]));
    assert_eq!(
        r["summary"],
        json!({"income":0.0,"expense":0.0,"net":0.0,"excluded":0.0,"count":0})
    );
    assert_eq!(r["filters"], first["filters"]);
}

#[test]
fn drilldown_loads_linked_history_without_reading_unrelated_payloads() {
    let c = db();
    native::refund(&c, 12, "9.34", "2025-06-07", Some(1), 10);
    native::refund(&c, 13, "5", "2025-07-02", Some(1), 10);
    native::refund(&c, 14, "7", "2025-09-10", Some(1), 10);
    native::movement(&c, 15, "expense", "18", "2024-01-01", Some(1), "Unrelated");
    c.execute_batch("UPDATE ledger_transaction SET notes=x'ff' WHERE id=15; ANALYZE;")
        .unwrap();
    let list = |mode: &str, day: &str| {
        transaction_queries::transaction_list_get(
            &c,
            &format!("statistics_attribution={mode}&date_from={day}&date_to={day}&analytics=all"),
        )
    };
    let purchase = list("purchase&category=1", "2025-06-02");
    assert_eq!(purchase.status, 200);
    assert_eq!(purchase.body["count"], 4);
    assert_eq!(
        purchase.body["statistics_attribution"]["refunds_applied"],
        12.34
    );
    assert_eq!(purchase.body["statistics_attribution"]["extra_income"], 9.0);
    let july = list("report", "2025-07-02");
    assert_eq!(july.status, 200);
    assert_eq!(july.body["count"], 1);
    assert_eq!(july.body["results"][0]["id"], 13);
    assert_eq!(july.body["statistics_attribution"]["extra_income"], 2.0);
    assert_eq!(list("report", "2024-01-01").status, 500);
}

#[test]
fn transaction_by_id_matches_list_dto_and_excludes_archived_rows() {
    let c = db();
    let listed = transaction_queries::transaction_list_json(&c, &HashMap::new()).unwrap();
    let canonical = transaction_queries::transaction_json_by_id(&c, 10)
        .unwrap()
        .unwrap();
    assert_eq!(canonical, listed["results"][1]);
    assert!(canonical["amount"].is_number());
    c.execute("UPDATE ledger_transaction SET archived=1 WHERE id=10", [])
        .unwrap();
    assert_eq!(
        transaction_queries::transaction_json_by_id(&c, 10).unwrap(),
        None
    );
    assert_eq!(
        transaction_queries::transaction_json_by_id(&c, 999).unwrap(),
        None
    );
}

#[test]
fn get_adapter_decodes_query_strings_and_maps_validation_status() {
    let c = db();
    let response = transaction_queries::transaction_list_get(&c, "?q=lu%6Ech");
    assert_eq!(response.status, 200);
    assert_eq!(response.body["count"], 1);
    assert_eq!(response.body["results"][0]["id"], 10);
    for query in ["q=lunch&ignored=%FF", "q=%", "%+1=1", "q=%ZZ"] {
        let invalid = transaction_queries::transaction_list_get(&c, query);
        assert_eq!(invalid.status, 400);
        assert_eq!(
            invalid.body["error"],
            "Los parámetros de consulta no son válidos."
        );
    }
    let invalid = transaction_queries::transaction_list_get(&c, "analytics=invalid");
    assert_eq!(invalid.status, 400);
    assert_eq!(invalid.body["error"], "La base analítica no es válida.");
}

#[test]
fn invalid_filters_match_django_messages() {
    let c = db();
    for (key, value, message) in [
        ("analytics", "bad", "La base analítica no es válida."),
        ("date_from", "2025-2-01", "La fecha inicial no es válida."),
        (
            "category_family",
            "1,",
            "La familia de categorías no es válida.",
        ),
    ] {
        let params = HashMap::from([(key.to_owned(), value.to_owned())]);
        assert_eq!(
            transaction_queries::transaction_list_json(&c, &params)
                .unwrap_err()
                .to_string(),
            message
        );
    }
    for (params, message) in [
        (
            HashMap::from([("statistics_attribution".into(), "purchase".into())]),
            "El detalle por compra requiere una categoría, familia o concepto.",
        ),
        (
            HashMap::from([
                ("statistics_attribution".into(), "report".into()),
                ("q".into(), "x".into()),
            ]),
            "El detalle estadístico no admite filtros adicionales.",
        ),
        (
            HashMap::from([
                ("statistics_attribution".into(), "purchase".into()),
                ("category".into(), "1".into()),
                ("date_from".into(), "bad".into()),
                ("date_to".into(), "2025-01-01".into()),
            ]),
            "El detalle por compra requiere dos fechas completas.",
        ),
    ] {
        assert_eq!(
            transaction_queries::transaction_list_json(&c, &params)
                .unwrap_err()
                .to_string(),
            message
        );
    }
}

#[test]
fn attribution_modes_keep_their_own_selectors_date_limits_and_error_order() {
    let c = db();
    let error = |query: &str| {
        let response = transaction_queries::transaction_list_get(&c, query);
        assert_eq!(response.status, 400, "{query}");
        response.body["error"].as_str().unwrap().to_owned()
    };
    for selector in [
        "category=1&description=Lunch",
        "category_family=1,2",
        "category=uncategorized",
        "description=+",
    ] {
        assert_eq!(
            error(&format!(
                "statistics_attribution=purchase&{selector}&analytics=bad"
            )),
            "El detalle por compra requiere una categoría, familia o concepto."
        );
    }
    assert_eq!(
        error("statistics_attribution=income&category_family=1&q=invalid"),
        "El detalle de ingresos requiere una familia de categorías."
    );
    assert_eq!(
        error("statistics_attribution=report&analytics=excluded"),
        "El detalle estadístico solo admite base included o all."
    );
    for mode in ["report", "income&kind=income&category_family=uncategorized"] {
        let prefix = format!("statistics_attribution={mode}&date_from=2010-01-31");
        assert_eq!(
            error(&format!("{prefix}&date_to=2020-01-01")),
            "El periodo no puede superar 120 meses naturales."
        );
        assert_eq!(
            transaction_queries::transaction_list_get(&c, &format!("{prefix}&date_to=2019-12-31"))
                .status,
            200
        );
    }
    let purchase =
        "statistics_attribution=purchase&category_family=uncategorized&analytics=excluded";
    assert_eq!(
        error(&format!(
            "{purchase}&date_from=2025-01-01&date_to=2024-12-31"
        )),
        "La fecha inicial no puede ser posterior a la final."
    );
    assert_eq!(
        transaction_queries::transaction_list_get(
            &c,
            &format!("{purchase}&date_from=2010-01-31&date_to=2020-01-01")
        )
        .status,
        200
    );
}

#[test]
fn page_only_decodes_its_own_payload_and_preserves_global_metadata() {
    let c = db();
    for id in 12..=62 {
        native::movement(&c, id, "expense", "0.01", "2025-06-04", Some(1), "Purchase");
    }
    native::movement(&c, 63, "expense", "100", "2025-07-01", Some(1), "Archived");
    c.execute_batch(
        "UPDATE ledger_transaction SET source='csv' WHERE id >= 12;
         UPDATE ledger_transaction SET archived=1 WHERE id=63;
         UPDATE ledger_transaction SET notes=x'ff' WHERE id=62;
         INSERT INTO ledger_transactionallocation(transaction_id,category_id,amount,position)
         VALUES (62,1,0.01,99999);",
    )
    .unwrap();
    let first = transaction_queries::transaction_list_get(&c, "kind=expense&source=csv");
    assert_eq!(first.status, 200, "{}", first.body);
    assert_eq!(first.body["count"], 51);
    assert_eq!(first.body["results"][0]["id"], 12);
    assert_eq!(first.body["results"][49]["id"], 61);
    assert_eq!(first.body["summary"]["expense"], 0.51);
    assert_eq!(first.body["filters"]["accounts"][0]["balance"], 7.15);
    let cat = &first.body["filters"]["categories"][0];
    assert_eq!(cat["last_used_at"], "2025-07-01");
    assert_eq!(cat["transaction_count"], 55);
    // Bad payloads still fail when selected.
    assert_eq!(
        transaction_queries::transaction_list_get(&c, "page=2").status,
        500
    );
}

#[test]
fn refund_summary_uses_earlier_siblings_and_split_parts_outside_the_page() {
    let c = db();
    native::refund(&c, 12, "8", "2025-06-03", Some(1), 10);
    native::refund(&c, 13, "5", "2025-07-01", Some(1), 10);
    native::refund(&c, 14, "4", "2025-06-03", Some(1), 10);
    native::movement(&c, 15, "transfer_out", "2", "2025-07-01", None, "Transfer");
    c.execute_batch(
        "UPDATE ledger_transaction SET category_id=NULL,amount=10 WHERE id=10;
         INSERT INTO ledger_transactionallocation(transaction_id,category_id,amount,position)
         VALUES (10,1,4,0),(10,2,6,1);
         UPDATE ledger_transaction SET description='First' WHERE id=12;
         UPDATE ledger_transaction SET description='Last',source='csv' WHERE id=13;
         UPDATE ledger_transaction SET description='Archived',archived=1 WHERE id=14;
         UPDATE ledger_transaction SET transfer_group='pair' WHERE id=15;",
    )
    .unwrap();
    let result = transaction_queries::transaction_list_get(&c, "source=csv&month=2025-07");
    assert_eq!(result.status, 200, "{}", result.body);
    assert_eq!(
        result.body["summary"],
        json!({"count":1,"income":3.0,"expense":-2.0,"net":5.0,"excluded":0.0})
    );
    assert_eq!(result.body["filters"]["accounts"][0]["balance"], 21.0);
    let split = transaction_queries::transaction_list_get(&c, "analytics=excluded&category=2");
    assert_eq!(
        split.body["summary"],
        json!({"count":1,"income":0.0,"expense":6.0,"net":-6.0,"excluded":6.0})
    );
}

#[test]
fn amount_search_uses_cents_and_preserves_text_matches_and_direction() {
    let c = db();
    native::movement(&c, 12, "income", "12.34", "2025-06-05", Some(1), "Cash");
    native::movement(&c, 13, "expense", "1234.56", "2025-06-05", Some(1), "Rent");
    native::movement(
        &c,
        14,
        "expense",
        "6.03",
        "2025-06-05",
        Some(1),
        "Bus 12,34",
    );
    for (q, count) in [
        ("12,34", 3),
        ("12.34", 2),
        ("-12,34 €", 1),
        ("−12.34", 1),
        ("+12,34", 1),
        ("1.234,56", 1),
        ("1234.56", 1),
        ("20", 1),
        ("20,0", 1),
        ("12.33", 0),
        ("01.2.34", 0),
        ("1,234.56", 0),
        ("12,340", 0),
        ("2e1", 0),
        ("-20", 0),
        ("+", 0),
    ] {
        let response = transaction_queries::transaction_list_json(
            &c,
            &HashMap::from([("q".into(), q.into())]),
        )
        .unwrap();
        assert_eq!(response["count"], count, "{q}: {}", response["results"]);
        assert_eq!(response["summary"]["count"], count);
    }
    let credit = transaction_queries::transaction_list_get(&c, "q=%2B12%2C34");
    assert_eq!(credit.body["results"][0]["id"], 12);
    let purchase = transaction_queries::transaction_list_get(
        &c,
        "q=-12.34&date_from=2025-06-01&date_to=2025-06-30&category=1&statistics_attribution=purchase",
    );
    assert_eq!(purchase.body["results"][0]["id"], 10);
}

fn attach_csv_origin(c: &Connection) {
    c.execute_batch(
        "UPDATE ledger_transaction SET source='csv' WHERE id=10;
         INSERT INTO ledger_importbatch(id,filename,status,created_at,account_id)
         VALUES (1,'uno.csv','imported','2025-06-02',1);
         INSERT INTO ledger_importrow
           (id,row_number,date,description,amount,kind,fingerprint,possible_duplicate,status,batch_id,transaction_id)
         VALUES (1,1,'2025-06-02','Lunch',12.34,'expense','original',0,'imported',1,10);",
    ).unwrap();
}

#[test]
fn ledger_actions_follow_the_same_refund_and_origin_rules_as_writes() {
    let mut db = db();
    let actions = |db: &Connection| {
        transaction_queries::transaction_list_get_with_preference(
            db,
            "q=Lunch",
            Some(r#"include="actions""#),
        )
        .body["results"][0]["actions"]
            .clone()
    };
    db.execute_batch("UPDATE ledger_transaction SET source='csv' WHERE id=10")
        .unwrap();
    assert_eq!(actions(&db)["reopen"], false);
    attach_csv_origin(&db);
    assert_eq!(actions(&db)["reopen"], true);
    native::refund(&db, 12, "4", "2025-06-06", Some(1), 10);
    assert_eq!(actions(&db)["archive"], false);
    assert_eq!(actions(&db)["reopen"], false);
    assert!(backend_rust::transaction_services::archive_transaction(&mut db, 10).is_err());
    backend_rust::transaction_services::archive_transaction(&mut db, 12).unwrap();
    assert_eq!(actions(&db)["archive"], true);
    assert_eq!(actions(&db)["reopen"], false);
    assert!(backend_rust::transaction_services::reopen_imported_transaction(&mut db, 10).is_err());
    backend_rust::transaction_services::archive_transaction(&mut db, 10).unwrap();
}

#[test]
fn attachments_filter_before_pagination_and_actions_are_opt_in_on_selected_rows() {
    let c = db();
    for id in 12..=60 {
        native::movement(&c, id, "expense", "0.01", "2025-06-03", Some(1), "Purchase");
    }
    attach_csv_origin(&c);
    c.execute_batch(
        "UPDATE ledger_transaction SET category_id=NULL WHERE id=10;
         INSERT INTO ledger_transactionallocation(transaction_id,category_id,amount,position)
         VALUES (10,1,6.17,0),(10,2,6.17,1);
         INSERT INTO ledger_attachment(id,transaction_id,original_name,file,content_type,uploaded_at)
         VALUES (1,10,'uno.pdf','uno.pdf','application/pdf','2025-06-02'),(2,10,'dos.pdf','dos.pdf','application/pdf','2025-06-02');",
    )
    .unwrap();
    let list = |query, prefer| {
        transaction_queries::transaction_list_get_with_preference(&c, query, prefer)
    };
    let first = list("", Some(r#"include="actions""#));
    assert_eq!(first.status, 200, "{}", first.body);
    assert_eq!(first.body["count"], 51);
    let rows = first.body["results"].as_array().unwrap();
    assert_eq!(rows.len(), 50);
    assert_eq!(rows[0]["id"], 11);
    assert!(rows.iter().all(|row| row["id"] != 10));
    assert_eq!(
        rows[0]["actions"],
        json!({
            "edit":true,"archive":true,"reopen":false,"allocate":true,"categorize":true
        })
    );

    let query = "has_attachment=1";
    for prefer in [None, Some(r#"include="income_categories""#)] {
        let page = list(query, prefer);
        assert_eq!(page.status, 200, "{}", page.body);
        let row = &page.body["results"][0];
        assert_eq!(row["id"], 10);
        assert!(row.get("actions").is_none());
    }
    let result = list(query, Some(r#"return=representation, include="actions""#));
    assert_eq!(result.status, 200, "{}", result.body);
    assert_eq!(result.body["results"][0]["id"], 10);
    assert_eq!(result.body["results"].as_array().unwrap().len(), 1);
    assert_eq!(result.body["count"], 1);
    assert_eq!(result.body["summary"]["expense"], 12.34);
    assert_eq!(
        result.body["results"][0]["attachments"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        result.body["results"][0]["actions"],
        json!({
            "edit":false,"archive":true,"reopen":true,"allocate":true,"categorize":false
        })
    );
    assert_eq!(
        transaction_queries::transaction_list_get(&c, "q=pay&has_attachment=1").body["count"],
        0
    );
    assert_eq!(
        transaction_queries::transaction_list_get(&c, "has_attachment=invalid").status,
        400
    );
}

#[test]
fn search_keeps_unicode_lowercase_and_literal_wildcards() {
    let c = db();
    c.execute_batch(
        "UPDATE ledger_transaction SET notes='CAFÉ 100%_' WHERE id=10;
                     INSERT INTO ledger_tag VALUES(1,'100%_');
                     INSERT INTO ledger_transaction_tags VALUES(1,11,1);",
    )
    .unwrap();
    for (query, count) in [("q=caf%C3%A9", 1), ("q=%25_", 2), ("q=_x", 0)] {
        let response = transaction_queries::transaction_list_get(&c, query);
        assert_eq!(response.body["count"], count, "{query}: {}", response.body);
    }
}

#[test]
fn money_aggregate_preserves_cents_and_outer_transaction() {
    let c = db();
    c.execute_batch(
        "BEGIN;
         UPDATE ledger_transaction SET amount=0.29 WHERE id=10;
         UPDATE ledger_transaction SET amount=0.30000000000000004 WHERE id=11;",
    )
    .unwrap();
    let result = transaction_queries::transaction_list_get(&c, "");
    assert_eq!(result.body["summary"]["net"], 0.01);
    assert_eq!(result.body["filters"]["accounts"][0]["balance"], 0.01);
    assert!(!c.is_autocommit());
    c.execute_batch("ROLLBACK").unwrap();
    let sum: i128 = c
        .query_row(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100000)
         SELECT ledger_sum_cents(999999999999.99,'999999999999.99') FROM n",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(sum, 99_999_999_999_999_i128 * 100_000);
}

#[test]
fn large_list_totals_and_account_balances_are_exact_json_numbers() {
    let c = native::with_expense_categories();
    for id in 1..=91 {
        native::movement(
            &c,
            id,
            "expense",
            "999999999999.99",
            "2025-05-01",
            Some(1),
            "Large",
        );
    }
    let response = transaction_queries::transaction_list_get(&c, "page=2");
    assert_eq!(response.status, 200);
    assert_eq!(response.body["count"], 91);
    assert_eq!(response.body["results"].as_array().unwrap().len(), 41);
    for (value, expected) in [
        (&response.body["summary"]["expense"], "90999999999999.09"),
        (&response.body["summary"]["net"], "-90999999999999.09"),
        (
            &response.body["filters"]["accounts"][0]["balance"],
            "-90999999999999.09",
        ),
        (&response.body["results"][0]["amount"], "999999999999.99"),
        (&response.body["summary"]["income"], "0.0"),
    ] {
        assert!(value.is_number());
        assert_eq!(value.to_string(), expected);
    }
}
