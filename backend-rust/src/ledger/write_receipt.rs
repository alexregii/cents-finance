//! A save belongs to one editor. The key survives a lost response, while
//! another editor can intentionally record an identical purchase.
use super::{
    transaction_summary::transaction_json_for_ids, transactions::StoredTransaction, write_one,
};
use crate::{
    attachments::UploadedAttachment,
    json_body::{JsonResponse, digest},
};
use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

/// Only persisted edit inputs. Labels, balances and report projections can
/// change independently and must not invalidate an open editor.
pub(crate) fn edit_revision(t: &StoredTransaction, row: &Value) -> String {
    let m = &t.movement;
    let parts: Vec<_> = t
        .explicit_allocations
        .iter()
        .map(|p| (p.id, p.category_id, p.amount, p.position))
        .collect();
    digest(&json!([
        m.id,
        m.created_at,
        m.kind,
        m.date,
        m.amount,
        m.account_id,
        m.category_id,
        m.transfer_group,
        t.source,
        t.description,
        t.notes,
        t.refund_for,
        t.occurrence_id,
        t.revision,
        parts,
        row["tags"],
        row["attachments"],
    ]))
}

#[derive(Debug)]
pub(crate) enum Conflict {
    Archived,
    Upgrade,
    Reused,
    Stale,
}

impl Conflict {
    pub(crate) fn response(self) -> JsonResponse {
        let (code, error) = match self {
            Self::Upgrade => (
                "write_upgrade",
                "Esta pestaña usa una versión antigua. Recárgala para guardar con seguridad.",
            ),
            Self::Stale => (
                "write_stale",
                "Este apunte se editó en otro sitio. Tu borrador sigue aquí. Cierra y ábrelo para corregir.",
            ),
            Self::Reused => (
                "write_reused",
                "El intento anterior ya se aplicó con otros datos. Consulta Movimientos antes de repetir.",
            ),
            Self::Archived => (
                "write_archived",
                "Este movimiento ya no está disponible. Tu borrador sigue visible para que lo revises.",
            ),
        };
        JsonResponse::new(409, json!({"ok":false,"code":code,"error":error}))
    }
}

pub(crate) enum Operation<'a> {
    Create,
    Edit(i64, &'a str),
    Transfer,
}

pub(crate) struct Receipt {
    key: String,
    signature: String,
}

pub(crate) enum Intent {
    Save(Option<Receipt>),
    Replay(Vec<Value>, bool),
    Reject(Conflict),
}

#[derive(PartialEq, Eq, Debug)]
pub(crate) enum Decision {
    Save,
    Replay,
    Conflict,
    Stale,
}

// A successful edit changes its own revision. Check the receipt first so
// repeating a committed request can acknowledge it without a second write.
pub(crate) fn decide(previous_match: Option<bool>, current: bool) -> Decision {
    match previous_match {
        Some(true) => Decision::Replay,
        Some(false) => Decision::Conflict,
        None if current => Decision::Save,
        None => Decision::Stale,
    }
}

pub(crate) fn begin(
    tx: &Transaction<'_>,
    owner: Option<i64>,
    operation: Operation<'_>,
    fields: &Map<String, Value>,
    file: Option<&UploadedAttachment>,
) -> rusqlite::Result<Intent> {
    let (kind, target, current) = match operation {
        Operation::Create => ("create", None, true),
        Operation::Transfer => ("transfer", None, true),
        Operation::Edit(id, actual) => {
            let expected = fields.get("expected_revision");
            if expected.is_none() && owner.is_some() {
                return Ok(Intent::Reject(Conflict::Upgrade));
            }
            ("edit", Some(id), expected.is_none_or(|v| v == actual))
        }
    };
    // Only the unauthenticated compatibility harness can omit a key.
    if owner.is_none() && !fields.contains_key("idempotency_key") {
        return Ok(if current {
            Intent::Save(None)
        } else {
            Intent::Reject(Conflict::Stale)
        });
    }
    let Some(key) = fields
        .get("idempotency_key")
        .and_then(Value::as_str)
        .filter(|s| matches!(s.len(), 32 | 36))
        .and_then(|s| {
            super::canonical_uuid(s).filter(|uuid| s.len() == 32 || s.eq_ignore_ascii_case(uuid))
        })
    else {
        return Ok(Intent::Reject(Conflict::Upgrade));
    };
    let attachment = file.map(|f| {
        (
            f.file_name(),
            &f.content_type,
            format!("{:x}", Sha256::digest(&f.bytes)),
        )
    });
    // The normalized UUID identifies the receipt, independent of how the
    // client spelled it. Only the rest of the payload identifies its effect.
    let fields = fields
        .iter()
        .filter(|(k, _)| k.as_str() != "idempotency_key")
        .collect::<std::collections::BTreeMap<_, _>>();
    let signature = digest(&json!([owner, kind, target, fields, attachment]));
    // First use on an existing ledger needs no rewrite of its history.
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS cents_write_receipt (
          key TEXT PRIMARY KEY NOT NULL, signature TEXT NOT NULL,
          first_id INTEGER NOT NULL, second_id INTEGER, reopened INTEGER NOT NULL
        )",
    )?;
    let previous = tx
        .query_row(
            "SELECT signature,first_id,second_id,reopened FROM cents_write_receipt WHERE key=?1",
            [&key],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, Option<i64>>(2)?,
                    r.get::<_, bool>(3)?,
                ))
            },
        )
        .optional()?;
    Ok(
        match decide(previous.as_ref().map(|r| r.0 == signature), current) {
            Decision::Save => Intent::Save(Some(Receipt { key, signature })),
            Decision::Conflict => Intent::Reject(Conflict::Reused),
            Decision::Stale => Intent::Reject(Conflict::Stale),
            Decision::Replay => {
                let (_, first, second, reopened) =
                    previous.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
                let mut ids = vec![first];
                ids.extend(second);
                let rows = transaction_json_for_ids(tx, &ids)
                    .map_err(|_| rusqlite::Error::InvalidQuery)?;
                if rows.len() != ids.len() {
                    return Ok(Intent::Reject(Conflict::Archived));
                }
                Intent::Replay(rows, reopened)
            }
        },
    )
}

impl Receipt {
    pub(crate) fn record(
        self,
        tx: &Transaction<'_>,
        first: i64,
        second: Option<i64>,
        reopened: bool,
    ) -> rusqlite::Result<()> {
        write_one(
            tx,
            "INSERT INTO cents_write_receipt (key,signature,first_id,second_id,reopened)
                       VALUES (?1,?2,?3,?4,?5)",
            params![self.key, self.signature, first, second, reopened],
        )?;
        // A trigger can remove or replace a row even when sqlite3_changes is 1.
        tx.query_row(
            "SELECT 1 FROM cents_write_receipt WHERE key=?1 AND signature=?2
             AND first_id=?3 AND second_id IS ?4 AND reopened=?5",
            params![self.key, self.signature, first, second, reopened],
            |_| Ok(()),
        )
    }
}
