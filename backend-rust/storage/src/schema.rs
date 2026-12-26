//! Tables created on first use. A snapshot from before that first use is valid.
pub const PREFERENCES: &str = "CREATE TABLE IF NOT EXISTS cents_preferences (id INTEGER PRIMARY KEY CHECK(id=1), time_zone TEXT NOT NULL)";

pub const WRITE_RECEIPT: &str = "CREATE TABLE IF NOT EXISTS cents_write_receipt (
          key TEXT PRIMARY KEY NOT NULL, signature TEXT NOT NULL,
          first_id INTEGER NOT NULL, second_id INTEGER, reopened INTEGER NOT NULL
        )";

pub const PASSKEYS: &str = "CREATE TABLE IF NOT EXISTS cents_passkeys(
 id INTEGER PRIMARY KEY AUTOINCREMENT, owner INTEGER NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
 rp TEXT NOT NULL, binding TEXT NOT NULL, handle TEXT NOT NULL,
 name TEXT NOT NULL, created_at TEXT NOT NULL, credential TEXT NOT NULL)";

// Only historical ledgers with ambiguous CSV paths need this companion table.
// Never encode a category choice in the description or duplicate fingerprint.
pub const CSV_CHOICES: &str = "CREATE TABLE IF NOT EXISTS cents_csv_category_choice(
    row_id INTEGER PRIMARY KEY REFERENCES ledger_importrow(id) ON DELETE CASCADE,
    parent TEXT NOT NULL CHECK(length(parent) BETWEEN 1 AND 80),
    child TEXT NOT NULL CHECK(length(child)<=80)) STRICT";

pub fn has_table(db: &rusqlite::Connection, name: &str) -> rusqlite::Result<bool> {
    db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?1 COLLATE NOCASE")?
        .exists([name])
}

pub fn has_csv_choices(db: &rusqlite::Connection) -> rusqlite::Result<bool> {
    has_table(db, "cents_csv_category_choice")
}

pub fn clear_batch_choices(db: &rusqlite::Connection, batch_id: i64) -> rusqlite::Result<()> {
    if has_csv_choices(db)? {
        db.execute(
            "DELETE FROM cents_csv_category_choice
             WHERE row_id IN (SELECT id FROM ledger_importrow WHERE batch_id=?1)",
            [batch_id],
        )?;
    }
    Ok(())
}
