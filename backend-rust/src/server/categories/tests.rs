use super::*;
use backend_rust::recurrence_schedule::match_recurring_occurrence;

fn ledger() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let mut db = Connection::open(dir.path().join("catalog.sqlite3")).unwrap();
    ledger_sqlite_migrations::migrate(&mut db).unwrap();
    db.execute_batch(
        "INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
         VALUES (1,'Uno','checking',0,1,'#eee','2026-01-01');
         INSERT INTO ledger_category
           (id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite,parent_id)
         VALUES (1,'Comida','expense','#ccc','',1,0,2,1,NULL),
                (2,'Pan','expense','#eee','',1,0,0,0,1),
                (3,'Ocio','expense','#eee','',1,0,0,0,NULL),
                (4,'Pan','expense','#eee','',1,0,0,0,3),
                (5,'Otros','expense','#eee','',1,0,0,0,NULL);",
    )
    .unwrap();
    (dir, db)
}

fn payment(db: &Connection, category: Option<i64>) {
    db.execute(
        "INSERT INTO ledger_transaction
         (id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,
          updated_at,account_id,allocation_revision,category_id)
         VALUES (1,'expense',30,'2026-01-02','Pan','','manual','a',0,'2026-01-02','2026-01-02',1,0,?1)",
        [category],
    ).unwrap();
}

fn number(db: &Connection, sql: &str) -> i64 {
    db.query_row(sql, [], |row| row.get(0)).unwrap()
}

fn merge_into_five(db: &mut Connection, sources: Value) -> i64 {
    let input = json!({"source_ids":sources, "destination_id":5});
    merge::apply(db, &input, None).unwrap()["operation"]["id"]
        .as_i64()
        .unwrap()
}

fn undo(db: &mut Connection, id: i64) -> Value {
    write(db, |tx| merge::undo(tx, id)).unwrap()["partial"].clone()
}

#[test]
fn unicode_limits_and_creation_kind() {
    let (_dir, mut db) = ledger();
    for (name, icon) in [(41, 8), (80, 30), (81, 31)] {
        let body = json!({"name":"é".repeat(name), "icon":"💡".repeat(icon),
                          "kind":"income","color":"#123456"});
        let created = create(&mut db, &body);
        let edited = edit(&db, 5, body.to_string().as_bytes());
        for result in [created, edited] {
            if name == 81 {
                assert!(
                    matches!(result, Err(Error::Fields(e)) if e.contains_key("name") && e.contains_key("icon"))
                );
            } else {
                assert_eq!(result.unwrap()["category"]["name"], body["name"]);
            }
        }
    }
    let body = json!({"name":"Libros","kind":"transfer","color":"#123456"});
    assert!(
        matches!(create(&mut db, &body), Err(Error::Fields(e)) if e["kind"].to_string().contains("transfer"))
    );
}

#[test]
fn form_kind_and_selection_keep_django_and_canonical_id_semantics() {
    for (value, message) in [
        (Value::Null, REQUIRED),
        (json!(false), "False"),
        (json!(" expense "), " expense "),
    ] {
        let mut errors = Map::new();
        kind_field(&value, &mut errors);
        assert!(errors["kind"].to_string().contains(message));
    }
    assert_eq!(strict_ids(None), Some(vec![]));
    assert_eq!(strict_ids(Some(&Value::Null)), None);
    assert_eq!(strict_ids(Some(&json!([2, "01"]))), None);
    assert_eq!(strict_ids(Some(&json!([2, "2"]))), Some(vec![2, 2]));
}

#[test]
fn patch_preserves_omitted_flags_and_validates_deactivation() {
    let (_dir, db) = ledger();
    let result = edit(&db, 1, br#"{"name":"Casa"}"#).unwrap();
    assert_eq!(result["category"]["is_favorite"], true);
    assert_eq!(result["category"]["sort_order"], 2);
    for order in [json!(""), Value::Null, json!(0)] {
        let body = json!({"is_favorite":false, "sort_order":order});
        let result = edit(&db, 1, body.to_string().as_bytes()).unwrap();
        assert_eq!(result["category"]["sort_order"], 0);
        assert_eq!(result["category"]["is_favorite"], false);
    }
    assert!(matches!(deactivate(&db, 1), Err(Error::Fields(_))));
    assert!(matches!(
        edit(&db, 1, br#"{"active":false}"#),
        Err(Error::Fields(_))
    ));
    deactivate(&db, 2).unwrap();
    let result = edit(&db, 1, br#"{"active":false}"#).unwrap();
    assert_ne!(result["category"]["deactivated_at"], "");
    assert!(matches!(
        edit(&db, 2, br#"{"active":true}"#),
        Err(Error::Fields(_))
    ));
    let result = edit(&db, 1, br#"{"active":true}"#).unwrap();
    assert_eq!(result["category"]["deactivated_at"], "");
}

#[test]
fn sibling_names_can_swap_but_not_collide() {
    let (_dir, mut db) = ledger();
    for (a, b) in [(2, 4), (4, 2)] {
        order(
            &mut db,
            &json!({"order":[{"id":a,"parent_id":3},{"id":b,"parent_id":1}]}),
        )
        .unwrap();
        let before = list(&db).unwrap();
        assert_eq!(category(&db, a).unwrap()["parent_id"], 3);
        assert_eq!(category(&db, b).unwrap()["parent_id"], 1);
        let duplicate = json!({"order":[{"id":a,"parent_id":1}]});
        assert!(matches!(order(&mut db, &duplicate), Err(Error::Fields(_))));
        assert_eq!(list(&db).unwrap(), before);
    }
}

#[test]
fn used_categories_and_both_merge_ends_keep_their_kind() {
    let (_dir, mut db) = ledger();
    let income = br#"{"kind":"income","parent":null}"#;
    payment(&db, Some(2));
    assert!(matches!(edit(&db, 2, income), Err(Error::Fields(_))));
    edit(&db, 4, income).unwrap();
    let operation = merge_into_five(&mut db, json!([2]));
    for id in [2, 5] {
        assert!(matches!(edit(&db, id, income), Err(Error::Fields(_))));
    }
    assert!(matches!(deactivate(&db, 5), Err(Error::Fields(_))));
    assert_eq!(undo(&mut db, operation), false);
    assert_eq!(number(&db, "SELECT category_id FROM ledger_transaction"), 2);
    let operation = merge_into_five(&mut db, json!([2]));
    db.execute(
        "UPDATE ledger_category SET kind='income', parent_id=NULL WHERE id=2",
        [],
    )
    .unwrap();
    assert_eq!(undo(&mut db, operation), true);
    assert_eq!(number(&db, "SELECT category_id FROM ledger_transaction"), 5);
}

#[test]
fn chained_merges_can_be_undone_in_reverse_order() {
    let (_dir, mut db) = ledger();
    payment(&db, Some(2));
    let first = merge_into_five(&mut db, json!([2]));
    let chained = json!({"source_ids":[5],"destination_id":3});
    let last = merge::apply(&mut db, &chained, None).unwrap()["operation"]["id"]
        .as_i64()
        .unwrap();
    let posted = "SELECT category_id FROM ledger_transaction WHERE id=1";
    assert!(matches!(
        write(&mut db, |tx| merge::undo(tx, first)),
        Err(Error::MergedDestination)
    ));
    assert_eq!(number(&db, posted), 3);
    assert_eq!(undo(&mut db, last), false);
    assert_eq!(number(&db, posted), 5);
    assert_eq!(undo(&mut db, first), false);
    assert_eq!(number(&db, posted), 2);
}

#[test]
fn undo_chained_splits_restores_each_position_but_never_overwrites_a_changed_split() {
    for (second, changed) in [(1, false), (3, false), (3, true)] {
        let (_dir, mut db) = ledger();
        payment(&db, None);
        db.execute(
            "INSERT INTO ledger_transactionallocation(transaction_id,category_id,amount,position)
             VALUES (1,2,10,0),(1,?1,20,1)",
            [second],
        )
        .unwrap();
        let first = merge_into_five(&mut db, json!([2]));
        let last = merge::apply(&mut db, &json!({"source_ids":[5],"destination_id":3}), None)
            .unwrap()["operation"]["id"]
            .as_i64()
            .unwrap();
        assert_eq!(undo(&mut db, last), false);
        if changed {
            db.execute_batch("UPDATE ledger_transactionallocation SET amount=CASE position WHEN 0 THEN 7 ELSE 23 END;
                              UPDATE ledger_transaction SET allocation_revision=allocation_revision+1;").unwrap();
        }
        assert_eq!(undo(&mut db, first), changed);
        let rows=db.prepare("SELECT category_id,amount,position FROM ledger_transactionallocation ORDER BY position")
            .unwrap().query_map([],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?)))
            .unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap();
        assert_eq!(
            rows,
            if changed {
                [(5, 7, 0), (second, 23, 1)]
            } else {
                [(2, 10, 0), (second, 20, 1)]
            }
        );
        assert_eq!(
            number(&db, "SELECT allocation_revision FROM ledger_transaction"),
            4
        );
    }
}

#[test]
fn undo_skips_a_collapsed_split_even_if_the_user_returned_to_the_same_category() {
    let (_dir, mut db) = ledger();
    payment(&db, None);
    db.execute_batch(
        "INSERT INTO ledger_transactionallocation(transaction_id,category_id,amount,position)
        VALUES (1,2,10,0),(1,5,20,1);",
    )
    .unwrap();
    let first = merge_into_five(&mut db, json!([2]));
    assert_eq!(
        number(&db, "SELECT COUNT(*) FROM ledger_transactionallocation"),
        0
    );
    db.execute_batch(
        "UPDATE ledger_transaction SET category_id=NULL,allocation_revision=allocation_revision+1;
        INSERT INTO ledger_transactionallocation(transaction_id,category_id,amount,position)
        VALUES (1,5,15,0),(1,3,15,1);
        DELETE FROM ledger_transactionallocation;
        UPDATE ledger_transaction SET category_id=5,allocation_revision=allocation_revision+1;",
    )
    .unwrap();
    assert_eq!(undo(&mut db, first), true);
    assert_eq!(
        number(&db, "SELECT COUNT(*) FROM ledger_transactionallocation"),
        0
    );
    assert_eq!(number(&db, "SELECT category_id FROM ledger_transaction"), 5);
    assert_eq!(
        number(&db, "SELECT allocation_revision FROM ledger_transaction"),
        3
    );
}

#[test]
fn undo_skips_real_split_edits_even_when_a_later_merge_was_undone() {
    let (_dir, mut db) = ledger();
    payment(&db, None);
    db.execute_batch(
        "INSERT INTO ledger_transactionallocation(transaction_id,category_id,amount,position)
        VALUES (1,2,10,0),(1,1,20,1);",
    )
    .unwrap();
    let first = merge_into_five(&mut db, json!([2]));
    db.execute_batch(
        "UPDATE ledger_transactionallocation SET amount=15;
        UPDATE ledger_transaction SET allocation_revision=allocation_revision+1;
        UPDATE ledger_transactionallocation SET amount=CASE position WHEN 0 THEN 10 ELSE 20 END;
        UPDATE ledger_transaction SET allocation_revision=allocation_revision+1;",
    )
    .unwrap();
    let last = merge::apply(&mut db, &json!({"source_ids":[5],"destination_id":3}), None).unwrap()
        ["operation"]["id"]
        .as_i64()
        .unwrap();
    assert_eq!(undo(&mut db, last), false);
    assert_eq!(undo(&mut db, first), true);
    assert_eq!(
        number(
            &db,
            "SELECT category_id FROM ledger_transactionallocation WHERE position=0"
        ),
        5
    );
    assert_eq!(
        number(&db, "SELECT allocation_revision FROM ledger_transaction"),
        5
    );
}

#[test]
fn ignored_merge_writes_roll_back_changes_and_receipts() {
    let (_dir, mut db) = ledger();
    payment(&db, Some(2));
    for operation in [
        "UPDATE ON ledger_transaction",
        "UPDATE ON ledger_category",
        "INSERT ON ledger_categorymergeoperation",
    ] {
        db.execute_batch(&format!(
            "CREATE TEMP TRIGGER omit BEFORE {operation} BEGIN SELECT RAISE(IGNORE); END;"
        ))
        .unwrap();
        let data = json!({"source_ids":[2],"destination_id":5});
        assert!(matches!(
            merge::apply(&mut db, &data, None),
            Err(Error::Storage)
        ));
        assert_eq!(number(&db, "SELECT category_id FROM ledger_transaction"), 2);
        assert_eq!(
            number(&db, "SELECT COUNT(*) FROM ledger_categorymergeoperation"),
            0
        );
        assert_eq!(category(&db, 2).unwrap()["active"], true);
        db.execute_batch("DROP TRIGGER omit").unwrap();
    }
}

#[test]
fn undo_does_not_reactivate_a_child_below_an_inactive_parent() {
    let (_dir, mut db) = ledger();
    payment(&db, Some(2));
    let operation = merge_into_five(&mut db, json!([2]));
    deactivate(&db, 1).unwrap();
    let moved = json!({"order":[{"id":5,"parent_id":1}]});
    assert!(matches!(order(&mut db, &moved), Err(Error::Fields(_))));
    assert_eq!(undo(&mut db, operation), true);
    assert_eq!(category(&db, 2).unwrap()["active"], false);
    assert_eq!(number(&db, "SELECT category_id FROM ledger_transaction"), 5);
}

#[test]
fn reactivation_detaches_the_source_and_allows_rules() {
    let (_dir, mut db) = ledger();
    let operation = merge_into_five(&mut db, json!([2]));
    let result = edit(&db, 2, br#"{"active":true}"#).unwrap();
    assert!(result["category"]["merged_into"].is_null());
    let rule = br#"{"description":"Pan","kind":"expense","category":2,"active":true}"#;
    let id = rules::save(&db, rule, None).unwrap()["rule"]["id"]
        .as_i64()
        .unwrap();
    rules::preview(&db, id, b"").unwrap();
    assert!(
        crate::server::review::rules::applicable_queue_rule(&db, id)
            .unwrap()
            .is_some()
    );
    let next = merge_into_five(&mut db, json!([2]));
    assert_eq!(undo(&mut db, operation), true);
    assert_eq!(category(&db, 2).unwrap()["active"], false);
    assert_eq!(undo(&mut db, next), false);
}

#[test]
fn recurring_payments_follow_the_merge_and_undo_respects_later_edits() {
    let (_dir, mut db) = ledger();
    db.execute_batch(
        "INSERT INTO ledger_recurringrule
           (name,kind,amount,frequency,day_of_month,start_date,active,notes,account_id,category_id)
         VALUES ('Pan','expense',30,'monthly',2,'2026-01-02',1,'',1,2);",
    )
    .unwrap();
    assert!(matches!(
        edit(&db, 2, br#"{"kind":"income","parent":null}"#),
        Err(Error::Fields(_))
    ));
    let input = json!({"source_ids":[2],"destination_id":5,"include_impact_version":true});
    let preview = merge::preview(&db, &input).unwrap();
    assert_eq!(preview["totals"]["rules"], 1);
    db.execute("UPDATE ledger_recurringrule SET notes='edited'", [])
        .unwrap();
    assert_ne!(
        preview["impact_version"],
        merge::preview(&db, &input).unwrap()["impact_version"]
    );
    let operation = merge_into_five(&mut db, json!([2]));
    payment(&db, None);
    let inherited = write(&mut db, |tx| match_recurring_occurrence(tx, 1)).unwrap();
    assert_eq!(inherited, Some(5));
    assert_eq!(undo(&mut db, operation), false);
    assert_eq!(
        number(&db, "SELECT category_id FROM ledger_recurringrule"),
        2
    );
    assert_eq!(number(&db, "SELECT category_id FROM ledger_transaction"), 5);
    let operation = merge_into_five(&mut db, json!([2]));
    db.execute("UPDATE ledger_recurringrule SET amount=40", [])
        .unwrap();
    assert_eq!(undo(&mut db, operation), true);
    assert_eq!(
        number(&db, "SELECT category_id FROM ledger_recurringrule"),
        5
    );
}

#[test]
fn split_totals_count_movements_once_and_undo_restores_positions() {
    let (_dir, mut db) = ledger();
    payment(&db, None);
    db.execute_batch(
        "INSERT INTO ledger_transactionallocation(transaction_id,category_id,amount,position)
         VALUES (1,2,9.99,2),(1,4,10,5),(1,2,0.01,6),(1,NULL,5,8),(1,5,5,10);",
    )
    .unwrap();
    let read = |db: &Connection| {
        db.prepare("SELECT category_id,CAST(amount AS TEXT),position FROM ledger_transactionallocation ORDER BY position")
            .unwrap()
            .query_map([], |r| Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, SqlCents>(1)?.0, r.get::<_, i64>(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
    };
    let original = read(&db);
    assert!(matches!(
        edit(&db, 2, br#"{"kind":"income","parent":null}"#),
        Err(Error::Fields(_))
    ));
    let input = json!({"source_ids":[2,4],"destination_id":5});
    let preview = merge::preview(&db, &input).unwrap();
    assert_eq!(preview["totals"]["transactions"], 1);
    for source in preview["sources"].as_array().unwrap() {
        assert_eq!(source["transactions"], 1);
        assert_eq!(source["transaction_total"], 10.0);
    }
    let operation = merge_into_five(&mut db, json!([2]));
    assert_eq!(
        read(&db),
        [(Some(5), 1500, 0), (Some(4), 1000, 1), (None, 500, 2)]
    );
    assert_eq!(undo(&mut db, operation), false);
    assert_eq!(read(&db), original);
    let operation = merge_into_five(&mut db, json!([2, 4]));
    assert_eq!(read(&db), [(Some(5), 2500, 0), (None, 500, 1)]);
    assert_eq!(undo(&mut db, operation), false);
    assert_eq!(read(&db), original);
}

#[test]
fn active_paths_guard_creation_rename_reactivation_and_moves_even_with_legacy_duplicates() {
    let (_dir, mut db) = ledger();
    ledger_sqlite_migrations::drop_native_indexes(&mut db).unwrap();
    db.execute("UPDATE ledger_category SET name=' COMIDA ' WHERE id=5", [])
        .unwrap();
    let groups = duplicates(&db).unwrap()["groups"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(groups.len(), 1);
    assert_eq!(
        (groups[0][0]["id"].as_i64(), groups[0][1]["id"].as_i64()),
        (Some(1), Some(5))
    );
    edit(&db, 5, br##"{"color":"#000000"}"##).unwrap();
    for name in ["  comida ", " \t "] {
        assert!(matches!(
            create(
                &mut db,
                &json!({"kind":"expense","name":name,"color":"#008888","active":true})
            ),
            Err(Error::Fields(_))
        ));
    }
    assert!(matches!(
        edit(&db, 3, br#"{"name":"comida"}"#),
        Err(Error::Fields(_))
    ));
    deactivate(&db, 5).unwrap();
    assert!(
        duplicates(&db).unwrap()["groups"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(matches!(
        edit(&db, 5, br#"{"active":true}"#),
        Err(Error::Fields(_))
    ));
    db.execute("UPDATE ledger_category SET name='PaN' WHERE id=4", [])
        .unwrap();
    assert!(matches!(
        order(&mut db, &json!({"order":[{"id":4,"parent_id":1}]})),
        Err(Error::Fields(_))
    ));
    assert_eq!(category(&db, 4).unwrap()["parent_id"], 3);
}

#[test]
fn undo_keeps_the_receipt_and_financial_links_until_the_new_occupant_moves() {
    let (_dir, mut db) = ledger();
    db.execute("UPDATE ledger_category SET active=0 WHERE id=4", [])
        .unwrap();
    payment(&db, Some(3));
    let op = merge_into_five(&mut db, json!([3]));
    let other = create(
        &mut db,
        &json!({"kind":"expense","name":"OCIO","color":"#00ffff","active":true}),
    )
    .unwrap()["category"]["id"]
        .as_i64()
        .unwrap();
    assert!(matches!(
        write(&mut db, |tx| merge::undo(tx, op)),
        Err(Error::PathOccupied)
    ));
    assert_eq!(number(&db, "SELECT category_id FROM ledger_transaction"), 5);
    edit(&db, other, br#"{"name":"Viajes"}"#).unwrap();
    assert_eq!(undo(&mut db, op), false);
    assert_eq!(number(&db, "SELECT category_id FROM ledger_transaction"), 3);
}

#[test]
fn legacy_paths_hidden_by_a_merge_can_be_restored_after_a_restart() {
    let (dir, mut db) = ledger();
    ledger_sqlite_migrations::drop_native_indexes(&mut db).unwrap();
    db.execute_batch("UPDATE ledger_category SET active=0 WHERE id=4;
        INSERT INTO ledger_category(id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
        VALUES(6,'OCIO','expense','#ccc','',1,0,3,0);").unwrap();
    payment(&db, Some(3));
    let op = merge_into_five(&mut db, json!([3]));
    drop(db);
    let mut db = Connection::open(dir.path().join("catalog.sqlite3")).unwrap();
    ledger_sqlite_migrations::migrate(&mut db).unwrap();
    assert_eq!(undo(&mut db, op), false);
    assert_eq!(number(&db, "SELECT category_id FROM ledger_transaction"), 3);
    assert_eq!(
        cents_storage::category::matches(&db, "expense", None, "ocio")
            .unwrap()
            .active,
        [3, 6]
    );
}

#[test]
fn old_merge_without_peer_history_cannot_overwrite_a_reused_category_path() {
    let (_dir, mut db) = ledger();
    ledger_sqlite_migrations::drop_native_indexes(&mut db).unwrap();
    db.execute("UPDATE ledger_category SET active=0 WHERE id=4", [])
        .unwrap();
    payment(&db, Some(3));
    let op = merge_into_five(&mut db, json!([3]));
    db.execute("UPDATE ledger_categorymergeoperation SET snapshot=json_remove(snapshot,'$.categories[0].active_peers') WHERE id=?1",[op]).unwrap();
    db.execute("UPDATE ledger_category SET name='OCIO' WHERE id=1", [])
        .unwrap();
    assert!(matches!(
        write(&mut db, |tx| merge::undo(tx, op)),
        Err(Error::PathOccupied)
    ));
    assert_eq!(number(&db, "SELECT category_id FROM ledger_transaction"), 5);
    db.execute("UPDATE ledger_category SET name='Comida' WHERE id=1", [])
        .unwrap();
    assert_eq!(undo(&mut db, op), false);
    assert_eq!(number(&db, "SELECT category_id FROM ledger_transaction"), 3);
}
