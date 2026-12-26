use super::{Action, DeletionBlock, attachments, blocked_deletion, log_action, remove_record};
use crate::{AdminError, Identity, ListQuery, Model, changelist, escape, model_for, page};
use rusqlite::{Connection, TransactionBehavior};
use std::{collections::BTreeSet, fmt::Write as _};

pub struct BulkSelection {
    pub ids: BTreeSet<i64>,
    pub across: bool,
    pub confirmed: bool,
}

pub enum BulkResult {
    Form(String),
    Deleted { count: usize, files: Vec<String> },
    List,
    NoSelection,
}

pub fn delete(
    connection: &mut Connection,
    identity: &Identity,
    model: (&str, &str),
    query: &ListQuery,
    selection: &BulkSelection,
) -> Result<BulkResult, AdminError> {
    let model = model_for(model.0, model.1)?;
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let access = crate::Permissions::read(&transaction, identity)?;
    access.require(model, "view")?;
    if !access.allows(model, "delete") {
        return Ok(BulkResult::List);
    }
    let across = selection.across && !selection.confirmed;
    if !across && selection.ids.is_empty() {
        return Ok(BulkResult::NoSelection);
    }
    let rows = changelist::action_rows(&transaction, model, query)?;
    let selected: Vec<_> = rows
        .into_iter()
        .filter(|(id, _)| across || selection.ids.contains(id))
        .collect();
    if selected.is_empty() {
        return Ok(BulkResult::NoSelection);
    }
    let mut blocked = None;
    for (id, _) in &selected {
        if let Some(reason) = blocked_deletion(&transaction, &access, model, *id)?
            && (matches!(reason, DeletionBlock::Protected) || blocked.is_none())
        {
            blocked = Some(reason);
        }
    }
    if !selection.confirmed || blocked.is_some() {
        if selection.confirmed && matches!(blocked, Some(DeletionBlock::Permission)) {
            return Err(AdminError::Forbidden);
        }
        return Ok(BulkResult::Form(confirm(
            &transaction,
            identity,
            model,
            &selected,
            blocked,
        )?));
    }
    for (id, description) in &selected {
        log_action(
            &transaction,
            identity,
            model,
            *id,
            description,
            Action::DeleteSelected,
        )?;
    }
    let mut files = Vec::new();
    for (id, _) in &selected {
        files.extend(remove_record(&transaction, model, *id)?);
    }
    transaction.commit()?;
    Ok(BulkResult::Deleted {
        count: selected.len(),
        files,
    })
}

fn confirm(
    connection: &Connection,
    identity: &Identity,
    model: &Model,
    selected: &[(i64, String)],
    blocked: Option<DeletionBlock>,
) -> Result<String, AdminError> {
    let mut body = "<ul>".to_owned();
    for (id, description) in selected {
        let _ = write!(body, "<li>{}", escape(description));
        if blocked.is_none() {
            body.push_str(&attachments::deletion_children(connection, model, *id)?);
        }
        body.push_str("</li>");
    }
    body.push_str("</ul>");
    if let Some(reason) = blocked {
        let _ = write!(body, "<p>{}</p>", escape(reason.explanation()));
        return Ok(page("No se puede eliminar", &body));
    }
    body.push_str(&crate::post_form(&identity.csrf_token, false));
    body.push_str("<input type=\"hidden\" name=\"action\" value=\"delete_selected\"><input type=\"hidden\" name=\"post\" value=\"yes\">");
    for (id, _) in selected {
        let _ = write!(
            body,
            "<input type=\"hidden\" name=\"_selected_action\" value=\"{id}\">"
        );
    }
    let _ = write!(
        body,
        "<button>Sí, eliminar</button></form><p><a href=\"/admin/{}/{}/\">Volver</a></p>",
        model.app, model.name
    );
    Ok(page("Confirmar eliminación", &body))
}
