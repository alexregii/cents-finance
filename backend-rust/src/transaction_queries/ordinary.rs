use super::*;
use crate::ledger::SqlCents;
use crate::ledger::transactions::UNCATEGORIZED_MOVEMENT_SQL;
use rusqlite::functions::{Aggregate, Context, FunctionFlags};
use rusqlite::types::{Value as SqlValue, ValueRef};

// SQLite's SUM on NUMERIC would use floating point or overflow i64. Keep the
// ledger parser and i128 accumulator even when a group spans the whole history.
struct SumCents;

impl Aggregate<Cents, Cents> for SumCents {
    fn init(&self, _: &mut Context<'_>) -> rusqlite::Result<Cents> {
        Ok(0)
    }

    fn step(&self, ctx: &mut Context<'_>, sum: &mut Cents) -> rusqlite::Result<()> {
        // Accept a fast conversion only when the stored number round-trips
        // exactly through cents. Keep SQLite's decimal text for noisy values.
        let amount = match ctx.get_raw(0) {
            ValueRef::Integer(value) => Cents::from(value) * 100,
            ValueRef::Real(value)
                if value.abs() * 100. <= crate::ledger::MAX_TRANSACTION_CENTS as f64
                    && (value * 100.).round() / 100. == value =>
            {
                (value * 100.).round() as Cents
            }
            _ => ctx.get::<SqlCents>(1)?.0,
        };
        let signed = if ctx.len() == 3 && ctx.get::<bool>(2)? {
            amount.checked_neg()
        } else {
            Some(amount)
        };
        *sum = signed.and_then(|n| sum.checked_add(n)).ok_or_else(|| {
            rusqlite::Error::UserFunctionError(Box::new(crate::ledger::LedgerError::Overflow))
        })?;
        Ok(())
    }

    fn finalize(&self, _: &mut Context<'_>, sum: Option<Cents>) -> rusqlite::Result<Cents> {
        Ok(sum.unwrap_or_default())
    }
}

pub(super) fn register(conn: &Connection) -> rusqlite::Result<()> {
    let flags = FunctionFlags::SQLITE_UTF8
        | FunctionFlags::SQLITE_DETERMINISTIC
        | FunctionFlags::SQLITE_DIRECTONLY;
    conn.create_aggregate_function("ledger_sum_cents", 3, flags, SumCents)?;
    conn.create_aggregate_function("ledger_sum_cents", 2, flags, SumCents)?;
    conn.create_scalar_function("ledger_cents", 1, flags, |ctx| {
        Ok(ctx.get::<SqlCents>(0)?.0)
    })?;
    conn.create_scalar_function("ledger_rule_concept", 1, flags, |ctx| {
        Ok(crate::ledger::rule_concept(&ctx.get::<String>(0)?))
    })?;
    crate::ledger::register_ledger_lower(conn)
}

pub(super) fn balances(
    conn: &Connection,
    accts: &HashMap<i64, Account>,
) -> Result<HashMap<i64, Cents>, TransactionQueryError> {
    let mut stmt = conn.prepare(
        "SELECT account_id, ledger_sum_cents(amount, CAST(amount AS TEXT), kind IN ('expense','transfer_out'))
         FROM ledger_transaction WHERE archived=0 GROUP BY account_id",
    )?;
    let mut balances = HashMap::new();
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let id = row.get(0)?;
        if let Some(account) = accts.get(&id) {
            balances.insert(
                id,
                account
                    .fields
                    .opening_balance
                    .checked_add(row.get::<_, Cents>(1)?)
                    .ok_or_else(|| {
                        TransactionQueryError::Ledger("account balance overflow".into())
                    })?,
            );
        }
    }
    Ok(balances)
}

fn predicate(f: &Filters, cats: &HashMap<i64, Category>) -> (String, Vec<SqlValue>) {
    let mut clauses = vec!["t.archived=0".to_owned()];
    let mut args = Vec::new();
    for (clause, value) in [
        ("t.kind=?", f.kind.as_str()),
        ("t.source=?", &f.source),
        ("t.date>=?", &f.from),
        ("t.date<=?", &f.to),
        (
            if f.match_subscription {
                "ledger_rule_concept(t.description)=ledger_rule_concept(?)"
            } else {
                "ledger_lower(t.description)=ledger_lower(?)"
            },
            f.description.trim(),
        ),
    ] {
        if !value.is_empty() {
            clauses.push(clause.into());
            args.push(value.to_owned().into());
        }
    }
    if let Some(id) = f.account {
        clauses.push("t.account_id=?".into());
        args.push(id.into());
    }
    if !f.month.is_empty() {
        clauses.push("t.date>=? AND t.date<?".into());
        args.push(format!("{}-01", f.month).into());
        args.push(format!("{}-32", f.month).into());
    }
    if f.has_attachment {
        clauses
            .push("EXISTS (SELECT 1 FROM ledger_attachment a WHERE a.transaction_id=t.id)".into());
    }
    if !f.query.is_empty() {
        let mut term = String::from(
            "(instr(ledger_lower(t.description), :query) OR instr(ledger_lower(t.notes), :query)
            OR t.id IN (SELECT rel.transaction_id FROM ledger_transaction_tags rel
            JOIN ledger_tag tag ON tag.id=rel.tag_id WHERE instr(ledger_lower(tag.name), :query))",
        );
        args.push(f.query.clone().into());
        if let Some(amount) = &f.amount {
            term.push_str(" OR (ledger_cents(CAST(t.amount AS TEXT))=?");
            args.push(amount.cents.into());
            if let Some(negative) = amount.negative {
                term.push_str(" AND (t.kind IN ('expense','transfer_out'))=?");
                args.push(negative.into());
            }
            term.push(')');
        }
        term.push(')');
        clauses.push(term);
    }
    if f.analytics != "all" {
        let target = if f.basis_original {
            "coalesce(t.refund_for_id,t.id)"
        } else {
            "t.id"
        };
        clauses.push(format!("EXISTS (SELECT 1 FROM ledger_transaction b
            LEFT JOIN ledger_transactionallocation p ON p.transaction_id=b.id
            LEFT JOIN ledger_category c ON c.id=CASE WHEN p.id IS NULL THEN b.category_id ELSE p.category_id END
            WHERE b.id={target} AND coalesce(c.exclude_from_analytics,0)=?)"));
        args.push((f.analytics == "excluded").into());
    }
    if let Some(id) = f.category {
        let ids: Vec<_> = cats
            .values()
            .filter(|c| {
                c.id == id
                    || (c.parent_id == Some(id)
                        && cats.get(&id).is_some_and(|root| root.parent_id.is_none()))
            })
            .map(|c| c.id)
            .collect();
        category_clause(&mut clauses, &mut args, ids, false);
    }
    // Django selects a movement independently for each filter. Only the
    // summary requires the same allocation to satisfy all three.
    if !f.family.is_empty() {
        let roots: HashSet<_> = f
            .family
            .iter()
            .filter_map(|s| cats.get(&s.parse::<i64>().ok()?))
            .map(|c| c.parent_id.unwrap_or(c.id))
            .collect();
        let ids = cats
            .values()
            .filter(|c| roots.contains(&c.parent_id.unwrap_or(c.id)))
            .map(|c| c.id)
            .collect();
        category_clause(
            &mut clauses,
            &mut args,
            ids,
            f.family.iter().any(|token| token == "uncategorized"),
        );
    }
    (clauses.join(" AND "), args)
}

fn category_clause(
    clauses: &mut Vec<String>,
    args: &mut Vec<SqlValue>,
    ids: Vec<i64>,
    uncategorized: bool,
) {
    let ids = json!(ids).to_string();
    let uncategorized_clause = if uncategorized {
        format!(" OR {UNCATEGORIZED_MOVEMENT_SQL}")
    } else {
        String::new()
    };
    clauses.push(format!(
        "(t.category_id IN (SELECT value FROM json_each(?))
          OR EXISTS (SELECT 1 FROM ledger_transactionallocation p
                     WHERE p.transaction_id=t.id AND p.category_id IN (SELECT value FROM json_each(?)))
          {uncategorized_clause})"
    ));
    args.push(ids.clone().into());
    args.push(ids.into());
}

pub(super) fn page(
    conn: &Connection,
    cats: &HashMap<i64, Category>,
    f: &Filters,
) -> Result<Page, TransactionQueryError> {
    let (filter, mut args) = predicate(f, cats);
    let count: usize = conn.query_row(
        &format!("SELECT count(*) FROM ledger_transaction t WHERE {filter}"),
        params_from_iter(&args),
        |row| row.get::<_, i64>(0),
    )? as usize;
    if count == 0 {
        return Ok(Page {
            rows: Vec::new(),
            count,
            summary: Totals::default().json(0),
            refund_stats: HashMap::new(),
            contributions: HashMap::new(),
            attribution: None,
        });
    }
    let offset = (pagination(count, f).0 - 1) * 50;
    // The open lower bound lets SQLite seek the archived/date index even
    // on the first unfiltered page and sort only ties within each day.
    let mut stmt = conn.prepare(&format!(
        "SELECT t.id FROM ledger_transaction t WHERE {filter} AND t.date >= ''
         ORDER BY t.date DESC, t.created_at DESC, t.id ASC LIMIT 50 OFFSET ?"
    ))?;
    let ids = stmt
        .query_map(
            params_from_iter(args.iter().chain([&SqlValue::Integer(offset as i64)])),
            |row| row.get::<_, i64>(0),
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut rows = movements(conn, &json!(ids).to_string())?;
    rows.sort_unstable_by_key(|row| ids.iter().position(|&id| id == row.movement.id));
    let mut totals = refund_totals(conn, cats, f, &filter, &args)?;
    // A split counts once but contributes only the matching parts.
    let mut part_filter = String::new();
    if f.category.is_some() || !f.family.is_empty() || f.analytics != "all" {
        let ids = cats
            .keys()
            .filter(|&&id| category_part_matches(Some(id), cats, f))
            .collect::<Vec<_>>();
        part_filter =
            " AND (c.id IN (SELECT value FROM json_each(?)) OR (c.id IS NULL AND ?))".into();
        args.push(json!(ids).to_string().into());
        args.push(category_part_matches(None, cats, f).into());
    }
    let sum =
        "ledger_sum_cents(coalesce(p.amount,t.amount), CAST(coalesce(p.amount,t.amount) AS TEXT))";
    conn.query_row(&format!(
        "SELECT {sum} FILTER (WHERE t.transfer_group IS NULL AND t.kind='income'),
                {sum} FILTER (WHERE t.transfer_group IS NULL AND t.kind='expense'),
                {sum} FILTER (WHERE c.exclude_from_analytics)
         FROM ledger_transaction t LEFT JOIN ledger_transactionallocation p ON p.transaction_id=t.id
         LEFT JOIN ledger_category c ON c.id=CASE WHEN p.id IS NULL THEN t.category_id ELSE p.category_id END
         WHERE t.refund_for_id IS NULL AND {filter}{part_filter}"
    ), params_from_iter(&args), |r| {
        totals.income += r.get::<_, Cents>(0)?;
        totals.gross += r.get::<_, Cents>(1)?;
        totals.excluded += r.get::<_, Cents>(2)?;
        Ok(())
    })?;
    Ok(Page {
        rows,
        count,
        summary: totals.json(count),
        refund_stats: HashMap::new(),
        contributions: HashMap::new(),
        attribution: None,
    })
}

fn refund_totals(
    conn: &Connection,
    cats: &HashMap<i64, Category>,
    f: &Filters,
    filter: &str,
    args: &[SqlValue],
) -> Result<Totals, TransactionQueryError> {
    // Keep each original purchase and its siblings together, even across
    // pages or date filters. Bound memory by batches of distinct purchases.
    let mut stmt = conn.prepare(&format!(
        "SELECT t.id, t.refund_for_id FROM ledger_transaction t
         WHERE t.refund_for_id IS NOT NULL AND {filter} ORDER BY t.refund_for_id"
    ))?;
    let mut refunds = stmt.query(params_from_iter(args))?;
    let mut visible = HashSet::<i64>::new();
    let mut targets = HashSet::<i64>::new();
    let mut totals = Totals::default();
    // NOT archived keeps SQLite on the refund_for_id index for each batch.
    let mut siblings = conn.prepare(
        "SELECT id FROM ledger_transaction WHERE refund_for_id IN (SELECT value FROM json_each(?))
         AND NOT archived AND kind='income'",
    )?;
    let mut accumulate =
        |visible: &HashSet<i64>, targets: &HashSet<i64>| -> Result<(), TransactionQueryError> {
            let mut ids = siblings
                .query_map([json!(targets).to_string()], |row| row.get::<_, i64>(0))?
                .collect::<rusqlite::Result<HashSet<_>>>()?;
            ids.extend(targets);
            ids.extend(visible);
            let linked = movements(conn, &json!(ids).to_string())?;
            let all = linked.iter().map(|t| (t.movement.id, t)).collect();
            let matched = linked
                .iter()
                .filter(|t| visible.contains(&t.movement.id))
                .collect::<Vec<_>>();
            let (batch, _) = summarize(&matched, &all, cats, f)?;
            totals.income += batch.income;
            totals.gross += batch.gross;
            totals.excluded += batch.excluded;
            Ok(())
        };
    while let Some(row) = refunds.next()? {
        let target = row.get(1)?;
        if targets.len() == 256 && !targets.contains(&target) {
            accumulate(&visible, &targets)?;
            visible.clear();
            targets.clear();
        }
        visible.insert(row.get(0)?);
        targets.insert(target);
    }
    if !targets.is_empty() {
        accumulate(&visible, &targets)?;
    }
    Ok(totals)
}
