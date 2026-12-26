use super::*;
use backend_rust::transaction_services::{
    TransferInput, create_transfer, reopen_imported_transaction,
};

fn ledger() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let mut db = Connection::open(dir.path().join("bank.sqlite3")).unwrap();
    ledger_sqlite_migrations::migrate(&mut db).unwrap();
    db.execute_batch(
        "INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
         VALUES (1,'Uno','checking',0,1,'#eee','2024-02-01'),(2,'Dos','checking',0,1,'#eee','2024-02-01');
         INSERT INTO ledger_bankconnection
         (id,bank_name,bank_country,session_id,status,last_error,created_at,sync_status)
         VALUES (1,'Prueba','ES','synthetic','active','','2024-02-01','');
         INSERT INTO ledger_bankaccount
         (id,remote_uid,display_name,currency,account_id,connection_id,
          remote_balance_currency,remote_balance_type,identification_hash,verified_daily_closes)
         VALUES (11,'a','A','EUR',1,1,'EUR','','a','[]'),(12,'b','B','EUR',2,1,'EUR','','b','[]');
         INSERT INTO ledger_banktransaction
         (id,remote_id,booking_date,description,amount,kind,currency,fingerprint,
          possible_duplicate,possible_transfer,status,raw_summary,created_at,bank_account_id,
          balance_after_currency,balance_after_conflicted)
         VALUES
         (1,'o','2024-02-29','Salida',3.13,'expense','EUR','o',0,0,'pending','{}','2024-02-29',11,'',0),
         (2,'i','2024-03-01','Entrada',3.03,'income','EUR','i',0,0,'pending','{}','2024-03-01',12,'',0);
         INSERT INTO ledger_category(id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
         VALUES (1,'A','expense','#ccc','',1,0,1,0),(2,'B','expense','#ccc','',1,0,2,0),
                (3,'C','income','#ccc','',1,0,3,0);"
    ).unwrap();
    (dir, db)
}

fn count(db: &Connection, sql: &str) -> i64 {
    db.query_row(sql, [], |row| row.get(0)).unwrap()
}

fn bulk(db: &mut Connection, data: Value) -> Result<Value, Error> {
    bulk_action(db, data.as_object().unwrap())
}

#[test]
fn explicit_selection_is_strict_and_keeps_bank_order() {
    let (_dir, mut db) = ledger();
    for rows in [
        json!([2, "2"]),
        json!([null]),
        json!([""]),
        json!([]),
        json!((1..=501).collect::<Vec<_>>()),
    ] {
        assert!(matches!(
            bulk(&mut db, json!({"action":"import_safe","rows":rows})),
            Err(Error::Invalid(_))
        ));
    }
    for value in [
        json!(true),
        json!(0),
        json!("01"),
        json!("+1"),
        json!(" 1"),
        json!("9223372036854775808"),
    ] {
        assert!(matches!(
            parse_optional_id(Some(&value), "bad"),
            Err(Error::Invalid(_))
        ));
    }
    assert!(
        bulk(
            &mut db,
            json!({"action":"skip","rows":[1],"categories":{"01":2}})
        )
        .is_err()
    );
    assert!(matches!(
        link(&mut db, 1, json!(""), false),
        Err(Error::Transfer {
            code: "transfer_entry_invalid",
            ..
        })
    ));
    assert!(matches!(
        link(&mut db, 1, json!("01"), false),
        Err(Error::Invalid(_))
    ));
    let safe = bulk(&mut db, json!({"action":"import_safe","rows":[99,2,1]})).unwrap();
    assert_eq!(safe["failed"], json!([1, 2, 99]));
    let limit = bulk(
        &mut db,
        json!({"action":"import_safe","rows":(1..=500).collect::<Vec<_>>()}),
    )
    .unwrap();
    assert_eq!(limit["failed"].as_array().unwrap().len(), 500);
    assert_eq!(
        bulk(&mut db, json!({"action":"import_safe"})).unwrap()["failed"],
        json!([1, 2])
    );
    assert_eq!(
        bulk(&mut db, json!({"action":"skip","rows":[1,2]})).unwrap()["removed"],
        json!([2, 1])
    );
}

#[test]
fn confirm_falls_back_to_predictions_but_force_does_not() {
    for categories in [
        json!({}),
        json!({"2":null}),
        json!({"2":""}),
        json!({"2":"3"}),
    ] {
        let (_dir, mut db) = ledger();
        db.execute_batch("INSERT INTO ledger_categoryprediction
            (model_name,confidence,reason,status,created_at,updated_at,bank_transaction_id,category_id)
            VALUES ('model',0.8,'','suggested','2024-03-01','2024-03-01',2,3),
                   ('model',0.8,'','suggested','2024-03-01','2024-03-01',1,2)").unwrap();
        let reply = bulk(
            &mut db,
            json!({"action":"confirm","rows":[2],"categories":categories}),
        )
        .unwrap();
        assert_eq!(reply["removed"], json!([2]));
        bulk(&mut db, json!({"action":"force","rows":[1]})).unwrap();
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM ledger_transaction WHERE category_id=3 OR (kind='expense' AND category_id IS NULL)"
            ),
            2
        );
    }
}

#[test]
fn only_active_categories_can_be_assigned_or_remembered() {
    let (_dir, mut db) = ledger();
    let input = json!({"category":2,"remember_category":true});
    let confirm = |db: &mut Connection| apply(db, 1, "confirm", input.as_object().unwrap());
    db.execute_batch("UPDATE ledger_category SET active=0 WHERE id=2")
        .unwrap();
    for bad in [json!(null), json!(0), json!("false")] {
        let payload = json!({"category":2,"remember_category":bad});
        assert!(
            matches!(apply(&mut db,1,"confirm",payload.as_object().unwrap()),Err(Error::Invalid(message)) if message.contains("recordar"))
        );
    }
    assert!(matches!(confirm(&mut db), Err(Error::Invalid(_))));
    for id in [3, 99] {
        let data = json!({"action":"confirm","rows":[1],"categories":{"1":id}});
        assert_eq!(bulk(&mut db, data).unwrap()["failed"], json!([1]));
    }
    let empty = Connection::open_in_memory().unwrap();
    assert!(matches!(
        validate_category(&empty, 2, "expense", None),
        Err(Error::Storage(_))
    ));
    let reply = bulk(
        &mut db,
        json!({"action":"confirm","rows":[1,2],"categories":{"1":2,"2":3}}),
    )
    .unwrap();
    assert_eq!(reply["failed"], json!([1]));
    assert_eq!(reply["removed"], json!([2]));
    db.execute_batch(
        "UPDATE ledger_category SET active=1 WHERE id=2;
        CREATE TEMP TRIGGER deactivate AFTER UPDATE OF status ON ledger_banktransaction
        BEGIN UPDATE ledger_category SET active=0 WHERE id=2; END;",
    )
    .unwrap();
    for _ in 0..2 {
        assert_eq!(confirm(&mut db).unwrap()["warning_code"], "rule_failed");
    }
    assert_eq!(count(&db, "SELECT count(*) FROM ledger_categoryrule"), 0);
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM ledger_transaction WHERE category_id=2"
        ),
        1
    );
    reopen_imported_transaction(&mut db, 2).unwrap();
    assert_eq!(confirm(&mut db).unwrap()["removed"], json!([1]));
    db.execute_batch("UPDATE ledger_category SET active=1 WHERE id=2")
        .unwrap();
    let ignore = json!({"category":2,"remember_category":false});
    apply(&mut db, 1, "confirm", ignore.as_object().unwrap()).unwrap();
    assert_eq!(count(&db, "SELECT count(*) FROM ledger_categoryrule"), 0);
    assert_eq!(confirm(&mut db).unwrap()["warning"], "");
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM ledger_categoryrule WHERE category_id=2"
        ),
        1
    );
}

#[test]
fn split_restore_preserves_an_edited_description_and_rejects_amount_drift() {
    let (dir, mut db) = ledger();
    apply(&mut db, 1, "confirm", &Map::new()).unwrap();
    for changes in [
        json!({"expected_allocation_revision":0,"allocations":[{"category_id":1,"amount":"2.00"},{"category_id":2,"amount":"1.13"}]}),
        json!({"description":"Editado"}),
    ] {
        let edit = backend_rust::transaction_api::edit_transaction(
            &mut db,
            1,
            Ok(&changes),
            None,
            dir.path(),
            None,
        )
        .unwrap();
        assert_eq!(edit.status, 200, "{}", edit.body);
        reopen_imported_transaction(&mut db, 1).unwrap();
        let preview = collection(&db, true).unwrap();
        assert_eq!(
            preview["rows"][1]["description"],
            changes["description"].as_str().unwrap_or("Salida")
        );
        db.execute_batch("UPDATE ledger_banktransaction SET amount=4 WHERE id=1")
            .unwrap();
        assert!(matches!(
            apply(&mut db, 1, "force", &Map::new()),
            Err(Error::Conflict(_))
        ));
        db.execute_batch("UPDATE ledger_banktransaction SET amount=3.13 WHERE id=1")
            .unwrap();
        apply(&mut db, 1, "confirm", &Map::new()).unwrap();
    }
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM ledger_banktransaction WHERE id=1 AND description='Salida'"
        ),
        1
    );
    assert_eq!(count(&db,"SELECT count(*) FROM ledger_transactionallocation a JOIN ledger_transaction t
        ON t.id=a.transaction_id WHERE t.id=1 AND t.archived=0 AND t.description='Editado' AND t.category_id IS NULL"),2);
}

#[test]
fn legacy_zero_year_entries_can_only_be_skipped() {
    let (_dir, mut db) = ledger();
    db.execute_batch("UPDATE ledger_banktransaction SET booking_date=CASE id WHEN 1 THEN '2026-02-29' ELSE '2026-03-01' END").unwrap();
    assert!(transfer_candidates(&db, 2).unwrap().is_empty());
    db.execute_batch("UPDATE ledger_banktransaction SET booking_date=CASE id WHEN 1 THEN '0000-01-01' ELSE '0001-01-01' END").unwrap();
    assert!(matches!(
        apply(&mut db, 1, "force", &Map::new()),
        Err(Error::Transfer {
            code: "transfer_entry_invalid",
            ..
        })
    ));
    apply(&mut db, 1, "skip", &Map::new()).unwrap();
    apply(&mut db, 2, "force", &Map::new()).unwrap();
}

fn link(db: &mut Connection, id: i64, other: Value, fee: bool) -> Result<Value, Error> {
    let input = json!({"candidate_type":"bank_row","candidate_id":other,"confirm_fee":fee});
    apply(db, id, "transfer", input.as_object().unwrap())
}

#[test]
fn both_accounts_must_still_be_active_when_creating_a_pair() {
    let (_dir, mut db) = ledger();
    for id in [1, 2] {
        let options = transfer_candidates(&db, id).unwrap();
        assert_eq!(
            options[0]["outgoing"]["account"],
            json!({"id":1,"name":"Uno"})
        );
        assert_eq!(
            options[0]["incoming"]["account"],
            json!({"id":2,"name":"Dos"})
        );
        assert_eq!(options[0]["fee_amount"], 0.10);
        assert_eq!(options[0]["days_apart"], 1);
    }
    db.execute_batch("UPDATE ledger_account SET active=0 WHERE id=2")
        .unwrap();
    for id in [1, 2] {
        assert!(transfer_candidates(&db, id).unwrap().is_empty());
        assert!(matches!(
            link(&mut db, id, json!(3 - id), true),
            Err(Error::Transfer {
                status: 409,
                code: "transfer_unavailable",
                ..
            })
        ));
    }
    assert_eq!(count(&db, "SELECT count(*) FROM ledger_transaction"), 0);
    db.execute_batch("UPDATE ledger_account SET active=1 WHERE id=2")
        .unwrap();
    assert_eq!(
        link(&mut db, 1, json!(2), true).unwrap()["removed"],
        json!([1, 2])
    );
    db.execute_batch("UPDATE ledger_account SET active=0 WHERE id=2")
        .unwrap();
    assert_eq!(
        link(&mut db, 2, json!(1), true).unwrap()["removed"],
        json!([2, 1])
    );
    assert_eq!(count(&db, "SELECT count(*) FROM ledger_transaction"), 3);
    assert!(matches!(
        transfer_candidates(&db, 1),
        Err(Error::Transfer {
            code: "transfer_unavailable",
            ..
        })
    ));
}

#[test]
fn preview_keeps_the_last_week_and_only_emits_linkable_group_ids() {
    let (_dir, mut db) = ledger();
    db.execute_batch("UPDATE ledger_banktransaction SET booking_date='9999-12-31'")
        .unwrap();
    let (_, _, group) = create_transfer(
        &mut db,
        TransferInput {
            source_account: 1,
            target_account: 2,
            amount_cents: 303,
            date: "9999-12-31",
            target_date: None,
            description: "Manual",
            notes: "",
            source: "manual",
        },
    )
    .unwrap();
    let options = transfer_candidates(&db, 1).unwrap();
    assert_eq!(options.len(), 2);
    assert_eq!(options[1]["candidate_id"], group);
    let select = json!({"candidate_type":"transfer_group","candidate_id":group});
    assert!(matches!(
        apply(&mut db, 1, "transfer", select.as_object().unwrap()),
        Err(Error::Transfer {
            code: "transfer_confirm_fee",
            ..
        })
    ));
    db.execute_batch("UPDATE ledger_transaction SET date='9999-12-23'")
        .unwrap();
    let result = apply(&mut db, 1, "transfer", select.as_object().unwrap());
    assert!(matches!(
        result,
        Err(Error::Transfer {
            status: 409,
            code: "transfer_date_changed",
            ..
        })
    ));
    db.execute_batch("UPDATE ledger_transaction SET transfer_group='abc',date='9999-12-31'")
        .unwrap();
    let options = transfer_candidates(&db, 1).unwrap();
    assert_eq!(options.len(), 1);
    assert_eq!(options[0]["candidate_type"], "bank_row");
    for (date, code, size) in [
        ("9999-12-24", "transfer_confirm_fee", 1),
        ("9999-12-23", "transfer_dates", 0),
    ] {
        db.execute(
            "UPDATE ledger_banktransaction SET booking_date=?1 WHERE id=2",
            [date],
        )
        .unwrap();
        for id in [1, 2] {
            assert_eq!(transfer_candidates(&db, id).unwrap().len(), size);
            assert!(
                matches!(link(&mut db,id,json!(3-id),false),Err(Error::Transfer{code:actual,..}) if actual==code)
            );
        }
    }
}
