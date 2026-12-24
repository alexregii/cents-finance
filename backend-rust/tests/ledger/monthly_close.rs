use crate::native;
use backend_rust::{
    ledger::balances::{create_reconciliation, latest_reconciliation_snapshot},
    monthly_close::{CloseError, create, preview},
};
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{Value, json};
use std::{sync::Barrier, thread, time::Duration};

fn ledger() -> Connection {
    let mut db = native::split_purchase_with_refund();
    db.execute(
        "UPDATE ledger_account SET created_at='2025-01-01 09:00:00'",
        [],
    )
    .unwrap();
    let cut = create_reconciliation(
        &mut db,
        1,
        "2025-02-28",
        "-10.03",
        "2025-03-04",
        "2025-03-04T12:00:00Z",
    )
    .unwrap();
    assert_eq!(cut.difference, 0);
    db
}

fn request(db: &Connection, basis: &str, id: u8) -> Value {
    let current = preview(db, "2025-02", basis).unwrap();
    let preview = &current["preview"];
    let declarations: serde_json::Map<_, _> = preview["issues"]
        .as_array()
        .unwrap()
        .iter()
        .map(|issue| (issue["key"].as_str().unwrap().to_owned(), json!("Reviewed")))
        .collect();
    json!({"month":"2025-02","basis":basis,"source_digest":preview["source_digest"],
        "declarations":declarations,"idempotency_key":format!("00000000-0000-4000-8000-{id:012}"),
        "correction_reason":if current["versions"].as_array().unwrap().is_empty(){""}else{"Corrected payment"}})
}

fn count(db: &Connection) -> i64 {
    db.query_row("SELECT count(*) FROM ledger_monthlyclose", [], |row| {
        row.get(0)
    })
    .unwrap()
}

#[test]
fn simultaneous_close_requests_create_one_version_even_after_a_lost_reply() {
    for basis in ["all", "analytics"] {
        for same_key in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("concurrent.sqlite3");
            let db = native::copy_to_file(&ledger(), &path);
            db.pragma_update(None, "journal_mode", "WAL").unwrap();
            let first = request(&db, basis, 1);
            let second = request(&db, basis, if same_key { 1 } else { 2 });
            let start = Barrier::new(2);
            let save = |input: &Value| {
                let mut writer = Connection::open(&path).unwrap();
                writer.busy_timeout(Duration::from_secs(10)).unwrap();
                start.wait();
                create(&mut writer, input)
            };
            let (a, b) = thread::scope(|s| {
                let a = s.spawn(|| save(&first));
                let b = save(&second);
                (a.join().unwrap(), b)
            });
            let (created, other) = match (a, b) {
                (Ok((true, created)), other) | (other, Ok((true, created))) => (created, other),
                _ => panic!("no writer recorded a close"),
            };
            assert_eq!(count(&db), 1);
            assert_eq!(created["versions"][0]["source_verification"], "current");
            if same_key {
                assert_eq!(other.unwrap(), (false, created));
            } else {
                assert!(matches!(
                    other,
                    Err(CloseError::BadRequest(_) | CloseError::Conflict(_))
                ));
            }
        }
    }
}

#[test]
fn a_waiting_close_cannot_use_an_old_preview_or_rewrite_the_original() {
    let dir = tempfile::tempdir().unwrap();
    let mut db = native::copy_to_file(&ledger(), &dir.path().join("waiting.sqlite3"));
    db.pragma_update(None, "journal_mode", "WAL").unwrap();
    let input = request(&db, "all", 1);
    let (created, old) = create(&mut db, &input).unwrap();
    assert!(created);
    let first = &old["versions"][0];
    // A March refund affects February's expense attribution but not its cash balance.
    db.execute("UPDATE ledger_transaction SET amount=9.01 WHERE id=3", [])
        .unwrap();
    let edited = preview(&db, "2025-02", "all").unwrap();
    assert_eq!(edited["versions"][0]["source_verification"], "stale");
    assert_eq!(edited["versions"][0]["report"], first["report"]);
    assert_ne!(edited["preview"]["report"], first["report"]);
    assert!(
        !latest_reconciliation_snapshot(&db, 1)
            .unwrap()
            .unwrap()
            .stale
    );
    let obsolete = request(&db, "all", 2);
    let blocker = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .unwrap();
    blocker
        .execute("UPDATE ledger_transaction SET amount=19 WHERE id=2", [])
        .unwrap();
    let result = native::commit_while_writer_waits(blocker, |other| create(other, &obsolete));
    assert!(matches!(result, Err(CloseError::Conflict(_))));
    assert_eq!(count(&db), 1);
    let snapshot = latest_reconciliation_snapshot(&db, 1).unwrap().unwrap();
    assert!(snapshot.stale);
    assert_eq!(
        (
            snapshot.ledger_balance,
            snapshot.current_ledger_balance,
            snapshot.ledger_change
        ),
        (-1003, -1103, -100)
    );
    let correction = request(&db, "all", 2);
    let (created, updated) = create(&mut db, &correction).unwrap();
    assert!(created);
    let mut saved = first.clone();
    saved["source_verification"] = json!("superseded");
    assert_eq!(updated["versions"][0], saved);
    assert_eq!(updated["versions"][1]["source_verification"], "current");
    for retry in [&input, &correction] {
        let (created, again) = create(&mut db, retry).unwrap();
        assert!(!created);
        assert_eq!(again, updated);
    }
    let mut reused = correction;
    reused["correction_reason"] = json!("Changed");
    assert!(matches!(
        create(&mut db, &reused),
        Err(CloseError::Conflict(_))
    ));
    assert_eq!(count(&db), 2);
}

#[test]
fn skipped_or_modified_close_is_never_acknowledged_and_can_be_retried() {
    for action in [
        "BEFORE INSERT ON ledger_monthlyclose BEGIN SELECT RAISE(IGNORE); END",
        "AFTER INSERT ON ledger_monthlyclose BEGIN UPDATE ledger_monthlyclose SET report='{}' WHERE id=NEW.id; END",
        "AFTER INSERT ON ledger_monthlyclose BEGIN UPDATE ledger_monthlyclose SET request_digest='changed' WHERE id=NEW.id; END",
    ] {
        let mut db = ledger();
        let input = request(&db, "analytics", 1);
        db.execute_batch(&format!("CREATE TRIGGER fault {action};"))
            .unwrap();
        assert!(
            matches!(create(&mut db, &input), Err(CloseError::Internal)),
            "{action}"
        );
        assert_eq!(count(&db), 0);
        db.execute_batch("DROP TRIGGER fault").unwrap();
        assert!(create(&mut db, &input).unwrap().0);
        assert_eq!(count(&db), 1);
    }
}
