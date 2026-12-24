use crate::native;

use backend_rust::ledger::balances::{
    BalanceError, ReconciliationSnapshot, account_balance, account_balances, create_reconciliation,
    reconciliation_ledger_balance, reconciliation_snapshots, total_balance,
};
use rusqlite::Connection;

#[test]
fn reconciliation_accepts_exact_signed_limits_and_keeps_failures_out_of_history() {
    use backend_rust::ledger::{MAX_TRANSACTION_CENTS as limit, format_cents};
    let mut db = native::with_expense_categories();
    let save = |db: &mut Connection, value| {
        create_reconciliation(
            db,
            1,
            "2026-03-10",
            &format_cents(value),
            "2026-03-11",
            "2026-03-11T00:00:00Z",
        )
    };
    for sign in [-1, 1] {
        let edge = sign * limit;
        db.execute(
            "UPDATE ledger_account SET opening_balance=?1",
            [format_cents(edge)],
        )
        .unwrap();
        let balanced = save(&mut db, edge).unwrap();
        assert_eq!((balanced.ledger_balance, balanced.difference), (edge, 0));
        let disputed = save(&mut db, 0).unwrap();
        assert_eq!(disputed.difference, -edge);
        assert!(matches!(save(&mut db, -sign), Err(BalanceError::Overflow)));
        assert!(matches!(
            save(&mut db, edge + sign),
            Err(BalanceError::InvalidStatementBalance)
        ));
        let history = reconciliation_snapshots(&db, 1, 12).unwrap();
        assert_eq!(history[0], disputed);
        assert_eq!(history[1], balanced);
    }
    let history = reconciliation_snapshots(&db, 1, 12).unwrap();
    assert_eq!(history.len(), 4);
    assert_eq!(history[2].difference, limit);
    assert_eq!(history[3].ledger_change, 2 * limit);
    assert!(history[2].stale && history[3].stale);
}

#[test]
fn reconciliation_serializes_with_the_movement_it_is_verifying() {
    reconcile_while_waiting(create_snapshot, 1);
}

#[test]
fn reconciliation_joins_a_deferred_writer_before_its_first_read() {
    reconcile_while_waiting(
        |db| {
            let mut outer = db.transaction().unwrap();
            let snapshot = create_snapshot(&mut outer);
            outer.rollback().unwrap();
            snapshot
        },
        0,
    );
    reconcile_while_waiting(
        |db| {
            let mut outer = db.transaction().unwrap();
            let mut savepoint = outer.savepoint().unwrap();
            let snapshot = create_snapshot(&mut savepoint);
            savepoint.finish().unwrap();
            outer.commit().unwrap();
            snapshot
        },
        0,
    );
}

fn create_snapshot(writer: &mut impl backend_rust::ledger::WriteScope) -> ReconciliationSnapshot {
    create_reconciliation(
        writer,
        1,
        "2026-03-10",
        "12.34",
        "2026-03-11",
        "2026-03-11T00:00:00Z",
    )
    .unwrap()
}

fn reconcile_while_waiting(
    reconcile: impl FnOnce(&mut Connection) -> ReconciliationSnapshot + Send,
    expected_rows: i64,
) {
    let dir = tempfile::tempdir().unwrap();
    let mut db = native::copy_to_file(
        &native::with_expense_categories(),
        &dir.path().join("waiting.sqlite3"),
    );
    db.pragma_update(None, "journal_mode", "WAL").unwrap();
    let blocker = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .unwrap();
    native::movement(&blocker, 1, "income", "12.34", "2026-03-10", None, "Nómina");
    let snapshot = native::commit_while_writer_waits(blocker, reconcile);
    assert_eq!(snapshot.ledger_balance, 1234);
    assert_eq!(snapshot.difference, 0);
    assert!(!snapshot.stale);
    assert_eq!(snapshot.status, "reconciled");
    let count: i64 = db
        .query_row(
            "SELECT count(*) FROM ledger_reconciliationsnapshot",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, expected_rows);
}

#[test]
fn twelve_statements_visit_each_movement_once_and_keep_the_audited_amounts() {
    use rusqlite::functions::FunctionFlags;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    let db = native::database();
    native::account(&db, 1, "Principal", "checking");
    for day in 1..=15_i64 {
        let date = format!("2026-03-{day:02}");
        native::movement(&db, day, "income", "0.01", &date, None, "Daily");
        db.execute(
            "INSERT INTO ledger_reconciliationsnapshot
               (id,account_id,date,statement_balance,ledger_balance,difference,status,created_at)
             VALUES (?1,1,?2,0.06,0.06,0,'reconciled',?2 || ' 12:00:00')",
            rusqlite::params![day, date],
        )
        .unwrap();
    }
    let visits = Arc::new(AtomicUsize::new(0));
    let calls = visits.clone();
    db.create_scalar_function("count_amount", 1, FunctionFlags::SQLITE_UTF8, move |ctx| {
        calls.fetch_add(1, Ordering::Relaxed);
        ctx.get::<f64>(0)
    })
    .unwrap();
    db.execute_batch(
        "CREATE TEMP VIEW ledger_transaction AS
        SELECT id,kind,account_id,date,archived,count_amount(amount) AS amount
          FROM main.ledger_transaction",
    )
    .unwrap();
    let rows = reconciliation_snapshots(&db, 1, 100).unwrap();
    assert_eq!(rows.len(), 12);
    assert_eq!(visits.load(Ordering::Relaxed), 15);
    for (record, day) in rows.iter().zip((4..=15).rev()) {
        assert_eq!(record.id, day);
        assert_eq!(record.ledger_balance, 6);
        assert_eq!(record.current_ledger_balance, i128::from(day));
        assert_eq!(record.ledger_change, i128::from(day) - 6);
        assert_eq!(record.stale, day != 6);
        assert_eq!(record.diagnosis.pending_bank, 0);
    }
    visits.store(0, Ordering::Relaxed);
    assert!(reconciliation_snapshots(&db, 1, 0).unwrap().is_empty());
    assert_eq!(visits.load(Ordering::Relaxed), 0);
}

#[test]
fn reconciliation_uses_booking_dates_and_inactive_accounts_require_explicit_selection() {
    let db = native::split_purchase_with_refund();
    native::account(&db, 2, "Closed", "savings");
    db.execute_batch("UPDATE ledger_account SET opening_balance=100.25,active=0 WHERE id=2;")
        .unwrap();

    // A refund affects the statement on its booking date, one month after the purchase.
    assert_eq!(
        reconciliation_ledger_balance(&db, 1, "2025-02-28").unwrap(),
        -1_003
    );
    assert_eq!(
        reconciliation_ledger_balance(&db, 1, "2025-03-02").unwrap(),
        -302
    );
    assert_eq!(total_balance(&db).unwrap(), -302);
    assert_eq!(account_balances(&db, None).unwrap(), [(1, -302)].into());
    assert_eq!(
        account_balances(&db, Some(&[1, 2])).unwrap(),
        [(1, -302), (2, 10_025)].into()
    );
    assert!(matches!(
        account_balance(&db, 3),
        Err(BalanceError::MissingAccount(3))
    ));
    db.execute("UPDATE ledger_transaction SET archived=1 WHERE id=3", [])
        .unwrap();
    assert_eq!(account_balance(&db, 1).unwrap(), -1_003);
}
