//! Read models for entry forms and command search.
use super::{
    SqlCents,
    accounts::{AccountResult, account_options},
    category_summary::{CategoryList, ParentName},
    money_json, read_snapshot,
};
use crate::query::quote_plus;
use rusqlite::Connection;
use serde_json::{Value, json};

pub fn options(connection: &Connection, localize: &dyn Fn(&str) -> String) -> AccountResult<Value> {
    let _snapshot = read_snapshot(connection)?;
    let accounts = account_options(connection, None, localize)?
        .into_iter()
        .filter(|account| account["active"] == true)
        .collect::<Vec<_>>();
    let categories = CategoryList::Active(ParentName::BlankIfMissing)
        .load(connection)?
        .into_iter()
        .map(|row| row.api_json(localize))
        .collect::<Vec<_>>();
    let refunds = connection
        .prepare(
            "SELECT id,kind,CAST(amount AS TEXT),date,description FROM ledger_transaction
         WHERE archived=0 AND kind='expense' AND transfer_group IS NULL
         ORDER BY date DESC,created_at DESC LIMIT 100",
        )?
        .query_map([], |row| {
            Ok(json!({
                "id": row.get::<_, i64>(0)?,
                "kind": row.get::<_, String>(1)?,
                "amount": money_json(row.get::<_, SqlCents>(2)?.0),
                "date": row.get::<_, String>(3)?,
                "description": row.get::<_, String>(4)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({
        "accounts": accounts,
        "categories": categories,
        "refund_candidates": refunds,
        "account_kinds": choices(&[("checking","Cuenta corriente"),("savings","Cuenta de ahorro")]),
        "category_kinds": choices(&[("income","Ingreso"),("expense","Gasto")]),
        "transaction_kinds": choices(&[("expense","Gasto"),("income","Ingreso")]),
        "transaction_sources": choices(&[("manual","Manual"),("csv","Importación CSV"),("recurring","Recurrente"),("enable_banking","Enable Banking")]),
        "recurring_frequencies": choices(&[("monthly","Mensual"),("yearly","Anual")]),
    }))
}

fn choices(items: &[(&str, &str)]) -> Vec<Value> {
    items
        .iter()
        .map(|(value, label)| json!({"value":value,"label":label}))
        .collect()
}

pub fn search(connection: &Connection, raw: &str) -> rusqlite::Result<Value> {
    let query = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(80)
        .collect::<String>();
    if query.chars().count() < 2 {
        return Ok(json!({"query":query,"groups":[]}));
    }
    let _snapshot = read_snapshot(connection)?;
    super::register_ledger_lower(connection)?;
    let pattern = query.to_lowercase();
    let groups = [
        (
            "transactions",
            "Movimientos",
            query_transactions(connection, &pattern)?,
        ),
        ("accounts", "Cuentas", query_accounts(connection, &pattern)?),
        (
            "categories",
            "Categorías",
            query_categories(connection, &pattern)?,
        ),
        ("rules", "Reglas", query_rules(connection, &pattern)?),
    ]
    .into_iter()
    .filter(|(_, _, items)| !items.is_empty())
    .map(|(id, label, items)| json!({"id":id,"label":label,"items":items}))
    .collect::<Vec<_>>();
    Ok(json!({"query":query,"groups":groups}))
}

fn query_transactions(connection: &Connection, pattern: &str) -> rusqlite::Result<Vec<Value>> {
    let mut statement = connection.prepare(
        "SELECT t.id,t.description,t.date,a.name FROM ledger_transaction t JOIN ledger_account a ON a.id=t.account_id
         WHERE t.archived=0 AND (instr(ledger_lower(t.description), ?1) OR instr(ledger_lower(t.notes), ?1)
           OR EXISTS(SELECT 1 FROM ledger_transaction_tags rel JOIN ledger_tag tag ON tag.id=rel.tag_id
                     WHERE rel.transaction_id=t.id AND instr(ledger_lower(tag.name), ?1)))
         ORDER BY t.date DESC,t.created_at DESC,t.id DESC LIMIT 5",
    )?;
    statement
        .query_map([pattern], |row| {
            let id: i64 = row.get(0)?;
            let title: String = row.get(1)?;
            let date: String = row.get(2)?;
            let account: String = row.get(3)?;
            Ok(json!({
                "id":format!("transaction:{id}"),
                "title":title,
                "detail":format!("{date} · {account}"),
                "href":format!("/?tab=transactions&q={}",quote_plus(&title)),
            }))
        })?
        .collect()
}

fn query_accounts(connection: &Connection, pattern: &str) -> rusqlite::Result<Vec<Value>> {
    let mut statement = connection.prepare("SELECT id,name,kind FROM ledger_account WHERE instr(ledger_lower(name), ?1) ORDER BY active,name LIMIT 5")?;
    statement.query_map([pattern], |row| {
        let id: i64 = row.get(0)?;
        let name: String = row.get(1)?;
        let kind: String = row.get(2)?;
        let kind_display = if kind == "savings" { "Cuenta de ahorro" } else { "Cuenta corriente" };
        Ok(json!({"id":format!("account:{id}"),"title":name,"detail":kind_display,"href":format!("/?tab=accounts&account={id}")}))
    })?.collect()
}

fn query_categories(connection: &Connection, pattern: &str) -> rusqlite::Result<Vec<Value>> {
    let mut statement = connection.prepare(
        "SELECT c.id,c.name,c.kind,c.parent_id,p.name FROM ledger_category c
         LEFT JOIN ledger_category p ON p.id=c.parent_id
         WHERE instr(ledger_lower(c.name), ?1) OR instr(ledger_lower(coalesce(p.name,'')), ?1)
         ORDER BY c.active,c.kind,p.name,c.name LIMIT 5",
    )?;
    statement
        .query_map([pattern], |row| {
            let id: i64 = row.get(0)?;
            let name: String = row.get(1)?;
            let kind: String = row.get(2)?;
            let parent: Option<String> = row.get(4)?;
            let title =
                ParentName::BlankIfMissing.display(&name, row.get(3)?, parent.as_deref())?;
            let detail = if kind == "income" { "Ingreso" } else { "Gasto" };
            Ok(json!({
                "id": format!("category:{id}"), "title": title, "detail": detail,
                "href": format!("/?tab=settings&settings_section=classification&category={id}"),
            }))
        })?
        .collect()
}

fn query_rules(connection: &Connection, pattern: &str) -> rusqlite::Result<Vec<Value>> {
    let mut statement = connection.prepare(
        "SELECT r.id,r.description,c.name,c.parent_id,p.name FROM ledger_categoryrule r
         LEFT JOIN ledger_category c ON c.id=r.category_id
         LEFT JOIN ledger_category p ON p.id=c.parent_id
         WHERE instr(ledger_lower(r.description), ?1)
         ORDER BY r.active,r.priority,r.description LIMIT 5",
    )?;
    statement
        .query_map([pattern], |row| {
            let id: i64 = row.get(0)?;
            let name: Option<String> = row.get(2)?;
            let parent: Option<String> = row.get(4)?;
            let detail = ParentName::BlankIfMissing.display(
                name.as_deref().unwrap_or_default(),
                row.get(3)?,
                parent.as_deref(),
            )?;
            Ok(json!({
                "id": format!("rule:{id}"), "title": row.get::<_, String>(1)?, "detail": detail,
                "href": format!("/?tab=automations&rule={id}"),
            }))
        })?
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_searches_need_no_tables_after_trimming_whitespace() {
        let db = Connection::open_in_memory().unwrap();
        assert_eq!(
            search(&db, " é\t").unwrap(),
            json!({"query":"é","groups":[]})
        );
    }
}
