use super::*;
use crate::{monthly_close, recurrence_schedule::next_annual_due_date};
use savings_objectives::{Change, save};

fn ledger() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let mut db = Connection::open(dir.path().join("plan.sqlite3")).unwrap();
    ledger_sqlite_migrations::migrate(&mut db).unwrap();
    db.execute_batch(
        "INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
         VALUES (1,'A','checking',100,1,'#eee','2025-01-01 00:00:00'),
                (2,'B','checking',0,1,'#aaa','2025-03-01 00:00:00');
         INSERT INTO ledger_category
            (id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
         VALUES (1,'Servicios','expense','#ccc','home',1,0,1,0);",
    )
    .unwrap();
    (dir, db)
}

fn today() -> NaiveDate {
    "2026-01-10".parse().unwrap()
}

fn annual(db: &mut Connection, name: &str, date: &str) {
    recurring::create(db, &json!({
        "name":name, "kind":"expense", "amount":"120", "account":1, "category":1,
        "frequency":"yearly", "day_of_month":15, "start_date":date, "end_date":date, "active":true
    }), today()).unwrap();
}

fn reserve(db: &mut Connection) -> Value {
    let (_, mut response) = save(
        db,
        Change::Create,
        &json!({
            "recurring_rule_id":1, "idempotency_key":"00000000-0000-4000-8000-000000000001"
        }),
        today(),
    )
    .unwrap();
    response["objective"].take()
}

#[test]
fn closing_the_last_annual_payment_early_ends_the_suggestion() {
    let (_dir, mut db) = ledger();
    annual(&mut db, "Seguro", "2026-01-15");
    assert_eq!(reserve(&mut db)["annual_reserve"]["monthly_amount"], 120.0);
    recurring::occurrence(&mut db, 1, "skip").unwrap();
    let plan = month(&db, month_start(today()), today()).unwrap();
    let annual = &plan["savings_objectives"]["items"][0]["annual_reserve"];
    assert_eq!(annual["status"], "ended");
    assert_eq!(annual["due_date"], "");
    assert_eq!(annual["monthly_amount"], Value::Null);
}

#[test]
fn annual_reserve_limits_only_the_derived_name() {
    let (_dir, mut db) = ledger();
    let name = "ñ".repeat(120);
    annual(&mut db, &name, "2026-01-15");
    let objective = reserve(&mut db);
    assert_eq!(objective["name"], "ñ".repeat(100));
    assert_eq!(objective["annual_reserve"]["rule_name"], name);
    assert!(matches!(
        save(
            &mut db,
            Change::Edit(1),
            &json!({"expected_revision":0,"name":name}),
            today()
        ),
        Err(Problem::Invalid(_))
    ));
}

#[test]
fn annual_rules_stop_at_the_last_supported_year() {
    let (_dir, mut db) = ledger();
    annual(&mut db, "Seguro", "9999-01-15");
    recurring::edit(&mut db, 1, today(), || Ok(json!({"name":"Seguro nuevo"}))).unwrap();
    assert_eq!(reserve(&mut db)["target_date"], "9999-01-15");
    let start = "9998-01-15".parse().unwrap();
    assert_eq!(
        next_annual_due_date(start, None, 15, today()).unwrap(),
        Some(start)
    );
    assert_eq!(
        next_annual_due_date(start, None, 15, "9999-01-16".parse().unwrap()).unwrap(),
        None
    );
}

#[test]
fn confirmation_metadata_is_not_an_objective_edit() {
    let (_dir, mut db) = ledger();
    annual(&mut db, "Seguro", "2026-01-15");
    reserve(&mut db);
    let mut fields = json!({"expected_revision":0,"confirmed_snapshot":"x"});
    assert!(matches!(
        save(&mut db, Change::Edit(1), &fields, today()),
        Err(Problem::Invalid(_))
    ));
    fields["priority"] = json!(1);
    let (_, response) = save(&mut db, Change::Edit(1), &fields, today()).unwrap();
    assert_eq!(response["objective"]["revision"], 1);
}

#[test]
fn savings_goal_rejects_ignored_inserts_and_updates() {
    let (_dir, mut db) = ledger();
    let goal = json!({"percentage":35,"minimum":0,"active":true});
    for operation in ["INSERT", "UPDATE"] {
        db.execute_batch(&format!(
            "CREATE TEMP TRIGGER ignore_goal BEFORE {operation} ON ledger_savingsgoal
             BEGIN SELECT RAISE(IGNORE); END;"
        ))
        .unwrap();
        assert!(matches!(
            savings_goal::update(&mut db, &goal),
            Err(Problem::Storage(_))
        ));
        assert_eq!(savings_goal::get(&db).unwrap()["goal"]["percentage"], 20.0);
        db.execute_batch("DROP TRIGGER ignore_goal;").unwrap();
        savings_goal::update(&mut db, &json!({"percentage":20,"minimum":0,"active":true})).unwrap();
    }
    assert_eq!(
        savings_goal::update(&mut db, &goal).unwrap()["goal"]["percentage"],
        35.0
    );
}

fn forecast(db: &mut Connection, account: &str) -> Result {
    let fields = [
        ("account", account),
        ("date_from", "2026-01-10"),
        ("date_to", "2026-01-10"),
    ]
    .into_iter()
    .map(|(key, value)| (key.to_owned(), Some(value.to_owned())));
    liquidity::forecast(db, fields, "2026-01-10T10:00:00Z".parse().unwrap())
}

#[test]
fn liquidity_rejects_an_oversized_account_id_before_querying() {
    let mut db = Connection::open_in_memory().unwrap();
    assert!(matches!(
        forecast(&mut db, "9223372036854775808"),
        Err(Problem::Invalid(_))
    ));
}

#[test]
fn opening_balance_covers_the_first_ledger_day() {
    let (_dir, mut db) = ledger();
    db.execute_batch(
        "INSERT INTO ledger_transaction
         (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,account_id,allocation_revision)
         VALUES ('expense',1,'0001-01-01','Pago','','manual','',0,'2026-01-01','2026-01-01',1,0);"
    ).unwrap();
    assert_eq!(forecast(&mut db, "1").unwrap()["starting_balance"], 99.0);
    annual(&mut db, "Seguro", "2026-01-15");
    db.execute_batch(
        "INSERT INTO ledger_recurringoccurrence
         (rule_id,due_date,amount,status,reserve_consumed_amount,created_at)
         VALUES (1,'0001-01-01',1,'confirmed',0,'2026-01-01');",
    )
    .unwrap();
    assert_eq!(
        forecast(&mut db, "1").unwrap()["accounts"][0]["unknown_reasons"],
        json!(["confirmed_recurring_without_active_transaction"])
    );
}

#[test]
fn archived_later_refund_restores_the_original_close() {
    let (_dir, mut db) = ledger();
    db.execute_batch(
        "INSERT INTO ledger_transaction
         (id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,account_id,allocation_revision)
         VALUES (1,'expense',10,'2025-02-01','Pago','','manual','a',0,'2025-02-01','2025-02-01',1,0);"
    ).unwrap();
    let preview = |db: &Connection| monthly_close::preview(db, "2025-02", "all").unwrap();
    let before = preview(&db);
    let mut payload = json!({"month":"2025-02","basis":"all","source_digest":before["preview"]["source_digest"],
        "idempotency_key":"00000000-0000-4000-8000-000000000002"});
    assert!(matches!(
        monthly_close::create(&mut db, &payload),
        Err(monthly_close::CloseError::Conflict(_))
    ));
    payload["declarations"] = json!({"unknown":"Otra incidencia"});
    assert!(matches!(
        monthly_close::create(&mut db, &payload),
        Err(monthly_close::CloseError::BadRequest(_))
    ));
    payload["declarations"] = json!({"account:1:reconciliation":"Falta extracto"});
    let (_, saved) = monthly_close::create(&mut db, &payload).unwrap();
    db.execute_batch(
        "INSERT INTO ledger_transaction
         (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,account_id,allocation_revision,refund_for_id)
         VALUES ('income',2,'2025-03-02','Abono','','manual','b',0,'2025-03-02','2025-03-02',2,0,1);"
    ).unwrap();
    let active = preview(&db);
    assert_eq!(active["preview"]["accounts"].as_array().unwrap().len(), 2);
    assert_eq!(active["versions"][0]["source_verification"], "stale");
    db.execute(
        "UPDATE ledger_transaction SET archived=1 WHERE refund_for_id=1",
        [],
    )
    .unwrap();
    let restored = preview(&db);
    assert_eq!(
        restored["preview"]["source_digest"],
        saved["preview"]["source_digest"]
    );
    assert_eq!(restored["versions"], saved["versions"]);
}

#[test]
fn close_checks_the_principal_and_each_ungrouped_transfer_at_cutoff() {
    let (_dir, db) = ledger();
    db.execute_batch(
        "INSERT INTO ledger_transaction
         (id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,account_id,allocation_revision,transfer_group)
         VALUES (1,'transfer_out',5,'2025-03-31','Salida','','manual','a',0,'2025-03-31','2025-03-31',1,0,'pair'),
                (2,'transfer_in',5,'2025-04-01','Entrada','','manual','b',0,'2025-04-01','2025-04-01',2,0,'pair');"
    ).unwrap();
    let issues = || {
        let mut state = monthly_close::preview(&db, "2025-03", "all").unwrap();
        state["preview"]["issues"]
            .as_array_mut()
            .unwrap()
            .drain(..)
            .filter(|item| item["type"] == "transfer_inconsistent")
            .collect::<Vec<_>>()
    };
    assert!(issues().is_empty());
    for amount in [0, -1, 1_000_000_000_000_i64] {
        db.execute("UPDATE ledger_transaction SET amount=?1", [amount])
            .unwrap();
        assert_eq!(issues().len(), 1, "{amount}");
    }
    db.execute(
        "UPDATE ledger_transaction SET transfer_group=NULL,amount=5",
        [],
    )
    .unwrap();
    let orphan = issues();
    assert_eq!(orphan.len(), 1);
    assert_eq!(orphan[0]["details"]["legs"][0]["kind"], "transfer_out");
    db.execute("UPDATE ledger_transaction SET date='2025-03-31'", [])
        .unwrap();
    let both = issues();
    assert_eq!(both.len(), 2);
    assert_ne!(both[0]["key"], both[1]["key"]);
    db.execute("UPDATE ledger_transaction SET archived=1", [])
        .unwrap();
    assert!(issues().is_empty());
}
