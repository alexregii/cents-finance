use super::*;
use crate::transaction_api::{create_transaction_json, edit_transaction};
use crate::transaction_services::lifecycle_actions;

fn ledger() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let mut db = Connection::open(dir.path().join("transactions.sqlite3")).unwrap();
    ledger_sqlite_migrations::migrate(&mut db).unwrap();
    db.execute_batch(
        "INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
         VALUES (1,'Cuenta','checking',0,1,'#123456','2025-01-01');
         INSERT INTO ledger_category(id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite,parent_id)
         VALUES (1,'Casa','expense','#123456','',1,0,1,0,NULL),(2,'Luz','expense','#123456','',1,0,2,0,1);
         INSERT INTO ledger_transaction(id,kind,amount,date,description,notes,source,fingerprint,
             archived,created_at,updated_at,account_id,allocation_revision,refund_for_id)
         VALUES (1,'expense',30.03,'2025-02-10','Tienda','','manual','a',0,'2025-02-10','2025-02-10',1,1,NULL),
                (2,'income',7.01,'2025-03-02','Abono','','manual','b',0,'2025-03-02','2025-03-02',1,0,1);
         INSERT INTO ledger_transactionallocation(category_id,amount,position,transaction_id)
         VALUES (1,10.01,0,1),(2,20.02,1,1);"
    ).unwrap();
    (dir, db)
}

#[test]
fn purchase_detail_matches_each_share_and_keeps_full_movements() {
    let (_dir, db) = ledger();
    let check = |selector, gross, applied, net| {
        let page = transaction_list_get(
            &db,
            &format!(
                "date_from=2025-02-01&date_to=2025-02-28&analytics=included&statistics_attribution=purchase&{selector}"
            ),
        );
        assert_eq!(page.status, 200, "{}", page.body);
        assert_eq!(
            page.body["statistics_attribution"],
            json!({
                "gross_expense":gross,"refunds_applied":applied,"net_expense":net,"extra_income":0.0
            }),
            "{selector}"
        );
        assert_eq!(page.body["summary"]["expense"], net);
        let rows = &page.body["results"];
        assert_eq!(rows[0]["amount"], 7.01);
        assert_eq!(rows[0]["statistics_attribution"]["applied_amount"], applied);
        assert_eq!(rows[1]["amount"], 30.03);
    };
    check("category=2", 20.02, 4.67, 15.35);
    check("category=1", 10.01, 2.34, 7.67);
    check("category_family=1", 30.03, 7.01, 23.02);
    db.execute("UPDATE ledger_category SET parent_id=NULL WHERE id=2", [])
        .unwrap();
    check("category_family=1", 10.01, 2.34, 7.67);
    check("description=Tienda", 30.03, 7.01, 23.02);
}

#[test]
fn purchase_edits_can_keep_but_cannot_add_an_inactive_category() {
    let (dir, mut db) = ledger();
    db.execute("UPDATE ledger_category SET active=0 WHERE id=2", [])
        .unwrap();
    let split = json!({"expected_allocation_revision":1,"allocations":[
        {"category_id":1,"amount":"10.01"},{"category_id":2,"amount":"20.02"}]});
    let edit = |db: &mut Connection, body: &Value| {
        edit_transaction(db, 1, Ok(body), None, dir.path(), None).unwrap()
    };
    assert_eq!(edit(&mut db, &split).status, 200);
    let single = |category| {
        json!({"expected_allocation_revision":1,
        "allocations":[{"category_id":category,"amount":"30.03"}]})
    };
    assert_eq!(edit(&mut db, &single(1)).status, 200);
    let mut inactive = single(2);
    inactive["expected_allocation_revision"] = json!(2);
    assert_eq!(edit(&mut db, &inactive).status, 400);
    let create = json!({"account":1,"kind":"expense","amount":30.03,"date":"2025-02-10",
        "description":"Prueba","allocations":split["allocations"]});
    assert_eq!(
        create_transaction_json(&mut db, &create, dir.path(), None)
            .unwrap()
            .status,
        400
    );
}

#[test]
fn refund_eligibility_uses_the_edited_form_date() {
    let (dir, mut db) = ledger();
    db.execute(
        "UPDATE ledger_transaction SET date='2025-02-01',refund_for_id=NULL WHERE id=2",
        [],
    )
    .unwrap();
    for (date, status) in [("09/02/2025", 400), ("11/02/2025", 200)] {
        let body = json!({"date":date,"refund_for":1});
        let response = edit_transaction(&mut db, 2, Ok(&body), None, dir.path(), None).unwrap();
        assert_eq!(response.status, status, "{}", response.body);
    }
}

#[test]
fn filter_dates_and_identifiers_are_canonical() {
    for date in [
        "0000-01-01",
        "+001-01-01",
        "2025-+1-15",
        "2025-01-+1",
        "2025-02-29",
    ] {
        let params = HashMap::from([
            ("date_from".into(), date.into()),
            ("date_to".into(), "2025-03-31".into()),
            ("statistics_attribution".into(), "report".into()),
        ]);
        assert!(parse_filters(&params).is_err(), "{date}");
    }
    assert!(valid_date("2024-02-29"));
    for id in ["", "0", "01", "+1", "-1", "9223372036854775808"] {
        assert!(parse_positive(id, "invalid").is_err());
    }
    assert_eq!(parse_positive("1", "invalid").unwrap(), 1);
    assert_eq!(
        parse_positive("9223372036854775807", "invalid").unwrap(),
        i64::MAX
    );
}

#[test]
fn linked_transfer_actions_respect_the_writers_amount_range() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE ledger_transaction(id,kind,source,transfer_group,account_id,amount NUMERIC,archived,refund_for_id);
         CREATE TABLE ledger_banktransaction(id,transaction_id,fee_transaction_id);
         CREATE TABLE ledger_importrow(transaction_id);
         INSERT INTO ledger_transaction VALUES (1,'transfer_out','enable_banking','pair',1,0,0,NULL),
            (2,'transfer_in','enable_banking','pair',2,0,0,NULL);
         INSERT INTO ledger_banktransaction VALUES(1,1,NULL);"
    ).unwrap();
    for (amount, allowed) in [
        ("-1", false),
        ("0", false),
        ("0.01", true),
        ("999999999999.99", true),
        ("1000000000000", false),
    ] {
        db.execute("UPDATE ledger_transaction SET amount=?1", [amount])
            .unwrap();
        let actions = lifecycle_actions(&db, &[1]).unwrap();
        assert_eq!(actions[&1].reopen, allowed, "{amount}");
        assert!(actions[&1].archive);
    }
}

#[test]
fn ignored_parent_writes_roll_back_the_transaction() {
    use crate::json_body::ErrorPage;
    use crate::transaction_allocations::{
        replace_transaction_allocations, transaction_allocation_parts,
    };
    let (dir, mut db) = ledger();
    db.execute_batch(
        "CREATE TRIGGER skip_insert BEFORE INSERT ON ledger_transaction BEGIN SELECT RAISE(IGNORE); END;
         CREATE TRIGGER skip_update BEFORE UPDATE ON ledger_transaction BEGIN SELECT RAISE(IGNORE); END;"
    ).unwrap();
    let create = json!({"account":1,"kind":"expense","amount":30.03,"date":"2025-02-10","description":"Prueba"});
    assert_eq!(
        create_transaction_json(&mut db, &create, dir.path(), None),
        Err(ErrorPage::Internal)
    );
    let before = transaction_allocation_parts(&db, 1).unwrap();
    let single = json!([{"category_id":1,"amount":"30.03"}]);
    let error = replace_transaction_allocations(&mut db, 1, &single, Some(1)).unwrap_err();
    assert!(matches!(
        error,
        crate::transaction_allocations::TransactionAllocationError::Sql(
            rusqlite::Error::StatementChangedRows(0)
        )
    ));
    assert_eq!(transaction_allocation_parts(&db, 1).unwrap(), before);
}

#[test]
fn split_diagnostics_distinguish_shape_category_and_sum() {
    use crate::transaction_allocations::normalize_allocation_payload;
    let db = Connection::open_in_memory().unwrap();
    let parse = |rows: Value| normalize_allocation_payload(&db, &rows, "expense", 100);
    for row in [
        json!(false),
        json!({"amount":1}),
        json!({"category_id":null}),
        json!({"category_id":null,"amount":1,"extra":0}),
    ] {
        assert_eq!(
            parse(json!([row])).unwrap_err().to_string(),
            "Cada partida requiere category_id e importe."
        );
    }
    for id in [json!("01"), json!("+1"), json!(0), json!(false)] {
        assert_eq!(
            parse(json!([{"category_id":id,"amount":1}]))
                .unwrap_err()
                .to_string(),
            "Una categoría de partida no es válida."
        );
    }
    for id in [Value::Null, json!("")] {
        assert_eq!(
            parse(json!([{"category_id":id,"amount":1}])).unwrap()[0].category_id,
            None
        );
    }
    for amount in ["1", "1e36"] {
        let rows = json!([{"category_id":1,"amount":amount},{"category_id":2,"amount":amount}]);
        assert_eq!(
            parse(rows).unwrap_err().to_string(),
            "La suma de las partidas debe coincidir exactamente con el importe del movimiento."
        );
    }
}
