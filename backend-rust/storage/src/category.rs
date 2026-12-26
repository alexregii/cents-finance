//! One identity for the active category at a given parent and income/expense kind.
use icu_normalizer::ComposingNormalizer;
use rusqlite::{Connection, Result, functions::FunctionFlags, params};

/// Preserve accents, punctuation and the original display name. Changes to
/// these rules require a new function name and an index rebuild in migrations.
pub fn key(name: &str) -> String {
    let name = name
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    ComposingNormalizer::new_nfc().normalize(&name).into_owned()
}

pub fn register(db: &Connection) -> Result<()> {
    db.create_scalar_function(
        "cents_category_key_v1",
        1,
        FunctionFlags::SQLITE_UTF8
            | FunctionFlags::SQLITE_DETERMINISTIC
            | FunctionFlags::SQLITE_INNOCUOUS,
        |ctx| Ok(key(ctx.get_raw(0).as_str()?)),
    )
}

/// Historical databases can still contain two active names with the same key.
/// Only active matches can be selected. A disabled match prevents recreation.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Matches {
    pub active: Vec<i64>,
    pub inactive: bool,
}

pub fn matches(db: &Connection, kind: &str, parent: Option<i64>, name: &str) -> Result<Matches> {
    let mut statement = db.prepare(
        "SELECT id, active FROM ledger_category
         WHERE kind=?1 AND parent_id IS ?2 AND cents_category_key_v1(name)=?3 ORDER BY id",
    )?;
    let mut rows = statement.query(params![kind, parent, key(name)])?;
    let mut matches = Matches::default();
    while let Some(row) = rows.next()? {
        if row.get::<_, bool>(1)? {
            matches.active.push(row.get(0)?);
        } else {
            matches.inactive = true;
        }
    }
    Ok(matches)
}

/// Retain a legacy collision while editing unrelated fields. New active
/// categories and changes of path cannot introduce another collision.
pub fn conflicts(
    db: &Connection,
    id: Option<i64>,
    kind: &str,
    parent: Option<i64>,
    name: &str,
) -> Result<bool> {
    let ids = matches(db, kind, parent, name)?.active;
    Ok(!ids.is_empty() && !id.is_some_and(|id| ids.contains(&id)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identity_preserves_accents_and_uses_canonical_equivalence() {
        assert_eq!(key("  Óptica\u{a0} DE  Sol "), key("o\u{301}ptica de sol"));
        assert_ne!(key("Óptica"), key("Optica"));
        assert_ne!(key("A B"), key("AB"));
        assert_eq!(key(" \t "), "");
    }
}
