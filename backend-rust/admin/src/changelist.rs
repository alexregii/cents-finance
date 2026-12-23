use crate::catalog::{Choices, Field, choice_label, object_labels};
use crate::{AdminError, ListQuery, Model, escape, model_for};
use rusqlite::{Connection, params_from_iter, types::Value};
use std::{collections::BTreeSet, fmt::Write as _};

const PER_PAGE: i64 = 100;

struct Column {
    label: &'static str,
    text: String,
    order: Option<String>,
    choices: Choices,
}

fn columns(model: &Model) -> Vec<Column> {
    use crate::catalog::Kind::*;
    let names: &[&str] = match model.name {
        "transaction" => &[
            "date",
            "description",
            "account",
            "kind",
            "amount",
            "category",
            "archived",
        ],
        "category" => &["name", "kind", "parent", "active"],
        "user" => &["username", "email", "first_name", "last_name", "is_staff"],
        _ => {
            return vec![Column {
                label: model.singular,
                text: model.representation.into(),
                order: None,
                choices: &[],
            }];
        }
    };
    names
        .iter()
        .map(|name| {
            let field = model.field(name).expect("catalogued list field");
            let column = format!("m.{}", field.column);
            let order = match field.kind {
                Related(target) => format!("(SELECT name FROM ledger_{target} WHERE id={column})"),
                _ => column,
            };
            let text = match field.kind {
                Date => format!("strftime('%d/%m/%Y',{order})"),
                Money(_) => format!("printf('%.2f',{order})"),
                Check => format!("CASE {order} WHEN 0 THEN 'No' ELSE 'Sí' END"),
                // Show the full path, but sort by the leaf name like Django.
                Related("category") if field.name() == "category" => {
                    "(SELECT COALESCE(p.name || ' · ', '') || c.name FROM ledger_category c
                     LEFT JOIN ledger_category p ON p.id=c.parent_id WHERE c.id=m.category_id)"
                        .into()
                }
                _ => order.clone(),
            };
            let choices: Choices = match field.kind {
                Choice(choices) => choices,
                _ => &[],
            };
            Column {
                label: field.label,
                text,
                order: Some(order),
                choices,
            }
        })
        .collect()
}

fn ordering(columns: &[Column], query: &ListQuery, actions: bool, fallback: &str) -> String {
    let ordered = query
        .ordering
        .as_deref()
        .unwrap_or_default()
        .split('.')
        .filter_map(|token| {
            let descending = token.starts_with('-');
            let index = token
                .trim_start_matches('-')
                .parse::<usize>()
                .ok()?
                .checked_sub(usize::from(actions))?;
            let order = columns.get(index)?.order.as_deref()?;
            Some(format!(
                "{order} {}",
                if descending { "DESC" } else { "ASC" }
            ))
        })
        .collect::<Vec<_>>();
    if ordered.is_empty() {
        fallback.to_owned()
    } else {
        format!("{}, {fallback}", ordered.join(", "))
    }
}

/// Django's search accepts quoted terms and combines the terms with AND.
fn search_terms(input: &str) -> Vec<String> {
    let mut terms = Vec::new();
    let mut tail = input.trim();
    while !tail.is_empty() {
        let quoted = tail.strip_prefix(['\'', '"']).and_then(|after| {
            let quote = tail.chars().next()?;
            let mut escaped = false;
            for (index, ch) in after.char_indices() {
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == quote {
                    let term = after[..index]
                        .replace(&format!("\\{quote}"), &quote.to_string())
                        .replace("\\\\", "\\");
                    return Some((term, &after[index + quote.len_utf8()..]));
                }
            }
            None
        });
        if let Some((term, rest)) = quoted {
            terms.push(term);
            tail = rest.trim_start();
        } else {
            let end = tail.find(char::is_whitespace).unwrap_or(tail.len());
            terms.push(tail[..end].to_owned());
            tail = tail[end..].trim_start();
        }
    }
    terms
}

fn search_fields(model: &Model) -> &'static [&'static str] {
    match (model.app, model.name) {
        ("ledger", "transaction") => &["m.description", "m.notes"],
        ("auth", "user") => &["m.username", "m.first_name", "m.last_name", "m.email"],
        ("auth", "group") => &["m.name"],
        _ => &[],
    }
}

impl ListQuery {
    // The form, the row count, the action selection and the date links share the same filters.
    fn filters(&self, model: &Model) -> Vec<(&'static Field, Option<Value>)> {
        let filter =
            |name: &str, value| (model.field(name).expect("catalogued list filter"), value);
        let boolean = |value: Option<bool>| value.map(|value| Value::Integer(i64::from(value)));
        match model.name {
            "category" => vec![
                filter("kind", self.kind.clone().map(Value::Text)),
                filter("active", boolean(self.active)),
            ],
            "transaction" => vec![
                filter("kind", self.kind.clone().map(Value::Text)),
                filter("account", self.account_id.map(Value::Integer)),
                filter("archived", boolean(self.archived)),
                filter("source", self.source.clone().map(Value::Text)),
            ],
            "user" => vec![
                filter("is_staff", boolean(self.staff)),
                filter("is_superuser", boolean(self.superuser)),
                filter("is_active", boolean(self.active)),
                filter("groups", self.group_id.map(Value::Integer)),
            ],
            _ => Vec::new(),
        }
    }
}

fn filtered(model: &Model, query: &ListQuery) -> (String, Vec<Value>) {
    let mut from = format!("FROM {} m WHERE 1=1", model.table());
    let mut values = Vec::new();
    for (field, value) in query.filters(model) {
        let Some(value) = value else { continue };
        if let Some(relation) = model.relation(field) {
            let _ = write!(
                from,
                " AND EXISTS (SELECT 1 FROM {} x WHERE x.{}=m.id AND x.{}=?)",
                relation.table, relation.source, relation.target
            );
        } else {
            let _ = write!(from, " AND m.{}=?", field.column);
        }
        values.push(value);
    }
    if model.name == "transaction" {
        for (part, selected) in [
            ("%Y", query.year.map(|year| format!("{year:04}"))),
            ("%m", query.month.map(|month| format!("{month:02}"))),
            ("%d", query.day.map(|day| format!("{day:02}"))),
        ] {
            if let Some(value) = selected {
                let _ = write!(from, " AND strftime('{part}',m.date)=?");
                values.push(Value::Text(value));
            }
        }
    }
    let columns = search_fields(model);
    if !columns.is_empty() {
        let search = query.search.as_deref().unwrap_or_default();
        for term in search_terms(search) {
            let term = term
                .replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_");
            let clauses = columns
                .iter()
                .map(|column| format!("{column} LIKE ? ESCAPE '\\'"))
                .collect::<Vec<_>>();
            let _ = write!(from, " AND ({})", clauses.join(" OR "));
            values.extend(columns.iter().map(|_| Value::Text(format!("%{term}%"))));
        }
    }
    (from, values)
}

pub(super) fn filters(
    conn: &Connection,
    model: &Model,
    query: &ListQuery,
) -> Result<String, AdminError> {
    use crate::catalog;
    use crate::catalog::Kind::*;
    let fields = query.filters(model);
    if fields.is_empty() && search_fields(model).is_empty() {
        return Ok(String::new());
    }
    let mut body = String::from("<form method=\"get\">");
    if !search_fields(model).is_empty() {
        let _ = write!(
            body,
            "<label>Buscar <input name=\"q\" value=\"{}\"></label>",
            escape(query.search.as_deref().unwrap_or_default())
        );
    }
    for (field, value) in fields {
        let name = field.name();
        let selected = value.as_ref().map(catalog::plain);
        let lookup = match field.kind {
            Related(_) | Multiple(_) => "id__exact",
            _ => "exact",
        };
        let all = if matches!(name, "active" | "account") {
            "Todas"
        } else {
            "Todos"
        };
        let _ = write!(
            body,
            "<label>{} <select name=\"{name}__{lookup}\">",
            field.label
        );
        crate::select_option(&mut body, "", all, false);
        let mut option = |value: &str, label: &str| {
            crate::select_option(&mut body, value, label, selected.as_deref() == Some(value));
        };
        match field.kind {
            Check => {
                option("1", "Sí");
                option("0", "No");
            }
            Choice(choices) => {
                let mut choices = choices.to_vec();
                if name == "kind" {
                    // List filters put Gasto before Ingreso, the reverse of the editor.
                    choices.swap(0, 1);
                }
                for (value, label) in choices {
                    option(value, label);
                }
            }
            Related(_) | Multiple(_) => {
                for (id, label) in model.options(conn, field.kind)? {
                    option(&id.to_string(), &label);
                }
            }
            _ => unreachable!("only choices and relations use list filters"),
        }
        body.push_str("</select></label>");
    }
    let action = if model.app == "auth" {
        "Buscar"
    } else {
        "Filtrar"
    };
    let _ = write!(body, "<button>{action}</button></form>");
    if model.name == "transaction" {
        body.push_str(&date_hierarchy(conn, query)?);
    }
    Ok(body)
}

fn query_string(fields: &[(&str, Option<String>)]) -> String {
    fields
        .iter()
        .filter_map(|(key, value)| {
            Some(format!(
                "{key}={}",
                backend_rust::query::quote_plus(value.as_deref()?)
            ))
        })
        .collect::<Vec<_>>()
        .join("&")
}

fn boolean(value: Option<bool>) -> Option<String> {
    value.map(|value| i32::from(value).to_string())
}

fn date_url(query: &ListQuery, year: Option<i32>, month: Option<u32>, day: Option<u32>) -> String {
    let path = "/admin/ledger/transaction/";
    let query = query_string(&[
        ("q", query.search.clone()),
        ("kind__exact", query.kind.clone()),
        (
            "account__id__exact",
            query.account_id.map(|id| id.to_string()),
        ),
        ("archived__exact", boolean(query.archived)),
        ("source__exact", query.source.clone()),
        ("date__year", year.map(|year| year.to_string())),
        ("date__month", month.map(|month| month.to_string())),
        ("date__day", day.map(|day| day.to_string())),
    ]);
    if query.is_empty() {
        path.into()
    } else {
        format!("{path}?{query}")
    }
}

fn date_hierarchy(conn: &Connection, query: &ListQuery) -> Result<String, AdminError> {
    let dates = transaction_dates(conn, query)?;
    let (Some(&(first_year, first_month, _)), Some(&(last_year, last_month, _))) =
        (dates.first(), dates.last())
    else {
        return Ok(String::new());
    };
    let mut year = query.year;
    let mut month = query.month;
    if year.is_none() && first_year == last_year {
        year = Some(first_year);
        if first_month == last_month {
            month = Some(first_month);
        }
    }
    let mut links = Vec::new();
    let mut link = |year, month, day, label: &str| {
        let href = date_url(query, year, month, day);
        links.push(format!(
            "<a href=\"{}\">{}</a>",
            escape(&href),
            escape(label)
        ));
    };
    match (year, month) {
        (None, _) => {
            for y in dates.iter().map(|date| date.0).collect::<BTreeSet<_>>() {
                link(Some(y), None, None, &y.to_string());
            }
        }
        (Some(y), None) => {
            link(None, None, None, "Todas las fechas");
            for m in dates.iter().map(|date| date.1).collect::<BTreeSet<_>>() {
                link(year, Some(m), None, &format!("{y}-{m:02}"));
            }
        }
        (Some(y), Some(m)) => {
            if query.year.is_none()
                && query.month.is_none()
                && query.day.is_none()
                && query.search.is_none()
                && query.kind.is_none()
                && query.account_id.is_none()
                && query.archived.is_none()
                && query.source.is_none()
            {
                link(None, None, None, "Todas las fechas");
            }
            link(year, None, None, &y.to_string());
            if let Some(day) = query.day {
                link(year, month, None, &format!("{y}-{m:02}"));
                links.push(format!("{y}-{m:02}-{day:02}"));
            } else {
                for (_, _, day) in dates {
                    link(year, month, Some(day), &format!("{m:02}/{day:02}"));
                }
            }
        }
    }
    Ok(format!("<nav class=\"toplinks\">{}</nav>", links.join(" ")))
}

fn transaction_dates(
    connection: &Connection,
    query: &ListQuery,
) -> Result<Vec<(i32, u32, u32)>, AdminError> {
    let (from, values) = filtered(model_for("ledger", "transaction")?, query);
    let mut statement =
        connection.prepare(&format!("SELECT DISTINCT m.date {from} ORDER BY m.date"))?;
    let dates = statement.query_map(params_from_iter(values), |row| {
        let date: String = row.get(0)?;
        let part = |range| date.get(range).unwrap_or_default();
        Ok((
            part(0..4).parse().unwrap_or_default(),
            part(5..7).parse().unwrap_or_default(),
            part(8..10).parse().unwrap_or_default(),
        ))
    })?;
    Ok(dates.collect::<rusqlite::Result<_>>()?)
}

fn query_url(
    model: &Model,
    query: &ListQuery,
    page: i64,
    order: Option<&str>,
    all: bool,
) -> String {
    let active = if model.app == "auth" {
        "is_active__exact"
    } else {
        "active__exact"
    };
    let fields = [
        ("q", query.search.clone()),
        ("kind__exact", query.kind.clone()),
        (active, boolean(query.active)),
        ("archived__exact", boolean(query.archived)),
        ("source__exact", query.source.clone()),
        (
            "account__id__exact",
            query.account_id.map(|value| value.to_string()),
        ),
        ("date__year", query.year.map(|value| value.to_string())),
        ("date__month", query.month.map(|value| value.to_string())),
        ("date__day", query.day.map(|value| value.to_string())),
        ("is_staff__exact", boolean(query.staff)),
        ("is_superuser__exact", boolean(query.superuser)),
        (
            "groups__id__exact",
            query.group_id.map(|value| value.to_string()),
        ),
        ("o", order.map(str::to_owned)),
        ("p", (page != 1).then(|| page.to_string())),
        ("all", all.then(String::new)),
    ];
    format!("?{}", query_string(&fields))
}

pub(super) fn action_rows(
    connection: &Connection,
    model: &Model,
    query: &ListQuery,
) -> rusqlite::Result<Vec<(i64, String)>> {
    let (from, values) = filtered(model, query);
    let order = ordering(&columns(model), query, true, model.ordering);
    let sql = format!(
        "SELECT m.id, {} {from} ORDER BY {order}",
        model.representation
    );
    object_labels(connection, &sql, params_from_iter(values))
}

pub struct AutocompletePage {
    pub rows: Vec<(i64, String)>,
    pub more: bool,
}

/// Django also accepts references from some models outside the admin registry.
pub fn autocomplete_field(
    connection: &Connection,
    identity: &crate::Identity,
    source: (&str, &str, &str),
    term: &str,
    page: &str,
) -> Result<AutocompletePage, AdminError> {
    let target = match source {
        ("admin", "logentry", "user")
        | (
            "ledger",
            "dashboardpreferences" | "monthlydashboardsnapshot" | "categorymergeoperation",
            "user",
        ) => ("auth", "user"),
        ("ledger", "transactionallocation", "transaction") => ("ledger", "transaction"),
        ("ledger", "reconciliationsnapshot" | "subscriptionreview" | "categoryrule", "account")
        | ("ledger", "categoryrule" | "transactionallocation", "category")
        | ("ledger", "categorymergeoperation", "destination")
        | ("ledger", "savingsobjective", "recurring_rule") => return Err(AdminError::NotFound),
        (app, model, field) => {
            let target = crate::catalog::registered_relation(app, model, field)
                .ok_or(AdminError::Forbidden)?;
            if search_fields(target).is_empty() {
                return Err(AdminError::NotFound);
            }
            (target.app, target.name)
        }
    };
    autocomplete(connection, identity, target, term, page)
}

pub fn autocomplete(
    connection: &Connection,
    identity: &crate::Identity,
    target: (&str, &str),
    term: &str,
    page: &str,
) -> Result<AutocompletePage, AdminError> {
    let model = crate::model_for(target.0, target.1)?;
    crate::Permissions::read(connection, identity)?.require(model, "view")?;
    let query = ListQuery {
        search: Some(term.to_owned()),
        ..ListQuery::default()
    };
    let (from, mut values) = filtered(model, &query);
    let total: i64 = connection.query_row(
        &format!("SELECT COUNT(*) {from}"),
        params_from_iter(&values),
        |row| row.get(0),
    )?;
    const PAGE_SIZE: i64 = 20;
    let pages = ((total + PAGE_SIZE - 1) / PAGE_SIZE).max(1);
    let page = if page == "last" {
        pages
    } else {
        page.parse::<i64>().map_err(|_| AdminError::NotFound)?
    };
    if !(1..=pages).contains(&page) {
        return Err(AdminError::NotFound);
    }
    let sql = format!(
        "SELECT m.id, {} {from} ORDER BY {} LIMIT ? OFFSET ?",
        model.representation, model.ordering
    );
    values.extend([
        Value::Integer(PAGE_SIZE),
        Value::Integer((page - 1) * PAGE_SIZE),
    ]);
    let rows = object_labels(connection, &sql, params_from_iter(values))?;
    Ok(AutocompletePage {
        rows,
        more: page < pages,
    })
}

pub(super) fn table(
    connection: &Connection,
    model: &Model,
    query: &ListQuery,
    csrf_token: Option<&str>,
) -> Result<String, AdminError> {
    let actions = csrf_token.is_some();
    let columns = columns(model);
    let (from, mut values) = filtered(model, query);
    let total: i64 = connection.query_row(
        &format!("SELECT COUNT(*) {from}"),
        params_from_iter(&values),
        |row| row.get(0),
    )?;
    let all = query.all && total <= 200;
    let pages = ((total + PER_PAGE - 1) / PER_PAGE).max(1);
    let page = if all { 1 } else { query.page.unwrap_or(1) };
    if !(1..=pages).contains(&page) {
        return Err(AdminError::InvalidPage);
    }
    let select = columns
        .iter()
        .map(|column| format!("COALESCE(CAST({} AS TEXT),'—')", column.text))
        .collect::<Vec<_>>()
        .join(", ");
    let order = ordering(&columns, query, actions, model.ordering);
    values.extend([
        Value::Integer(if all { 200 } else { PER_PAGE }),
        Value::Integer((page - 1) * PER_PAGE),
    ]);
    let sql = format!("SELECT m.id, {select} {from} ORDER BY {order} LIMIT ? OFFSET ?");
    let mut statement = connection.prepare(&sql)?;
    let mut rows = statement.query(params_from_iter(values))?;
    let mut body = String::new();
    let action_form = csrf_token.filter(|_| total > 0);
    if let Some(token) = action_form {
        let _ = write!(
            body,
            "{}<input type=\"hidden\" name=\"index\" value=\"0\"><label>Acción <select name=\"action\"><option value=\"\">---------</option><option value=\"delete_selected\">Eliminar {} seleccionados</option></select></label><button>Aplicar</button>",
            crate::post_form(token, false),
            model.plural.to_lowercase(),
        );
        if pages > 1 {
            body.push_str("<label><input type=\"checkbox\" name=\"select_across\" value=\"1\"> Aplicar a todos los resultados filtrados</label>");
        }
    }
    body.push_str("<table id=\"result_list\"><thead><tr>");
    if action_form.is_some() {
        body.push_str("<th scope=\"col\">Selección</th>");
    }
    for (index, column) in columns.iter().enumerate() {
        if column.order.is_some() {
            let key = (index + usize::from(actions)).to_string();
            let key = if query.ordering.as_deref() == Some(&key) {
                format!("-{key}")
            } else {
                key
            };
            let href = query_url(model, query, 1, Some(&key), all);
            let _ = write!(
                body,
                "<th scope=\"col\"><a href=\"{}\">{}</a></th>",
                escape(&href),
                column.label
            );
        } else {
            let _ = write!(body, "<th scope=\"col\">{}</th>", column.label);
        }
    }
    body.push_str("</tr></thead><tbody>");
    while let Some(row) = rows.next()? {
        let id: i64 = row.get(0)?;
        let first = escape(&row.get::<_, String>(1)?);
        body.push_str("<tr>");
        if action_form.is_some() {
            let _ = write!(
                body,
                "<td><input type=\"checkbox\" name=\"_selected_action\" value=\"{id}\" aria-label=\"Seleccionar {first}\"></td>"
            );
        }
        let _ = write!(
            body,
            "<th scope=\"row\"><a href=\"/admin/{}/{}/{id}/change/\">{first}</a></th>",
            model.app, model.name
        );
        for (index, column) in columns.iter().enumerate().skip(1) {
            let value: String = row.get(index + 1)?;
            let label = choice_label(column.choices, &value);
            let _ = write!(body, "<td>{}</td>", escape(label));
        }
        body.push_str("</tr>");
    }
    body.push_str("</tbody></table>");
    if action_form.is_some() {
        body.push_str("</form>");
    }
    let _ = write!(
        body,
        "<p>{total} {}</p>",
        if total == 1 {
            model.singular.to_lowercase()
        } else {
            model.plural.to_lowercase()
        }
    );
    if pages > 1 {
        body.push_str("<nav aria-label=\"Páginas del listado\">");
        let url = |page, all| query_url(model, query, page, query.ordering.as_deref(), all);
        if all {
            let _ = write!(body, "<a href=\"{}\">Paginar</a>", escape(&url(1, false)));
        } else {
            crate::page_links(&mut body, page, pages, |number| url(number, false));
            if total <= 200 {
                let _ = write!(
                    body,
                    "<a href=\"{}\">Mostrar todo</a>",
                    escape(&url(1, true))
                );
            }
        }
        body.push_str("</nav>");
    }
    Ok(body)
}
