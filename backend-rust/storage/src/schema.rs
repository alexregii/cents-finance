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
