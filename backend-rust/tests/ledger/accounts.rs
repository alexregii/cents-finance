use backend_rust::ledger::{accounts, category_api_datetime};
use serde_json::json;

#[test]
fn account_deletion_belongs_to_the_caller_and_reports_deferred_dependencies() {
    let mut db = crate::native::database();
    crate::native::account(&db, 1, "Corriente", "checking");
    db.execute_batch("CREATE TABLE custom_links(account INTEGER REFERENCES ledger_account(id) DEFERRABLE INITIALLY DEFERRED);
                      INSERT INTO custom_links VALUES(1);").unwrap();
    let blocked = accounts::account_detail_delete(&mut db, 1).unwrap();
    assert_eq!(blocked.status, 400);
    assert_eq!(
        blocked.body["dependencies"],
        json!({
            "transactions": 0, "import_batches": 0, "recurring_rules": 0,
            "category_rules": 0, "reconciliation_snapshots": 0,
            "subscription_reviews": 0, "bank_connections": 0
        })
    );
    assert!(db.is_autocommit());
    let mut transaction = db.transaction().unwrap();
    let nested = accounts::account_detail_delete(&mut transaction, 1).unwrap();
    assert_eq!(nested.body, blocked.body);
    let remaining: i64 = transaction
        .query_row("SELECT COUNT(*) FROM ledger_account", [], |row| row.get(0))
        .unwrap();
    assert_eq!(remaining, 1);
    transaction.execute("DELETE FROM custom_links", []).unwrap();
    transaction.commit().unwrap();
    let mut transaction = db.transaction().unwrap();
    // An unrelated deferred reference can still be resolved by the caller.
    transaction
        .execute("INSERT INTO custom_links VALUES(2)", [])
        .unwrap();
    let deleted = accounts::account_detail_delete(&mut transaction, 1).unwrap();
    assert_eq!(deleted.status, 200);
    transaction.rollback().unwrap();
    let name: String = db
        .query_row("SELECT name FROM ledger_account WHERE id=1", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(name, "Corriente");
}

#[test]
fn category_api_datetime_formats_winter_and_summer_offsets() {
    assert_eq!(
        category_api_datetime(Some("2026-01-15 12:34:56.120000")),
        "2026-01-15T13:34:56.120000+01:00"
    );
    assert_eq!(
        category_api_datetime(Some("2026-07-15 10:34:56.123456")),
        "2026-07-15T12:34:56.123456+02:00"
    );
    assert_eq!(
        category_api_datetime(Some("2026-12-09 12:00:00.000000")),
        "2026-12-09T13:00:00+01:00"
    );
    assert_eq!(
        category_api_datetime(Some("2026-12-09 23:17:54.000478")),
        "2026-12-10T00:17:54.000478+01:00"
    );
    assert_eq!(
        category_api_datetime(Some("2026-03-29 01:30:00")),
        "2026-03-29T03:30:00+02:00"
    );
    assert_eq!(
        category_api_datetime(Some("2026-10-25 01:30:00")),
        "2026-10-25T02:30:00+01:00"
    );
}
