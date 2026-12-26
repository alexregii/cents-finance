use crate::{Model, escape};
use backend_rust::attachments::{MAX_BYTES, UploadedAttachment};
use rusqlite::Connection;
use std::{fmt::Write as _, path::Path};

pub(super) fn validate(
    upload: Option<&UploadedAttachment>,
    existing: bool,
) -> Result<(), &'static str> {
    let Some(upload) = upload else {
        return if existing {
            Ok(())
        } else {
            Err("Este campo es obligatorio.")
        };
    };
    if upload.bytes.is_empty() {
        return Err("El archivo enviado está vacío.");
    }
    if upload.bytes.len() > MAX_BYTES {
        return Err("El archivo no puede superar 10 MB.");
    }
    if upload.expected_type().is_none() {
        return Err("La extensión del archivo no está permitida.");
    }
    Ok(())
}

// Like deletion, cleanup is best effort after the database commit.
pub(super) fn remove_replaced(root: &Path, file: &str) {
    if let Ok(root) = root.canonicalize() {
        let path = root.join(file);
        if path.starts_with(&root) && path.canonicalize().is_ok_and(|resolved| resolved == path) {
            let _ = std::fs::remove_file(path);
        }
    }
}

pub(super) fn files_to_delete(
    connection: &Connection,
    model: &Model,
    id: i64,
) -> rusqlite::Result<Vec<String>> {
    let column = match (model.app, model.name) {
        ("ledger", "attachment") => "id",
        ("ledger", "transaction") => "transaction_id",
        _ => return Ok(Vec::new()),
    };
    let mut statement = connection.prepare(&format!(
        "SELECT DISTINCT a.file FROM ledger_attachment a WHERE a.{column}=?1
         AND NOT EXISTS (SELECT 1 FROM ledger_attachment b WHERE b.file=a.file AND b.{column}<>?1)"
    ))?;
    statement
        .query_map([id], |row| row.get::<_, String>(0))?
        .collect()
}

pub(super) fn deletion_children(
    connection: &Connection,
    model: &Model,
    id: i64,
) -> rusqlite::Result<String> {
    if (model.app, model.name) != ("ledger", "transaction") {
        return Ok(String::new());
    }
    let mut statement = connection.prepare(
        "SELECT original_name FROM ledger_attachment WHERE transaction_id=?1 ORDER BY id",
    )?;
    let mut items = String::new();
    for name in statement.query_map([id], |row| row.get::<_, String>(0))? {
        let _ = write!(items, "<li>Adjunto: {}</li>", escape(&name?));
    }
    if !items.is_empty() {
        items = format!("<ul>{items}</ul>");
    }
    Ok(items)
}
