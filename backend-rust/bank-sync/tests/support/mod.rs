//! Real ledger schema and read helpers shared by the in-memory bank tests.

use rusqlite::{Connection, types::FromSql};
use serde_json::Value;

pub fn install_schema(db: &Connection) {
    let schema: Value = serde_json::from_str(include_str!(
        "../../../migrations/django-5.2.15-latest-schema.json"
    ))
    .unwrap();
    for section in ["tables", "indexes"] {
        for definition in schema[section].as_array().unwrap() {
            db.execute_batch(definition[1].as_str().unwrap()).unwrap();
        }
    }
}

pub fn scalar<T: FromSql>(db: &Connection, sql: &str) -> T {
    db.query_row(sql, [], |row| row.get(0)).unwrap()
}

// The second connection must fail immediately if provider work holds a writer lock.
pub fn shared_connections(case: &str) -> (Connection, Connection) {
    let uri = format!(
        "file:bank-sync-{}-{case}?mode=memory&cache=shared",
        std::process::id()
    );
    let db = Connection::open(&uri).unwrap();
    let other = Connection::open(&uri).unwrap();
    crate::configure_connection(&other, std::time::Duration::ZERO).unwrap();
    (db, other)
}
