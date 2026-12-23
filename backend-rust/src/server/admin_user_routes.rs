use super::{
    AdminError, AdminRequest, AdminResponse, Identity, editor_location, redirect_with_notice,
};
use crate::server::http::{Header, Request, raw_html, redirect};
use crate::server::{
    auth_hash, current_session_identity, encode_current_password, operator_cli::password_error,
    random_string, session_cookie, session_key, sign_session, transaction_behavior,
    verify_password, verify_session,
};
use backend_rust_admin::operator::users;
use chrono::{DateTime, Utc};
use rusqlite::{Connection, Transaction, params};
use serde_json::Value;

const USERS: &str = "/admin/auth/user/";

pub(super) fn add(
    input: &AdminRequest<'_>,
    db: &mut Connection,
    identity: &Identity,
) -> AdminResponse {
    users::authorize_add(db, identity)?;
    let form = |username: &str, error: Option<&str>| {
        Ok(raw_html(
            200,
            users::credentials_form(identity, true, true, username, error),
        ))
    };
    if input.method != "POST" {
        return form("", None);
    }
    let username = input.field("username").unwrap_or_default();
    let username = username.trim();
    let encoded = match encoded_password(input, true, &[username]) {
        Ok(encoded) => encoded,
        Err(error) => return form(username, Some(error)),
    };
    let transaction = db.transaction_with_behavior(transaction_behavior())?;
    let id = match users::create(&transaction, identity, username, &encoded) {
        Ok(id) => id,
        Err(AdminError::Invalid(error)) => return form(username, Some(&error)),
        Err(error) => return Err(error),
    };
    transaction.commit()?;
    let location = editor_location(USERS, id, |key| input.field(key).is_some());
    Ok(redirect_with_notice(
        location.as_deref().unwrap_or(USERS),
        &format!("Se añadió correctamente «{username}»."),
    ))
}

pub(super) fn change_password(
    input: &AdminRequest<'_>,
    db: &mut Connection,
    identity: &Identity,
    id: i64,
) -> AdminResponse {
    let user = users::password_user(db, identity, id)?;
    let form = |error| {
        Ok(raw_html(
            200,
            users::credentials_form(identity, false, user.usable_password, &user.username, error),
        ))
    };
    if input.method != "POST" {
        return form(None);
    }
    let attributes = [
        user.username.as_str(),
        user.first_name.as_str(),
        user.last_name.as_str(),
        user.email.as_str(),
    ];
    let encoded = match encoded_password(input, user.usable_password, &attributes) {
        Ok(encoded) => encoded,
        Err(error) => return form(Some(error)),
    };
    let usable = !encoded.starts_with('!');
    if !usable && input.field("unset-password").is_none() {
        return Ok(redirect_with_notice(
            &format!("{USERS}{id}/password/"),
            "Los datos del formulario son contradictorios. Inténtalo de nuevo.",
        ));
    }
    let changed = if usable
        || (input
            .field("password1")
            .is_some_and(|value| !value.is_empty())
            && input
                .field("password2")
                .is_some_and(|value| !value.is_empty()))
    {
        &["password"][..]
    } else {
        &[]
    };
    let auth = (id == identity.user_id).then(|| auth_hash(&encoded));
    let cookie = save_password(input.http, db, identity, auth, |tx| {
        users::set_password(tx, identity, id, &encoded, changed)
    })?;
    let notice = if usable {
        "Se cambió la contraseña correctamente."
    } else {
        "Se deshabilitó la autenticación por contraseña."
    };
    Ok(redirect_with_notice(&format!("{USERS}{id}/change/"), notice).with_header(cookie))
}

// A password update and rotation of the current session must commit together.
fn save_password(
    req: &Request,
    db: &mut Connection,
    identity: &Identity,
    auth: Option<String>,
    update: impl FnOnce(&Transaction<'_>) -> Result<(), AdminError>,
) -> Result<Header, AdminError> {
    let old_key = session_key(req).ok_or(AdminError::Forbidden)?;
    let transaction = db.transaction_with_behavior(transaction_behavior())?;
    let session = current_session_identity(&transaction, req)
        .filter(|session| session.user_id == identity.user_id)
        .ok_or(AdminError::Forbidden)?;
    update(&transaction)?;
    let key = cycle_session(&transaction, &old_key, auth)?;
    transaction.commit()?;
    let age = DateTime::parse_from_rfc3339(&session.expires_at)
        .ok()
        .map(|expiry| {
            (expiry.with_timezone(&Utc) - Utc::now())
                .num_seconds()
                .max(0) as u64
        });
    Ok(session_cookie(&key, age))
}

pub(super) fn change_own_password(
    input: &AdminRequest<'_>,
    db: &mut Connection,
    identity: &Identity,
) -> AdminResponse {
    let form = |error| Ok(raw_html(200, users::own_password_form(identity, error)));
    if input.method != "POST" {
        return form(None);
    }
    let (current, username, first, last, email) = db.query_row(
        "SELECT password,username,first_name,last_name,email FROM auth_user WHERE id=?1",
        [identity.user_id],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        },
    )?;
    if input
        .field("old_password")
        .is_none_or(|password| verify_password(&password, &current).is_none())
    {
        return form(Some("Su contraseña antigua es incorrecta."));
    }
    let encoded = match encode_confirmed(
        input.field("new_password1"),
        input.field("new_password2"),
        &[&username, &first, &last, &email],
    ) {
        Ok(encoded) => encoded,
        Err(error) => return form(Some(error)),
    };
    let cookie = save_password(input.http, db, identity, Some(auth_hash(&encoded)), |tx| {
        users::set_own_password(tx, identity, &current, &encoded)
    })?;
    Ok(redirect("/admin/password_change/done/").with_header(cookie))
}

fn encoded_password(
    input: &AdminRequest<'_>,
    allow_disable: bool,
    attributes: &[&str],
) -> Result<String, &'static str> {
    if let Some(value) = input.field("usable_password") {
        if !matches!(value.as_str(), "" | "true" | "false") {
            return Err("Escoja una opción válida.");
        }
        if allow_disable && value == "false" {
            return Ok(format!("!{}", random_string(40)));
        }
    }
    encode_confirmed(
        input.field("password1"),
        input.field("password2"),
        attributes,
    )
}

fn encode_confirmed(
    first: Option<String>,
    second: Option<String>,
    attributes: &[&str],
) -> Result<String, &'static str> {
    let first = first
        .filter(|value| !value.is_empty())
        .ok_or("Este campo es obligatorio.")?;
    let second = second
        .filter(|value| !value.is_empty())
        .ok_or("Este campo es obligatorio.")?;
    if first != second {
        return Err("Los dos campos de contraseña no coinciden.");
    }
    if let Some(error) = password_error(&first, attributes) {
        return Err(error);
    }
    Ok(encode_current_password(&first))
}

fn cycle_session(
    transaction: &Transaction<'_>,
    previous: &str,
    auth: Option<String>,
) -> Result<String, AdminError> {
    let (signed, expiry): (String, String) = transaction.query_row(
        "SELECT session_data,expire_date FROM django_session WHERE session_key=?1",
        [previous],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let mut data = verify_session(&signed).ok_or(AdminError::Forbidden)?;
    if let Some(auth) = auth {
        data["_auth_user_hash"] = Value::String(auth);
    }
    let key = random_string(32);
    transaction.execute(
        "INSERT INTO django_session (session_key,session_data,expire_date) VALUES (?1,?2,?3)",
        params![key, sign_session(&data)?, expiry],
    )?;
    if transaction.execute(
        "DELETE FROM django_session WHERE session_key=?1",
        [previous],
    )? != 1
    {
        return Err(AdminError::Forbidden);
    }
    Ok(key)
}
