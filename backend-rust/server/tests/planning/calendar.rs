use super::ledger;
use backend_rust::planning;
use rusqlite::{Connection, params};
use serde_json::{Value, json};

fn july_rule(db: &Connection, id: i64, account: i64) {
    db.execute(
        "INSERT INTO ledger_recurringrule
             (id,name,kind,amount,frequency,day_of_month,start_date,active,notes,account_id,category_id)
         VALUES (?1,'Cuota '||?1,'expense',10,'monthly',20,'2026-07-20',1,'',?2,1)",
        params![id,account],
    ).unwrap();
}

fn projection(db: &mut Connection, start: &str, end: &str) -> Value {
    let fields = [("account", "1"), ("date_from", start), ("date_to", end)]
        .into_iter()
        .map(|(key, value)| (key.to_owned(), Some(value.to_owned())));
    planning::liquidity::forecast(db, fields, "2026-07-20T10:00:00Z".parse().unwrap()).unwrap()
}

fn calendar(db: &Connection, month: &str) -> Value {
    planning::calendar(db, month.parse().unwrap(), "2026-07-20".parse().unwrap()).unwrap()
}

#[test]
fn liquidity_detects_duplicate_integer_ids_before_reading_the_accounts() {
    let mut db = Connection::open_in_memory().unwrap();
    for (raw, message) in [
        (
            " +٠_١ ".to_owned(),
            "Las cuentas deben ser identificadores válidos y no repetirse.",
        ),
        (
            "1.0".to_owned(),
            "Las cuentas deben ser identificadores válidos.",
        ),
        (
            "9".repeat(4301),
            "Las cuentas deben ser identificadores válidos.",
        ),
    ] {
        let ids = ["1".to_owned(), raw]
            .into_iter()
            .map(|id| ("account".to_owned(), Some(id)));
        let now = "2026-07-20T10:00:00Z".parse().unwrap();
        let Err(planning::Problem::Invalid(error)) =
            planning::liquidity::forecast(&mut db, ids, now)
        else {
            panic!("invalid account accepted");
        };
        assert_eq!(error, message);
    }
}

#[test]
fn future_calendar_and_liquidity_include_todays_pending_override_once() {
    let (_dir, mut db) = ledger();
    july_rule(&db, 1, 1);
    db.execute_batch(
        "INSERT INTO ledger_recurringoccurrence
             (rule_id,due_date,amount,status,reserve_consumed_amount,created_at)
         VALUES (1,'2026-07-20',12.25,'pending',0,'2026-07-01');",
    )
    .unwrap();
    let changes = db.total_changes();
    let future = calendar(&db, "2026-08-01");
    let liquidity = projection(&mut db, "2026-07-26", "2026-09-05");
    assert_eq!(liquidity["starting_balance"], 87.75);
    let adjustments = liquidity["accounts"][0]["starting_adjustments"]
        .as_array()
        .unwrap();
    assert_eq!(adjustments.len(), 1);
    assert_eq!(adjustments[0]["date"], "2026-07-20");
    assert_eq!(adjustments[0]["signed_amount"], -12.25);
    assert_eq!(future["days"][0]["ending_balance"], 87.75);
    assert_eq!(future["forecast_count"], 1);
    assert_eq!(future["days"][25]["date"], "2026-08-20");
    assert_eq!(future["days"][25]["ending_balance"], 77.75);
    let days = future["days"].as_array().unwrap();
    let series = liquidity["daily_series"].as_array().unwrap();
    assert_eq!(days.len(), series.len());
    for (day, flow) in days.iter().zip(series) {
        assert_eq!(day["date"], flow["date"]);
        assert_eq!(
            day["ending_balance"], flow["closing_balance"],
            "{}",
            day["date"]
        );
        assert_eq!(day["projected_expense"], flow["forecast_expense"]);
    }
    let july = calendar(&db, "2026-07-01");
    assert_eq!(july["forecast_count"], 1);
    assert_eq!(july["days"][22]["date"], "2026-07-20");
    assert_eq!(july["days"][22]["projected_expense"], 12.25);
    assert_eq!(july["days"][22]["ending_balance"], 87.75);
    assert_eq!(july["days"][22]["forecast"][0]["rule_id"], 1);
    assert_eq!(db.total_changes(), changes);
}

#[test]
fn inactive_accounts_do_not_contribute_opening_amounts_or_visible_forecasts() {
    let (_dir, mut db) = ledger();
    july_rule(&db, 2, 2);
    db.execute(
        "UPDATE ledger_recurringrule SET day_of_month=22 WHERE id=2",
        [],
    )
    .unwrap();
    let changes = db.total_changes();
    let future = calendar(&db, "2026-08-01");
    assert_eq!(future["days"][0]["ending_balance"], 100.0);
    assert_eq!(future["forecast_count"], 0);
    assert_eq!(future["warning"], "");
    for day in future["days"].as_array().unwrap() {
        assert_eq!(day["ending_balance"], 100.0);
        assert_eq!(day["forecast"], json!([]));
    }
    let liquidity = projection(&mut db, "2026-07-26", "2026-09-05");
    assert_eq!(liquidity["starting_balance"], 100.0);
    assert_eq!(db.total_changes(), changes);
}

#[test]
fn confirmed_items_keep_historical_category_and_refund_hints() {
    let (_dir, db) = ledger();
    db.execute_batch(
        "INSERT INTO ledger_category
             (id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite,parent_id)
         VALUES (2,'Cuotas','expense','#ccc','ticket',0,0,2,0,1);
         INSERT INTO ledger_transaction
             (id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,
              account_id,category_id,allocation_revision,refund_for_id)
         VALUES (1,'expense',10,'2026-07-20','Club','','manual','',0,'2026-07-20','2026-07-20',1,2,0,NULL),
                (2,'income',10,'2026-07-21','Club','','manual','',0,'2026-07-21','2026-07-21',1,NULL,0,1);",
    )
    .unwrap();
    let july = calendar(&db, "2026-07-01");
    let charge = &july["days"][22]["confirmed"][0];
    assert_eq!(
        charge["category"],
        json!({"display_name":"Servicios · Cuotas","icon":"ticket"})
    );
    assert_eq!(charge["is_refund"], false);
    let refund = &july["days"][23]["confirmed"][0];
    assert_eq!(refund["category"], Value::Null);
    assert_eq!(refund["is_refund"], true);
}

#[test]
fn resolved_dates_do_not_add_a_second_expense_to_the_grid() {
    let (_dir, mut db) = ledger();
    july_rule(&db, 1, 1);
    db.execute_batch(
        "INSERT INTO ledger_recurringoccurrence
             (id,rule_id,due_date,amount,status,reserve_consumed_amount,created_at)
         VALUES (1,1,'2026-07-20',12.25,'confirmed',0,'2026-07-01'),
                (2,1,'2026-08-20',10,'skipped',0,'2026-07-01');
         INSERT INTO ledger_transaction
             (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,
              account_id,category_id,allocation_revision,recurring_occurrence_id)
         VALUES ('expense',12.25,'2026-07-20','Cuota 1','','manual','',0,'2026-07-20',
                 '2026-07-20',1,1,0,1);",
    )
    .unwrap();
    let changes = db.total_changes();
    let july = calendar(&db, "2026-07-01");
    assert_eq!(july["confirmed_count"], 1);
    assert_eq!(july["forecast_count"], 0);
    assert_eq!(july["days"][22]["ending_balance"], 87.75);
    assert_eq!(july["days"][22]["confirmed"][0]["rule_id"], 1);
    let august = calendar(&db, "2026-08-01");
    assert_eq!(august["confirmed_count"], 0);
    assert_eq!(august["forecast_count"], 0);
    let liquidity = projection(&mut db, "2026-07-26", "2026-09-05");
    assert_eq!(liquidity["starting_balance"], 87.75);
    assert_eq!(liquidity["accounts"][0]["starting_adjustments"], json!([]));
    assert_eq!(august["days"][25]["ending_balance"], 87.75);
    assert_eq!(db.total_changes(), changes);
}

#[test]
fn projections_keep_rule_order_for_adjustments_and_date_order_for_the_calendar() {
    let (_dir, mut db) = ledger();
    for id in 1..=4 {
        july_rule(&db, id, 1);
    }
    db.execute_batch(
        "UPDATE ledger_recurringrule SET name='Beta' WHERE id IN (1,3);
         UPDATE ledger_recurringrule SET name='Alfa' WHERE id=2;
         UPDATE ledger_recurringrule SET day_of_month=21 WHERE id=4;",
    )
    .unwrap();
    let july = calendar(&db, "2026-07-01");
    let forecast = july["days"][22]["forecast"].as_array().unwrap();
    assert_eq!(forecast[0]["rule_id"], 2);
    assert_eq!(
        forecast
            .iter()
            .map(|event| event["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "forecast:2:2026-07-20",
            "forecast:1:2026-07-20",
            "forecast:3:2026-07-20"
        ]
    );
    let liquidity = projection(&mut db, "2026-09-01", "2026-09-05");
    let adjustments = liquidity["accounts"][0]["starting_adjustments"]
        .as_array()
        .unwrap();
    assert_eq!(
        adjustments
            .iter()
            .map(|event| event["source_id"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        [2, 2, 1, 1, 3, 3, 4, 4]
    );
    assert_eq!(liquidity["starting_balance"], 20.0);
    db.execute_batch(
        "INSERT INTO ledger_recurringoccurrence
             (rule_id,due_date,amount,status,reserve_consumed_amount,created_at)
         VALUES (1,'2026-07-19',1,'pending',0,'2026-07-01');",
    )
    .unwrap();
    let unknown = projection(&mut db, "2026-09-01", "2026-09-05");
    assert_eq!(unknown["status"], "unknown");
    assert_eq!(
        unknown["accounts"][0]["unknown_reasons"],
        json!(["overdue_recurring_occurrence"])
    );
    assert_eq!(unknown.get("starting_balance"), Some(&Value::Null));
    let first = &unknown["daily_series"][0];
    assert_eq!(first["date"], "2026-09-01");
    assert_eq!(first.get("closing_balance"), Some(&Value::Null));
}

#[test]
fn dormant_occurrences_do_not_need_a_decodable_amount_for_active_projections() {
    let (_dir, mut db) = ledger();
    july_rule(&db, 2, 2);
    db.execute_batch(
        "INSERT INTO ledger_recurringoccurrence
             (rule_id,due_date,amount,status,reserve_consumed_amount,created_at)
         VALUES (2,'2026-07-20','dañado','pending',0,'2026-07-01');",
    )
    .unwrap();
    let july = calendar(&db, "2026-07-01");
    assert_eq!(july["forecast_count"], 0);
    let known = projection(&mut db, "2026-07-20", "2026-07-25");
    assert_eq!(known["starting_balance"], 100.0);
    db.execute("UPDATE ledger_account SET active=1 WHERE id=2", [])
        .unwrap();
    assert_eq!(
        projection(&mut db, "2026-07-20", "2026-07-25")["starting_balance"],
        100.0,
    );
    assert!(
        planning::calendar(
            &db,
            "2026-07-01".parse().unwrap(),
            "2026-07-20".parse().unwrap()
        )
        .is_err()
    );
}

#[test]
fn liquidity_rejects_an_overflow_instead_of_wrapping_or_panicking() {
    let (_dir, mut db) = ledger();
    // Each rule fits in i128 (10^38 cents), both together overflow.
    let starts = ["2026-07-20", "2026-07-21"];
    july_rule(&db, 1, 1);
    db.execute(
        "UPDATE ledger_recurringrule SET amount='1e36' WHERE id=1",
        [],
    )
    .unwrap();
    for start in starts {
        let single = projection(&mut db, start, "2026-07-25");
        assert_eq!(single["status"], "known", "{start}");
        assert!(db.is_autocommit());
    }
    july_rule(&db, 2, 1);
    db.execute(
        "UPDATE ledger_recurringrule SET amount='1e36' WHERE id=2",
        [],
    )
    .unwrap();
    let now = "2026-07-20T10:00:00Z".parse().unwrap();
    for start in starts {
        let fields = [
            ("account", "1"),
            ("date_from", start),
            ("date_to", "2026-07-25"),
        ]
        .into_iter()
        .map(|(key, value)| (key.to_owned(), Some(value.to_owned())));
        assert!(
            matches!(
                planning::liquidity::forecast(&mut db, fields, now),
                Err(planning::Problem::Storage(rusqlite::Error::InvalidQuery))
            ),
            "{start}"
        );
        assert!(db.is_autocommit());
    }
}

#[test]
fn zero_net_transfers_still_have_activity_and_do_not_create_income() {
    let (_dir, mut db) = ledger();
    db.execute_batch(
        "UPDATE ledger_account SET active=1 WHERE id=2;
         INSERT INTO ledger_transaction
             (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,
              account_id,category_id,allocation_revision,transfer_group)
         VALUES ('transfer_out',12.25,'2026-07-20','Salida','','manual','',0,'2026-07-20',
                 '2026-07-20',1,NULL,0,'10000000000040008000000000000000'),
                ('transfer_in',12.25,'2026-07-20','Entrada','','manual','',0,'2026-07-20',
                 '2026-07-20',2,NULL,0,'10000000000040008000000000000000');",
    )
    .unwrap();
    let july = calendar(&db, "2026-07-01");
    let day = &july["days"][22];
    assert_eq!(day["actual_count"], 2);
    assert_eq!(day["has_transfer"], true);
    assert_eq!(day["has_income"], false);
    assert_eq!(day["has_expense"], false);
    assert_eq!(day["transfer_net"], 0.0);
    assert_eq!(day["ending_balance"], 1000.0);
    let fields = [
        ("account", "1"),
        ("account", "2"),
        ("date_from", "2026-07-20"),
        ("date_to", "2026-07-20"),
    ]
    .into_iter()
    .map(|(key, value)| (key.to_owned(), Some(value.to_owned())));
    let liquidity =
        planning::liquidity::forecast(&mut db, fields, "2026-07-20T10:00:00Z".parse().unwrap())
            .unwrap();
    let flow = &liquidity["daily_series"][0];
    assert_eq!(flow["confirmed_income"], 0.0);
    assert_eq!(flow["confirmed_expense"], 0.0);
    assert_eq!(flow["confirmed_transfer_net"], 0.0);
    assert_eq!(flow["closing_balance"], 1000.0);
    assert_eq!(flow["accounts"][0]["balance"], 87.75);
    assert_eq!(flow["accounts"][1]["balance"], 912.25);
}

#[test]
fn liquidity_and_calendar_read_the_callers_snapshot_without_committing_it() {
    let (_dir, mut db) = ledger();
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    july_rule(&db, 1, 1);
    let july = calendar(&db, "2026-07-01");
    assert_eq!(july["days"][22]["ending_balance"], 90.0);
    let in_transaction = projection(&mut db, "2026-07-20", "2026-07-20");
    assert_eq!(in_transaction["daily_series"][0]["closing_balance"], 90.0);
    assert!(!db.is_autocommit());
    db.execute_batch("ROLLBACK").unwrap();
    let rolled_back = projection(&mut db, "2026-07-20", "2026-07-20");
    assert_eq!(rolled_back["daily_series"][0]["closing_balance"], 100.0);
}
