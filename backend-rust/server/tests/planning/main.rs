//! Public planning operations on the migrated SQLite schema, with a fixed local date.
use chrono::NaiveDate;
use rusqlite::{Connection, params};

mod calendar;
mod liquidity;
mod recurring;
mod reserves;
mod savings_goal;
mod subscriptions;

fn ledger() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let mut db = Connection::open(dir.path().join("planning.sqlite3")).unwrap();
    ledger_sqlite_migrations::migrate(&mut db).unwrap();
    db.execute_batch(
        "INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
         VALUES (1,'Cuenta','checking',100,1,'#eee','2026-01-01'),
                (2,'Anterior','checking',900,0,'#aaa','2026-01-01');
         INSERT INTO ledger_category
            (id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
         VALUES (1,'Servicios','expense','#ccc','home',1,0,1,0);",
    )
    .unwrap();
    (dir, db)
}

fn today() -> NaiveDate {
    NaiveDate::from_ymd_opt(2026, 6, 5).unwrap()
}

fn annual_rule(db: &Connection, start: &str, end: Option<&str>) {
    db.execute(
        "INSERT INTO ledger_recurringrule
             (id,name,kind,amount,frequency,day_of_month,start_date,end_date,active,notes,account_id,category_id)
         VALUES (1,'Póliza','expense',120,'yearly',15,?1,?2,1,'',1,1)",
        params![start, end],
    ).unwrap();
}
