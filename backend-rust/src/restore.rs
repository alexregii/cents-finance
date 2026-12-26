//! Checks shared by ZIP preview, confirmation and the offline restore command.
use crate::ledger::{calendar::read_ledger_zone, canonical_uuid, history::valid_digest};
use rusqlite::Connection;
use webauthn_rs::prelude::{Passkey, Uuid};

pub fn verify(db: &Connection) -> Result<usize, String> {
    let count = ledger_sqlite_migrations::verify_snapshot(db)?;
    read_ledger_zone(db).map_err(|_| "La zona horaria del libro no es válida.")?;
    let present = |name| {
        db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?1")
            .and_then(|mut q| q.exists([name]))
            .map_err(|_| "No se pudo leer el catálogo de la copia.")
    };
    if present("cents_write_receipt")? && !receipts_valid(db).unwrap_or(false) {
        return Err("La copia contiene un recibo de escritura inválido.".into());
    }
    if present("cents_passkeys")? && !passkeys_valid(db).unwrap_or(false) {
        return Err("La copia contiene una llave de acceso ilegible.".into());
    }
    Ok(count)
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
        for name in ["cents_preferences", "cents_write_receipt", "cents_passkeys"] {
            reject(&db, &format!("CREATE TABLE {name}(id)"), name);
        }
        db.execute_batch(schema::PREFERENCES).unwrap();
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
    fn replays_require_well_formed_receipts_even_when_the_entry_is_gone() {
        let (_dir, db) = snapshot();
        db.execute_batch(schema::WRITE_RECEIPT).unwrap();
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
