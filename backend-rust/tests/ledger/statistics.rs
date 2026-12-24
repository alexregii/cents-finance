use crate::native;

use backend_rust::statistics::http::{statistics_get, statistics_get_with_preference};
use backend_rust::statistics::{
    StatisticsClock, StatisticsRequest, api_statistics, api_statistics_month,
    statistics_period_summary,
};
use rusqlite::Connection;
use serde_json::Value;

const WITH_INCOME: Option<&str> = Some(r#"include="income_categories""#);

fn clock() -> StatisticsClock<'static> {
    StatisticsClock {
        today: "2025-03-31",
        now: "2025-03-31T12:00:00+00:00",
    }
}
fn custom<'a>(start: &'a str, end: &'a str, basis: &'a str) -> StatisticsRequest<'a> {
    StatisticsRequest {
        period: Some("custom"),
        basis: Some(basis),
        date_from: Some(start),
        date_to: Some(end),
    }
}

fn object_keys(value: &Value) -> Vec<String> {
    let mut keys = value
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    keys.sort();
    keys
}

#[test]
fn actual_sqlite_report_attributes_cross_month_refunds_and_basis() {
    let db = native::split_purchase_with_refund();
    let report = api_statistics(
        &db,
        &custom("2025-02-01", "2025-02-28", "analytics"),
        clock(),
    )
    .unwrap();
    assert_eq!(report["summary"]["income"], 20.0);
    assert_eq!(report["summary"]["refunds_applied"], 7.01);
    assert_eq!(report["summary"]["net_expense"], 23.02);
    assert_eq!(report["summary"]["analytical_result"], -3.02);
    assert_eq!(
        statistics_period_summary(&db, "2025-02-01", "2025-02-28", "all").unwrap(),
        serde_json::json!({"income":20.0,"net_expense":23.02,"refunds_applied":7.01})
    );
    let family = &report["categories"][0];
    assert_eq!(family["family_name"], "Family");
    assert_eq!(family["subcategories"][0]["net_expense"], 15.35);
    assert_eq!(family["subcategories"][0]["category_id"], 2);
    assert_eq!(family["subcategories"][0]["refunds_applied"], 4.67);
    assert_eq!(family["subcategories"][1]["name"], "Sin subcategoría");
    assert_eq!(family["subcategories"][1]["gross_expense"], 10.01);
    assert_eq!(family["subcategories"][1]["refunds_applied"], 2.34);
    assert_eq!(family["subcategories"][1]["net_expense"], 7.67);
    assert!(
        family["movements_url"]
            .as_str()
            .unwrap()
            .contains("category_family=1")
    );
    let all = api_statistics(&db, &custom("2025-02-01", "2025-02-28", "all"), clock()).unwrap();
    assert_eq!(all["summary"]["net_expense"], 23.02);
}

#[test]
fn income_categories_are_opt_in_and_link_the_same_scoped_allocations() {
    use backend_rust::statistics::MovementAnalysisSource;
    use backend_rust::transaction_queries::transaction_list_get;
    let db = native::split_purchase_with_refund();
    native::category(&db, 4, "Bonus", "income", "#123456", false);
    native::category(&db, 5, "Excluded", "income", "#abcdef", true);
    native::movement(&db, 4, "income", "20.00", "2025-02-13", None, "Split");
    native::movement(&db, 5, "income", "80.00", "2025-02-14", None, "Archived");
    native::movement(
        &db,
        6,
        "transfer_in",
        "100.00",
        "2025-02-15",
        None,
        "Transfer",
    );
    db.execute_batch(
        "UPDATE ledger_category SET parent_id=3 WHERE id=4;
         UPDATE ledger_transaction SET archived=1 WHERE id=5;
         INSERT INTO ledger_transactionallocation(category_id,amount,position,transaction_id)
             VALUES (4,10,0,4),(5,5,1,4),(NULL,5,2,4);",
    )
    .unwrap();
    let query = "period=custom&date_from=2025-02-01&date_to=2025-02-28";
    let get = |month, suffix: &str, preference| {
        let response = statistics_get_with_preference(
            month,
            &format!("{query}{suffix}"),
            &db,
            clock(),
            &MovementAnalysisSource,
            preference,
        );
        assert_eq!(response.status, 200, "{}", response.body);
        response.body
    };
    let mut report = get(None, "", WITH_INCOME);
    let families = report["income_categories"].as_array().unwrap();
    assert_eq!(families.len(), 2);
    assert_eq!(families[0]["family_id"], 3);
    assert_eq!(families[0]["family_name"], "Salary");
    assert_eq!(families[0]["income"], 30.0);
    assert_eq!(families[0]["percentage"], 85.7);
    assert_eq!(families[1]["family_name"], "Sin categoría");
    assert!(families[1]["family_id"].is_null());
    assert_eq!(families[1]["income"], 5.0);
    assert_eq!(families[1]["percentage"], 14.3);
    for (row, family) in families.iter().zip(["3", "uncategorized"]) {
        let link = row["movements_url"].as_str().unwrap();
        assert_eq!(
            link,
            format!(
                "/?tab=transactions&date_from=2025-02-01&date_to=2025-02-28&analytics=included&kind=income&category_family={family}&statistics_attribution=income"
            )
        );
        let ledger = transaction_list_get(&db, link.strip_prefix("/?").unwrap());
        assert_eq!(ledger.status, 200, "{}", ledger.body);
        assert_eq!(ledger.body["summary"]["income"], row["income"]);
        assert_eq!(ledger.body["summary"]["net"], row["income"]);
        let split = ledger.body["results"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == 4)
            .unwrap();
        assert_eq!(split["amount"], 20.0);
        assert_eq!(
            split["attributed_income"],
            if family == "3" { 10.0 } else { 5.0 }
        );
    }
    let url = report["movements_url"].as_str().unwrap();
    assert_eq!(
        url,
        "/?tab=transactions&date_from=2025-02-01&date_to=2025-02-28&analytics=included&statistics_attribution=report"
    );
    let ledger = transaction_list_get(&db, url.strip_prefix("/?").unwrap());
    assert_eq!(ledger.status, 200, "{}", ledger.body);
    let object = report.as_object_mut().unwrap();
    object.remove("income_categories");
    object.remove("movements_url");
    assert_eq!(report, get(None, "", None));
    assert_eq!(report, get(None, "", Some("return=representation")));
    assert_eq!(
        get(Some((2025, 2)), "", WITH_INCOME),
        get(Some((2025, 2)), "", None)
    );
    let all = get(None, "&basis=all", WITH_INCOME);
    assert_eq!(all["summary"]["income"], 40.0);
    assert_eq!(all["income_categories"][0]["percentage"], 75.0);
    assert_eq!(all["income_categories"][1]["family_name"], "Excluded");
    assert!(
        all["income_categories"][1]["movements_url"]
            .as_str()
            .unwrap()
            .contains("&analytics=all&kind=income&category_family=5")
    );
    let excluded = all["income_categories"][1]["movements_url"]
        .as_str()
        .unwrap();
    let ledger = transaction_list_get(&db, excluded.strip_prefix("/?").unwrap());
    assert_eq!(ledger.status, 200);
    assert_eq!(ledger.body["summary"]["income"], 5.0);
    assert_eq!(ledger.body["summary"]["excluded"], 5.0);
    assert_eq!(ledger.body["summary"]["net"], 5.0);
    assert_eq!(ledger.body["results"][0]["attributed_income"], 5.0);
}

#[test]
fn income_categories_include_only_excess_on_the_refund_date() {
    let db = native::split_purchase_with_refund();
    let month = |interval: &str| {
        let response = statistics_get_with_preference(
            None,
            &format!("period=custom&{interval}"),
            &db,
            clock(),
            &backend_rust::statistics::MovementAnalysisSource,
            WITH_INCOME,
        );
        assert_eq!(response.status, 200);
        response.body
    };
    let march = "date_from=2025-03-01&date_to=2025-03-31";
    assert_eq!(month(march)["income_categories"], serde_json::json!([]));
    native::refund(&db, 4, "28.02", "2025-03-03", Some(3), 1);
    let february = month("date_from=2025-02-01&date_to=2025-02-28");
    assert_eq!(february["summary"]["refunds_applied"], 30.03);
    assert_eq!(february["income_categories"][0]["income"], 20.0);
    let report = month(march);
    assert_eq!(report["summary"]["income"], 5.0);
    assert_eq!(report["income_categories"][0]["family_id"], 3);
    assert_eq!(report["income_categories"][0]["income"], 5.0);
    assert_eq!(report["income_categories"][0]["percentage"], 100.0);
    let url = report["income_categories"][0]["movements_url"]
        .as_str()
        .unwrap();
    let ledger = backend_rust::transaction_queries::transaction_list_get(
        &db,
        url.strip_prefix("/?").unwrap(),
    );
    assert_eq!(ledger.body["summary"]["income"], 5.0);
    assert_eq!(ledger.body["summary"]["net"], 5.0);
    assert_eq!(ledger.body["count"], 1);
    let excess = &ledger.body["results"][0];
    assert_eq!(excess["id"], 4);
    assert_eq!(excess["attributed_income"], 5.0);
    assert_eq!(excess["statistics_attribution"]["applied_amount"], 23.02);
}

#[test]
fn an_applied_refund_is_not_an_income_family_contribution() {
    let db = native::report_categories();
    native::movement(&db, 1, "expense", "35", "2025-02-01", Some(1), "Compra");
    native::refund(&db, 2, "30", "2025-03-01", Some(3), 1);
    native::movement(&db, 3, "income", "50", "2025-03-03", Some(3), "Sueldo");
    let report = statistics_get_with_preference(
        None,
        "period=custom&date_from=2025-03-01&date_to=2025-03-31",
        &db,
        clock(),
        &backend_rust::statistics::MovementAnalysisSource,
        WITH_INCOME,
    )
    .body;
    let row = &report["income_categories"][0];
    let query = row["movements_url"]
        .as_str()
        .unwrap()
        .strip_prefix("/?")
        .unwrap();
    let ledger = backend_rust::transaction_queries::transaction_list_get(&db, query);
    assert_eq!(ledger.status, 200);
    assert_eq!(ledger.body["count"], 1);
    assert_eq!(ledger.body["results"][0]["id"], 3);
    assert_eq!(ledger.body["results"][0]["attributed_income"], 50.0);
    assert_eq!(ledger.body["summary"]["net"], row["income"]);
    for invalid in [
        format!("{query}&q=Sueldo"),
        query.replace("kind=income", "kind=expense"),
        query.replace("category_family=3", "category_family=3,4"),
    ] {
        assert_eq!(
            backend_rust::transaction_queries::transaction_list_get(&db, &invalid).status,
            400
        );
    }
}

#[test]
fn income_family_link_tracks_unsplit_refund_excess() {
    let db = native::report_categories();
    native::movement(&db, 1, "expense", "10.00", "2025-02-01", Some(1), "Buy");
    native::refund(&db, 2, "15.00", "2025-03-01", Some(3), 1);
    let report = statistics_get_with_preference(
        None,
        "period=custom&date_from=2025-03-01&date_to=2025-03-31",
        &db,
        clock(),
        &backend_rust::statistics::MovementAnalysisSource,
        WITH_INCOME,
    )
    .body;
    assert_eq!(report["summary"]["income"], 5.0);
    let row = &report["income_categories"][0];
    assert_eq!(row["family_id"], 3);
    assert_eq!(row["income"], 5.0);
    let url = row["movements_url"].as_str().unwrap();
    let ledger = backend_rust::transaction_queries::transaction_list_get(
        &db,
        url.strip_prefix("/?").unwrap(),
    );
    assert_eq!(ledger.body["summary"]["income"], 5.0, "{row}");
}

#[test]
fn empty_month_and_validation_keep_api_contract() {
    let db = native::split_purchase_with_refund();
    let month = api_statistics_month(
        &db,
        2025,
        2,
        &StatisticsRequest {
            basis: Some("analytics"),
            ..Default::default()
        },
        clock(),
    )
    .unwrap();
    assert_eq!(month["scope"]["selected_month"], "2025-02");
    assert_eq!(month["daily_series"].as_array().unwrap().len(), 28);
    let empty = api_statistics_month(
        &db,
        2025,
        1,
        &StatisticsRequest {
            basis: Some("analytics"),
            ..Default::default()
        },
        clock(),
    )
    .unwrap();
    assert_eq!(empty["summary"]["income"], 0.0);
    assert_eq!(empty["activity_status"], "unknown");
    let error = api_statistics(
        &db,
        &StatisticsRequest {
            period: Some("5"),
            ..Default::default()
        },
        clock(),
    )
    .unwrap_err();
    assert_eq!(error.status_code(), 400);
    assert_eq!(error.message(), "El periodo debe ser 3, 6, 12 o custom.");
    let future =
        api_statistics_month(&db, 2025, 4, &StatisticsRequest::default(), clock()).unwrap_err();
    assert_eq!(future.message(), "El mes no puede ser posterior al actual.");
}

#[test]
fn route_adapter_dispatches_both_statistics_endpoints() {
    let db = native::split_purchase_with_refund();
    let report = statistics_get(
        None,
        "period=custom&basis=all&date_from=2025-02-01&date_to=2025-02-28",
        &db,
        clock(),
        &backend_rust::statistics::MovementAnalysisSource,
    );
    assert_eq!(report.status, 200);
    assert_eq!(report.body["summary"]["net_expense"], 23.02);
    assert_eq!(
        object_keys(&report.body),
        [
            "activity_status",
            "analysis",
            "basis_reconciliation",
            "categories",
            "comparison",
            "coverage",
            "data_quality",
            "money_map",
            "monthly_series",
            "scope",
            "summary",
        ]
    );
    assert!(report.body.get("insights").is_none());
    let february = report.body["monthly_series"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["month"] == "2025-02")
        .unwrap();
    assert!(
        february["detail_url"]
            .as_str()
            .unwrap()
            .starts_with("/api/statistics/2025/2/?")
    );
    let mixed = statistics_get(
        None,
        "basis=all&basis=analy%74ics&basis=%FF&malformed=%",
        &db,
        clock(),
        &backend_rust::statistics::MovementAnalysisSource,
    );
    let clean = statistics_get(
        None,
        "basis=analytics",
        &db,
        clock(),
        &backend_rust::statistics::MovementAnalysisSource,
    );
    assert_eq!(mixed, clean);
    let month = statistics_get(
        Some((2025, 2)),
        "basis=analytics",
        &db,
        clock(),
        &backend_rust::statistics::MovementAnalysisSource,
    );
    assert_eq!(month.status, 200);
    assert_eq!(month.body["scope"]["selected_month"], "2025-02");
    assert_eq!(
        object_keys(&month.body),
        [
            "activity_status",
            "categories",
            "daily_series",
            "insights",
            "movements_url",
            "scope",
            "summary",
        ]
    );
    let query_month_report = statistics_get(
        None,
        "year=2026&month=6&basis=all",
        &db,
        clock(),
        &backend_rust::statistics::MovementAnalysisSource,
    );
    assert_eq!(query_month_report.status, 200);
    assert!(query_month_report.body.get("insights").is_none());
    assert!(!object_keys(&query_month_report.body).contains(&"daily_series".to_owned()));
    let empty_month = statistics_get(
        Some((2025, 1)),
        "basis=all",
        &db,
        clock(),
        &backend_rust::statistics::MovementAnalysisSource,
    );
    assert_eq!(empty_month.status, 200);
    assert_eq!(empty_month.body["activity_status"], "unknown");
    assert_eq!(object_keys(&empty_month.body), object_keys(&month.body));
    for month in [(i64::MAX, 1), (2025, i64::MAX)] {
        let invalid = statistics_get(
            Some(month),
            "",
            &db,
            clock(),
            &backend_rust::statistics::MovementAnalysisSource,
        );
        assert_eq!(invalid.status, 400);
        assert_eq!(invalid.body["error"], "Mes no válido.");
    }
}

#[test]
fn comparison_savings_rate_subtracts_django_quantized_decimal_values() {
    let db = native::report_categories();
    for (id, day, expense) in [(10, "2025-01", "29.60"), (12, "2025-02", "30.50")] {
        native::movement(
            &db,
            id,
            "income",
            "100.00",
            &format!("{day}-10"),
            Some(3),
            "Pay",
        );
        native::movement(
            &db,
            id + 1,
            "expense",
            expense,
            &format!("{day}-12"),
            Some(2),
            "Groceries",
        );
    }

    let report = api_statistics(&db, &custom("2025-02-01", "2025-02-28", "all"), clock()).unwrap();

    assert_eq!(report["summary"]["savings_rate"], 69.5);
    assert_eq!(report["comparison"]["previous"]["savings_rate"], 70.4);
    assert_eq!(
        report["comparison"]["changes"]["savings_rate"]["percentage_points"],
        -0.9
    );
}

#[test]
fn recurring_merchants_rank_by_active_months_before_spend_and_limit() {
    let db = native::report_categories();
    let nine_months = [
        "2024-04", "2024-05", "2024-06", "2024-07", "2024-08", "2024-09", "2024-10", "2024-11",
        "2024-12",
    ];
    for merchant in 0..9 {
        for (index, month) in nine_months.iter().enumerate() {
            native::movement(
                &db,
                i64::from(merchant) * 9 + index as i64 + 10,
                "expense",
                "12.00",
                &format!("{month}-10"),
                Some(2),
                &format!("Higher spend {merchant:02}"),
            );
        }
    }
    for (index, month) in nine_months
        .iter()
        .copied()
        .chain(std::iter::once("2025-01"))
        .enumerate()
    {
        native::movement(
            &db,
            200 + index as i64,
            "expense",
            "5.00",
            &format!("{month}-10"),
            Some(2),
            "More active",
        );
    }

    let report = api_statistics(&db, &custom("2024-04-01", "2025-03-31", "all"), clock()).unwrap();
    let merchants = report["analysis"]["merchants"].as_array().unwrap();
    let recurring = report["analysis"]["recurring"].as_array().unwrap();

    assert_eq!(merchants.len(), 8);
    assert!(
        !merchants
            .iter()
            .any(|item| item["description"] == "More active")
    );
    assert_eq!(recurring.len(), 8);
    assert_eq!(recurring[0]["description"], "More active");
    assert_eq!(recurring[0]["active_months"], 10);
}

#[test]
fn injectable_financial_read_model_drives_native_report() {
    struct Source;
    impl backend_rust::statistics::AnalysisSource for Source {
        fn read_analysis(
            &self,
            _: &rusqlite::Connection,
            _: &str,
            _: &str,
            _: &str,
        ) -> Result<Option<Value>, backend_rust::statistics::StatisticsError> {
            Ok(Some(
                serde_json::json!({"summary":{"income":"100.00","net_expense":"20.00","refunds_applied":"0.00","analytical_result":"80.00","savings_rate":"80.0"},"by_date":{"2025-02-10":{"income":"100.00","gross_expense":"20.00","refunds_applied":"0.00"}},"categories":[{"family_id":1,"family_name":"Food","color":"#fff","gross_expense":"20.00","refunds_applied":"0.00","net_expense":"20.00","percentage":"100.0","subcategories":[{"category_id":2,"name":"Lunch","gross_expense":"20.00","refunds_applied":"0.00","net_expense":"20.00","percentage_of_family":"100.0"}]}],"extra_income":"0.00","expense_rows":[],"precomputed_expense_analysis":{"merchants":[],"families":{},"uncategorized_expenses":[]}}),
            ))
        }
    }
    let db = native::split_purchase_with_refund();
    let report = backend_rust::statistics::api_statistics_with_source(
        &db,
        &custom("2025-02-01", "2025-02-28", "analytics"),
        clock(),
        &Source,
    )
    .unwrap();
    assert_eq!(report["summary"]["analytical_result"], 80.0);
    assert_eq!(report["categories"][0]["subcategories"][0]["name"], "Lunch");
}

#[test]
fn live_and_persisted_reports_keep_their_orphan_category_contracts() {
    use backend_rust::financial_read_models::{
        read_model_analysis, recompute_monthly_financial_aggregates,
    };
    let mut db = native::split_purchase_with_refund();
    // A legacy orphan must remain distinct from an explicitly uncategorized movement.
    db.pragma_update(None, "foreign_keys", false).unwrap();
    native::movement(
        &db,
        4,
        "expense",
        "5.04",
        "2025-03-26",
        Some(99),
        "Unknown category",
    );
    db.pragma_update(None, "foreign_keys", true).unwrap();
    native::movement(&db, 5, "expense", "1.02", "2025-03-26", None, "No category");
    let (from, to) = ("2025-03-01", "2025-03-31");
    let report = api_statistics(&db, &custom(from, to, "all"), clock()).unwrap();
    let groups = report["categories"].as_array().unwrap();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["family_name"], "Sin categoría");
    assert_eq!(groups[0]["net_expense"], 6.06);
    assert!(groups[0]["family_id"].is_null());
    assert_eq!(groups[0]["subcategories"][0]["category_id"], 99);

    recompute_monthly_financial_aggregates(&mut db, Some(from), Some(to), None).unwrap();
    let stored = read_model_analysis(&db, from, to, "all").unwrap().unwrap();
    let groups = stored["categories"].as_array().unwrap();
    assert_eq!(groups.len(), 2);
    assert_eq!(groups[0]["family_id"], 99);
    assert_eq!(groups[0]["net_expense"], "5.04");
    assert!(groups[1]["family_id"].is_null());
    assert_eq!(stored["summary"]["net_expense"], "6.06");
}

#[test]
fn report_splits_and_the_workbook_both_consume_earlier_siblings() {
    use backend_rust::financial_read_models::{
        read_model_analysis, recompute_monthly_financial_aggregates,
    };
    use backend_rust::ledger::{allocate_refunds, reporting};
    let mut db = native::split_purchase_with_refund();
    native::refund(&db, 4, "20.00", "2025-02-26", Some(3), 1);
    native::refund(&db, 5, "6.03", "2025-03-03", Some(3), 1);
    native::refund(&db, 6, "1.00", "2025-03-06", Some(3), 1);
    db.execute_batch(
        "UPDATE ledger_transaction SET archived=1 WHERE id=6;
         UPDATE ledger_category SET exclude_from_analytics=1 WHERE id=2;
         INSERT INTO ledger_transactionallocation(category_id,amount,position,transaction_id)
         VALUES(3,3.00,1,5),(2,3.03,0,5);",
    )
    .unwrap();
    let (from, to) = ("2025-03-01", "2025-03-31");
    // February consumed 20.00. March gets just the excess of 7.01 + 6.03 over 10.03.
    assert_eq!(
        statistics_period_summary(&db, from, to, "all").unwrap()["income"],
        3.01
    );
    recompute_monthly_financial_aggregates(&mut db, Some(from), Some(to), None).unwrap();
    assert_eq!(
        read_model_analysis(&db, from, to, "all").unwrap().unwrap()["summary"]["income"],
        "3.01"
    );
    // Filtering the excess by category must not reset the original purchase limit.
    assert_eq!(
        statistics_period_summary(&db, from, to, "analytics").unwrap()["income"],
        1.50
    );
    assert_eq!(
        read_model_analysis(&db, from, to, "analytics")
            .unwrap()
            .unwrap()["summary"]["income"],
        "1.50"
    );
    // Full coverage consumes 20.00 and 7.01 before applying 3.02 to the third refund.
    let from = "2025-02-01";
    let report = statistics_period_summary(&db, from, to, "all").unwrap();
    assert_eq!(report["income"], 23.01);
    assert_eq!(report["refunds_applied"], 30.03);
    recompute_monthly_financial_aggregates(&mut db, Some(from), Some(to), None).unwrap();
    let stored = read_model_analysis(&db, from, to, "analytics")
        .unwrap()
        .unwrap();
    assert_eq!(stored["summary"]["income"], "21.50");
    assert_eq!(stored["summary"]["refunds_applied"], "10.01");

    let rows = reporting::workbook(&db, Some(&[5]), &[1].into()).unwrap();
    assert_eq!(rows.keys().copied().collect::<Vec<_>>(), [1, 3, 4, 5]);
    assert!(rows[&3].movement.allocations.is_empty());
    assert_eq!(rows[&5].movement.allocations[0].category_id, Some(2));
    let linked = [5, 4, 3].map(|id| rows[&id].linked_to(&rows[&1]));
    let allocations = allocate_refunds(&linked).unwrap();
    assert_eq!(allocations[2].extra, 301);
    assert_eq!(allocations[2].refund.id, 5);
}

#[test]
fn financial_limits_apply_to_aggregate_inputs_and_preserve_existing_rows() {
    use backend_rust::financial_read_models::{
        FinancialReadModelError, recompute_monthly_financial_aggregates,
    };
    let mut db = native::split_purchase_with_refund();
    let rebuild = |db: &mut Connection| {
        recompute_monthly_financial_aggregates(db, Some("2025-02-01"), Some("2025-02-28"), None)
    };
    rebuild(&mut db).unwrap();
    db.execute(
        "UPDATE ledger_transactionallocation SET amount = 1000000000000 WHERE position=0",
        [],
    )
    .unwrap();
    assert!(matches!(
        rebuild(&mut db),
        Err(FinancialReadModelError::Overflow)
    ));
    let unchanged: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM ledger_monthlyfinancialaggregate WHERE gross_expense=30.03",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(unchanged, 2);
}

fn refund_of_refund(date: &str) -> Connection {
    let db = native::split_purchase_with_refund();
    native::movement(&db, 91, "expense", "10.00", date, Some(1), "Purchase");
    native::refund(&db, 92, "10.00", "2025-02-26", Some(3), 91);
    native::refund(&db, 93, "1.00", "2025-03-06", Some(3), 92);
    db
}

#[test]
fn report_refund_target_outside_the_window_is_not_itself_a_candidate() {
    let mut db = refund_of_refund("2025-01-21");
    // Row 92 is only included as the target of 93. Evaluating its own target
    // would require a January row unrelated to this March report.
    let summary = statistics_period_summary(&db, "2025-03-01", "2025-03-31", "all").unwrap();
    assert_eq!(summary["income"], 1.0);
    // Deferred foreign keys let the reader see a broken link until rollback.
    let db = db.transaction().unwrap();
    db.execute(
        "UPDATE ledger_transaction SET refund_for_id=9000 WHERE id=93",
        [],
    )
    .unwrap();
    assert!(statistics_period_summary(&db, "2025-03-01", "2025-03-31", "all").is_err());
}

#[test]
fn earlier_refund_consumes_a_purchase_only_when_it_is_refunded_again() {
    use backend_rust::financial_read_models::{
        read_model_analysis, recompute_monthly_financial_aggregates,
    };
    let mut db = refund_of_refund("2025-02-21");
    let (from, to) = ("2025-03-01", "2025-03-31");
    // A link to an earlier refund alone does not pull in the original purchase.
    let check = |db: &mut Connection, expected: &str| {
        recompute_monthly_financial_aggregates(db, Some(from), Some(to), None).unwrap();
        let stored = read_model_analysis(db, from, to, "all").unwrap().unwrap();
        assert_eq!(stored["summary"]["income"], expected);
        assert_eq!(stored["extra_income"], expected);
    };
    check(&mut db, "1.00");
    // Row 92 already repaid purchase 91, making all of 94 extra income.
    native::refund(&db, 94, "5.00", "2025-03-07", Some(3), 91);
    check(&mut db, "6.00");
}

#[test]
fn report_invalid_money_is_a_ledger_error_and_never_partially_persisted() {
    use backend_rust::financial_read_models::{
        FinancialReadModelError, recompute_monthly_financial_aggregates,
    };
    use backend_rust::ledger::LedgerError;
    for invalid in [
        "UPDATE ledger_transaction SET amount='1.005' WHERE id=1",
        "UPDATE ledger_transactionallocation SET amount='1.005' WHERE position=0",
    ] {
        let mut db = native::split_purchase_with_refund();
        db.execute(invalid, []).unwrap();
        let error = recompute_monthly_financial_aggregates(
            &mut db,
            Some("2025-02-01"),
            Some("2025-02-28"),
            None,
        )
        .unwrap_err();
        assert!(
            matches!(
                error,
                FinancialReadModelError::Ledger(LedgerError::InvalidAmount)
            ),
            "{error:?}"
        );
        let count: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM ledger_monthlyfinancialaggregate",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 0);
    }
}

#[test]
fn an_earlier_refund_consumes_the_purchase_even_outside_the_report() {
    use backend_rust::dashboard_metrics::dashboard_metrics;
    use backend_rust::financial_read_models::{
        read_model_analysis, recompute_monthly_financial_aggregates,
    };
    use backend_rust::transaction_queries::transaction_list_get;

    let mut db = native::report_categories();
    native::movement(&db, 1, "expense", "10.00", "2025-01-02", Some(2), "Shoes");
    native::refund(&db, 2, "6.00", "2025-02-02", Some(3), 1);
    native::refund(&db, 3, "6.00", "2025-03-02", Some(3), 1);
    let (from, to) = ("2025-03-01", "2025-03-31");
    let dashboard = dashboard_metrics(&db, Some("2025-03"), to).unwrap();
    let direct = statistics_period_summary(&db, from, to, "all").unwrap();
    let list = transaction_list_get(
        &db,
        "statistics_attribution=report&date_from=2025-03-01&date_to=2025-03-31&analytics=all",
    );
    let family = transaction_list_get(
        &db,
        "statistics_attribution=income&kind=income&category_family=3&date_from=2025-03-01&date_to=2025-03-31&analytics=all",
    );
    let rebuild = |db: &mut Connection, start| {
        recompute_monthly_financial_aggregates(db, Some(start), Some(to), None).unwrap();
        read_model_analysis(db, from, to, "all").unwrap().unwrap()
    };
    let single = rebuild(&mut db, from);
    let whole = rebuild(&mut db, "2025-01-01");
    let audit = backend_rust::audit_finances::audit(
        &mut db,
        backend_rust::audit_finances::AuditOptions {
            all_history: true,
            fail_on_drift: false,
        },
        chrono::NaiveDate::from_ymd_opt(2025, 3, 31).unwrap(),
    )
    .unwrap();
    assert_eq!(audit.drift_count(), 0);
    assert_eq!(dashboard.income, 200);
    assert_eq!(direct["income"], 2.0);
    for details in [list, family] {
        assert_eq!(details.body["summary"]["count"], 1);
        assert_eq!(details.body["statistics_attribution"]["income"], 2.0);
        assert_eq!(details.body["statistics_attribution"]["extra_income"], 2.0);
    }
    assert_eq!(single["summary"]["income"], "2.00");
    assert_eq!(single, whole);
}

#[test]
fn partial_month_rebuild_preserves_the_rest_of_the_month() {
    use backend_rust::financial_read_models::{
        read_model_analysis, recompute_monthly_financial_aggregates,
    };
    let mut db = native::report_categories();
    native::movement(&db, 1, "income", "10.00", "2025-03-01", Some(3), "Pay");
    native::movement(&db, 2, "income", "4.00", "2025-03-26", Some(3), "Bonus");
    recompute_monthly_financial_aggregates(&mut db, Some("2025-03-02"), Some("2025-03-26"), None)
        .unwrap();
    let stored = read_model_analysis(&db, "2025-03-01", "2025-03-31", "all")
        .unwrap()
        .unwrap();
    assert_eq!(stored["summary"]["income"], "14.00");
}

#[test]
fn partial_month_reads_only_include_extra_income_in_range() {
    use backend_rust::financial_read_models::{
        read_model_analysis, recompute_monthly_financial_aggregates,
    };
    let mut db = native::report_categories();
    native::movement(&db, 1, "expense", "10.00", "2025-03-01", Some(2), "Shoes");
    native::refund(&db, 2, "12.00", "2025-03-02", Some(3), 1);
    recompute_monthly_financial_aggregates(&mut db, None, None, None).unwrap();
    let stored = read_model_analysis(&db, "2025-03-03", "2025-03-31", "all")
        .unwrap()
        .unwrap();
    assert_eq!(stored["summary"]["income"], "0.00");
    assert_eq!(stored["extra_income"], "0.00");
}

#[test]
fn legacy_refunds_share_the_archived_purchase_limit_without_restoring_the_expense() {
    use backend_rust::financial_read_models::{
        read_model_analysis, recompute_monthly_financial_aggregates,
    };
    let mut db = native::report_categories();
    native::movement(&db, 1, "expense", "10.00", "2025-01-02", Some(2), "Shoes");
    native::refund(&db, 2, "6.00", "2025-02-02", Some(3), 1);
    native::refund(&db, 3, "6.00", "2025-03-02", Some(3), 1);
    db.execute("UPDATE ledger_transaction SET archived=1 WHERE id=1", [])
        .unwrap();
    for from in ["2025-01-01", "2025-03-01"] {
        let to = "2025-03-31";
        let live = statistics_period_summary(&db, from, to, "all").unwrap();
        assert_eq!(live["income"], 2.0);
        assert_eq!(live["net_expense"], 0.0);
        assert_eq!(live["refunds_applied"], 0.0);
        recompute_monthly_financial_aggregates(&mut db, Some(from), Some(to), None).unwrap();
        let cached = read_model_analysis(&db, from, to, "all").unwrap().unwrap();
        assert_eq!(cached["summary"]["income"], "2.00");
        assert_eq!(cached["summary"]["net_expense"], "0.00");
        assert_eq!(cached["summary"]["refunds_applied"], "0.00");
    }
}
