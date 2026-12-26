use super::*;
use crate::server::review::rules::queue_rules;
use backend_rust::ledger::write;

const PAN: &[u8] = br#"{"description":"Pan","kind":"expense","category":2,"active":true}"#;

fn ledger() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let mut db = Connection::open(dir.path().join("rules.sqlite3")).unwrap();
    ledger_sqlite_migrations::migrate(&mut db).unwrap();
    db.execute_batch(
        "INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
         VALUES (1,'Uno','checking',0,1,'#eee','2026-01-01'),(2,'Dos','checking',0,1,'#fff','2026-01-01');
         INSERT INTO ledger_category(id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
         VALUES (1,'Otros','expense','#ccc','',1,0,1,0),(2,'Comida','expense','#eee','',1,0,2,0);
         INSERT INTO ledger_transaction(id,kind,amount,date,description,notes,source,fingerprint,
            archived,created_at,updated_at,account_id,allocation_revision,category_id)
         VALUES (1,'expense',0.29,'2026-01-02','Pan','','manual','a',0,'2026-01-02','2026-01-02',1,0,1),
                (2,'expense',0.30,'2026-01-01','Pan','','manual','b',0,'2026-01-01','2026-01-01',2,0,2);"
    ).unwrap();
    (dir, db)
}

#[test]
fn suggestion_snapshot_allows_another_writer_and_rejects_the_stale_decision() {
    let (dir, mut db) = ledger();
    db.execute_batch(
        "PRAGMA journal_mode=WAL;
         INSERT INTO ledger_importbatch(id,filename,status,created_at,account_id)
         VALUES(1,'pending.csv','review','2026-01-02',1);
         INSERT INTO ledger_importrow(id,row_number,date,description,amount,kind,fingerprint,possible_duplicate,status,batch_id)
         VALUES(1,1,'2026-01-02','Pan',0.29,'expense','original',0,'pending',1);",
    ).unwrap();
    save(&db, PAN, None).unwrap();
    let other = Connection::open(dir.path().join("rules.sqlite3")).unwrap();
    other.busy_timeout(std::time::Duration::ZERO).unwrap();

    let result = apply_suggestion(&mut db, |snapshot| {
        let rule = load_rule(snapshot, 1)?.unwrap().rule;
        // A second tab changes the pending category during the historical scan.
        assert_eq!(
            other
                .execute("UPDATE ledger_importrow SET category_id=1 WHERE id=1", [])
                .unwrap(),
            1
        );
        assert!(snapshot.query_row(
            "SELECT category_id IS NULL FROM ledger_importrow WHERE id=1",
            [],
            |r| r.get::<_, bool>(0)
        )?);
        Ok((rule, vec![("csv", 1, None)]))
    });
    assert!(matches!(result, Err(Error::ReviewChanged)));
    assert!(
        db.query_row(
            "SELECT category_id=1 AND NOT EXISTS(SELECT 1 FROM ledger_categoryruleapplication)
         AND (SELECT application_count=0 FROM ledger_categoryrule WHERE id=1)
         FROM ledger_importrow WHERE id=1",
            [],
            |r| r.get::<_, bool>(0),
        )
        .unwrap()
    );
}

#[test]
fn patch_preserves_omissions_and_validates_against_retained_bounds() {
    let (_dir, db) = ledger();
    save(&db, PAN, None).unwrap();
    db.execute_batch(
        "UPDATE ledger_categoryrule SET description=' Pan ',priority=19,
        match_mode='starts_with',account_id=1,amount_min=0.29,amount_max=0.29",
    )
    .unwrap();
    let mut expected = list(&db).unwrap()["rules"][0].take();
    let patched = save(&db, br#"{"priority":5}"#, Some(1)).unwrap();
    expected["priority"] = json!(5);
    expected["updated_at"] = patched["rule"]["updated_at"].clone();
    assert_eq!(patched["rule"], expected);
    let rule = load_rule(&db, 1).unwrap().unwrap().rule;
    assert!(rule.matches_preview("Pan fresco", 29, Some(1)));
    assert!(!rule.matches_preview("Pan", 30, Some(1)));
    assert!(!rule.matches_preview("Pan", 29, Some(2)));
    for body in [br#"{"amount_min":"0.30"}"#, br#"{"amount_max":"0.28"}"#] {
        assert!(
            matches!(save(&db, body, Some(1)), Err(Error::Fields(e)) if e.contains_key("amount_max"))
        );
    }
    save(
        &db,
        br#"{"account":null,"amount_min":"","amount_max":null}"#,
        Some(1),
    )
    .unwrap();
    assert_eq!(preview(&db, 1, b"").unwrap()["result"]["total"], 2);
}

#[test]
fn priority_and_mode_defaults_and_invalid_inputs() {
    let (_dir, db) = ledger();
    let invalid = br#"{"description":"Pan","kind":"expense","category":2,"match_mode":""}"#;
    assert!(
        matches!(save(&db, invalid, None), Err(Error::Fields(e)) if e.contains_key("match_mode"))
    );
    let created = save(&db, PAN, None).unwrap();
    assert_eq!(created["rule"]["match_mode"], "exact");
    assert_eq!(created["rule"]["priority"], 100);
    assert!(queue_rules(&db).unwrap()[0].applies_to("pan", "expense", Some(1)));
    let blank = br#"{"description":"Otra","kind":"expense","category":1,"priority":""}"#;
    assert_eq!(save(&db, blank, None).unwrap()["rule"]["priority"], 100);
    let set_priority = |priority: Value| {
        let body = json!({"priority":priority});
        save(&db, body.to_string().as_bytes(), Some(1))
    };
    for (priority, expected) in [
        (json!(0), 0),
        (json!("19.0"), 19),
        (json!(""), 19),
        (Value::Null, 19),
    ] {
        assert_eq!(
            set_priority(priority).unwrap()["rule"]["priority"],
            expected
        );
    }
    assert_eq!(save(&db, b"{}", Some(1)).unwrap()["rule"]["priority"], 19);
    for priority in [json!(-1), json!("-9223372036854775809")] {
        let minimum = "Asegúrese de que este valor es mayor o igual a 0.";
        assert!(
            matches!(set_priority(priority), Err(Error::Fields(e)) if e["priority"][0] == minimum)
        );
    }
}

#[test]
fn rule_kind_and_order_keep_form_and_id_validation() {
    let (_dir, mut db) = ledger();
    save(&db, PAN, None).unwrap();
    for (kind, message) in [
        (Value::Null, REQUIRED),
        (json!(false), "False"),
        (json!(" expense "), " expense "),
    ] {
        let body = json!({"kind":kind});
        let saved = save(&db, body.to_string().as_bytes(), Some(1));
        assert!(
            matches!(saved, Err(Error::Fields(e)) if e.len() == 1 && e["kind"].to_string().contains(message))
        );
    }
    order(&mut db, &json!({})).unwrap();
    for ids in [Value::Null, json!([1, "01"]), json!([1, "1"])] {
        let ordered = order(&mut db, &json!({"rule_ids":ids}));
        assert!(matches!(ordered, Err(Error::Invalid(_))));
    }
}

#[test]
fn inactive_rules_still_reserve_their_normalized_description() {
    let (_dir, mut db) = ledger();
    save(&db, PAN, None).unwrap();
    delete(&db, 1).unwrap();
    save(
        &db,
        br#"{"description":"Otra","kind":"expense","category":1}"#,
        None,
    )
    .unwrap();
    for id in [None, Some(2)] {
        let duplicate = br#"{"description":"PAN","kind":"expense","category":2}"#;
        assert!(
            matches!(save(&db, duplicate, id), Err(Error::Fields(e)) if e.contains_key("description"))
        );
    }
    assert!(!load_rule(&db, 1).unwrap().unwrap().active);
    db.execute_batch(
        "CREATE TRIGGER broken AFTER INSERT ON ledger_categoryrule BEGIN
        UPDATE ledger_categoryrule SET application_count='bad' WHERE id=NEW.id; END;",
    )
    .unwrap();
    let other = br#"{"description":"Nueva","kind":"expense","category":1}"#;
    assert!(matches!(
        write(&mut db, |tx| save(tx, other, None)),
        Err(Error::Unavailable(_))
    ));
    assert_eq!(load_rules(&db, false).unwrap().len(), 2);
}

#[test]
fn conflicts_follow_both_patterns_and_scope() {
    let (_dir, db) = ledger();
    save(&db, PAN, None).unwrap();
    save(
        &db,
        br#"{"description":"Otra","kind":"expense","category":1,"active":true}"#,
        None,
    )
    .unwrap();
    let mut a = load_rule(&db, 1).unwrap().unwrap().rule;
    let mut b = load_rule(&db, 2).unwrap().unwrap().rule;
    for (left, right, text, expected) in [
        ("starts_with", "exact", "compra pan", false),
        ("starts_with", "exact", "pan fresco", true),
        ("ends_with", "exact", "pan fresco", false),
        ("ends_with", "exact", "compra pan", true),
        ("starts_with", "starts_with", "compra pan", false),
        ("ends_with", "ends_with", "pan fresco", false),
        ("starts_with", "ends_with", "día", true),
        ("contains", "contains", "leche", true),
        ("contains", "exact", "compra pan", true),
        ("exact", "exact", "pan fresco", false),
    ] {
        a.match_mode = left.into();
        b.match_mode = right.into();
        b.normalized = text.into();
        assert_eq!(patterns_overlap(&a, &b), expected);
        assert_eq!(patterns_overlap(&b, &a), expected);
    }
    assert!(!can_join(&"á".repeat(179), "yz"));
    assert!(can_join(&"á".repeat(179), "áz"));
    save(
        &db,
        br#"{"match_mode":"starts_with","account":1,"amount_max":"0.29"}"#,
        Some(1),
    )
    .unwrap();
    let count = || {
        conflicts(&db).unwrap()["conflicts"]
            .as_array()
            .unwrap()
            .len()
    };
    save(&db, br#"{"match_mode":"ends_with","account":2}"#, Some(2)).unwrap();
    assert_eq!(count(), 0);
    save(&db, br#"{"account":1,"amount_min":"0.30"}"#, Some(2)).unwrap();
    assert_eq!(count(), 0);
    save(&db, br#"{"amount_min":"0.29"}"#, Some(2)).unwrap();
    assert_eq!(count(), 1);
}

#[test]
fn only_actual_changes_are_written_and_undone() {
    let (_dir, mut db) = ledger();
    save(&db, PAN, None).unwrap();
    for body in [b" ".as_slice(), b"null"] {
        assert!(matches!(preview(&db, 1, body), Err(Error::Invalid(_))));
        assert!(matches!(apply(&db, 1, body), Err(Error::Invalid(_))));
    }
    assert!(matches!(
        preview(&db, 1, br#"{"expected_category":1}"#),
        Err(Error::RuleImpactChanged)
    ));
    let result = &preview(&db, 1, b"").unwrap()["result"];
    assert_eq!(*result, preview(&db, 1, b"{}").unwrap()["result"]);
    assert!(result.get("impact_version").is_none());
    assert_eq!(result["total"], 2);
    assert_eq!(result["changes"], 1);
    assert_eq!(result["already_categorized"], 1);
    assert_eq!(apply(&db, 1, b"").unwrap()["result"]["total"], 2);
    assert_eq!(history(&db, 10, 0).unwrap()["applications"][0]["total"], 1);
    let count = |db: &Connection, category| {
        db.query_row(
            "SELECT COUNT(*) FROM ledger_transaction WHERE category_id=?1",
            [category],
            |row| row.get::<_, i64>(0),
        )
        .unwrap()
    };
    assert_eq!(count(&db, 2), 2);
    assert_eq!(
        db.execute(
            "UPDATE ledger_transaction SET category_id=1 WHERE id=2 AND updated_at='2026-01-01'",
            []
        )
        .unwrap(),
        1
    );
    assert_eq!(undo(&db, 1, 1).unwrap()["partial"], false);
    assert_eq!(count(&db, 1), 2);

    apply(&db, 1, b"{}").unwrap();
    db.execute("UPDATE ledger_transaction SET category_id=1 WHERE id=1", [])
        .unwrap();
    db.execute_batch(
        "CREATE TRIGGER stop_undo BEFORE UPDATE OF category_id ON ledger_transaction
        BEGIN SELECT RAISE(ABORT,'write failed'); END;",
    )
    .unwrap();
    assert!(matches!(
        write(&mut db, |tx| undo(tx, 1, 2)),
        Err(Error::Storage)
    ));
    db.execute_batch("DROP TRIGGER stop_undo").unwrap();
    assert_eq!(
        write(&mut db, |tx| undo(tx, 1, 2)).unwrap()["partial"],
        true
    );
    assert_eq!(count(&db, 1), 2);
}

#[test]
fn rule_dates_accept_utc_and_offsets_without_changing_precision() {
    for raw in [
        "2026-03-29 01:30:00.120",
        "2026-03-29T01:30:00.120",
        "2026-03-29T03:30:00.120+02:00",
    ] {
        assert_eq!(api_datetime(Some(raw)), "2026-03-29T03:30:00.120+02:00");
    }
    assert_eq!(api_datetime(None), "");
    assert_eq!(api_datetime(Some("2026-03-29")), "2026-03-29");
}
