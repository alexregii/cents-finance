use crate::{AdminError, Identity, Permissions, escape, model_for, page};
use chrono::{Datelike, NaiveDateTime};
use chrono_tz::Europe::Madrid;
use rusqlite::{Connection, Statement, params};
use std::fmt::Write as _;

const PAGE_SIZE: i64 = 100;

/// Displays the history Django and Rust recorded for a registered object.
pub fn object_history(
    connection: &Connection,
    identity: &Identity,
    model: (&str, &str),
    id: i64,
    requested_page: Option<i64>,
    format_time: fn(&str) -> String,
) -> Result<String, AdminError> {
    let access = Permissions::read(connection, identity)?;
    let model = model_for(model.0, model.1)?;
    let name = model
        .object_name(connection, id)?
        .ok_or(AdminError::NotFound)?;
    access.require(model, "view")?;
    let object_id = id.to_string();
    let content_type = model.content_type(connection)?;
    let total: i64 = connection.query_row(
        "SELECT COUNT(*) FROM django_admin_log WHERE content_type_id=?1 AND object_id=?2",
        params![content_type, object_id],
        |row| row.get(0),
    )?;
    let pages = ((total + PAGE_SIZE - 1) / PAGE_SIZE).max(1);
    let selected_page = requested_page
        .filter(|number| (1..=pages).contains(number))
        .unwrap_or(if requested_page.is_some() { pages } else { 1 });
    let list = format!("/admin/{}/{}/", model.app, model.name);
    let mut body = format!(
        "<nav aria-label=\"Administración\"><a href=\"{list}\">{}</a> <a href=\"{list}{id}/change/\">{}</a></nav><section id=\"change-history\">",
        model.plural,
        escape(&name),
    );
    if total == 0 {
        body.push_str("<p>Este objeto no tiene un historial de cambios. Probablemente no se agregó a través de este sitio de administración.</p>");
    } else {
        body.push_str("<table><thead><tr><th scope=\"col\">Fecha/hora</th><th scope=\"col\">Usuario</th><th scope=\"col\">Acción</th></tr></thead><tbody>");
        let mut statement = connection.prepare(
            "SELECT log.action_time,actor.username,actor.first_name,actor.last_name,
                    log.change_message,json_valid(log.change_message)
             FROM django_admin_log log JOIN auth_user actor ON actor.id=log.user_id
             WHERE log.content_type_id=?1 AND log.object_id=?2 ORDER BY log.action_time,log.id
             LIMIT ?3 OFFSET ?4",
        )?;
        let mut rows = statement.query(params![
            content_type,
            object_id,
            PAGE_SIZE,
            (selected_page - 1) * PAGE_SIZE
        ])?;
        // Preserve SQLite's handling of legacy field lists and duplicate keys.
        let mut events = connection.prepare(
            "WITH actions AS (
                SELECT value, CASE WHEN json_type(value,'$.added')='object' THEN json_extract(value,'$.added') END AS added,
                       CASE WHEN json_type(value,'$.changed')='object' THEN json_extract(value,'$.changed') END AS changed,
                       CASE WHEN json_type(value,'$.deleted')='object' THEN json_extract(value,'$.deleted') END AS deleted
                FROM json_each(?1) WHERE type='object'
             )
             SELECT added,changed,deleted,
                    CAST(json_extract(coalesce(added,changed,deleted),'$.name') AS TEXT),
                    CAST(json_extract(coalesce(added,changed,deleted),'$.object') AS TEXT), value
             FROM actions",
        )?;
        let mut fields =
            connection.prepare("SELECT value FROM json_each(?1,'$.fields') WHERE type='text'")?;
        while let Some(row) = rows.next()? {
            let date: String = row.get(0)?;
            let username: String = row.get(1)?;
            let first: String = row.get(2)?;
            let last: String = row.get(3)?;
            let full_name = format!("{first} {last}");
            let actor = if full_name.trim().is_empty() {
                username
            } else {
                format!("{username} ({})", full_name.trim())
            };
            let mut message: String = row.get(4)?;
            if message.starts_with('[') && row.get::<_, bool>(5)? {
                message = change_message(&message, &mut events, &mut fields)?;
            }
            let _ = write!(
                body,
                "<tr><th scope=\"row\">{}</th><td>{}</td><td>{}</td></tr>",
                escape(&format_time(&date)),
                escape(&actor),
                escape(&message)
            );
        }
        body.push_str("</tbody></table>");
        let _ = write!(
            body,
            "<p>{total} {}</p>",
            if total == 1 { "entrada" } else { "entradas" }
        );
        if pages > 1 {
            body.push_str("<nav aria-label=\"Páginas del histórico\">");
            crate::page_links(&mut body, selected_page, pages, |number| {
                format!("?p={number}")
            });
            body.push_str("</nav>");
        }
    }
    body.push_str("</section>");
    Ok(page(&format!("Histórico de modificaciones: {name}"), &body))
}

fn change_message(
    message: &str,
    events: &mut Statement<'_>,
    fields: &mut Statement<'_>,
) -> rusqlite::Result<String> {
    let mut changes = Vec::new();
    let mut rows = events.query([message])?;
    while let Some(entry) = rows.next()? {
        let added: Option<String> = entry.get(0)?;
        let changed: Option<String> = entry.get(1)?;
        let deleted: Option<String> = entry.get(2)?;
        let name: Option<String> = entry.get(3)?;
        let object: Option<String> = entry.get(4)?;
        let related = name
            .zip(object)
            .map(|(name, object)| format!("{name} “{object}”"));
        if added.is_some() {
            changes.push(match related {
                Some(object) => format!("Agregado {object}."),
                None => "Añadido.".into(),
            });
        } else if let Some(changed) = changed {
            let labels = fields
                .query_map([changed], |row| {
                    let field: String = row.get(0)?;
                    Ok(match field.as_str() {
                        "Name" => "Nombre".into(),
                        "name" => "nombre".into(),
                        "Permissions" => "Permisos".into(),
                        _ => field,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let names = match labels.split_last() {
                Some((last, rest)) if !rest.is_empty() => format!("{} y {last}", rest.join(", ")),
                Some((last, _)) => last.clone(),
                None => String::new(),
            };
            changes.push(match related {
                Some(object) => format!("Modificado {names} para {object}."),
                None => format!("Modificado {names}."),
            });
        } else if deleted.is_some()
            && let Some(object) = related
        {
            changes.push(format!("Eliminado {object}."));
        } else if deleted.is_none() {
            changes.push(entry.get::<_, String>(5)?);
        }
    }
    Ok(if changes.is_empty() {
        "No ha cambiado ningún campo.".into()
    } else {
        changes.join(" ")
    })
}

pub fn format_admin_datetime(timestamp: &str) -> String {
    const MONTHS: [&str; 12] = [
        "enero",
        "febrero",
        "marzo",
        "abril",
        "mayo",
        "junio",
        "julio",
        "agosto",
        "septiembre",
        "octubre",
        "noviembre",
        "diciembre",
    ];
    let Ok(timestamp) = NaiveDateTime::parse_from_str(timestamp, "%Y-%m-%d %H:%M:%S%.f") else {
        return timestamp.to_owned();
    };
    let local = timestamp.and_utc().with_timezone(&Madrid);
    format!(
        "{} de {} de {} a las {}",
        local.day(),
        MONTHS[local.month0() as usize],
        local.year(),
        local.format("%H:%M")
    )
}
