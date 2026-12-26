//! Movement, allocation and refund facts used by financial reports and Excel.
use super::transactions::{MOVEMENT_COLUMNS, movement_from_row};
use super::{
    AllocationPart, CategoryAmount, Cents, LedgerError, LinkedRefund, Movement, RefundAllocation,
    SqlCents, percentage_tenths,
};
use rusqlite::{Connection, Result, params};
use std::collections::{BTreeMap, BTreeSet, HashMap};

pub struct Entry {
    pub movement: Movement,
    pub refund_for_id: Option<i64>,
    pub(crate) description: String,
    pub(crate) recurring_occurrence_id: Option<i64>,
}

pub(crate) fn merchant_name(description: &str) -> &str {
    match description.trim() {
        "" => "Sin concepto",
        name => name,
    }
}

pub(crate) enum Report {
    Dashboard,
    Statistics,
    Monthly,
}

fn period_ids(report: &Report) -> &'static str {
    match report {
        Report::Dashboard => "WITH window AS (
                SELECT id,kind,refund_for_id FROM ledger_transaction
                WHERE archived=0 AND kind IN ('income','expense') AND date BETWEEN ?1 AND ?2
            ), initial AS (
                SELECT * FROM window
                UNION SELECT id,kind,refund_for_id FROM ledger_transaction
                      WHERE archived=0 AND kind IN ('income','expense')
                        AND id IN (SELECT refund_for_id FROM window WHERE refund_for_id IS NOT NULL)
            ), targets AS (
                SELECT id FROM initial WHERE kind='expense'
                UNION SELECT refund_for_id FROM initial WHERE refund_for_id IS NOT NULL
            )
            SELECT id FROM initial
            UNION SELECT id FROM targets
            UNION SELECT id FROM ledger_transaction WHERE archived=0 AND kind='income'
                  AND refund_for_id IN (SELECT id FROM targets)",
        // Materialize the sparse links before looking up either side by id.
        // Otherwise ANALYZE can produce a scan by kind for each purchase.
        Report::Statistics | Report::Monthly => "WITH window AS MATERIALIZED (
                SELECT id,kind,refund_for_id FROM ledger_transaction
                WHERE archived=0 AND kind IN ('income','expense') AND date BETWEEN ?1 AND ?2
            ), targets AS (
                SELECT id FROM window WHERE kind='expense'
                UNION SELECT refund_for_id FROM window WHERE kind='income' AND refund_for_id IS NOT NULL
            ), links AS MATERIALIZED (
                SELECT id,refund_for_id FROM ledger_transaction
                WHERE refund_for_id IN (SELECT id FROM targets)
            )
            SELECT id FROM window
            UNION SELECT id FROM targets
            UNION SELECT r.id FROM links l
                CROSS JOIN ledger_transaction e ON e.id=l.refund_for_id AND e.kind='expense'
                CROSS JOIN ledger_transaction r ON r.id=l.id
                WHERE likely(r.archived=0) AND r.kind='income'
                  AND ((e.archived=0 AND e.date BETWEEN ?1 AND ?2)
                       OR (r.date>=e.date AND r.date<?1))",
    }
}

// A purchase needs every linked refund, even later ones. An in-window
// refund also needs earlier returns against the same purchase to calculate
// the excess correctly. Never count that earlier activity in this window.
pub(crate) fn period(
    db: &Connection,
    start: &str,
    end: &str,
    report: Report,
) -> Result<(BTreeMap<i64, Entry>, Vec<LinkedRefund>)> {
    let ids = period_ids(&report);
    let fields = match report {
        Report::Dashboard => "'', t.recurring_occurrence_id",
        Report::Statistics => {
            "CASE WHEN t.date BETWEEN ?1 AND ?2 AND t.archived=0 THEN t.description ELSE '' END, NULL"
        }
        Report::Monthly => {
            "CASE WHEN t.date BETWEEN ?1 AND ?2 AND t.kind='expense' THEN t.description ELSE '' END, NULL"
        }
    };
    let mut items = read(db, Some(ids), fields, params![start, end])?;
    for entry in items.values_mut() {
        let movement = &mut entry.movement;
        if movement.allocations.is_empty() {
            movement.allocations.push(AllocationPart {
                id: 0,
                category_id: movement.category_id,
                amount: movement.amount,
                position: 0,
            });
        }
    }
    // A row loaded solely as a target can itself reference an older purchase.
    // Only the links selected by this report may consume the purchase balance.
    let in_window = |row: &Entry| (start..=end).contains(&row.movement.date.as_str());
    let mut refunds = Vec::new();
    for row in items.values() {
        let Some(id) = row.refund_target() else {
            continue;
        };
        let Some(target) = items.get(&id) else {
            if matches!(report, Report::Statistics) && in_window(row) {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            continue;
        };
        let include = match report {
            Report::Dashboard => true,
            Report::Statistics | Report::Monthly => {
                in_window(row)
                    || (target.movement.kind == "expense"
                        && ((!target.movement.archived && in_window(target))
                            || (row.movement.date.as_str() < start
                                && row.movement.date >= target.movement.date)))
            }
        };
        if include {
            refunds.push(row.linked_to(target));
        }
    }
    Ok((items, refunds))
}

pub(crate) fn money_error(error: &rusqlite::Error) -> Option<&super::LedgerError> {
    match error {
        rusqlite::Error::FromSqlConversionFailure(_, _, source) => source.downcast_ref(),
        _ => None,
    }
}

/// Excel also validates archived records on a complete export. A selection includes
/// its refund targets and their other refunds, without unrelated transactions.
pub fn workbook(
    db: &Connection,
    selected: Option<&[i64]>,
    targets: &BTreeSet<i64>,
) -> Result<BTreeMap<i64, Entry>> {
    let Some(ids) = selected else {
        return read(db, None, "'', NULL", []);
    };
    read(
        db,
        Some(
            "SELECT value FROM json_each(?1)
         UNION SELECT value FROM json_each(?2)
         UNION SELECT id FROM ledger_transaction WHERE archived=0 AND kind='income'
               AND refund_for_id IN (SELECT value FROM json_each(?2))",
        ),
        "'', NULL",
        params![
            serde_json::json!(ids).to_string(),
            serde_json::json!(targets).to_string()
        ],
    )
}

fn read(
    db: &Connection,
    ids: Option<&str>,
    fields: &str,
    params: impl rusqlite::Params,
) -> Result<BTreeMap<i64, Entry>> {
    let filter = ids
        .map(|sql| format!("WHERE t.id IN ({sql})"))
        .unwrap_or_default();
    let mut statement = db.prepare(&format!(
        "SELECT {MOVEMENT_COLUMNS},t.refund_for_id,{fields},
                a.id,a.category_id,CAST(a.amount AS TEXT),a.position
         FROM ledger_transaction t
         LEFT JOIN ledger_transactionallocation a ON a.transaction_id=t.id
         {filter} ORDER BY t.id,a.position,a.id"
    ))?;
    let mut entries = BTreeMap::new();
    let mut rows = statement.query(params)?;
    while let Some(row) = rows.next()? {
        let id = row.get(0)?;
        let entry = match entries.entry(id) {
            std::collections::btree_map::Entry::Occupied(slot) => slot.into_mut(),
            std::collections::btree_map::Entry::Vacant(slot) => slot.insert(Entry {
                movement: movement_from_row(row, id)?,
                refund_for_id: row.get(9)?,
                description: row.get(10)?,
                recurring_occurrence_id: row.get(11)?,
            }),
        };
        if let Some(id) = row.get(12)? {
            entry.movement.allocations.push(AllocationPart {
                id,
                category_id: row.get(13)?,
                amount: row.get::<_, SqlCents>(14)?.0,
                position: row.get(15)?,
            });
        }
    }
    Ok(entries)
}

impl Entry {
    pub fn refund_target(&self) -> Option<i64> {
        self.refund_for_id
            .filter(|_| self.movement.kind == "income" && !self.movement.archived)
    }

    pub fn linked_to(&self, expense: &Self) -> LinkedRefund {
        LinkedRefund {
            refund: self.movement.clone(),
            expense: expense.movement.clone(),
        }
    }
}

pub fn category_in_reporting_basis(excluded_from_analytics: Option<bool>, basis: &str) -> bool {
    if basis == "all" {
        true
    } else if basis == "excluded" {
        excluded_from_analytics.unwrap_or(false)
    } else {
        !excluded_from_analytics.unwrap_or(false)
    }
}

/// A report looks up the same categories for purchases, splits and refunds.
pub(crate) struct Categories(HashMap<i64, Category>);

struct Category {
    name: String,
    color: String,
    parent_id: Option<i64>,
    excluded: bool,
}

#[derive(Default)]
pub(crate) struct CategoryFacts {
    pub category_id: Option<i64>,
    pub category_name: String,
    pub family_id: Option<i64>,
    pub family_name: String,
    pub color: String,
    pub direct: bool,
    pub gross_expense: Cents,
    pub refunds_applied: Cents,
}

impl Categories {
    pub fn load(db: &Connection) -> Result<Self> {
        db.prepare("SELECT id,name,color,parent_id,exclude_from_analytics FROM ledger_category")?
            .query_map([], |row| {
                Ok((
                    row.get(0)?,
                    Category {
                        name: row.get(1)?,
                        color: row.get(2)?,
                        parent_id: row.get(3)?,
                        excluded: row.get(4)?,
                    },
                ))
            })?
            .collect::<Result<_>>()
            .map(Self)
    }

    pub fn allows(&self, id: Option<i64>, basis: &str) -> bool {
        category_in_reporting_basis(id.and_then(|id| self.0.get(&id)).map(|c| c.excluded), basis)
    }

    pub fn label(&self, id: Option<i64>) -> String {
        let Some(category) = id.and_then(|id| self.0.get(&id)) else {
            return "Sin categoría".into();
        };
        match category.parent_id.and_then(|id| self.0.get(&id)) {
            Some(parent) => format!("{} · {}", parent.name, category.name),
            None => category.name.clone(),
        }
    }

    pub(crate) fn family_id(&self, id: Option<i64>) -> Option<i64> {
        id.and_then(|id| self.0.get(&id)?.parent_id.or(Some(id)))
    }

    pub fn facts(&self, category_id: Option<i64>) -> CategoryFacts {
        let Some(category) = category_id.and_then(|id| self.0.get(&id)) else {
            return CategoryFacts {
                category_id,
                category_name: "Sin categoría".into(),
                family_name: "Sin categoría".into(),
                color: "#8e8e93".into(),
                ..CategoryFacts::default()
            };
        };
        let parent = category
            .parent_id
            .and_then(|id| self.0.get(&id))
            .unwrap_or(category);
        CategoryFacts {
            category_id,
            category_name: category.name.clone(),
            family_id: self.family_id(category_id),
            family_name: parent.name.clone(),
            color: parent.color.clone(),
            direct: category.parent_id.is_none(),
            ..CategoryFacts::default()
        }
    }
}

/// Statistics and its income drill-down must count the same parts. A refund
/// contributes only its excess on the day of the refund, never the portion
/// allocated back to the original purchase.
pub(crate) fn income_parts<'a>(
    entries: &'a BTreeMap<i64, Entry>,
    refunds: &'a [RefundAllocation],
    from: &'a str,
    to: &'a str,
    allowed: impl Fn(Option<i64>) -> bool + Copy + 'a,
) -> impl Iterator<Item = (&'a Movement, CategoryAmount)> {
    let ordinary = entries
        .values()
        .filter(|entry| entry.movement.kind == "income" && entry.refund_for_id.is_none())
        .flat_map(move |entry| {
            entry
                .movement
                .allocations
                .iter()
                .filter(move |part| allowed(part.category_id))
                .map(move |part| (&entry.movement, (part.category_id, part.amount)))
        });
    let excess = refunds.iter().flat_map(move |allocation| {
        allocation
            .extras(allowed)
            .map(move |part| (&allocation.refund, part))
    });
    ordinary
        .chain(excess)
        .filter(move |(movement, (_, amount))| {
            !movement.archived && (from..=to).contains(&movement.date.as_str()) && *amount != 0
        })
}

impl RefundAllocation {
    /// The ledger allocates every excess cent to its reporting category.
    pub(crate) fn extras(
        &self,
        allowed: impl Fn(Option<i64>) -> bool,
    ) -> impl Iterator<Item = CategoryAmount> {
        self.extra_by_category
            .iter()
            .copied()
            .filter(move |(category, _)| allowed(*category))
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct Subcategory {
    pub category_id: Option<i64>,
    pub name: String,
    pub gross_expense: Cents,
    pub refunds_applied: Cents,
    pub net_expense: Cents,
    pub percentage_tenths: i128,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct Family {
    pub family_id: Option<i64>,
    pub family_name: String,
    pub color: String,
    pub gross_expense: Cents,
    pub refunds_applied: Cents,
    pub net_expense: Cents,
    pub percentage_tenths: i128,
    pub subcategories: Vec<Subcategory>,
}

/// Stored reports sort tied families by their JSON key. Live reports
/// retain numeric id order. All totals and percentages share one calculation.
pub(crate) fn family_categories<K: Ord>(
    rows: impl Iterator<Item = CategoryFacts>,
    key: impl Fn(Option<i64>) -> K,
) -> Result<Vec<Family>, LedgerError> {
    let mut families = BTreeMap::<K, Family>::new();
    let mut total: Cents = 0;
    for row in rows {
        let net = row
            .gross_expense
            .checked_sub(row.refunds_applied)
            .ok_or(LedgerError::Overflow)?;
        total = total.checked_add(net).ok_or(LedgerError::Overflow)?;
        let family = families
            .entry(key(row.family_id))
            .or_insert_with(|| Family {
                family_id: row.family_id,
                family_name: row.family_name.clone(),
                color: row.color.clone(),
                ..Family::default()
            });
        family.gross_expense = family
            .gross_expense
            .checked_add(row.gross_expense)
            .ok_or(LedgerError::Overflow)?;
        family.refunds_applied = family
            .refunds_applied
            .checked_add(row.refunds_applied)
            .ok_or(LedgerError::Overflow)?;
        family.net_expense = family
            .net_expense
            .checked_add(net)
            .ok_or(LedgerError::Overflow)?;
        family.subcategories.push(Subcategory {
            category_id: row.category_id,
            name: if row.direct {
                "Sin subcategoría".into()
            } else {
                row.category_name
            },
            gross_expense: row.gross_expense,
            refunds_applied: row.refunds_applied,
            net_expense: net,
            percentage_tenths: 0,
        });
    }
    let mut result = Vec::new();
    for mut family in families
        .into_values()
        .filter(|family| family.net_expense > 0)
    {
        family.percentage_tenths = percentage_tenths(family.net_expense, total)?;
        for subcategory in &mut family.subcategories {
            subcategory.percentage_tenths =
                percentage_tenths(subcategory.net_expense, family.net_expense)?;
        }
        family.subcategories.sort_by(|left, right| {
            right
                .net_expense
                .cmp(&left.net_expense)
                .then_with(|| left.name.cmp(&right.name))
        });
        result.push(family);
    }
    result.sort_by(|left, right| {
        right
            .net_expense
            .cmp(&left.net_expense)
            .then_with(|| left.family_name.cmp(&right.family_name))
    });
    Ok(result)
}

impl Family {
    pub fn json(
        &self,
        money: impl Fn(Cents) -> serde_json::Value,
        percent: impl Fn(i128) -> serde_json::Value,
    ) -> serde_json::Value {
        let children = self.subcategories.iter().map(|row| serde_json::json!({
            "category_id":row.category_id, "name":row.name,
            "gross_expense":money(row.gross_expense), "refunds_applied":money(row.refunds_applied),
            "net_expense":money(row.net_expense), "percentage_of_family":percent(row.percentage_tenths)
        })).collect::<Vec<_>>();
        serde_json::json!({
            "family_id":self.family_id, "family_name":self.family_name, "color":self.color,
            "gross_expense":money(self.gross_expense), "refunds_applied":money(self.refunds_applied),
            "net_expense":money(self.net_expense), "percentage":percent(self.percentage_tenths),
            "subcategories":children
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{Report, period_ids};
    use rusqlite::{Connection, StatementStatus};

    fn ledger(dir: &tempfile::TempDir) -> Connection {
        let mut db = Connection::open(dir.path().join("period.sqlite3")).unwrap();
        ledger_sqlite_migrations::migrate(&mut db).unwrap();
        db.execute_batch(
            "INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
             VALUES (1,'Uno','checking',0,1,'#eee','2024-01-01');",
        )
        .unwrap();
        db
    }

    fn assert_period(db: &Connection, dates: [&str; 2], expected: &[i64], budget: i32) {
        let mut query = db.prepare(period_ids(&Report::Statistics)).unwrap();
        let mut matches = query
            .query_map(dates, |r| r.get::<_, i64>(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        matches.sort_unstable();
        assert_eq!(matches, expected);
        let steps = query.get_status(StatementStatus::VmStep);
        assert!(steps < budget, "{dates:?}: {steps} SQLite steps");
    }

    #[test]
    fn small_period_avoids_scanning_unrelated_history() {
        let dir = tempfile::tempdir().unwrap();
        let db = ledger(&dir);
        db.execute_batch(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<8192)
             INSERT INTO ledger_transaction(id,kind,amount,date,description,notes,source,fingerprint,
                  archived,created_at,updated_at,account_id,allocation_revision,refund_for_id)
             SELECT i, CASE WHEN i IN (1,4) THEN 'expense' ELSE 'income' END, 1,
                  CASE i WHEN 1 THEN '2025-01-01' WHEN 2 THEN '2025-02-01'
                         WHEN 3 THEN '2025-03-01' WHEN 4 THEN '2025-03-02' ELSE '2024-01-01' END,
                  '','','manual','',0,'2024-01-01','2024-01-01',1,0,
                  CASE WHEN i IN (2,3) THEN 1 END FROM n;",
        ).unwrap();
        for (setup, expected) in [
            ("", &[1, 2, 3, 4][..]),
            ("ANALYZE", &[1, 2, 3, 4]),
            (
                "UPDATE ledger_transaction SET refund_for_id=NULL WHERE id IN (2,3); ANALYZE",
                &[3, 4],
            ),
            (
                "UPDATE ledger_transaction SET archived=1 WHERE id>400;
                 UPDATE ledger_transaction SET date='2025-03-03', kind='expense' WHERE id IN (5,6,7);
                 ANALYZE",
                &[3, 4, 5, 6, 7],
            ),
        ] {
            db.execute_batch(setup).unwrap();
            assert_period(&db, ["2025-03-01", "2025-03-31"], expected, 8192);
        }
    }

    #[test]
    fn annual_report_keeps_later_refunds_without_scanning_income_per_purchase() {
        let dir = tempfile::tempdir().unwrap();
        let db = ledger(&dir);
        // Spread ten years of unrelated activity across distinct dates so
        // ANALYZE sees a selective date index and sparse refund links.
        db.execute_batch(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<25000)
             INSERT INTO ledger_transaction(id,kind,amount,date,description,notes,source,fingerprint,
                  archived,created_at,updated_at,account_id,allocation_revision,refund_for_id)
             SELECT i, CASE WHEN i>24875 OR (i>2500 AND i%7=0) THEN 'income' ELSE 'expense' END, 1,
                  CASE WHEN i>24875 THEN '2026-01-02'
                       WHEN i<=2500 THEN date('2025-01-01','+'||(i%365)||' days')
                       ELSE date('2015-01-01','+'||(i%3650)||' days') END,
                  '','','manual','',0,'2026-01-02','2026-01-02',1,0,
                  CASE WHEN i>24875 THEN i-24875 END FROM n;",
        ).unwrap();
        let expected = (1..=2500).chain(24876..=25000).collect::<Vec<_>>();
        let check = || assert_period(&db, ["2025-01-01", "2025-12-31"], &expected, 1_000_000);
        check();
        db.execute_batch("ANALYZE").unwrap();
        check();
    }
}
