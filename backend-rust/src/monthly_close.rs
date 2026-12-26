//! Preview and capture a complete month from one consistent view of the ledger.
//! Historical reports retain exactly the same signed fields, ordering and decimal scales.
use crate::json_body::digest;
use crate::ledger::{
    MAX_TRANSACTION_CENTS, SqlCents,
    balances::reconciliation_ledger_balance,
    calendar::{madrid_date, month_end},
    format_cents, read_snapshot,
};
use crate::statistics::{StatisticsError, month_snapshot};
use crate::transaction_allocations::transaction_allocation_parts;
use chrono::{NaiveDate, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const MAX_REASON_LENGTH: usize = 1000;

#[derive(Debug)]
pub enum CloseError {
    BadRequest(String),
    Conflict(String),
    Internal,
}

impl CloseError {
    fn busy() -> Self {
        Self::Conflict(
            "El cierre compite con otra escritura; actualiza el checklist y reintenta.".into(),
        )
    }
}

impl From<rusqlite::Error> for CloseError {
    fn from(error: rusqlite::Error) -> Self {
        if crate::ledger::is_contention(&error) {
            Self::busy()
        } else {
            Self::Internal
        }
    }
}

type Result<T = Value> = std::result::Result<T, CloseError>;

fn parse_month(value: &str) -> Result<(NaiveDate, NaiveDate)> {
    if value.len() != 7
        || value.as_bytes().get(4) != Some(&b'-')
        || !value[..4].bytes().all(|byte| byte.is_ascii_digit())
        || !value[5..].bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(CloseError::BadRequest(
            "Indica el mes con el formato YYYY-MM.".into(),
        ));
    }
    if value.get(..4) == Some("0000") {
        return Err(CloseError::BadRequest("El mes no es válido.".into()));
    }
    let month = NaiveDate::parse_from_str(&format!("{value}-01"), "%Y-%m-%d")
        .map_err(|_| CloseError::BadRequest("El mes no es válido.".into()))?;
    let cutoff = month_end(month);
    let today = madrid_date(Utc::now());
    if cutoff >= today {
        return Err(CloseError::BadRequest(
            "Solo se pueden cerrar meses completos ya finalizados.".into(),
        ));
    }
    Ok((month, cutoff))
}

fn validate_basis(basis: &str) -> Result<()> {
    if matches!(basis, "analytics" | "all") {
        Ok(())
    } else {
        Err(CloseError::BadRequest(
            "La base debe ser analytics o all.".into(),
        ))
    }
}

pub fn preview(connection: &Connection, month: &str, basis: &str) -> Result {
    let (month, cutoff) = parse_month(month)?;
    validate_basis(basis)?;
    let _snapshot = read_snapshot(connection)?;
    let preview = build_preview(connection, month, cutoff, basis)?;
    state(connection, month, basis, preview)
}

fn state(db: &Connection, month: NaiveDate, basis: &str, mut preview: Value) -> Result {
    let mut statement = db.prepare(
        "SELECT version, status_at_close, origin, source_digest, report, accounts, issues,
                declarations, correction_reason, created_at
         FROM ledger_monthlyclose WHERE month=?1 AND basis=?2 ORDER BY version",
    )?;
    let mut rows = statement.query(params![month.to_string(), basis])?;
    let mut versions = Vec::new();
    while let Some(row) = rows.next()? {
        let text = |field: &str| row.get::<_, String>(field);
        let document = |field: &str| -> Result {
            serde_json::from_str(&text(field)?).map_err(|_| CloseError::Internal)
        };
        versions.push(json!({
            "month":preview["month"], "basis":basis,
            "version":row.get::<_,i64>("version")?,
            "status_at_close":text("status_at_close")?, "origin":text("origin")?,
            "source_digest":text("source_digest")?, "source_verification":"superseded",
            "report":add_source_links(document("report")?)?,
            "accounts":document("accounts")?, "issues":document("issues")?,
            "declarations":document("declarations")?, "correction_reason":text("correction_reason")?,
            "created_at":django_datetime(&text("created_at")?).ok_or(CloseError::Internal)?,
        }));
    }
    if let Some(last) = versions.last_mut() {
        last["source_verification"] = json!(if last["origin"] == "portable_archive" {
            "unknown"
        } else if last["source_digest"] == preview["source_digest"] {
            "current"
        } else {
            "stale"
        });
    }
    preview["report"] = add_source_links(preview["report"].take())?;
    Ok(json!({"preview": preview,"versions":versions}))
}

fn build_preview(
    connection: &Connection,
    month: NaiveDate,
    cutoff: NaiveDate,
    basis: &str,
) -> Result {
    let month_value = month.format("%Y-%m").to_string();
    let cutoff_value = cutoff.to_string();
    let report = month_snapshot(connection, month, cutoff, basis).map_err(|error| match error {
        StatisticsError::Invalid(message) => CloseError::BadRequest(message),
        StatisticsError::Busy => CloseError::busy(),
        StatisticsError::Internal(_) => CloseError::Internal,
    })?;
    let mut issues = Vec::new();
    let accounts = account_cut_data(connection, cutoff, &mut issues)?;
    let bank_signature = pending(connection, cutoff, Queue::Bank, &mut issues)?;
    let csv_signature = pending(connection, cutoff, Queue::Csv, &mut issues)?;
    let transfer_signatures = transfer_data(connection, cutoff, &mut issues)?;
    if report["activity_status"] == "unknown" {
        issues.push(json!({
            "key": format!("coverage:{month_value}:{basis}"),
            "type": "coverage_unknown",
            "title": "Cobertura del mes desconocida",
            "description": "No hay movimientos reportables y no se puede demostrar que no haya fuentes pendientes fuera de la app.",
            "details": {"basis": basis, "month": month_value},
        }));
    }
    issues.sort_by(|a, b| issue_sort_key(a).cmp(&issue_sort_key(b)));
    let transactions = financial_signatures(connection, month, cutoff)?;
    let manifest = json!({
        "month": month_value,
        "cutoff": cutoff_value,
        "basis": basis,
        "accounts": accounts.signatures,
        "transactions": transactions,
        "reconciliations": accounts.reconciliations,
        "pending_bank": bank_signature,
        "pending_csv": csv_signature,
        "transfer_groups": transfer_signatures,
        "report": report,
    });
    Ok(json!({
        "month": month_value,
        "cutoff": cutoff_value,
        "basis": basis,
        "source_digest": digest(&manifest),
        "report": report,
        "accounts": accounts.checks,
        "issues": issues,
    }))
}

fn add_source_links(mut report: Value) -> Result {
    if !report.is_object() {
        return Err(CloseError::Internal);
    }
    let basis = if report["scope"]["basis"] == "analytics" {
        "included"
    } else {
        "all"
    };
    let start = report["scope"]["date_from"].as_str().unwrap_or_default();
    let end = report["scope"]["date_to"].as_str().unwrap_or_default();
    report["source_movements_url"] = json!(react_transactions_url(start, end, basis));
    if let Some(days) = report["daily_series"].as_array_mut() {
        for day in days {
            if let Some(date) = day["date"].as_str() {
                day["source_movements_url"] = json!(react_transactions_url(date, date, basis));
            }
        }
    }
    Ok(report)
}

fn react_transactions_url(start: &str, end: &str, basis: &str) -> String {
    format!(
        "/?tab=transactions&date_from={start}&date_to={end}&analytics={basis}&statistics_attribution=report"
    )
}

fn issue_sort_key(issue: &Value) -> [&str; 3] {
    ["account_name", "type", "key"].map(|key| issue[key].as_str().unwrap_or_default())
}

fn python_sort_json(value: &Value) -> String {
    match value {
        Value::Object(object) => {
            let entries = object
                .iter()
                .map(|(key, value)| {
                    format!(
                        "{}: {}",
                        Value::String(key.clone()),
                        python_sort_json(value)
                    )
                })
                .collect::<Vec<_>>();
            format!("{{{}}}", entries.join(", "))
        }
        Value::Array(values) => format!(
            "[{}]",
            values
                .iter()
                .map(python_sort_json)
                .collect::<Vec<_>>()
                .join(", ")
        ),
        _ => value.to_string(),
    }
}

fn django_datetime(raw: &str) -> Option<String> {
    let utc = crate::ledger::timestamp_utc(raw)?;
    let format = if utc.timestamp_subsec_micros() == 0 {
        "%Y-%m-%dT%H:%M:%S+00:00"
    } else {
        "%Y-%m-%dT%H:%M:%S%.6f+00:00"
    };
    Some(utc.format(format).to_string())
}

#[derive(Default)]
struct AccountCut {
    checks: Vec<Value>,
    signatures: Vec<Value>,
    reconciliations: Vec<Value>,
}

fn account_cut_data(
    db: &Connection,
    cutoff: NaiveDate,
    issues: &mut Vec<Value>,
) -> Result<AccountCut> {
    let mut cut = AccountCut::default();
    let mut statement=db.prepare(
        "SELECT a.id, a.name, a.kind, CAST(a.opening_balance AS TEXT), a.active, a.created_at,
           a.id IN (
             SELECT account_id FROM ledger_transaction WHERE archived=0 AND date<=?1
             UNION ALL SELECT refund.account_id FROM ledger_transaction refund
               JOIN ledger_transaction expense ON expense.id=refund.refund_for_id
               WHERE refund.archived=0 AND refund.kind='income' AND expense.archived=0 AND expense.kind='expense'
                 AND expense.date BETWEEN ?2 AND ?1
             UNION ALL SELECT ba.account_id FROM ledger_banktransaction bt
               JOIN ledger_bankaccount ba ON ba.id=bt.bank_account_id
               WHERE bt.status='pending' AND bt.booking_date<=?1
             UNION ALL SELECT ib.account_id FROM ledger_importrow ir
               JOIN ledger_importbatch ib ON ib.id=ir.batch_id WHERE ir.status='pending' AND ir.date<=?1
             UNION ALL SELECT account_id FROM ledger_reconciliationsnapshot WHERE date<=?1
           ) AS has_activity
         FROM ledger_account a ORDER BY a.name, a.id")?;
    let end = cutoff.to_string();
    let start = cutoff.format("%Y-%m-01").to_string();
    let mut rows = statement.query(params![end, start])?;
    let mut history_query = db.prepare(
        "SELECT date, CAST(statement_balance AS TEXT), CAST(ledger_balance AS TEXT),
                CAST(difference AS TEXT), status FROM ledger_reconciliationsnapshot
         WHERE account_id=?1 AND date<=?2 ORDER BY date, created_at, id",
    )?;
    while let Some(row) = rows.next()? {
        let created_at: String = row.get("created_at")?;
        let created = crate::ledger::timestamp_utc(&created_at).ok_or(CloseError::Internal)?;
        if madrid_date(created) > cutoff
            && !row.get::<_, Option<bool>>("has_activity")?.unwrap_or(false)
        {
            continue;
        }
        let id: i64 = row.get("id")?;
        let name: String = row.get("name")?;
        let balance = |date: &str| {
            reconciliation_ledger_balance(db, id, date).map_err(|_| CloseError::Internal)
        };
        let cutoff_balance = balance(&end)?;
        let mut history = Vec::new();
        let mut latest = None;
        let mut snapshots = history_query.query(params![id, end])?;
        while let Some(item) = snapshots.next()? {
            let date: String = item.get("date")?;
            let statement = item.get::<_, SqlCents>(1)?.0;
            let stored = item.get::<_, SqlCents>(2)?.0;
            let difference = item.get::<_, SqlCents>(3)?.0;
            let status: String = item.get("status")?;
            let mut entry = json!({"date":date,"status":status,"statement_balance":format_cents(statement),
                "ledger_balance":format_cents(stored),"difference":format_cents(difference)});
            history.push(entry.clone());
            entry["account"] = json!(name);
            cut.reconciliations.push(entry);
            latest = Some((date, statement, stored, difference, status));
        }

        let mut reasons = Vec::new();
        let reconciliation = if let Some((date, statement, stored, difference, status)) = latest {
            let current = if date == end {
                cutoff_balance
            } else {
                reasons.push("cutoff_not_month_end");
                balance(&date)?
            };
            if status != "reconciled" || difference != 0 {
                reasons.push("statement_difference");
            }
            if current != stored {
                reasons.push("ledger_changed_after_cut");
            }
            json!({
                "date": date,"statement_balance": format_cents(statement),"status":status,
                "ledger_balance_at_reconciliation":format_cents(stored),
                "current_ledger_balance_at_cut":format_cents(current),
                "difference":format_cents(difference),"stale":current!=stored,
            })
        } else {
            reasons.push("missing_month_end_cut");
            Value::Null
        };
        let bank = bank_source(db, id)?;
        if let Some(source) = &bank
            && (source["connection_status"] != "authorized"
                || source["sync_status"] != "idle"
                || source["last_synced_at"].is_null())
        {
            reasons.push("bank_connection_attention");
        }
        if !reasons.is_empty() {
            issues.push(json!({
                "key":format!("account:{id}:reconciliation"),"type":"account_reconciliation",
                "title":format!("Corte pendiente: {name}"),"account_name":name,
                "description":"La cuenta no está reconciliada exactamente al fin del mes.",
                "details":{"reasons":reasons,"reconciliation":reconciliation}
            }));
        }
        // Eligibility is evaluated in the ledger zone. The stored flag uses the calendar date in the source.
        let created_after = created_at
            .get(..10)
            .and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())
            .is_some_and(|date| date > cutoff);
        let mut account = json!({
            "account_name":name, "account_kind":row.get::<_,String>("kind")?,
            "created_at":django_datetime(&created_at).ok_or(CloseError::Internal)?,
            "created_after_cutoff":created_after,"opening_balance":format_cents(row.get::<_,SqlCents>(3)?.0),
            "ledger_balance_at_cut":format_cents(cutoff_balance), "active_at_capture":row.get::<_,bool>("active")?,
            "reconciliation":reconciliation,"bank_source":bank,"issue_codes":reasons,
        });
        cut.signatures.push(account.clone());
        account["reconciliation_history"] = Value::Array(history);
        cut.checks.push(account);
    }
    cut.reconciliations.sort_by_cached_key(python_sort_json);
    Ok(cut)
}

fn bank_source(db: &Connection, account_id: i64) -> rusqlite::Result<Option<Value>> {
    db.query_row(
        "SELECT bc.bank_name, bc.status, bc.sync_status, bc.last_synced_at, ba.currency,
                CAST(ba.remote_balance AS TEXT), ba.remote_balance_type, ba.remote_balance_currency,
                ba.remote_balance_reference_date, ba.balance_provenance_updated_at
         FROM ledger_bankaccount ba JOIN ledger_bankconnection bc ON bc.id=ba.connection_id
         WHERE ba.account_id=?1 LIMIT 1",[account_id], |row| {
            let text=|field:&str|row.get::<_,String>(field);
            let optional=|field:&str|row.get::<_,Option<String>>(field);
            Ok(json!({
                "bank_name":text("bank_name")?, "connection_status":text("status")?,
                "sync_status":text("sync_status")?,
                "last_synced_at":optional("last_synced_at")?.as_deref().and_then(django_datetime),
                "currency":text("currency")?,
                "balance":row.get::<_,Option<SqlCents>>(5)?.map(|amount|format_cents(amount.0)),
                "balance_type":optional("remote_balance_type")?,
                "balance_currency":optional("remote_balance_currency")?,
                "balance_reference_date":optional("remote_balance_reference_date")?,
                "balance_provenance_updated_at":optional("balance_provenance_updated_at")?.as_deref().and_then(django_datetime),
            }))
        }
    ).optional()
}

enum Queue {
    Bank,
    Csv,
}

fn pending(
    db: &Connection,
    cutoff: NaiveDate,
    queue: Queue,
    issues: &mut Vec<Value>,
) -> Result<Vec<Value>> {
    let (source,label,sql)=match queue {
        Queue::Bank=>("bank","Movimientos bancarios",
            "SELECT bt.id, a.name, bt.booking_date AS date, bt.description, CAST(bt.amount AS TEXT),
                    bt.kind, bt.possible_duplicate, bt.possible_transfer, bt.currency
             FROM ledger_banktransaction bt JOIN ledger_bankaccount ba ON ba.id=bt.bank_account_id
             JOIN ledger_account a ON a.id=ba.account_id WHERE bt.status='pending' AND bt.booking_date<=?1
             ORDER BY a.name, bt.booking_date, bt.id"),
        Queue::Csv=>("csv","Filas CSV",
            "SELECT ir.id, a.name, ir.date, ir.description, CAST(ir.amount AS TEXT),
                    ir.kind, ir.possible_duplicate, ib.filename, ir.row_number
             FROM ledger_importrow ir JOIN ledger_importbatch ib ON ib.id=ir.batch_id
             JOIN ledger_account a ON a.id=ib.account_id WHERE ir.status='pending' AND ir.date<=?1
             ORDER BY a.name, ir.date, ib.id, ir.row_number, ir.id"),
    };
    let mut statement = db.prepare(sql)?;
    let mut rows = statement.query([cutoff.to_string()])?;
    let mut grouped: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut signatures = Vec::new();
    while let Some(row) = rows.next()? {
        let text = |field: &str| row.get::<_, String>(field);
        let account = text("name")?;
        let mut details = json!({
            "date":text("date")?, "description":text("description")?,
            "amount":format_cents(row.get::<_,SqlCents>(4)?.0),"kind":text("kind")?,
            "possible_duplicate":row.get::<_,bool>("possible_duplicate")?,
        });
        match queue {
            Queue::Bank => {
                details["possible_transfer"] = json!(row.get::<_, bool>("possible_transfer")?)
            }
            Queue::Csv => {
                details["filename"] = json!(text("filename")?);
                details["row_number"] = json!(row.get::<_, i64>("row_number")?);
            }
        }
        let mut signature = details.clone();
        signature["account"] = json!(account);
        signature["status"] = json!("pending");
        if matches!(queue, Queue::Bank) {
            signature["currency"] = json!(text("currency")?);
        }
        signatures.push(signature);
        details["source_id"] = json!(row.get::<_, i64>("id")?);
        grouped.entry(account).or_default().push(details);
    }
    signatures.sort_by_cached_key(python_sort_json);
    for (account, rows) in grouped {
        let count = rows.len();
        let description = match queue {
            Queue::Bank => format!("Hay {count} movimientos bancarios pendientes hasta el corte."),
            Queue::Csv => format!("Hay {count} filas CSV pendientes hasta el corte."),
        };
        issues.push(json!({
            "key":format!("{source}:{account}:pending"),"type":format!("pending_{source}"),
            "title":format!("{label} pendientes: {account}"), "account_name":account,
            "description":description, "details":{"rows":rows}
        }));
    }
    Ok(signatures)
}

fn transfer_data(
    db: &Connection,
    cutoff: NaiveDate,
    issues: &mut Vec<Value>,
) -> Result<Vec<Value>> {
    // One leg before the cut brings in the entire group, including later legs.
    // A missing group must never pair two unrelated legs.
    let mut statement = db.prepare(
        "SELECT t.transfer_group, a.id, a.name, t.date, t.kind, CAST(t.amount AS TEXT), t.description, t.id
         FROM ledger_transaction t LEFT JOIN ledger_account a ON a.id=t.account_id
         WHERE t.archived=0 AND (
            t.transfer_group IN (SELECT transfer_group FROM ledger_transaction
                                 WHERE archived=0 AND transfer_group IS NOT NULL AND date<=?1)
            OR (t.transfer_group IS NULL AND t.kind IN ('transfer_in','transfer_out') AND t.date<=?1)
         )
         ORDER BY t.transfer_group, t.date, t.id",
    )?;
    let mut rows = statement.query([cutoff.to_string()])?;
    let mut groups = BTreeMap::new();
    while let Some(row) = rows.next()? {
        let key = match row.get::<_, Option<String>>(0)? {
            Some(group) => (group, None),
            None => (String::new(), Some(row.get::<_, i64>(7)?)),
        };
        let legs = groups.entry(key).or_insert_with(Vec::new);
        if let Some(account) = row.get::<_, Option<i64>>(1)? {
            let amount = row.get::<_, SqlCents>(5)?.0;
            legs.push((
                account,
                amount,
                json!({
                    "account_name":row.get::<_,String>(2)?,"date":row.get::<_,String>(3)?,
                    "kind":row.get::<_,String>(4)?,"amount":format_cents(amount),
                    "description":row.get::<_,String>(6)?
                }),
            ));
        }
    }
    let mut signatures = Vec::new();
    for ((raw, ungrouped_id), legs) in groups {
        let consistent = match legs.as_slice() {
            [(a, amount, left), (b, other, right)] => {
                !raw.is_empty()
                    && a != b
                    && (1..=MAX_TRANSACTION_CENTS).contains(amount)
                    && amount == other
                    && matches!(
                        (left["kind"].as_str(), right["kind"].as_str()),
                        (Some("transfer_in"), Some("transfer_out"))
                            | (Some("transfer_out"), Some("transfer_in"))
                    )
            }
            _ => false,
        };
        let values: Vec<_> = legs.into_iter().map(|(_, _, leg)| leg).collect();
        if !consistent {
            let group = normalize_uuid(&raw);
            let key = match ungrouped_id {
                Some(id) => format!("transfer_ungrouped:{id}"),
                None => format!("transfer:{group}"),
            };
            issues.push(json!({
                "key":key,"type":"transfer_inconsistent",
                "title":"Traspaso interno inconsistente",
                "description":"El traspaso debe tener un cargo y un abono del mismo importe en cuentas distintas.",
                "details":{"group_id":group,"legs":values},
            }));
        }
        signatures.push(json!({"legs":values}));
    }
    signatures.sort_by_cached_key(python_sort_json);
    Ok(signatures)
}

fn normalize_uuid(value: &str) -> String {
    crate::ledger::canonical_uuid(value).unwrap_or_else(|| value.to_owned())
}

fn financial_signatures(
    db: &Connection,
    month: NaiveDate,
    cutoff: NaiveDate,
) -> Result<Vec<Value>> {
    let mut query=db.prepare(
        "SELECT t.id, a.name, t.date, t.kind, CAST(t.amount AS TEXT), t.description, t.category_id,
                t.source, t.transfer_group, target_account.name, target.date, target.kind, CAST(target.amount AS TEXT),
                target.description, EXISTS(
                    SELECT 1 FROM ledger_transactionallocation WHERE transaction_id=t.id
                ) AS has_splits
         FROM ledger_transaction t JOIN ledger_account a ON a.id=t.account_id
         LEFT JOIN ledger_transaction target ON target.id=t.refund_for_id
         LEFT JOIN ledger_account target_account ON target_account.id=target.account_id
         WHERE t.id IN (
            SELECT id FROM ledger_transaction
            WHERE archived=0 AND date BETWEEN ?1 AND ?2 AND kind IN ('income','expense')
            UNION ALL
            SELECT refund.id FROM ledger_transaction expense JOIN ledger_transaction refund
              ON refund.refund_for_id=expense.id
            WHERE expense.archived=0 AND expense.kind='expense' AND expense.date BETWEEN ?1 AND ?2
              AND NOT refund.archived AND refund.kind='income'
         )")?;
    let mut rows = query.query(params![month.to_string(), cutoff.to_string()])?;
    let mut signatures = Vec::new();
    let mut paths = BTreeMap::new();
    let mut category = |id: Option<i64>| -> Result {
        let Some(id) = id else {
            return Ok(Value::Null);
        };
        let entry = match paths.entry(id) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                entry.insert(category_path(db, id)?)
            }
        };
        Ok(entry.clone())
    };
    while let Some(row) = rows.next()? {
        let text = |i: usize| row.get::<_, String>(i);
        let refund = match row.get::<_, Option<String>>(9)? {
            Some(account) => json!({"account":account,"date":text(10)?,"kind":text(11)?,
                "amount":format_cents(row.get::<_,SqlCents>(12)?.0),"description":text(13)?}),
            None => Value::Null,
        };
        let mut signature = json!({
            "account":text(1)?, "date":text(2)?, "kind":text(3)?,
            "amount":format_cents(row.get::<_,SqlCents>(4)?.0),"description":text(5)?,
            "category":category(row.get(6)?)?,"source":text(7)?, "refund_for":refund,
            "transfer_group":row.get::<_,Option<String>>(8)?.as_deref().map(normalize_uuid),
        });
        if row.get::<_, bool>("has_splits")? {
            let parts =
                transaction_allocation_parts(db, row.get(0)?).map_err(|_| CloseError::Internal)?;
            let mut allocations = Vec::with_capacity(parts.len());
            for part in parts {
                allocations.push(json!({"category":category(part.category_id)?,
                    "amount":format_cents(part.amount),"position":part.position}));
            }
            signature["allocations"] = Value::Array(allocations);
        }
        signatures.push(signature);
    }
    signatures.sort_by_cached_key(python_sort_json);
    Ok(signatures)
}

fn category_path(db: &Connection, id: i64) -> Result {
    let mut statement = db.prepare(
        "SELECT name,kind,active,exclude_from_analytics,parent_id FROM ledger_category WHERE id=?1",
    )?;
    let mut path = Vec::new();
    let mut seen = BTreeSet::new();
    let mut current = Some(id);
    while let Some(id) = current {
        if !seen.insert(id) {
            return Err(CloseError::Internal);
        }
        let mut rows = statement.query([id])?;
        let Some(row) = rows.next()? else {
            break;
        };
        path.push(json!({
            "name":row.get::<_,String>(0)?,"kind":row.get::<_,String>(1)?,
            "active":row.get::<_,bool>(2)?,"exclude_from_analytics":row.get::<_,bool>(3)?
        }));
        current = row.get(4)?;
    }
    path.reverse();
    Ok(Value::Array(path))
}

pub fn create(connection: &mut Connection, payload: &Value) -> Result<(bool, Value)> {
    let text = |field: &str| payload[field].as_str().unwrap_or_default();
    let month_value = text("month");
    let basis = text("basis");
    let (month, cutoff) = parse_month(month_value)?;
    validate_basis(basis)?;
    let raw = text("idempotency_key")
        .replace("urn:", "")
        .replace("uuid:", "");
    let idempotency_key =
        crate::ledger::canonical_uuid(raw.trim_matches(['{', '}'])).ok_or_else(|| {
            CloseError::BadRequest("El idempotency_key debe ser un UUID válido.".into())
        })?;
    let source_digest = text("source_digest");
    if source_digest.len() != 64
        || !source_digest
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(CloseError::BadRequest(
            "La previsualización no contiene una huella válida.".into(),
        ));
    }
    let correction_reason = match payload.get("correction_reason") {
        None => "",
        Some(Value::String(value)) if value.trim().chars().count() <= MAX_REASON_LENGTH => {
            value.trim()
        }
        _ => {
            return Err(CloseError::BadRequest(
                "El motivo de corrección debe tener como máximo 1000 caracteres.".into(),
            ));
        }
    };
    let declarations = normalize_declarations(payload.get("declarations").unwrap_or(&json!({})))?;
    let request_digest = digest(&json!({
        "month": month_value,
        "basis": basis,
        "source_digest": source_digest,
        "declarations": declarations,
        "correction_reason": correction_reason,
    }));

    let transaction =
        connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let previous: Option<String> = transaction
        .query_row(
            "SELECT request_digest FROM ledger_monthlyclose WHERE idempotency_key=?1",
            [&idempotency_key],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(digest) = previous {
        if digest != request_digest {
            return Err(CloseError::Conflict(
                "La clave de idempotencia ya se usó con otro contenido.".into(),
            ));
        }
        let current = build_preview(&transaction, month, cutoff, basis)?;
        let result = state(&transaction, month, basis, current)?;
        transaction.rollback()?;
        return Ok((false, result));
    }
    let preview = build_preview(&transaction, month, cutoff, basis)?;
    if preview["source_digest"] != source_digest {
        return Err(CloseError::Conflict("Los datos cambiaron desde la previsualización. Actualiza el checklist y vuelve a revisar.".into()));
    }
    let issue_keys = preview["issues"]
        .as_array()
        .ok_or(CloseError::Internal)?
        .iter()
        .filter_map(|issue| issue["key"].as_str().map(str::to_owned))
        .collect::<BTreeSet<_>>();
    validate_declarations(&declarations, &issue_keys)?;
    let latest: Option<(i64, String)> = transaction.query_row(
        "SELECT version, source_digest FROM ledger_monthlyclose WHERE month = ?1 AND basis = ?2 ORDER BY version DESC LIMIT 1",
        params![month.to_string(), basis],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional()?;
    if latest.is_some() && correction_reason.is_empty() {
        return Err(CloseError::BadRequest(
            "Indica el motivo de esta nueva versión del cierre.".into(),
        ));
    }
    if latest
        .as_ref()
        .is_some_and(|(_, digest)| digest == source_digest)
    {
        return Err(CloseError::Conflict(
            "No hay cambios en las fuentes que justifiquen una nueva versión del cierre.".into(),
        ));
    }
    let version = latest
        .map_or(0, |(version, _)| version)
        .checked_add(1)
        .ok_or(CloseError::Internal)?;
    let status = if declarations.is_empty() {
        "clean"
    } else {
        "declared"
    };
    let now = Utc::now()
        .naive_utc()
        .format("%Y-%m-%d %H:%M:%S%.6f")
        .to_string();
    let fields = params![
        month.to_string(),
        basis,
        version,
        status,
        source_digest,
        idempotency_key,
        request_digest,
        preview["report"].to_string(),
        preview["accounts"].to_string(),
        preview["issues"].to_string(),
        Value::Array(declarations).to_string(),
        correction_reason,
        now,
    ];
    crate::ledger::write_one(
        &transaction,
        "INSERT INTO ledger_monthlyclose (month, basis, version, status_at_close, origin,
            source_digest, idempotency_key, request_digest, report, accounts, issues,
            declarations, correction_reason, created_at)
         VALUES (?1,?2,?3,?4,'native',?5,?6,?7,?8,?9,?10,?11,?12,?13)",
        fields,
    )
    .map_err(|error| match error.sqlite_error() {
        Some(e) if e.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE => {
            CloseError::Conflict(
                "Otra solicitud cerró este mes; actualiza el historial y vuelve a revisar.".into(),
            )
        }
        _ => error.into(),
    })?;
    // RETURNING precedes AFTER triggers. Check the stored evidence, including
    // the retry identity, while the same writer still owns the transaction.
    let intact: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_monthlyclose
         WHERE month=?1 AND basis=?2 AND version=?3 AND status_at_close=?4 AND origin='native'
           AND source_digest=?5 AND idempotency_key=?6 AND request_digest=?7 AND report=?8
           AND accounts=?9 AND issues=?10 AND declarations=?11 AND correction_reason=?12 AND created_at=?13)",
        fields,
        |r| r.get(0),
    )?;
    if !intact {
        return Err(CloseError::Internal);
    }
    let result = state(&transaction, month, basis, preview)?;
    transaction.commit()?;
    Ok((true, result))
}

fn normalize_declarations(raw: &Value) -> Result<Vec<Value>> {
    let Some(object) = raw.as_object() else {
        return Err(CloseError::BadRequest(
            "Las declaraciones deben asociar una clave de incidencia con su motivo.".into(),
        ));
    };
    let mut declarations = BTreeMap::new();
    for (key, value) in object {
        if key.is_empty() {
            return Err(CloseError::BadRequest(
                "La clave de incidencia no es válida.".into(),
            ));
        }
        let reason = value
            .as_str()
            .map(str::trim)
            .filter(|text| !text.is_empty() && text.chars().count() <= MAX_REASON_LENGTH)
            .ok_or_else(|| {
                CloseError::BadRequest(
                    "Cada incidencia requiere un motivo de hasta 1000 caracteres.".into(),
                )
            })?;
        declarations.insert(key.clone(), reason.to_owned());
    }
    Ok(declarations
        .into_iter()
        .map(|(key, reason)| json!({"issue_key": key, "reason": reason}))
        .collect())
}

fn validate_declarations(declarations: &[Value], issue_keys: &BTreeSet<String>) -> Result<()> {
    let declared = declarations
        .iter()
        .filter_map(|item| item["issue_key"].as_str())
        .collect::<BTreeSet<_>>();
    if declared.iter().any(|key| !issue_keys.contains(*key)) {
        return Err(CloseError::BadRequest(
            "La declaración hace referencia a una incidencia que ya no existe.".into(),
        ));
    }
    if declared.len() != issue_keys.len() {
        return Err(CloseError::Conflict(
            "Declara o resuelve todas las incidencias materiales antes de cerrar el mes.".into(),
        ));
    }
    Ok(())
}
