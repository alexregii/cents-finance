//! Isolated SQLite databases and synthetic rows for native ledger tests.
use backend_rust::ledger::SqlCents;
use rusqlite::{
    Connection, Transaction,
    backup::{Backup, NO_PROGRESS, StepResult},
    params,
};
use std::path::Path;
use std::sync::{LazyLock, Mutex, mpsc::channel};
use std::time::Duration;

// Migrate once on disk (SQLite needs a file for WAL), then copy only the pristine state.
static TEMPLATE: LazyLock<Mutex<Connection>> = LazyLock::new(|| {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ledger.sqlite3");
    ledger_sqlite_migrations::migrate_path(&path).unwrap();
    let mut template = Connection::open_in_memory().unwrap();
    template.restore("main", path, NO_PROGRESS).unwrap();
    Mutex::new(template)
});

pub fn database() -> Connection {
    let mut db = Connection::open_in_memory().unwrap();
    cents_storage::category::register(&db).unwrap();
    let result = Backup::new(&TEMPLATE.lock().unwrap(), &mut db)
        .unwrap()
        .step(-1)
        .unwrap();
    assert!(matches!(result, StepResult::Done), "{result:?}");
    db.pragma_update(None, "foreign_keys", true).unwrap();
    db
}

pub fn copy_to_file(db: &Connection, path: &Path) -> Connection {
    db.backup("main", path, NO_PROGRESS).unwrap();
    let copy = cents_storage::open(path).unwrap();
    copy.pragma_update(None, "foreign_keys", true).unwrap();
    copy
}

// Commit only once SQLite has actually blocked the other writer.
pub fn commit_while_writer_waits<T: Send>(
    blocker: Transaction<'_>,
    write: impl FnOnce(&mut Connection) -> T + Send,
) -> T {
    let path = blocker
        .path()
        .expect("concurrent writers require a file")
        .to_owned();
    let (blocked_tx, blocked_rx) = channel();
    let (committed_tx, committed_rx) = channel();
    let timeout = Duration::from_secs(20);
    std::thread::scope(|scope| {
        let worker = scope.spawn(move || {
            let mut connection = cents_storage::open(path).unwrap();
            connection
                .pragma_update(None, "foreign_keys", true)
                .unwrap();
            connection
                .busy_handler(Some(move |attempt| {
                    attempt == 0
                        && blocked_tx.send(()).is_ok()
                        && committed_rx.recv_timeout(timeout).is_ok()
                }))
                .unwrap();
            write(&mut connection)
        });
        blocked_rx
            .recv_timeout(timeout)
            .expect("second writer never waited for the lock");
        blocker.commit().unwrap();
        committed_tx.send(()).unwrap();
        worker.join().unwrap()
    })
}

pub fn account(db: &Connection, id: i64, name: &str, kind: &str) {
    db.execute(
        "INSERT INTO ledger_account (id,name,kind,opening_balance,active,color,created_at)
         VALUES (?1,?2,?3,0,1,'#3478F6','2025-01-01')",
        params![id, name, kind],
    )
    .unwrap();
}

pub fn category(db: &Connection, id: i64, name: &str, kind: &str, color: &str, excluded: bool) {
    db.execute(
        "INSERT INTO ledger_category
           (id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
         VALUES (?1,?2,?3,?4,'',1,?5,?1-1,0)",
        params![id, name, kind, color, excluded],
    )
    .unwrap();
}

pub fn with_expense_categories() -> Connection {
    let db = database();
    account(&db, 1, "Everyday", "checking");
    category(&db, 1, "Food", "expense", "#8E8E93", false);
    category(&db, 2, "Travel", "expense", "#8E8E93", true);
    db
}

pub fn movement(
    db: &Connection,
    id: i64,
    kind: &str,
    amount: &str,
    date: &str,
    category: Option<i64>,
    description: &str,
) {
    db.execute(
        "INSERT INTO ledger_transaction
           (id,kind,amount,date,category_id,description,account_id,notes,source,fingerprint,
            archived,allocation_revision,created_at,updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,1,'','manual','',0,0,?4 || ' 10:00:00',?4 || ' 10:00:00')",
        params![id, kind, amount, date, category, description],
    )
    .unwrap();
}

pub fn refund(
    db: &Connection,
    id: i64,
    amount: &str,
    date: &str,
    category: Option<i64>,
    purchase: i64,
) {
    movement(db, id, "income", amount, date, category, "Refund");
    db.execute(
        "UPDATE ledger_transaction SET refund_for_id=?1 WHERE id=?2",
        [purchase, id],
    )
    .unwrap();
}

pub fn aggregate(db: &Connection, month: &str, basis: &str, dirty: bool, version: i64) {
    db.execute(
        "INSERT INTO ledger_monthlyfinancialaggregate
           (month,basis,income,gross_expense,refunds_applied,extra_income,payload,dirty,dirty_version)
         VALUES (?1,?2,0,0,0,0,'{}',?3,?4)",
        params![month, basis, dirty, version],
    )
    .unwrap();
}

pub fn report_categories() -> Connection {
    let db = database();
    account(&db, 1, "Checking", "checking");
    category(&db, 1, "Family", "expense", "#123456", false);
    category(&db, 2, "Child", "expense", "#abcdef", false);
    category(&db, 3, "Salary", "income", "#00ff00", false);
    db.execute("UPDATE ledger_category SET parent_id=1 WHERE id=2", [])
        .unwrap();
    db
}

pub fn split_purchase_with_refund() -> Connection {
    let db = report_categories();
    movement(
        &db,
        1,
        "expense",
        "30.03",
        "2025-02-10",
        Some(2),
        "Groceries",
    );
    movement(&db, 2, "income", "20.00", "2025-02-11", Some(3), "Pay");
    refund(&db, 3, "7.01", "2025-03-02", Some(3), 1);
    db.execute_batch(
        "INSERT INTO ledger_transactionallocation(category_id,amount,position,transaction_id)
         VALUES (1,10.01,0,1),(2,20.02,1,1);",
    )
    .unwrap();
    db
}

pub type AggregateState = Vec<(String, String, bool, i64)>;

pub fn aggregate_state(connection: &Connection) -> AggregateState {
    connection
        .prepare(
            "SELECT month,basis,dirty,dirty_version FROM ledger_monthlyfinancialaggregate ORDER BY month,basis",
        )
        .unwrap()
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
}

pub fn allocation_rows(db: &Connection) -> Vec<(i64, Option<i64>, i128, i64)> {
    db.prepare(
        "SELECT transaction_id,category_id,CAST(amount AS TEXT),position
         FROM ledger_transactionallocation ORDER BY transaction_id,position,id",
    )
    .unwrap()
    .query_map([], |row| {
        Ok((
            row.get(0)?,
            row.get(1)?,
            row.get::<_, SqlCents>(2)?.0,
            row.get(3)?,
        ))
    })
    .unwrap()
    .collect::<Result<_, _>>()
    .unwrap()
}
