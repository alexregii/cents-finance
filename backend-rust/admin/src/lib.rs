//! Reusable Django-admin-compatible operations over an already-open SQLite connection.
//!
//! The HTTP adapter owns login, session authentication, cookie handling, and CSRF checks.
//! It passes the authenticated Django user id and a CSRF token suitable for rendering.
//! Before any mutation call, the adapter must validate the request token with its own
//! middleware/session contract. This crate deliberately does not compare masked Django
//! form tokens with the underlying session secret. Authorization is re-read from SQLite
//! for every operation, and write authorization occurs inside the mutation transaction.

use rusqlite::{Connection, OptionalExtension};
use std::collections::BTreeSet;
use std::fmt::Write as _;

mod catalog;
mod changelist;
mod history;
pub mod operator;
pub use changelist::{autocomplete, autocomplete_field};
pub use history::{format_admin_datetime, object_history};

#[derive(Debug)]
pub enum AdminError {
    Database(rusqlite::Error),
    Forbidden,
    NotFound,
    Invalid(String),
    InvalidPage,
}

impl From<rusqlite::Error> for AdminError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Database(value)
    }
}

impl std::fmt::Display for AdminError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Database(error) => write!(f, "database error: {error}"),
            Self::Forbidden => f.write_str("admin access denied"),
            Self::NotFound => f.write_str("admin object not found"),
            Self::Invalid(message) => write!(f, "invalid admin input: {message}"),
            Self::InvalidPage => f.write_str("admin page is outside the results"),
        }
    }
}

impl std::error::Error for AdminError {}

#[derive(Clone, Debug)]
pub struct Identity {
    pub user_id: i64,
    /// Opaque CSRF token issued and retained by the caller's authenticated session.
    pub csrf_token: String,
}

#[derive(Clone, Debug, Default)]
pub struct ListQuery {
    pub search: Option<String>,
    pub kind: Option<String>,
    pub year: Option<i32>,
    pub month: Option<u32>,
    pub day: Option<u32>,
    pub active: Option<bool>,
    pub account_id: Option<i64>,
    pub archived: Option<bool>,
    pub source: Option<String>,
    pub staff: Option<bool>,
    pub superuser: Option<bool>,
    pub group_id: Option<i64>,
    pub ordering: Option<String>,
    pub page: Option<i64>,
    pub all: bool,
}

use catalog::{MODELS, Model, model_for};

pub fn registered(app: &str, name: &str) -> bool {
    model_for(app, name).is_ok()
}

fn staff_role(conn: &Connection, user: i64) -> rusqlite::Result<Option<bool>> {
    conn.prepare("SELECT is_superuser FROM auth_user WHERE id=?1 AND is_active AND is_staff")?
        .query_row([user], |row| row.get(0))
        .optional()
}

pub fn require_staff(conn: &Connection, user: i64) -> Result<(), AdminError> {
    staff_role(conn, user)?
        .map(|_| ())
        .ok_or(AdminError::Forbidden)
}

// Read once for this operation. Mutations construct this inside their transaction.
enum Permissions {
    Superuser,
    Staff(BTreeSet<(String, String, String)>),
}

impl Permissions {
    fn read(conn: &Connection, identity: &Identity) -> Result<Self, AdminError> {
        if staff_role(conn, identity.user_id)?.ok_or(AdminError::Forbidden)? {
            return Ok(Self::Superuser);
        }
        let mut statement = conn.prepare(
            "SELECT c.app_label, c.model, p.codename
             FROM auth_permission p JOIN django_content_type c ON c.id=p.content_type_id
             WHERE p.id IN (
                SELECT permission_id FROM auth_user_user_permissions WHERE user_id=?1
                UNION ALL
                SELECT gp.permission_id FROM auth_group_permissions gp
                JOIN auth_user_groups ug ON ug.group_id=gp.group_id WHERE ug.user_id=?1
             )",
        )?;
        let grants = statement
            .query_map([identity.user_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Self::Staff(grants))
    }

    fn allows(&self, model: &Model, action: &str) -> bool {
        let grants = match self {
            Self::Superuser => return true,
            Self::Staff(grants) => grants,
        };
        let has = |verb: &str| {
            grants.contains(&(
                model.app.to_owned(),
                model.name.to_owned(),
                format!("{verb}_{}", model.name),
            ))
        };
        has(action) || action == "view" && has("change")
    }

    fn require(&self, model: &Model, action: &str) -> Result<(), AdminError> {
        self.allows(model, action)
            .then_some(())
            .ok_or(AdminError::Forbidden)
    }
}

pub fn can_view(
    conn: &Connection,
    identity: &Identity,
    app: &str,
    name: &str,
) -> Result<bool, AdminError> {
    let model = model_for(app, name)?;
    match Permissions::read(conn, identity) {
        Ok(access) => Ok(access.allows(model, "view")),
        Err(AdminError::Forbidden) => Ok(false),
        Err(error) => Err(error),
    }
}

pub fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#x27;")
}

pub fn document(title: &str, body: &str) -> String {
    format!(
        "<!doctype html><html lang=\"es\"><head><meta charset=\"utf-8\"><title>{}</title></head><body><header><a href=\"/admin/\">Administración</a></header><main>{body}</main></body></html>",
        escape(title),
    )
}

fn page(title: &str, body: &str) -> String {
    document(title, &format!("<h1>{}</h1>{body}", escape(title)))
}

/// Registered, real Django admin models visible to this active staff identity.
pub fn model_index(conn: &Connection, identity: &Identity) -> Result<String, AdminError> {
    render_index(conn, identity, None)
}

pub fn application_index(
    conn: &Connection,
    identity: &Identity,
    app: &str,
) -> Result<String, AdminError> {
    render_index(conn, identity, Some(app))
}

fn show_add_link(access: &Permissions, model: &Model) -> bool {
    access.allows(model, "add") && (model.name != "user" || access.allows(model, "change"))
}

fn render_index(
    conn: &Connection,
    identity: &Identity,
    selected: Option<&str>,
) -> Result<String, AdminError> {
    let access = Permissions::read(conn, identity)?;
    let mut groups = String::new();
    for app in ["ledger", "auth"] {
        if selected.is_some_and(|selected| selected != app) {
            continue;
        }
        let mut rows = String::new();
        let mut models = MODELS
            .iter()
            .filter(|model| model.app == app)
            .collect::<Vec<_>>();
        models.sort_by_key(|model| model.plural.to_lowercase());
        for model in models {
            let title = model.plural;
            let path = format!("/admin/{}/{}/", model.app, model.name);
            let can_read = access.allows(model, "view");
            let can_add = access.allows(model, "add");
            let can_delete = access.allows(model, "delete");
            if can_read || can_add || can_delete {
                rows.push_str("<li>");
                if can_read {
                    let _ = write!(rows, "<a href=\"{path}\">{title}</a>");
                } else {
                    rows.push_str(title);
                }
                if show_add_link(&access, model) {
                    let _ = write!(rows, " <a href=\"{path}add/\">Añadir</a>");
                }
                rows.push_str("</li>");
            }
        }
        if !rows.is_empty() {
            let _ = write!(
                groups,
                "<section><h2><a href=\"/admin/{app}/\">{}</a></h2><ul>{rows}</ul></section>",
                if app == "auth" {
                    "Autenticación y autorización"
                } else {
                    "Cents"
                }
            );
        }
    }
    if selected.is_some() && groups.is_empty() {
        return Err(AdminError::NotFound);
    }
    let toolbar = format!(
        "<nav><a href=\"/admin/password_change/\">Cambiar contraseña</a> <form method=\"post\" action=\"/admin/logout/\"><input type=\"hidden\" name=\"csrfmiddlewaretoken\" value=\"{}\"><button>Cerrar sesión</button></form></nav>",
        escape(&identity.csrf_token),
    );
    Ok(page("Índice de administración", &(toolbar + &groups)))
}

fn page_links(body: &mut String, page: i64, pages: i64, href: impl Fn(i64) -> String) {
    let mut last = 0;
    for number in (1..=pages).filter(|number| {
        pages <= 7 || *number <= 2 || *number >= pages - 1 || (page - number).abs() <= 2
    }) {
        if number > last + 1 {
            body.push_str(" … ");
        }
        if number == page {
            let _ = write!(body, "<span aria-current=\"page\">{number}</span>");
        } else {
            let _ = write!(body, "<a href=\"{}\">{number}</a>", escape(&href(number)));
        }
        body.push(' ');
        last = number;
    }
}

/// Read a model changelist, applying only the filters supported by Django's registered admins.
pub fn model_list(
    conn: &Connection,
    identity: &Identity,
    app: &str,
    name: &str,
    query: &ListQuery,
) -> Result<String, AdminError> {
    let model = model_for(app, name)?;
    let access = Permissions::read(conn, identity)?;
    access.require(model, "view")?;
    let mut body = changelist::filters(conn, model, query)?;
    let actions = access.allows(model, "delete");
    body.push_str(&changelist::table(
        conn,
        model,
        query,
        actions.then_some(&identity.csrf_token),
    )?);
    if show_add_link(&access, model) {
        let _ = write!(body, "<a href=\"/admin/{app}/{name}/add/\">Añadir</a>");
    }
    Ok(page(model.plural, &body))
}

/// View-only staff see the stored object without editable controls.
pub fn view(
    conn: &Connection,
    identity: &Identity,
    app: &str,
    name: &str,
    object_id: i64,
) -> Result<String, AdminError> {
    let model = model_for(app, name)?;
    let access = Permissions::read(conn, identity)?;
    if access.allows(model, "change") {
        return operator::initial_form(conn, identity, &access, model, Some(object_id));
    }
    access.require(model, "view")?;
    let value = model
        .object_name(conn, object_id)?
        .ok_or(AdminError::NotFound)?;
    let mut body = format!(
        "<p>{}</p><p><a href=\"/admin/{app}/{name}/{object_id}/history/\">Histórico</a></p>",
        escape(&value),
    );
    if name == "tag" {
        body.push_str(&post_form(&identity.csrf_token, false));
        body.push_str("</form>");
    } else {
        body.push_str(&model.description(conn, object_id)?);
    }
    if access.allows(model, "delete") {
        let _ = write!(
            body,
            "<p><a href=\"/admin/{app}/{name}/{object_id}/delete/\">Eliminar</a></p>"
        );
    }
    Ok(page(&format!("{} · {}", model.singular, object_id), &body))
}

fn post_form(csrf: &str, multipart: bool) -> String {
    let encoding = if multipart {
        " enctype=\"multipart/form-data\""
    } else {
        ""
    };
    format!(
        "<form method=\"post\"{encoding}><input type=\"hidden\" name=\"csrfmiddlewaretoken\" value=\"{}\">",
        escape(csrf)
    )
}

fn select_option(body: &mut String, value: &str, label: &str, selected: bool) {
    let selected = if selected { " selected" } else { "" };
    let _ = write!(
        body,
        "<option value=\"{}\"{selected}>{}</option>",
        escape(value),
        escape(label)
    );
}

fn form_error(body: &mut String, error: Option<&str>) {
    if let Some(error) = error {
        let _ = write!(
            body,
            "<ul class=\"errorlist\"><li>{}</li></ul>",
            escape(error)
        );
    }
}

fn save_buttons(add: bool, view: bool) -> String {
    let mut buttons = "<button name=\"_save\" value=\"1\">Guardar</button>".to_owned();
    if view {
        buttons.push_str(
            "<button name=\"_continue\" value=\"1\">Guardar y continuar editando</button>",
        );
    }
    if add {
        buttons.push_str("<button name=\"_addanother\" value=\"1\">Guardar y añadir otro</button>");
    }
    buttons
}

// Keep the library's original typed Tag entry points on the same operator path as HTTP.
pub const TAG: (&str, &str) = ("ledger", "tag");

pub fn tag_add_form(conn: &Connection, identity: &Identity) -> Result<String, AdminError> {
    operator::form(conn, identity, TAG, None)
}

pub fn tag_invalid_form(
    conn: &Connection,
    identity: &Identity,
    object_id: Option<i64>,
    submitted: &str,
    error: &str,
) -> Result<String, AdminError> {
    let model = model_for(TAG.0, TAG.1)?;
    let access = Permissions::read(conn, identity)?;
    access.require(model, if object_id.is_some() { "change" } else { "add" })?;
    operator::form_page(
        conn,
        identity,
        &access,
        model,
        object_id,
        &operator::Form::from([("name".into(), vec![submitted.into()])]),
        &std::collections::BTreeMap::from([("name", error.into())]),
    )
}

pub fn tag_delete_form(
    conn: &Connection,
    identity: &Identity,
    id: i64,
) -> Result<String, AdminError> {
    operator::deletion_form(conn, identity, TAG, id)
}

fn save_tag(
    conn: &mut Connection,
    identity: &Identity,
    id: Option<i64>,
    name: &str,
) -> Result<i64, AdminError> {
    let form = operator::Form::from([("name".into(), vec![name.into()])]);
    match operator::save(conn, identity, TAG, id, &form, None)? {
        operator::SaveResult::Saved { id, .. } => Ok(id),
        operator::SaveResult::Form(_) => {
            unreachable!("invalid Tag names return AdminError::Invalid")
        }
    }
}

pub fn tag_create(
    conn: &mut Connection,
    identity: &Identity,
    name: &str,
) -> Result<i64, AdminError> {
    save_tag(conn, identity, None, name)
}

pub fn tag_update(
    conn: &mut Connection,
    identity: &Identity,
    id: i64,
    name: &str,
) -> Result<(), AdminError> {
    save_tag(conn, identity, Some(id), name).map(|_| ())
}

pub fn tag_delete(
    conn: &mut Connection,
    identity: &Identity,
    id: i64,
) -> Result<String, AdminError> {
    match operator::delete(conn, identity, TAG, id)? {
        operator::DeleteResult::Deleted { description, .. } => Ok(description),
        operator::DeleteResult::Form(_) => unreachable!("Tag has no protected relations"),
    }
}

pub fn tag_notice(action: &str, name: &str) -> String {
    let verb = match action {
        "add" => "añadida",
        "change" => "actualizada",
        "delete" => "eliminada",
        _ => "guardada",
    };
    format!("La etiqueta «{name}» fue {verb} correctamente.")
}

pub fn success_message(action: &str, name: &str) -> String {
    page(
        "Operación completada",
        &format!(
            "<ul class=\"messages\"><li class=\"success\">{}</li></ul><a href=\"/admin/ledger/tag/\">Volver a etiquetas</a>",
            escape(&tag_notice(action, name))
        ),
    )
}

#[cfg(test)]
mod tests;
