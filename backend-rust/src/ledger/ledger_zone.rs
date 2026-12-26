//! Shared by the HTTP application, portable archives and the bank worker.
pub fn save(db: &rusqlite::Connection, zone: chrono_tz::Tz) -> rusqlite::Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS cents_preferences (id INTEGER PRIMARY KEY CHECK(id=1), time_zone TEXT NOT NULL)")?;
    db.execute(
        "INSERT INTO cents_preferences(id,time_zone) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET time_zone=excluded.time_zone",
        [zone.name()],
    )?;
    Ok(())
}

pub fn read(db: &rusqlite::Connection) -> rusqlite::Result<chrono_tz::Tz> {
    // Executing SQL refreshes SQLite's schema cache after setup or restore
    // created the preferences table through a different connection.
    let configured = db
        .prepare(
            "SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='cents_preferences'",
        )?
        .exists([])?;
    let tz = if configured {
        let name: String = db.query_row(
            "SELECT time_zone FROM main.cents_preferences WHERE id=1",
            [],
            |row| row.get(0),
        )?;
        name.parse().map_err(|_| rusqlite::Error::InvalidQuery)?
    } else {
        chrono_tz::Europe::Madrid
    };
    Ok(tz)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ledger_day_at_midnight_and_dst_boundary() {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        let instant = chrono::DateTime::parse_from_rfc3339("2026-03-29T01:15:00Z").unwrap();
        assert_eq!(
            instant
                .with_timezone(&read(&c).unwrap())
                .format("%F %R")
                .to_string(),
            "2026-03-29 03:15"
        );
        c.execute_batch(
            "CREATE TABLE cents_preferences (id INTEGER, time_zone TEXT);
            INSERT INTO cents_preferences VALUES(1,'America/New_York')",
        )
        .unwrap();
        assert_eq!(
            instant
                .with_timezone(&read(&c).unwrap())
                .format("%F %R")
                .to_string(),
            "2026-03-28 21:15"
        );
        c.execute("UPDATE cents_preferences SET time_zone='Invalid/Zone'", [])
            .unwrap();
        assert!(read(&c).is_err());
    }
}
