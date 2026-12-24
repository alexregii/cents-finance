//! Shared occurrence dates and materialization for recurring rules.

mod matching;
pub use matching::{
    OccurrenceAction, apply_occurrence_action, generate_recurring_occurrences,
    match_recurring_occurrence,
};
pub(crate) use matching::{PaymentEdit, edited_payment};

use crate::ledger::{
    Cents, SqlCents,
    calendar::{complete_date, months, stored_date},
    cents_from_sqlite_text, format_cents, read_snapshot,
};
use chrono::{Datelike, NaiveDate, Utc};
use rusqlite::{Connection, Error, OptionalExtension, Transaction, params};
use std::collections::{BTreeSet, HashMap, HashSet};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScheduledOccurrence {
    pub rule_id: i64,
    pub rule_name: String,
    pub kind: String,
    pub account_id: i64,
    pub account_name: String,
    pub rule_day_of_month: u8,
    pub due_date: NaiveDate,
    pub amount_cents: i128,
}

/// Confirmed or skipped dates suppress a forecast. A pending row overrides the
/// rule's amount. With no row the rule supplies the original amount.
pub(crate) struct Forecast {
    start: NaiveDate,
    end: NaiveDate,
    stored: HashMap<(i64, NaiveDate), Option<Cents>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum View<'a> {
    Calendar(&'a HashSet<i64>),
    Commitments,
    Summary,
}

impl Forecast {
    pub(crate) fn load(
        connection: &Connection,
        start: NaiveDate,
        end: NaiveDate,
        view: View<'_>,
    ) -> rusqlite::Result<Self> {
        let mut stored = HashMap::new();
        // Summary also reads historical overrides, including overdue entries.
        let lower = if view == View::Summary {
            String::new()
        } else {
            start.to_string()
        };
        let mut stmt = connection.prepare(
            "SELECT rule_id,due_date,status,CAST(amount AS TEXT)
            FROM ledger_recurringoccurrence WHERE due_date BETWEEN ?1 AND ?2",
        )?;
        let mut rows = stmt.query(params![lower, end.to_string()])?;
        while let Some(row) = rows.next()? {
            let rule_id = row.get(0)?;
            if let View::Calendar(rules) = view
                && !rules.contains(&rule_id)
            {
                continue;
            }
            let raw: String = row.get(1)?;
            let status: String = row.get(2)?;
            let SqlCents(amount) = row.get(3)?;
            let due = if matches!(view, View::Calendar(_)) {
                calendar_date(&raw)?
            } else {
                // Dashboard overrides historically matched only canonical date strings.
                let Some(date) = stored_date(&raw).filter(|date| date.to_string() == raw) else {
                    continue;
                };
                date
            };
            if due >= start {
                stored.insert((rule_id, due), (status == "pending").then_some(amount));
            }
        }
        Ok(Self { start, end, stored })
    }

    pub(crate) fn pending<'a>(
        &'a self,
        rule: &'a RuleSchedule,
    ) -> rusqlite::Result<impl Iterator<Item = (NaiveDate, Cents)> + 'a> {
        let id = rule.id;
        let amount = cents_from_sqlite_text(&rule.amount).map_err(|error| {
            Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(error))
        })?;
        Ok(rule.dates(self.start, self.end).filter_map(move |date| {
            let cents = self
                .stored
                .get(&(id, date))
                .copied()
                .unwrap_or(Some(amount))?;
            Some((date, cents))
        }))
    }
}

pub fn pending_occurrences(
    connection: &Connection,
    start: NaiveDate,
    end: NaiveDate,
) -> rusqlite::Result<Vec<ScheduledOccurrence>> {
    let _snapshot = read_snapshot(connection)?;
    let mut scheduled = scheduled_occurrences(connection, start, end, Accounts::All)?;
    scheduled.sort_by_key(|item| item.due_date);
    Ok(scheduled)
}

pub(crate) enum Accounts<'a> {
    All,
    Active,
    Selected(&'a BTreeSet<i64>),
}

/// Return each rule's dates together. The calendar groups them by day and
/// liquidity keeps this order for adjustments before the requested range.
pub(crate) fn scheduled_occurrences(
    connection: &Connection,
    start: NaiveDate,
    end: NaiveDate,
    accounts: Accounts<'_>,
) -> rusqlite::Result<Vec<ScheduledOccurrence>> {
    let account_filter = match accounts {
        Accounts::All => "",
        Accounts::Active | Accounts::Selected(_) => "AND a.active=1",
    };
    let mut statement = connection.prepare(&format!(
        "SELECT r.id, r.active, r.kind, r.frequency, CAST(r.amount AS TEXT), r.start_date, r.end_date, r.day_of_month,
                r.name, a.id, a.name
         FROM ledger_recurringrule r JOIN ledger_account a ON a.id=r.account_id
         WHERE r.active=1 AND r.start_date<=?1 AND (r.end_date IS NULL OR r.end_date>=?2) {account_filter}
         ORDER BY r.day_of_month,r.name,r.id"
    ))?;
    let mut rows = statement.query(params![end.to_string(), start.to_string()])?;
    let mut rules = Vec::new();
    let mut rule_ids = HashSet::new();
    while let Some(row) = rows.next()? {
        let account_id = row.get(9)?;
        if let Accounts::Selected(ids) = accounts
            && !ids.contains(&account_id)
        {
            continue;
        }
        let rule = RuleSchedule::from_row(row, calendar_date)?;
        let name: String = row.get(8)?;
        let account_name: String = row.get(10)?;
        rule_ids.insert(rule.id);
        rules.push((rule, name, account_id, account_name));
    }
    let forecast = Forecast::load(connection, start, end, View::Calendar(&rule_ids))?;
    let mut scheduled = Vec::new();
    for (rule, name, account_id, account_name) in rules {
        for (due_date, amount_cents) in forecast.pending(&rule)? {
            scheduled.push(ScheduledOccurrence {
                rule_id: rule.id,
                rule_name: name.clone(),
                kind: rule.kind.clone(),
                account_id,
                account_name: account_name.clone(),
                rule_day_of_month: rule.day,
                due_date,
                amount_cents,
            });
        }
    }
    Ok(scheduled)
}

// Only the matching workflow may generate a period. It reserves the writer
// before reading the rules and keeps the lock through all payment links.
fn materialize_occurrences(
    connection: &Connection,
    start: NaiveDate,
    end: NaiveDate,
) -> Result<usize, rusqlite::Error> {
    let rules = active_rules(connection, start, end, calendar_date)?;
    insert_due_dates(
        connection,
        rules.iter().flat_map(|rule| rule.occurrences(start, end)),
    )
}

fn insert_due_dates<'a>(
    connection: &Connection,
    dates: impl IntoIterator<Item = (i64, &'a str, NaiveDate)>,
) -> rusqlite::Result<usize> {
    let mut dates = dates.into_iter().peekable();
    if dates.peek().is_none() {
        return Ok(0);
    }
    // The writer is reserved during preparation. Distinguish an existing
    // occurrence from a skipped INSERT without consuming an AUTOINCREMENT id.
    let mut exists = connection
        .prepare("SELECT 1 FROM ledger_recurringoccurrence WHERE rule_id=?1 AND due_date=?2")?;
    let mut insert = connection.prepare(
        "INSERT INTO ledger_recurringoccurrence
            (rule_id,due_date,amount,status,reserve_consumed_amount,reserve_objective_id,created_at)
         VALUES (?1,?2,?3,'pending','0.00',NULL,?4)",
    )?;
    let mut created = 0;
    let created_at = occurrence_timestamp();
    for (rule_id, amount, due) in dates {
        let due = due.to_string();
        if !exists.exists(params![rule_id, due])? {
            insert.insert(params![rule_id, due, amount, created_at])?;
            created += 1;
        }
    }
    Ok(created)
}

/// Ensures a linked reserve has an occurrence for its target date.
pub fn materialize_rule_occurrence(
    transaction: &Transaction<'_>,
    rule_id: i64,
    amount: &str,
    due: NaiveDate,
) -> rusqlite::Result<()> {
    insert_due_dates(transaction, [(rule_id, amount, due)])?;
    Ok(())
}

fn occurrence_timestamp() -> String {
    Utc::now()
        .naive_utc()
        .format("%Y-%m-%d %H:%M:%S%.6f")
        .to_string()
}

pub(crate) struct RuleSchedule {
    pub(crate) id: i64,
    active: bool,
    pub(crate) kind: String,
    frequency: String,
    amount: String,
    first_date: NaiveDate,
    last_date: Option<NaiveDate>,
    day: u8,
}

fn calendar_date(raw: &str) -> rusqlite::Result<NaiveDate> {
    NaiveDate::parse_from_str(raw, "%Y-%m-%d").map_err(|_| Error::InvalidQuery)
}

impl RuleSchedule {
    fn from_row(
        row: &rusqlite::Row<'_>,
        parse: fn(&str) -> rusqlite::Result<NaiveDate>,
    ) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            active: row.get(1)?,
            kind: row.get(2)?,
            frequency: row.get(3)?,
            amount: row.get(4)?,
            first_date: parse(&row.get::<_, String>(5)?)?,
            last_date: row
                .get::<_, Option<String>>(6)?
                .as_deref()
                .map(parse)
                .transpose()?,
            day: row.get(7)?,
        })
    }

    fn occurrences(
        &self,
        start: NaiveDate,
        end: NaiveDate,
    ) -> impl Iterator<Item = (i64, &str, NaiveDate)> {
        self.dates(start, end)
            .map(|due| (self.id, self.amount.as_str(), due))
    }

    fn dates(&self, start: NaiveDate, end: NaiveDate) -> impl Iterator<Item = NaiveDate> + '_ {
        due_dates(
            self.first_date,
            self.last_date,
            &self.frequency,
            self.day,
            start,
            end,
        )
    }
}

const RULES: &str =
    "SELECT id, active, kind, frequency, CAST(amount AS TEXT),start_date,end_date,day_of_month
    FROM ledger_recurringrule";

pub(crate) fn active_rules(
    connection: &Connection,
    start: NaiveDate,
    end: NaiveDate,
    parse: fn(&str) -> rusqlite::Result<NaiveDate>,
) -> rusqlite::Result<Vec<RuleSchedule>> {
    connection
        .prepare(&format!(
            "{RULES} WHERE active=1 AND start_date<=?1 AND (end_date IS NULL OR end_date>=?2)
                     ORDER BY day_of_month,name"
        ))?
        .query_map(params![end.to_string(), start.to_string()], |row| {
            RuleSchedule::from_row(row, parse)
        })?
        .collect()
}

fn rule_schedule(connection: &Connection, rule_id: i64) -> rusqlite::Result<RuleSchedule> {
    connection.query_row(&format!("{RULES} WHERE id=?1"), [rule_id], |row| {
        RuleSchedule::from_row(row, read_date)
    })
}

pub fn refresh_rule_schedule(
    transaction: &Transaction<'_>,
    rule_id: i64,
    today: NaiveDate,
) -> rusqlite::Result<()> {
    let rule = rule_schedule(transaction, rule_id)?;
    let existing_end: Option<String> = transaction.query_row(
        "SELECT MAX(due_date) FROM ledger_recurringoccurrence
         WHERE rule_id=?1 AND status='pending' AND due_date>=?2",
        params![rule_id, today.to_string()],
        |row| row.get(0),
    )?;
    let horizon = december_end(today.year().max(rule.first_date.year()) + 1)?;
    let end = horizon.max(
        existing_end
            .as_deref()
            .map(read_date)
            .transpose()?
            .unwrap_or(today),
    );
    transaction.execute(
        "UPDATE ledger_transaction SET recurring_occurrence_id=NULL WHERE recurring_occurrence_id IN (
            SELECT id FROM ledger_recurringoccurrence WHERE rule_id=?1 AND status='pending' AND due_date>=?2
         )",
        params![rule_id, today.to_string()],
    )?;
    transaction.execute(
        "DELETE FROM ledger_recurringoccurrence WHERE rule_id=?1 AND status='pending' AND due_date>=?2",
        params![rule_id, today.to_string()],
    )?;
    if rule.active {
        insert_due_dates(transaction, rule.occurrences(today, end))?;
    }
    sync_annual_reserve(transaction, rule_id, today)
}

pub fn next_annual_due_date(
    start: NaiveDate,
    end: Option<NaiveDate>,
    day: u8,
    from: NaiveDate,
) -> rusqlite::Result<Option<NaiveDate>> {
    let horizon = december_end(from.year().max(start.year()) + 2)?;
    Ok(due_dates(start, end, "yearly", day, from, horizon).next())
}

/// A stored pending occurrence (even an overdue one) takes precedence over
/// projected dates, including its amount. Read it the same way for list and writes.
pub(crate) struct AnnualSchedule {
    pub(crate) id: i64,
    pub(crate) active: bool,
    pub(crate) annual_expense: bool,
    pub(crate) pending: Option<NaiveDate>,
    pub(crate) amount: Cents,
    start: NaiveDate,
    end: Option<NaiveDate>,
    day: u8,
}

impl AnnualSchedule {
    pub(crate) const COLUMNS: &str = "r.id AS rule_id, r.active,
        r.frequency='yearly' AND r.kind='expense' AS annual_expense,
        r.start_date, r.end_date, r.day_of_month, p.due_date,
        CAST(COALESCE(p.amount,r.amount) AS TEXT) AS reserve_amount";

    pub(crate) const SOURCE: &str = "ledger_recurringrule r
        LEFT JOIN ledger_recurringoccurrence p ON p.id=(
            SELECT id FROM ledger_recurringoccurrence WHERE rule_id=r.id AND status='pending'
            ORDER BY due_date,id LIMIT 1
        )";

    pub(crate) fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get("rule_id")?,
            active: row.get("active")?,
            annual_expense: row.get("annual_expense")?,
            start: read_date(&row.get::<_, String>("start_date")?)?,
            end: row
                .get::<_, Option<String>>("end_date")?
                .as_deref()
                .map(read_date)
                .transpose()?,
            day: row.get("day_of_month")?,
            pending: row
                .get::<_, Option<String>>("due_date")?
                .as_deref()
                .map(read_date)
                .transpose()?,
            amount: row.get::<_, SqlCents>("reserve_amount")?.0,
        })
    }

    pub(crate) fn next_due(
        &self,
        db: &Connection,
        from: NaiveDate,
    ) -> rusqlite::Result<Option<NaiveDate>> {
        if let Some(pending) = self.pending {
            return Ok(Some(pending));
        }
        let mut next = next_annual_due_date(self.start, self.end, self.day, from)?;
        let Some(first) = next else {
            return Ok(None);
        };
        // Closed cycles can have gaps. Stop at the first free date, not the last stored row.
        let mut closed = db.prepare(
            "SELECT due_date FROM ledger_recurringoccurrence
             WHERE rule_id=?1 AND due_date>=?2 AND status IN ('skipped','confirmed')
             ORDER BY due_date",
        )?;
        let mut rows = closed.query(params![self.id, first.to_string()])?;
        while let (Some(due), Some(row)) = (next, rows.next()?) {
            let date = read_date(&row.get::<_, String>(0)?)?;
            if date > due {
                break;
            }
            if date == due {
                next = next_annual_due_date(
                    self.start,
                    self.end,
                    self.day,
                    due.succ_opt().ok_or(Error::InvalidQuery)?,
                )?;
            }
        }
        Ok(next)
    }
}

/// Only the amount actually taken is owed back when reopening the payment.
pub(crate) fn spend_reserve(assigned: Cents, bill: Cents) -> (Cents, Cents) {
    let consumed = assigned.min(bill);
    (assigned - consumed, consumed)
}

/// The user may have reallocated the money between payment and reopening.
pub(crate) fn return_reserve(current: Cents, consumed: Cents) -> Option<Cents> {
    current
        .checked_add(consumed)
        .filter(|value| (0..=crate::ledger::MAX_TRANSACTION_CENTS).contains(value))
}

/// Updates annual target metadata while preserving assigned funds and payment history.
pub fn sync_annual_reserve(
    connection: &Connection,
    rule_id: i64,
    from: NaiveDate,
) -> rusqlite::Result<()> {
    let sql = format!(
        "SELECT {}, o.id AS objective_id,o.target_date,CAST(o.target_amount AS TEXT) AS old_amount
         FROM {} JOIN ledger_savingsobjective o ON o.recurring_rule_id=r.id
         WHERE r.id=?1 AND r.active=1 AND r.kind='expense' AND r.frequency='yearly'",
        AnnualSchedule::COLUMNS,
        AnnualSchedule::SOURCE,
    );
    let linked = connection
        .query_row(&sql, [rule_id], |row| {
            Ok((
                AnnualSchedule::read(row)?,
                row.get::<_, i64>("objective_id")?,
                row.get::<_, String>("target_date")?,
                row.get::<_, SqlCents>("old_amount")?.0,
            ))
        })
        .optional()?;
    let Some((schedule, id, old_date, old_amount)) = linked else {
        return Ok(());
    };
    let Some(due) = schedule.next_due(connection, from)? else {
        return Ok(());
    };
    let due = due.to_string();
    if due != old_date || schedule.amount != old_amount {
        crate::ledger::write_one(
            connection,
            "UPDATE ledger_savingsobjective
             SET target_date=?1,target_amount=?2,revision=revision+1 WHERE id=?3",
            params![due, format_cents(schedule.amount), id],
        )?;
    }
    Ok(())
}

fn december_end(year: i32) -> rusqlite::Result<NaiveDate> {
    NaiveDate::from_ymd_opt(year, 12, 31)
        .filter(|date| date.year() <= 9999)
        .ok_or(Error::InvalidQuery)
}

pub(crate) fn read_date(raw: &str) -> rusqlite::Result<NaiveDate> {
    complete_date(raw).ok_or(Error::InvalidQuery)
}

pub fn occurrence_dates(
    rule_start: NaiveDate,
    rule_end: Option<NaiveDate>,
    frequency: &str,
    day_of_month: u8,
    start: NaiveDate,
    end: NaiveDate,
) -> Vec<NaiveDate> {
    due_dates(rule_start, rule_end, frequency, day_of_month, start, end).collect()
}

fn due_dates(
    rule_start: NaiveDate,
    rule_end: Option<NaiveDate>,
    frequency: &str,
    day_of_month: u8,
    start: NaiveDate,
    end: NaiveDate,
) -> impl Iterator<Item = NaiveDate> {
    let first = start.max(rule_start);
    let last = rule_end.map_or(end, |date| date.min(end));
    months(first, last)
        .filter(move |month| frequency != "yearly" || month.month() == rule_start.month())
        .filter_map(move |month| month.with_day(day_of_month.min(month.num_days_in_month()).into()))
        .filter(move |date| first <= *date && *date <= last)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn date(value: &str) -> NaiveDate {
        NaiveDate::parse_from_str(value, "%Y-%m-%d").unwrap()
    }

    #[test]
    fn monthly_and_yearly_dates_clamp_across_month_and_year_boundaries() {
        assert_eq!(
            occurrence_dates(
                date("2026-12-01"),
                None,
                "monthly",
                31,
                date("2027-01-01"),
                date("2027-02-28")
            ),
            vec![date("2027-01-31"), date("2027-02-28")]
        );
        assert_eq!(
            occurrence_dates(
                date("2024-02-29"),
                None,
                "yearly",
                29,
                date("2027-01-01"),
                date("2028-12-31")
            ),
            vec![date("2027-02-28"), date("2028-02-29")]
        );
    }

    #[test]
    fn next_annual_due_date_preserves_leap_clamping_and_uses_the_future_rule_start() {
        assert_eq!(
            next_annual_due_date(date("2024-02-29"), None, 29, date("2024-03-01")).unwrap(),
            Some(date("2025-02-28")),
        );
        assert_eq!(
            next_annual_due_date(date("2032-02-29"), None, 29, date("2027-01-01")).unwrap(),
            Some(date("2032-02-29")),
        );
        assert_eq!(
            next_annual_due_date(
                date("2024-02-29"),
                Some(date("2024-02-29")),
                29,
                date("2024-03-01"),
            )
            .unwrap(),
            None,
        );
    }
}
