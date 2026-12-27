use crate::native;
use backend_rust::attachments::UploadedAttachment;
use backend_rust::ledger::cents_from_sqlite_text;
use backend_rust::recurrence_schedule::match_recurring_occurrence;
use backend_rust::transaction_api::{
    bulk_change_category, create_transaction, create_transaction_json, edit_transaction,
};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::fs;
use std::path::Path;

#[test]
fn preparing_the_month_waits_for_an_occurrence_that_is_already_being_saved() {
    let dir = tempfile::tempdir().unwrap();
    let mut db = native::copy_to_file(
        &native::with_expense_categories(),
        &dir.path().join("concurrent-preparation.sqlite3"),
    );
    db.pragma_update(None, "journal_mode", "WAL").unwrap();
    db.execute_batch(
        "INSERT INTO ledger_recurringrule
             (id,name,kind,amount,account_id,category_id,frequency,day_of_month,start_date,end_date,active,notes)
             VALUES (1,'Cuota','expense',10,1,1,'monthly',20,'2026-03-01',NULL,1,'');"
    ).unwrap();
    let blocker = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .unwrap();
    let day = "2026-03-20".parse().unwrap();
    backend_rust::recurrence_schedule::materialize_rule_occurrence(&blocker, 1, "10.00", day)
        .unwrap();
    let count = native::commit_while_writer_waits(blocker, |other| {
        backend_rust::recurrence_schedule::generate_recurring_occurrences(other, day, day).unwrap()
    });
    assert_eq!(count, 0);
    let dates: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM ledger_recurringoccurrence",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(dates, 1);
}

#[test]
fn preparing_the_month_expands_only_the_payment_windows_at_both_edges() {
    let mut db = native::with_expense_categories();
    db.execute_batch(
        "INSERT INTO ledger_recurringrule
         (id,name,kind,amount,account_id,category_id,frequency,day_of_month,start_date,end_date,active,notes)
         VALUES (1,'Fin','expense',10,1,1,'monthly',31,'2026-01-01',NULL,1,''),
                (2,'Inicio','expense',20,1,1,'monthly',1,'2026-01-01',NULL,1,''),
                (3,'Mitad','expense',30,1,1,'monthly',15,'2026-01-01',NULL,1,'');"
    ).unwrap();
    native::movement(&db, 1, "expense", "10.00", "2026-03-01", None, "Fin");
    native::movement(&db, 2, "expense", "20.00", "2026-03-31", None, "Inicio");
    for expected in [3, 0] {
        let count = backend_rust::recurrence_schedule::generate_recurring_occurrences(
            &mut db,
            "2026-03-01".parse().unwrap(),
            "2026-03-31".parse().unwrap(),
        )
        .unwrap();
        assert_eq!(count, expected);
        let dates = db
            .prepare(
                "SELECT o.due_date, t.id FROM ledger_recurringoccurrence o
             LEFT JOIN ledger_transaction t ON t.recurring_occurrence_id=o.id
             ORDER BY o.id",
            )
            .unwrap()
            .query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<i64>>(1)?))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            dates,
            [
                ("2026-03-01".to_string(), None),
                ("2026-03-15".to_string(), None),
                ("2026-03-31".to_string(), None),
                ("2026-02-28".to_string(), Some(1)),
                ("2026-04-01".to_string(), Some(2)),
            ]
        );
    }
}

#[test]
fn preparing_the_month_rolls_back_generated_dates_and_earlier_matches_on_failure() {
    use backend_rust::recurrence_schedule::generate_recurring_occurrences;
    use chrono::NaiveDate;
    let mut db = native::with_expense_categories();
    for (id, day) in [(1, 10), (2, 20)] {
        let date = format!("2026-03-{day}");
        let amount = format!("{day}.00");
        let name = format!("Cuota {id}");
        db.execute(
            "INSERT INTO ledger_recurringrule
             (id,name,kind,amount,account_id,category_id,frequency,day_of_month,start_date,end_date,active,notes)
             VALUES (?1,?2,'expense',?3,1,1,'monthly',?4,?5,NULL,1,'')",
            rusqlite::params![id,name,amount,day,date],
        ).unwrap();
        native::movement(&db, id, "expense", &amount, &date, None, &name);
    }
    let prepare = |db: &mut Connection| {
        generate_recurring_occurrences(
            db,
            NaiveDate::from_ymd_opt(2026, 3, 1).unwrap(),
            NaiveDate::from_ymd_opt(2026, 3, 31).unwrap(),
        )
    };
    let state = |db: &Connection| {
        db.query_row(
            "SELECT (SELECT count(*) FROM ledger_recurringoccurrence),
                (SELECT count(*) FROM ledger_transaction WHERE recurring_occurrence_id IS NOT NULL),
                (SELECT count(*) FROM ledger_transaction WHERE category_id IS NOT NULL)",
            [],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            },
        )
        .unwrap()
    };
    for step in ["INSERT", "UPDATE OF status"] {
        db.execute_batch(&format!(
            "CREATE TRIGGER reject_second BEFORE {step} ON ledger_recurringoccurrence
             WHEN NEW.rule_id=2 BEGIN SELECT RAISE(IGNORE); END;"
        ))
        .unwrap();
        assert!(prepare(&mut db).is_err(), "{step}");
        assert_eq!(state(&db), (0, 0, 0));
        db.execute_batch("DROP TRIGGER reject_second;").unwrap();
    }
    assert_eq!(prepare(&mut db).unwrap(), 2);
    assert_eq!(state(&db), (2, 2, 2));
    assert_eq!(prepare(&mut db).unwrap(), 0);
    assert_eq!(state(&db), (2, 2, 2));
}

#[test]
fn annual_match_consumes_the_available_reserve_and_advances_its_due_date() {
    let mut db = native::with_expense_categories();
    db.execute(
        "INSERT INTO ledger_recurringrule
         (name,kind,amount,account_id,category_id,frequency,day_of_month,start_date,end_date,active,notes)
         VALUES ('Seguro anual','expense','4.00',1,1,'yearly',20,'2026-03-20',NULL,1,'')",
        [],
    )
    .unwrap();
    let rule_id = db.last_insert_rowid();
    db.execute(
        "INSERT INTO ledger_savingsobjective
         (name,target_amount,target_date,priority,assigned_amount,recurring_rule_id,archived,
          idempotency_key,create_digest,revision)
         VALUES ('Seguro','4.00','2026-03-20',2,'3.50',?1,0,
          '123e4567-e89b-12d3-a456-426614174000','',0)",
        [rule_id],
    )
    .unwrap();
    let transaction_id = 1;
    native::movement(
        &db,
        transaction_id,
        "expense",
        "4.00",
        "2026-03-20",
        None,
        "Seguro anual",
    );
    db.execute(
        "UPDATE ledger_transaction SET fingerprint='synthetic' WHERE id=?1",
        [transaction_id],
    )
    .unwrap();

    let tx = db.transaction().unwrap();
    match_recurring_occurrence(&tx, transaction_id).unwrap();
    let (occurrence_id, category_id): (i64, Option<i64>) = tx
        .query_row(
            "SELECT recurring_occurrence_id, category_id FROM ledger_transaction WHERE id = ?1",
            [transaction_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    let occurrence: (String, String, i64) = tx
        .query_row(
            "SELECT status, CAST(reserve_consumed_amount AS TEXT), reserve_objective_id
             FROM ledger_recurringoccurrence WHERE id = ?1",
            [occurrence_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    let objective: (String, String, i64) = tx
        .query_row(
            "SELECT CAST(assigned_amount AS TEXT), target_date, revision
             FROM ledger_savingsobjective WHERE recurring_rule_id = ?1",
            [rule_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(category_id, Some(1));
    assert_eq!(occurrence.0, "confirmed");
    assert_eq!(occurrence.1, "3.5");
    assert_eq!(occurrence.2, 1);
    assert_eq!(cents_from_sqlite_text(&occurrence.1).unwrap(), 350);
    assert_eq!(cents_from_sqlite_text(&objective.0).unwrap(), 0);
    assert_eq!(objective.1, "2027-03-20");
    assert_eq!(objective.2, 2);
    tx.commit().unwrap();
}

#[test]
fn refund_creation_and_edit_recheck_the_purchase_after_waiting_for_an_archive() {
    let dir = tempfile::tempdir().unwrap();
    let db = native::with_expense_categories();
    for (id, kind) in [
        (1, "expense"),
        (2, "expense"),
        (3, "income"),
        (4, "expense"),
    ] {
        native::movement(
            &db,
            id,
            kind,
            "10.00",
            "2026-03-10",
            None,
            &format!("Movement {id}"),
        );
    }
    let writer = native::copy_to_file(&db, &dir.path().join("refunds.sqlite3"));
    refunds_after_archive(writer, dir.path());
}

fn refunds_after_archive(mut writer: Connection, media: &Path) {
    use backend_rust::transaction_services::archive_transaction;
    use rusqlite::TransactionBehavior;

    writer.pragma_update(None, "journal_mode", "WAL").unwrap();
    for (expense, edit) in [(1, None), (2, Some(3))] {
        let mut archive = writer
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        assert_eq!(
            archive_transaction(&mut archive, expense).unwrap(),
            [expense]
        );

        let response = native::commit_while_writer_waits(archive, |connection| match edit {
            Some(id) => edit_transaction(
                connection,
                id,
                Ok(&json!({"refund_for": expense})),
                None,
                media,
                None,
            ),
            None => create_transaction_json(
                connection,
                &json!({"kind":"income","amount":"5.00","account":1,"date":"2026-03-11",
                            "description":"Refund","refund_for":expense}),
                media,
                None,
            ),
        })
        .unwrap();
        assert_eq!(response.status, 400);
        assert!(
            response.body["errors"]["refund_for"].is_array(),
            "{}",
            response.body
        );
    }

    let persisted_after_races: (i64, i64, i64) = writer
        .query_row(
            "SELECT COUNT(*), SUM(archived), COUNT(refund_for_id) FROM ledger_transaction",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(persisted_after_races, (4, 2, 0));
    let valid = create_transaction_json(
        &mut writer,
        &json!({"kind":"income","amount":"5.00","account":1,"date":"2026-03-11",
                "description":"Valid refund","refund_for":4}),
        media,
        None,
    )
    .unwrap();
    assert_eq!(valid.status, 201);
    assert_eq!(
        archive_transaction(&mut writer, 4).unwrap_err().to_string(),
        "Archiva primero los reembolsos asociados a este gasto."
    );
    let persisted: (bool, i64) = writer
        .query_row(
            "SELECT expense.archived, refund.refund_for_id FROM ledger_transaction refund
         JOIN ledger_transaction expense ON expense.id=refund.refund_for_id WHERE refund.id=?1",
            [valid.body["transaction"]["id"].as_i64().unwrap()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(persisted, (false, 4));
}

#[test]
fn failed_upload_removes_the_file_and_rolls_back_before_a_successful_retry() {
    let dir = tempfile::tempdir().unwrap();
    let mut db = native::with_expense_categories();
    assert_eq!(upload_after_rollback(&mut db, dir.path()), 201);
}

const RECEIPT: &str = "%PDF-1.7 synthetic";

#[test]
fn receipt_names_limit_unicode_characters_in_the_basename() {
    let dir = tempfile::tempdir().unwrap();
    let mut db = native::with_expense_categories();
    let payload = json!({"kind":"expense","amount":"2.00","account":"1",
        "date":"2026-03-20","description":"Ticket","category":"1"});
    let name = format!("{}.pdf", "ñ".repeat(251));
    let mut file = UploadedAttachment {
        name: format!("folder/x{name}"),
        content_type: "application/pdf".into(),
        bytes: RECEIPT.as_bytes().to_vec(),
    };
    let mut save = |f: &UploadedAttachment| {
        create_transaction(&mut db, &payload, Some(f), dir.path(), None).unwrap()
    };
    assert_eq!(save(&file).status, 400);
    file.name = format!("folder/{name}");
    assert_eq!(save(&file).status, 201);
    let stored: String = db
        .query_row("SELECT original_name FROM ledger_attachment", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(stored, name);
}

fn upload_after_rollback(db: &mut Connection, media: &Path) -> u16 {
    db.execute_batch(
        "CREATE TRIGGER reject_allocations BEFORE INSERT ON ledger_transactionallocation
         BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END;",
    )
    .unwrap();
    let file = UploadedAttachment {
        name: "receipt.pdf".into(),
        content_type: "application/pdf".into(),
        bytes: RECEIPT.as_bytes().to_vec(),
    };
    let mut payload = json!({
        "kind":"expense","amount":"30.03","account":"1","date":"2026-03-20",
        "description":"multipart","category":"","refund_for":"","notes":"","tag_names":"one, two",
        "allocations": json!([
            {"category_id":"1","amount":"10.01"},
            {"category_id":"2","amount":"20.02"}
        ]).to_string(),
    });
    let receipts = || {
        fs::read_dir(media.join("tickets/2026/03"))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    let result = create_transaction(db, &payload, Some(&file), media, None);
    assert_eq!(result, Err(backend_rust::json_body::ErrorPage::Internal));
    let counts = |db: &Connection| {
        db.query_row(
            "SELECT (SELECT COUNT(*) FROM ledger_transaction),
                (SELECT COUNT(*) FROM ledger_attachment),
                (SELECT COUNT(*) FROM ledger_transactionallocation)",
            [],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            },
        )
        .unwrap()
    };
    assert_eq!(counts(db), (0, 0, 0));
    assert!(receipts().is_empty());

    db.execute_batch("DROP TRIGGER reject_allocations;")
        .unwrap();
    payload["description"] = json!("multipart saved");
    let saved = create_transaction(db, &payload, Some(&file), media, None).unwrap();
    assert_eq!(counts(db), (1, 1, 2));
    let receipts = receipts();
    assert_eq!(receipts.len(), 1);
    assert_eq!(fs::read(receipts[0].path()).unwrap(), file.bytes);
    saved.status
}

#[test]
fn guarded_category_changes_fail_atomically_if_the_current_category_changed() {
    let mut db = native::with_expense_categories();
    native::movement(&db, 10, "expense", "12.34", "2025-06-02", Some(1), "Lunch");
    native::movement(&db, 11, "expense", "12.34", "2025-06-02", None, "Coffee");
    let edit = |db: &mut Connection, value: Value| bulk_change_category(db, &value).unwrap().status;
    let current = |db: &Connection, id: i64| {
        db.query_row(
            "SELECT category_id FROM ledger_transaction WHERE id=?1",
            [id],
            |row| row.get::<_, Option<i64>>(0),
        )
        .unwrap()
    };
    assert_eq!(
        edit(
            &mut db,
            json!({"rows":[10,11],"category":2,"expected_category":1})
        ),
        409
    );
    assert_eq!(current(&db, 10), Some(1));
    assert_eq!(current(&db, 11), None);
    assert_eq!(
        edit(
            &mut db,
            json!({"rows":[11],"category":2,"expected_category":null})
        ),
        200
    );
    assert_eq!(
        edit(
            &mut db,
            json!({"rows":[11],"category":1,"expected_category":null})
        ),
        409
    );
    assert_eq!(current(&db, 11), Some(2));
    assert_eq!(
        edit(
            &mut db,
            json!({"rows":[11],"category":1,"expected_category":2})
        ),
        200
    );
    assert_eq!(current(&db, 11), Some(1));
    assert_eq!(edit(&mut db, json!({"rows":[10,11],"category":2})), 200);
    for value in [
        json!({"rows":[10,11],"category":null,"expected_category":2}),
        json!({"rows":[11],"category":null}),
        json!({"rows":[11],"category":null,"expected_category":null}),
        json!({"rows":[11],"expected_category":2}),
    ] {
        assert_eq!(edit(&mut db, value), 400);
    }
    assert_eq!(
        edit(
            &mut db,
            json!({"rows":[11],"category":null,"expected_category":1})
        ),
        409
    );
    assert_eq!(current(&db, 11), Some(2));
    assert_eq!(
        edit(
            &mut db,
            json!({"rows":[11],"category":null,"expected_category":2})
        ),
        200
    );
    assert_eq!(current(&db, 11), None);
    assert_eq!(current(&db, 10), Some(2));
}

#[test]
fn copied_tag_boundaries_survive_json_and_multipart_without_splitting_names() {
    let dir = tempfile::tempdir().unwrap();
    let mut db = native::with_expense_categories();
    let tags = json!(["Comida, casa", "Viaje"]);
    let mut fields = json!({"kind":"expense","amount":"12.00","account":1,"date":"2026-03-11",
        "description":"Compra","tag_names":"Comida, casa, Viaje"});
    for list in [tags.clone(), json!(tags.to_string())] {
        fields["tag_list"] = list;
        let saved = create_transaction_json(&mut db, &fields, dir.path(), None).unwrap();
        assert_eq!(saved.status, 201);
        assert_eq!(saved.body["transaction"]["tags"], tags);
    }
    fields["tag_list"] = json!(["Otra"]);
    assert_eq!(
        create_transaction_json(&mut db, &fields, dir.path(), None)
            .unwrap()
            .status,
        400
    );
}
