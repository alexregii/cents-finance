//! Exercise the real review, savings and reopening transactions on one ledger.
use super::{bank, bank_ledger, count, csv, csv_ledger};
use backend_rust::ledger::{Cents, MAX_TRANSACTION_CENTS, SqlCents, format_cents};
use backend_rust::planning::savings_objectives::{Change, save};
use backend_rust::transaction_services::{
    ServiceError, archive_transaction, reopen_imported_transaction,
};
use rusqlite::Connection;
use serde_json::json;

fn annual(db: &mut Connection, bill: Cents, bank: bool) {
    db.execute_batch("UPDATE ledger_account SET opening_balance=999999999999.99;
        INSERT INTO ledger_category(id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
        VALUES(2,'Insurance','expense','#ccc','',1,0,1,0);")
        .unwrap();
    db.execute(
        "INSERT INTO ledger_recurringrule
         (id,name,kind,amount,frequency,day_of_month,start_date,active,notes,account_id,category_id)
         VALUES (1,'Insurance','expense',?1,'yearly',1,'2026-03-01',1,'',1,2)",
        [format_cents(bill)],
    )
    .unwrap();
    let update = if bank {
        "UPDATE ledger_banktransaction SET amount=?1 WHERE id=1"
    } else {
        "UPDATE ledger_importrow SET amount=?1,date='2026-03-01' WHERE id=1"
    };
    db.execute(update, [format_cents(bill)]).unwrap();
    let input =
        json!({"recurring_rule_id":1, "idempotency_key":"00000000-0000-4000-8000-000000000006"});
    for created in [true, false] {
        assert_eq!(
            save(db, Change::Create, &input, "2026-03-01".parse().unwrap())
                .unwrap()
                .0,
            created
        );
    }
}

fn assign(db: &mut Connection, amount: Cents) {
    let revision = count(
        db,
        "SELECT revision FROM ledger_savingsobjective WHERE id=1",
    );
    let input = json!({"expected_revision":revision, "assigned_amount":format_cents(amount)});
    for _ in 0..2 {
        save(db, Change::Assign(1), &input, "2026-03-01".parse().unwrap()).unwrap();
    }
}

fn confirm(db: &mut Connection, bank: bool) -> Result<(), super::Error> {
    if bank {
        bank::apply(db, 1, "force", &Default::default())?;
    } else {
        csv::row_action(db, 1, "force", &Default::default())?;
    }
    Ok(())
}

fn state(db: &Connection) -> (Cents, Cents, bool) {
    db.query_row(
        "SELECT CAST(s.assigned_amount AS TEXT), CAST(o.reserve_consumed_amount AS TEXT),
                o.status='confirmed',o.reserve_objective_id,s.target_date,
                EXISTS(SELECT 1 FROM ledger_transaction t WHERE t.archived=0 AND t.recurring_occurrence_id=o.id)
         FROM ledger_savingsobjective s JOIN ledger_recurringoccurrence o ON o.rule_id=s.recurring_rule_id
         WHERE s.id=1 AND o.due_date='2026-03-01'",
        [],
        |r| {
            let held = r.get::<_, SqlCents>(0)?.0;
            let receipt = r.get::<_, SqlCents>(1)?.0;
            let posted = r.get::<_, bool>(2)?;
            let due = if posted { "2027-03-01" } else { "2026-03-01" };
            assert_eq!(r.get::<_, Option<i64>>(3)?, (receipt > 0).then_some(1));
            assert_eq!(r.get::<_, String>(4)?, due);
            assert_eq!(r.get::<_, bool>(5)?, posted);
            Ok((held, receipt, posted))
        },
    ).unwrap()
}

#[test]
fn receipt_survives_topups_replays_and_a_second_cycle() {
    for bank in [false, true] {
        for start in [0, 1, 3000, 9000, 9001, 12000] {
            let (_dir, mut db) = if bank { bank_ledger() } else { csv_ledger() };
            annual(&mut db, 9000, bank);
            assign(&mut db, start);
            let mut held = start;
            for deposit in [705, 0] {
                let spent = held.min(9000);
                confirm(&mut db, bank).unwrap();
                assert_eq!(state(&db), (held - spent, spent, true));
                held += deposit;
                assign(&mut db, held - spent);
                let revision = count(&db, "SELECT revision FROM ledger_savingsobjective");
                confirm(&mut db, bank).unwrap();
                assert_eq!(
                    count(&db, "SELECT revision FROM ledger_savingsobjective"),
                    revision
                );
                assert_eq!(state(&db), (held - spent, spent, true));
                reopen_imported_transaction(&mut db, 1).unwrap();
                assert!(matches!(
                    reopen_imported_transaction(&mut db, 1),
                    Err(ServiceError::Unavailable(_))
                ));
                assert_eq!(state(&db), (held, 0, false));
                assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 1);
            }
        }
    }
}

#[test]
fn reversal_outside_the_assignment_range_rolls_back_until_space_is_available() {
    for bank in [false, true] {
        let (_dir, mut db) = if bank { bank_ledger() } else { csv_ledger() };
        annual(&mut db, 9000, bank);
        assign(&mut db, 3000);
        confirm(&mut db, bank).unwrap();
        assign(&mut db, MAX_TRANSACTION_CENTS - 2999);
        assert!(matches!(
            reopen_imported_transaction(&mut db, 1),
            Err(ServiceError::Domain(_))
        ));
        assert_eq!(state(&db), (MAX_TRANSACTION_CENTS - 2999, 3000, true));
        assign(&mut db, MAX_TRANSACTION_CENTS - 3000);
        reopen_imported_transaction(&mut db, 1).unwrap();
        assert_eq!(state(&db), (MAX_TRANSACTION_CENTS, 0, false));
    }
}

#[test]
fn archiving_restores_only_the_receipt_after_a_withdrawal() {
    for bank in [false, true] {
        let (_dir, mut db) = if bank { bank_ledger() } else { csv_ledger() };
        annual(&mut db, 9000, bank);
        assign(&mut db, 12000);
        confirm(&mut db, bank).unwrap();
        assign(&mut db, 799);
        assert_eq!(state(&db), (799, 9000, true));
        archive_transaction(&mut db, 1).unwrap();
        assert!(matches!(
            archive_transaction(&mut db, 1),
            Err(ServiceError::Unavailable(_))
        ));
        assert_eq!(state(&db), (9799, 0, false));
    }
}

#[test]
fn failed_payment_cannot_spend_the_reserve_or_leave_a_receipt() {
    for bank in [false, true] {
        let (_dir, mut db) = if bank { bank_ledger() } else { csv_ledger() };
        annual(&mut db, 9000, bank);
        assign(&mut db, 3000);
        let writes = [
            "assigned_amount ON ledger_savingsobjective",
            "reserve_consumed_amount ON ledger_recurringoccurrence",
            "target_date ON ledger_savingsobjective",
            if bank {
                "status ON ledger_banktransaction"
            } else {
                "status ON ledger_importrow"
            },
        ];
        for write in writes {
            db.execute_batch(&format!(
                "CREATE TEMP TRIGGER stop_write BEFORE UPDATE OF {write}
                BEGIN SELECT RAISE(IGNORE); END;"
            ))
            .unwrap();
            assert!(
                matches!(confirm(&mut db, bank), Err(super::Error::Storage(_))),
                "{write}"
            );
            assert_eq!(state(&db), (3000, 0, false));
            assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 0);
            db.execute_batch("DROP TRIGGER stop_write").unwrap();
        }
        confirm(&mut db, bank).unwrap();
        assert_eq!(state(&db), (0, 3000, true));
        for write in writes.into_iter().chain(["archived ON ledger_transaction"]) {
            db.execute_batch(&format!(
                "CREATE TEMP TRIGGER stop_write BEFORE UPDATE OF {write}
                BEGIN SELECT RAISE(IGNORE); END;"
            ))
            .unwrap();
            assert!(
                matches!(
                    reopen_imported_transaction(&mut db, 1),
                    Err(ServiceError::Storage(_))
                ),
                "{write}"
            );
            assert_eq!(state(&db), (0, 3000, true));
            db.execute_batch("DROP TRIGGER stop_write").unwrap();
        }
        reopen_imported_transaction(&mut db, 1).unwrap();
        db.execute_batch(
            "CREATE TEMP TRIGGER stop_write BEFORE UPDATE OF archived ON ledger_transaction
                         BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
        assert!(matches!(
            confirm(&mut db, bank),
            Err(super::Error::Storage(_))
        ));
        assert_eq!(state(&db), (3000, 0, false));
        assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 1);
    }
}
