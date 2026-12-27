//! Additive Cents indexes beyond the immutable Django history. Their exact
//! definitions are their receipts, so older backups need no synthetic entries.
use super::{Connection, Transaction, TransactionBehavior, normalize_sql, sqlite_error};
use rusqlite::OptionalExtension;

pub(super) struct Index {
    pub name: &'static str,
    unique: bool,
    on: &'static str,
}
impl Index {
    pub fn sql(&self) -> String {
        let qualifier = if self.unique { "UNIQUE " } else { "" };
        format!("CREATE {qualifier}INDEX {} ON {}", self.name, self.on)
    }

    fn installed(&self, db: &Connection) -> Result<bool, String> {
        let sql: Option<String> = db
            .query_row(
                "SELECT sql FROM sqlite_schema WHERE name=?1 COLLATE NOCASE",
                [self.name],
                |r| r.get(0),
            )
            .optional()
            .map_err(sqlite_error)?;
        if let Some(sql) = sql {
            if normalize_sql(&sql) != normalize_sql(&self.sql()) {
                return Err(format!("Definición inesperada de {}.", self.name));
            }
            return Ok(true);
        }
        Ok(false)
    }

    fn install(&self, db: &Connection) -> Result<(), String> {
        if !self.installed(db)? {
            db.execute(&self.sql(), []).map_err(sqlite_error)?;
        }
        Ok(())
    }

    fn remove(&self, db: &Connection) -> Result<(), String> {
        if self.installed(db)? {
            db.execute(&format!("DROP INDEX {}", self.name), [])
                .map_err(sqlite_error)?;
        }
        Ok(())
    }
}

const COVERING: [Index; 2] = [
    Index {
        name: "cents_v1_category_date",
        unique: false,
        on: "ledger_transaction(category_id,date)",
    },
    Index {
        name: "cents_v1_account_balance",
        unique: false,
        on: "ledger_transaction(archived,account_id,date,kind,amount)",
    },
];
// Date comes first within an account for MAX. Cover status to count pending rows
// without fetching each transaction in booking-date order.
const BANK_ACTIVITY: Index = Index {
    name: "cents_v1_bank_activity",
    unique: false,
    on: "ledger_banktransaction(bank_account_id,booking_date,status)",
};
const ROOT: Index = Index {
    name: "cents_v1_active_root",
    unique: true,
    on: "ledger_category(kind,cents_category_key_v1(name)) WHERE parent_id IS NULL AND active=1",
};
const CHILD: Index = Index {
    name: "cents_v1_active_child",
    unique: true,
    on: "ledger_category(parent_id,kind,cents_category_key_v1(name)) WHERE parent_id IS NOT NULL AND active=1",
};
const PREFERENCES: Index = Index {
    name: "cents_v1_default_preferences",
    unique: true,
    on: "ledger_dashboardpreferences((1)) WHERE user_id IS NULL",
};
const SNAPSHOTS: Index = Index {
    name: "cents_v1_default_snapshot",
    unique: true,
    on: "ledger_monthlydashboardsnapshot(month) WHERE user_id IS NULL",
};

pub(super) fn indexes() -> impl Iterator<Item = &'static Index> {
    COVERING
        .iter()
        .chain([&BANK_ACTIVITY, &ROOT, &CHILD, &PREFERENCES, &SNAPSHOTS])
}

#[derive(Default, Debug, PartialEq, Eq)]
pub struct Collisions {
    pub category_paths: i64,
    pub shared_preferences: i64,
    pub shared_months: i64,
}

/// Count groups, never choose a record or change the user's data.
pub fn inventory(db: &Connection) -> Result<Collisions, String> {
    db.query_row(
        "SELECT
        (SELECT count(*) FROM (SELECT 1 FROM ledger_category NOT INDEXED WHERE active=1
            GROUP BY kind,parent_id,cents_category_key_v1(name) HAVING count(*)>1)),
        (SELECT count(*)>1 FROM ledger_dashboardpreferences WHERE user_id IS NULL),
        (SELECT count(*) FROM (SELECT 1 FROM ledger_monthlydashboardsnapshot WHERE user_id IS NULL
            GROUP BY month HAVING count(*)>1))",
        [],
        |row| {
            Ok(Collisions {
                category_paths: row.get(0)?,
                shared_preferences: row.get(1)?,
                shared_months: row.get(2)?,
            })
        },
    )
    .map_err(sqlite_error)
}

pub(super) fn install(tx: &Transaction<'_>) -> Result<(), String> {
    for index in &COVERING {
        index.install(tx)?;
    }
    BANK_ACTIVITY.install(tx)?;
    let collisions = inventory(tx)?;
    if collisions.shared_preferences == 0 {
        PREFERENCES.install(tx)?;
    }
    if collisions.shared_months == 0 {
        SNAPSHOTS.install(tx)?;
    }
    if collisions.category_paths == 0 && !ROOT.installed(tx)? {
        // A pre-upgrade merge may be the only thing hiding duplicate paths.
        // Leave those ledgers on application checks until undo is safe.
        let protected = tx
            .prepare(
                "SELECT 1 FROM ledger_category WHERE active=1 OR merged_into_id IS NOT NULL
             GROUP BY kind,parent_id,cents_category_key_v1(name) HAVING count(*)>1",
            )
            .and_then(|mut s| s.exists([]))
            .map_err(sqlite_error)?;
        if !protected {
            ROOT.install(tx)?;
            CHILD.install(tx)?;
        }
    }
    Ok(())
}

pub(super) fn verify(db: &Connection) -> Result<(), String> {
    if ROOT.installed(db)? != CHILD.installed(db)?
        || COVERING[0].installed(db)? != COVERING[1].installed(db)?
    {
        return Err("Migración de índices Cents v1 incompleta.".into());
    }
    BANK_ACTIVITY.installed(db)?;
    PREFERENCES.installed(db)?;
    SNAPSHOTS.installed(db)?;
    Ok(())
}

/// A portable import targets an empty ledger and may contain historical
/// collisions. Drop only the owned pair inside the importer's transaction.
pub fn begin_category_import(tx: &Transaction<'_>) -> Result<(), String> {
    if tx
        .prepare("SELECT 1 FROM ledger_category")
        .and_then(|mut s| s.exists([]))
        .map_err(sqlite_error)?
    {
        return Err("El catálogo de destino debe estar vacío.".into());
    }
    verify(tx)?;
    ROOT.remove(tx)?;
    CHILD.remove(tx)
}

pub fn finish_category_import(tx: &Transaction<'_>) -> Result<(), String> {
    install(tx)
}

/// Downgrade in place, keeping writes made by the new application.
pub fn drop_native_indexes(db: &mut Connection) -> Result<(), String> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sqlite_error)?;
    super::verify_snapshot(&tx)?;
    if cents_storage::schema::has_csv_choices(&tx).map_err(sqlite_error)? {
        if tx
            .prepare("SELECT 1 FROM cents_csv_category_choice")
            .and_then(|mut q| q.exists([]))
            .map_err(sqlite_error)?
        {
            return Err("Selecciona u omite las categorías ambiguas del CSV antes de volver a la versión anterior.".into());
        }
        tx.execute("DROP TABLE cents_csv_category_choice", [])
            .map_err(sqlite_error)?;
    }
    for index in indexes() {
        index.remove(&tx)?;
    }
    super::verify_snapshot(&tx)?;
    tx.commit().map_err(sqlite_error)
}
