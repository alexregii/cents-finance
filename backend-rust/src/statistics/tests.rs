use super::http::{statistics_get, statistics_get_with_preference};
use super::*;
use crate::financial_read_models as model;

const CLOCK: StatisticsClock<'static> = StatisticsClock {
    today: "2025-05-31",
    now: "2025-05-31T12:00:00Z",
};

fn ledger() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let mut db = Connection::open(dir.path().join("ledger.sqlite3")).unwrap();
    ledger_sqlite_migrations::migrate(&mut db).unwrap();
    db.execute_batch("INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
        VALUES(1,'Checking','checking',0,1,'#eee','2025-01-01');
        INSERT INTO ledger_category(id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite,parent_id)
        VALUES(1,'A','expense','#ccc','',1,0,1,0,NULL),(2,'Child','expense','#bbb','',1,0,2,0,1),
              (3,'Salary','income','#aaa','',1,0,3,0,NULL),(4,'Z','expense','#eee','',1,1,4,0,NULL);").unwrap();
    (dir, db)
}

struct Cached;
impl AnalysisSource for Cached {
    fn read_analysis(
        &self,
        db: &Connection,
        start: &str,
        end: &str,
        basis: &str,
    ) -> Result<Option<Value>, StatisticsError> {
        Ok(model::read_model_analysis(db, start, end, basis).unwrap())
    }
}

#[test]
fn cached_purchases_count_only_positive_net_after_all_refunds() {
    let (_dir, mut db) = ledger();
    db.execute_batch("INSERT INTO ledger_transaction(id,kind,amount,date,category_id,description,refund_for_id,
        account_id,notes,source,fingerprint,archived,allocation_revision,created_at,updated_at)
        VALUES (1,'expense',10,'2025-01-16',NULL,' Shop ',NULL,1,'','manual','',0,0,'2025-01-16','2025-01-16'),
               (2,'expense',6,'2025-01-16',2,'Shop',NULL,1,'','manual','',0,0,'2025-01-16','2025-01-16'),
               (3,'expense',9,'2025-01-16',4,'Shop',NULL,1,'','manual','',0,0,'2025-01-16','2025-01-16'),
               (4,'expense',5,'2025-02-20',2,'Shop',NULL,1,'','manual','',0,0,'2025-02-20','2025-02-20'),
               (5,'income',2,'2025-03-01',3,'Refund',4,1,'','manual','',0,0,'2025-03-01','2025-03-01'),
               (6,'income',4,'2025-03-02',3,'Refund',4,1,'','manual','',0,0,'2025-03-02','2025-03-02'),
               (7,'income',9,'2025-03-02',3,'Refund',3,1,'','manual','',0,0,'2025-03-02','2025-03-02'),
               (8,'income',1,'2025-03-02',3,'Refund',1,1,'','manual','',0,0,'2025-03-02','2025-03-02');
        INSERT INTO ledger_transactionallocation(category_id,amount,position,transaction_id)
        VALUES(1,4,0,1),(2,6,1,1);").unwrap();
    model::recompute_monthly_financial_aggregates(&mut db, None, None, None).unwrap();
    for basis in ["analytics", "all"] {
        let query = format!("period=custom&date_from=2025-01-15&date_to=2025-03-03&basis={basis}");
        let live = statistics_get(None, &query, &db, CLOCK, &MovementAnalysisSource);
        let cached = statistics_get(None, &query, &db, CLOCK, &Cached);
        assert_eq!(live.status, 200, "{}", live.body);
        let shop = &cached.body["analysis"]["merchants"][0];
        assert_eq!(shop["transaction_count"], 2);
        assert_eq!(shop["last_date"], "2025-01-16");
        assert_eq!(shop["active_months"], 1);
        assert_eq!(shop["typical_monthly_expense"], 15.0);
        assert_eq!(cached.body, live.body);
        let family = &cached.body["categories"][0];
        assert!(
            family["movements_url"]
                .as_str()
                .unwrap()
                .contains("category_family=1")
        );
        assert!(
            family["subcategories"][0]["movements_url"]
                .as_str()
                .unwrap()
                .contains("category=2")
        );
        let detail = statistics_get(Some((2025, 1)), &query, &db, CLOCK, &Cached);
        let monthly_family = &detail.body["categories"][0];
        assert_eq!(monthly_family["net_expense"], family["net_expense"]);
        assert!(
            monthly_family["movements_url"]
                .as_str()
                .unwrap()
                .ends_with("category_family=1&statistics_attribution=purchase")
        );
        assert!(
            monthly_family["subcategories"][0]["movements_url"]
                .as_str()
                .unwrap()
                .ends_with("statistics_attribution=purchase&category=2")
        );
        let cells = &cached.body["analysis"]["category_matrix"]["rows"][0]["values"];
        for (i, range) in [
            "01-15&date_to=2025-01-31",
            "02-01&date_to=2025-02-28",
            "03-01&date_to=2025-03-03",
        ]
        .iter()
        .enumerate()
        {
            assert!(cells[i]["movements_url"].as_str().unwrap().contains(range));
        }
    }
    db.execute("UPDATE ledger_monthlyfinancialaggregate SET payload=json_set(payload,'$.calculation_version',2) WHERE month='2025-02-01' AND basis='all'",[]).unwrap();
    let read = |basis| model::read_model_payload(&db, "2025-01-15", "2025-03-03", basis).unwrap();
    assert!(read("all").is_none());
    assert_eq!(model::invalidate_legacy_aggregates(&db).unwrap(), 1);
    assert_eq!(model::invalidate_legacy_aggregates(&db).unwrap(), 0);
    assert!(read("all").is_none());
    assert!(read("analytics").is_some());
    assert_eq!(
        model::rebuild_dirty_financial_aggregates(&mut db, 1, None, None).unwrap()["rebuilt"],
        1
    );
    db.execute("UPDATE ledger_transaction SET amount=1 WHERE id=6", [])
        .unwrap();
    model::invalidate_aggregates(&db, 6).unwrap();
    for basis in ["analytics", "all"] {
        assert!(
            model::read_model_payload(&db, "2025-02-01", "2025-02-28", basis)
                .unwrap()
                .is_none()
        );
    }
    assert_eq!(
        model::rebuild_dirty_financial_aggregates(&mut db, 2, None, None).unwrap()["rebuilt"],
        4
    );
    let query = "period=custom&date_from=2025-01-15&date_to=2025-03-03";
    let result = statistics_get(None, query, &db, CLOCK, &Cached);
    assert_eq!(
        result.body["analysis"]["merchants"][0]["transaction_count"],
        3
    );
    assert_eq!(
        result.body,
        statistics_get(None, query, &db, CLOCK, &MovementAnalysisSource).body
    );
}

#[test]
fn income_preference_works_with_a_cached_source() {
    let (_dir, mut db) = ledger();
    db.execute_batch("INSERT INTO ledger_transaction(kind,amount,date,category_id,description,
        account_id,notes,source,fingerprint,archived,allocation_revision,created_at,updated_at)
        VALUES('income',222.22,'2025-03-01',3,'Salary',1,'','manual','',0,0,'2025-03-01','2025-03-01');").unwrap();
    model::recompute_monthly_financial_aggregates(&mut db, None, None, None).unwrap();
    let query = "period=custom&date_from=2025-03-01&date_to=2025-03-31";
    let get =
        |prefer| statistics_get_with_preference(None, query, &db, CLOCK, &Cached, prefer).body;
    let mut report = get(Some(r#"include="income_categories""#));
    assert_eq!(report["income_categories"][0]["income"], 222.22);
    assert!(report["movements_url"].is_string());
    let object = report.as_object_mut().unwrap();
    object.remove("income_categories");
    object.remove("movements_url");
    assert_eq!(report, get(None));
}

#[test]
fn income_breakdown_uses_one_category_basis_across_periods_and_cache() {
    let (_dir, mut db) = ledger();
    db.pragma_update(None, "foreign_keys", false).unwrap();
    db.execute_batch("INSERT INTO ledger_transaction(kind,amount,date,category_id,description,
        account_id,notes,source,fingerprint,archived,allocation_revision,created_at,updated_at)
        VALUES('expense',10,'2025-02-15',999,'Legacy',1,'','manual','b',0,0,'2025-02-15','2025-02-15'),
              ('expense',10,'2025-03-15',999,'Legacy',1,'','manual','c',0,0,'2025-03-15','2025-03-15');").unwrap();
    model::recompute_monthly_financial_aggregates(&mut db, None, None, None).unwrap();
    let query = "period=custom&date_from=2025-03-01&date_to=2025-03-31";
    let get = |source: &dyn AnalysisSource| {
        statistics_get_with_preference(
            None,
            query,
            &db,
            CLOCK,
            source,
            Some(r#"include="income_categories""#),
        )
    };
    let report = get(&Cached);
    assert_eq!(report.status, 200);
    let reconciliation = &report.body["basis_reconciliation"];
    assert_eq!(reconciliation["excluded_summary"]["net_expense"], 0.0);
    assert_eq!(reconciliation["excluded_categories"], serde_json::json!([]));
    let live = get(&MovementAnalysisSource);
    assert_eq!(
        report.body["comparison"]["category_variations"],
        live.body["comparison"]["category_variations"]
    );
    assert_eq!(report.body, live.body);
}

#[test]
fn reports_respect_month_limits_at_both_calendar_edges() {
    let (_dir, db) = ledger();
    let month = |m| statistics_get(Some((1, m)), "", &db, CLOCK, &MovementAnalysisSource);
    assert_eq!(month(1).status, 400);
    assert_eq!(month(3).body["insights"]["rhythm"]["comparison_months"], 1);
    let last = complete_date("9999-12-31").unwrap();
    for from in ["9999-12-31", "9990-01-01"] {
        validate_statistics_range(complete_date(from).unwrap(), last, last).unwrap();
    }
    assert!(validate_statistics_range(complete_date("9989-12-31").unwrap(), last, last).is_err());
}

#[test]
fn quality_counts_distinguish_empty_tables_from_sql_errors() {
    let (_dir, db) = ledger();
    let get = || statistics_get(None, "period=3", &db, CLOCK, &MovementAnalysisSource);
    let ok = get();
    assert_eq!(
        ok.body["data_quality"]["possible_bank_transfers"]["count"],
        0
    );
    assert_eq!(ok.body["coverage"]["banking"]["status"], "not_configured");
    db.execute_batch("CREATE TEMP VIEW ledger_banktransaction AS SELECT 'pending' AS status,'2025-05-01' AS booking_date;").unwrap();
    assert_eq!(get().status, 500);
}

#[test]
fn large_variations_and_spike_medians_retain_every_half_cent() {
    let (_dir, db) = ledger();
    db.execute_batch(
        "WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<200),
        samples(date,category,n,extra) AS (VALUES ('2025-01-01',1,100,0),('2025-02-01',1,100,0),
            ('2025-03-01',1,100,0.01),('2025-04-01',1,100,0.01),
            ('2025-05-01',1,200,0.01),('2025-05-01',4,200,0.02))
        INSERT INTO ledger_transaction(kind,amount,date,category_id,description,
        account_id,notes,source,fingerprint,archived,allocation_revision,created_at,updated_at)
        SELECT 'expense',500000000000+CASE WHEN i=1 THEN extra ELSE 0 END,date,category,'Shop',
            1,'','manual','',0,0,date,date FROM samples JOIN seq ON i<=n;",
    )
    .unwrap();
    let query = "period=custom&date_from=2025-05-01&date_to=2025-05-02&basis=all";
    let get = |month| statistics_get(month, query, &db, CLOCK, &MovementAnalysisSource).body;
    let period = get(None);
    for key in ["category_variations", "category_drivers"] {
        assert_eq!(period["comparison"][key][0]["family_name"], "Z");
    }
    let month = get(Some((2025, 5)));
    assert_eq!(
        month["insights"]["spikes"]["items"][0]["median_net_expense"].to_string(),
        "50000000000000.005"
    );
}

#[test]
fn banking_coverage_checks_every_connection_and_the_latest_attempt() {
    let (_dir, db) = ledger();
    let today = complete_date(CLOCK.today).unwrap();
    let banking =
        || coverage::statistics_coverage(&db, today, today, CLOCK).unwrap()["banking"].clone();
    assert_eq!(banking()["status"], "not_configured");
    db.execute_batch(
        "CREATE TEMP TABLE ledger_bankconnection(id,status,sync_status,last_synced_at);
        CREATE TEMP TABLE ledger_banksyncrun(id,connection_id,status,started_at);
        INSERT INTO ledger_bankconnection VALUES(1,'authorized','ok',NULL);",
    )
    .unwrap();
    assert_eq!(banking()["status"], "attention");
    db.execute_batch(
        "UPDATE ledger_bankconnection SET last_synced_at='2025-05-24 12:00:00';
        INSERT INTO ledger_bankconnection VALUES(2,'authorized','ok','2025-05-31 09:00:00');",
    )
    .unwrap();
    assert_eq!(
        banking(),
        json!({"status":"current","pending_count":0,"last_synced_at":"2025-05-31T09:00:00+00:00"})
    );
    db.execute_batch("UPDATE ledger_bankconnection SET sync_status='error' WHERE id=1;")
        .unwrap();
    assert_eq!(banking()["status"], "attention");
    db.execute_batch(
        "UPDATE ledger_bankconnection SET sync_status='ok';
        INSERT INTO ledger_banksyncrun VALUES(1,1,'failed','2025-05-31 10:00:00');",
    )
    .unwrap();
    assert_eq!(banking()["status"], "attention");
}

#[test]
fn links_keep_encoded_filters_and_only_attribute_single_families() {
    let mut report = json!({
        "scope":{"date_from":"2025-03-01","date_to":"2025-03-31","basis":"analytics"},
        "analysis":{"merchants":[{"description":"té +"}]},
        "money_map":{"links":[{"category_families":[9,null,11]},{"category_families":[null]},{"category_families":[]}]}
    });
    links::add_statistics_links(&mut report);
    let prefix = "/?tab=transactions&date_from=2025-03-01&date_to=2025-03-31&analytics=included";
    let links = &report["money_map"]["links"];
    assert_eq!(
        links[0]["movements_url"],
        format!("{prefix}&category_family=9%2Cuncategorized%2C11")
    );
    assert_eq!(
        links[1]["movements_url"],
        format!("{prefix}&category_family=uncategorized&statistics_attribution=purchase")
    );
    assert!(links[2].get("movements_url").is_none());
    assert_eq!(
        report["analysis"]["merchants"][0]["movements_url"],
        format!("{prefix}&description=t%C3%A9+%2B&statistics_attribution=purchase")
    );
}

#[test]
fn injected_months_are_optional_but_must_be_exact() {
    let mut payload = json!({"summary":{"income":0,"net_expense":0,"refunds_applied":0,"analytical_result":0},
        "precomputed_expense_analysis":{"merchants":[{"net_expense":1}],"families":{"1":{"net_expense":1,"months":{}}}}});
    let loaded = analysis::Analysis::from_payload(&payload).unwrap();
    assert!(loaded.merchants[0].months.is_empty());
    assert!(loaded.family_expenses[0].months.is_empty());
    for path in [
        "/precomputed_expense_analysis/merchants/0",
        "/precomputed_expense_analysis/families/1",
    ] {
        payload.pointer_mut(path).unwrap()["months"] = json!({"2025-03":"1.005"});
        assert!(analysis::Analysis::from_payload(&payload).is_err());
        payload.pointer_mut(path).unwrap()["months"] = json!({});
    }
}

#[test]
fn duplicate_families_use_first_amount_and_ties_keep_id_order() {
    struct Duplicates;
    impl AnalysisSource for Duplicates {
        fn read_analysis(
            &self,
            _: &Connection,
            start: &str,
            _: &str,
            _: &str,
        ) -> Result<Option<Value>, StatisticsError> {
            let amounts = if start == "2025-03-01" {
                vec![(Some(3), 6), (Some(1), 10), (Some(1), 90), (None, 6)]
            } else {
                vec![(Some(1), 4), (Some(1), 40), (Some(2), 6)]
            };
            let rows=amounts.into_iter().map(|(id,amount)|json!({
                "family_id":id,"family_name":"Same","gross_expense":amount,"refunds_applied":0,"net_expense":amount,"percentage":0
            })).collect::<Vec<_>>();
            Ok(Some(
                json!({"summary":{"income":0,"net_expense":0,"refunds_applied":0,"analytical_result":0},"categories":rows}),
            ))
        }
    }
    let (_dir, db) = ledger();
    let result = statistics_get(
        None,
        "period=custom&date_from=2025-03-01&date_to=2025-03-31",
        &db,
        CLOCK,
        &Duplicates,
    );
    let drivers = result.body["comparison"]["category_drivers"]
        .as_array()
        .unwrap();
    assert_eq!(drivers.len(), 3);
    for (row, (id, delta)) in drivers
        .iter()
        .zip([(None, 6.0), (Some(1), 6.0), (Some(2), -6.0)])
    {
        assert_eq!(row["family_id"], json!(id));
        assert_eq!(row["change"], delta);
    }
}
