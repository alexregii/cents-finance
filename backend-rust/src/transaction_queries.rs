//! Transaction views, filters, and financial projections for the application.
//!
//! The caller owns authentication and the connection. Batches, edits and
//! matching use the same stored movement representation as these views.

mod income;
mod ordinary;

use crate::json_body::JsonResponse;
use crate::ledger::account_summary::AccountSummary as Account;
use crate::ledger::category_summary::{CategoryList, CategorySummary as Category};
use crate::ledger::reporting::category_in_reporting_basis;
use crate::ledger::transaction_summary::{
    Projection, accounts, local_datetime, related_payloads, serialize_tx,
};
pub use crate::ledger::transaction_summary::{
    TransactionQueryError, recent_transactions, transaction_json_by_id, transaction_json_for_ids,
    transaction_json_including_archived,
};
use crate::ledger::transactions::{StoredTransaction, movements, stored_rows};
use crate::ledger::{
    Cents, LedgerError, LinkedRefund, Movement, RefundAllocation, allocate_refunds,
    money_json as money, percentage_tenths, read_snapshot, round_div_even, signed_amount,
};
use rusqlite::{Connection, params_from_iter};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, Default)]
struct Filters {
    analytics: String,
    attribution_basis: String,
    attribution: String,
    basis_original: bool,
    query: String,
    amount: Option<AmountSearch>,
    has_attachment: bool,
    match_subscription: bool,
    description: String,
    kind: String,
    source: String,
    account: Option<i64>,
    category: Option<i64>,
    family: Vec<String>,
    from: String,
    to: String,
    month: String,
    page: String,
}

fn invalid(s: &str) -> TransactionQueryError {
    TransactionQueryError::Invalid(s.to_owned())
}
fn query_params(query: &str) -> Result<HashMap<String, String>, TransactionQueryError> {
    crate::query::pairs(query)
        .collect::<Option<_>>()
        .ok_or_else(|| invalid("Los parámetros de consulta no son válidos."))
}

/// Pure GET adapter for `/api/transactions/`; the caller owns authentication and HTTP.
pub fn transaction_list_get(conn: &Connection, query: &str) -> JsonResponse {
    transaction_list_get_with_preference(conn, query, None)
}

/// The interactive client also needs actions. Keep links, offline keys and
/// the response for consumers that did not opt in unchanged.
pub fn transaction_list_get_with_preference(
    conn: &Connection,
    query: &str,
    prefer: Option<&str>,
) -> JsonResponse {
    let actions = prefer.is_some_and(|value| {
        value
            .split(',')
            .any(|item| item.trim() == r#"include="actions""#)
    });
    let result = query_params(query).and_then(|params| list_json(conn, &params, actions));
    match result {
        Ok(body) => JsonResponse::new(200, body),
        Err(TransactionQueryError::Invalid(message)) => JsonResponse::failure(400, message),
        Err(error) => JsonResponse::failure(500, error.to_string()),
    }
}
fn parse_positive(raw: &str, message: &str) -> Result<i64, TransactionQueryError> {
    if raw.is_empty() || raw.starts_with('0') || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid(message));
    }
    raw.parse().map_err(|_| invalid(message))
}
/// Amounts supplement the text search. An explicit sign restricts direction.
/// The accepted forms include the Spanish amounts copied from the statement.
#[derive(Clone, Debug)]
struct AmountSearch {
    cents: Cents,
    negative: Option<bool>,
}

impl AmountSearch {
    fn parse(raw: &str) -> Option<Self> {
        let raw = raw.trim();
        let raw = raw.strip_suffix('€').unwrap_or(raw).trim_end();
        let (digits, negative) = match raw.chars().next()? {
            sign @ ('-' | '−' | '+') => (raw[sign.len_utf8()..].trim_start(), Some(sign != '+')),
            _ => (raw, None),
        };
        if !digits
            .bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'.' | b','))
        {
            return None;
        }
        let (whole, decimals) = match digits.split_once(',') {
            Some(parts) => parts,
            None => match digits.split_once('.') {
                Some((whole, part)) if part.len() <= 2 => (whole, part),
                _ => (digits, ""),
            },
        };
        if whole.is_empty() || decimals.len() > 2 || !decimals.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        if let Some((head, tail)) = whole.split_once('.')
            && (!(1..=3).contains(&head.len()) || tail.split('.').any(|group| group.len() != 3))
        {
            return None;
        }
        let normalized = format!("{}.{decimals}", whole.replace('.', ""));
        let cents = crate::ledger::parse_form_amount(&normalized).ok()?;
        Some(Self { cents, negative })
    }

    fn matches(&self, kind: &str, amount: Cents) -> bool {
        self.cents == amount
            && self.negative.is_none_or(|negative| {
                signed_amount(kind, amount).is_ok_and(|value| (value < 0) == negative)
            })
    }
}

fn parse_filters(params: &HashMap<String, String>) -> Result<Filters, TransactionQueryError> {
    let get = |key: &str| params.get(key).map(String::as_str).unwrap_or("");
    let attribution = get("statistics_attribution");
    let requested_basis = get("analytics");
    // Specific drill-down errors take precedence over ordinary filter errors.
    validate_attribution(params)?;
    let analytics = match requested_basis {
        "" => "all",
        "all" | "included" | "excluded" => requested_basis,
        _ => return Err(invalid("La base analítica no es válida.")),
    };
    if !matches!(attribution, "" | "report" | "purchase" | "income") {
        return Err(invalid("Modo de atribución estadística no válido."));
    }
    let stat_basis = get("statistics_basis");
    if !stat_basis.is_empty() && stat_basis != "original_purchase" {
        return Err(invalid("La base estadística no es válida."));
    }
    let kind = get("kind");
    if !kind.is_empty() && !["income", "expense", "transfer_in", "transfer_out"].contains(&kind) {
        return Err(invalid("El tipo de movimiento no es válido."));
    }
    let source = get("source");
    if !source.is_empty() && !["manual", "csv", "recurring", "enable_banking"].contains(&source) {
        return Err(invalid("El origen del movimiento no es válido."));
    }
    let account = if get("account").is_empty() {
        None
    } else {
        Some(parse_positive(
            get("account"),
            "La cuenta seleccionada no es válida.",
        )?)
    };
    let category = if get("category").is_empty() {
        None
    } else {
        Some(parse_positive(
            get("category"),
            "La categoría seleccionada no es válida.",
        )?)
    };
    let description = get("description").to_owned();
    let mut family = Vec::new();
    let raw = get("category_family");
    if !raw.is_empty() {
        for token in raw.split(',') {
            if token != "uncategorized" {
                parse_positive(token, "La familia de categorías no es válida.")?;
            }
            family.push(token.to_owned());
        }
    }
    for (key, message) in [
        ("date_from", "La fecha inicial no es válida."),
        ("date_to", "La fecha final no es válida."),
    ] {
        if !get(key).is_empty() && !valid_date(get(key)) {
            return Err(invalid(message));
        }
    }
    let month = get("month");
    if !month.is_empty()
        && !(month.len() == 7 && month.as_bytes()[4] == b'-' && valid_date(&format!("{month}-01")))
    {
        return Err(invalid("El mes indicado no es válido."));
    }
    let has_attachment = match get("has_attachment") {
        "" | "0" => false,
        "1" => true,
        _ => return Err(invalid("El filtro de adjuntos no es válido.")),
    };
    Ok(Filters {
        has_attachment,
        match_subscription: get("match_subscription") == "1",
        amount: AmountSearch::parse(get("q")),
        analytics: analytics.to_owned(),
        attribution_basis: if !attribution.is_empty() && requested_basis.is_empty() {
            "included".to_owned()
        } else {
            analytics.to_owned()
        },
        attribution: attribution.to_owned(),
        basis_original: stat_basis == "original_purchase" || attribution == "purchase",
        query: get("q").trim().to_lowercase(),
        description,
        kind: kind.to_owned(),
        source: source.to_owned(),
        account,
        category,
        family,
        from: get("date_from").to_owned(),
        to: get("date_to").to_owned(),
        month: month.to_owned(),
        page: get("page").to_owned(),
    })
}
fn valid_date(value: &str) -> bool {
    crate::ledger::calendar::complete_date(value).is_some()
}

/// Build the list endpoint payload from an open Django SQLite connection.
/// Query parameters are decoded strings (the same representation as Django's QueryDict).
pub fn transaction_list_json(
    conn: &Connection,
    params: &HashMap<String, String>,
) -> Result<Value, TransactionQueryError> {
    list_json(conn, params, false)
}

fn list_json(
    conn: &Connection,
    params: &HashMap<String, String>,
    include_actions: bool,
) -> Result<Value, TransactionQueryError> {
    let f = parse_filters(params)?;
    // Keep the count, selected IDs and summaries on the same read snapshot.
    let _snapshot = read_snapshot(conn)?;
    ordinary::register(conn)?;
    let cats: HashMap<_, _> = CategoryList::Transactions
        .load(conn)?
        .into_iter()
        .map(|category| (category.id, category))
        .collect();
    let accts = accounts(conn, None)?;
    let Page {
        rows,
        count,
        summary,
        refund_stats,
        contributions,
        attribution,
    } = if f.attribution == "income" {
        income::page(conn, &f)?
    } else if f.attribution.is_empty() {
        ordinary::page(conn, &cats, &f)?
    } else {
        attributed_page(conn, &cats, &f)?
    };
    let selected: Vec<_> = rows.iter().collect();
    let (page, pages) = pagination(count, &f);
    let category_cache = cats
        .values()
        .map(|category| (category.id, category.api_json(&local_datetime)))
        .collect::<HashMap<_, _>>();
    let balances = ordinary::balances(conn, &accts)?;
    let related = related_payloads(
        conn,
        &selected,
        accts.values().filter(|a| a.fields.active).map(|a| a.id),
        Projection::Ledger,
    )?;
    let mut account_json = Vec::new();
    for a in accts.values().filter(|a| a.fields.active) {
        let balance = balances
            .get(&a.id)
            .copied()
            .unwrap_or(a.fields.opening_balance);
        account_json.push(a.api_json(balance, related.bank_links.get(&a.id)));
    }
    account_json.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    let mut cat_json: Vec<Value> = cats
        .values()
        .filter(|c| c.active)
        .filter_map(|c| category_cache.get(&c.id).cloned())
        .collect();
    cat_json.sort_by_key(|category| category["id"].as_i64().unwrap_or_default());
    // Only the interactive ledger needs actions. Other reads and writes keep
    // the canonical transaction DTO, including older clients of this route.
    let lifecycle = if include_actions && !selected.is_empty() {
        let ids = selected.iter().map(|t| t.movement.id).collect::<Vec<_>>();
        crate::transaction_services::lifecycle_actions(conn, &ids)?
    } else {
        HashMap::new()
    };
    let results = selected
        .iter()
        .map(|t| {
            let mut item = serialize_tx(
                t,
                &accts,
                &category_cache,
                &related,
                Projection::Ledger,
                refund_stats.get(&t.movement.id),
            )?;
            if let Some(&income) = contributions.get(&t.movement.id) {
                item["attributed_income"] = money(income);
            }
            if let Some(allowed) = lifecycle.get(&t.movement.id) {
                let single = t.movement.transfer_group.is_none()
                    && matches!(t.movement.kind.as_str(), "expense" | "income");
                let editable = single && !related.bank_fees.contains(&t.movement.id);
                if editable {
                    item["edit_revision"] =
                        json!(crate::ledger::write_receipt::edit_revision(t, &item));
                }
                item["actions"] = json!({
                    "edit": editable && t.source == "manual",
                    "reopen": allowed.reopen,
                    "archive": allowed.archive,
                    "allocate": editable,
                    "categorize": single && t.explicit_allocations.is_empty(),
                });
            }
            Ok(item)
        })
        .collect::<Result<Vec<_>, TransactionQueryError>>()?;
    let mut response = json!({"count":count,"page":page,"page_size":50,"num_pages":pages,"has_next":page<pages,"has_previous":page>1,"results":results,
        "filters":{"accounts":account_json,"categories":cat_json,"kinds":[{"value":"income","label":"Ingreso"},{"value":"expense","label":"Gasto"},{"value":"transfer_in","label":"Traspaso recibido"},{"value":"transfer_out","label":"Traspaso enviado"}],"sources":[{"value":"manual","label":"Manual"},{"value":"csv","label":"Importación CSV"},{"value":"recurring","label":"Recurrente"},{"value":"enable_banking","label":"Enable Banking"}]},"summary":summary});
    if let Some(value) = attribution {
        response["statistics_attribution"] = value;
    }
    Ok(response)
}

struct Page {
    rows: Vec<StoredTransaction>,
    count: usize,
    summary: Value,
    refund_stats: RefundStats,
    contributions: HashMap<i64, Cents>,
    attribution: Option<Value>,
}

fn pagination(count: usize, f: &Filters) -> (usize, usize) {
    let pages = count.div_ceil(50).max(1);
    (f.page.parse::<usize>().unwrap_or(1).clamp(1, pages), pages)
}

fn attributed_page(
    conn: &Connection,
    cats: &HashMap<i64, Category>,
    f: &Filters,
) -> Result<Page, TransactionQueryError> {
    // A refund in the window needs its original purchase and every sibling,
    // even outside the period. Purchases also include future returns. Keep
    // eligibility, allocation order and the actual date filters in Rust.
    let ids: String = conn.query_row(
        "WITH window AS MATERIALIZED (
            SELECT id,refund_for_id FROM ledger_transaction
            WHERE archived=0 AND date BETWEEN ?1 AND ?2
        ), targets AS MATERIALIZED (
            SELECT id FROM window
            UNION SELECT refund_for_id FROM window WHERE refund_for_id IS NOT NULL
        ), selected AS (
            SELECT id FROM targets
            UNION SELECT id FROM ledger_transaction WHERE refund_for_id IN (SELECT id FROM targets)
        )
        SELECT json_group_array(id) FROM selected",
        [&f.from, &f.to],
        |r| r.get(0),
    )?;
    let all = movements(conn, &ids)?;
    let rows_by_id: HashMap<i64, &StoredTransaction> =
        all.iter().map(|t| (t.movement.id, t)).collect();
    let report = if f.attribution == "report" {
        Some(report_projection(&rows_by_id, cats, f)?)
    } else {
        None
    };
    let tag_matches = if f.query.is_empty() {
        HashSet::new()
    } else {
        matching_tag_transactions(conn, &f.query)?
    };
    let attached = if f.has_attachment {
        conn.prepare("SELECT DISTINCT transaction_id FROM ledger_attachment WHERE transaction_id IS NOT NULL")?
            .query_map([], |row| row.get::<_, i64>(0))?
            .collect::<rusqlite::Result<HashSet<_>>>()?
    } else {
        HashSet::new()
    };
    let mut visible: Vec<&StoredTransaction> = all
        .iter()
        .filter(|t| !t.movement.archived)
        .filter(|t| {
            let m = &t.movement;
            if let Some(report) = &report {
                return report.ids.contains(&m.id);
            }
            if !f.kind.is_empty() && m.kind != f.kind {
                return false;
            }
            if !f.source.is_empty() && t.source != f.source {
                return false;
            }
            if f.account.is_some_and(|x| x != m.account_id) {
                return false;
            }
            if f.has_attachment && !attached.contains(&m.id) {
                return false;
            }
            if !f.query.is_empty()
                && !f
                    .amount
                    .as_ref()
                    .is_some_and(|amount| amount.matches(&m.kind, m.amount))
                && !t.description.to_lowercase().contains(&f.query)
                && !t.notes.to_lowercase().contains(&f.query)
                && !tag_matches.contains(&m.id)
            {
                return false;
            }
            // The report groups a refund by its purchase, even across months.
            let Some(purchase) = rows_by_id.get(&t.refund_for.unwrap_or(m.id)) else {
                return false;
            };
            let original = &purchase.movement;
            if original.archived
                || original.kind != "expense"
                || original.date < f.from
                || original.date > f.to
                || (!f.month.is_empty() && !m.date.starts_with(&f.month))
                || (!f.description.is_empty()
                    && crate::ledger::reporting::merchant_name(&purchase.description)
                        != f.description.trim())
            {
                return false;
            }
            original
                .allocations
                .iter()
                .any(|part| category_part_matches(part.category_id, cats, f))
        })
        .collect();
    let order = |a: &&StoredTransaction, b: &&StoredTransaction| {
        b.movement
            .date
            .cmp(&a.movement.date)
            .then_with(|| b.movement.created_at.cmp(&a.movement.created_at))
            .then_with(|| b.movement.id.cmp(&a.movement.id))
    };
    let count = visible.len();
    let begin = (pagination(count, f).0 - 1) * 50;
    let mut summary_filters = f.clone();
    if report.is_some() {
        summary_filters.analytics = "all".to_owned();
    }
    let (summary, ordinary_refund_stats) =
        summarize(&visible, &rows_by_id, cats, &summary_filters)?;
    let (refund_stats, report_summary) = report
        .map(|r| (r.refunds, Some(r.summary)))
        .unwrap_or((ordinary_refund_stats, None));
    if begin > 0 {
        visible.select_nth_unstable_by(begin, order);
    }
    let tail = &mut visible[begin..];
    if tail.len() > 50 {
        tail.select_nth_unstable_by(50, order);
    }
    let page_len = tail.len().min(50);
    let selected = &mut tail[..page_len];
    selected.sort_unstable_by(order);
    let rows = selected.iter().map(|t| (*t).clone()).collect();
    let attribution = if f.attribution == "purchase" {
        let gross: i128 = visible
            .iter()
            .filter(|t| t.movement.kind == "expense")
            .flat_map(|t| &t.movement.allocations)
            .filter(|part| {
                in_basis(cats, part.category_id, &f.attribution_basis)
                    && purchase_category_matches(part.category_id, cats, f)
            })
            .map(|p| p.amount)
            .sum();
        let applied: i128 = refund_stats.values().map(|x| x.0).sum();
        let extra: i128 = refund_stats.values().map(|x| x.1).sum();
        Some(
            json!({"gross_expense":money(gross),"refunds_applied":money(applied),"extra_income":money(extra),"net_expense":money(gross-applied)}),
        )
    } else {
        report_summary
    };
    Ok(Page {
        rows,
        count,
        summary: summary.json(count),
        refund_stats,
        contributions: HashMap::new(),
        attribution,
    })
}

fn basis(analytics: &str) -> &str {
    match analytics {
        "included" => "analytics",
        "excluded" => "excluded",
        _ => "all",
    }
}

fn validate_attribution(params: &HashMap<String, String>) -> Result<(), TransactionQueryError> {
    let get = |key: &str| params.get(key).map(String::as_str).unwrap_or("");
    let mode = get("statistics_attribution");
    let missing_dates = match mode {
        "purchase" => {
            validate_purchase_selector(
                get("category"),
                get("category_family"),
                get("description"),
            )?;
            if !matches!(get("analytics"), "" | "included" | "excluded" | "all") {
                return Err(invalid(
                    "El detalle por compra solo admite base included, excluded o all.",
                ));
            }
            "El detalle por compra requiere dos fechas completas."
        }
        "report" | "income" => {
            validate_report_filters(params, mode == "income")?;
            if !matches!(get("analytics"), "" | "included" | "all") {
                return Err(invalid(
                    "El detalle estadístico solo admite base included o all.",
                ));
            }
            "El detalle estadístico requiere dos fechas completas."
        }
        _ => return Ok(()),
    };
    let start = get("date_from");
    let end = get("date_to");
    if !valid_date(start) || !valid_date(end) {
        return Err(invalid(missing_dates));
    }
    if start > end {
        return Err(invalid(
            "La fecha inicial no puede ser posterior a la final.",
        ));
    }
    let today = crate::ledger::calendar::madrid_date(chrono::Utc::now()).to_string();
    if end > today.as_str() {
        return Err(invalid("La fecha final no puede ser posterior a hoy."));
    }
    let month_index = |date: &str| {
        date[..4].parse::<i32>().unwrap_or(0) * 12 + date[5..7].parse::<i32>().unwrap_or(0)
    };
    if mode != "purchase" && month_index(end) - month_index(start) >= 120 {
        return Err(invalid("El periodo no puede superar 120 meses naturales."));
    }
    Ok(())
}

fn validate_purchase_selector(
    category: &str,
    family: &str,
    description: &str,
) -> Result<(), TransactionQueryError> {
    const MESSAGE: &str = "El detalle por compra requiere una categoría, familia o concepto.";
    match (category, family, description) {
        ("", "", text) if !text.trim().is_empty() => Ok(()),
        ("", "uncategorized", "") => Ok(()),
        (id, "", "") | ("", id, "") => parse_positive(id, MESSAGE).map(|_| ()),
        _ => Err(invalid(MESSAGE)),
    }
}

fn validate_report_filters(
    params: &HashMap<String, String>,
    income: bool,
) -> Result<(), TransactionQueryError> {
    let get = |key: &str| params.get(key).map(String::as_str).unwrap_or("");
    if income {
        let family = get("category_family");
        if get("kind") != "income"
            || (family != "uncategorized" && parse_positive(family, "Familia no válida.").is_err())
        {
            return Err(invalid(
                "El detalle de ingresos requiere una familia de categorías.",
            ));
        }
    }
    for key in [
        "q",
        "has_attachment",
        "description",
        "month",
        "kind",
        "account",
        "category",
        "category_family",
        "source",
        "statistics_basis",
    ] {
        if income && matches!(key, "kind" | "category_family") {
            continue;
        }
        if !get(key).is_empty() {
            return Err(invalid(
                "El detalle estadístico no admite filtros adicionales.",
            ));
        }
    }
    Ok(())
}

struct ReportProjection {
    ids: HashSet<i64>,
    summary: Value,
    refunds: RefundStats,
}
fn in_basis(cats: &HashMap<i64, Category>, id: Option<i64>, analytics: &str) -> bool {
    category_in_reporting_basis(
        id.and_then(|id| cats.get(&id))
            .map(|category| category.exclude_from_analytics),
        basis(analytics),
    )
}

fn refund_totals(
    allocation: &RefundAllocation,
    cats: &HashMap<i64, Category>,
    f: &Filters,
    analytics: &str,
) -> Result<(Cents, Cents), LedgerError> {
    let allowed = |id| in_basis(cats, id, analytics);
    let sum = |total: Cents, (_, amount)| total.checked_add(amount).ok_or(LedgerError::Overflow);
    let applied = allocation
        .category_applied
        .iter()
        .copied()
        .filter(|(id, _)| {
            allowed(*id) && (f.attribution != "purchase" || purchase_category_matches(*id, cats, f))
        })
        .try_fold(0, sum)?;
    // Excess is income in the refund's own categories.
    let extra = allocation.extras(allowed).try_fold(0, sum)?;
    Ok((applied, extra))
}

fn report_projection(
    all: &HashMap<i64, &StoredTransaction>,
    cats: &HashMap<i64, Category>,
    f: &Filters,
) -> Result<ReportProjection, TransactionQueryError> {
    let mut ids = HashSet::new();
    let mut refund_targets = HashSet::new();
    let mut expense_ids = HashSet::new();
    let mut gross = 0_i128;
    let mut income = 0_i128;
    let in_range = |m: &Movement| !m.archived && m.date >= f.from && m.date <= f.to;
    for t in all.values().filter(|t| in_range(&t.movement)) {
        let m = &t.movement;
        if m.kind == "income"
            && let Some(id) = t.refund_for
        {
            refund_targets.insert(id);
            continue;
        }
        if !matches!(m.kind.as_str(), "expense" | "income") {
            continue;
        }
        let amount = m
            .allocations
            .iter()
            .filter(|part| in_basis(cats, part.category_id, &f.attribution_basis))
            .try_fold(0_i128, |sum, part| {
                sum.checked_add(part.amount).ok_or(LedgerError::Overflow)
            })?;
        if amount > 0 {
            ids.insert(m.id);
            if m.kind == "expense" {
                expense_ids.insert(m.id);
                gross = gross.checked_add(amount).ok_or(LedgerError::Overflow)?;
            } else {
                income = income.checked_add(amount).ok_or(LedgerError::Overflow)?;
            }
        }
    }
    let refs = linked_refunds(all, |t, id| {
        expense_ids.contains(&id)
            || in_range(&t.movement)
            || (t.movement.date < f.from && refund_targets.contains(&id))
    });
    let mut applied_total = 0_i128;
    let mut extra_total = 0_i128;
    let mut refund_stats = HashMap::new();
    for allocation in allocate_refunds(&refs)? {
        let (applied, extra) = refund_totals(&allocation, cats, f, &f.attribution_basis)?;
        if expense_ids.contains(&allocation.expense.id) {
            applied_total += applied;
            ids.insert(allocation.refund.id);
        }
        if extra > 0 && allocation.refund.date >= f.from && allocation.refund.date <= f.to {
            income += extra;
            extra_total += extra;
            ids.insert(allocation.refund.id);
        }
        refund_stats.insert(allocation.refund.id, (applied, extra));
    }
    let net_expense = gross - applied_total;
    let analytical_result = income - net_expense;
    let savings_rate = if income == 0 {
        Value::Null
    } else {
        let rate = percentage_tenths(analytical_result, income)?;
        json!(rate as f64 / 10.0)
    };
    Ok(ReportProjection {
        ids,
        summary: json!({"income":money(income),"gross_expense":money(gross),"refunds_applied":money(applied_total),"extra_income":money(extra_total),"net_expense":money(net_expense),"analytical_result":money(analytical_result),"savings_rate":savings_rate}),
        refunds: refund_stats,
    })
}
#[derive(Default)]
struct Totals {
    income: i128,
    gross: i128,
    excluded: i128,
}
impl Totals {
    fn json(&self, count: usize) -> Value {
        json!({"income":money(self.income),"expense":money(self.gross),"net":money(self.income-self.gross),"excluded":money(self.excluded),"count":count})
    }
}
type RefundStats = HashMap<i64, (i128, i128)>;
fn linked_refunds(
    all: &HashMap<i64, &StoredTransaction>,
    include: impl Fn(&StoredTransaction, i64) -> bool,
) -> Vec<LinkedRefund> {
    all.values()
        .filter(|t| !t.movement.archived && t.movement.kind == "income")
        .filter_map(|t| {
            let id = t.refund_for.filter(|&id| include(t, id))?;
            Some(LinkedRefund {
                refund: t.movement.clone(),
                expense: all.get(&id)?.movement.clone(),
            })
        })
        .collect()
}

fn summarize(
    visible: &[&StoredTransaction],
    all: &HashMap<i64, &StoredTransaction>,
    cats: &HashMap<i64, Category>,
    f: &Filters,
) -> Result<(Totals, RefundStats), TransactionQueryError> {
    let mut income = 0_i128;
    let mut gross = 0_i128;
    let mut excluded = 0_i128;
    let mut refund_refs = HashSet::new();
    let mut visible_refunds = HashSet::new();
    for t in visible {
        let m = &t.movement;
        let mut part_amount = 0;
        for p in m
            .allocations
            .iter()
            .filter(|p| category_part_matches(p.category_id, cats, f))
        {
            part_amount += p.amount;
            if p.category_id
                .and_then(|id| cats.get(&id))
                .is_some_and(|c| c.exclude_from_analytics)
            {
                excluded += p.amount;
            }
        }
        if m.kind == "income" && m.transfer_group.is_none() && t.refund_for.is_none() {
            income += part_amount;
        }
        if m.kind == "expense" && m.transfer_group.is_none() {
            gross += part_amount;
        }
        if let Some(refund_for) = t.refund_for {
            refund_refs.insert(refund_for);
            visible_refunds.insert(m.id);
        }
    }
    let refs = linked_refunds(all, |_, id| refund_refs.contains(&id));
    let mut stats = HashMap::new();
    for a in allocate_refunds(&refs)? {
        if visible_refunds.contains(&a.refund.id) {
            let (basis_applied, basis_extra) = refund_totals(&a, cats, f, &f.analytics)?;
            let explicit_refund = all
                .get(&a.refund.id)
                .is_some_and(|refund| !refund.explicit_allocations.is_empty());
            let (applied, extra) = if f.attribution == "purchase"
                || !explicit_refund
                || (f.category.is_none() && f.family.is_empty())
            {
                (basis_applied, basis_extra)
            } else {
                let matching_amount: i128 = a
                    .refund
                    .allocations
                    .iter()
                    .filter(|part| category_part_matches(part.category_id, cats, f))
                    .map(|part| part.amount)
                    .sum();
                let basis_refund_amount: i128 = a
                    .refund
                    .allocations
                    .iter()
                    .filter(|part| in_basis(cats, part.category_id, &f.analytics))
                    .map(|part| part.amount)
                    .sum();
                let applied = if matching_amount == basis_refund_amount {
                    basis_applied
                } else if basis_refund_amount <= 0 {
                    0
                } else {
                    round_div_even(
                        basis_applied
                            .checked_mul(matching_amount)
                            .ok_or(LedgerError::Overflow)?,
                        basis_refund_amount,
                    )?
                };
                let extra = a
                    .extras(|id| category_part_matches(id, cats, f))
                    .map(|part| part.1)
                    .sum();
                (applied, extra)
            };
            gross -= applied;
            income += extra;
            let (attributed_applied, attributed_extra) =
                refund_totals(&a, cats, f, &f.attribution_basis)?;
            stats.insert(a.refund.id, (attributed_applied, attributed_extra));
        }
    }
    Ok((
        Totals {
            income,
            gross,
            excluded,
        },
        stats,
    ))
}

// A parent's direct share has a category link. Its family link includes children.
fn purchase_category_matches(id: Option<i64>, cats: &HashMap<i64, Category>, f: &Filters) -> bool {
    f.category.is_none_or(|selected| id == Some(selected))
        && matches_family(id.and_then(|id| cats.get(&id)), cats, &f.family)
}

fn category_part_matches(
    category_id: Option<i64>,
    cats: &HashMap<i64, Category>,
    f: &Filters,
) -> bool {
    if f.attribution == "purchase" {
        return purchase_category_matches(category_id, cats, f)
            && in_basis(cats, category_id, &f.analytics);
    }
    let category = category_id.and_then(|id| cats.get(&id));
    let category_ok = f.category.is_none_or(|id| {
        category.is_some_and(|c| {
            c.id == id
                || (cats.get(&id).is_some_and(|root| root.parent_id.is_none())
                    && c.parent_id == Some(id))
        })
    });
    category_ok
        && matches_family(category, cats, &f.family)
        && category_in_reporting_basis(
            category.map(|c| c.exclude_from_analytics),
            basis(&f.analytics),
        )
}

fn matches_family(
    category: Option<&Category>,
    cats: &HashMap<i64, Category>,
    family: &[String],
) -> bool {
    family.is_empty()
        || family.iter().any(|token| match category {
            None => token == "uncategorized",
            Some(c) => token
                .parse::<i64>()
                .ok()
                .and_then(|id| cats.get(&id))
                .is_some_and(|requested| {
                    requested.parent_id.unwrap_or(requested.id) == c.parent_id.unwrap_or(c.id)
                }),
        })
}

fn matching_tag_transactions(
    conn: &Connection,
    query: &str,
) -> Result<HashSet<i64>, TransactionQueryError> {
    let mut statement = conn.prepare(
        "SELECT DISTINCT rel.transaction_id FROM ledger_transaction_tags rel
         JOIN ledger_tag tag ON tag.id=rel.tag_id WHERE instr(ledger_lower(tag.name), ?1)",
    )?;
    Ok(statement
        .query_map([query], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}

#[cfg(test)]
mod tests;
