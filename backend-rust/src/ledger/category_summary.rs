//! One read model for the category shown on transactions, budgets and dashboards.
use rusqlite::{Connection, Row};
use serde_json::{Value, json};

const COLUMNS: &str = "
    SELECT c.id, c.name, c.kind, c.color, c.icon, c.active, c.parent_id,
           c.exclude_from_analytics, c.sort_order, c.is_favorite, c.merged_into_id,
           c.deactivated_at, parent.name AS parent_name,
           (SELECT COUNT(*) FROM ledger_category WHERE parent_id = c.id) AS child_count";
const CATEGORIES: &str = "
    FROM ledger_category c LEFT JOIN ledger_category parent ON parent.id = c.parent_id";

// A few references can use the indexes instead of scanning the entire ledger.
fn indexed() -> String {
    format!(
        "{COLUMNS},
           (SELECT COUNT(*) FROM ledger_transaction WHERE category_id = c.id)
             + (SELECT COUNT(DISTINCT transaction_id) FROM ledger_transactionallocation
                WHERE category_id = c.id) AS transaction_count,
           (SELECT MAX(date) FROM ledger_transaction WHERE category_id = c.id) AS direct_last,
           (SELECT MAX(tx.date) FROM ledger_transactionallocation a
            JOIN ledger_transaction tx ON tx.id = a.transaction_id
            WHERE a.category_id = c.id) AS allocation_last
    {CATEGORIES}"
    )
}

// Full catalogs aggregate the ledger in one sequential pass, including archived
// transactions. Only the transaction list ignores splits with a missing movement.
pub enum CategoryList {
    Active(ParentName),
    ActiveByName,
    Settings,
    ByName,
    Transactions,
}

impl CategoryList {
    pub fn load(self, connection: &Connection) -> rusqlite::Result<Vec<CategorySummary>> {
        let join = if matches!(self, Self::Transactions) {
            "JOIN"
        } else {
            "LEFT JOIN"
        };
        let (parent, selection) = match self {
            Self::Active(parent) => (parent, "WHERE c.active = 1 ORDER BY c.id"),
            Self::Settings => (
                ParentName::BlankIfMissing,
                "ORDER BY c.kind, parent.sort_order, c.sort_order, c.name, c.id",
            ),
            Self::ActiveByName => (
                ParentName::Optional,
                "WHERE c.active = 1 ORDER BY c.kind, parent.name, c.name, c.id",
            ),
            Self::ByName => (
                ParentName::Optional,
                "ORDER BY c.kind, parent.name, c.name, c.id",
            ),
            Self::Transactions => (ParentName::Optional, ""),
        };
        let sql = format!(
            "{COLUMNS},
               coalesce(direct.n, 0) + coalesce(parts.n, 0) AS transaction_count,
               direct.last AS direct_last, parts.last AS allocation_last
            {CATEGORIES}
            LEFT JOIN (
                SELECT category_id, COUNT(*) AS n, MAX(date) AS last
                FROM ledger_transaction NOT INDEXED
                WHERE category_id IS NOT NULL GROUP BY category_id
            ) direct ON direct.category_id = c.id
            LEFT JOIN (
                SELECT a.category_id, COUNT(DISTINCT a.transaction_id) AS n, MAX(tx.date) AS last
                FROM ledger_transactionallocation a
                {join} ledger_transaction tx ON tx.id = a.transaction_id
                WHERE a.category_id IS NOT NULL GROUP BY a.category_id
            ) parts ON parts.category_id = c.id
            {selection}"
        );
        connection
            .prepare(&sql)?
            .query_map([], |row| CategorySummary::from_row(row, parent))?
            .collect()
    }
}

/// Historical differences when the parent is missing or has an empty name.
#[derive(Clone, Copy)]
pub enum ParentName {
    Optional,
    RequireLinked,
    BlankIfMissing,
    IgnoreEmpty,
}

impl ParentName {
    pub fn display(
        self,
        name: &str,
        parent_id: Option<i64>,
        parent_name: Option<&str>,
    ) -> rusqlite::Result<String> {
        Ok(match (self, parent_name) {
            (ParentName::RequireLinked, None) if parent_id.is_some() => {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            (ParentName::BlankIfMissing, None) if parent_id.is_some() => format!(" · {name}"),
            (ParentName::IgnoreEmpty, Some("")) => name.to_owned(),
            (_, Some(prefix)) => format!("{prefix} · {name}"),
            (_, None) => name.to_owned(),
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CategorySummary {
    pub id: i64,
    pub name: String,
    pub display_name: String,
    pub kind: String,
    pub color: String,
    pub icon: String,
    pub active: bool,
    pub parent_id: Option<i64>,
    pub exclude_from_analytics: bool,
    pub sort_order: i64,
    pub is_favorite: bool,
    pub merged_into: Option<i64>,
    pub deactivated_at: Option<String>,
    pub transaction_count: i64,
    pub child_count: i64,
    pub last_used_at: Option<String>,
}

impl CategorySummary {
    pub fn load(connection: &Connection, id: i64, parent: ParentName) -> rusqlite::Result<Self> {
        connection
            .prepare(&format!("{} WHERE c.id = ?1", indexed()))?
            .query_row([id], |row| Self::from_row(row, parent))
    }

    pub fn for_ids(
        connection: &Connection,
        ids: &[i64],
        parent: ParentName,
    ) -> rusqlite::Result<Vec<Self>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        connection
            .prepare(&format!(
                "{} WHERE c.id IN (SELECT value FROM json_each(?1))",
                indexed()
            ))?
            .query_map([json!(ids).to_string()], |row| Self::from_row(row, parent))?
            .collect()
    }

    fn from_row(row: &Row<'_>, parent: ParentName) -> rusqlite::Result<Self> {
        let name: String = row.get("name")?;
        let parent_id: Option<i64> = row.get("parent_id")?;
        let parent_name: Option<String> = row.get("parent_name")?;
        let display_name = parent.display(&name, parent_id, parent_name.as_deref())?;
        let direct: Option<String> = row.get("direct_last")?;
        let allocated: Option<String> = row.get("allocation_last")?;
        Ok(Self {
            id: row.get("id")?,
            name,
            display_name,
            kind: row.get("kind")?,
            color: row.get("color")?,
            icon: row.get("icon")?,
            active: row.get("active")?,
            parent_id,
            exclude_from_analytics: row.get("exclude_from_analytics")?,
            sort_order: row.get("sort_order")?,
            is_favorite: row.get("is_favorite")?,
            merged_into: row.get("merged_into_id")?,
            deactivated_at: row.get("deactivated_at")?,
            transaction_count: row.get("transaction_count")?,
            child_count: row.get("child_count")?,
            last_used_at: direct.max(allocated),
        })
    }

    pub fn api_json(&self, localize_datetime: &dyn Fn(&str) -> String) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "display_name": self.display_name,
            "kind": self.kind,
            "color": self.color,
            "icon": self.icon,
            "active": self.active,
            "parent_id": self.parent_id,
            "exclude_from_analytics": self.exclude_from_analytics,
            "sort_order": self.sort_order,
            "is_favorite": self.is_favorite,
            "merged_into": self.merged_into,
            "deactivated_at": self.deactivated_at.as_deref().map(localize_datetime).unwrap_or_default(),
            "transaction_count": self.transaction_count,
            "child_count": self.child_count,
            "last_used_at": self.last_used_at.as_deref().unwrap_or_default(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn category_usage_counts_distinct_allocated_transactions_and_keeps_parent_contracts() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("
            CREATE TABLE ledger_category(id INTEGER PRIMARY KEY, name, kind, color, icon, active,
                parent_id, exclude_from_analytics, sort_order, is_favorite, merged_into_id, deactivated_at);
            CREATE TABLE ledger_transaction(id INTEGER PRIMARY KEY, category_id, date);
            CREATE TABLE ledger_transactionallocation(transaction_id, category_id);
            INSERT INTO ledger_category VALUES
              (1, '', 'expense', '', '', 0, NULL, 0, 0, 0, NULL, NULL),
              (2, 'Taxi', 'expense', '', '', 1, 1, 0, 0, 0, NULL, 'stored');
            INSERT INTO ledger_transaction VALUES (1, 2, '2026-03-01'), (2, NULL, '2026-03-02');
            INSERT INTO ledger_transactionallocation VALUES (2, 2), (2, 2);
        ").unwrap();

        let all = CategoryList::ByName.load(&db).unwrap();
        assert_eq!(
            all.iter().map(|category| category.id).collect::<Vec<_>>(),
            [1, 2]
        );
        assert!(!all[0].active);
        assert_eq!(all[1].display_name, " · Taxi");
        let active = CategoryList::Active(ParentName::RequireLinked)
            .load(&db)
            .unwrap();
        assert_eq!(active.len(), 1);
        let payload = active[0].api_json(&|raw| format!("local:{raw}"));
        assert_eq!(payload["transaction_count"], 2);
        assert_eq!(payload["last_used_at"], "2026-03-02");
        assert_eq!(payload["deactivated_at"], "local:stored");
        assert_eq!(payload["display_name"], " · Taxi");
        let load = |parent| CategorySummary::load(&db, 2, parent);
        assert_eq!(load(ParentName::IgnoreEmpty).unwrap().display_name, "Taxi");
        assert_eq!(
            CategorySummary::load(&db, 1, ParentName::Optional)
                .unwrap()
                .child_count,
            1
        );
        assert_eq!(all[1], load(ParentName::Optional).unwrap());
        assert_eq!(active[0], all[1]);
        db.execute(
            "INSERT INTO ledger_transactionallocation VALUES (99, 2)",
            [],
        )
        .unwrap();
        let catalog = CategoryList::ByName.load(&db).unwrap();
        assert_eq!(catalog[1].transaction_count, 3);
        assert_eq!(catalog[1], load(ParentName::Optional).unwrap());
        let transactions = CategoryList::Transactions.load(&db).unwrap();
        assert_eq!(transactions.iter().find(|row| row.id == 2), Some(&all[1]));

        db.execute("DELETE FROM ledger_category WHERE id = 1", [])
            .unwrap();
        assert!(matches!(
            load(ParentName::RequireLinked),
            Err(rusqlite::Error::QueryReturnedNoRows)
        ));
        assert_eq!(load(ParentName::Optional).unwrap().display_name, "Taxi");
        assert_eq!(
            CategoryList::Settings.load(&db).unwrap()[0].display_name,
            " · Taxi"
        );
    }
}
