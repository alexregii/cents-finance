//! Rules shared by Settings, bank reconciliation and CSV imports.
use backend_rust::ledger::{Cents, cents_from_sqlite_text};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};

pub struct Rule {
    pub id: i64,
    pub description: String,
    pub normalized: String,
    pub kind: String,
    pub category_id: i64,
    pub priority: i64,
    pub match_mode: String,
    pub account_id: Option<i64>,
    pub amount_min: Option<String>,
    pub amount_max: Option<String>,
}

/// The row and rule that were actually presented in the pending queue.
/// No version is issued for a reopened movement or a completed import.
pub struct RuleTarget<'a> {
    pub source: &'static str,
    pub id: i64,
    pub container: i64,
    pub account: i64,
    pub date: &'a str,
    pub description: &'a str,
    pub amount: Cents,
    pub kind: &'a str,
    pub category: Option<i64>,
    pub pending_unlinked: bool,
    pub can_suggest: bool,
    pub predicted_category: Option<i64>,
}

pub struct RuleMatch<'a> {
    pub rule: &'a Rule,
    pub min: Option<Cents>,
    pub max: Option<Cents>,
}

impl RuleTarget<'_> {
    pub fn matches<'a>(
        &self,
        rules: &'a [Rule],
    ) -> Result<Vec<RuleMatch<'a>>, backend_rust::ledger::LedgerError> {
        let normalized = backend_rust::ledger::rule_concept(self.description);
        let mut matches = Vec::new();
        for rule in rules {
            if !rule.applies_to(&normalized, self.kind, Some(self.account)) {
                continue;
            }
            let (min, max) = rule.bounds()?;
            if in_range(self.amount, min, max) {
                matches.push(RuleMatch { rule, min, max });
            }
        }
        Ok(matches)
    }

    // The caller validates the shared destination and account. Income could be a refund.
    pub fn suggestion(&self, matches: &[RuleMatch<'_>]) -> Option<i64> {
        let first = matches.first()?.rule;
        (self.can_suggest
            && self.pending_unlinked
            && self.category.is_none()
            && self.kind == "expense"
            && super::valid_booking(self.kind, self.amount)
            && backend_rust::ledger::calendar::complete_date(self.date).is_some()
            && self
                .predicted_category
                .is_none_or(|id| id == first.category_id)
            && matches
                .iter()
                .all(|m| !m.rule.normalized.is_empty() && m.rule.category_id == first.category_id))
        .then_some(first.id)
    }

    pub fn version(&self, rule: &Rule, destination: &Value) -> String {
        let snapshot = json!([
            self.source,
            self.id,
            self.container,
            self.account,
            self.date,
            self.description,
            self.amount.to_string(),
            self.kind,
            self.category,
            rule.pattern_snapshot(),
            destination["display_name"],
            destination["parent_id"],
            destination["exclude_from_analytics"]
        ]);
        backend_rust::json_body::digest(&snapshot)
    }

    pub fn check(
        &self,
        rule: &Rule,
        destination: &Value,
        version: &str,
        suggestion_rules: Option<&[Rule]>,
    ) -> Option<RuleEdit> {
        let rules = suggestion_rules.unwrap_or(std::slice::from_ref(rule));
        let matches = self.matches(rules).ok()?;
        let applicable = if suggestion_rules.is_some() {
            self.suggestion(&matches) == Some(rule.id)
        } else {
            !matches.is_empty()
        };
        (self.pending_unlinked
            && self.category != Some(rule.category_id)
            && applicable
            && self.version(rule, destination) == version)
            .then_some(RuleEdit {
                account: self.account,
                previous: self.category,
            })
    }
}

pub struct RuleEdit {
    pub account: i64,
    pub previous: Option<i64>,
}

pub struct StoredRule {
    pub rule: Rule,
    pub active: bool,
    pub updated_at: Option<String>,
    pub last_tested_at: Option<String>,
    pub last_test_result: Value,
    pub application_count: i64,
}

const MATCH_COLUMNS: &str = "id, description, kind, category_id, priority, match_mode, account_id,
    CAST(amount_min AS TEXT), CAST(amount_max AS TEXT)";
const HISTORY_COLUMNS: &str = "normalized_description, active, updated_at, last_tested_at,
    last_test_result, application_count";

fn read_rule(row: &rusqlite::Row<'_>, stored: Option<String>) -> rusqlite::Result<Rule> {
    let description: String = row.get(1)?;
    // Queues match the live label. Settings previews use the persisted pattern.
    Ok(Rule {
        id: row.get(0)?,
        normalized: stored.unwrap_or_else(|| backend_rust::ledger::rule_concept(&description)),
        description,
        kind: row.get(2)?,
        category_id: row.get(3)?,
        priority: row.get(4)?,
        match_mode: row.get(5)?,
        account_id: row.get(6)?,
        amount_min: row.get(7)?,
        amount_max: row.get(8)?,
    })
}

pub fn queue_rules(db: &Connection) -> rusqlite::Result<Vec<Rule>> {
    db.prepare(&format!(
        "SELECT {MATCH_COLUMNS} FROM ledger_categoryrule
                        WHERE active=1 ORDER BY priority, description, id"
    ))?
    .query_map([], |row| read_rule(row, None))?
    .collect()
}

pub fn applicable_queue_rule(db: &Connection, id: i64) -> rusqlite::Result<Option<Rule>> {
    db.query_row(
        &format!(
            "SELECT {MATCH_COLUMNS} FROM ledger_categoryrule r
         WHERE r.id=?1 AND r.active=1 AND EXISTS (
           SELECT 1 FROM ledger_category c WHERE c.id=r.category_id
             AND c.active=1 AND c.kind=r.kind AND c.merged_into_id IS NULL)"
        ),
        [id],
        |row| read_rule(row, None),
    )
    .optional()
}

fn read_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredRule> {
    let result: String = row.get(13)?;
    Ok(StoredRule {
        rule: read_rule(row, Some(row.get(9)?))?,
        active: row.get(10)?,
        updated_at: row.get(11)?,
        last_tested_at: row.get(12)?,
        last_test_result: serde_json::from_str(&result).unwrap_or_else(|_| json!({})),
        application_count: row.get(14)?,
    })
}

pub fn load_rules(db: &Connection, active_only: bool) -> rusqlite::Result<Vec<StoredRule>> {
    let order = if active_only {
        "WHERE active=1 ORDER BY description COLLATE BINARY, id"
    } else {
        "ORDER BY priority, description, id"
    };
    db.prepare(&format!(
        "SELECT {MATCH_COLUMNS}, {HISTORY_COLUMNS} FROM ledger_categoryrule {order}"
    ))?
    .query_map([], read_record)?
    .collect()
}

pub fn load_rule(db: &Connection, id: i64) -> rusqlite::Result<Option<StoredRule>> {
    db.query_row(
        &format!("SELECT {MATCH_COLUMNS}, {HISTORY_COLUMNS} FROM ledger_categoryrule WHERE id=?1"),
        [id],
        read_record,
    )
    .optional()
}

pub fn stored_cents(raw: &str) -> Option<i128> {
    cents_from_sqlite_text(raw).ok()
}

fn rule_text_matches(mode: &str, value: &str, needle: &str) -> bool {
    match mode {
        "exact" => value == needle,
        "contains" => value.contains(needle),
        "starts_with" => value.starts_with(needle),
        "ends_with" => value.ends_with(needle),
        _ => false,
    }
}

pub fn in_range(amount: Cents, min: Option<Cents>, max: Option<Cents>) -> bool {
    min.is_none_or(|value| amount >= value) && max.is_none_or(|value| amount <= value)
}

impl Rule {
    pub fn pattern_snapshot(&self) -> Value {
        json!([
            self.id,
            self.description,
            self.kind,
            self.category_id,
            self.match_mode,
            self.priority,
            self.account_id,
            self.amount_min,
            self.amount_max,
            self.normalized
        ])
    }

    pub fn applies_to(&self, normalized: &str, kind: &str, account_id: Option<i64>) -> bool {
        self.kind == kind
            && self.account_id.is_none_or(|id| Some(id) == account_id)
            && rule_text_matches(&self.match_mode, normalized, &self.normalized)
    }

    pub fn bounds(
        &self,
    ) -> Result<(Option<Cents>, Option<Cents>), backend_rust::ledger::LedgerError> {
        let parse = |raw: &Option<String>| raw.as_deref().map(cents_from_sqlite_text).transpose();
        Ok((parse(&self.amount_min)?, parse(&self.amount_max)?))
    }

    /// The historical preview treats malformed stored bounds as absent.
    pub fn matches_preview(
        &self,
        description: &str,
        amount: Cents,
        account_id: Option<i64>,
    ) -> bool {
        self.applies_to(
            &backend_rust::ledger::rule_concept(description),
            &self.kind,
            account_id,
        ) && in_range(
            amount,
            self.amount_min.as_deref().and_then(stored_cents),
            self.amount_max.as_deref().and_then(stored_cents),
        )
    }
}
