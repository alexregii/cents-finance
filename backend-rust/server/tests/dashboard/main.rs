//! End-to-end dashboard reads on a synthetic, migrated ledger with a fixed clock.
use backend_rust::dashboard::{
    DashboardError, bootstrap, bootstrap_with_overview, capture_snapshot, format_timestamp,
    get_snapshot, live_overview,
};
use backend_rust::dashboard_metrics::{dashboard_category_totals, dashboard_metrics};
use backend_rust::ledger::{balances::reconciliation_ledger_balance, money_json};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, functions::FunctionFlags, params};
use serde_json::{Value, json};

fn instant(value: &str) -> DateTime<Utc> {
    value.parse().unwrap()
}

fn movement(db: &Connection, date: &str, kind: &str, amount: &str, name: &str, category: i64) {
    db.execute(
        "INSERT INTO ledger_transaction
            (kind,amount,date,description,notes,source,fingerprint,archived,created_at,
             updated_at,account_id,allocation_revision,category_id)
         VALUES (?1,?2,?3,?4,'','manual',?3||?4,0,?3||' 09:00:00',?3||' 09:00:00',1,0,?5)",
        params![kind, amount, date, name, category],
    )
    .unwrap();
}

fn ledger() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let mut db = Connection::open(dir.path().join("dashboard.sqlite3")).unwrap();
    ledger_sqlite_migrations::migrate(&mut db).unwrap();
    db.execute_batch(
        "INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
         VALUES (1,'Cuenta','checking',100,1,'#eee','2023-01-01'),
                (2,'Anterior','checking',900,0,'#aaa','2023-01-01');
         INSERT INTO ledger_category(id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite,parent_id)
         VALUES (1,'Casa','expense','#ccc','home',1,0,1,0,NULL),
                (2,'Luz','expense','#ccc','lamp',1,0,2,0,1),
                (3,'Privado','expense','#ccc','lock',0,1,3,0,1);",
    ).unwrap();
    (dir, db)
}

#[test]
fn daily_closes_match_the_ledger_including_transfers_refunds_and_future_bookings() {
    let (_dir, db) = ledger();
    db.execute_batch(
        "INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
         VALUES (3,'Ahorro','savings',-20.01,1,'#eee','2023-01-01');
         INSERT INTO ledger_savingsobjective
            (name,target_amount,target_date,priority,assigned_amount,archived,idempotency_key,revision,create_digest)
         VALUES ('Meta',100,'2025-01-01',1,0,0,'a',0,'a'), ('Archivada',100,'2025-01-01',1,0,1,'b',0,'b');
         INSERT INTO ledger_transaction
            (id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,
             updated_at,account_id,allocation_revision,transfer_group,refund_for_id)
         VALUES
            (1,'income',125.12,'2024-01-30','Anterior','','manual','a',0,'2024-01-30','2024-01-30',1,0,NULL,NULL),
            (2,'expense',8.10,'2024-02-01','Compra','','manual','b',0,'2024-02-01','2024-02-01',1,0,NULL,NULL),
            (3,'transfer_out',10.02,'2024-02-02','Sale','','manual','c',0,'2024-02-02','2024-02-02',1,0,'x',NULL),
            (4,'transfer_in',10.02,'2024-02-02','Entra','','manual','d',0,'2024-02-02','2024-02-02',3,0,'x',NULL),
            (5,'transfer_out',4.10,'2024-02-03','Sale','','manual','e',0,'2024-02-03','2024-02-03',3,0,'y',NULL),
            (6,'transfer_in',4.10,'2024-02-04','Entra','','manual','f',0,'2024-02-04','2024-02-04',1,0,'y',NULL),
            (7,'transfer_out',5.11,'2024-02-05','Sale','','manual','g',0,'2024-02-05','2024-02-05',1,0,'z',NULL),
            (8,'transfer_in',5.11,'2024-02-05','Inactiva','','manual','h',0,'2024-02-05','2024-02-05',2,0,'z',NULL),
            (9,'income',6.05,'2024-02-06','Devolución','','manual','i',0,'2024-02-06','2024-02-06',1,0,NULL,2),
            (10,'expense',64,'2024-02-07','Archivado','','manual','j',1,'2024-02-07','2024-02-07',1,0,NULL,NULL),
            (11,'income',1.03,'2024-02-29','Futuro','','manual','k',0,'2024-02-29','2024-02-29',1,0,NULL,NULL),
            (12,'expense',0.97,'2024-03-02','Siguiente','','manual','l',0,'2024-03-02','2024-03-02',1,0,NULL,NULL);",
    ).unwrap();
    let now = instant("2024-02-06T23:15:00Z");
    let panel = bootstrap(&db, None, now, false).unwrap();
    let result = live_overview(&db, now).unwrap();
    assert_eq!(result["savings_objective_count"], 1);
    assert_eq!(result["total_balance"], json!(198.01));
    assert_eq!(result["total_balance"], panel["metrics"]["total_balance"]);
    assert!(panel.get("daily_balances").is_none());
    let days = result["daily_balances"].as_array().unwrap();
    let expected = [19701, 19701, 19291, 19701, 19190, 19795, 19795];
    assert_eq!(days.len(), expected.len());
    for (index, cents) in expected.into_iter().enumerate() {
        let date = format!("2024-02-{:02}", index + 1);
        let close = [1, 3]
            .map(|id| reconciliation_ledger_balance(&db, id, &date).unwrap())
            .into_iter()
            .sum::<i128>();
        assert_eq!(close, cents);
        assert_eq!(
            days[index],
            json!({"date": date, "balance": money_json(close)})
        );
    }

    let leap = live_overview(&db, instant("2024-02-29T22:59:59Z")).unwrap();
    assert_eq!(leap["daily_balances"].as_array().unwrap().len(), 29);
    assert_eq!(leap["daily_balances"][28]["balance"], json!(198.98));
    let march = live_overview(&db, instant("2024-02-29T23:00:00Z")).unwrap();
    assert_eq!(
        march["daily_balances"],
        json!([{"date":"2024-03-01","balance":198.98}])
    );
    let latest = live_overview(&db, instant("2024-03-02T12:00:00Z")).unwrap();
    assert_eq!(
        latest["daily_balances"][1]["balance"],
        latest["total_balance"]
    );
}

#[test]
fn overview_keeps_the_callers_snapshot_and_distinguishes_empty_from_zero() {
    let (_dir, db) = ledger();
    let now = instant("2024-06-01T22:00:00Z");
    let tx = db.unchecked_transaction().unwrap();
    tx.execute("UPDATE ledger_account SET opening_balance=0", [])
        .unwrap();
    assert_eq!(
        live_overview(&tx, now).unwrap()["daily_balances"],
        json!([{"date":"2024-06-01","balance":0.0},{"date":"2024-06-02","balance":0.0}])
    );
    tx.execute("UPDATE ledger_account SET active=0", [])
        .unwrap();
    assert_eq!(
        live_overview(&tx, now).unwrap()["daily_balances"],
        json!([])
    );
    assert!(!db.is_autocommit());
    tx.rollback().unwrap();
    assert_eq!(
        live_overview(&db, now).unwrap()["total_balance"],
        json!(100.0)
    );
    movement(&db, "2024-06-02", "expense", "0.001", "Inválido", 2);
    assert!(live_overview(&db, now).is_err());
}

#[test]
fn overview_keeps_total_and_closes_together_across_a_concurrent_commit() {
    let (_dir, db) = ledger();
    movement(&db, "2024-02-02", "expense", "10.01", "Luz", 2);
    let writer = Connection::open(db.path().unwrap()).unwrap();
    // Commit after the total starts reading but before the daily movements are queried.
    db.create_scalar_function("commit_change", 1, FunctionFlags::SQLITE_UTF8, move |ctx| {
        writer.execute("UPDATE ledger_transaction SET amount=20.02", [])?;
        ctx.get::<i64>(0)
    })
    .unwrap();
    db.execute_batch(
        "CREATE TEMP VIEW ledger_account AS
         SELECT id, active, commit_change(opening_balance) AS opening_balance FROM main.ledger_account;",
    )
    .unwrap();
    let now = instant("2024-02-02T12:00:00Z");
    let before = live_overview(&db, now).unwrap();
    assert!(db.is_autocommit());
    db.execute_batch("DROP VIEW temp.ledger_account;").unwrap();
    let after = live_overview(&db, now).unwrap();
    for (overview, total) in [(before, json!(89.99)), (after, json!(79.98))] {
        assert_eq!(overview["total_balance"], total);
        assert_eq!(overview["daily_balances"][0]["balance"], json!(100.0));
        assert_eq!(overview["daily_balances"][1]["balance"], total);
    }
}

#[test]
fn negative_closes_keep_exact_cents_beyond_the_float_integer_range() {
    let (_dir, db) = ledger();
    let tx = db.unchecked_transaction().unwrap();
    for index in 0..100 {
        movement(
            &tx,
            "2024-12-01",
            "expense",
            "999999999999.99",
            &format!("Apunte {index}"),
            2,
        );
    }
    movement(&tx, "2024-12-02", "income", "0.01", "Céntimo", 2);
    let history = live_overview(&tx, instant("2024-12-02T09:30:00Z")).unwrap();
    let days = &history["daily_balances"];
    assert_eq!(days[0]["balance"].to_string(), "-99999999999899.0");
    assert_eq!(days[1]["balance"].to_string(), "-99999999999898.99");
    assert_eq!(days[1]["balance"], history["total_balance"]);
}

#[test]
fn refunds_follow_the_purchase_and_only_the_excess_is_income_in_the_refund_month() {
    let (_dir, mut db) = ledger();
    db.execute_batch(
        r#"INSERT INTO ledger_transaction
             (id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,
              updated_at,account_id,allocation_revision,category_id,refund_for_id)
           VALUES
             (1,'expense',10,'2023-01-01','Antigua','','manual','a',0,'2023-01-01','2023-01-01',1,0,2,NULL),
             (2,'income',7,'2023-01-02','Parcial','','manual','b',0,'2023-01-02','2023-01-02',1,0,2,1),
             (3,'income',3.01,'2024-02-01','Resto','','manual','c',0,'2024-02-01','2024-02-01',1,0,2,1),
             (4,'expense',10.01,'2024-02-02','Mixto','','manual','d',0,'2024-02-02','2024-02-02',1,1,NULL,NULL),
             (5,'income',0.01,'2024-03-01','Devuelto','','manual','e',0,'2024-03-01','2024-03-01',1,0,2,4),
             (6,'expense',2.03,'2024-02-29','Fin de mes','','manual','f',0,'2024-02-29','2024-02-29',1,0,2,NULL),
             (7,'income',5,'2024-02-03','Archivado','','manual','g',1,'2024-02-03','2024-02-03',1,0,2,4);
           INSERT INTO ledger_transactionallocation(transaction_id,category_id,amount,position)
           VALUES (4,2,5.01,0),(4,3,5.00,1);
           INSERT INTO ledger_budget(id,category_id,month,"limit")
           VALUES (1,1,'2024-02-01',20),(2,2,'2024-02-01',10);"#,
    ).unwrap();

    let metrics = dashboard_metrics(&db, None, "2024-02-15").unwrap();
    assert_eq!(metrics.end, "2024-02-29");
    assert_eq!(
        (metrics.income, metrics.gross_expense, metrics.refunds),
        (1, 1001, 1)
    );
    assert_eq!(
        (metrics.expense, metrics.projection.actual_expense),
        (1000, 500)
    );
    assert_eq!(metrics.total_balance, 8798);
    assert_eq!(
        metrics
            .budgets
            .iter()
            .map(|b| (b.category.id, b.spent, b.remaining))
            .collect::<Vec<_>>(),
        [(1, 1000, 1000), (2, 500, 500)]
    );
    // Widgets cover the whole month. Only booked days count towards pace and budgets.
    let categories = dashboard_category_totals(&db, &metrics.start, &metrics.end).unwrap();
    assert_eq!(categories.len(), 1);
    assert_eq!(
        (categories[0].label.as_str(), categories[0].amount),
        ("Casa · Luz", 703)
    );
    let now = instant("2024-02-14T23:15:00Z");
    let mut panel = bootstrap(&db, None, now, true).unwrap();
    let saved = capture_snapshot(&mut db, None, now).unwrap().snapshot;
    assert_eq!(panel["metrics"], metrics.api_metrics_json());
    assert!(panel.get("monthly_report").is_none());
    let overview = bootstrap_with_overview(&db, None, now, true, true).unwrap();
    assert_eq!(overview["accounts"][0]["transaction_count"], 6);
    assert_eq!(overview["metrics"], panel["metrics"]);
    assert_eq!(
        overview["monthly_report"],
        json!({"period":"custom", "basis":"all", "date_from":"2024-02-01", "date_to":"2024-02-15"})
    );
    assert_eq!(panel["dashboard"]["category_rise"]["current"], json!(7.03));
    assert_eq!(panel["accounts"].as_array().unwrap().len(), 1);
    assert_eq!(panel["accounts"][0]["balance"], json!(87.98));
    assert_eq!(panel["review"]["has_banking_configured"], true);
    assert!(panel.get("csrf_token").is_none());
    // Only the live panel counts subscriptions that can be reviewed in Plan.
    assert_eq!(
        panel["dashboard"]
            .as_object_mut()
            .unwrap()
            .remove("pending_subscription_count"),
        Some(json!(0))
    );
    for key in ["metrics", "accounts", "dashboard"] {
        assert_eq!(saved.payload[key], panel[key], "{key}");
    }
    assert!(
        saved.payload["review"]
            .get("has_banking_configured")
            .is_none()
    );
    assert_eq!(saved.payload.as_object().unwrap().len(), 6);

    let closed = dashboard_metrics(&db, Some("2024-02"), "2024-03-01").unwrap();
    assert_eq!(closed.expense, 1203);
    assert_eq!(closed.budgets[0].spent, 1203);
    assert_eq!(closed.projection.actual_expense, 703);
}

#[test]
fn concurrent_commit_does_not_mix_balances_metrics_and_recent_movements() {
    let (_dir, db) = ledger();
    movement(&db, "2024-02-01", "expense", "10.01", "Antes", 2);
    let writer = Connection::open(db.path().unwrap()).unwrap();
    // Exactly one callback after the balance read and before the recent list.
    db.create_scalar_function("commit_change", 0, FunctionFlags::SQLITE_UTF8, move |_| {
        writer
            .execute_batch("UPDATE ledger_transaction SET amount=20.02, description='Después';")?;
        Ok("0")
    })
    .unwrap();
    db.execute_batch(
        "CREATE TEMP VIEW ledger_savingsgoal AS
         SELECT commit_change() AS percentage, '0.00' AS minimum, 1 AS active, '2024-02-01' AS updated_at;",
    ).unwrap();
    let now = instant("2024-02-15T12:00:00Z");
    let before = bootstrap(&db, None, now, false).unwrap();
    assert!(db.is_autocommit());
    db.execute_batch("DROP VIEW temp.ledger_savingsgoal;")
        .unwrap();
    let after = bootstrap(&db, None, now, false).unwrap();
    for (panel, description, amount, balance) in [
        (before, "Antes", json!(10.01), json!(89.99)),
        (after, "Después", json!(20.02), json!(79.98)),
    ] {
        assert_eq!(panel["accounts"][0]["balance"], balance);
        assert_eq!(panel["metrics"]["total_balance"], balance);
        assert_eq!(panel["metrics"]["expense"], amount);
        assert_eq!(panel["recent"][0]["amount"], amount);
        assert_eq!(panel["recent"][0]["description"], description);
    }
    let outer = db.unchecked_transaction().unwrap();
    bootstrap(&outer, None, now, false).unwrap();
    assert!(!db.is_autocommit(), "the caller owns this transaction");
    outer.rollback().unwrap();
}

#[test]
fn local_month_is_shared_and_only_bootstrap_ranks_and_limits_budgets() {
    let (_dir, mut db) = ledger();
    let now = instant("2024-10-31T23:00:00.001Z");
    for (id, name, amount) in [
        (4, "A", "60"),
        (5, "B", "25"),
        (6, "C", "50"),
        (7, "D", "50"),
        (8, "E", "60"),
        (9, "F", "40"),
        (10, "G", "30"),
    ] {
        db.execute(
            "INSERT INTO ledger_category(id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
             VALUES (?1,?2,'expense','#bbb','other',1,0,?1,0)",
            params![id,name],
        ).unwrap();
        db.execute(r#"INSERT INTO ledger_budget(id,category_id,month,"limit") VALUES (?1,?1,'2024-11-01',100)"#, [id]).unwrap();
        movement(&db, "2024-11-01", "expense", amount, name, id);
    }
    let panel = bootstrap(&db, None, now, false).unwrap();
    let result = capture_snapshot(&mut db, None, now).unwrap();
    assert!(!result.replaced);
    assert_eq!(result.snapshot.month, "2024-11");
    assert_eq!(
        result.snapshot.captured_at,
        "2024-11-01T00:00:00.001000+01:00"
    );
    assert_eq!(result.snapshot.payload["month"], "2024-11");
    assert_eq!(panel["metrics"]["start"], "2024-11-01");
    assert_eq!(result.snapshot.payload["metrics"], panel["metrics"]);
    let ids = |body: &Value| {
        body["budget_items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_i64().unwrap())
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(&panel), [4, 8, 6, 7, 9]);
    assert_eq!(ids(&result.snapshot.payload), [4, 5, 6, 7, 8, 9, 10]);
    assert_eq!(panel["dashboard"]["budget_risk"], panel["budget_items"][0]);
    assert_eq!(panel["dashboard"]["priority_tasks"][0]["id"], "safe-spend");
    assert_eq!(panel["dashboard"]["priority_tasks"][1]["id"], "budget");
    assert_eq!(
        get_snapshot(&db, None, "2024-11", format_timestamp).unwrap(),
        Some(result.snapshot)
    );
    assert!(
        get_snapshot(&db, None, "2024-10", format_timestamp)
            .unwrap()
            .is_none()
    );
}

#[test]
fn more_expensive_subscription_outside_top_three_still_generates_an_encoded_alert() {
    use std::sync::{Arc, Mutex};
    let (_dir, mut db) = ledger();
    db.execute_batch(
        "INSERT INTO ledger_category(id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
         VALUES (4,'Antigua','expense','#ddd','archive',0,0,4,0);",
    ).unwrap();
    let special = "Música + café/&~*";
    for month in 1..=6 {
        let date = format!("2024-{month:02}-01");
        for (description, amount) in [("Nube", "50.00"), ("Fibra", "40.00"), ("Gimnasio", "30.00")]
        {
            movement(&db, &date, "expense", amount, description, 2);
        }
        let amount = if month == 6 { "12.00" } else { "10.00" };
        movement(&db, &date, "expense", amount, special, 4);
    }
    db.execute_batch("UPDATE ledger_transaction SET account_id=2 WHERE description='Nube';")
        .unwrap();
    let now = instant("2024-06-20T08:30:00Z");
    let panel = bootstrap(&db, None, now, false).unwrap();
    let subscriptions = panel["dashboard"]["subscriptions"].as_array().unwrap();
    assert_eq!(subscriptions.len(), 3);
    // Only Fibra and Gimnasio have both an active account and an active category.
    assert_eq!(panel["dashboard"]["pending_subscription_count"], 2);
    assert_eq!(subscriptions[0]["account"]["active"], false);
    assert_eq!(subscriptions[0]["category"]["display_name"], "Casa · Luz");
    for row in subscriptions {
        assert!(row.get("previous_median").is_none());
        assert!(row.get("latest_amount").is_none());
        assert_ne!(row["description"], special);
    }
    let signal = panel["signals"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["label"] == special)
        .unwrap();
    assert_eq!(signal["title"], "Suscripción encarecida");
    assert_eq!(signal["value"], json!(12.0));
    assert_eq!(signal["severity"], json!(2.0));
    assert_eq!(
        signal["filters"],
        json!({"account":1,"description":special,"kind":"expense","analytics":"included"})
    );
    assert_eq!(
        signal["url"],
        "/?tab=transactions&account=1&description=M%C3%BAsica+%2B+caf%C3%A9%2F%26~%2A&kind=expense&analytics=included"
    );

    // Snapshot needs neither the whole catalog nor a category read per candidate.
    // Probe a display-only column so lightweight analytics lookups do not count.
    let loaded_ids = Arc::new(Mutex::new(Vec::new()));
    let ids = loaded_ids.clone();
    db.create_scalar_function("read_icon", 2, FunctionFlags::SQLITE_UTF8, move |ctx| {
        ids.lock().unwrap().push(ctx.get::<i64>(0)?);
        ctx.get::<String>(1)
    })
    .unwrap();
    db.execute_batch(
        "CREATE TEMP VIEW ledger_category AS SELECT id,name,kind,color,read_icon(id,icon) AS icon,active,
                parent_id,exclude_from_analytics,sort_order,is_favorite,merged_into_id,deactivated_at
         FROM main.ledger_category;",
    ).unwrap();
    let saved = capture_snapshot(&mut db, None, now).unwrap().snapshot;
    assert_eq!(
        saved.payload["dashboard"]["subscriptions"],
        panel["dashboard"]["subscriptions"]
    );
    assert_eq!(*loaded_ids.lock().unwrap(), [2]);
}

#[test]
fn split_projection_and_widgets_count_each_included_part_once() {
    let (_dir, db) = ledger();
    for date in [
        "2023-09-01",
        "2023-10-01",
        "2023-11-01",
        "2023-12-01",
        "2024-01-01",
        "2024-02-01",
        "2024-03-01",
    ] {
        let current = date == "2024-03-01";
        movement(
            &db,
            date,
            "expense",
            if current { "60" } else { "30" },
            "Mixto",
            1,
        );
        db.execute(
            "INSERT INTO ledger_transactionallocation(transaction_id,category_id,amount,position)
             VALUES (?1,1,?2,0), (?1,2,5,1), (?1,3,15,2)",
            params![db.last_insert_rowid(), if current { 40 } else { 10 }],
        )
        .unwrap();
    }
    let panel = bootstrap(&db, None, instant("2024-03-15T12:00:00Z"), false).unwrap();
    let projection = &panel["metrics"]["projection"];
    assert_eq!(panel["metrics"]["expense"], json!(60.0));
    assert_eq!(projection["actual_expense"], json!(45.0));
    assert_eq!(projection["expense_median"], json!(15.0));
    // Only the Casa part contributes to its baseline and pace. Luz adds 5 to analytics.
    let watch = &projection["category_watchlist"][0];
    assert_eq!(watch["label"], "Casa");
    assert_eq!(watch["baseline"], json!(10.0));
    assert_eq!(watch["projected"], json!(40.0 * 31.0 / 15.0));
    let rise = &panel["dashboard"]["category_rise"];
    assert_eq!(
        rise,
        &json!({"category":"Casa","current":40.0,"previous":10.0,"difference":30.0,"percent":300.0})
    );
    let signals = panel["signals"].as_array().unwrap();
    assert_eq!(signals[0]["filters"], watch["filters"]);
    assert_eq!(signals[0]["value"], watch["difference"]);
    assert_eq!(
        signals[0]["url"],
        "/?tab=transactions&category=1&kind=expense&analytics=included"
    );
    assert_eq!(signals[1]["title"], "Movimiento inusual");
    assert_eq!(signals[1]["value"], json!(45.0));
}

#[test]
fn generic_category_requires_strictly_more_than_a_fifth_of_the_month() {
    let (_dir, db) = ledger();
    db.execute_batch("UPDATE ledger_category SET name='Otros gastos' WHERE id=1;")
        .unwrap();
    movement(&db, "2024-06-02", "expense", "20.00", "Otros", 1);
    movement(&db, "2024-06-02", "expense", "80.00", "Electricidad", 2);
    let at = instant("2024-06-30T12:00:00Z");
    assert_eq!(
        bootstrap(&db, None, at, false).unwrap()["signals"],
        json!([])
    );
    db.execute_batch(
        "UPDATE ledger_transaction SET amount=CASE category_id WHEN 1 THEN 20.01 ELSE 79.99 END;",
    )
    .unwrap();
    let panel = bootstrap(&db, None, at, false).unwrap();
    let generic = &panel["signals"][0];
    assert_eq!(generic["title"], "Categoría demasiado genérica");
    assert_eq!(generic["value"], json!(20.01));
    assert_eq!(
        generic["filters"],
        json!({"category":1,"kind":"expense","analytics":"included"})
    );
}

#[test]
fn capture_holds_the_write_transaction_during_reads_and_rolls_back_a_failed_payload_update() {
    let (_dir, mut db) = ledger();
    let writer = Connection::open(db.path().unwrap()).unwrap();
    writer.busy_timeout(std::time::Duration::ZERO).unwrap();
    // A competing write during the read must fail immediately with SQLITE_BUSY.
    // In a separate read transaction it would succeed on this WAL database.
    db.create_scalar_function(
        "check_writer",
        0,
        FunctionFlags::SQLITE_UTF8,
        move |_| match writer.execute(
            "UPDATE ledger_account SET opening_balance=500 WHERE id=1",
            [],
        ) {
            Err(error) if error.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy) => {
                Ok("7.25")
            }
            _ => Err(rusqlite::Error::InvalidQuery),
        },
    )
    .unwrap();
    db.execute_batch(
        "CREATE TEMP VIEW ledger_savingsgoal AS
         SELECT '0' AS percentage,check_writer() AS minimum,1 AS active,'2024-02-01' AS updated_at;",
    ).unwrap();
    let now = instant("2024-02-15T12:00:00Z");
    let original = capture_snapshot(&mut db, None, now).unwrap().snapshot;
    assert_eq!(original.payload["metrics"]["total_balance"], json!(100.0));
    assert_eq!(original.payload["metrics"]["savings_goal"], json!(7.25));
    db.execute_batch(
        "DROP VIEW temp.ledger_savingsgoal;
         UPDATE ledger_account SET opening_balance=200 WHERE id=1;
         CREATE TRIGGER reject_update BEFORE UPDATE OF payload ON ledger_monthlydashboardsnapshot
         BEGIN SELECT RAISE(ABORT,'capture rejected'); END;",
    )
    .unwrap();
    assert!(matches!(
        capture_snapshot(&mut db, None, instant("2024-02-16T12:00:00Z")),
        Err(DashboardError::Database(error))
            if error.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation)
    ));
    assert!(db.is_autocommit());
    assert_eq!(
        get_snapshot(&db, None, "2024-02", format_timestamp).unwrap(),
        Some(original)
    );
}

#[test]
fn ignored_snapshot_writes_preserve_the_old_month_and_leave_the_new_one_empty() {
    let (_dir, mut db) = ledger();
    let original = capture_snapshot(&mut db, None, instant("2024-02-15T12:00:00Z"))
        .unwrap()
        .snapshot;
    db.execute_batch(
        "UPDATE ledger_account SET opening_balance=200 WHERE id=1;
         CREATE TEMP TRIGGER skip_update BEFORE UPDATE OF payload ON ledger_monthlydashboardsnapshot
         BEGIN SELECT RAISE(IGNORE); END;
         CREATE TEMP TRIGGER skip_insert BEFORE INSERT ON ledger_monthlydashboardsnapshot
         BEGIN SELECT RAISE(IGNORE); END;",
    )
    .unwrap();
    for (month, now, expected) in [
        ("2024-02", "2024-02-16T12:00:00Z", Some(original)),
        ("2024-03", "2024-03-01T12:00:00Z", None),
    ] {
        assert!(
            matches!(
                capture_snapshot(&mut db, None, instant(now)),
                Err(DashboardError::Database(
                    rusqlite::Error::StatementChangedRows(0)
                ))
            ),
            "{month}"
        );
        assert!(db.is_autocommit());
        assert_eq!(
            get_snapshot(&db, None, month, format_timestamp).unwrap(),
            expected
        );
    }
}

#[test]
fn stored_money_errors_keep_their_source_in_both_dashboard_views() {
    let (_dir, mut db) = ledger();
    let now = instant("2024-02-15T12:00:00Z");
    let check = |db: &mut Connection, expected: Option<&str>| {
        for error in [
            bootstrap(db, None, now, false).unwrap_err(),
            capture_snapshot(db, None, now).unwrap_err(),
        ] {
            match (error, expected) {
                (DashboardError::Metrics(error), Some(message)) => {
                    assert_eq!(error.to_string(), message)
                }
                (DashboardError::Accounts(_), None) => {}
                (error, _) => panic!("unexpected source for {error:?}"),
            }
        }
        assert!(db.is_autocommit());
        assert_eq!(
            get_snapshot(db, None, "2024-02", format_timestamp).unwrap(),
            None
        );
    };
    db.execute(
        "UPDATE ledger_account SET opening_balance=1.001 WHERE id=2",
        [],
    )
    .unwrap();
    check(&mut db, None);
    db.execute(
        "UPDATE ledger_account SET opening_balance=1.001 WHERE id=1",
        [],
    )
    .unwrap();
    check(&mut db, Some("stored money is not exact cents"));
    db.execute("UPDATE ledger_account SET opening_balance=1", [])
        .unwrap();
    movement(&db, "2024-02-01", "expense", "1.001", "Prueba", 2);
    check(
        &mut db,
        Some(
            "Conversion error from type Text at index: 2, SQLite money value is not an exact cent amount",
        ),
    );
    db.execute_batch(
        r#"UPDATE ledger_transaction SET amount=1;
           INSERT INTO ledger_transactionallocation(transaction_id,category_id,amount,position)
           VALUES (1,2,1.001,0);"#,
    )
    .unwrap();
    check(&mut db, Some("stored money is not an exact cent amount"));
    db.execute_batch(
        r#"UPDATE ledger_transactionallocation SET amount=1;
           INSERT INTO ledger_budget(category_id,month,"limit") VALUES (2,'2024-02-01',1.001);"#,
    )
    .unwrap();
    check(
        &mut db,
        Some("Conversion error from type Text at index: 2, invalid budget money"),
    );
}

#[test]
fn old_unrelated_amount_is_read_once_for_the_balance_even_with_many_widgets() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    let (_dir, mut db) = ledger();
    movement(&db, "2018-01-03", "expense", "17", "Solo en saldo", 2);
    let old_id = db.last_insert_rowid();
    for day in 1..=12 {
        movement(
            &db,
            &format!("2024-06-{day:02}"),
            "expense",
            "1",
            "Actual",
            1,
        );
    }
    let reads = Arc::new(AtomicUsize::new(0));
    let observed = Arc::clone(&reads);
    db.create_scalar_function(
        "observe_amount",
        2,
        FunctionFlags::SQLITE_UTF8,
        move |ctx| {
            if ctx.get::<i64>(0)? == old_id {
                observed.fetch_add(1, Ordering::Relaxed);
            }
            ctx.get::<i64>(1)
        },
    )
    .unwrap();
    // In a view SQLite keeps the first name and disambiguates the duplicate
    // from t.*. Only reads of the amount column execute the observer.
    db.execute_batch(
        "CREATE TEMP VIEW ledger_transaction AS
         SELECT observe_amount(t.id,t.amount) AS amount, t.* FROM main.ledger_transaction t;",
    )
    .unwrap();
    let now = instant("2024-06-15T12:00:00Z");
    let panel = bootstrap(&db, None, now, false).unwrap();
    assert_eq!(panel["metrics"]["total_balance"], json!(71.0));
    assert_eq!(panel["recent"].as_array().unwrap().len(), 8);
    assert_eq!(reads.swap(0, Ordering::Relaxed), 1);
    let history = live_overview(&db, now).unwrap();
    assert_eq!(history["total_balance"], panel["metrics"]["total_balance"]);
    assert_eq!(
        history["daily_balances"][14]["balance"],
        history["total_balance"]
    );
    assert_eq!(reads.swap(0, Ordering::Relaxed), 1);
    let saved = capture_snapshot(&mut db, None, now).unwrap().snapshot;
    assert_eq!(saved.payload["metrics"], panel["metrics"]);
    assert_eq!(reads.load(Ordering::Relaxed), 1);
}
