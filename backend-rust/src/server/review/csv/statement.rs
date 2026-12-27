use super::{FormError, batch_json, field_id, file_error, missing_file, storage};
use csv_import::{Layout, inspect_statement, load_profile, queue_statement};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

fn changed() -> FormError {
    file_error(
        "confirmation",
        "Vuelve a comprobar la vista previa del CSV.",
    )
}

pub fn statement(
    db: &mut Connection,
    fields: &Map<String, Value>,
    file: Option<(&str, &[u8])>,
    preview: bool,
) -> Result<Value, FormError> {
    let (name, bytes) = file.ok_or_else(missing_file)?;
    if fields.contains_key("template")
        || (preview && (fields.contains_key("confirmed") || fields.contains_key("preview_id")))
    {
        return Err(changed());
    }
    let layout: Layout = serde_json::from_str(
        fields
            .get("layout")
            .and_then(Value::as_str)
            .ok_or_else(changed)?,
    )
    .map_err(|_| file_error("headers", "Comprueba las columnas seleccionadas."))?;
    let account = field_id(fields, "account").ok_or_else(changed)?;
    let fail = |error| FormError::Field("file", storage(error));
    let tx = db
        .transaction_with_behavior(if preview {
            TransactionBehavior::Deferred
        } else {
            TransactionBehavior::Immediate
        })
        .map_err(fail)?;
    let destination: String = tx
        .query_row(
            "SELECT name FROM ledger_account WHERE id=?1 AND active=1",
            [account],
            |row| row.get(0),
        )
        .optional()
        .map_err(fail)?
        .ok_or_else(changed)?;
    let profile = if fields.contains_key("profile") {
        Some(
            load_profile(&tx, field_id(fields, "profile").ok_or_else(changed)?)
                .optional()
                .map_err(fail)?
                .ok_or_else(changed)?,
        )
    } else {
        None
    };
    // Bind confirmation to the original bytes and the resolved destination/profile.
    // The digest provides freshness only. Every row is parsed again inside the write.
    let mut digest = Sha256::new();
    digest.update(
        serde_json::to_vec(&("csv-1", name, account, &destination, &profile, &layout))
            .map_err(|_| changed())?,
    );
    digest.update(bytes);
    let key = format!("{:x}", digest.finalize());
    if preview {
        let scan = inspect_statement(name, bytes, profile.as_ref().map(|p| (p, &tx)), layout)?;
        let clear_period = scan.ready() && tx.query_row(
            "SELECT NOT EXISTS(
                SELECT 1 FROM ledger_transaction WHERE account_id=?1 AND NOT archived AND date BETWEEN ?2 AND ?3
                UNION ALL SELECT 1 FROM ledger_importrow r JOIN ledger_importbatch b ON b.id=r.batch_id
                    WHERE b.account_id=?1 AND r.status='pending' AND r.date BETWEEN ?2 AND ?3
                UNION ALL SELECT 1 FROM ledger_banktransaction r JOIN ledger_bankaccount b ON b.id=r.bank_account_id
                    WHERE b.account_id=?1 AND r.status='pending' AND r.booking_date BETWEEN ?2 AND ?3)",
            params![account,scan.first,scan.last],|row|row.get::<_,bool>(0)).map_err(fail)?;
        return Ok(
            json!({"ok":true,"inspection":scan,"destination":destination,"clear_period":clear_period,
            "preview_id":scan.ready().then_some(key)}),
        );
    }
    if fields.get("confirmed").and_then(Value::as_str) != Some("true")
        || fields.get("preview_id").and_then(Value::as_str) != Some(&key)
    {
        return Err(changed());
    }
    let batch = queue_statement(&tx, account, profile.as_ref(), name, bytes, layout)?;
    let payload = batch_json(&tx, batch.id).map_err(|error| FormError::Field("file", error))?;
    tx.commit().map_err(fail)?;
    Ok(json!({"ok":true,"batch":payload}))
}
