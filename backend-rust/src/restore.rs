//! Checks shared by ZIP preview, confirmation and the offline restore command.
use crate::ledger::{
    calendar::read_ledger_zone, canonical_uuid, history::valid_digest, timestamp_utc,
};
use rusqlite::Connection;
use webauthn_rs::prelude::{Passkey, Uuid};

pub fn verify(db: &Connection) -> Result<usize, String> {
    let _snapshot = crate::ledger::read_snapshot(db).map_err(|_| "No se pudo leer la copia.")?;
    let count = ledger_sqlite_migrations::verify_snapshot(db)?;
    validate_fields(db)?;
    if !reconciliations_valid(db).unwrap_or(false) {
        return Err("Hay una conciliación que no cuadra con sus saldos originales.".into());
    }
    if !closes_valid(db).unwrap_or(false) {
        return Err("La copia contiene un cierre de mes ilegible.".into());
    }
    read_ledger_zone(db).map_err(|_| "La zona horaria del libro no es válida.")?;
    let present = |name| {
        cents_storage::schema::has_table(db, name)
            .map_err(|_| "No se pudo leer el catálogo de la copia.")
    };
    if present("cents_write_receipt")? && !receipts_valid(db).unwrap_or(false) {
        return Err("La copia contiene un recibo de escritura inválido.".into());
    }
    if present("cents_csv_category_choice")? && db.prepare(
        "SELECT 1 FROM cents_csv_category_choice c LEFT JOIN ledger_importrow r ON r.id=c.row_id
         WHERE r.id IS NULL OR r.status<>'pending' OR r.category_id IS NOT NULL OR r.transaction_id IS NOT NULL
            OR trim(c.parent)='' OR instr(c.parent,char(0)) OR instr(c.child,char(0))"
        ).and_then(|mut q|q.exists([])).map_err(|_|"No se pudo leer la revisión del CSV.")? {
        return Err("La copia contiene una elección de categoría CSV incoherente.".into());
    }
    if present("cents_passkeys")? && !passkeys_valid(db).unwrap_or(false) {
        return Err("La copia contiene una llave de acceso ilegible.".into());
    }
    Ok(count)
}

// All identifiers come from the schema that verify_snapshot has just matched.
// Do not change the stored representation or coerce imported text to a number.
fn validate_fields(db: &Connection) -> Result<(), String> {
    use crate::ledger::{MAX_TRANSACTION_CENTS, SqlCents, calendar::complete_date};
    use rusqlite::types::ValueRef;
    let catalog_error = |_: rusqlite::Error| "No se pudo leer el catálogo de campos.";
    let mut statement = db.prepare(
        "SELECT t.name, c.name, lower(c.type) FROM sqlite_schema t JOIN pragma_table_info(t.name) c
         WHERE t.type='table' AND (t.name GLOB 'ledger_*' OR t.name='auth_user')
         AND lower(c.type) IN ('bool','date','decimal')"
    ).map_err(catalog_error)?;
    let columns = statement
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(catalog_error)?;
    for column in columns {
        let (table, name, ty) = column.map_err(catalog_error)?;
        let positive = matches!(
            table.as_str(),
            "ledger_transaction" | "ledger_transactionallocation"
        );
        if ty == "decimal" && !positive && table != "ledger_account" {
            // Reconciliations are checked together below. Bank values, ratios and
            // aggregates have their own units and ranges.
            continue;
        }
        let invalid = || format!("Valor no válido en {table}.{name}.");
        let field = format!("\"{name}\"");
        let cast = if ty == "decimal" {
            format!(", CAST({field} AS TEXT)")
        } else {
            String::new()
        };
        let mut stmt = db
            .prepare(&format!(
                "SELECT {field}{cast} FROM \"{table}\" WHERE {field} IS NOT NULL"
            ))
            .map_err(|_| invalid())?;
        let mut rows = stmt.query([]).map_err(|_| invalid())?;
        while let Some(row) = rows.next().map_err(|_| invalid())? {
            let valid = match ty.as_str() {
                "bool" => matches!(row.get_ref(0), Ok(ValueRef::Integer(0 | 1))),
                "date" => row
                    .get_ref(0)
                    .ok()
                    .and_then(|v| v.as_str().ok())
                    .is_some_and(|v| {
                        complete_date(v).is_some() && (name != "month" || v.ends_with("-01"))
                    }),
                _ => {
                    matches!(row.get_ref(0), Ok(ValueRef::Integer(_) | ValueRef::Real(_)))
                        && row.get::<_, SqlCents>(1).is_ok_and(|SqlCents(c)| {
                            c.unsigned_abs() <= MAX_TRANSACTION_CENTS as u128
                                && (!positive || c > 0)
                        })
                }
            };
            if !valid {
                return Err(invalid());
            }
        }
    }
    for (table, invalid) in [
        (
            "transaction",
            "kind NOT IN ('income','expense','transfer_in','transfer_out')",
        ),
        ("account", "kind NOT IN ('checking','savings')"),
        (
            "category",
            "kind NOT IN ('income','expense') OR length(trim(name))=0",
        ),
        (
            "recurringrule",
            "kind NOT IN ('income','expense') OR frequency NOT IN ('monthly','yearly')",
        ),
        (
            "recurringoccurrence",
            "status NOT IN ('pending','confirmed','skipped')",
        ),
        ("importbatch", "status NOT IN ('review','completed')"),
        (
            "importrow",
            "status NOT IN ('pending','imported','skipped')",
        ),
        (
            "banktransaction",
            "status NOT IN ('pending','imported','skipped')",
        ),
        (
            "subscriptionreview",
            "status NOT IN ('accepted','dismissed')",
        ),
        (
            "categorymergeoperation",
            "status NOT IN ('completed','partial','undone')",
        ),
        (
            "categoryruleapplication",
            "status NOT IN ('completed','partial','undone')",
        ),
        (
            "monthlyfinancialaggregate",
            "basis NOT IN ('all','analytics')",
        ),
    ] {
        if db
            .prepare(&format!("SELECT 1 FROM ledger_{table} WHERE {invalid}"))
            .and_then(|mut s| s.exists([]))
            .unwrap_or(true)
        {
            return Err(format!("Estado o tipo no válido en ledger_{table}."));
        }
    }
    Ok(())
}

fn reconciliations_valid(db: &Connection) -> rusqlite::Result<bool> {
    use crate::ledger::{SqlCents, history::reconciliation};
    let mut stmt = db.prepare(
        "SELECT CAST(statement_balance AS TEXT), CAST(ledger_balance AS TEXT),
        CAST(difference AS TEXT),status,created_at FROM ledger_reconciliationsnapshot",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let cents = |i: usize| row.get::<_, SqlCents>(i).map(|amount| amount.0);
        let status = row.get::<_, String>(3)?;
        if reconciliation(cents(0)?, cents(1)?) != Some((cents(2)?, status.as_str()))
            || timestamp_utc(&row.get::<_, String>(4)?).is_none()
        {
            return Ok(false);
        }
    }
    Ok(true)
}

fn closes_valid(db: &Connection) -> rusqlite::Result<bool> {
    use crate::ledger::history::{close_document, close_key};
    let mut stmt = db.prepare(
        "SELECT basis,version,status_at_close,origin,source_digest,request_digest,
        idempotency_key,report,accounts,issues,declarations,created_at FROM ledger_monthlyclose",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let text = |col: &str| row.get::<_, String>(col);
        if !matches!(text("basis")?.as_str(), "all" | "analytics")
            || row.get::<_, i64>("version")? <= 0
            || !matches!(text("status_at_close")?.as_str(), "clean" | "declared")
            || !matches!(text("origin")?.as_str(), "native" | "portable_archive")
            || !valid_digest(&text("source_digest")?)
            || !valid_digest(&text("request_digest")?)
            || close_key(&text("idempotency_key")?).is_none()
            || timestamp_utc(&text("created_at")?).is_none()
        {
            return Ok(false);
        }
        for field in ["report", "accounts", "issues", "declarations"] {
            if !serde_json::from_str(&text(field)?).is_ok_and(|v| close_document(field, &v)) {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

// An archived or deleted movement must still have a receipt to prevent replay.
fn receipts_valid(db: &Connection) -> rusqlite::Result<bool> {
    let mut statement = db
        .prepare("SELECT key, signature, first_id, second_id, reopened FROM cents_write_receipt")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let key = row.get::<_, String>(0)?;
        let first = row.get::<_, i64>(2)?;
        if canonical_uuid(&key).as_ref() != Some(&key)
            || !valid_digest(&row.get::<_, String>(1)?)
            || first <= 0
            || row
                .get::<_, Option<i64>>(3)?
                .is_some_and(|id| id <= 0 || id == first)
            || !matches!(row.get::<_, i64>(4)?, 0 | 1)
        {
            return Ok(false);
        }
    }
    Ok(true)
}

fn passkeys_valid(db: &Connection) -> rusqlite::Result<bool> {
    let mut statement =
        db.prepare("SELECT rp, binding, handle, created_at, credential, name FROM cents_passkeys")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let text = |i: usize| row.get::<_, String>(i);
        if text(0)?.trim().is_empty()
            || !valid_digest(&text(1)?)
            || text(2)?.parse::<Uuid>().is_err()
            || chrono::DateTime::parse_from_rfc3339(&text(3)?).is_err()
            || serde_json::from_str::<Passkey>(&text(4)?).is_err()
            || text(5)?.trim().is_empty()
        {
            return Ok(false);
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use cents_storage::schema;

    fn snapshot() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let mut db = cents_storage::open(dir.path().join("snapshot")).unwrap();
        ledger_sqlite_migrations::migrate(&mut db).unwrap();
        (dir, db)
    }

    fn reject(db: &Connection, sql: &str, message: &str) {
        let transaction = db.unchecked_transaction().unwrap();
        transaction.execute_batch(sql).unwrap();
        let err = verify(db).unwrap_err();
        assert!(err.contains(message), "{err}");
        transaction.rollback().unwrap();
    }

    #[test]
    fn validates_migration_history_and_first_use_tables_without_creating_them() {
        let (_dir, db) = snapshot();
        let changes = db.total_changes();
        db.execute_batch("PRAGMA query_only=ON").unwrap();
        assert_eq!(verify(&db), Ok(39));
        assert_eq!(changes, db.total_changes());
        db.execute_batch("PRAGMA query_only=OFF").unwrap();
        reject(&db, "DROP TABLE django_migrations", "django_migrations");
        reject(
            &db,
            "DELETE FROM django_migrations WHERE id=(SELECT max(id) FROM django_migrations)",
            "incompleto",
        );
        reject(
            &db,
            "DELETE FROM django_migrations WHERE app='ledger' AND name LIKE '0002%'",
            "Historial",
        );
        for name in [
            "cents_preferences",
            "cents_write_receipt",
            "cents_passkeys",
            "cents_csv_category_choice",
        ] {
            reject(&db, &format!("CREATE TABLE {name}(id)"), name);
        }
        db.execute_batch(&schema::PREFERENCES.replace("cents_preferences", "CENTS_PREFERENCES"))
            .unwrap();
        assert!(verify(&db).unwrap_err().contains("zona horaria"));
        db.execute(
            "INSERT INTO cents_preferences VALUES(1,'Europe/Madrid')",
            [],
        )
        .unwrap();
        reject(
            &db,
            "UPDATE cents_preferences SET time_zone='Invalid/Zone'",
            "zona horaria",
        );
        assert_eq!(verify(&db), Ok(39));
    }

    #[test]
    fn historical_balances_and_restored_fields_are_validated_without_recomputing_history() {
        let (_dir, db) = snapshot();
        db.execute_batch(include_str!("../tests/fixtures/restore-attachment.sql"))
            .unwrap();
        db.execute_batch("UPDATE ledger_account SET opening_balance=-10.23;
          INSERT INTO ledger_reconciliationsnapshot(date,statement_balance,ledger_balance,difference,status,created_at,account_id)
            VALUES('2024-02-29',-10,0,-10,'difference',datetime('now'),1)").unwrap();
        assert_eq!(verify(&db), Ok(39));
        reject(
            &db,
            "UPDATE ledger_reconciliationsnapshot SET created_at='bad'",
            "conciliación",
        );
        db.execute_batch("INSERT INTO ledger_monthlyclose(month,basis,version,status_at_close,origin,source_digest,idempotency_key,request_digest,report,accounts,issues,declarations,correction_reason,created_at)
          VALUES('2024-02-01','all',1,'clean','native',lower(hex(zeroblob(32))),lower(hex(zeroblob(16))),lower(hex(zeroblob(32))),'{}','[]','[]','[]','','2024-03-01 01:23:45.123456')").unwrap();
        assert_eq!(verify(&db), Ok(39));
        reject(
            &db,
            "UPDATE ledger_monthlyclose SET created_at='bad'",
            "cierre",
        );
        for (change, name) in [
            ("archived=2", "archived"),
            ("date='2026-02-29'", "date"),
            ("amount='bad'", "amount"),
            ("amount=1.001", "amount"),
            ("amount=-1", "amount"),
            ("kind='other'", "transaction"),
        ] {
            reject(
                &db,
                &format!("UPDATE ledger_transaction SET {change}"),
                name,
            );
        }
        reject(
            &db,
            "UPDATE ledger_reconciliationsnapshot SET status='reconciled'",
            "conciliación",
        );
        reject(
            &db,
            "UPDATE ledger_reconciliationsnapshot SET difference=10",
            "conciliación",
        );
    }

    #[test]
    fn replays_require_well_formed_receipts_even_when_the_entry_is_gone() {
        let (_dir, db) = snapshot();
        db.execute_batch(
            &schema::WRITE_RECEIPT.replace("cents_write_receipt", "CENTS_WRITE_RECEIPT"),
        )
        .unwrap();
        db.execute("INSERT INTO cents_write_receipt VALUES('00000000-0000-4000-8000-000000000001',?1,42,NULL,0)", ["a".repeat(64)]).unwrap();
        assert_eq!(verify(&db), Ok(39));
        for change in [
            "key='oops'",
            "signature=''",
            "first_id=0",
            "second_id=42",
            "second_id=-3",
            "reopened=2",
        ] {
            reject(
                &db,
                &format!("UPDATE cents_write_receipt SET {change}"),
                "recibo",
            );
        }
        db.execute("UPDATE cents_write_receipt SET second_id=43,reopened=1", [])
            .unwrap();
        assert_eq!(verify(&db), Ok(39));
    }

    #[test]
    fn passkey_data_must_be_readable_by_the_login_reader() {
        let (_dir, db) = snapshot();
        db.execute_batch(schema::PASSKEYS).unwrap();
        assert_eq!(verify(&db), Ok(39));
        db.execute_batch("INSERT INTO auth_user(id,password,is_superuser,username,last_name,email,is_staff,is_active,date_joined,first_name)
            VALUES(1,'!',0,'test','','',0,1,datetime('now'),'')").unwrap();
        db.execute("INSERT INTO cents_passkeys(owner,rp,binding,handle,name,created_at,credential)
          VALUES(1,'localhost',?1,'00000000-0000-4000-8000-000000000001','Test','2026-01-01T10:00:00Z','{}')", ["1".repeat(64)]).unwrap();
        assert!(verify(&db).unwrap_err().contains("llave de acceso"));
    }
}
