//! The movement sent back to a writer must describe the same durable change.
use super::{Connection, Server, Value, json, seed_review_queues, submit, with_ledger};

fn purchase() -> Value {
    json!({"kind":"expense","amount":"10.03","description":"Cuota",
           "account":1,"date":"2026-03-20","tag_names":"mensual"})
}

fn movement_count(db: &Connection) -> i64 {
    db.query_row("SELECT COUNT(*) FROM ledger_transaction", [], |r| r.get(0))
        .unwrap()
}

fn create(server: &Server, payload: &Value) -> super::Response {
    submit(server, "POST", "/api/transactions/", payload)
}

#[test]
fn missing_related_rows_roll_back_before_returning_a_write_error() {
    with_ledger(|server, db| {
        // Simulate an unavailable part of the read model, not an invalid form.
        db.execute_batch("ALTER TABLE ledger_attachment RENAME TO unavailable;")
            .unwrap();
        let response = create(server, &purchase());
        assert_eq!(response.status, 500);
        assert_eq!(
            response.json(),
            json!({"ok":false,"error":"No se pudo comprobar el movimiento. No se ha guardado."})
        );
        assert_eq!(movement_count(db), 0);
        let tags: i64 = db
            .query_row("SELECT COUNT(*) FROM ledger_tag", [], |r| r.get(0))
            .unwrap();
        assert_eq!(tags, 0);
        db.execute_batch("ALTER TABLE unavailable RENAME TO ledger_attachment;")
            .unwrap();
        let saved = create(server, &purchase());
        assert_eq!(saved.status, 201);
        let tx = &saved.json()["transaction"];
        assert_eq!(tx["amount"], json!(10.03));
        assert_eq!(tx["tags"], json!(["mensual"]));
        assert_eq!(movement_count(db), 1);
        db.execute_batch("ALTER TABLE ledger_attachment RENAME TO unavailable;")
            .unwrap();
        let path = format!("/api/transactions/{}/", tx["id"]);
        let edit = || {
            submit(
                server,
                "PATCH",
                &path,
                &json!({"amount":"25.45","tag_names":"otro"}),
            )
        };
        let unchanged = || {
            let state: (String, String, i64) = db.query_row(
                "SELECT CAST(t.amount AS TEXT),group_concat(tag.name),(SELECT count(*) FROM ledger_tag)
                 FROM ledger_transaction t JOIN ledger_transaction_tags link ON link.transaction_id=t.id
                 JOIN ledger_tag tag ON tag.id=link.tag_id WHERE t.id=?1 GROUP BY t.id",
                [tx["id"].as_i64().unwrap()],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            ).unwrap();
            assert_eq!(state, ("10.03".into(), "mensual".into(), 1));
        };
        assert_eq!(edit().status, 500);
        unchanged();
        db.execute_batch(
            "ALTER TABLE unavailable RENAME TO ledger_attachment;
             CREATE TRIGGER lose_tag AFTER INSERT ON ledger_transaction_tags
             BEGIN DELETE FROM ledger_transaction_tags WHERE transaction_id=NEW.transaction_id; END;",
        ).unwrap();
        let edited = edit();
        assert_eq!(edited.status, 500);
        assert_eq!(edited.json(), response.json());
        unchanged();
    });
}

#[test]
fn the_receipt_rejects_an_unexpected_source_or_a_second_category_representation() {
    with_ledger(|server, db| {
        let mut data = purchase();
        data["allocations"] = json!([{"category_id":2,"amount":"10.03"}]);
        for trigger in [
            "AFTER UPDATE OF allocation_revision ON ledger_transaction
             BEGIN INSERT INTO ledger_transactionallocation(category_id,amount,position,transaction_id)
             VALUES(2, NEW.amount, 0, NEW.id); END",
            "AFTER INSERT ON ledger_transaction
             BEGIN UPDATE ledger_transaction SET source='csv' WHERE id=NEW.id; END",
            "AFTER INSERT ON ledger_transaction_tags
             BEGIN DELETE FROM ledger_transaction_tags WHERE transaction_id=NEW.transaction_id; END",
        ] {
            db.execute_batch(&format!("CREATE TRIGGER alter_receipt {trigger};")).unwrap();
            let response = create(server,&data);
            assert_eq!(response.status,500,"{trigger}");
            assert_eq!(response.json(),json!({"ok":false,"error":"No se pudo comprobar el movimiento. No se ha guardado."}));
            assert_eq!(movement_count(db),0);
            db.execute_batch("DROP TRIGGER alter_receipt;").unwrap();
        }
    });
}

#[test]
fn a_repriced_parent_or_part_cannot_be_confirmed() {
    with_ledger(|server, db| {
        db.execute_batch(
            "CREATE TRIGGER alter_total AFTER INSERT ON ledger_transaction
             BEGIN UPDATE ledger_transaction SET amount=20.04 WHERE id=NEW.id; END;",
        )
        .unwrap();
        assert_eq!(create(server, &purchase()).status, 500);
        assert_eq!(movement_count(db), 0);
        db.execute_batch("DROP TRIGGER alter_total;
                          CREATE TRIGGER alter_line AFTER INSERT ON ledger_transactionallocation
                          BEGIN UPDATE ledger_transactionallocation SET amount=20.04 WHERE id=NEW.id; END;").unwrap();
        let mut data = purchase();
        data["allocations"] =
            json!([{"category_id":2,"amount":"4.03"},{"category_id":4,"amount":"6"}]);
        assert_eq!(create(server, &data).status, 500);
        assert_eq!(movement_count(db), 0);
    });
}

#[test]
fn matching_a_recurring_charge_does_not_give_a_split_a_second_category() {
    with_ledger(|server, db| {
        db.execute_batch("INSERT INTO ledger_recurringrule
             (id,name,kind,amount,account_id,category_id,frequency,day_of_month,start_date,end_date,notes,active)
             VALUES (1,'Cuota','expense',10.03,1,1,'monthly',20,'2026-03-01','2026-05-31','',1);").unwrap();
        let mut data = purchase();
        data["allocations"] =
            json!([{"category_id":2,"amount":"4.03"},{"category_id":4,"amount":"6"}]);
        let created = create(server, &data);
        assert_eq!(created.status, 201);
        let transaction = &created.json()["transaction"];
        assert_eq!(transaction.get("category"), Some(&Value::Null));
        assert_eq!(transaction["allocations"].as_array().unwrap().len(), 2);
        let count: i64 = db
            .query_row(
                "SELECT count(*) FROM ledger_transaction t
             JOIN ledger_recurringoccurrence o ON o.id=t.recurring_occurrence_id
             WHERE t.category_id IS NULL AND o.status='confirmed' AND o.due_date='2026-03-20'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);

        // A charge without an explicit allocation continues to inherit the rule's category.
        let mut single = purchase();
        single["date"] = json!("2026-04-20");
        let created = create(server, &single);
        assert_eq!(created.status, 201);
        assert_eq!(created.json()["transaction"]["category"]["id"], 1);
        // A single, uncategorized implicit part uses the same representation.
        single["date"] = json!("2026-05-20");
        single["allocations"] = json!([{"category_id":null,"amount":"10.03"}]);
        let created = create(server, &single);
        assert_eq!(created.status, 201);
        assert_eq!(created.json()["transaction"]["category"]["id"], 1);
    });
}

#[test]
fn archive_and_reopen_require_the_whole_state_change() {
    with_ledger(|server, db| {
        seed_review_queues(db);
        let post = |path| submit(server, "POST", path, &json!({})).status;
        assert_eq!(post("/api/transactions/3/archive/"), 404);
        assert_eq!(post("/api/transactions/700/reopen/"), 404);
        db.execute_batch(
            "CREATE TRIGGER reject_archive BEFORE UPDATE OF archived ON ledger_transaction
             BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
        assert_eq!(post("/api/transactions/2/archive/"), 500);
        db.execute_batch(
            "DROP TRIGGER reject_archive;
             UPDATE ledger_transaction SET archived=0 WHERE id=3;
             UPDATE ledger_importrow SET status='imported' WHERE id=2;
             UPDATE ledger_importbatch SET status='imported' WHERE id=1;
             CREATE TRIGGER reject_reopen BEFORE UPDATE OF status ON ledger_importrow
             BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
        assert_eq!(post("/api/transactions/3/reopen/"), 500);
        let state = || {
            db.query_row(
                "SELECT t.archived,r.status,b.status
                   FROM ledger_transaction t JOIN ledger_importrow r ON r.transaction_id=t.id
                   JOIN ledger_importbatch b ON b.id=r.batch_id WHERE t.id=3",
                [],
                |row| {
                    Ok((
                        row.get::<_, bool>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .unwrap()
        };
        assert_eq!(state(), (false, "imported".into(), "imported".into()));
        db.execute_batch("DROP TRIGGER reject_reopen;").unwrap();
        assert_eq!(post("/api/transactions/3/reopen/"), 200);
        assert_eq!(state(), (true, "pending".into(), "review".into()));
    });
}

#[test]
fn edit_keeps_receipt_and_splits_in_the_same_write() {
    with_ledger(|server, db| {
        let created = create(server, &purchase()).json();
        let path = format!("/api/transactions/{}/", created["transaction"]["id"]);
        let csrf = super::imports_csrf(server);
        let patch = |name, content| {
            let body = format!(
                "--edit\r\nContent-Disposition: form-data; name=\"description\"\r\n\r\n{name}\r\n\
                 --edit\r\nContent-Disposition: form-data; name=\"expected_allocation_revision\"\r\n\r\n0\r\n\
                 --edit\r\nContent-Disposition: form-data; name=\"allocations\"\r\n\r\n\
                 [{{\"category_id\":1,\"amount\":\"5.00\"}},{{\"category_id\":4,\"amount\":\"5.03\"}}]\r\n\
                 --edit\r\nContent-Disposition: form-data; name=\"attachment\"; filename=\"ticket.pdf\"\r\n\
                 Content-Type: application/pdf\r\n\r\n{content}\r\n--edit--\r\n"
            );
            server.exchange(
                "PATCH",
                &path,
                Some("multipart/form-data; boundary=edit"),
                body.as_bytes(),
                Some(&format!("csrftoken={csrf}")),
                Some(&csrf),
            )
        };
        let invalid = patch("Descartado", "archivo sin cabecera");
        assert_eq!(invalid.status, 400);
        let description: String = db
            .query_row("SELECT description FROM ledger_transaction", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(description, "Cuota");
        let valid = patch("Con ticket", "%PDF-1.7 http synthetic");
        assert_eq!(valid.status, 200, "{:?}", valid.json());
        let item = &valid.json()["transaction"];
        assert_eq!(item["description"], "Con ticket");
        assert_eq!(item["attachments"][0]["name"], "ticket.pdf");
        assert_eq!(item["allocations"].as_array().unwrap().len(), 2);
    });
}
