use crate::catalog::{Field, Kind, Kind::*, Relation, plain};
use crate::{AdminError, Identity, Model, Permissions, catalog, escape, model_for, page};
use backend_rust::attachments::UploadedAttachment;
use backend_rust::financial_read_models::{
    invalidate_after_edit, invalidate_aggregates, invalidate_category_aggregates,
};
use backend_rust::ledger::parse_form_amount;
use backend_rust::transaction_commands::transaction_fingerprint;
use chrono::{NaiveDateTime, Utc};
use chrono_tz::Europe::Madrid;
use rusqlite::{
    Connection, Transaction, TransactionBehavior, params, params_from_iter, types::Value,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write as _,
    path::Path,
};

#[path = "operator_attachment.rs"]
mod attachments;
#[path = "operator_bulk.rs"]
pub mod bulk;
#[path = "operator_user.rs"]
pub mod users;
#[path = "operator_validation.rs"]
mod validation;
use validation::{parse_date, parse_datetime, parse_field, validate_record};

pub type Form = BTreeMap<String, Vec<String>>;
type Errors = BTreeMap<&'static str, String>;
const INVALID_CHOICE: &str = "Escoja una opción válida. Esa opción no está entre las disponibles.";

pub use crate::registered as supported;

pub fn has_registered_relation(app: &str, name: &str, field_name: &str) -> bool {
    catalog::registered_relation(app, name, field_name).is_some()
}

pub enum SaveResult {
    Saved { id: i64, description: String },
    Form(String),
}

pub enum DeleteResult {
    Deleted {
        description: String,
        files: Vec<String>,
    },
    Form(String),
}

#[derive(Clone, Copy)]
enum DeletionBlock {
    Protected,
    Permission,
}

impl DeletionBlock {
    fn explanation(self) -> &'static str {
        match self {
            Self::Protected => "No se puede eliminar porque hay objetos relacionados protegidos.",
            Self::Permission => "No tienes permiso para eliminar todos los objetos relacionados.",
        }
    }
}

const ACCOUNT_PROTECTED: &[(&str, &str)] = &[
    ("ledger_reconciliationsnapshot", "account_id"),
    ("ledger_subscriptionreview", "account_id"),
    ("ledger_bankaccount", "account_id"),
    ("ledger_categoryrule", "account_id"),
    ("ledger_recurringrule", "account_id"),
    ("ledger_transaction", "account_id"),
    ("ledger_importbatch", "account_id"),
];

const CATEGORY_PROTECTED: &[(&str, &str)] = &[
    ("ledger_category", "parent_id"),
    ("ledger_category", "merged_into_id"),
    ("ledger_categoryrule", "category_id"),
    ("ledger_categorymergeoperation", "destination_id"),
    ("ledger_recurringrule", "category_id"),
    ("ledger_transaction", "category_id"),
    ("ledger_transactionallocation", "category_id"),
    ("ledger_importrow", "category_id"),
    ("ledger_banktransaction", "category_id"),
];

fn protected_refs(model: &Model) -> &'static [(&'static str, &'static str)] {
    match (model.app, model.name) {
        ("ledger", "account") => ACCOUNT_PROTECTED,
        ("ledger", "category") => CATEGORY_PROTECTED,
        ("ledger", "transaction") => &[("ledger_transaction", "refund_for_id")],
        _ => &[],
    }
}

fn references(
    connection: &Connection,
    table: &str,
    column: &str,
    id: i64,
) -> rusqlite::Result<bool> {
    connection.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE {column}=?1)"),
        [id],
        |row| row.get(0),
    )
}

// Check permissions and delete from the exact same set of registered child rows.
// Order from the deepest child to its parent, so foreign keys remain valid.
fn cascading_deletes(model: &Model) -> &'static [(&'static str, &'static str)] {
    match model.name {
        "category" => &[("budget", "category_id=?1")],
        "transaction" => &[("attachment", "transaction_id=?1")],
        "recurringrule" => &[("recurringoccurrence", "rule_id=?1")],
        "importbatch" => &[("importrow", "batch_id=?1")],
        "bankconnection" => &[
            (
                "categoryprediction",
                "bank_transaction_id IN (SELECT t.id FROM ledger_banktransaction t JOIN ledger_bankaccount a ON a.id=t.bank_account_id WHERE a.connection_id=?1)",
            ),
            (
                "banktransaction",
                "bank_account_id IN (SELECT id FROM ledger_bankaccount WHERE connection_id=?1)",
            ),
            ("bankaccount", "connection_id=?1"),
        ],
        "bankaccount" => &[
            (
                "categoryprediction",
                "bank_transaction_id IN (SELECT id FROM ledger_banktransaction WHERE bank_account_id=?1)",
            ),
            ("banktransaction", "bank_account_id=?1"),
        ],
        "banktransaction" => &[("categoryprediction", "bank_transaction_id=?1")],
        _ => &[],
    }
}

fn has_payment(connection: &Connection, model: &Model, id: i64) -> rusqlite::Result<bool> {
    let column = match model.name {
        "recurringoccurrence" => "id",
        "recurringrule" => "rule_id",
        _ => return Ok(false),
    };
    connection.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM ledger_recurringoccurrence o WHERE o.{column}=?1
            AND (o.reserve_consumed_amount<>0 OR EXISTS(
                SELECT 1 FROM ledger_transaction t WHERE t.recurring_occurrence_id=o.id)))"
        ),
        [id],
        |row| row.get(0),
    )
}

fn has_protected_refs(connection: &Connection, model: &Model, id: i64) -> rusqlite::Result<bool> {
    for (table, column) in protected_refs(model) {
        if references(connection, table, column, id)? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn blocked_deletion(
    connection: &Connection,
    access: &Permissions,
    model: &Model,
    id: i64,
) -> Result<Option<DeletionBlock>, AdminError> {
    if model.name == "transaction"
        && connection.query_row(
            "SELECT transfer_group IS NOT NULL OR recurring_occurrence_id IS NOT NULL
             FROM ledger_transaction WHERE id=?1",
            [id],
            |row| row.get::<_, bool>(0),
        )?
    {
        return Ok(Some(DeletionBlock::Protected));
    }
    if has_payment(connection, model, id)? || has_protected_refs(connection, model, id)? {
        return Ok(Some(DeletionBlock::Protected));
    }
    for (child, filter) in cascading_deletes(model).iter().rev() {
        let target = model_for("ledger", child)?;
        let sql = format!(
            "SELECT EXISTS(SELECT 1 FROM {} WHERE {filter})",
            target.table()
        );
        if connection.query_row(&sql, [id], |row| row.get::<_, bool>(0))?
            && !access.allows(target, "delete")
        {
            return Ok(Some(DeletionBlock::Permission));
        }
    }
    Ok(None)
}

pub fn deletion_form(
    connection: &Connection,
    identity: &Identity,
    name: (&str, &str),
    id: i64,
) -> Result<String, AdminError> {
    let model = model_for(name.0, name.1)?;
    let access = Permissions::read(connection, identity)?;
    access.require(model, "delete")?;
    let description = model
        .object_name(connection, id)?
        .ok_or(AdminError::NotFound)?;
    let blocked = blocked_deletion(connection, &access, model, id)?;
    let children = if blocked.is_none() {
        attachments::deletion_children(connection, model, id)?
    } else {
        String::new()
    };
    Ok(render_deletion(
        identity,
        model,
        &description,
        &children,
        blocked,
    ))
}

fn render_deletion(
    identity: &Identity,
    model: &Model,
    label: &str,
    children: &str,
    blocked: Option<DeletionBlock>,
) -> String {
    if let Some(reason) = blocked {
        return page(
            "No se puede eliminar",
            &format!(
                "<p>{}</p><p>{}</p>",
                escape(label),
                escape(reason.explanation())
            ),
        );
    }
    let confirm = format!(
        "{}<input type=\"hidden\" name=\"post\" value=\"yes\"><button>Sí, eliminar</button></form>",
        crate::post_form(&identity.csrf_token, false),
    );
    let label = escape(label);
    if model.name == "tag" {
        return page(
            "Eliminar etiqueta",
            &format!("<p>¿Eliminar {label}?</p>{confirm}"),
        );
    }
    page(
        "Confirmar eliminación",
        &format!(
            "<p>¿Eliminar {} «{label}»?</p>{children}{confirm}<p><a href=\"/admin/{}/{}/\">Volver</a></p>",
            model.singular.to_lowercase(),
            model.app,
            model.name
        ),
    )
}

pub fn delete(
    connection: &mut Connection,
    identity: &Identity,
    name: (&str, &str),
    id: i64,
) -> Result<DeleteResult, AdminError> {
    let model = model_for(name.0, name.1)?;
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let access = Permissions::read(&transaction, identity)?;
    access.require(model, "delete")?;
    let description = model
        .object_name(&transaction, id)?
        .ok_or(AdminError::NotFound)?;
    if let Some(reason) = blocked_deletion(&transaction, &access, model, id)? {
        if matches!(reason, DeletionBlock::Permission) {
            return Err(AdminError::Forbidden);
        }
        return Ok(DeleteResult::Form(render_deletion(
            identity,
            model,
            &description,
            "",
            Some(reason),
        )));
    }
    log_action(
        &transaction,
        identity,
        model,
        id,
        &description,
        Action::Delete,
    )?;
    let files = remove_record(&transaction, model, id)?;
    transaction.commit()?;
    Ok(DeleteResult::Deleted { description, files })
}

fn clear_csv_choice(db: &Connection, id: i64) -> rusqlite::Result<()> {
    if cents_storage::schema::has_csv_choices(db)? {
        db.execute(
            "DELETE FROM cents_csv_category_choice WHERE row_id=?1",
            [id],
        )?;
    }
    Ok(())
}

fn remove_record(
    transaction: &Transaction<'_>,
    model: &Model,
    id: i64,
) -> Result<Vec<String>, AdminError> {
    let files = attachments::files_to_delete(transaction, model, id)?;
    match model.name {
        "importrow" => clear_csv_choice(transaction, id)?,
        "importbatch" => cents_storage::schema::clear_batch_choices(transaction, id)?,
        _ => {}
    }
    let writes: &[&str] = match (model.app, model.name) {
        ("auth", "group") => &[
            "DELETE FROM auth_user_groups WHERE group_id=?1",
            "DELETE FROM auth_group_permissions WHERE group_id=?1",
        ],
        ("auth", "user") => &[
            "DELETE FROM auth_user_groups WHERE user_id=?1",
            "DELETE FROM auth_user_user_permissions WHERE user_id=?1",
            "DELETE FROM ledger_dashboardpreferences WHERE user_id=?1",
            "DELETE FROM ledger_monthlydashboardsnapshot WHERE user_id=?1",
            "UPDATE ledger_categorymergeoperation SET user_id=NULL WHERE user_id=?1",
        ],
        ("ledger", "category") => {
            &["UPDATE ledger_categoryprediction SET category_id=NULL WHERE category_id=?1"]
        }
        ("ledger", "transaction") => &[
            "DELETE FROM ledger_transaction_tags WHERE transaction_id=?1",
            "DELETE FROM ledger_transactionallocation WHERE transaction_id=?1",
            "UPDATE ledger_importrow SET transaction_id=NULL WHERE transaction_id=?1",
            "UPDATE ledger_banktransaction SET transaction_id=NULL WHERE transaction_id=?1",
            "UPDATE ledger_banktransaction SET fee_transaction_id=NULL WHERE fee_transaction_id=?1",
        ],
        ("ledger", "importprofile") => {
            &["UPDATE ledger_importbatch SET profile_id=NULL WHERE profile_id=?1"]
        }
        ("ledger", "bankconnection") => {
            &["UPDATE ledger_banksyncrun SET connection_id=NULL WHERE connection_id=?1"]
        }
        ("ledger", "tag") => &["DELETE FROM ledger_transaction_tags WHERE tag_id=?1"],
        ("ledger", "recurringrule") => &[
            "UPDATE ledger_savingsobjective SET recurring_rule_id=NULL WHERE recurring_rule_id=?1",
        ],
        _ => &[],
    };
    for sql in writes {
        transaction.execute(sql, [id])?;
    }
    for (child, filter) in cascading_deletes(model) {
        transaction.execute(&format!("DELETE FROM ledger_{child} WHERE {filter}"), [id])?;
    }
    invalidate_finances(transaction, model, id, None)?;
    if model.app == "auth" && model.name == "user" {
        transaction.execute("DELETE FROM django_admin_log WHERE user_id=?1", [id])?;
    }
    let table = model.table();
    transaction.execute(&format!("DELETE FROM {table} WHERE id=?1"), [id])?;
    Ok(files)
}

pub fn form_value<'a>(form: &'a Form, key: &str) -> &'a str {
    form.get(key)
        .and_then(|values| values.last())
        .map(String::as_str)
        .unwrap_or_default()
}

fn has_date_default(model: &Model, field: &Field) -> bool {
    matches!(
        (model.name, field.name()),
        ("transaction", "date") | ("recurringrule", "start_date")
    )
}

pub fn form(
    connection: &Connection,
    identity: &Identity,
    model: (&str, &str),
    id: Option<i64>,
) -> Result<String, AdminError> {
    let model = model_for(model.0, model.1)?;
    let access = Permissions::read(connection, identity)?;
    initial_form(connection, identity, &access, model, id)
}

pub(super) fn initial_form(
    connection: &Connection,
    identity: &Identity,
    access: &Permissions,
    model: &Model,
    id: Option<i64>,
) -> Result<String, AdminError> {
    access.require(model, if id.is_some() { "change" } else { "add" })?;
    let stored = id
        .map(|id| model.read_values(connection, id, false))
        .transpose()?;
    let mut values = Form::new();
    for field in model.columns() {
        let value = if let Some(record) = &stored {
            record.get(field.column).map(plain).unwrap_or_default()
        } else if has_date_default(model, field) {
            Utc::now().with_timezone(&Madrid).date_naive().to_string()
        } else {
            field.initial.into()
        };
        if matches!(field.kind, DateTime) {
            let (date, time) = date_time_parts(&value);
            values.insert(format!("{}_0", field.name()), vec![date]);
            values.insert(format!("{}_1", field.name()), vec![time]);
        } else {
            values.insert(field.name().into(), vec![value]);
        }
    }
    if let Some(id) = id {
        for relation in model.relations() {
            values.insert(
                relation.field.name().into(),
                read_relations(connection, &relation, id)?
                    .iter()
                    .map(ToString::to_string)
                    .collect(),
            );
        }
    }
    form_page(
        connection,
        identity,
        access,
        model,
        id,
        &values,
        &Errors::new(),
    )
}

pub(super) fn form_page(
    connection: &Connection,
    identity: &Identity,
    access: &Permissions,
    model: &Model,
    id: Option<i64>,
    values: &Form,
    errors: &Errors,
) -> Result<String, AdminError> {
    let route = format!("/admin/{}/{}/", model.app, model.name);
    let mut body = if model.name == "tag" {
        String::new()
    } else {
        format!("<p><a href=\"{route}\">{}</a></p>", model.plural)
    };
    if let Some(id) = id {
        if model.name == "tag" {
            let original = if errors.is_empty() {
                form_value(values, "name").to_owned()
            } else {
                model
                    .object_name(connection, id)?
                    .ok_or(AdminError::NotFound)?
            };
            let _ = write!(body, "<p>{}</p>", escape(&original));
        }
        let _ = write!(
            body,
            "<p><a href=\"{route}{id}/history/\">Histórico</a></p>"
        );
        if model.app == "auth" && model.name == "user" {
            let _ = write!(
                body,
                "<p><a href=\"{route}{id}/password/\">Cambiar contraseña</a></p>"
            );
        }
    }
    body.push_str(&crate::post_form(
        &identity.csrf_token,
        model.name == "attachment",
    ));
    crate::form_error(&mut body, errors.get("__all__").map(String::as_str));
    for field in model.fields {
        let name = field.name();
        let value = form_value(values, name);
        let label = field.label;
        if model.name == "transaction" && name == "fingerprint" {
            if id.is_some() {
                let _ = write!(
                    body,
                    "<div>{label} <output>{}</output></div>",
                    escape(value)
                );
            }
            continue;
        }
        let required = if field.required { " required" } else { "" };
        if let ("tag", Text(limit)) = (model.name, field.kind) {
            let invalid = if let Some(error) = errors.get(name) {
                let _ = write!(
                    body,
                    "<ul class=\"errorlist\" id=\"id_name_error\"><li>{}</li></ul>",
                    escape(error)
                );
                " aria-invalid=\"true\" aria-describedby=\"id_name_error\""
            } else {
                ""
            };
            let _ = write!(
                body,
                "<label>{label} <input id=\"id_{name}\" name=\"{name}\" value=\"{}\" maxlength=\"{limit}\" required{invalid}></label>",
                escape(value)
            );
            continue;
        }
        let _ = write!(body, "<div><label for=\"id_{name}\">{label}</label> ");
        match field.kind {
            Check => {
                let checked = if checked(value) { " checked" } else { "" };
                let _ = write!(
                    body,
                    "<input id=\"id_{name}\" name=\"{name}\" type=\"checkbox\"{checked}>"
                );
            }
            Choice(choices) => {
                let _ = write!(
                    body,
                    "<select id=\"id_{name}\" name=\"{name}\" required><option value=\"\">---------</option>"
                );
                for (key, label) in choices {
                    crate::select_option(&mut body, key, label, *key == value);
                }
                body.push_str("</select>");
            }
            Related(_) | Multiple(_) => {
                let multiple = if matches!(field.kind, Multiple(_)) {
                    " multiple"
                } else {
                    ""
                };
                let _ = write!(
                    body,
                    "<select id=\"id_{name}\" name=\"{name}\"{multiple}{required}>"
                );
                if multiple.is_empty() {
                    crate::select_option(&mut body, "", "---------", value.is_empty());
                }
                let selected = values.get(name).map(Vec::as_slice).unwrap_or(&[]);
                for (option_id, label) in model.options(connection, field.kind)? {
                    let key = option_id.to_string();
                    crate::select_option(&mut body, &key, &label, selected.contains(&key));
                }
                body.push_str("</select>");
            }
            TextArea | Kind::Json => {
                let _ = write!(
                    body,
                    "<textarea id=\"id_{name}\" name=\"{name}\">{}</textarea>",
                    escape(value)
                );
            }
            Kind::File => {
                if let Some(id) = id
                    && !value.is_empty()
                {
                    let _ = write!(body, "<a href=\"/adjuntos/{id}/\">{}</a> ", escape(value));
                }
                body.push_str("<input type=\"file\" id=\"id_file\" name=\"file\">");
            }
            DateTime => {
                let date = escape(form_value(values, &format!("{name}_0")));
                let time = escape(form_value(values, &format!("{name}_1")));
                let _ = write!(
                    body,
                    "<input type=\"date\" id=\"id_{name}\" name=\"{name}_0\" value=\"{date}\"><input type=\"time\" step=\"1\" name=\"{name}_1\" aria-label=\"Hora\" value=\"{time}\">"
                );
                if model.name == "user" && name == "date_joined" {
                    let _ = write!(
                        body,
                        "<input type=\"hidden\" name=\"initial-{name}_0\" value=\"{date}\"><input type=\"hidden\" name=\"initial-{name}_1\" value=\"{time}\">"
                    );
                }
            }
            kind => {
                let input_type = if matches!(kind, Date) { "date" } else { "text" };
                let _ = write!(
                    body,
                    "<input type=\"{input_type}\" id=\"id_{name}\" name=\"{name}\" value=\"{}\"{required}>",
                    escape(value)
                );
            }
        }
        if matches!(field.kind, Kind::Json) || has_date_default(model, field) {
            let _ = write!(
                body,
                "<input type=\"hidden\" name=\"initial-{name}\" value=\"{}\">",
                escape(value)
            );
        }
        crate::form_error(&mut body, errors.get(name).map(String::as_str));
        body.push_str("</div>");
    }
    body.push_str(&crate::save_buttons(
        access.allows(model, "add"),
        access.allows(model, "view"),
    ));
    body.push_str("</form>");
    if let Some(id) = id
        && access.allows(model, "delete")
    {
        let _ = write!(body, "<p><a href=\"{route}{id}/delete/\">Eliminar</a></p>");
    }
    let title = match id {
        Some(id) if model.name == "tag" => format!("{} · {id}", model.singular),
        Some(_) => format!("Modificar {}", model.singular.to_lowercase()),
        None => format!("Añadir {}", model.singular.to_lowercase()),
    };
    Ok(page(&title, &body))
}

fn date_time_parts(value: &str) -> (String, String) {
    let Ok(value) = NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f") else {
        return (String::new(), String::new());
    };
    let local = value.and_utc().with_timezone(&Madrid);
    (
        local.format("%Y-%m-%d").to_string(),
        local.format("%H:%M:%S").to_string(),
    )
}

fn read_relations(
    connection: &Connection,
    relation: &Relation,
    id: i64,
) -> rusqlite::Result<BTreeSet<i64>> {
    let mut statement = connection.prepare(&format!(
        "SELECT {} FROM {} WHERE {}=?1",
        relation.target, relation.table, relation.source
    ))?;
    statement
        .query_map([id], |row| row.get::<_, i64>(0))?
        .collect()
}

fn checked(value: &str) -> bool {
    !value.is_empty() && value != "0" && !value.eq_ignore_ascii_case("false")
}

fn timestamp() -> String {
    Utc::now().format("%Y-%m-%d %H:%M:%S%.6f").to_string()
}

fn invalidate_finances(
    connection: &Connection,
    model: &Model,
    id: i64,
    previous: Option<&BTreeMap<&str, Value>>,
) -> rusqlite::Result<()> {
    match (model.app, model.name) {
        ("ledger", "category") => invalidate_category_aggregates(connection),
        ("ledger", "transaction") => match previous {
            Some(row) => invalidate_after_edit(
                connection,
                id,
                text(row, "date"),
                integer(row, "refund_for_id"),
            ),
            None => invalidate_aggregates(connection, id),
        },
        _ => Ok(()),
    }
}

enum Action<'a> {
    Add,
    Change(&'a [&'a str]),
    Delete,
    DeleteSelected,
}

fn log_action(
    transaction: &Transaction<'_>,
    identity: &Identity,
    model: &Model,
    id: i64,
    label: &str,
    action: Action<'_>,
) -> Result<(), AdminError> {
    // Individual Tag writes historically require a content type and use whole seconds.
    let tag = model.name == "tag" && !matches!(action, Action::DeleteSelected);
    let (flag, message) = match action {
        Action::Add => (1, r#"[{"added": {}}]"#.to_owned()),
        Action::Change([]) => (2, "[]".into()),
        Action::Change(changed) => {
            let fields = changed
                .iter()
                .map(|field| serde_json::Value::from(*field).to_string())
                .collect::<Vec<_>>()
                .join(", ");
            (2, format!(r#"[{{"changed": {{"fields": [{fields}]}}}}]"#))
        }
        Action::Delete | Action::DeleteSelected => (3, String::new()),
    };
    let content_type = model.content_type(transaction)?;
    if tag && content_type.is_none() {
        return Err(rusqlite::Error::QueryReturnedNoRows.into());
    }
    let time = if tag {
        Utc::now().format("%Y-%m-%d %H:%M:%S").to_string()
    } else {
        timestamp()
    };
    let label = if tag {
        label.to_owned()
    } else {
        label.chars().take(200).collect()
    };
    transaction.execute(
        "INSERT INTO django_admin_log (action_time,object_id,object_repr,action_flag,change_message,content_type_id,user_id)
         VALUES (?1,?2,?3,?4,?5,?6,?7)",
        params![time, id.to_string(), label, flag, message, content_type, identity.user_id],
    )?;
    Ok(())
}

pub fn save(
    connection: &mut Connection,
    identity: &Identity,
    model: (&str, &str),
    id: Option<i64>,
    submitted: &Form,
    upload: Option<(&Path, &UploadedAttachment)>,
) -> Result<SaveResult, AdminError> {
    let model = model_for(model.0, model.1)?;
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let access = Permissions::read(&transaction, identity)?;
    access.require(model, if id.is_some() { "change" } else { "add" })?;
    let previous = id
        .map(|id| model.read_values(&transaction, id, false))
        .transpose()?
        .unwrap_or_default();
    let mut desired = BTreeMap::new();
    let mut errors = Errors::new();
    let mut changed = Vec::new();
    let mut relations = Vec::new();
    // The audit message follows form order, including many-to-many fields.
    for field in model.fields {
        let name = field.name();
        if model.name == "transaction" && name == "fingerprint" {
            continue;
        }
        if let Some(relation) = model.relation(field) {
            let existing = id
                .map(|id| read_relations(&transaction, &relation, id))
                .transpose()?
                .unwrap_or_default();
            let mut selected = BTreeSet::new();
            for value in submitted
                .get(name)
                .into_iter()
                .flatten()
                .filter(|v| !v.is_empty())
            {
                if let Ok(id) = value.parse::<i64>()
                    && references(&transaction, &relation.related_table, "id", id)?
                {
                    selected.insert(id);
                } else {
                    errors.insert(name, INVALID_CHOICE.into());
                    break;
                }
            }
            if existing != selected {
                changed.push(field.log_label);
                relations.push((relation, existing, selected));
            }
            continue;
        }
        let result = match field.kind {
            Kind::File => {
                let existing = text(&previous, field.column);
                attachments::validate(upload.map(|(_, file)| file), !existing.is_empty())
                    .map(|()| Value::Text(existing.to_owned()))
            }
            Kind::Json if !submitted.contains_key(name) => Ok(previous
                .get(field.column)
                .cloned()
                .unwrap_or_else(|| Value::Text(field.initial.into()))),
            _ => parse_field(model, field, submitted),
        };
        let value = match result {
            Ok(value) => value,
            Err(error) => {
                errors.insert(name, error.into());
                continue;
            }
        };
        if let (Value::Integer(id), Related(target)) = (&value, field.kind)
            && !references(&transaction, &format!("ledger_{target}"), "id", *id)?
        {
            errors.insert(name, INVALID_CHOICE.into());
            continue;
        }
        let edited = match field.kind {
            Kind::File => upload.is_some(),
            Date if has_date_default(model, field) => {
                let initial = form_value(submitted, &format!("initial-{name}"));
                parse_date(initial)
                    .map(|date| Value::Text(date.to_string()))
                    .as_ref()
                    != Some(&value)
            }
            DateTime if model.name == "user" && name == "date_joined" => {
                parse_datetime(submitted, "initial-date_joined")
                    .ok()
                    .as_ref()
                    != Some(&value)
            }
            Kind::Json => {
                let initial = form_value(submitted, &format!("initial-{name}"));
                let json = |text: &str| serde_json::from_str::<serde_json::Value>(text).ok();
                let current = match &value {
                    Value::Text(value) => json(value),
                    _ => None,
                };
                json(initial) != current
            }
            _ => previous.get(field.column) != Some(&value),
        };
        if edited {
            changed.push(field.log_label);
        }
        desired.insert(field.column, value);
    }
    if errors.is_empty() {
        validate_record(&transaction, model, id, &desired, &previous, &mut errors)?;
    }
    if !errors.is_empty() {
        if model.name == "tag"
            && let Some(message) = errors.remove("name")
        {
            return Err(AdminError::Invalid(message));
        }
        let mut values = std::borrow::Cow::Borrowed(submitted);
        let stored_field = match model.name {
            "attachment" => Some("file"),
            "transaction" => Some("fingerprint"),
            _ => None,
        };
        if let Some(name) = stored_field {
            values
                .to_mut()
                .insert(name.into(), vec![text(&previous, name).to_owned()]);
        }
        return Ok(SaveResult::Form(form_page(
            &transaction,
            identity,
            &access,
            model,
            id,
            &values,
            &errors,
        )?));
    }
    if model.name == "transaction" {
        let kind = text(&desired, "kind");
        let fingerprint = transaction_fingerprint(
            integer(&desired, "account_id").ok_or(rusqlite::Error::InvalidQuery)?,
            text(&desired, "date"),
            text(&desired, "description"),
            parse_form_amount(text(&desired, "amount"))
                .map_err(|_| rusqlite::Error::InvalidQuery)?,
            kind,
        );
        desired.insert("fingerprint", Value::Text(fingerprint));
    }
    if matches!(
        model.name,
        "transaction" | "savingsgoal" | "automationsettings" | "categoryprediction"
    ) {
        desired.insert("updated_at", Value::Text(timestamp()));
    }
    if id.is_none() {
        let created = match model.name {
            "account"
            | "transaction"
            | "recurringoccurrence"
            | "importbatch"
            | "categoryprediction"
            | "bankconnection"
            | "banktransaction" => Some("created_at"),
            "banksyncrun" => Some("started_at"),
            "attachment" => Some("uploaded_at"),
            _ => None,
        };
        if let Some(column) = created {
            desired.insert(column, Value::Text(timestamp()));
        }
    }
    let pending_file = if let Some((root, upload)) = upload {
        let target = integer(&desired, "transaction_id").ok_or(rusqlite::Error::InvalidQuery)?;
        let date: String = transaction.query_row(
            "SELECT date FROM ledger_transaction WHERE id=?1",
            [target],
            |row| row.get(0),
        )?;
        let file = upload.store(&transaction, root, &date)?;
        desired.insert("file", Value::Text(file.relative().to_owned()));
        Some(file)
    } else {
        None
    };
    let record_id = persist(&transaction, model, id, &desired)?;
    if model.name == "importrow"
        && (text(&desired, "status") != "pending"
            || integer(&desired, "category_id").is_some()
            || integer(&desired, "transaction_id").is_some())
    {
        clear_csv_choice(&transaction, record_id)?;
    }
    invalidate_finances(&transaction, model, record_id, id.map(|_| &previous))?;
    for (relation, existing, selected) in relations {
        let remove = format!(
            "DELETE FROM {} WHERE {}=?1 AND {}=?2",
            relation.table, relation.source, relation.target
        );
        let add = format!(
            "INSERT INTO {} ({},{}) VALUES (?1,?2)",
            relation.table, relation.source, relation.target
        );
        for (sql, ids) in [
            (remove, existing.difference(&selected)),
            (add, selected.difference(&existing)),
        ] {
            let mut statement = transaction.prepare(&sql)?;
            for id in ids {
                statement.execute([record_id, *id])?;
            }
        }
    }
    let description = model
        .object_name(&transaction, record_id)?
        .ok_or(AdminError::NotFound)?;
    log_action(
        &transaction,
        identity,
        model,
        record_id,
        &description,
        if id.is_some() {
            Action::Change(&changed)
        } else {
            Action::Add
        },
    )?;
    let old_file = text(&previous, "file");
    let remove_old = pending_file.is_some()
        && !old_file.is_empty()
        && !transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM ledger_attachment WHERE file=?1)",
            [old_file],
            |row| row.get::<_, bool>(0),
        )?;
    transaction.commit()?;
    if let Some(file) = pending_file {
        file.commit();
    }
    if remove_old && let Some((root, _)) = upload {
        attachments::remove_replaced(root, old_file);
    }
    Ok(SaveResult::Saved {
        id: record_id,
        description,
    })
}

fn persist(
    transaction: &Transaction<'_>,
    model: &Model,
    id: Option<i64>,
    record: &BTreeMap<&str, Value>,
) -> rusqlite::Result<i64> {
    let table = model.table();
    if let Some(id) = id {
        let assignments = record
            .keys()
            .map(|column| format!("\"{column}\"=?"))
            .collect::<Vec<_>>()
            .join(",");
        transaction.execute(
            &format!("UPDATE {table} SET {assignments} WHERE id=?"),
            params_from_iter(record.values().chain([&Value::Integer(id)])),
        )?;
        Ok(id)
    } else {
        let columns = record
            .keys()
            .map(|column| format!("\"{column}\""))
            .collect::<Vec<_>>()
            .join(",");
        let values = vec!["?"; record.len()].join(",");
        transaction.execute(
            &format!("INSERT INTO {table} ({columns}) VALUES ({values})"),
            params_from_iter(record.values()),
        )?;
        Ok(transaction.last_insert_rowid())
    }
}

fn text<'a>(record: &'a BTreeMap<&str, Value>, key: &str) -> &'a str {
    if let Some(Value::Text(value)) = record.get(key) {
        value
    } else {
        ""
    }
}

fn integer(record: &BTreeMap<&str, Value>, key: &str) -> Option<i64> {
    if let Some(Value::Integer(value)) = record.get(key) {
        Some(*value)
    } else {
        None
    }
}
