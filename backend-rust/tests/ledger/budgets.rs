use crate::native;

use backend_rust::budgets;
use rusqlite::Connection;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Barrier;

const TEST_SECRET: &str = "synthetic-budget-preview-secret-only";

#[test]
fn concurrent_budget_copy_creates_one_destination_and_preserves_cents() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("budgets.sqlite3");
    let mut db = native::copy_to_file(&native::with_expense_categories(), &path);
    let created = budgets::create(
        &mut db,
        &json!({"month":"2026-07","category":"1","limit":"125.09"}),
    );
    assert_eq!(created.status, 201, "{}", created.body);
    let preview = budgets::preview_copy(&db, "2026-07", "2026-08", TEST_SECRET);
    assert_eq!(preview.status, 200);
    assert_concurrent_copy(&path, &preview.body["preview_token"], TEST_SECRET, 1);
    let limit: backend_rust::ledger::SqlCents = db
        .query_row(
            r#"SELECT CAST("limit" AS TEXT) FROM ledger_budget WHERE month='2026-08-01'"#,
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(limit.0, 12_509);
}

fn assert_concurrent_copy(path: &Path, token: &Value, secret: &str, category: i64) {
    let body = json!({"preview_token":token,"selected_category_ids":[category]});
    let [first, second] = [path; 2].map(|path| {
        let db = Connection::open(path).unwrap();
        db.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
        db
    });
    let barrier = Barrier::new(2);
    let copy = |mut db| {
        barrier.wait();
        budgets::copy(&mut db, &body, secret)
    };
    let results = std::thread::scope(|scope| {
        let other = scope.spawn(|| copy(first));
        [copy(second), other.join().unwrap()]
    });
    assert!(
        results.iter().all(|result| result.status == 200),
        "{results:?}"
    );
    for field in ["created", "unchanged"] {
        let total: i64 = results
            .iter()
            .map(|result| result.body[field].as_i64().unwrap())
            .sum();
        assert_eq!(total, 1, "{field}: {results:?}");
    }
    let connection = Connection::open(path).unwrap();
    let count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM ledger_budget WHERE month='2026-08-01' AND category_id=?1",
            [category],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 1);
}
