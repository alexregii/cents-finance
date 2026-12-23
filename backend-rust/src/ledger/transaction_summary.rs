//! One movement representation for account detail, bootstrap, list rows and write receipts.
use super::account_summary::{AccountSummary as Account, BankLink, bank_links};
use super::category_summary::{CategorySummary as Category, ParentName};
use super::transactions::{StoredTransaction, movements, stored_rows};
use super::{LedgerError, money_json as money, read_snapshot, signed_amount};
use chrono::{DateTime, NaiveDateTime};
use rusqlite::{Connection, params_from_iter};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransactionQueryError {
    Invalid(String),
    Database(String),
    Ledger(String),
}

impl std::fmt::Display for TransactionQueryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(message) | Self::Database(message) | Self::Ledger(message) => {
                f.write_str(message)
            }
        }
    }
}
impl std::error::Error for TransactionQueryError {}
impl From<LedgerError> for TransactionQueryError {
    fn from(error: LedgerError) -> Self {
        Self::Ledger(error.to_string())
    }
}
impl From<rusqlite::Error> for TransactionQueryError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Database(value.to_string())
    }
}

#[derive(Default)]
pub(crate) struct RelatedPayloads {
    pub(crate) bank_links: HashMap<i64, BankLink>,
    tags: HashMap<i64, Vec<String>>,
    attachments: HashMap<i64, Vec<Value>>,
    pub(crate) bank_fees: HashSet<i64>,
    linked_transfer_groups: HashSet<String>,
}

pub(crate) fn accounts(
    conn: &Connection,
    ids: Option<&[i64]>,
) -> Result<HashMap<i64, Account>, TransactionQueryError> {
    Ok(Account::list(conn, ids)?
        .into_iter()
        .map(|account| (account.id, account))
        .collect())
}

#[derive(Clone, Copy)]
pub(crate) enum Projection<'a> {
    Ledger,
    IncludingArchived,
    Recent(&'a dyn Fn(&str) -> String),
}

impl Projection<'_> {
    fn localize(&self) -> &dyn Fn(&str) -> String {
        match self {
            Self::Recent(localize) => *localize,
            _ => &local_datetime,
        }
    }
}

pub(crate) fn related_payloads(
    conn: &Connection,
    rows: &[&StoredTransaction],
    account_ids: impl Iterator<Item = i64>,
    projection: Projection<'_>,
) -> Result<RelatedPayloads, TransactionQueryError> {
    let ids = account_ids
        .chain(rows.iter().map(|row| row.movement.account_id))
        .collect::<Vec<_>>();
    let mut payloads = RelatedPayloads {
        bank_links: bank_links(conn, &ids, projection.localize())?,
        ..Default::default()
    };
    if rows.is_empty() {
        return Ok(payloads);
    }
    let ids = json!(rows.iter().map(|row| row.movement.id).collect::<Vec<_>>()).to_string();
    let mut statement = conn.prepare(
        "SELECT rel.transaction_id,tag.name FROM ledger_transaction_tags rel JOIN ledger_tag tag ON tag.id=rel.tag_id
         WHERE rel.transaction_id IN (SELECT value FROM json_each(?1)) ORDER BY rel.transaction_id,tag.name",
    )?;
    for row in statement.query_map([&ids], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
    })? {
        let (transaction_id, name) = row?;
        payloads.tags.entry(transaction_id).or_default().push(name);
    }
    let mut statement = conn.prepare(
        "SELECT transaction_id,id,original_name FROM ledger_attachment
         WHERE transaction_id IN (SELECT value FROM json_each(?1)) ORDER BY transaction_id,id",
    )?;
    for row in statement.query_map([&ids], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, String>(2)?,
        ))
    })? {
        let (transaction_id, id, name) = row?;
        payloads
            .attachments
            .entry(transaction_id)
            .or_default()
            .push(json!({"id":id,"name":name,"url":format!("/adjuntos/{id}/")}));
    }
    // Recent movements have no allocation action or reopening of a manual pair.
    if matches!(projection, Projection::Recent(_)) {
        return Ok(payloads);
    }
    let mut statement = conn.prepare(
        "SELECT fee_transaction_id FROM ledger_banktransaction
         WHERE fee_transaction_id IN (SELECT value FROM json_each(?1))",
    )?;
    payloads.bank_fees = statement
        .query_map([&ids], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let groups = rows
        .iter()
        .filter(|row| row.source == "manual")
        .filter_map(|row| row.movement.transfer_group.as_deref())
        .collect::<Vec<_>>();
    if !groups.is_empty() {
        let mut statement = conn.prepare(
            "SELECT DISTINCT t.transfer_group FROM ledger_transaction t
             WHERE t.transfer_group IN (SELECT value FROM json_each(?1))
               AND EXISTS (SELECT 1 FROM ledger_banktransaction b WHERE b.transaction_id=t.id)",
        )?;
        payloads.linked_transfer_groups = statement
            .query_map([json!(groups).to_string()], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
    }
    Ok(payloads)
}
pub(crate) fn local_datetime(value: &str) -> String {
    let parsed = DateTime::parse_from_rfc3339(value)
        .map(|datetime| datetime.with_timezone(&crate::ledger::calendar::zone()))
        .or_else(|_| {
            ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S%.f"]
                .into_iter()
                .find_map(|format| NaiveDateTime::parse_from_str(value, format).ok())
                .map(|datetime| {
                    datetime
                        .and_utc()
                        .with_timezone(&crate::ledger::calendar::zone())
                })
                .ok_or(())
        });
    let Ok(datetime) = parsed else {
        return value.replace(' ', "T");
    };
    // The movement API retains the full microsecond count even for a leap second.
    let fraction = match datetime.timestamp_subsec_micros() {
        0 => String::new(),
        micros => format!(".{micros:06}"),
    };
    format!(
        "{}{}{}",
        datetime.format("%Y-%m-%dT%H:%M:%S"),
        fraction,
        datetime.format("%:z")
    )
}

/// Build the canonical transaction DTO used by the list and account recent views.
/// Returns `None` for missing or archived transactions.
pub fn transaction_json_by_id(
    conn: &Connection,
    transaction_id: i64,
) -> Result<Option<Value>, TransactionQueryError> {
    Ok(transaction_snapshot(conn, transaction_id)?.map(|(_, value)| value))
}

/// Read the exact row and its projected fields in the same snapshot. A writer
/// can check the values and assemble its receipt before releasing the lock.
pub(crate) fn transaction_snapshot(
    conn: &Connection,
    id: i64,
) -> Result<Option<(StoredTransaction, Value)>, TransactionQueryError> {
    let _snapshot = read_snapshot(conn)?;
    let ids = json!([id]).to_string();
    let Some(row) = movements(conn, Some(&ids))?
        .pop()
        .filter(|row| !row.movement.archived)
    else {
        return Ok(None);
    };
    let rendered = render_rows(conn, &[&row], Projection::Ledger)?
        .pop()
        .ok_or(rusqlite::Error::QueryReturnedNoRows)?;
    Ok(Some((row, rendered)))
}

/// Serializes a linked movement even if older data left it archived.
pub fn transaction_json_including_archived(
    conn: &Connection,
    transaction_id: i64,
) -> Result<Option<Value>, TransactionQueryError> {
    transaction_payloads(conn, &[transaction_id], Projection::IncludingArchived)
        .map(|mut rows| rows.pop())
}

/// Account detail and bootstrap share the fields and order, but not the scope or page size.
pub fn recent_transactions(
    conn: &Connection,
    account_id: Option<i64>,
    localize: &dyn Fn(&str) -> String,
) -> Result<Vec<Value>, TransactionQueryError> {
    let _snapshot = read_snapshot(conn)?;
    let sql = match account_id {
        Some(_) => {
            "SELECT id FROM ledger_transaction WHERE account_id = ?1 AND archived = 0
                    ORDER BY date DESC, created_at DESC, id LIMIT 10"
        }
        None => {
            "SELECT id FROM ledger_transaction WHERE archived = 0
                 ORDER BY date DESC, created_at DESC, id LIMIT 8"
        }
    };
    let ids = conn
        .prepare(sql)?
        .query_map(params_from_iter(account_id), |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    transaction_payloads(conn, &ids, Projection::Recent(localize))
}

pub fn transaction_json_for_ids(
    conn: &Connection,
    transaction_ids: &[i64],
) -> Result<Vec<Value>, TransactionQueryError> {
    transaction_payloads(conn, transaction_ids, Projection::Ledger)
}

fn transaction_payloads(
    conn: &Connection,
    transaction_ids: &[i64],
    projection: Projection<'_>,
) -> Result<Vec<Value>, TransactionQueryError> {
    if transaction_ids.is_empty() {
        return Ok(Vec::new());
    }
    let _snapshot = read_snapshot(conn)?;
    let ids = json!(transaction_ids).to_string();
    let recent = matches!(projection, Projection::Recent(_));
    let rows = if recent {
        stored_rows(conn, Some(&ids))?
    } else {
        movements(conn, Some(&ids))?
    };
    let rows_by_id: HashMap<_, _> = rows.into_iter().map(|row| (row.movement.id, row)).collect();
    let selected: Vec<_> = transaction_ids
        .iter()
        .filter_map(|id| rows_by_id.get(id))
        .filter(|row| !matches!(projection, Projection::Ledger) || !row.movement.archived)
        .collect();
    if recent && selected.len() != transaction_ids.len() {
        return Err(rusqlite::Error::QueryReturnedNoRows.into());
    }
    render_rows(conn, &selected, projection)
}

fn render_rows(
    conn: &Connection,
    selected: &[&StoredTransaction],
    projection: Projection<'_>,
) -> Result<Vec<Value>, TransactionQueryError> {
    if selected.is_empty() {
        return Ok(Vec::new());
    }
    let recent = matches!(projection, Projection::Recent(_));
    let account_ids = selected
        .iter()
        .map(|row| row.movement.account_id)
        .collect::<Vec<_>>();
    let accounts = accounts(conn, Some(&account_ids))?;
    let related = related_payloads(conn, selected, std::iter::empty(), projection)?;
    let category_ids: HashSet<_> = selected
        .iter()
        .flat_map(|row| {
            row.movement.category_id.into_iter().chain(
                row.explicit_allocations
                    .iter()
                    .filter_map(|part| part.category_id),
            )
        })
        .collect();
    let category_ids = category_ids.into_iter().collect::<Vec<_>>();
    let categories = Category::for_ids(conn, &category_ids, ParentName::Optional)?;
    if recent && categories.len() != category_ids.len() {
        return Err(rusqlite::Error::QueryReturnedNoRows.into());
    }
    let category_payloads = categories
        .iter()
        .map(|category| (category.id, category.api_json(projection.localize())))
        .collect();
    selected
        .iter()
        .map(|row| {
            serialize_tx(
                row,
                &accounts,
                &category_payloads,
                &related,
                projection,
                None,
            )
        })
        .collect()
}

pub(crate) fn serialize_tx(
    t: &StoredTransaction,
    accounts: &HashMap<i64, Account>,
    cache: &HashMap<i64, Value>,
    related: &RelatedPayloads,
    projection: Projection<'_>,
    stats: Option<&(i128, i128)>,
) -> Result<Value, TransactionQueryError> {
    let m = &t.movement;
    let account = accounts
        .get(&m.account_id)
        .ok_or_else(|| TransactionQueryError::Database("transaction account missing".into()))?;
    let recent = matches!(projection, Projection::Recent(_));
    let linked_transfer = t.source == "manual"
        && m.transfer_group
            .as_deref()
            .is_some_and(|group| related.linked_transfer_groups.contains(group));
    let is_transfer = m
        .transfer_group
        .as_deref()
        .is_some_and(|group| !recent || !group.is_empty());
    let signed = signed_amount(&m.kind, m.amount)
        .map_err(|e| TransactionQueryError::Ledger(e.to_string()))?;
    let category = |id: Option<i64>| id.and_then(|id| cache.get(&id));
    let mut out = json!({
        "id": m.id,
        "kind": m.kind,
        "kind_display": kind_label(&m.kind, recent),
        "amount": money(m.amount),
        "signed_amount": money(signed),
        "date": m.date,
        "description": t.description,
        "notes": t.notes,
        "account": account.api_json(0, related.bank_links.get(&account.id)),
        "category": category(m.category_id),
        "source": t.source,
        "source_display": source_label(&t.source, recent),
        "refund_for_id": t.refund_for,
        "is_refund": t.refund_for.is_some(),
        "is_transfer": is_transfer,
        "can_reopen": matches!(t.source.as_str(), "csv" | "enable_banking") || linked_transfer,
        "tags": related.tags.get(&m.id).map(Vec::as_slice).unwrap_or_default(),
        "attachments": related.attachments.get(&m.id).map(Vec::as_slice).unwrap_or_default(),
    });
    if !t.explicit_allocations.is_empty() {
        out["allocations"] = t
            .explicit_allocations
            .iter()
            .map(|part| {
                json!({
                    "category": category(part.category_id),
                    "amount": money(part.amount),
                    "position": part.position,
                })
            })
            .collect();
    }
    if t.revision > 0 || (recent && t.revision != 0) {
        out["allocation_revision"] = json!(t.revision);
    }
    if related.bank_fees.contains(&m.id) {
        out["can_allocate"] = json!(false);
    }
    if let Some(s) = stats {
        out["statistics_attribution"] =
            json!({"applied_amount":money(s.0),"extra_income":money(s.1)});
    }
    Ok(out)
}

fn kind_label(k: &str, recent: bool) -> &str {
    match k {
        "income" => "Ingreso",
        "expense" => "Gasto",
        "transfer_in" => "Traspaso recibido",
        "transfer_out" => "Traspaso enviado",
        _ if recent => "",
        _ => k,
    }
}
fn source_label(s: &str, recent: bool) -> &str {
    match s {
        "manual" => "Manual",
        "csv" => "Importación CSV",
        "recurring" => "Recurrente",
        "enable_banking" => "Enable Banking",
        _ if recent => "",
        _ => s,
    }
}

#[cfg(test)]
mod datetime_tests {
    use super::local_datetime;

    #[test]
    fn movement_keeps_the_legacy_fraction_for_a_leap_second() {
        assert_eq!(
            local_datetime("2016-12-31T23:59:60Z"),
            "2017-01-01T00:59:60.1000000+01:00"
        );
    }

    #[test]
    fn django_isoformat_matches_microsecond_precision_and_madrid_offset() {
        assert_eq!(
            local_datetime("2025-08-01 10:00:00.000000"),
            "2025-08-01T12:00:00+02:00"
        );
        assert_eq!(
            local_datetime("2025-08-01 10:00:00.120000"),
            "2025-08-01T12:00:00.120000+02:00"
        );
        assert_eq!(
            local_datetime("2025-01-01 10:00:00.120000"),
            "2025-01-01T11:00:00.120000+01:00"
        );
    }
}
