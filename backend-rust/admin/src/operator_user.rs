use super::text;
use crate::{
    AdminError, Identity, Permissions, escape, form_error, model_for, page, post_form, save_buttons,
};
use rusqlite::{Connection, OptionalExtension, Transaction, params, types::Value};
use std::collections::BTreeMap;
use std::fmt::Write as _;

const DUPLICATE: &str = "Ya existe un usuario con este nombre.";

fn username_error(username: &str) -> Option<&'static str> {
    if username.is_empty() {
        return Some("Este campo es obligatorio.");
    }
    if username.chars().count() > 150 {
        return Some("El valor supera la longitud máxima.");
    }
    (!username
        .chars()
        .all(|character| character.is_alphanumeric() || "_@.+-".contains(character)))
    .then_some("Introduzca un nombre de usuario válido.")
}

fn email_valid(email: &str) -> bool {
    if email.is_empty() {
        return true;
    }
    let Some((local, domain)) = email.rsplit_once('@') else {
        return false;
    };
    if local.is_empty() || domain.is_empty() || email.chars().any(char::is_control) {
        return false;
    }
    let local_valid = if local.starts_with('"') && local.ends_with('"') {
        local.len() >= 2
    } else {
        let allowed = "!#$%&'*+-/=?^_`{}|~";
        local.split('.').all(|segment| {
            !segment.is_empty()
                && segment.chars().all(|character| {
                    character.is_ascii_alphanumeric() || allowed.contains(character)
                })
        })
    };
    if !local_valid {
        return false;
    }
    if let Some(address) = domain
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
    {
        return address.parse::<std::net::IpAddr>().is_ok();
    }
    domain == "localhost"
        || (domain.trim_end_matches('.').split('.').count() > 1
            && domain.trim_end_matches('.').split('.').all(|label| {
                !label.is_empty()
                    && label.len() <= 63
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label
                        .chars()
                        .all(|character| character.is_alphanumeric() || character == '-')
            }))
}

pub(super) fn validate_edit(
    connection: &Connection,
    id: Option<i64>,
    values: &BTreeMap<&str, Value>,
    errors: &mut super::Errors,
) -> rusqlite::Result<()> {
    let username = text(values, "username");
    if let Some(error) = username_error(username) {
        errors.insert("username", error.into());
    } else if connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM auth_user WHERE id IS NOT ?1 AND username=?2)",
        params![id, username],
        |row| row.get::<_, bool>(0),
    )? {
        errors.insert("username", DUPLICATE.into());
    }
    if !email_valid(text(values, "email")) {
        errors.insert(
            "email",
            "Introduzca una dirección de correo electrónico válida.".into(),
        );
    }
    Ok(())
}

pub fn authorize_add(connection: &Connection, identity: &Identity) -> Result<(), AdminError> {
    let model = model_for("auth", "user")?;
    let access = Permissions::read(connection, identity)?;
    access.require(model, "add")?;
    access.require(model, "change")
}

pub fn create(
    connection: &Transaction<'_>,
    identity: &Identity,
    username: &str,
    encoded: &str,
) -> Result<i64, AdminError> {
    authorize_add(connection, identity)?;
    if let Some(error) = username_error(username) {
        return Err(AdminError::Invalid(error.into()));
    }
    if connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM auth_user WHERE username=?1 COLLATE NOCASE)",
        [username],
        |row| row.get::<_, bool>(0),
    )? {
        return Err(AdminError::Invalid(DUPLICATE.into()));
    }
    connection.execute(
        "INSERT INTO auth_user
         (password,username,first_name,last_name,email,is_staff,is_active,is_superuser,date_joined)
         VALUES (?1,?2,'','','',0,1,0,?3)",
        params![encoded, username, super::timestamp()],
    )?;
    let id = connection.last_insert_rowid();
    super::log_action(
        connection,
        identity,
        model_for("auth", "user")?,
        id,
        username,
        super::Action::Add,
    )?;
    Ok(id)
}

pub struct UserForPassword {
    pub username: String,
    pub first_name: String,
    pub last_name: String,
    pub email: String,
    pub usable_password: bool,
}

pub fn password_user(
    connection: &Connection,
    identity: &Identity,
    id: i64,
) -> Result<UserForPassword, AdminError> {
    let model = model_for("auth", "user")?;
    Permissions::read(connection, identity)?.require(model, "change")?;
    connection.query_row(
        "SELECT username,first_name,last_name,email,substr(password,1,1) <> '!' FROM auth_user WHERE id=?1",
        [id],
        |row| {
            Ok(UserForPassword {
                username: row.get(0)?,
                first_name: row.get(1)?,
                last_name: row.get(2)?,
                email: row.get(3)?,
                usable_password: row.get(4)?,
            })
        },
    ).optional()?.ok_or(AdminError::NotFound)
}

pub fn set_password(
    connection: &Transaction<'_>,
    identity: &Identity,
    id: i64,
    encoded: &str,
    changed: &[&str],
) -> Result<(), AdminError> {
    let user = password_user(connection, identity, id)?;
    let affected = connection.execute(
        "UPDATE auth_user SET password=?1 WHERE id=?2",
        params![encoded, id],
    )?;
    if affected != 1 {
        return Err(AdminError::NotFound);
    }
    super::log_action(
        connection,
        identity,
        model_for("auth", "user")?,
        id,
        &user.username,
        super::Action::Change(changed),
    )
}

pub fn set_own_password(
    connection: &Transaction<'_>,
    identity: &Identity,
    current: &str,
    encoded: &str,
) -> Result<(), AdminError> {
    crate::require_staff(connection, identity.user_id)?;
    let updated = connection.execute(
        "UPDATE auth_user SET password=?1 WHERE id=?2 AND password=?3",
        params![encoded, identity.user_id, current],
    )?;
    if updated != 1 {
        return Err(AdminError::Forbidden);
    }
    Ok(())
}

pub fn own_password_form(identity: &Identity, error: Option<&str>) -> String {
    let mut body = post_form(&identity.csrf_token, false);
    form_error(&mut body, error);
    body.push_str("<p><label>Contraseña antigua <input type=\"password\" name=\"old_password\" autocomplete=\"current-password\" required></label></p><p><label>Contraseña nueva <input type=\"password\" name=\"new_password1\" autocomplete=\"new-password\" required></label></p><p><label>Contraseña nueva (confirmación) <input type=\"password\" name=\"new_password2\" autocomplete=\"new-password\" required></label></p><button>Cambiar mi contraseña</button></form>");
    page("Cambiar contraseña", &body)
}

pub fn credentials_form(
    identity: &Identity,
    add: bool,
    usable: bool,
    username: &str,
    error: Option<&str>,
) -> String {
    let label = if add {
        "Añadir usuario".into()
    } else if usable {
        format!("Cambiar contraseña de {username}")
    } else {
        format!("Establecer contraseña de {username}")
    };
    let mut body = post_form(&identity.csrf_token, false);
    form_error(&mut body, error);
    if add {
        let _ = write!(
            body,
            "<label>Nombre de usuario <input name=\"username\" value=\"{}\" required maxlength=\"150\"></label>",
            escape(username)
        );
    }
    if usable || add {
        body.push_str("<fieldset><legend>Autenticación por contraseña</legend><label><input name=\"usable_password\" type=\"radio\" value=\"true\" checked> Habilitada</label><label><input name=\"usable_password\" type=\"radio\" value=\"false\"> Deshabilitada</label></fieldset>");
    }
    body.push_str("<p><label>Contraseña <input type=\"password\" name=\"password1\" autocomplete=\"new-password\"></label></p><p><label>Confirmar contraseña <input type=\"password\" name=\"password2\" autocomplete=\"new-password\"></label></p>");
    if add {
        body.push_str(&save_buttons(true, true));
    } else {
        body.push_str("<button name=\"set-password\" value=\"1\">Cambiar contraseña</button>");
        if usable {
            body.push_str(
                "<button name=\"unset-password\" value=\"1\">Deshabilitar contraseña</button>",
            );
        }
    }
    body.push_str("</form>");
    page(&label, &body)
}
