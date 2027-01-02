//! Lookups shared by the bank and CSV review queues, scoped to one read snapshot.
use super::datetime_madrid;
use super::review_duplicates::ReviewDuplicates;
use backend_rust::ledger::{
    accounts::account_reference_json,
    category_summary::{CategoryList, CategorySummary, ParentName},
    cents_from_sqlite_text, datetime_madrid_or_empty, money_json,
};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::HashMap;

pub(super) mod bank;
pub(super) mod csv;
pub(super) mod rules;

// A manual duplicate override can only waive the duplicate check. Staged
// rows may outlive the importer that originally validated them.
fn valid_booking(kind: &str, amount: backend_rust::ledger::Cents) -> bool {
    matches!(kind, "income" | "expense")
        && (1..=backend_rust::ledger::MAX_TRANSACTION_CENTS).contains(&amount)
}

#[derive(Debug)]
pub(super) enum Error {
    Transfer {
        status: u16,
        code: &'static str,
        message: &'static str,
    },
    Invalid(String),
    Missing(String),
    Conflict(String),
    Storage(String),
}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        storage(error)
    }
}

impl From<backend_rust::ledger::LedgerError> for Error {
    fn from(error: backend_rust::ledger::LedgerError) -> Self {
        storage(error)
    }
}

impl From<backend_rust::transaction_services::ServiceError> for Error {
    fn from(error: backend_rust::transaction_services::ServiceError) -> Self {
        use backend_rust::transaction_services::ServiceError;
        match error {
            ServiceError::Domain(message) => Self::Invalid(message),
            ServiceError::Storage(message) => Self::Storage(message),
            ServiceError::Unavailable(message) => Self::Invalid(message.into()),
        }
    }
}

fn storage(error: impl std::fmt::Display) -> Error {
    Error::Storage(error.to_string())
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Source {
    Bank,
    Csv,
}

/// Eligibility for a pending row, independent of temporary client edits.
/// Bulk decisions are checked again inside each command's write transaction.
fn policy(
    source: Source,
    pending: bool,
    split: bool,
    kind: &str,
    warnings: &[&str],
    can_link_transfer: bool,
) -> Value {
    let bank = source == Source::Bank;
    let editable = pending && !split;
    json!({
        "warnings": warnings,
        "editable_category": editable,
        "requires_category": bank && editable,
        "can_select": pending && (!bank || !split) && warnings.is_empty(),
        "can_link_transfer": can_link_transfer,
        "can_choose_refund": bank && editable && kind == "income",
    })
}

pub(super) struct Review<'a> {
    pub db: &'a Connection,
    pub duplicates: ReviewDuplicates,
    source: Source,
    categories: HashMap<i64, CategorySummary>,
    accounts: HashMap<i64, Value>,
    rules: Option<Vec<rules::Rule>>,
}

impl<'a> Review<'a> {
    pub fn new(db: &'a Connection, source: Source) -> Self {
        Self {
            db,
            source,
            accounts: HashMap::new(),
            categories: HashMap::new(),
            duplicates: ReviewDuplicates::default(),
            rules: None,
        }
    }

    fn localize(&self) -> fn(&str) -> String {
        match self.source {
            Source::Bank => datetime_madrid_or_empty,
            Source::Csv => datetime_madrid,
        }
    }

    /// The two pickers have different ordering. Preserve it in the returned array.
    pub fn active_categories(&mut self) -> Result<Vec<Value>, Error> {
        let list = match self.source {
            Source::Bank => CategoryList::Active(ParentName::Optional),
            Source::Csv => CategoryList::ActiveByName,
        };
        let categories = list.load(self.db)?;
        let payload = categories
            .iter()
            .map(|category| category.api_json(&self.localize()))
            .collect();
        self.categories
            .extend(categories.into_iter().map(|c| (c.id, c)));
        Ok(payload)
    }

    pub fn category(&mut self, id: i64) -> Result<Value, Error> {
        let localize = self.localize();
        let category = lookup(self.db, &mut self.categories, id)?;
        Ok(category.api_json(&localize))
    }

    pub fn account(&mut self, id: i64) -> Result<&Value, Error> {
        if let std::collections::hash_map::Entry::Vacant(slot) = self.accounts.entry(id) {
            let value = account_reference_json(self.db, id, 0, &datetime_madrid_or_empty)
                .map_err(storage)?
                .ok_or_else(|| Error::Storage("La cuenta bancaria no existe.".into()))?;
            slot.insert(value);
        }
        Ok(&self.accounts[&id])
    }

    pub fn matching_rules(
        &mut self,
        row: rules::RuleTarget<'_>,
        include_review: bool,
    ) -> Result<(Vec<Value>, Value), Error> {
        // Split rows and completed imports never need rule metadata.
        let can_apply =
            include_review && row.pending_unlinked && self.account(row.account)?["active"] == true;
        let rules = match &self.rules {
            Some(rules) => rules,
            None => self.rules.insert(rules::queue_rules(self.db)?),
        };
        let matches = row.matches(rules)?;
        let suggested = if can_apply {
            row.suggestion(&matches)
        } else {
            None
        };
        let mut suggestion = Value::Null;
        let mut entries = Vec::with_capacity(matches.len());
        for rules::RuleMatch { rule, min, max } in matches {
            // Rule suggestions have always kept a malformed date verbatim in both queues.
            let category = lookup(self.db, &mut self.categories, rule.category_id)?;
            let mut entry = json!({
                "id": rule.id, "description": rule.description, "kind": rule.kind,
                "category": category.api_json(&datetime_madrid),
                "priority": rule.priority, "match_mode": rule.match_mode,
                "account_id": rule.account_id,
                "amount_min": min.map(money_json), "amount_max": max.map(money_json)
            });
            if can_apply
                && category.active
                && category.merged_into.is_none()
                && category.kind == row.kind
                && row.category != Some(rule.category_id)
            {
                entry["review_version"] = row.version(rule, &entry["category"]).into();
                if suggested == Some(rule.id) {
                    suggestion = json!({"source":"rule", "rule_id":rule.id});
                }
            }
            entries.push(entry);
        }
        Ok((entries, suggestion))
    }

    pub fn reopened(
        &mut self,
        ids: impl Iterator<Item = i64>,
    ) -> Result<HashMap<i64, Reopened>, Error> {
        let ids = ids.collect::<Vec<_>>();
        let mut result = HashMap::new();
        if ids.is_empty() {
            return Ok(result);
        }
        let source = match self.source {
            Source::Bank => "enable_banking",
            Source::Csv => "csv",
        };
        let mut statement = self.db.prepare(
            "SELECT t.id, t.refund_for_id, refund.id, refund.date, refund.description,
                    a.category_id, CAST(a.amount AS TEXT), a.position,
                    COUNT(a.id) OVER (PARTITION BY t.id)
             FROM ledger_transaction t
             LEFT JOIN ledger_transaction refund ON refund.id = t.refund_for_id
             LEFT JOIN ledger_transactionallocation a ON a.transaction_id=t.id
             WHERE t.id IN (SELECT value FROM json_each(?1)) AND t.archived=1 AND t.source=?2
             ORDER BY t.id, a.position, a.id",
        )?;
        let mut rows = statement.query(params![json!(ids).to_string(), source])?;
        while let Some(row) = rows.next()? {
            let id: i64 = row.get(0)?;
            let entry = result.entry(id).or_insert_with(Reopened::default);
            if let Some(target) = row.get::<_, Option<i64>>(2)? {
                entry.refund = Some(json!({
                    "id":target, "date":row.get::<_,String>(3)?,
                    "description":row.get::<_,String>(4)?,
                }));
            } else if self.source == Source::Bank && row.get::<_, Option<i64>>(1)?.is_some() {
                return Err(rusqlite::Error::QueryReturnedNoRows.into());
            }
            let count = row.get::<_, i64>(8)?;
            entry.allocated = count > 0;
            if count == 0 || (count == 1 && self.source == Source::Csv) {
                continue;
            }
            let category_id: Option<i64> = row.get(5)?;
            let category = category_id.map(|id| self.category(id)).transpose()?;
            let amount: String = row.get(6)?;
            let position: i64 = row.get(7)?;
            entry.parts.push(json!({
                "category": category,
                "amount": money_json(cents_from_sqlite_text(&amount)?),
                "position": position,
            }));
        }
        Ok(result)
    }
}

/// Inactive references are valid on historical rows but absent from the picker.
fn lookup<'a>(
    db: &Connection,
    categories: &'a mut HashMap<i64, CategorySummary>,
    id: i64,
) -> Result<&'a CategorySummary, Error> {
    if let std::collections::hash_map::Entry::Vacant(slot) = categories.entry(id) {
        slot.insert(CategorySummary::load(db, id, ParentName::Optional)?);
    }
    Ok(&categories[&id])
}

#[derive(Default)]
pub(super) struct Reopened {
    allocated: bool,
    parts: Vec<Value>,
    refund: Option<Value>,
}

impl Reopened {
    fn split(&self) -> bool {
        self.parts.len() > 1
    }

    fn apply(&self, id: Option<i64>, mut row: Value) -> Value {
        if self.split() {
            row["reopened_split"] = json!({"transaction_id": id, "allocations": self.parts});
        }
        if let Some(refund) = &self.refund {
            row["reopened_refund"] = refund.clone();
        }
        row
    }
}

#[cfg(test)]
mod tests {
    use super::{Error, bank, csv};
    use rusqlite::Connection;
    use serde_json::json;

    mod csv_audit;
    mod reserves;

    fn ledger() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Connection::open(dir.path().join("review.sqlite3")).unwrap();
        ledger_sqlite_migrations::migrate(&mut db).unwrap();
        db.execute_batch(
            "INSERT INTO ledger_account
               (id,name,kind,opening_balance,active,color,created_at) VALUES
               (1,'Uno','checking',0,1,'#eee','2026-03-01'),
               (2,'Dos','checking',0,1,'#eee','2026-03-01');",
        )
        .unwrap();
        (dir, db)
    }

    fn count(db: &Connection, sql: &str) -> i64 {
        db.query_row(sql, [], |row| row.get(0)).unwrap()
    }

    fn bank_ledger() -> (tempfile::TempDir, Connection) {
        let (dir, db) = ledger();
        db.execute_batch(
            "INSERT INTO ledger_bankconnection
               (id,bank_name,bank_country,session_id,status,last_error,created_at,sync_status)
               VALUES (1,'Prueba','ES','synthetic','active','','2026-03-01','');
             INSERT INTO ledger_bankaccount
               (id,remote_uid,display_name,currency,account_id,connection_id,
                remote_balance_currency,remote_balance_type,identification_hash,verified_daily_closes)
               VALUES (1,'a','Uno','EUR',1,1,'EUR','','a','[]'),
                      (2,'b','Dos','EUR',2,1,'EUR','','b','[]');
             INSERT INTO ledger_banktransaction
               (id,remote_id,booking_date,description,amount,kind,currency,fingerprint,
                possible_duplicate,possible_transfer,status,raw_summary,created_at,bank_account_id,
                balance_after_currency,balance_after_conflicted)
             VALUES
               (1,'o','2026-03-01','Salida',3.13,'expense','EUR','o',0,1,'pending','{}','2026-03-01',1,'',0),
               (2,'i','2026-03-02','Entrada',3.03,'income','EUR','i',0,1,'pending','{}','2026-03-02',2,'',0);
             "
        ).unwrap();
        (dir, db)
    }

    #[test]
    fn reopened_individual_booking_cannot_be_linked_to_a_counterpart() {
        let (_dir, mut db) = bank_ledger();
        assert!(!bank::transfer_candidates(&db, 1).unwrap().is_empty());
        db.execute_batch(
            "INSERT INTO ledger_category
            (id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
            VALUES (1,'Comida','expense','#ccc','food',1,0,2,1);",
        )
        .unwrap();
        let data = json!({"category":1});
        bank::apply(&mut db, 1, "force", data.as_object().unwrap()).unwrap();
        let id = count(
            &db,
            "SELECT transaction_id FROM ledger_banktransaction WHERE id=1",
        );
        backend_rust::transaction_services::reopen_imported_transaction(&mut db, id).unwrap();
        let queue = bank::collection(&db, true).unwrap();
        assert_eq!(queue["rows"][1]["review"]["can_link_transfer"], false);
        assert!(bank::transfer_candidates(&db, 1).unwrap().is_empty());
        assert!(bank::transfer_candidates(&db, 2).unwrap().is_empty());
    }

    #[test]
    fn bank_transfer_limits_apply_before_splitting_off_the_fee() {
        use backend_rust::ledger::{MAX_TRANSACTION_CENTS, format_cents};
        let (_dir, mut db) = bank_ledger();
        let max = MAX_TRANSACTION_CENTS;
        for (debit, credit) in [(max + 1, max), (max + 2, 1), (100, 0), (100, -1)] {
            db.execute(
                "UPDATE ledger_banktransaction SET amount=CASE id WHEN 1 THEN ?1 ELSE ?2 END",
                [format_cents(debit), format_cents(credit)],
            )
            .unwrap();
            for (id, other) in [(1, 2), (2, 1)] {
                let input =
                    json!({"candidate_type":"bank_row","candidate_id":other,"confirm_fee":true});
                assert!(
                    matches!(
                        bank::apply(&mut db, id, "transfer", input.as_object().unwrap()),
                        Err(Error::Transfer {
                            status: 400,
                            code: "transfer_entry_invalid",
                            ..
                        })
                    ),
                    "linked {debit} to {credit} via row {id}"
                );
                assert!(bank::transfer_candidates(&db, id).unwrap().is_empty());
                assert_eq!(count(&db, "SELECT count(*) FROM ledger_transaction"), 0);
                assert_eq!(
                    count(
                        &db,
                        "SELECT count(*) FROM ledger_banktransaction WHERE status='pending' AND transaction_id IS NULL AND fee_transaction_id IS NULL"
                    ),
                    2
                );
            }
        }
        // The largest permitted debit is valid, including a one-cent fee.
        db.execute(
            "UPDATE ledger_banktransaction SET amount=CASE id WHEN 1 THEN ?1 ELSE ?2 END",
            [format_cents(max), format_cents(max - 1)],
        )
        .unwrap();
        let input = json!({"candidate_type":"bank_row","candidate_id":1,"confirm_fee":true});
        bank::apply(&mut db, 2, "transfer", input.as_object().unwrap()).unwrap();
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM ledger_transaction WHERE kind='expense' AND amount=0.01"
            ),
            1
        );
    }

    fn manual_transfer(db: &mut Connection) -> (i64, String) {
        let (_, incoming, group) = backend_rust::transaction_services::create_transfer(
            db,
            backend_rust::transaction_services::TransferInput {
                source_account: 1,
                target_account: 2,
                amount_cents: 303,
                date: "2026-03-01",
                target_date: Some("2026-03-02"),
                description: "Test",
                notes: "",
                source: "manual",
            },
        )
        .unwrap();
        (incoming, group)
    }

    fn assert_invalid_transfer_is_skipped(sql: &str) {
        let (_dir, mut db) = bank_ledger();
        let (_, group) = manual_transfer(&mut db);
        db.execute(sql, []).unwrap();
        let matches = bank::transfer_candidates(&db, 1).unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0]["candidate_type"], "bank_row");
        let input =
            json!({"candidate_type":"transfer_group","candidate_id":group,"confirm_fee":true});
        assert!(matches!(
            bank::apply(&mut db, 1, "transfer", input.as_object().unwrap()),
            Err(Error::Transfer {
                status: 409,
                code: "transfer_changed",
                ..
            })
        ));
        assert_eq!(count(&db, "SELECT count(*) FROM ledger_transaction"), 2);
    }

    #[test]
    fn malformed_stored_transfer_does_not_hide_a_valid_bank_candidate() {
        assert_invalid_transfer_is_skipped("UPDATE ledger_transaction SET amount=0");
        assert_invalid_transfer_is_skipped(
            "UPDATE ledger_transaction SET date='2026-02-29' WHERE kind='transfer_in'",
        );
    }

    #[test]
    fn bank_transfer_checks_the_already_linked_account_before_writing() {
        let (_dir, mut db) = bank_ledger();
        let (incoming, _) = manual_transfer(&mut db);
        // The bank row still points at the credit but belongs to the debit account.
        db.execute(
            "UPDATE ledger_banktransaction SET transaction_id=?1, bank_account_id=1 WHERE id=2",
            [incoming],
        )
        .unwrap();
        for (id, other) in [(1, 2), (2, 1)] {
            let input =
                json!({"candidate_type":"bank_row","candidate_id":other,"confirm_fee":true});
            let result = bank::apply(&mut db, id, "transfer", input.as_object().unwrap());
            assert!(
                matches!(
                    result,
                    Err(Error::Transfer {
                        status: 409,
                        code: "transfer_wrong_entry",
                        ..
                    })
                ),
                "{result:?}"
            );
            assert_eq!(count(&db, "SELECT count(*) FROM ledger_transaction"), 2);
            assert_eq!(
                count(
                    &db,
                    "SELECT count(*) FROM ledger_banktransaction WHERE status='pending'"
                ),
                2
            );
        }
    }

    #[test]
    fn bank_transfer_checks_the_prior_amount_and_preserves_a_confirmed_fee() {
        let (_dir, mut db) = bank_ledger();
        let (_, group) = manual_transfer(&mut db);
        let debit =
            json!({"candidate_type":"transfer_group","candidate_id":group,"confirm_fee":true});
        bank::apply(&mut db, 1, "transfer", debit.as_object().unwrap()).unwrap();
        let credit = json!({"candidate_type":"bank_row","candidate_id":1});
        let link =
            |db: &mut Connection| bank::apply(db, 2, "transfer", credit.as_object().unwrap());
        db.execute(
            "UPDATE ledger_banktransaction SET amount=3.14 WHERE id=1",
            [],
        )
        .unwrap();
        let result = link(&mut db);
        assert!(
            matches!(
                result,
                Err(Error::Transfer {
                    status: 409,
                    code: "transfer_fee_mismatch",
                    ..
                })
            ),
            "{result:?}"
        );
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM ledger_banktransaction WHERE status='pending' AND transaction_id IS NULL"
            ),
            1
        );
        db.execute(
            "UPDATE ledger_banktransaction SET amount=3.13 WHERE id=1",
            [],
        )
        .unwrap();
        // Completing the credit doesn't require approving the same fee twice.
        for _ in 0..2 {
            link(&mut db).unwrap();
            assert_eq!(count(&db, "SELECT count(*) FROM ledger_transaction"), 3);
            assert_eq!(
                count(
                    &db,
                    "SELECT count(*) FROM ledger_banktransaction WHERE status='imported'"
                ),
                2
            );
        }
    }

    #[test]
    fn bank_transfer_rechecks_both_rows_when_one_leg_already_exists() {
        let (_dir, mut db) = bank_ledger();
        let (incoming, group) = manual_transfer(&mut db);
        db.execute(
            "UPDATE ledger_banktransaction SET transaction_id=?1 WHERE id=2",
            [incoming],
        )
        .unwrap();
        for (amount, currency, expected) in [
            ("3.13", "USD", "transfer_currency"),
            ("1000000000000.00", "EUR", "transfer_entry_invalid"),
        ] {
            db.execute(
                "UPDATE ledger_banktransaction SET amount=?1,currency=?2 WHERE id=1",
                [amount, currency],
            )
            .unwrap();
            for (id, candidate) in [
                (
                    2,
                    json!({"candidate_type":"bank_row","candidate_id":1,"confirm_fee":true}),
                ),
                (
                    1,
                    json!({"candidate_type":"transfer_group","candidate_id":group,"confirm_fee":true}),
                ),
            ] {
                assert!(
                    matches!(bank::apply(&mut db, id, "transfer", candidate.as_object().unwrap()), Err(Error::Transfer {status: 400, code, ..}) if code == expected),
                    "linked {amount} {currency} via row {id}"
                );
            }
            assert!(bank::transfer_candidates(&db, 1).unwrap().is_empty());
            assert_eq!(count(&db, "SELECT count(*) FROM ledger_transaction"), 2);
            assert_eq!(
                count(
                    &db,
                    "SELECT count(*) FROM ledger_banktransaction WHERE id=1 AND status='pending' AND transaction_id IS NULL AND fee_transaction_id IS NULL"
                ),
                1
            );
        }
        db.execute(
            "UPDATE ledger_banktransaction SET amount=3.13,currency='EUR' WHERE id=1",
            [],
        )
        .unwrap();
        let valid = json!({"candidate_type":"bank_row","candidate_id":1,"confirm_fee":true});
        bank::apply(&mut db, 2, "transfer", valid.as_object().unwrap()).unwrap();
        assert_eq!(count(&db, "SELECT count(*) FROM ledger_transaction"), 3);
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM ledger_banktransaction WHERE status='imported' AND transaction_id IS NOT NULL"
            ),
            2
        );
    }

    #[test]
    fn bank_transfer_never_treats_the_same_row_as_a_retry() {
        let (_dir, mut db) = bank_ledger();
        for imported in [false, true] {
            if imported {
                let input =
                    json!({"candidate_type":"bank_row","candidate_id":2,"confirm_fee":true});
                bank::apply(&mut db, 1, "transfer", input.as_object().unwrap()).unwrap();
            }
            for id in [1, 2] {
                let input =
                    json!({"candidate_type":"bank_row","candidate_id":id,"confirm_fee":true});
                let result = bank::apply(&mut db, id, "transfer", input.as_object().unwrap());
                assert!(
                    matches!(
                        result,
                        Err(Error::Transfer {
                            status: 400,
                            code: "transfer_same_entry",
                            ..
                        })
                    ),
                    "self match on imported={imported} id={id} gave {result:?}"
                );
            }
            assert_eq!(
                count(&db, "SELECT COUNT(*) FROM ledger_transaction"),
                if imported { 3 } else { 0 }
            );
        }
    }

    #[test]
    fn bank_transfer_and_fee_are_atomic_and_repeating_the_link_is_idempotent() {
        let (_dir, mut db) = bank_ledger();
        db.execute_batch(
            "CREATE TEMP TRIGGER fail_second BEFORE UPDATE ON ledger_banktransaction
             WHEN OLD.id = 2 BEGIN SELECT RAISE(ABORT, 'second link'); END;",
        )
        .unwrap();
        let queue = bank::collection(&db, true).unwrap();
        let basic = bank::collection(&db, false).unwrap();
        assert!(basic.get("summary").is_none());
        assert!(basic["rows"][0].get("review").is_none());
        assert!(basic["rows"][0].get("comparison").is_none());
        assert_eq!(queue["summary"]["net"], -0.10);
        assert_eq!(queue["summary"]["warnings"], 2);
        let outgoing = &queue["rows"][1];
        assert_eq!(outgoing["review"]["can_select"], false);
        assert_eq!(outgoing["review"]["can_link_transfer"], true);
        assert_eq!(outgoing["review"]["warnings"], json!(["possible-transfer"]));
        let link = |db: &mut Connection, confirmed: bool| {
            let input =
                json!({"candidate_type":"bank_row", "candidate_id":2, "confirm_fee":confirmed});
            bank::apply(db, 1, "transfer", input.as_object().unwrap())
        };
        assert!(matches!(
            link(&mut db, false),
            Err(Error::Transfer {
                status: 400,
                code: "transfer_confirm_fee",
                ..
            })
        ));
        assert!(matches!(link(&mut db, true), Err(Error::Storage(_))));
        assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 0);
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_banktransaction WHERE status='pending' AND transaction_id IS NULL AND fee_transaction_id IS NULL"
            ),
            2
        );
        db.execute_batch(
            "DROP TRIGGER fail_second;
                          CREATE TEMP TRIGGER fail_create BEFORE INSERT ON ledger_transaction
                          BEGIN SELECT RAISE(ABORT, 'no insert'); END;",
        )
        .unwrap();
        assert!(matches!(link(&mut db, true), Err(Error::Storage(_))));
        db.execute_batch(
            "DROP TRIGGER fail_create;
            CREATE TEMP TRIGGER skip_fee BEFORE INSERT ON ledger_transaction
            WHEN NEW.amount=0.10 BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
        assert!(matches!(link(&mut db, true), Err(Error::Storage(_))));
        assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 0);
        db.execute_batch(
            "DROP TRIGGER skip_fee;
            CREATE TEMP TRIGGER skip_link BEFORE UPDATE OF status ON ledger_banktransaction
            WHEN OLD.id=2 BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
        assert!(matches!(link(&mut db, true), Err(Error::Storage(_))));
        assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 0);
        db.execute_batch("DROP TRIGGER skip_link;").unwrap();
        for _ in 0..2 {
            assert_eq!(link(&mut db, true).unwrap()["removed"], json!([1, 2]));
            assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 3);
            assert_eq!(
                count(
                    &db,
                    "SELECT COUNT(*) FROM ledger_transaction WHERE transfer_group IS NOT NULL AND amount=3.03"
                ),
                2
            );
            assert_eq!(
                count(
                    &db,
                    "SELECT COUNT(*) FROM ledger_banktransaction b JOIN ledger_transaction t ON b.fee_transaction_id=t.id WHERE b.id=1 AND t.amount=0.10"
                ),
                1
            );
        }
        let group: String = db
            .query_row(
                "SELECT upper(replace(transfer_group, '-', '')) FROM ledger_transaction
                                         WHERE transfer_group IS NOT NULL LIMIT 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        for candidate in [group.clone(), format!("{{{group}}}")] {
            let input = json!({"candidate_type":"transfer_group","candidate_id":candidate});
            assert!(matches!(
                bank::apply(&mut db, 1, "transfer", input.as_object().unwrap()),
                Err(Error::Transfer {
                    status: 409,
                    code: "transfer_unavailable",
                    ..
                })
            ));
        }
        assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 3);
    }

    fn csv_ledger() -> (tempfile::TempDir, Connection) {
        let (dir, db) = ledger();
        db.execute_batch(
            "INSERT INTO ledger_importbatch(id,filename,status,created_at,account_id)
               VALUES (1,'uno.csv','review','2026-03-01',1),(2,'dos.csv','review','2026-03-01',2);
             INSERT INTO ledger_category
               (id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
               VALUES (1,'Comida','expense','#ccc','food',1,0,2,1);
             INSERT INTO ledger_importrow
               (id,row_number,date,description,amount,kind,fingerprint,possible_duplicate,status,batch_id)
             VALUES
               (1,3,'2026-03-03','Fin',0.10,'expense','a',0,'pending',1),
               (2,2,'2026-03-02','Medio',0.20,'expense','b',0,'pending',1),
               (3,1,'2026-03-01','Inicio',0.30,'expense','c',0,'pending',1),
               (4,1,'2026-03-01','Externa',0.40,'expense','d',0,'pending',2);"
        ).unwrap();
        (dir, db)
    }

    #[test]
    fn comparisons_distinguish_pending_from_recorded_and_ignore_other_accounts() {
        let (_dir, mut db) = csv_ledger();
        db.execute_batch(
            "UPDATE ledger_importrow SET fingerprint='a' WHERE id=4;
            UPDATE ledger_importrow SET possible_duplicate=1 WHERE id=1;",
        )
        .unwrap();
        let rows =
            |db: &Connection| csv::rows(db, 1, "pending", 1, true).unwrap()["results"].clone();
        let basic = csv::rows(&db, 1, "pending", 1, false).unwrap();
        assert!(basic["results"][2].get("review").is_none());
        assert!(basic["results"][2].get("comparison").is_none());
        let first = &rows(&db)[2];
        assert!(first["comparison"].is_null());
        assert_eq!(first["review"]["can_select"], false);
        assert_eq!(first["review"]["warnings"], json!(["possible-duplicate"]));
        db.execute_batch("UPDATE ledger_importrow SET fingerprint='a' WHERE id=2;")
            .unwrap();
        let next = &rows(&db)[2];
        assert_eq!(
            next["comparison"],
            json!({
                "source":"csv","description":"Medio","date":"2026-03-02","signed_amount":-0.20
            })
        );
        let data = json!({"category":1});
        csv::row_action(&mut db, 2, "force", data.as_object().unwrap()).unwrap();
        db.execute_batch("UPDATE ledger_importrow SET fingerprint=(SELECT fingerprint FROM ledger_transaction LIMIT 1) WHERE id=1;").unwrap();
        let latest = &rows(&db)[1];
        assert_eq!(latest["comparison"]["source"], "ledger");
        assert_eq!(latest["comparison"]["description"], "Medio");
        db.execute_batch("UPDATE ledger_transaction SET archived=1;")
            .unwrap();
        assert!(rows(&db)[1]["comparison"].is_null());
    }

    #[test]
    fn a_legacy_digest_finds_the_recorded_purchase_before_a_pending_copy() {
        let (_dir, mut db) = csv_ledger();
        let data = json!({"category":1});
        csv::row_action(&mut db, 1, "confirm", data.as_object().unwrap()).unwrap();
        let canonical = backend_rust::transaction_fingerprint::transaction_fingerprint(
            1,
            "2026-03-03",
            "Fin",
            10,
            "expense",
        );
        db.execute_batch(
            "UPDATE ledger_transaction SET fingerprint=printf('%064d',1);
            UPDATE ledger_importrow SET date='2026-03-03', description='Fin', amount=0.1
            WHERE id IN (2,3);",
        )
        .unwrap();
        let compare = |db: &Connection| {
            csv::rows(db, 1, "pending", 1, true).unwrap()["results"][1]["comparison"].clone()
        };
        assert_eq!(
            compare(&db),
            json!({"source":"ledger","date":"2026-03-03","description":"Fin","signed_amount":-0.1})
        );
        db.execute(
            "UPDATE ledger_importrow SET fingerprint=?1 WHERE id=3",
            [&canonical],
        )
        .unwrap();
        assert_eq!(compare(&db)["source"], "ledger");
        db.execute_batch("UPDATE ledger_transaction SET archived=1;")
            .unwrap();
        assert_eq!(compare(&db)["source"], "csv");
        db.execute_batch(
            "UPDATE ledger_importrow SET fingerprint=printf('%064d',id) WHERE id IN (2,3);",
        )
        .unwrap();
        assert_eq!(compare(&db)["source"], "csv");
        db.execute_batch("UPDATE ledger_importrow SET status='skipped' WHERE id=3;")
            .unwrap();
        let own = &csv::rows(&db, 1, "pending", 1, true).unwrap()["results"][0];
        assert_eq!(own["possible_duplicate"], false);
        assert!(own["comparison"].is_null());
    }

    #[test]
    fn indistinguishable_bank_rows_wait_for_a_manual_decision_even_on_retry() {
        let (_dir, mut db) = bank_ledger();
        db.execute_batch(
            "INSERT INTO ledger_category(id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
             VALUES (1,'Comida','expense','#ccc','food',1,0,1,0);
             UPDATE ledger_banktransaction SET bank_account_id=1, remote_id='fallback:'||id,
                 amount=2.80, kind='expense', description='Café', booking_date='2026-03-01',
                 category_id=1, fingerprint='same', possible_transfer=0;"
        ).unwrap();
        let input = json!({"action":"import_safe","rows":[1,2]});
        for _ in 0..2 {
            let result = bank::bulk_action(&mut db, input.as_object().unwrap()).unwrap();
            assert_eq!(result["removed"], json!([]));
            assert_eq!(result["failed"], json!([1, 2]));
            assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 0);
        }
        for _ in 0..2 {
            bank::apply(&mut db, 1, "force", &Default::default()).unwrap();
            bank::apply(&mut db, 2, "skip", &Default::default()).unwrap();
        }
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_transaction WHERE amount=2.80"
            ),
            1
        );
    }

    #[test]
    fn empty_digests_are_matched_by_content_before_single_and_safe_confirmation() {
        let (_dir, mut db) = csv_ledger();
        let data = json!({"category":1});
        csv::row_action(&mut db, 1, "confirm", data.as_object().unwrap()).unwrap();
        db.execute_batch(
            "UPDATE ledger_transaction SET fingerprint='', source='manual';
             UPDATE ledger_importrow SET fingerprint='';
             UPDATE ledger_importrow SET date='2026-03-03', description='Fin', amount=0.1 WHERE id=2;",
        ).unwrap();
        let page = csv::rows(&db, 1, "pending", 1, true).unwrap();
        assert_eq!(page["results"][0]["possible_duplicate"], false);
        assert_eq!(page["results"][1]["comparison"]["source"], "ledger");
        assert_eq!(page["results"][1]["review"]["can_select"], false);
        assert!(matches!(
            csv::row_action(&mut db, 2, "confirm", data.as_object().unwrap()),
            Err(Error::Invalid(_))
        ));
        assert_eq!(
            csv::confirm_safe_batch(&mut db, 1, None).unwrap()["removed"],
            json!([3])
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_transaction WHERE description='Fin'"
            ),
            1
        );
    }

    #[test]
    fn empty_digests_only_match_pending_rows_with_the_same_content_and_account() {
        let (_dir, db) = bank_ledger();
        db.execute_batch(
            "UPDATE ledger_banktransaction SET fingerprint='';
             INSERT INTO ledger_importbatch(id,filename,status,created_at,account_id)
               VALUES (1,'uno.csv','review','2026-03-01',1);
             INSERT INTO ledger_importrow
               (id,row_number,date,description,amount,kind,fingerprint,possible_duplicate,status,batch_id)
               VALUES (1,1,'2026-03-01','Salida',3.13,'expense','',0,'pending',1);"
        ).unwrap();
        let rows = csv::rows(&db, 1, "pending", 1, true).unwrap();
        assert_eq!(rows["results"][0]["comparison"]["source"], "bank");
        let bank = bank::collection(&db, true).unwrap();
        assert_eq!(bank["rows"][1]["comparison"]["source"], "csv");
        assert_eq!(bank["rows"][0]["possible_duplicate"], false);
        db.execute("UPDATE ledger_importbatch SET account_id=2", [])
            .unwrap();
        assert_eq!(
            bank::collection(&db, true).unwrap()["rows"][1]["possible_duplicate"],
            false
        );
    }

    #[test]
    fn unlinked_batch_deletion_is_atomic_with_foreign_keys_enabled() {
        let (_dir, mut db) = csv_ledger();
        db.execute_batch(
            "PRAGMA foreign_keys=ON;
             UPDATE ledger_importrow SET status='skipped' WHERE id=1;
             CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON ledger_importbatch
             BEGIN SELECT RAISE(ABORT, 'batch'); END;",
        )
        .unwrap();
        assert!(matches!(
            csv::delete_batch(&mut db, 1),
            Err(Error::Storage(_))
        ));
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_importrow WHERE batch_id=1"
            ),
            3
        );
        db.execute_batch("DROP TRIGGER fail_delete;").unwrap();
        csv::delete_batch(&mut db, 1).unwrap();
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_importrow WHERE batch_id=1"
            ),
            0
        );
        assert_eq!(
            count(&db, "SELECT COUNT(*) FROM ledger_importbatch WHERE id=1"),
            0
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_importrow WHERE batch_id=2"
            ),
            1
        );
    }

    #[test]
    fn csv_retries_cannot_change_processed_rows_or_create_categories() {
        let (_dir, mut db) = csv_ledger();
        let data = json!({"category":1});
        let first = csv::row_action(&mut db, 1, "confirm", data.as_object().unwrap()).unwrap();
        let stale = json!({"new_category":"Otra"});
        for action in ["confirm", "force", "skip"] {
            assert_eq!(
                csv::row_action(&mut db, 1, action, stale.as_object().unwrap()).unwrap(),
                first
            );
        }
        assert!(matches!(
            csv::row_action(&mut db, 1, "category", stale.as_object().unwrap()),
            Err(Error::Conflict(_))
        ));
        assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_category"), 1);
        assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 1);
        assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_importrow r JOIN ledger_transaction t
                                ON t.id=r.transaction_id WHERE r.id=1 AND r.category_id=1 AND t.category_id=1"), 1);
    }

    #[test]
    fn csv_invalid_calendar_dates_cannot_create_movements() {
        let (_dir, mut db) = csv_ledger();
        for date in ["bad", "2026-02-29", "2026-13-15", "2026-0é-01"] {
            db.execute("UPDATE ledger_importrow SET date=?1 WHERE id=2", [date])
                .unwrap();
            assert!(
                matches!(
                    csv::row_action(&mut db, 2, "force", &Default::default()),
                    Err(Error::Invalid(_))
                ),
                "{date}"
            );
            assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 0);
        }
    }

    #[test]
    fn forcing_a_duplicate_never_waives_the_booking_contract() {
        let assert_invalid_bank_entry = |db: &mut Connection| {
            assert!(matches!(
                bank::apply(db, 1, "force", &Default::default()),
                Err(Error::Transfer {
                    code: "transfer_entry_invalid",
                    ..
                })
            ));
        };
        for duplicate in [false, true] {
            let (_dir, mut bank_db) = bank_ledger();
            let (_dir2, mut csv_db) = csv_ledger();
            if duplicate {
                bank_db.execute_batch("UPDATE ledger_banktransaction SET possible_duplicate=1,possible_transfer=0 WHERE id=1").unwrap();
                csv_db
                    .execute_batch("UPDATE ledger_importrow SET possible_duplicate=1 WHERE id=1")
                    .unwrap();
            }
            for value in ["0", "-0.01", "1000000000000"] {
                bank_db
                    .execute(
                        "UPDATE ledger_banktransaction SET amount=?1 WHERE id=1",
                        [value],
                    )
                    .unwrap();
                csv_db
                    .execute("UPDATE ledger_importrow SET amount=?1 WHERE id=1", [value])
                    .unwrap();
                assert_invalid_bank_entry(&mut bank_db);
                let csv_result = csv::row_action(&mut csv_db, 1, "force", &Default::default());
                assert!(matches!(csv_result, Err(Error::Invalid(message))
                    if message == "La fila 3 tiene un importe fuera del rango permitido."));
            }
            bank_db
                .execute_batch(
                    "UPDATE ledger_banktransaction SET amount=2.80,currency='USD' WHERE id=1",
                )
                .unwrap();
            assert_invalid_bank_entry(&mut bank_db);
            bank_db.execute_batch("UPDATE ledger_banktransaction SET currency='EUR',booking_date='2026-02-29' WHERE id=1").unwrap();
            assert_invalid_bank_entry(&mut bank_db);
            for (db, table) in [
                (&bank_db, "ledger_banktransaction"),
                (&csv_db, "ledger_importrow"),
            ] {
                assert_eq!(count(db, "SELECT COUNT(*) FROM ledger_transaction"), 0);
                assert_eq!(
                    count(
                        db,
                        &format!("SELECT COUNT(*) FROM {table} WHERE id=1 AND status='pending'")
                    ),
                    1
                );
            }
            bank_db
                .execute_batch(
                    "UPDATE ledger_banktransaction SET booking_date='2026-03-01' WHERE id=1",
                )
                .unwrap();
            csv_db
                .execute_batch("UPDATE ledger_importrow SET amount=2.80 WHERE id=1")
                .unwrap();
            bank::apply(&mut bank_db, 1, "force", &Default::default()).unwrap();
            csv::row_action(&mut csv_db, 1, "force", &Default::default()).unwrap();
            for db in [&bank_db, &csv_db] {
                assert_eq!(
                    count(
                        db,
                        "SELECT COUNT(*) FROM ledger_transaction WHERE amount=2.80"
                    ),
                    1
                );
            }
        }
    }

    #[test]
    fn ignored_booking_insert_cannot_claim_an_unrelated_movement() {
        for bank_source in [false, true] {
            let (_dir, mut db) = if bank_source {
                bank_ledger()
            } else {
                csv_ledger()
            };
            db.execute_batch(
                "INSERT INTO ledger_transaction
                 (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,account_id,allocation_revision)
                 VALUES('expense',77,'2026-03-01','Other','','manual','',0,'2026-03-01','2026-03-01',2,0);
                 CREATE TEMP TRIGGER stop_insert BEFORE INSERT ON ledger_transaction
                 BEGIN SELECT RAISE(IGNORE); END;",
            ).unwrap();
            let confirm = |db: &mut Connection| {
                if bank_source {
                    bank::apply(db, 1, "force", &Default::default())
                } else {
                    csv::row_action(db, 1, "force", &Default::default())
                }
            };
            assert!(
                matches!(confirm(&mut db), Err(Error::Storage(_))),
                "bank={bank_source}"
            );
            db.execute_batch("DROP TRIGGER stop_insert;").unwrap();
            confirm(&mut db).unwrap();
            confirm(&mut db).unwrap();
            assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 2);
            assert_eq!(
                count(
                    &db,
                    "SELECT COUNT(*) FROM ledger_transaction WHERE account_id=1"
                ),
                1
            );
        }
    }

    #[test]
    fn skipped_csv_confirmation_rolls_back_the_batch_before_replay() {
        let (_dir, mut db) = csv_ledger();
        for statement in [
            "UPDATE OF status ON ledger_importrow WHEN OLD.id=2",
            "UPDATE OF status ON ledger_importbatch",
        ] {
            db.execute_batch(&format!(
                "CREATE TEMP TRIGGER skip_save BEFORE {statement}
                BEGIN SELECT RAISE(IGNORE); END;"
            ))
            .unwrap();
            assert!(matches!(
                csv::confirm_safe_batch(&mut db, 1, None),
                Err(Error::Storage(_))
            ));
            assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 0);
            assert_eq!(
                count(
                    &db,
                    "SELECT COUNT(*) FROM ledger_importrow WHERE status='pending'"
                ),
                4
            );
            db.execute_batch("DROP TRIGGER skip_save;").unwrap();
        }
        for expected in [3, 0] {
            assert_eq!(
                csv::confirm_safe_batch(&mut db, 1, None).unwrap()["imported"],
                expected
            );
        }
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(DISTINCT transaction_id) FROM ledger_importrow WHERE batch_id=1"
            ),
            3
        );
    }

    #[test]
    fn ambiguous_csv_paths_survive_reload_force_rules_and_safe_import_until_chosen() {
        let (dir, mut db) = ledger();
        ledger_sqlite_migrations::drop_native_indexes(&mut db).unwrap();
        db.execute_batch("INSERT INTO ledger_importprofile
            (name, delimiter, date_format, date_column, description_column, amount_column, category_column, subcategory_column)
            VALUES ('CSV', ';', '%Y-%m-%d', 'date', 'description', 'amount', 'category', 'subcategory');
            INSERT INTO ledger_category(id,name,parent_id,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite) VALUES
            (1,'Comida',NULL,'expense','#bbb','',1,0,1,0),
            (2,'COMIDA',NULL,'expense','#bbb','',1,0,2,0),
            (3,'Óptica',NULL,'expense','#bbb','',1,0,3,0),
            (4,'Sol',3,'expense','#bbb','',1,0,4,0),
            (5,'SOL',3,'expense','#bbb','',1,0,5,0),
            (6,'óptica',NULL,'expense','#bbb','',0,0,6,0),
            (7,'Comida',NULL,'income','#bbb','',1,0,7,0),
            (8,'Pan',1,'expense','#bbb','',1,0,8,0);").unwrap();
        ledger_sqlite_migrations::migrate(&mut db).unwrap();
        let profile = csv_import::load_profile(&db, 1).unwrap();
        let upload = |db: &mut Connection| {
            csv_import::parse_csv_upload(
                db,
                1,
                &profile,
                "comidas.csv",
                "date;description;amount;category;subcategory\n\
             2026-03-01;Cuota A;-15;Comida;\n\
             2026-03-02;Cuota B;-10;o\u{301}ptica;\n\
             2026-03-03;C;-11;óptica;sol\n\
             2026-03-04;D;10;comida;\n\
             2026-03-05;E;-15;Comida;Pan\n"
                    .as_bytes(),
            )
            .unwrap()
        };
        let first = upload(&mut db);
        assert_eq!(
            first.rows.iter().map(|r| r.category_id).collect::<Vec<_>>(),
            [None, Some(3), None, Some(7), None]
        );
        assert_eq!(count(&db, "SELECT count(*) FROM ledger_category"), 8);
        drop(db);
        let mut db = cents_storage::open(dir.path().join("review.sqlite3")).unwrap();
        ledger_sqlite_migrations::migrate(&mut db).unwrap();
        use crate::server::categories::rules;
        let rule=br#"{"description":"Cuota","match_mode":"starts_with","kind":"expense","category":4,"active":true}"#;
        let id = rules::save(&db, rule, None).unwrap()["rule"]["id"]
            .as_i64()
            .unwrap();
        assert_eq!(
            rules::preview(&db, id, b"").unwrap()["result"]["csv_rows"],
            1
        );
        let list = csv::rows(&db, first.id, "pending", 1, true).unwrap();
        assert_eq!(list["results"][0]["category_rule_matches"], json!([]));
        assert_eq!(list["results"][0]["review"]["can_select"], false);
        assert_eq!(list["results"][0]["review"]["requires_category"], true);
        assert_eq!(list["results"][1]["category_rule_matches"][0]["id"], id);
        backend_rust::restore::verify(&db).unwrap();
        db.execute_batch(
            "SAVEPOINT inconsistent;UPDATE ledger_importrow SET status='skipped' WHERE id=1;",
        )
        .unwrap();
        assert!(
            backend_rust::restore::verify(&db)
                .unwrap_err()
                .contains("CSV")
        );
        db.execute_batch("ROLLBACK TO inconsistent;RELEASE inconsistent;")
            .unwrap();
        assert_eq!(
            list["results"][0]["category_choice"],
            json!({"parent":"Comida","child":"","ids":[1,2]})
        );
        assert_eq!(list["results"][2]["category_choice"]["ids"], json!([4, 5]));
        assert_eq!(
            list["results"][4]["category_choice"],
            json!({"parent":"Comida","child":"Pan","ids":[8,1,2]})
        );
        assert!(list["results"][0]["category_suggestion"].is_null());
        let safe = csv::confirm_safe_batch(&mut db, first.id, None).unwrap();
        assert_eq!(safe["removed"], json!([2, 4]));
        assert_eq!(safe["message"], "2 filas importadas.");
        assert_eq!(count(&db, "SELECT count(*) FROM ledger_transaction"), 2);
        for payload in [
            json!({}),
            json!({"category":null}),
            json!({"new_category":"comida"}),
            json!({"category":7}),
        ] {
            assert!(csv::row_action(&mut db, 1, "force", payload.as_object().unwrap()).is_err());
        }
        let bulk = json!({"action":"force","rows":[1,3],"categories":{"3":5}});
        let result = csv::bulk_action(&mut db, first.id, bulk.as_object().unwrap()).unwrap();
        assert_eq!(result["removed"], json!([3]));
        assert_eq!(result["failed"], json!([1]));
        csv::row_action(
            &mut db,
            1,
            "category",
            json!({"category":2}).as_object().unwrap(),
        )
        .unwrap();
        csv::row_action(&mut db, 1, "confirm", &Default::default()).unwrap();
        csv::row_action(&mut db, 5, "skip", &Default::default()).unwrap();
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM ledger_transaction WHERE (description='Cuota A' AND category_id=2) OR (description='C' AND category_id=5)"
            ),
            2
        );
        let again = upload(&mut db);
        assert_eq!(again.rows[0].category_id, None);
        assert_eq!(
            count(&db, "SELECT count(*) FROM cents_csv_category_choice"),
            3
        );
        assert!(ledger_sqlite_migrations::drop_native_indexes(&mut db).is_err());
        csv::delete_batch(&mut db, again.id).unwrap();
        assert_eq!(
            count(&db, "SELECT count(*) FROM cents_csv_category_choice"),
            0
        );
        ledger_sqlite_migrations::drop_native_indexes(&mut db).unwrap();
    }

    #[test]
    fn csv_reupload_requires_review_and_unwritten_rows_cannot_disappear() {
        let (_dir, mut db) = ledger();
        db.execute_batch("INSERT INTO ledger_importprofile
            (name, delimiter, date_format, date_column, description_column, amount_column, category_column, subcategory_column)
            VALUES ('CSV', ';', '%Y-%m-%d', 'date', 'description', 'amount', 'category', 'subcategory');").unwrap();
        let profile = csv_import::load_profile(&db, 1).unwrap();
        let upload = |db: &mut Connection| {
            csv_import::parse_csv_upload(db,1,&profile,"cafes.csv",
            "date;description;amount;category\n2026-03-01;Café;-2,80;Bar\n2026-03-01;Café;-2,80;Bar\n".as_bytes())
        };
        for table in ["ledger_importbatch", "ledger_category", "ledger_importrow"] {
            db.execute_batch(&format!(
                "CREATE TEMP TRIGGER skip_insert BEFORE INSERT ON {table}
                BEGIN SELECT RAISE(IGNORE); END;"
            ))
            .unwrap();
            assert!(
                matches!(upload(&mut db), Err(csv_import::ImportError::Database(_))),
                "{table}"
            );
            assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_importbatch"), 0);
            assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_category"), 0);
            db.execute_batch("DROP TRIGGER skip_insert;").unwrap();
        }
        let first = upload(&mut db).unwrap();
        let second = upload(&mut db).unwrap();
        for batch in [&first, &second] {
            assert_eq!(
                csv::confirm_safe_batch(&mut db, batch.id, None).unwrap()["imported"],
                0
            );
        }
        for id in [2, 1, 1, 2] {
            csv::row_action(&mut db, id, "force", &Default::default()).unwrap();
        }
        assert_eq!(
            csv::confirm_safe_batch(&mut db, second.id, None).unwrap()["imported"],
            0
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_transaction WHERE kind='expense' AND amount=2.80"
            ),
            2
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_importrow WHERE status='pending' AND transaction_id IS NULL"
            ),
            2
        );
    }

    #[test]
    fn ignored_bank_writes_stop_bulk_processing() {
        for action in ["skip", "force"] {
            let (_dir, mut db) = bank_ledger();
            db.execute_batch(
                "CREATE TEMP TRIGGER stop_write BEFORE UPDATE OF status ON ledger_banktransaction
                              BEGIN SELECT RAISE(IGNORE); END;",
            )
            .unwrap();
            let input = json!({"action":action,"rows":[1,2]});
            assert!(
                matches!(
                    bank::bulk_action(&mut db, input.as_object().unwrap()),
                    Err(Error::Storage(_))
                ),
                "{action}"
            );
            assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 0);
            assert_eq!(
                count(
                    &db,
                    "SELECT COUNT(*) FROM ledger_banktransaction WHERE status='pending'"
                ),
                2
            );
            db.execute_batch("DROP TRIGGER stop_write").unwrap();
            bank::bulk_action(&mut db, input.as_object().unwrap()).unwrap();
            assert_eq!(
                count(
                    &db,
                    "SELECT COUNT(*) FROM ledger_banktransaction WHERE status='pending'"
                ),
                0
            );
        }
    }

    #[test]
    fn bank_retry_keeps_the_row_committed_before_a_storage_failure() {
        let (_dir, mut db) = bank_ledger();
        db.execute_batch(
            "CREATE TEMP TRIGGER stop_second BEFORE UPDATE OF status ON ledger_banktransaction
                          WHEN EXISTS(SELECT 1 FROM ledger_banktransaction WHERE status='imported')
                          BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
        let input = json!({"action":"force","rows":[1,2]});
        let apply = |db: &mut Connection| bank::bulk_action(db, input.as_object().unwrap());
        assert!(matches!(apply(&mut db), Err(Error::Storage(_))));
        assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 1);
        db.execute_batch("DROP TRIGGER stop_second").unwrap();
        apply(&mut db).unwrap();
        assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 2);
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(DISTINCT transaction_id) FROM ledger_banktransaction WHERE status='imported'"
            ),
            2
        );
    }

    #[test]
    fn ignored_csv_restore_rolls_back_earlier_rows_of_the_batch() {
        let (_dir, mut db) = csv_ledger();
        csv::row_action(&mut db, 1, "force", &Default::default()).unwrap();
        backend_rust::transaction_services::reopen_imported_transaction(&mut db, 1).unwrap();
        db.execute_batch(
            "CREATE TEMP TRIGGER stop_restore BEFORE UPDATE OF archived ON ledger_transaction
                          BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
        // The reopened transaction is row 3 in source order.
        let input = json!({"action":"force","rows":[1,2,3]});
        assert!(matches!(
            csv::bulk_action(&mut db, 1, input.as_object().unwrap()),
            Err(Error::Storage(_))
        ));
        assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 1);
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_transaction WHERE archived=1"
            ),
            1
        );
        db.execute_batch("DROP TRIGGER stop_restore").unwrap();
        let reply = csv::bulk_action(&mut db, 1, input.as_object().unwrap()).unwrap();
        assert_eq!(reply["removed"], json!([3, 2, 1]));
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_transaction WHERE archived=0"
            ),
            3
        );
    }

    #[test]
    fn csv_storage_failure_is_not_missing_input_or_an_individual_rejection() {
        let (_dir, mut db) = csv_ledger();
        db.execute_batch(
            "CREATE TEMP TRIGGER fail_row BEFORE UPDATE ON ledger_importrow
             WHEN OLD.id = 2 AND NEW.status='imported' BEGIN SELECT RAISE(ABORT, 'row'); END;",
        )
        .unwrap();
        assert!(matches!(
            csv::confirm_safe_batch(&mut db, 1, None),
            Err(Error::Storage(_))
        ));
        assert!(matches!(
            csv::row_action(&mut db, 2, "confirm", &Default::default()),
            Err(Error::Storage(_))
        ));
        let input = json!({"action":"confirm", "rows":[1,2,4,3,2,99],"categories":{"2":1,"3":1}});
        assert!(matches!(
            csv::bulk_action(&mut db, 1, input.as_object().unwrap()),
            Err(Error::Storage(_))
        ));
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_importrow WHERE category_id IS NOT NULL"
            ),
            0
        );
        assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 0);
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_importrow WHERE status='pending'"
            ),
            4
        );
        assert!(matches!(
            csv::rows(&db, 99, "", 1, false),
            Err(Error::Missing(_))
        ));
        db.execute_batch("ALTER TABLE ledger_importbatch RENAME TO missing_test_batch;")
            .unwrap();
        assert!(matches!(
            csv::rows(&db, 1, "", 1, false),
            Err(Error::Storage(_))
        ));
        assert!(matches!(
            csv::delete_batch(&mut db, 1),
            Err(Error::Storage(_))
        ));
    }

    #[test]
    fn csv_manual_bulk_keeps_successes_in_source_order_and_reverts_rejected_categories() {
        let (_dir, mut db) = csv_ledger();
        db.execute_batch("UPDATE ledger_importrow SET possible_duplicate=1 WHERE id=2;")
            .unwrap();
        let input = json!({"action":"confirm", "rows":[1,2,4,3,2,99],"categories":{"2":1,"3":1}});
        let result = csv::bulk_action(&mut db, 1, input.as_object().unwrap()).unwrap();
        assert_eq!(result["removed"], json!([3, 1]));
        assert_eq!(result["failed"], json!([2]));
        assert_eq!(count(&db, "SELECT COUNT(*) FROM ledger_transaction"), 2);
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_importrow WHERE status='pending' AND id IN (2,4)"
            ),
            2
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_importrow WHERE category_id=1 AND id=3"
            ),
            1
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_importrow WHERE category_id IS NOT NULL AND id=2"
            ),
            0
        );
        db.execute_batch("UPDATE ledger_importrow SET possible_duplicate=0 WHERE id=2;")
            .unwrap();
        assert_eq!(
            csv::confirm_safe_batch(&mut db, 1, None).unwrap()["removed"],
            json!([2])
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM ledger_importbatch WHERE id=1 AND status='completed'"
            ),
            1
        );
        assert!(matches!(
            csv::delete_batch(&mut db, 1),
            Err(Error::Invalid(_))
        ));
    }
}
