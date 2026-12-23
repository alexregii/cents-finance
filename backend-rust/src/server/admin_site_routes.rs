use super::{
    AdminRequest, AdminResponse, FORM_METHODS, HttpResponse, Identity, admin, header, html,
    method_not_allowed, user_accounts,
};
use crate::server::http::{Request, bytes, raw_html, redirect, reply_with_headers};
use crate::server::session::{self, Access, LoginError};
use crate::server::{
    csrf_context_token, csrf_cookie, csrf_token, login_response, mask_token, session_cookie,
    session_key,
};
use backend_rust_admin::escape;
use rusqlite::Connection;
use serde_json::json;

pub(super) const LOGIN: &str = "/admin/login/";
pub(super) const LOGOUT: &str = "/admin/logout/";

pub(super) enum Page {
    Application(&'static str),
    PasswordChange,
    PasswordDone,
    Logout,
    Autocomplete,
    Javascript,
}

pub(super) fn page(path: &str) -> Option<Page> {
    Some(match path {
        "/admin/auth/" => Page::Application("auth"),
        "/admin/ledger/" => Page::Application("ledger"),
        "/admin/password_change/" => Page::PasswordChange,
        "/admin/password_change/done/" => Page::PasswordDone,
        LOGOUT => Page::Logout,
        "/admin/autocomplete/" => Page::Autocomplete,
        "/admin/jsi18n/" => Page::Javascript,
        _ => return None,
    })
}

pub(super) fn handle(
    page: Page,
    input: &AdminRequest<'_>,
    db: &mut Connection,
    identity: &Identity,
) -> AdminResponse {
    let method = input.method;
    let method_reply = match page {
        Page::Application(_) => None,
        Page::PasswordChange => method_response(method, FORM_METHODS),
        Page::Logout => method_response(method, &["POST"]),
        Page::PasswordDone | Page::Autocomplete | Page::Javascript => {
            method_response(method, &["GET", "HEAD"])
        }
    };
    if let Some(response) = method_reply {
        return Ok(response);
    }
    let response = match page {
        Page::Application(app) => raw_html(200, admin::application_index(db, identity, app)?),
        Page::PasswordChange => return user_accounts::change_own_password(input, db, identity),
        Page::Logout => {
            session::remove(db, session_key(input.http))?;
            html(
                200,
                "<h1>Sesión terminada</h1><a href=\"/admin/\">Iniciar sesión de nuevo</a>",
            )
            .with_header(session_cookie("", Some(0)))
        }
        Page::PasswordDone => html(
            200,
            "<h1>Cambio de contraseña exitoso</h1><p>Su contraseña ha sido cambiada.</p>",
        ),
        Page::Autocomplete => return autocomplete(db, identity, input.query),
        Page::Javascript => bytes(
            include_str!("admin_jsi18n.js").replace("\r\n", "\n"),
            "text/javascript; charset=\"utf-8\"",
        ),
    };
    Ok(response)
}

fn method_response(method: &str, allowed: &[&str]) -> Option<HttpResponse> {
    if allowed.contains(&method) {
        return None;
    }
    let response = if method == "OPTIONS" {
        html(200, "")
    } else {
        method_not_allowed()
    };
    let allow = format!("{}, OPTIONS", allowed.join(", "));
    Some(response.with_header(header("Allow", allow)))
}

fn autocomplete(db: &Connection, identity: &Identity, query: &str) -> AdminResponse {
    let values =
        form_urlencoded::parse(query.as_bytes()).collect::<std::collections::BTreeMap<_, _>>();
    let value = |name| values.get(name).map_or("", |value| value.as_ref());
    let source = (value("app_label"), value("model_name"), value("field_name"));
    let page = values.get("page").map_or("1", |value| value.as_ref());
    let page = admin::autocomplete_field(db, identity, source, value("term"), page)?;
    let results = page
        .rows
        .into_iter()
        .map(|(id, text)| json!({"id":id.to_string(),"text":text}))
        .collect::<Vec<_>>();
    Ok(reply_with_headers(
        200,
        json!({"results":results,"pagination":{"more":page.more}}),
        &[("Cache-Control", "no-store")],
    ))
}

pub(super) fn login(input: &AdminRequest<'_>, db: &mut Connection) -> HttpResponse {
    let method = input.method;
    if let Some(response) = method_response(method, FORM_METHODS) {
        return response;
    }
    let requested = input.field("next").or_else(|| {
        form_urlencoded::parse(input.query.as_bytes())
            .filter_map(|(name, value)| (name == "next").then(|| value.into_owned()))
            .last()
    });
    let next = requested.as_deref().filter(|value| {
        value.starts_with('/')
            && !value.starts_with("//")
            && !value.contains('\\')
            && !value.chars().any(char::is_control)
    });
    if method != "POST" {
        return login_form(
            input.http,
            next.unwrap_or(if requested.is_some() { "" } else { "/admin/" }),
            None,
        );
    }
    let destination = next.unwrap_or(if requested.is_some() {
        "/accounts/profile/"
    } else {
        "/admin/"
    });
    let login_error = |message| login_form(input.http, next.unwrap_or(""), Some(message));
    let username = input.field("username").unwrap_or_default();
    let password = input.field("password").unwrap_or_default();
    match session::start(db, &username, &password, Access::Administration, true) {
        Ok((_, key)) => login_response(redirect(destination), &key, &csrf_token(), true),
        Err(LoginError::Invalid) => login_error("El usuario o la contraseña no son válidos."),
        Err(LoginError::StaffRequired) => {
            login_error("Este usuario no tiene permisos para acceder a la administración.")
        }
        Err(LoginError::Unavailable | LoginError::Storage) => {
            html(503, "<h1>No se pudo crear la sesión</h1>")
        }
    }
}

fn login_form(req: &Request, next: &str, error: Option<&str>) -> HttpResponse {
    let (token, _) = csrf_context_token(req);
    let error = error.map_or_else(String::new, |error| {
        format!("<p class=\"errornote\">{}</p>", escape(error))
    });
    let form = format!(
        "{error}<form method=\"post\"><input type=\"hidden\" name=\"csrfmiddlewaretoken\" value=\"{}\"><input type=\"hidden\" name=\"next\" value=\"{}\"><label>Usuario <input name=\"username\"></label><label>Contraseña <input type=\"password\" name=\"password\"></label><button>Iniciar sesión</button></form>",
        escape(&mask_token(&token)),
        escape(next)
    );
    html(200, &form).with_header(csrf_cookie(&token))
}
