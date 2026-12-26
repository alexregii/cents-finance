use super::{annual_rule, ledger, today};
use backend_rust::planning::{self, savings_objectives::Change};
use rusqlite::Connection;
use serde_json::{Value, json};

fn create_reserve(db: &mut Connection) -> planning::Result<(bool, Value)> {
    planning::savings_objectives::save(
        db,
        Change::Create,
        &json!({"recurring_rule_id":1, "idempotency_key":"00000000-0000-4000-8000-000000000006"}),
        "2026-01-15".parse().unwrap(),
    )
}

fn assert_no_objectives(db: &Connection) {
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM ledger_savingsobjective", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        0
    );
}

#[test]
fn ignored_savings_writes_cannot_succeed_or_consume_the_revision() {
    let (_dir, mut db) = ledger();
    annual_rule(&db, "2026-01-15", None);
    db.execute_batch(
        "CREATE TEMP TRIGGER stop_create BEFORE INSERT ON ledger_savingsobjective
        BEGIN SELECT RAISE(IGNORE); END;",
    )
    .unwrap();
    assert!(matches!(
        create_reserve(&mut db),
        Err(planning::Problem::Storage(_))
    ));
    db.execute_batch("DROP TRIGGER stop_create;").unwrap();
    create_reserve(&mut db).unwrap();
    db.execute_batch(
        "CREATE TEMP TRIGGER stop_update BEFORE UPDATE ON ledger_savingsobjective
        BEGIN SELECT RAISE(IGNORE); END;",
    )
    .unwrap();
    for (change, input) in [
        (
            Change::Assign(1),
            json!({"expected_revision":0,"assigned_amount":"12.34"}),
        ),
        (Change::Edit(1), json!({"expected_revision":0,"priority":1})),
    ] {
        assert!(matches!(
            planning::savings_objectives::save(&mut db, change, &input, today()),
            Err(planning::Problem::Storage(_))
        ));
    }
    db.execute_batch("DROP TRIGGER stop_update;").unwrap();
    let assign = json!({"expected_revision":0,"assigned_amount":"12.34"});
    let (_, response) =
        planning::savings_objectives::save(&mut db, Change::Assign(1), &assign, today()).unwrap();
    assert_eq!(response["objective"]["assigned_amount"], 12.34);
    assert_eq!(response["objective"]["revision"], 1);
}

#[test]
fn annual_reserve_advances_past_resolved_dates_without_reopening_them() {
    for status in ["confirmed", "skipped"] {
        let (_dir, mut db) = ledger();
        annual_rule(&db, "2026-01-15", None);
        db.execute(
            "INSERT INTO ledger_recurringoccurrence
                 (rule_id,due_date,amount,status,reserve_consumed_amount,created_at)
             VALUES (1,'2026-01-15',110,?1,0,'2026-01-01')",
            [status],
        )
        .unwrap();
        let (created, response) = create_reserve(&mut db).unwrap();
        assert!(created);
        let objective = &response["objective"];
        assert_eq!(objective["target_date"], "2027-01-15", "{status}");
        assert_eq!(objective["target_amount"], 120.0);
        assert_eq!(objective["annual_reserve"]["monthly_amount"], 10.0);
        let (created, retry) = create_reserve(&mut db).unwrap();
        assert!(!created);
        assert_eq!(retry["objective"], *objective);
        let next_day = "2026-01-16".parse().unwrap();
        let plan = planning::month(&db, "2026-01-01".parse().unwrap(), next_day).unwrap();
        assert_eq!(plan["savings_objectives"]["items"][0], *objective);
        let rows = db.prepare(
            "SELECT due_date,status,CAST(amount AS TEXT) FROM ledger_recurringoccurrence ORDER BY due_date",
        ).unwrap().query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))
        }).unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap();
        assert_eq!(
            rows,
            vec![
                ("2026-01-15".into(), status.into(), "110".into()),
                ("2027-01-15".into(), "pending".into(), "120".into()),
            ]
        );
    }
}

#[test]
fn annual_reserve_rejects_an_exhausted_rule_and_respects_pending_overrides() {
    let (_dir, mut db) = ledger();
    annual_rule(&db, "2026-01-15", Some("2027-01-15"));
    db.execute_batch(
        "INSERT INTO ledger_recurringoccurrence
             (rule_id,due_date,amount,status,reserve_consumed_amount,created_at)
         VALUES (1,'2026-01-15',119.25,'skipped',0,'2026-01-01'),
                (1,'2027-01-15',118,'confirmed',0,'2026-01-01');",
    )
    .unwrap();
    assert!(matches!(
        create_reserve(&mut db),
        Err(planning::Problem::Invalid(_))
    ));
    assert_no_objectives(&db);
    db.execute(
        "UPDATE ledger_recurringoccurrence SET status='pending' WHERE due_date='2026-01-15'",
        [],
    )
    .unwrap();
    let (_, response) = create_reserve(&mut db).unwrap();
    assert_eq!(response["objective"]["target_date"], "2026-01-15");
    assert_eq!(response["objective"]["target_amount"], 119.25);
}

#[test]
fn annual_reserve_has_one_owner_and_replays_its_key_even_while_paused() {
    let (_dir, mut db) = ledger();
    annual_rule(&db, "2026-01-15", None);
    create_reserve(&mut db).unwrap();
    let other_key =
        json!({"recurring_rule_id":1, "idempotency_key":"ffc599ae-3f21-4215-8add-870c04cce555"});
    let changes = db.total_changes();
    assert!(matches!(
        planning::savings_objectives::save(&mut db, Change::Create, &other_key, today()),
        Err(planning::Problem::Conflict(
            "annual_rule_already_linked",
            _,
            _
        ))
    ));
    assert_eq!(db.total_changes(), changes);
    planning::recurring::pause(&mut db, 1).unwrap();
    let (created, replay) = create_reserve(&mut db).unwrap();
    assert!(!created);
    assert_eq!(replay["objective"]["annual_reserve"]["status"], "paused");
    assert_eq!(replay["objective"]["revision"], 0);
}

#[test]
fn annual_sync_keeps_assignments_and_stops_at_the_first_available_cycle() {
    let (_dir, mut db) = ledger();
    annual_rule(&db, "2026-01-15", None);
    create_reserve(&mut db).unwrap();
    db.execute_batch(
        "UPDATE ledger_savingsobjective SET assigned_amount=42;
         UPDATE ledger_recurringoccurrence SET status='skipped';
         INSERT INTO ledger_recurringoccurrence
             (rule_id,due_date,amount,status,reserve_consumed_amount,created_at)
         VALUES (1,'2027-01-15',110,'confirmed',0,'2026-01-01'),
                (1,'2029-01-15',90,'skipped',0,'2026-01-01');",
    )
    .unwrap();
    let sync = || {
        backend_rust::recurrence_schedule::sync_annual_reserve(
            &db,
            1,
            "2026-01-16".parse().unwrap(),
        )
        .unwrap();
        db.query_row(
            "SELECT target_date,CAST(target_amount AS TEXT),assigned_amount,revision
             FROM ledger_savingsobjective",
            [],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            },
        )
        .unwrap()
    };
    for _ in 0..2 {
        assert_eq!(sync(), ("2028-01-15".into(), "120".into(), 42, 1));
    }
    db.execute(
        "UPDATE ledger_recurringoccurrence SET status='pending',amount=113.75
         WHERE due_date='2026-01-15'",
        [],
    )
    .unwrap();
    assert_eq!(sync(), ("2026-01-15".into(), "113.75".into(), 42, 2));
    let plan = planning::month(
        &db,
        "2026-01-01".parse().unwrap(),
        "2026-01-16".parse().unwrap(),
    )
    .unwrap();
    let reserve = &plan["savings_objectives"]["items"][0]["annual_reserve"];
    assert_eq!(reserve["status"], "overdue");
    assert_eq!(reserve["remaining_amount"], 71.75);
    assert_eq!(reserve["monthly_amount"], 0.0);
}

#[test]
fn annual_reserve_ends_when_all_remaining_cycles_are_closed() {
    let (_dir, mut db) = ledger();
    annual_rule(&db, "2026-01-15", Some("2027-01-15"));
    create_reserve(&mut db).unwrap();
    db.execute_batch(
        "UPDATE ledger_recurringoccurrence SET status='confirmed';
         INSERT INTO ledger_recurringoccurrence
             (rule_id,due_date,amount,status,reserve_consumed_amount,created_at)
         VALUES (1,'2027-01-15',119.25,'skipped',0,'2026-01-01');",
    )
    .unwrap();
    let next_day = "2026-01-16".parse().unwrap();
    backend_rust::recurrence_schedule::sync_annual_reserve(&db, 1, next_day).unwrap();
    let plan = planning::month(&db, "2026-01-01".parse().unwrap(), next_day).unwrap();
    let reserve = &plan["savings_objectives"]["items"][0]["annual_reserve"];
    assert_eq!(reserve["status"], "ended");
    assert_eq!(reserve["due_date"], "");
    assert_eq!(reserve.get("monthly_amount"), Some(&Value::Null));
}

#[test]
fn savings_objectives_reject_non_object_inputs_without_panicking() {
    let (_dir, mut db) = ledger();
    for change in [Change::Create, Change::Edit(1), Change::Assign(1)] {
        assert!(matches!(
            planning::savings_objectives::save(&mut db, change, &Value::Null, today()),
            Err(planning::Problem::Invalid(_))
        ));
    }
}

#[test]
fn savings_objectives_reject_invalid_target_dates_without_writes() {
    let (_dir, mut db) = ledger();
    let fields = |date: &str| {
        json!({
            "name":"Proyecto", "target_amount":20, "target_date":date, "priority":2,
            "idempotency_key":"00000000-0000-4000-8000-000000000007",
        })
    };
    for date in ["0000-01-01", "2026-02-29", "2026-1-01", "+10000-01-01"] {
        assert!(
            matches!(
                planning::savings_objectives::save(&mut db, Change::Create, &fields(date), today()),
                Err(planning::Problem::Invalid(message)) if message.starts_with("target_date:")
            ),
            "{date}"
        );
    }
    assert_no_objectives(&db);
    let (created, saved) =
        planning::savings_objectives::save(&mut db, Change::Create, &fields("2026-02-28"), today())
            .unwrap();
    assert!(created);
    assert_eq!(saved["objective"]["target_date"], "2026-02-28");
}
