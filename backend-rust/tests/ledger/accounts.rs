use backend_rust::ledger::accounts::{self};
use chrono::{NaiveDateTime, Timelike};
use chrono_tz::Europe::Madrid;

fn localize_utc(value: &str) -> String {
    if value.is_empty() {
        return String::new();
    }
    let utc = NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f").unwrap();
    let local = utc.and_utc().with_timezone(&Madrid);
    let fraction = if local.nanosecond() == 0 {
        String::new()
    } else {
        local.format("%.6f").to_string()
    };
    format!(
        "{}T{}{}{}",
        local.format("%Y-%m-%d"),
        local.format("%H:%M:%S"),
        fraction,
        local.format("%:z")
    )
}

#[test]
fn account_deletion_belongs_to_the_caller_and_reports_deferred_dependencies() {
    let mut db = crate::native::database();
    crate::native::account(&db, 1, "Corriente", "checking");
    db.pragma_update(None, "foreign_keys", true).unwrap();
    db.execute_batch("CREATE TABLE custom_links(account INTEGER REFERENCES ledger_account(id) DEFERRABLE INITIALLY DEFERRED);
                      INSERT INTO custom_links VALUES(1);").unwrap();
    let blocked = accounts::account_detail_delete(&mut db, 1).unwrap();
    assert_eq!(blocked.status, 400);
    assert!(
        blocked.body["dependencies"]
            .as_object()
            .unwrap()
            .values()
            .all(|count| count == 0)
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
fn injected_datetime_adapter_formats_winter_and_summer_offsets() {
    assert_eq!(
        localize_utc("2026-01-15 12:34:56.120000"),
        "2026-01-15T13:34:56.120000+01:00"
    );
    assert_eq!(
        localize_utc("2026-07-15 10:34:56.123456"),
        "2026-07-15T12:34:56.123456+02:00"
    );
    assert_eq!(
        localize_utc("2026-12-09 12:00:00.000000"),
        "2026-12-09T13:00:00+01:00"
    );
    assert_eq!(
        localize_utc("2026-12-09 23:17:54.000478"),
        "2026-12-10T00:17:54.000478+01:00"
    );
    assert_eq!(
        localize_utc("2026-03-29 01:30:00"),
        "2026-03-29T03:30:00+02:00"
    );
    assert_eq!(
        localize_utc("2026-10-25 01:30:00"),
        "2026-10-25T02:30:00+01:00"
    );
}
