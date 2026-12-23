use super::multipart;
use super::runtime_download_routes::{media_root, resolve_media_file};
use super::{
    HttpResponse, cookie, csrf_context_token, csrf_rejection, current_session_identity,
    form_decode, form_value, header, mask_token, raw_html, routing, validate_csrf_with_form_value,
};
use crate::server::http::{Header, Request, redirect};
use backend_rust::attachments::UploadedAttachment;
use backend_rust::query::quote_next;
use backend_rust_admin::{self as admin, AdminError, Identity, ListQuery, TAG, escape, operator};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use rusqlite::Connection;
use std::path::Path;

#[path = "admin_site_routes.rs"]
mod site;
#[path = "admin_user_routes.rs"]
mod user_accounts;

type AdminResponse = Result<HttpResponse, AdminError>;
type Model<'a> = (&'a str, &'a str);
const USER: Model<'static> = ("auth", "user");
const FORM_METHODS: &[&str] = &["GET", "POST", "HEAD"];
const NOTICE_COOKIE: &str = "admin_message";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Action {
    List,
    Add,
    Change(i64),
    Delete(i64),
    History(i64),
    UserPassword(i64),
    LegacyChange,
    Invalid,
}

fn model_route(path: &str) -> Option<(Model<'_>, Action)> {
    let path = path.strip_prefix("/admin/")?.strip_suffix('/')?;
    let (app, rest) = path.split_once('/')?;
    let (name, tail) = rest.split_once('/').unwrap_or((rest, ""));
    let model = (app, name);
    // Unknown suffixes are Django's legacy object links, but malformed IDs on
    // explicit operations must stay 404s instead of redirecting to another URL.
    let action = match tail {
        "" => Action::List,
        "add" => Action::Add,
        _ => match tail.rsplit_once('/') {
            Some((id, "change")) => id.parse().map_or(Action::Invalid, Action::Change),
            Some((id, "delete")) => id.parse().map_or(Action::Invalid, Action::Delete),
            Some((id, "history")) => id.parse().map_or(Action::Invalid, Action::History),
            Some((id, "password")) if model == USER => {
                id.parse().map_or(Action::Invalid, Action::UserPassword)
            }
            _ => Action::LegacyChange,
        },
    };
    Some((model, action))
}

pub(super) fn is_attachment_form(path: &str) -> bool {
    matches!(
        model_route(path),
        Some((("ledger", "attachment"), Action::Add | Action::Change(_)))
    )
}

type Multipart = (
    serde_json::Map<String, serde_json::Value>,
    Option<UploadedAttachment>,
);

// Admin forms can carry their CSRF field in the same multipart upload as the file.
// Keep parse failures until after the site's CSRF and staff checks.
struct AdminRequest<'a> {
    http: &'a Request,
    body: &'a [u8],
    method: &'a str,
    path: &'a str,
    query: &'a str,
    multipart: Option<Result<Multipart, String>>,
}

impl<'a> AdminRequest<'a> {
    fn new(http: &'a Request, body: &'a [u8]) -> Self {
        let url = http.url();
        let method = http.method().as_str();
        let (path, query) = url.split_once('?').unwrap_or((url, ""));
        let multipart = if method == "POST"
            && let Some(kind) = multipart::content_type(http)
            && is_attachment_form(path)
        {
            Some(multipart::parse(body, kind, Some("file")))
        } else {
            None
        };
        Self {
            http,
            body,
            method,
            path,
            query,
            multipart,
        }
    }

    fn field(&self, key: &str) -> Option<String> {
        match &self.multipart {
            Some(Ok((form, _))) => form.get(key)?.as_str().map(str::to_owned),
            Some(Err(_)) => None,
            None => form_value(self.http, self.body, key),
        }
    }

    fn editor_form(self, model: Model<'_>) -> Option<(operator::Form, Option<UploadedAttachment>)> {
        if let Some(result) = self.multipart {
            let (values, upload) = result.ok()?;
            let form = values
                .into_iter()
                .filter_map(|(name, value)| match value {
                    serde_json::Value::String(text) => Some((name, vec![text])),
                    _ => None,
                })
                .collect();
            return Some((form, upload));
        }
        let form = if model == TAG {
            // Tag takes the first form-encoded value. Other editors keep repeated values.
            ["name", "_continue", "_addanother"]
                .into_iter()
                .filter_map(|key| Some((key.into(), vec![self.field(key)?])))
                .collect()
        } else {
            operator_form(self.body)?
        };
        Some((form, None))
    }
}

pub(super) fn handle(
    req: &Request,
    db: &mut Connection,
    database: &Path,
    body: &[u8],
) -> HttpResponse {
    let input = AdminRequest::new(req, body);
    let AdminRequest { path, method, .. } = input;
    if path == "/admin" {
        return append_slash(path, input.query);
    }
    if !super::is_safe(method)
        && let Err(failure) = validate_csrf_with_form_value(req, || {
            if method == "POST" {
                input.field("csrfmiddlewaretoken")
            } else {
                None
            }
        })
    {
        return csrf_rejection(failure);
    }
    let session = current_session_identity(db, req)
        .filter(|user| admin::require_staff(db, user.user_id).is_ok());
    if path == site::LOGIN {
        if matches!(method, "GET" | "HEAD") && session.is_some() {
            return redirect("/admin/");
        }
        return site::login(&input, db);
    }
    let Some(user) = session else {
        if path == site::LOGOUT {
            return redirect("/admin/");
        }
        return redirect(&format!("{}?next={}", site::LOGIN, quote_next(req.url())));
    };
    let (csrf, _) = csrf_context_token(req);
    // Mutations recheck permissions in SQLite.
    let identity = Identity {
        user_id: user.user_id,
        csrf_token: mask_token(&csrf),
    };
    staff_response(input, db, database, &identity).unwrap_or_else(admin_error)
}

fn staff_response(
    input: AdminRequest<'_>,
    db: &mut Connection,
    database: &Path,
    identity: &Identity,
) -> AdminResponse {
    let AdminRequest { path, query, .. } = input;
    if !path.ends_with('/') && trailing_slash_route(path) {
        return Ok(append_slash(path, query));
    }
    if let Some(page) = site::page(path) {
        return site::handle(page, &input, db, identity);
    }
    // Registered models expose no get_absolute_url shortcut destinations.
    if path.starts_with("/admin/r/") {
        return Err(AdminError::NotFound);
    }
    let route = model_route(path);
    let registered = route.is_some_and(|((app, name), _)| admin::registered(app, name));
    if registered && matches!(route, Some((_, Action::LegacyChange))) {
        return Ok(redirect(&format!("{path}change/")));
    }
    // Model views reject OPTIONS without the site views' Allow header.
    if !FORM_METHODS.contains(&input.method) {
        return Ok(method_not_allowed());
    }
    let post = input.method == "POST";
    if path == "/admin/" && !post {
        return Ok(raw_html(200, admin::model_index(db, identity)?));
    }
    let (model @ (app, name), action) = route.ok_or(AdminError::NotFound)?;
    match action {
        Action::Add if model == USER => user_accounts::add(&input, db, identity),
        Action::UserPassword(id) => user_accounts::change_password(&input, db, identity, id),
        Action::List if !post => {
            let result = admin::model_list(db, identity, app, name, &parse_list_query(query));
            html_list_result(&input, result)
        }
        Action::Add if !post => Ok(raw_html(200, operator::form(db, identity, model, None)?)),
        Action::Change(id) if !post => model_detail(admin::view(db, identity, app, name, id)),
        _ if !registered => Err(AdminError::NotFound),
        Action::History(id) => {
            let page = routing::form_values(query, "p")
                .next_back()
                .flatten()
                .and_then(|value| value.trim().parse().ok());
            model_detail(admin::object_history(
                db,
                identity,
                model,
                id,
                page,
                admin::format_admin_datetime,
            ))
        }
        Action::Delete(id) if !post || (input.body.is_empty() && model != TAG) => {
            model_detail(operator::deletion_form(db, identity, model, id))
        }
        Action::Delete(id) => match operator::delete(db, identity, model, id) {
            Ok(operator::DeleteResult::Form(body)) => Ok(raw_html(200, body)),
            Ok(operator::DeleteResult::Deleted { description, files }) => {
                remove_admin_media(database, files);
                saved_redirect(db, identity, model, "delete", &description, None)
            }
            Err(AdminError::NotFound) => Ok(redirect("/admin/")),
            Err(error) => Err(error),
        },
        Action::List => changelist_post(&input, db, database, identity, model),
        Action::Add => save(input, db, database, identity, model, None),
        Action::Change(id) => save(input, db, database, identity, model, Some(id)),
        Action::Invalid | Action::LegacyChange => Err(AdminError::NotFound),
    }
}

fn save(
    input: AdminRequest<'_>,
    db: &mut Connection,
    database: &Path,
    identity: &Identity,
    model: Model<'_>,
    id: Option<i64>,
) -> AdminResponse {
    let Some((submitted, upload)) = input.editor_form(model) else {
        return Ok(invalid_form());
    };
    let root = upload.as_ref().map(|_| media_root(database));
    let file = root.as_deref().zip(upload.as_ref());
    match operator::save(db, identity, model, id, &submitted, file) {
        Ok(operator::SaveResult::Form(body)) => Ok(raw_html(200, body)),
        Ok(operator::SaveResult::Saved {
            id: record,
            description,
        }) => {
            let action = if id.is_some() { "change" } else { "add" };
            saved_redirect(
                db,
                identity,
                model,
                action,
                &description,
                Some((record, &submitted)),
            )
        }
        Err(AdminError::Invalid(error)) if model == TAG => model_detail(admin::tag_invalid_form(
            db,
            identity,
            id,
            operator::form_value(&submitted, "name"),
            &error,
        )),
        Err(AdminError::NotFound) if id.is_some() || model == TAG => Ok(redirect("/admin/")),
        Err(error) => Err(error),
    }
}

fn editor_location(list: &str, id: i64, submitted: impl Fn(&str) -> bool) -> Option<String> {
    if submitted("_continue") {
        Some(format!("{list}{id}/change/"))
    } else if submitted("_addanother") {
        Some(format!("{list}add/"))
    } else {
        None
    }
}

fn saved_redirect(
    db: &Connection,
    identity: &Identity,
    model: Model<'_>,
    action: &str,
    description: &str,
    saved: Option<(i64, &operator::Form)>,
) -> AdminResponse {
    let list = format!("/admin/{}/{}/", model.0, model.1);
    let editor =
        saved.and_then(|(id, form)| editor_location(&list, id, |key| form.contains_key(key)));
    let location = match editor {
        Some(location) => location,
        None => match admin::can_view(db, identity, model.0, model.1) {
            Ok(true) => list,
            Ok(false) => "/admin/".into(),
            Err(_) if model == TAG => "/admin/".into(),
            Err(error) => return Err(error),
        },
    };
    let message = if model == TAG {
        admin::tag_notice(action, description)
    } else {
        let verb = match action {
            "add" => "añadió",
            "change" => "modificó",
            _ => "eliminó",
        };
        format!("Se {verb} correctamente «{description}».")
    };
    Ok(redirect_with_notice(&location, &message))
}

fn model_detail(result: Result<String, AdminError>) -> AdminResponse {
    match result {
        Err(AdminError::NotFound) => Ok(redirect("/admin/")),
        result => Ok(raw_html(200, result?)),
    }
}

fn trailing_slash_route(path: &str) -> bool {
    let canonical = format!("{path}/");
    canonical == site::LOGIN
        || site::page(&canonical).is_some()
        || path.strip_prefix("/admin/r/").is_some_and(|tail| {
            tail.split_once('/').is_some_and(|(content_type, object)| {
                !content_type.is_empty() && !object.is_empty()
            })
        })
        || model_route(&canonical).is_some_and(|((app, model), _)| admin::registered(app, model))
}

fn append_slash(path: &str, query: &str) -> HttpResponse {
    let location = if query.is_empty() {
        format!("{path}/")
    } else {
        format!("{path}/?{query}")
    };
    redirect(&location).with_status_code(301)
}

fn remove_admin_media(database: &Path, files: Vec<String>) {
    if files.is_empty() {
        return;
    }
    let root = media_root(database);
    for file in files {
        if let Ok(path) = resolve_media_file(&root, &file) {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn changelist_post(
    input: &AdminRequest<'_>,
    db: &mut Connection,
    database: &Path,
    identity: &Identity,
    model: Model<'_>,
) -> AdminResponse {
    use operator::bulk::{BulkResult, BulkSelection, delete};

    let url = input.http.url();
    let Some(submitted) = operator_form(input.body) else {
        return Ok(invalid_form());
    };
    if operator::form_value(&submitted, "action") != "delete_selected" {
        if !admin::can_view(db, identity, model.0, model.1)? {
            return Err(AdminError::Forbidden);
        }
        return Ok(redirect(url));
    }
    let query = parse_list_query(input.query);
    let selection = BulkSelection {
        ids: submitted
            .get("_selected_action")
            .into_iter()
            .flatten()
            .filter_map(|value| value.parse::<i64>().ok())
            .collect(),
        across: operator::form_value(&submitted, "select_across") == "1",
        confirmed: !operator::form_value(&submitted, "post").is_empty(),
    };
    let response = match delete(db, identity, model, &query, &selection)? {
        BulkResult::Form(body) => raw_html(200, body),
        BulkResult::Deleted { count, files } => {
            remove_admin_media(database, files);
            redirect_with_notice(url, &format!("Se eliminaron {count} registros."))
        }
        BulkResult::List => raw_html(
            200,
            admin::model_list(db, identity, model.0, model.1, &query)?,
        ),
        BulkResult::NoSelection => redirect(url),
    };
    Ok(response)
}

fn method_not_allowed() -> HttpResponse {
    html(405, "<h1>Método no permitido</h1>")
}

fn invalid_form() -> HttpResponse {
    html(400, "<h1>Formulario inválido</h1>")
}

fn operator_form(body: &[u8]) -> Option<operator::Form> {
    let data = std::str::from_utf8(body).ok()?;
    let mut submitted = operator::Form::new();
    for (key, value) in routing::form_pairs(data) {
        submitted.entry(key).or_default().push(value);
    }
    Some(submitted)
}

fn parse_list_query(raw: &str) -> ListQuery {
    let value = |key: &str| routing::form_values(raw, key).next().flatten();
    let bool_value = |key| {
        value(key).and_then(|v| match v.as_str() {
            "1" | "true" => Some(true),
            "0" | "false" => Some(false),
            _ => None,
        })
    };
    ListQuery {
        search: value("q"),
        kind: value("kind__exact"),
        year: value("date__year").and_then(|v| v.parse().ok()),
        month: value("date__month").and_then(|v| v.parse().ok()),
        day: value("date__day").and_then(|v| v.parse().ok()),
        active: bool_value("active__exact").or_else(|| bool_value("is_active__exact")),
        account_id: value("account__id__exact").and_then(|v| v.parse().ok()),
        archived: bool_value("archived__exact"),
        source: value("source__exact"),
        staff: bool_value("is_staff__exact"),
        superuser: bool_value("is_superuser__exact"),
        group_id: value("groups__id__exact").and_then(|value| value.parse().ok()),
        ordering: value("o"),
        page: value("p").and_then(|value| value.parse().ok()),
        all: raw
            .split('&')
            .any(|pair| pair == "all" || pair.starts_with("all=")),
    }
}

fn html(status: u16, body: &str) -> HttpResponse {
    raw_html(status, admin::document("Administración", body))
}

fn admin_error(error: AdminError) -> HttpResponse {
    match error {
        AdminError::Forbidden => html(403, "<h1>Permiso denegado</h1>"),
        AdminError::NotFound => html(404, "<h1>No encontrado</h1>"),
        AdminError::Invalid(message) => html(
            200,
            &format!(
                "<ul class=\"errorlist\"><li>{}</li></ul><a href=\"/admin/ledger/tag/add/\">Volver</a>",
                escape(&message)
            ),
        ),
        AdminError::InvalidPage => html(400, "<h1>Página no válida</h1>"),
        AdminError::Database(_) => html(500, "<h1>Error de base de datos</h1>"),
    }
}

fn notice_cookie(message: Option<&str>) -> Header {
    let (value, age) = match message {
        Some(text) => (utf8_percent_encode(text, NON_ALPHANUMERIC).to_string(), 30),
        None => (String::new(), 0),
    };
    header(
        "Set-Cookie",
        format!("{NOTICE_COOKIE}={value}; Path=/; SameSite=Lax; Max-Age={age}"),
    )
}

fn redirect_with_notice(path: &str, message: &str) -> HttpResponse {
    redirect(path).with_header(notice_cookie(Some(message)))
}

fn html_list_result(input: &AdminRequest<'_>, result: Result<String, AdminError>) -> AdminResponse {
    let page = match result {
        Err(AdminError::InvalidPage) => return Ok(redirect(&format!("{}?e=1", input.path))),
        result => result?,
    };
    let Some(message) = cookie(input.http, NOTICE_COOKIE).and_then(|value| form_decode(&value))
    else {
        return Ok(raw_html(200, page));
    };
    let notice = format!(
        "<ul class=\"messagelist\"><li class=\"success\">{}</li></ul></main>",
        escape(&message)
    );
    Ok(raw_html(200, page.replace("</main>", &notice)).with_header(notice_cookie(None)))
}

#[cfg(test)]
#[path = "../../server/tests/http/admin.rs"]
mod tests;
