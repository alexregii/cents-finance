use super::{Connection, ListQuery, id, operator};
use operator::{
    Form, SaveResult,
    bulk::{self, BulkResult, BulkSelection},
};

fn ledger() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    cents_storage::category::register(&c).unwrap();
    let schema: serde_json::Value = serde_json::from_str(include_str!(
        "../../migrations/django-5.2.15-latest-schema.json"
    ))
    .unwrap();
    for section in ["tables", "indexes"] {
        for entry in schema[section].as_array().unwrap() {
            c.execute_batch(entry[1].as_str().unwrap()).unwrap();
        }
    }
    c.execute_batch("
        INSERT INTO auth_user VALUES (2,'!',NULL,1,'root','','',1,1,'2026-03-01','');
        INSERT INTO ledger_account VALUES (1,'A','checking',0,1,'#000000','2026-03-01'),
                                          (2,'B','checking',0,1,'#000000','2026-03-01');
        INSERT INTO ledger_category (name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
        VALUES ('A','expense','#000000','',1,0,0,0),('B','expense','#000000','',1,0,0,0);
    ").unwrap();
    c
}

fn form(values: &[(&str, &str)]) -> Form {
    values
        .iter()
        .map(|(key, value)| (key.to_string(), vec![value.to_string()]))
        .collect()
}

fn save(c: &mut Connection, model: &str, record: Option<i64>, data: &Form) -> SaveResult {
    operator::save(c, &id(2), ("ledger", model), record, data, None).unwrap()
}

fn saved(result: SaveResult) -> i64 {
    match result {
        SaveResult::Saved { id, .. } => id,
        SaveResult::Form(page) => panic!("{page}"),
    }
}

fn rejected(result: SaveResult, message: &str) {
    assert!(
        matches!(result, SaveResult::Form(page) if page.contains(message)),
        "{message}"
    );
}

fn movement() -> Form {
    form(&[
        ("account", "1"),
        ("kind", "expense"),
        ("amount", "10"),
        ("date", "2026-03-15"),
        ("initial-date", "2026-03-15"),
        ("description", "Compra"),
        ("source", "manual"),
        ("allocation_revision", "0"),
    ])
}

#[test]
fn budget_uniqueness_uses_the_stored_month() {
    let mut c = ledger();
    let mut data = form(&[("month", "2026-03-01"), ("category", "1"), ("limit", "100")]);
    let record = saved(save(&mut c, "budget", None, &data));
    data.insert("limit".into(), vec!["200".into()]);
    for day in ["2026-03-01", "2026-03-15"] {
        data.insert("month".into(), vec![day.into()]);
        rejected(save(&mut c, "budget", None, &data), "ya existe");
    }
    assert_eq!(
        c.query_row("SELECT \"limit\" FROM ledger_budget", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        100
    );
    saved(save(&mut c, "budget", Some(record), &data));
    assert_eq!(
        c.query_row("SELECT month FROM ledger_budget", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "2026-03-01"
    );
}

#[test]
fn a_category_with_children_can_be_renamed_but_not_moved_or_retyped() {
    let mut c = ledger();
    c.execute_batch("INSERT INTO ledger_category(name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite,parent_id)
        VALUES ('Hija','expense','#000000','',1,0,0,0,1);").unwrap();
    let add = operator::form(&c, &id(2), ("ledger", "category"), None).unwrap();
    assert!(add.contains(r#"name="active" type="checkbox" checked"#));
    assert!(add.contains(r#"name="sort_order" value="0""#));
    for field in ["is_favorite", "exclude_from_analytics"] {
        assert!(add.contains(&format!(r#"name="{field}" type="checkbox">"#)));
    }
    let mut data = form(&[
        ("name", "Renombrada"),
        ("kind", "expense"),
        ("color", "#000000"),
        ("sort_order", "0"),
        ("active", "on"),
        ("is_favorite", "on"),
    ]);
    for (field, value) in [("parent", "2"), ("kind", "income")] {
        let mut invalid = data.clone();
        invalid.insert(field.into(), vec![value.into()]);
        rejected(
            save(&mut c, "category", Some(1), &invalid),
            "mueve primero las subcategorías",
        );
    }
    saved(save(&mut c, "category", Some(1), &data));
    let edit = operator::form(&c, &id(2), ("ledger", "category"), Some(1)).unwrap();
    assert!(
        edit.contains("Renombrada")
            && edit.contains(r#"name="is_favorite" type="checkbox" checked"#)
    );
    c.execute("UPDATE ledger_category SET parent_id=NULL WHERE id=3", [])
        .unwrap();
    data.insert("parent".into(), vec!["2".into()]);
    saved(save(&mut c, "category", Some(1), &data));
}

#[test]
fn bank_json_distinguishes_omission_from_clearing() {
    let mut c = ledger();
    c.execute_batch("INSERT INTO ledger_bankconnection (bank_name,bank_country,session_id,status,last_error,created_at,sync_status)
        VALUES ('Banco','ES','demo','active','','2026-03-01','idle');").unwrap();
    let account = form(&[
        ("connection", "1"),
        ("account", "1"),
        ("remote_uid", "demo"),
        ("display_name", "A"),
        ("currency", "EUR"),
    ]);
    let payment = form(&[
        ("bank_account", "1"),
        ("remote_id", "p"),
        ("booking_date", "2026-03-15"),
        ("description", "Compra"),
        ("amount", "10"),
        ("kind", "expense"),
        ("currency", "EUR"),
        ("fingerprint", "demo"),
        ("status", "pending"),
    ]);
    for (model, field, mut data) in [
        ("bankaccount", "verified_daily_closes", account),
        ("banktransaction", "raw_summary", payment),
    ] {
        let original = r#"{"demo":1}"#;
        data.insert(field.into(), vec![original.into()]);
        let record = saved(save(&mut c, model, None, &data));
        let sql = format!("SELECT {field} FROM ledger_{model} WHERE id=?1");
        for (input, expected) in [
            (None, original),
            (Some(""), "{}"),
            (Some(original), original),
            (Some("null"), "{}"),
            (Some("{}"), "{}"),
        ] {
            data.remove(field);
            if let Some(value) = input {
                data.insert(field.into(), vec![value.into()]);
            }
            saved(save(&mut c, model, Some(record), &data));
            assert_eq!(
                c.query_row(&sql, [record], |r| r.get::<_, String>(0))
                    .unwrap(),
                expected
            );
        }
    }
}

fn blocked_deletions(c: &mut Connection, linked: i64) {
    let model = ("ledger", "transaction");
    let ordinary = saved(save(c, "transaction", None, &movement()));
    assert!(
        matches!(operator::delete(c,&id(2),model,linked).unwrap(), operator::DeleteResult::Form(page) if page.contains("No se puede eliminar"))
    );
    let selection = BulkSelection {
        ids: [ordinary, linked].into(),
        across: false,
        confirmed: true,
    };
    assert!(
        matches!(bulk::delete(c,&id(2),model,&ListQuery::default(),&selection).unwrap(), BulkResult::Form(page) if page.contains("No se puede eliminar"))
    );
    assert!(matches!(
        operator::delete(c, &id(2), model, ordinary).unwrap(),
        operator::DeleteResult::Deleted { .. }
    ));
}

#[test]
fn transfers_are_not_created_edited_or_deleted_one_leg_at_a_time() {
    let mut c = ledger();
    let mut data = movement();
    let group = "a".repeat(32);
    data.insert("kind".into(), vec!["transfer_out".into()]);
    for key in ["", &group] {
        data.insert("transfer_group".into(), vec![key.into()]);
        rejected(
            save(&mut c, "transaction", None, &data),
            "entre las dos cuentas",
        );
    }
    for (account, kind) in [(1, "transfer_out"), (2, "transfer_in")] {
        c.execute("INSERT INTO ledger_transaction(kind,amount,date,description,notes,source,transfer_group,fingerprint,archived,created_at,updated_at,account_id,allocation_revision)
           VALUES (?1,10,'2026-03-15','Compra','','manual',?2,'',0,'2026-03-15','2026-03-15',?3,0)",rusqlite::params![kind,group,account]).unwrap();
    }
    data.insert("amount".into(), vec!["9".into()]);
    rejected(
        save(&mut c, "transaction", Some(1), &data),
        "traspasos enlazados",
    );
    data.remove("transfer_group");
    data.insert("kind".into(), vec!["expense".into()]);
    rejected(
        save(&mut c, "transaction", Some(1), &data),
        "traspasos enlazados",
    );
    blocked_deletions(&mut c, 1);
    assert_eq!(
        c.query_row(
            "SELECT count(*) FROM ledger_transaction WHERE amount=10 AND transfer_group=?1",
            [group],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        2
    );
    c.execute("UPDATE ledger_transaction SET transfer_group=NULL", [])
        .unwrap();
    let legacy = operator::form(&c, &id(2), ("ledger", "transaction"), Some(1)).unwrap();
    assert!(legacy.contains(r#"value="transfer_out" selected"#));
}

#[test]
fn allocated_amount_kind_category_and_revision_are_preserved_on_note_edits() {
    let mut c = ledger();
    let mut data = movement();
    data.insert("allocation_revision".into(), vec!["1".into()]);
    let record = saved(save(&mut c, "transaction", None, &data));
    c.execute(
        "INSERT INTO ledger_transactionallocation(amount,position,category_id,transaction_id)
        VALUES (6,0,1,?1),(4,1,2,?1)",
        [record],
    )
    .unwrap();
    for (key, value) in [
        ("amount", "12"),
        ("kind", "income"),
        ("category", "1"),
        ("allocation_revision", "0"),
    ] {
        let mut edited = data.clone();
        edited.insert(key.into(), vec![value.into()]);
        rejected(
            save(&mut c, "transaction", Some(record), &edited),
            "sus partidas",
        );
    }
    data.insert("notes".into(), vec!["Nota".into()]);
    saved(save(&mut c, "transaction", Some(record), &data));
    assert!(c.query_row("SELECT amount=(SELECT SUM(amount) FROM ledger_transactionallocation) AND allocation_revision=1 AND notes='Nota'
        FROM ledger_transaction WHERE id=?1",[record],|r|r.get::<_,bool>(0)).unwrap());
}

#[test]
fn category_kind_cannot_change_while_a_budget_or_payment_uses_it() {
    let mut c = ledger();
    let data = form(&[
        ("name", "Nueva"),
        ("kind", "income"),
        ("sort_order", "0"),
        ("color", "#000000"),
    ]);
    let budget = saved(save(
        &mut c,
        "budget",
        None,
        &form(&[("month", "2026-03-01"), ("category", "1"), ("limit", "100")]),
    ));
    rejected(save(&mut c, "category", Some(1), &data), "los registros");
    c.execute("DELETE FROM ledger_budget WHERE id=?1", [budget])
        .unwrap();
    let mut payment = movement();
    payment.insert("category".into(), vec!["1".into()]);
    saved(save(&mut c, "transaction", None, &payment));
    rejected(save(&mut c, "category", Some(1), &data), "los registros");
    saved(save(&mut c, "category", Some(2), &data));
    assert!(c.query_row("SELECT a.kind='expense' AND b.kind='income' FROM ledger_category a,ledger_category b WHERE a.id=1 AND b.id=2",[],|row|row.get::<_,bool>(0)).unwrap());
}

#[test]
fn recurring_payment_cannot_lose_its_occurrence_or_leave_its_reserve_consumed() {
    let mut c = ledger();
    let mut data = movement();
    let record = saved(save(&mut c, "transaction", None, &data));
    c.execute_batch("INSERT INTO ledger_recurringrule VALUES (1,'Pago','expense',10,'yearly',15,'2026-03-15',NULL,1,'',1,1);
        INSERT INTO ledger_savingsobjective VALUES (1,'Reserva',100,'2026-03-15',1,20.25,0,'demo',1,'',1);
        INSERT INTO ledger_recurringoccurrence VALUES (1,'2026-03-15',10,'confirmed','2026-03-15',1,5,1);
        UPDATE ledger_transaction SET recurring_occurrence_id=1;").unwrap();
    rejected(
        save(&mut c, "transaction", Some(record), &data),
        "el pago recurrente",
    );
    data.insert("recurring_occurrence".into(), vec!["1".into()]);
    data.insert("archived".into(), vec!["on".into()]);
    rejected(
        save(&mut c, "transaction", Some(record), &data),
        "el pago recurrente",
    );
    data.remove("archived");
    data.insert("notes".into(), vec!["Nota".into()]);
    saved(save(&mut c, "transaction", Some(record), &data));
    blocked_deletions(&mut c, record);
    let mut rule = form(&[
        ("name", "Pago"),
        ("kind", "expense"),
        ("account", "1"),
        ("category", "1"),
        ("amount", "10"),
        ("frequency", "yearly"),
        ("day_of_month", "15"),
        ("start_date", "2026-03-15"),
        ("active", "on"),
    ]);
    saved(save(&mut c, "recurringrule", Some(1), &rule));
    rule.insert("amount".into(), vec!["42.00".into()]);
    rejected(
        save(&mut c, "recurringrule", Some(1), &rule),
        "el pago recurrente",
    );
    assert_eq!(
        c.query_row(
            "SELECT amount FROM ledger_recurringrule WHERE id=1",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        10
    );
    rule.insert("name".into(), vec!["Otra".into()]);
    let unlinked = saved(save(&mut c, "recurringrule", None, &rule));
    rule.insert("amount".into(), vec!["44.00".into()]);
    saved(save(&mut c, "recurringrule", Some(unlinked), &rule));
    let occurrence = form(&[
        ("rule", "1"),
        ("due_date", "2026-03-15"),
        ("amount", "10"),
        ("status", "confirmed"),
        ("reserve_consumed_amount", "5"),
        ("reserve_objective", "1"),
    ]);
    saved(save(&mut c, "recurringoccurrence", Some(1), &occurrence));
    for (field, value) in [
        ("status", "pending"),
        ("reserve_consumed_amount", "0"),
        ("amount", "12"),
        ("due_date", "2026-03-16"),
    ] {
        let mut edited = occurrence.clone();
        edited.insert(field.into(), vec![value.into()]);
        rejected(
            save(&mut c, "recurringoccurrence", Some(1), &edited),
            "el pago recurrente",
        );
    }
    for model in [
        ("ledger", "recurringoccurrence"),
        ("ledger", "recurringrule"),
    ] {
        assert!(matches!(
            operator::delete(&mut c, &id(2), model, 1).unwrap(),
            operator::DeleteResult::Form(_)
        ));
    }
    assert!(c.query_row("SELECT t.archived=0 AND o.status='confirmed' AND o.reserve_consumed_amount=5 AND s.assigned_amount=20.25
        FROM ledger_transaction t JOIN ledger_recurringoccurrence o ON t.recurring_occurrence_id=o.id
        JOIN ledger_savingsobjective s ON o.reserve_objective_id=s.id WHERE t.id=?1",[record],|r|r.get::<_,bool>(0)).unwrap());
}

#[test]
fn occurrence_deletion_checks_the_payment_and_the_reserve_independently() {
    let mut c = ledger();
    saved(save(&mut c, "transaction", None, &movement()));
    c.execute_batch("INSERT INTO ledger_recurringrule VALUES (1,'Pago','expense',10,'yearly',15,'2026-03-15',NULL,1,'',1,1);
        INSERT INTO ledger_savingsobjective VALUES (1,'Reserva',100,'2026-03-15',1,20.25,0,'demo',1,'',1);
        INSERT INTO ledger_recurringoccurrence VALUES
          (1,'2026-03-15',10,'confirmed','2026-03-15',1,0,NULL),
          (2,'2027-03-15',10,'confirmed','2027-03-15',1,5,1),
          (3,'2028-03-15',10,'pending','2028-03-15',1,0,NULL);
        UPDATE ledger_transaction SET recurring_occurrence_id=1;").unwrap();
    let model = ("ledger", "recurringoccurrence");
    for protected in [1, 2] {
        let selection = BulkSelection {
            ids: [protected, 3].into(),
            across: false,
            confirmed: true,
        };
        assert!(matches!(
            bulk::delete(&mut c, &id(2), model, &ListQuery::default(), &selection).unwrap(),
            BulkResult::Form(_)
        ));
    }
    assert_eq!(
        c.query_row(
            "SELECT COUNT(*) FROM ledger_recurringoccurrence",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        3
    );
    assert!(matches!(
        operator::delete(&mut c, &id(2), model, 3).unwrap(),
        operator::DeleteResult::Deleted { .. }
    ));
}

#[test]
fn fingerprint_is_derived_and_ignores_submitted_text_in_history() {
    let mut c = ledger();
    let mut data = movement();
    let record = saved(save(&mut c, "transaction", None, &data));
    let fingerprint = |c: &Connection| {
        c.query_row("SELECT fingerprint FROM ledger_transaction", [], |r| {
            r.get::<_, String>(0)
        })
        .unwrap()
    };
    let original = fingerprint(&c);
    let edit = operator::form(&c, &id(2), ("ledger", "transaction"), Some(record)).unwrap();
    assert!(edit.contains(&original) && !edit.contains(r#"name="fingerprint""#));
    data.insert("fingerprint".into(), vec!["test".into()]);
    saved(save(&mut c, "transaction", Some(record), &data));
    assert_eq!(fingerprint(&c), original);
    assert_eq!(
        c.query_row(
            "SELECT change_message FROM django_admin_log ORDER BY id DESC LIMIT 1",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "[]"
    );
    data.insert("amount".into(), vec!["11".into()]);
    saved(save(&mut c, "transaction", Some(record), &data));
    assert_ne!(fingerprint(&c), original);
}

#[test]
fn replacing_a_receipt_only_removes_the_last_reference_after_commit() {
    use backend_rust::attachments::UploadedAttachment;
    let mut c = ledger();
    saved(save(&mut c, "transaction", None, &movement()));
    let root = std::env::temp_dir().join(format!("admin-replace-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let upload = |c: &mut Connection, record, name: &str| {
        let data = form(&[
            ("transaction", "1"),
            ("original_name", name),
            ("content_type", "application/pdf"),
        ]);
        let file = UploadedAttachment {
            name: name.into(),
            content_type: "application/pdf".into(),
            bytes: b"%PDF-demo".to_vec(),
        };
        operator::save(
            c,
            &id(2),
            ("ledger", "attachment"),
            record,
            &data,
            Some((&root, &file)),
        )
    };
    let path = |c: &Connection| {
        root.join(
            c.query_row("SELECT file FROM ledger_attachment WHERE id=1", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
        )
    };
    let record = saved(upload(&mut c, None, "a.pdf").unwrap());
    let old = path(&c);
    c.execute_batch("CREATE TABLE reject_commit(id INTEGER REFERENCES ledger_attachment(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER reject_update AFTER UPDATE ON ledger_attachment BEGIN INSERT INTO reject_commit VALUES(-1); END;").unwrap();
    assert!(upload(&mut c, Some(record), "b.pdf").is_err());
    assert_eq!(path(&c), old);
    assert!(old.is_file());
    assert_eq!(std::fs::read_dir(old.parent().unwrap()).unwrap().count(), 1);
    c.execute("DROP TRIGGER reject_update", []).unwrap();
    saved(upload(&mut c, Some(record), "b.pdf").unwrap());
    assert!(!old.exists());
    let shared = path(&c);
    c.execute("INSERT INTO ledger_attachment SELECT 2,file,original_name,content_type,uploaded_at,transaction_id FROM ledger_attachment WHERE id=1",[]).unwrap();
    c.execute("INSERT INTO ledger_attachment SELECT 3,file,original_name,content_type,uploaded_at,transaction_id FROM ledger_attachment WHERE id=1",[]).unwrap();
    let deleted = operator::delete(&mut c, &id(2), ("ledger", "attachment"), 3).unwrap();
    assert!(matches!(deleted, operator::DeleteResult::Deleted { files, .. } if files.is_empty()));
    saved(upload(&mut c, Some(record), "c.pdf").unwrap());
    assert!(shared.is_file() && path(&c).is_file() && shared != path(&c));
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn across_previews_all_filtered_rows_and_confirms_only_explicit_ids() {
    let mut c = ledger();
    c.execute_batch(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<101)
        INSERT INTO ledger_category (name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
        SELECT 'Demo-'||i,'income','#000000','',1,0,0,0 FROM n",
    )
    .unwrap();
    let query = ListQuery {
        kind: Some("income".into()),
        ..Default::default()
    };
    let mut selection = BulkSelection {
        ids: Default::default(),
        across: true,
        confirmed: false,
    };
    let run = |c: &mut Connection, selection: &BulkSelection| {
        bulk::delete(c, &id(2), ("ledger", "category"), &query, selection).unwrap()
    };
    let BulkResult::Form(html) = run(&mut c, &selection) else {
        panic!("missing preview")
    };
    assert_eq!(html.matches(r#"name="_selected_action""#).count(), 101);
    assert!(!html.contains("<li>A</li>"));
    selection.confirmed = true;
    assert!(matches!(run(&mut c, &selection), BulkResult::NoSelection));
    selection.ids.insert(3);
    assert!(matches!(
        run(&mut c, &selection),
        BulkResult::Deleted { count: 1, .. }
    ));
    assert_eq!(
        c.query_row("SELECT count(*) FROM ledger_category", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        102
    );
}

#[test]
fn operator_blocks_an_active_root_collision_before_the_unique_index_is_available() {
    let mut c = ledger();
    let data = form(&[
        ("name", " a "),
        ("kind", "expense"),
        ("color", "#000000"),
        ("sort_order", "0"),
        ("active", "on"),
    ]);
    for record in [None, Some(2)] {
        rejected(
            save(&mut c, "category", record, &data),
            "Ya existe una categoría activa",
        );
    }
}

#[test]
fn editing_or_removing_imports_keeps_only_outstanding_category_choices() {
    let mut db = ledger();
    db.execute_batch("PRAGMA foreign_keys=OFF;
        INSERT INTO ledger_importbatch(id,filename,status,created_at,account_id)
        VALUES(1,'uno.csv','review','2026-03-01',1),(2,'dos.csv','review','2026-03-01',2);
        INSERT INTO ledger_importrow(id,row_number,date,description,amount,kind,fingerprint,possible_duplicate,status,batch_id)
        VALUES (1,1,'2026-03-02','A',12,'expense','a',0,'pending',1),
         (2,2,'2026-03-02','B',12,'expense','b',0,'pending',1),
         (3,3,'2026-03-02','C',12,'expense','c',0,'pending',1),
         (4,1,'2026-03-02','D',12,'expense','d',0,'pending',2);").unwrap();
    db.execute_batch(cents_storage::schema::CSV_CHOICES)
        .unwrap();
    db.execute(
        "INSERT INTO cents_csv_category_choice SELECT id,'Comida','' FROM ledger_importrow",
        [],
    )
    .unwrap();
    let remaining = |c: &Connection| {
        c.query_row("SELECT COALESCE(group_concat(row_id),'') FROM (SELECT row_id FROM cents_csv_category_choice ORDER BY row_id)",[],|r|r.get::<_,String>(0)).unwrap()
    };
    let mut values = form(&[
        ("batch", "1"),
        ("row_number", "1"),
        ("date", "2026-03-02"),
        ("description", "Editada"),
        ("amount", "12"),
        ("kind", "expense"),
        ("fingerprint", "a"),
        ("status", "pending"),
    ]);
    saved(save(&mut db, "importrow", Some(1), &values));
    assert_eq!(remaining(&db), "1,2,3,4");
    values.insert("category".into(), vec!["1".into()]);
    saved(save(&mut db, "importrow", Some(1), &values));
    assert_eq!(remaining(&db), "2,3,4");
    values.remove("category");
    values.insert("row_number".into(), vec!["2".into()]);
    values.insert("status".into(), vec!["skipped".into()]);
    saved(save(&mut db, "importrow", Some(2), &values));
    assert_eq!(remaining(&db), "3,4");
    for (model, key, left) in [("importrow", 3, "4"), ("importbatch", 2, "")] {
        assert!(matches!(
            operator::delete(&mut db, &id(2), ("ledger", model), key).unwrap(),
            operator::DeleteResult::Deleted { .. }
        ));
        assert_eq!(remaining(&db), left);
    }
}
