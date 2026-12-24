use crate::native::{self, AggregateState, aggregate_state};

use backend_rust::ledger::cents_from_sqlite_text;
use backend_rust::transaction_services::{
    TransferInput, archive_transaction, create_transfer, reopen_imported_transaction,
};
use backend_rust::transfers::post_transfer;
use rusqlite::{Connection, params};

type TransactionState = Vec<(i64, String, String, String, bool)>;
type DatabaseState = (TransactionState, AggregateState);

fn db() -> Connection {
    let db = native::database();
    native::account(&db, 1, "Checking", "checking");
    native::account(&db, 2, "Savings", "savings");
    for month in ["2026-03-01", "2026-04-01"] {
        for basis in ["analytics", "all"] {
            native::aggregate(&db, month, basis, false, 0);
        }
    }
    db
}

fn database_state(connection: &Connection) -> DatabaseState {
    let transactions = connection
        .prepare(
            "SELECT id,kind,CAST(amount AS TEXT),date,archived FROM ledger_transaction ORDER BY id",
        )
        .unwrap()
        .query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    (transactions, aggregate_state(connection))
}

fn assert_versions(db: &Connection, march: i64, april: i64) {
    let expected = [("2026-03-01", march), ("2026-04-01", april)]
        .into_iter()
        .flat_map(|(month, version)| {
            ["all", "analytics"]
                .map(move |basis| (month.into(), basis.into(), version > 0, version))
        })
        .collect::<AggregateState>();
    assert_eq!(aggregate_state(db), expected);
}

#[test]
fn transfers_post_adapter_matches_django_success_envelope_and_persists_both_legs() {
    let mut db = db();
    let response = post_transfer(
        &mut db,
        br#"{"source_account":1,"target_account":"2","amount":"25.50","date":"2026-03-10","description":"  Rent transfer  ","notes":"monthly"}"#,
        None,
    );
    assert_eq!(response.status, 201);
    assert_eq!(response.body["ok"], true);
    let rows = response.body["transactions"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["kind"], "transfer_in");
    assert_eq!(rows[0]["amount"], 25.5);
    assert_eq!(rows[0]["signed_amount"], 25.5);
    assert_eq!(rows[0]["description"], "Rent transfer");
    assert_eq!(rows[0]["account"]["balance"], 0.0);
    assert_eq!(rows[1]["kind"], "transfer_out");
    assert_eq!(rows[1]["signed_amount"], -25.5);
    let stored: i64 = db
        .query_row("SELECT COUNT(*) FROM ledger_transaction", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(stored, 2);
    assert_versions(&db, 2, 0);
}

#[test]
fn transfers_post_adapter_rejects_bad_payload_without_writes() {
    let mut db = db();
    let response = post_transfer(
        &mut db,
        br#"{"source_account":1,"target_account":1,"amount":"1.001","date":"2026-03-10","description":"Same account"}"#,
        None,
    );
    assert_eq!(response.status, 400);
    assert_eq!(response.body["ok"], false);
    assert!(response.body["errors"]["amount"].is_array());
    assert!(response.body["errors"]["target_account"].is_array());
    let stored: i64 = db
        .query_row("SELECT COUNT(*) FROM ledger_transaction", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(stored, 0);
}

const TRANSFER: TransferInput<'static> = TransferInput {
    source_account: 1,
    target_account: 2,
    amount_cents: 1000,
    date: "2026-03-10",
    target_date: None,
    description: "Internal transfer",
    notes: "",
    source: "manual",
};

#[test]
fn transfer_matrix_preserves_actual_balances_and_rejects_bad_legs_atomically() {
    use backend_rust::ledger::{MAX_TRANSACTION_CENTS, balances::account_balances};

    let mut db = db();
    db.execute("UPDATE ledger_account SET opening_balance=100", [])
        .unwrap();
    let max = i64::try_from(MAX_TRANSACTION_CENTS).unwrap();
    let before = database_state(&db);
    let balances = account_balances(&db, None).unwrap();
    for source_account in [1, 2, 99] {
        for target_account in [1, 2, 99] {
            for amount_cents in [i64::MIN, -1, 0, 1, 280, max - 1, max, max + 1, i64::MAX] {
                let mut tx = db.transaction().unwrap();
                let input = TransferInput {
                    source_account,
                    target_account,
                    amount_cents,
                    ..TRANSFER
                };
                let result = create_transfer(&mut tx, input);
                if source_account == target_account
                    || source_account == 99
                    || target_account == 99
                    || !(1..=max).contains(&amount_cents)
                {
                    assert!(result.is_err(), "{result:?}");
                    assert_eq!(database_state(&tx), before);
                } else {
                    let (out, incoming, _) = result.unwrap();
                    let actual = account_balances(&tx, None).unwrap();
                    assert_eq!(actual[&source_account], 10_000 - i128::from(amount_cents));
                    assert_eq!(actual[&target_account], 10_000 + i128::from(amount_cents));
                    assert_eq!(actual.values().sum::<i128>(), 20_000);
                    let leg = if source_account == 1 { out } else { incoming };
                    assert_eq!(archive_transaction(&mut tx, leg).unwrap().len(), 2);
                }
                assert_eq!(account_balances(&tx, None).unwrap(), balances);
                tx.rollback().unwrap();
            }
        }
    }
}

fn malformed_groups(db: &mut Connection) -> usize {
    use backend_rust::audit_finances::{AuditOptions, audit};
    let date = chrono::NaiveDate::from_ymd_opt(2026, 4, 1).unwrap();
    audit(db, AuditOptions::default(), date)
        .unwrap()
        .malformed_transfer_groups
}

#[test]
fn stored_transfer_amounts_obey_the_same_limits_as_new_transfers() {
    use backend_rust::ledger::{MAX_TRANSACTION_CENTS, format_cents, is_valid_transfer_pair};
    use backend_rust::transaction_services::load_movement;
    let mut db = db();
    let (a, b, _) = create_transfer(&mut db, TRANSFER).unwrap();
    for amount in [0, -1, MAX_TRANSACTION_CENTS + 1, 1, MAX_TRANSACTION_CENTS] {
        db.execute(
            "UPDATE ledger_transaction SET amount=?1",
            [format_cents(amount)],
        )
        .unwrap();
        let out = load_movement(&db, a).unwrap();
        let incoming = load_movement(&db, b).unwrap();
        let valid = (1..=MAX_TRANSACTION_CENTS).contains(&amount);
        assert_eq!(is_valid_transfer_pair(&out, &incoming), valid, "{amount}");
        assert_eq!(malformed_groups(&mut db), usize::from(!valid), "{amount}");
    }
}

#[test]
fn create_transfer_is_symmetric_uuid_v4_and_keeps_booking_dates() {
    let mut db = db();
    let (out, incoming, group) = create_transfer(
        &mut db,
        TransferInput {
            source_account: 1,
            target_account: 2,
            amount_cents: 1234,
            date: "2026-03-31",
            target_date: Some("2026-04-01"),
            description: "\x1cInternal\x1f",
            notes: "note",
            source: "manual",
        },
    )
    .unwrap();
    assert_ne!(incoming, out);
    assert_eq!(group.len(), 36);
    assert_eq!(group.as_bytes()[14], b'4');
    let stored_group = group.replace('-', "");
    assert_eq!(stored_group.len(), 32);
    assert!(stored_group.bytes().all(|byte| byte.is_ascii_hexdigit()));
    assert_eq!(stored_group.as_bytes()[12], b'4');
    assert!(b"89ab".contains(&stored_group.as_bytes()[16]));
    let rows: Vec<(String, String, String, String, String)> = {
        let mut stmt = db
            .prepare(
                "SELECT kind,CAST(amount AS TEXT),date,source,transfer_group FROM ledger_transaction ORDER BY id",
            )
            .unwrap();
        stmt.query_map([], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
    };
    assert_eq!(
        rows,
        vec![
            (
                "transfer_out".into(),
                "12.34".into(),
                "2026-03-31".into(),
                "manual".into(),
                stored_group.clone()
            ),
            (
                "transfer_in".into(),
                "12.34".into(),
                "2026-04-01".into(),
                "manual".into(),
                stored_group
            ),
        ]
    );
    let fingerprint: String = db
        .query_row(
            "SELECT fingerprint FROM ledger_transaction WHERE id=?1",
            [out],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        fingerprint,
        "d78af4aae24cde647338e4ad53e9ca177632c207de7b0176a869d699459f07e0"
    );
    assert_versions(&db, 1, 1);
    assert_eq!(malformed_groups(&mut db), 0);
}

#[test]
fn sqlite_decimal_reader_keeps_cents_and_rejects_subcent_values() {
    assert_eq!(cents_from_sqlite_text(" 1.2300 ").unwrap(), 123);
    assert_eq!(cents_from_sqlite_text("1.23e2").unwrap(), 12_300);
    assert!(cents_from_sqlite_text("1.001").is_err());
    assert!(cents_from_sqlite_text("not-money").is_err());
}

#[test]
fn same_month_transfer_invalidates_aggregate_once_per_saved_leg() {
    let mut db = db();
    create_transfer(
        &mut db,
        TransferInput {
            target_date: Some("2026-03-12"),
            ..TRANSFER
        },
    )
    .unwrap();
    assert_versions(&db, 2, 0);
}

#[test]
fn service_composes_as_savepoint_and_outer_rollback_remains_owned_by_caller() {
    let mut db = db();
    let mut outer = db.transaction().unwrap();
    create_transfer(&mut outer, TRANSFER).unwrap();
    assert_eq!(
        outer
            .query_row("SELECT COUNT(*) FROM ledger_transaction", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        2
    );
    outer.rollback().unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM ledger_transaction", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_versions(&db, 0, 0);
}

fn bank_db() -> Connection {
    let db = db();
    db.execute_batch(
        "INSERT INTO ledger_bankconnection
           (id,bank_name,bank_country,session_id,status,last_error,created_at,sync_status)
         VALUES (1,'Fixture bank','ES','fixture','active','','2026-03-10','');
         INSERT INTO ledger_bankaccount
           (id,remote_uid,display_name,currency,account_id,connection_id,
            remote_balance_currency,remote_balance_type,identification_hash,verified_daily_closes)
         VALUES (1,'a','Checking','EUR',1,1,'EUR','','','{}'),
                (2,'b','Savings','EUR',2,1,'EUR','','','{}');
         INSERT INTO ledger_banktransaction
           (id,remote_id,booking_date,description,amount,kind,currency,fingerprint,
            possible_duplicate,possible_transfer,status,raw_summary,created_at,bank_account_id,
            balance_after_currency,balance_after_conflicted)
         VALUES (11,'out','2026-03-10','Transfer',60,'expense','EUR','out',0,1,'pending','{}','2026-03-10',1,'',0),
                (12,'in','2026-03-10','Transfer',50,'income','EUR','in',0,1,'pending','{}','2026-03-10',2,'',0);",
    ).unwrap();
    db
}

const BANK_TRANSFER: TransferInput<'static> = TransferInput {
    amount_cents: 5000,
    description: "Bank transfer",
    source: "enable_banking",
    ..TRANSFER
};

fn imported_movement(db: &Connection, source: &str) -> i64 {
    let id = 10;
    native::movement(db, id, "expense", "10.00", "2026-03-10", None, "fixture");
    db.execute(
        "UPDATE ledger_transaction SET source=?1 WHERE id=?2",
        params![source, id],
    )
    .unwrap();
    id
}

fn link_transfer_and_fee(db: &Connection, out: i64, incoming: i64) -> i64 {
    let fee = imported_movement(db, "enable_banking");
    db.execute(
        "UPDATE ledger_banktransaction SET transaction_id=?1,fee_transaction_id=?2,status='imported' WHERE id=11",
        params![out, fee],
    ).unwrap();
    db.execute(
        "UPDATE ledger_banktransaction SET transaction_id=?1,status='imported' WHERE id=12",
        [incoming],
    )
    .unwrap();
    fee
}

#[test]
fn banking_transfer_and_fee_links_compose_in_the_callers_transaction() {
    let mut db = bank_db();
    let mut outer = db.transaction().unwrap();
    let (out, incoming, _) = create_transfer(&mut outer, BANK_TRANSFER).unwrap();
    link_transfer_and_fee(&outer, out, incoming);
    assert_eq!(
        outer
            .query_row("SELECT COUNT(*) FROM ledger_transaction", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        3
    );
    outer.rollback().unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM ledger_transaction", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    let pending: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM ledger_banktransaction
         WHERE transaction_id IS NULL AND fee_transaction_id IS NULL AND status='pending'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(pending, 2);
}

#[test]
fn failed_nested_service_rolls_back_its_savepoint_and_leaves_outer_transaction_usable() {
    let mut db = db();
    let before = database_state(&db);
    db.execute_batch(
        "CREATE TRIGGER reject_dirty BEFORE UPDATE ON ledger_monthlyfinancialaggregate
         BEGIN SELECT RAISE(ABORT,'forced aggregate failure'); END",
    )
    .unwrap();
    let mut outer = db.transaction().unwrap();
    let error = create_transfer(&mut outer, TRANSFER).unwrap_err();
    assert!(
        error.to_string().contains("forced aggregate failure"),
        "{error}"
    );
    assert_eq!(database_state(&outer), before);
    outer.execute_batch("DROP TRIGGER reject_dirty").unwrap();
    outer.commit().unwrap();
    assert_eq!(database_state(&db), before);
}

#[test]
fn rejected_transfer_and_archive_leave_database_unchanged() {
    let mut db = db();
    let err = create_transfer(
        &mut db,
        TransferInput {
            target_account: TRANSFER.source_account,
            ..TRANSFER
        },
    )
    .unwrap_err();
    assert!(err.to_string().contains("diferentes"));
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM ledger_transaction", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );

    let expense = 1;
    native::movement(
        &db,
        expense,
        "expense",
        "10.00",
        "2026-03-04",
        None,
        "Purchase",
    );
    native::refund(&db, 2, "10.00", "2026-03-05", None, expense);
    let before = database_state(&db);
    let err = archive_transaction(&mut db, expense).unwrap_err();
    assert!(err.to_string().contains("reembolsos"));
    assert_eq!(database_state(&db), before);
}

fn imported_expense(db: &Connection) -> i64 {
    db.execute(
        "INSERT INTO ledger_importbatch(id,filename,status,created_at,account_id)
         VALUES (7,'fixture.csv','completed','2026-03-10',1)",
        [],
    )
    .unwrap();
    let id = imported_movement(db, "csv");
    db.execute(
        "INSERT INTO ledger_importrow
           (id,batch_id,row_number,date,description,amount,kind,fingerprint,possible_duplicate,status,transaction_id)
         VALUES (9,7,1,'2026-03-10','fixture',10,'expense','row-1',0,'imported',?1)",
        [id],
    ).unwrap();
    id
}

fn assert_import(db: &Connection, id: i64, archived: bool, row: &str, batch: &str) {
    let actual: (bool, String, String) = db
        .query_row(
            "SELECT t.archived,r.status,b.status
         FROM ledger_transaction t
         JOIN ledger_importrow r ON r.transaction_id=t.id
         JOIN ledger_importbatch b ON b.id=r.batch_id WHERE t.id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(actual, (archived, row.into(), batch.into()));
}

#[test]
fn csv_reopen_archives_movement_and_resets_row_and_batch() {
    let mut db = db();
    let id = imported_expense(&db);
    let result = reopen_imported_transaction(&mut db, id).unwrap();
    assert_eq!(result.source.as_deref(), Some("csv"));
    assert_eq!(result.target, Some(7));
    assert_eq!(result.removed, vec![id]);
    assert_import(&db, id, true, "pending", "review");
}

#[test]
fn active_refunds_block_csv_reopen_without_partial_effects() {
    let mut db = db();
    let id = imported_expense(&db);
    native::refund(&db, 11, "10.00", "2026-03-12", None, id);
    let before = database_state(&db);
    let err = reopen_imported_transaction(&mut db, id).unwrap_err();
    assert!(err.to_string().contains("reembolsos asociados"));
    assert_eq!(database_state(&db), before);
    assert_import(&db, id, false, "imported", "completed");
}

fn imported_expense_with_reserve(db: &Connection) -> i64 {
    let id = imported_expense(db);
    native::category(db, 1, "Fees", "expense", "#123456", false);
    db.execute_batch(
        "INSERT INTO ledger_recurringrule
           (id,name,start_date,kind,amount,frequency,day_of_month,active,notes,account_id,category_id)
         VALUES (5,'Annual fee','2020-03-15','expense',50,'yearly',15,1,'',1,1);
         INSERT INTO ledger_savingsobjective
           (id,name,assigned_amount,revision,recurring_rule_id,archived,target_date,target_amount,
            priority,idempotency_key,create_digest)
         VALUES (3,'Fee reserve',20.25,8,5,0,'2027-03-15',50,1,'reserve','');
         INSERT INTO ledger_recurringoccurrence
           (id,due_date,amount,reserve_consumed_amount,reserve_objective_id,rule_id,status,created_at)
         VALUES (4,'2026-03-15',10,10,3,5,'confirmed','2026-03-10');",
    ).unwrap();
    db.execute(
        "UPDATE ledger_transaction SET recurring_occurrence_id=4 WHERE id=?1",
        [id],
    )
    .unwrap();
    id
}

fn objective_state(db: &Connection) -> (String, i64, String, String) {
    db.query_row(
        "SELECT CAST(assigned_amount AS TEXT),revision,target_date,CAST(target_amount AS TEXT)
         FROM ledger_savingsobjective WHERE id=3",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )
    .unwrap()
}

fn occurrence_state(db: &Connection, id: i64) -> (Option<i64>, String, Option<i64>, String) {
    db.query_row(
        "SELECT t.recurring_occurrence_id,CAST(o.reserve_consumed_amount AS TEXT),
                o.reserve_objective_id,o.status
         FROM ledger_recurringoccurrence o CROSS JOIN ledger_transaction t
         WHERE o.id=4 AND t.id=?1",
        [id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )
    .unwrap()
}

#[test]
fn reopening_restores_consumed_recurring_reserve_exactly() {
    let mut db = db();
    let id = imported_expense_with_reserve(&db);
    reopen_imported_transaction(&mut db, id).unwrap();
    assert_eq!(
        objective_state(&db),
        ("30.25".into(), 10, "2026-03-15".into(), "10".into())
    );
    assert_eq!(
        occurrence_state(&db, id),
        (None, "0".into(), None, "pending".into())
    );
}

#[test]
fn silently_ignored_reserve_writes_cannot_release_an_imported_charge() {
    for target in [
        "assigned_amount ON ledger_savingsobjective",
        "target_date ON ledger_savingsobjective",
        "reserve_consumed_amount ON ledger_recurringoccurrence",
        "recurring_occurrence_id ON ledger_transaction",
    ] {
        let mut db = db();
        let id = imported_expense_with_reserve(&db);
        let before = database_state(&db);
        db.execute_batch(&format!(
            "CREATE TRIGGER reject_update BEFORE UPDATE OF {target}
                        BEGIN SELECT RAISE(IGNORE); END"
        ))
        .unwrap();
        assert!(
            reopen_imported_transaction(&mut db, id).is_err(),
            "{target}"
        );
        assert_eq!(database_state(&db), before);
        assert_eq!(
            objective_state(&db),
            ("20.25".into(), 8, "2027-03-15".into(), "50".into())
        );
        assert_eq!(
            occurrence_state(&db, id),
            (Some(4), "10".into(), Some(3), "confirmed".into())
        );
        assert_import(&db, id, false, "imported", "completed");
    }
}

#[test]
fn failure_after_reserve_restoration_rolls_back_every_side_effect() {
    let mut db = db();
    let id = imported_expense_with_reserve(&db);
    let before = database_state(&db);
    db.execute_batch(
        "CREATE TRIGGER reject_archive BEFORE UPDATE OF archived ON ledger_transaction
         WHEN NEW.archived=1 BEGIN SELECT RAISE(ABORT,'forced archive failure'); END",
    )
    .unwrap();
    let error = reopen_imported_transaction(&mut db, id).unwrap_err();
    assert!(
        error.to_string().contains("forced archive failure"),
        "{error}"
    );
    assert_eq!(database_state(&db), before);
    assert_eq!(
        objective_state(&db),
        ("20.25".into(), 8, "2027-03-15".into(), "50".into())
    );
    assert_eq!(
        occurrence_state(&db, id),
        (Some(4), "10".into(), Some(3), "confirmed".into())
    );
    assert_import(&db, id, false, "imported", "completed");
}

#[test]
fn concurrent_archive_serializes_and_rejects_the_stale_operation() {
    let dir = tempfile::tempdir().unwrap();
    let mut setup = native::copy_to_file(&db(), &dir.path().join("concurrent.sqlite3"));
    let id = 1;
    native::movement(
        &setup,
        id,
        "expense",
        "10.00",
        "2026-03-10",
        None,
        "fixture",
    );
    let blocker = setup
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .unwrap();
    blocker
        .execute("UPDATE ledger_transaction SET archived=1 WHERE id=?1", [id])
        .unwrap();
    let error = native::commit_while_writer_waits(blocker, |db| {
        // An outer deferred write must acquire the lock before checking status.
        let mut outer = db.transaction().unwrap();
        let stale = archive_transaction(&mut outer, id).unwrap_err();
        outer.rollback().unwrap();
        assert_eq!(archive_transaction(db, id).unwrap_err(), stale);
        stale
    });
    assert!(error.to_string().contains("ya no está disponible"));
    let archived: bool = setup
        .query_row(
            "SELECT archived FROM ledger_transaction WHERE id=?1",
            [id],
            |r| r.get(0),
        )
        .unwrap();
    assert!(archived);
}

#[test]
fn the_visible_leg_inherits_refund_protection_from_an_off_page_fee() {
    let mut db = bank_db();
    let (out, incoming, _) = create_transfer(&mut db, BANK_TRANSFER).unwrap();
    let fee = link_transfer_and_fee(&db, out, incoming);
    let actions = |db: &Connection| {
        let response = backend_rust::transaction_queries::transaction_list_get_with_preference(
            db,
            "kind=transfer_out",
            Some(r#"include="actions""#),
        );
        assert_eq!(response.status, 200);
        assert_eq!(response.body["count"], 1);
        let actions = &response.body["results"][0]["actions"];
        (
            actions["archive"].as_bool().unwrap(),
            actions["reopen"].as_bool().unwrap(),
        )
    };
    assert_eq!(actions(&db), (true, true));
    native::refund(&db, 25, "1.00", "2026-03-26", None, fee);
    assert_eq!(actions(&db), (false, false));
    assert!(archive_transaction(&mut db, out).is_err());
    archive_transaction(&mut db, 25).unwrap();
    assert_eq!(actions(&db), (true, false));
    assert!(reopen_imported_transaction(&mut db, incoming).is_err());
    archive_transaction(&mut db, out).unwrap();
}

#[test]
fn banking_transfer_archive_includes_linked_fee_and_both_legs() {
    let mut db = bank_db();
    let (out, incoming, _) = create_transfer(&mut db, BANK_TRANSFER).unwrap();
    let fee = link_transfer_and_fee(&db, out, incoming);
    let removed = archive_transaction(&mut db, out).unwrap();
    assert_eq!(removed, vec![out, incoming, fee]);
    let archived: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM ledger_transaction WHERE archived=1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(archived, 3);
}

#[test]
fn reopening_active_banking_transfer_removes_fee_and_resets_origins() {
    let mut db = bank_db();
    let (out, incoming, _) = create_transfer(&mut db, BANK_TRANSFER).unwrap();
    let fee = link_transfer_and_fee(&db, out, incoming);
    db.execute_batch(
        "INSERT INTO ledger_tag(id,name) VALUES (4,'review');
         INSERT INTO auth_user
           (id,password,is_superuser,username,last_name,email,is_staff,is_active,date_joined,first_name)
         VALUES (1,'!',0,'fixture','','',0,1,'2026-03-10','');",
    ).unwrap();
    db.execute(
        "INSERT INTO ledger_transactionallocation(id,transaction_id,category_id,amount,position)
         VALUES (21,?1,NULL,'2.00',0)",
        [fee],
    )
    .unwrap();
    db.execute(
        "INSERT INTO ledger_transaction_tags(id,transaction_id,tag_id) VALUES (31,?1,4)",
        [fee],
    )
    .unwrap();
    db.execute(
        "INSERT INTO ledger_attachment (id,transaction_id,file,original_name,content_type,uploaded_at)
         VALUES (41,?1,'tickets/2026/03/receipt.pdf','receipt.pdf','application/pdf','2026-03-10')",
        [fee],
    )
    .unwrap();
    db.execute(
        "INSERT INTO django_admin_log
           (id,object_id,object_repr,action_flag,change_message,user_id,action_time)
         VALUES (51,?1,'commission',1,'fixture',1,'2026-03-10')",
        [fee.to_string()],
    )
    .unwrap();
    let reopened = reopen_imported_transaction(&mut db, out).unwrap();
    assert_eq!(reopened.source.as_deref(), Some("bank"));
    assert_eq!(reopened.target, Some(11));
    assert_eq!(reopened.removed, vec![out, incoming, fee]);
    assert_eq!(
        reopened.attachments_to_delete,
        vec!["tickets/2026/03/receipt.pdf"]
    );
    let origins: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM ledger_banktransaction
         WHERE transaction_id IS NULL AND fee_transaction_id IS NULL
           AND status='pending' AND possible_transfer=0",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(origins, 2);
    for table in [
        "ledger_transactionallocation",
        "ledger_transaction_tags",
        "ledger_attachment",
    ] {
        assert_eq!(
            db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM django_admin_log WHERE object_id=?1",
            [fee.to_string()],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM ledger_transaction", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}
