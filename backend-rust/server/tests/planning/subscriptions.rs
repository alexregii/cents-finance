use super::{ledger, today};
use backend_rust::{planning, subscriptions};
use rusqlite::{Connection, params};
use serde_json::{Value, json};

fn charges(db: &Connection) {
    db.execute_batch(
        "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<7)
         INSERT INTO ledger_transaction
             (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,
              account_id,category_id,allocation_revision)
         SELECT 'expense',0.10+(i%2)*0.01,printf('2026-%02d-%02d',1+i/2,5+i%2),
                'Vídeo mensual','','manual','',0,'2026-01-01','2026-01-01',1,1,0 FROM n;",
    )
    .unwrap();
}

fn candidates(db: &Connection) -> Vec<Value> {
    let mut plan = planning::month(db, "2026-06-01".parse().unwrap(), today()).unwrap();
    let Value::Array(candidates) = plan["subscription_candidates"].take() else {
        panic!("missing subscription candidates")
    };
    candidates
}

fn overview(db: &Connection) -> Vec<subscriptions::PendingSubscription> {
    subscriptions::pending_subscriptions(db, today()).unwrap()
}

fn decision(db: &Connection) -> Value {
    let candidate = &candidates(db)[0];
    json!({
        "action":"dismiss", "account_id":candidate["account"]["id"],
        "expected_revision":candidate["review_revision"],
        "normalized_description":candidate["normalized_description"],
        "evidence_signature":candidate["evidence_signature"],
    })
}

fn acceptance(db: &Connection) -> Value {
    let mut payload = decision(db);
    payload["action"] = json!("accept");
    payload["next_review_date"] = json!("2026-07-14");
    payload["monthly_periodicity_confirmed"] = json!(true);
    payload["confirmed_annual_cost"] = json!("١٤٤.٠٢٥");
    payload
}

fn dismiss(db: &mut Connection) {
    let payload = decision(db);
    let (created, decision) = subscriptions::review(db, &payload, today()).unwrap();
    assert!(created);
    assert_eq!(decision["review"]["revision"], 1);
    let (created, retry) = subscriptions::review(db, &payload, today()).unwrap();
    assert!(!created);
    assert_eq!(retry["idempotent"], true);
    assert_eq!(retry["review"], decision["review"]);
}

fn stored_monthly_amount(db: &Connection) -> String {
    db.query_row(
        "SELECT CAST(reviewed_monthly_amount AS TEXT) FROM ledger_subscriptionreview",
        [],
        |row| row.get(0),
    )
    .unwrap()
}

fn stored_reviews(db: &Connection) -> Vec<Vec<rusqlite::types::Value>> {
    let mut query = db
        .prepare("SELECT * FROM ledger_subscriptionreview ORDER BY id")
        .unwrap();
    let columns = query.column_count();
    query
        .query_map([], |row| (0..columns).map(|i| row.get(i)).collect())
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

#[test]
fn decisions_replay_exactly_and_conflicts_leave_the_original_row_intact() {
    use subscriptions::ReviewError::Conflict;
    let (dir, mut db) = ledger();
    charges(&db);
    let mut second = Connection::open(dir.path().join("planning.sqlite3")).unwrap();
    let accept = acceptance(&db);
    let mut reject = decision(&second);
    let (created, accepted) = subscriptions::review(&mut db, &accept, today()).unwrap();
    assert!(created);
    assert_eq!(accepted["idempotent"], false);
    let review = &accepted["review"];
    assert_eq!(review["revision"], 1);
    assert_eq!(review["status"], "accepted");
    assert_eq!(review["next_review_date"], "2026-07-14");
    assert_eq!(review["monthly_periodicity_confirmed"], true);
    assert_eq!(review["confirmed_annual_cost"], 144.02);
    let saved = stored_reviews(&second);
    assert_eq!(saved.len(), 1);
    let timestamp: String = second.query_row(
        "SELECT reviewed_at FROM ledger_subscriptionreview WHERE revision=1 AND status='accepted'
         AND reviewed_monthly_amount=0.105 AND reviewed_months_seen=4 AND confirmed_annual_cost=144.02",
        [], |row| row.get(0),
    ).unwrap();
    assert_eq!(
        backend_rust::ledger::timestamp_utc(&timestamp),
        backend_rust::ledger::timestamp_utc(review["reviewed_at"].as_str().unwrap())
    );
    let changes = second.total_changes();
    assert!(matches!(
        subscriptions::review(&mut second, &reject, today()),
        Err(Conflict("review_changed", _))
    ));
    db.execute(
        "UPDATE ledger_transaction SET description='VÍDEO mensual' WHERE id=8",
        [],
    )
    .unwrap();
    reject["expected_revision"] = json!(1);
    assert!(matches!(
        subscriptions::review(&mut second, &reject, today()),
        Err(Conflict("stale_evidence", _))
    ));
    let (created, retry) = subscriptions::review(&mut second, &accept, today()).unwrap();
    assert!(!created);
    assert_eq!(retry["idempotent"], true);
    assert_eq!(&retry["review"], review);
    assert_eq!(second.total_changes(), changes);
    assert_eq!(stored_reviews(&db), saved);

    let reject = decision(&db);
    let (created, changed) = subscriptions::review(&mut second, &reject, today()).unwrap();
    assert!(!created);
    assert_eq!(changed["idempotent"], false);
    assert_eq!(changed["review"]["revision"], 2);
    assert_eq!(
        changed["review"].get("next_review_date"),
        Some(&Value::Null)
    );
    assert_eq!(
        changed["review"].get("confirmed_annual_cost"),
        Some(&Value::Null)
    );
    assert_eq!(changed["review"]["monthly_periodicity_confirmed"], false);
    let updated = stored_reviews(&db);
    assert_eq!(updated.len(), 1);
    assert_eq!(updated[0][0], saved[0][0]);
    assert!(matches!(
        subscriptions::review(&mut db, &accept, today()),
        Err(Conflict("review_changed", _))
    ));
    let (_, retry) = subscriptions::review(&mut db, &reject, today()).unwrap();
    assert_eq!(retry["idempotent"], true);
    assert_eq!(retry["review"], changed["review"]);
    assert_eq!(stored_reviews(&second), updated);
}

#[test]
fn review_reserves_the_writer_before_deciding_and_keeps_the_callers_busy_policy() {
    use rusqlite::{ErrorCode, TransactionBehavior};
    let (dir, mut db) = ledger();
    charges(&db);
    let accept = acceptance(&db);
    subscriptions::review(&mut db, &accept, today()).unwrap();
    let saved = stored_reviews(&db);
    db.busy_timeout(std::time::Duration::ZERO).unwrap();
    let mut second = Connection::open(dir.path().join("planning.sqlite3")).unwrap();
    let lock = second
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .unwrap();
    assert!(matches!(
        subscriptions::review(&mut db, &accept, today()),
        Err(subscriptions::ReviewError::Storage(error))
            if error.sqlite_error_code() == Some(ErrorCode::DatabaseBusy)
    ));
    lock.rollback().unwrap();
    assert_eq!(
        db.query_row("PRAGMA busy_timeout", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        0
    );
    let (_, retry) = subscriptions::review(&mut db, &accept, today()).unwrap();
    assert_eq!(retry["idempotent"], true);
    assert_eq!(stored_reviews(&second), saved);
}

#[test]
fn review_rolls_back_skipped_rejected_or_changed_inserts_and_updates() {
    let (_dir, mut db) = ledger();
    charges(&db);
    for operation in ["INSERT", "UPDATE"] {
        let payload = acceptance(&db);
        let before = stored_reviews(&db);
        let changes = [
            "id=id+10",
            "account_id=2",
            "normalized_description='changed'",
            "status='dismissed'",
            "revision=99",
            "evidence_signature='changed'",
            "reviewed_monthly_amount=0.105001",
            "reviewed_months_seen=5",
            "next_review_date=NULL",
            "monthly_periodicity_confirmed=2",
            "confirmed_annual_cost=144.0201",
            "reviewed_at='2025-01-01 10:00:00'",
            "updated_at='2025-01-01 10:00:00'",
        ];
        let faults = [
            ("BEFORE", "SELECT RAISE(IGNORE)".to_owned()),
            ("BEFORE", "SELECT RAISE(ABORT,'storage failure')".to_owned()),
            (
                "AFTER",
                "DELETE FROM ledger_subscriptionreview WHERE id=NEW.id".to_owned(),
            ),
        ];
        for (when, fault) in faults.into_iter().chain(changes.map(|change| {
            (
                "AFTER",
                format!("UPDATE ledger_subscriptionreview SET {change} WHERE id=NEW.id"),
            )
        })) {
            db.execute_batch(&format!(
                "CREATE TEMP TRIGGER fail_review {when} {operation} ON ledger_subscriptionreview
                 BEGIN
                     UPDATE ledger_account SET opening_balance=0 WHERE id=1;
                     {fault};
                 END;"
            ))
            .unwrap();
            let result = subscriptions::review(&mut db, &payload, today());
            let Err(subscriptions::ReviewError::Storage(error)) = result else {
                panic!("{operation}: {fault} returned {result:?}");
            };
            if when == "AFTER" {
                // Ensure the trigger actually ran and the readback caught its change.
                assert!(
                    matches!(
                        error,
                        rusqlite::Error::QueryReturnedNoRows | rusqlite::Error::InvalidQuery
                    ),
                    "{operation}: {fault} failed early with {error:?}"
                );
            } else if fault.contains("IGNORE") {
                assert!(matches!(error, rusqlite::Error::StatementChangedRows(0)));
            } else {
                assert_eq!(
                    error.sqlite_error_code(),
                    Some(rusqlite::ErrorCode::ConstraintViolation)
                );
            }
            assert!(db.is_autocommit());
            assert_eq!(stored_reviews(&db), before, "{operation}: {fault}");
            let opening: i64 = db
                .query_row(
                    "SELECT opening_balance FROM ledger_account WHERE id=1",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(opening, 100, "{operation}: {fault}");
            db.execute_batch("DROP TRIGGER fail_review").unwrap();
        }
        if operation == "INSERT" {
            dismiss(&mut db);
        }
    }
}

#[test]
fn a_deferred_constraint_at_commit_is_a_storage_error_and_rolls_back() {
    let (_dir, mut db) = ledger();
    charges(&db);
    let payload = decision(&db);
    db.execute_batch(
        "PRAGMA foreign_keys=ON;
         CREATE TABLE deferred_account (
            account_id INTEGER REFERENCES ledger_account(id) DEFERRABLE INITIALLY DEFERRED
         );
         CREATE TEMP TRIGGER fail_commit AFTER INSERT ON ledger_subscriptionreview
         BEGIN
            INSERT INTO deferred_account VALUES(999);
         END;",
    )
    .unwrap();
    assert!(matches!(
        subscriptions::review(&mut db, &payload, today()),
        Err(subscriptions::ReviewError::Storage(error))
            if error.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation)
    ));
    assert!(db.is_autocommit());
    assert!(stored_reviews(&db).is_empty());
    db.execute_batch("DROP TRIGGER fail_commit").unwrap();
    let (created, _) = subscriptions::review(&mut db, &payload, today()).unwrap();
    assert!(created);
}

#[test]
fn reviewing_a_single_concept_does_not_decode_unrelated_amounts() {
    let (_dir, mut db) = ledger();
    charges(&db);
    let payload = acceptance(&db);
    db.execute_batch(
        "INSERT INTO ledger_transaction
            (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,
             account_id,category_id,allocation_revision)
         VALUES ('expense','bad','2026-03-05','Vídeo mensual','','manual','',0,'2026-03-01','2026-03-01',2,1,0),
                ('expense','bad','2026-03-05','Otra compra','','manual','',0,'2026-03-01','2026-03-01',1,1,0);",
    ).unwrap();
    let (created, _) = subscriptions::review(&mut db, &payload, today()).unwrap();
    assert!(created);
    let saved = stored_reviews(&db);
    db.execute("UPDATE ledger_transaction SET amount='bad' WHERE id=1", [])
        .unwrap();
    let mut reject = payload;
    reject["expected_revision"] = json!(1);
    reject["action"] = json!("dismiss");
    assert!(matches!(
        subscriptions::review(&mut db, &reject, today()),
        Err(subscriptions::ReviewError::Storage(_))
    ));
    assert_eq!(stored_reviews(&db), saved);
}

#[test]
fn subscription_threshold_uses_the_persisted_half_cent_in_both_views() {
    let (_dir, mut db) = ledger();
    charges(&db);
    dismiss(&mut db);
    assert_eq!(stored_monthly_amount(&db), "0.105");
    db.execute_batch(
        "INSERT INTO ledger_transaction
             (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,
              account_id,category_id,allocation_revision)
         VALUES ('expense',0.12,'2026-05-05','Vídeo mensual','','manual','',0,'2026-05-05',
                 '2026-05-05',1,1,0);",
    )
    .unwrap();
    assert_eq!(candidates(&db)[0]["review_status"], "dismissed");
    assert!(overview(&db).is_empty());
    db.execute(
        "UPDATE ledger_transaction SET amount=0.13 WHERE date='2026-05-05'",
        [],
    )
    .unwrap();
    assert_eq!(candidates(&db)[0]["review_reason"], "material_change");
    assert_eq!(overview(&db).len(), 1);
}

#[test]
fn plan_rounds_the_prefill_but_both_views_annualize_the_exact_median() {
    let (_dir, db) = ledger();
    charges(&db);
    let plan = &candidates(&db)[0];
    let overview = &overview(&db)[0];
    assert_eq!(
        plan["evidence_signature"],
        "d08042152b8475cc3c6374e0cd271a359e043f5d84037de4e56f83e945c1aec1"
    );
    assert_eq!(plan["median_amount"], 0.10);
    assert_eq!(plan["recurring_rule_input"]["amount"], 0.10);
    assert_eq!(overview.median_quarters, 42);
    assert_eq!(plan["annual_cost"], 1.26);
    assert_eq!(
        backend_rust::ledger::money_json(overview.annual_cost),
        plan["annual_cost"]
    );
}

#[test]
fn each_view_reads_only_reviews_for_its_eligible_account_and_concept_pairs() {
    let (_dir, mut db) = ledger();
    charges(&db);
    dismiss(&mut db);
    db.execute_batch(
        "INSERT INTO ledger_transaction
            (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,
             account_id,category_id,allocation_revision)
         SELECT kind,amount,date,'Nube',notes,source,fingerprint,archived,created_at,updated_at,
                2,category_id,allocation_revision FROM ledger_transaction;
         INSERT INTO ledger_subscriptionreview
            (account_id,normalized_description,status,evidence_signature,reviewed_monthly_amount,
             reviewed_months_seen,monthly_periodicity_confirmed,reviewed_at,updated_at,revision)
         VALUES (1,'nube','dismissed','','bad',4,0,'bad','bad',1),
                (2,'vídeo mensual','dismissed','','bad',4,0,'bad','bad',1);
         INSERT INTO ledger_categoryrule
            (description,normalized_description,kind,active,created_at,updated_at,category_id,
             priority,match_mode,account_id,last_test_result,application_count)
         VALUES ('Nube','nube','expense',1,'2026-01-05','2026-01-05',1,100,'exact',1,'{}',0);",
    )
    .unwrap();
    assert_eq!(candidates(&db)[0]["review_status"], "dismissed");
    let pending = overview(&db);
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].account_id, 2);
    assert_eq!(pending[0].description, "Nube");

    db.execute("UPDATE ledger_account SET active=1 WHERE id=2", [])
        .unwrap();
    let plan = candidates(&db);
    assert_eq!(plan.len(), 2);
    assert_eq!(plan[0]["key"], "2:nube");
    assert_eq!(plan[0]["review_reason"], "new");
    assert_eq!(plan[0]["has_category_rule"], false);
    assert_eq!(plan[1]["key"], "1:vídeo mensual");
    assert_eq!(plan[1]["review_status"], "dismissed");
    db.execute("UPDATE ledger_categoryrule SET account_id=2", [])
        .unwrap();
    assert_eq!(candidates(&db)[0]["has_category_rule"], true);

    // Both views must still report a bad row when that exact pair is needed.
    db.execute(
        "UPDATE ledger_subscriptionreview SET normalized_description='nube' WHERE account_id=2",
        [],
    )
    .unwrap();
    assert!(subscriptions::pending_subscriptions(&db, today()).is_err());
    assert!(planning::month(&db, "2026-06-01".parse().unwrap(), today()).is_err());
    db.execute("UPDATE ledger_account SET active=0 WHERE id=2", [])
        .unwrap();
    assert_eq!(candidates(&db).len(), 1);
    assert!(subscriptions::pending_subscriptions(&db, today()).is_err());
}

#[test]
fn plan_requires_an_actionable_account_and_category_while_overview_keeps_the_pattern() {
    let (_dir, mut db) = ledger();
    charges(&db);
    let payload = decision(&db);
    assert_eq!(payload["account_id"], 1);
    let assert_unavailable = |db: &mut Connection| {
        assert!(candidates(db).is_empty());
        assert!(matches!(
            subscriptions::review(db, &payload, today()),
            Err(subscriptions::ReviewError::Conflict("stale_evidence", _))
        ));
        assert!(stored_reviews(db).is_empty());
    };
    db.execute("UPDATE ledger_account SET active=0 WHERE id=1", [])
        .unwrap();
    assert_unavailable(&mut db);
    assert_eq!(overview(&db).len(), 1);
    db.execute_batch(
        "UPDATE ledger_account SET active=1 WHERE id=1;
         UPDATE ledger_category SET active=0 WHERE id=1;",
    )
    .unwrap();
    assert_unavailable(&mut db);
    assert_eq!(overview(&db).len(), 1);
    db.execute_batch(
        "UPDATE ledger_category SET active=1 WHERE id=1;
         INSERT INTO ledger_category
             (id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
         VALUES (2,'Otros','expense','#ddd','home',1,0,2,0);
         UPDATE ledger_transaction SET category_id=NULL,allocation_revision=1 WHERE id=8;
         INSERT INTO ledger_transactionallocation(transaction_id,amount,position,category_id)
         VALUES (8,0.05,0,1),(8,0.06,1,2);",
    )
    .unwrap();
    assert_unavailable(&mut db);
    let overview = overview(&db);
    assert_eq!(overview.len(), 1);
    assert_eq!(overview[0].category_id, None);
    assert_eq!(overview[0].latest.amount, 11);
}

#[test]
fn subscription_history_finds_all_five_charges_only_for_the_same_account_and_concept() {
    let (_dir, db) = ledger();
    db.execute_batch(
        "WITH charges(id, account, description) AS (VALUES
            (1,1,'Video  mensual'), (2,1,'Video mensual'), (3,1,'Video mensual'),
            (4,1,'Video mensual'), (5,1,'Video mensual'),
            (6,1,'Video mensual plus'), (7,2,'Video mensual'))
         INSERT INTO ledger_transaction
            (id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,
             updated_at,account_id,category_id,allocation_revision)
         SELECT id,'expense',10,printf('2026-%02d-05',min(id,5)),description,'','manual','',0,
                '2026-01-01','2026-01-01',account,1,0 FROM charges;",
    )
    .unwrap();
    let candidate = &candidates(&db)[0];
    assert_eq!(candidate["description"], "Video  mensual");
    assert_eq!(candidate["months_seen"], 5);
    // The transaction screen sends exact_description as description to the API.
    let route = candidate["movements_url"].as_str().unwrap();
    let query = route.strip_prefix("/?tab=transactions&").unwrap();
    assert!(query.contains("exact_description=video+mensual&"));
    let response = backend_rust::transaction_queries::transaction_list_get(
        &db,
        &query.replace("exact_description=", "description="),
    );
    assert_eq!(response.status, 200);
    assert_eq!(response.body["count"], 5);
    let ids = response.body["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_i64().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(ids, [5, 4, 3, 2, 1]);
    let literal = backend_rust::transaction_queries::transaction_list_get(
        &db,
        "account=1&description=Video+mensual&kind=expense&analytics=included",
    );
    assert_eq!(literal.body["count"], 4);
}

#[test]
fn subscription_review_due_date_is_validated_in_both_views() {
    let (_dir, mut db) = ledger();
    charges(&db);
    dismiss(&mut db);
    for (date, pending) in [
        ("2026-06-06", false),
        ("2026-06-05", true),
        ("2026-06-06 00:00:00", true),
        ("2026-06-31", true),
    ] {
        db.execute(
            "UPDATE ledger_subscriptionreview SET status='accepted',next_review_date=?1",
            [date],
        )
        .unwrap();
        assert_eq!(
            candidates(&db)[0]["review_reason"],
            if pending { "review_due" } else { "" },
            "{date}"
        );
        assert_eq!(overview(&db).len(), usize::from(pending), "{date}");
    }
}

#[test]
fn blank_concepts_never_create_unreviewable_candidates() {
    let (_dir, mut db) = ledger();
    charges(&db);
    db.execute("UPDATE ledger_transaction SET description='   '", [])
        .unwrap();
    assert!(candidates(&db).is_empty());
    assert!(overview(&db).is_empty());
    let payload = json!({
        "action":"dismiss", "account_id":1, "expected_revision":0,
        "normalized_description":"", "evidence_signature":"0".repeat(64),
    });
    assert!(matches!(
        subscriptions::review(&mut db, &payload, today()),
        Err(subscriptions::ReviewError::Invalid(
            "El concepto indicado no es válido."
        ))
    ));
}

#[test]
fn subscription_change_requires_strictly_more_than_fifteen_percent() {
    let (_dir, mut db) = ledger();
    charges(&db);
    dismiss(&mut db);
    for (reviewed, low, high, pending) in [
        ("0.10", "0.11", "0.12", false),
        ("0.10", "0.08", "0.09", false),
        ("0.10", "0.08", "0.08", true),
        ("0.10", "0.12", "0.12", true),
        ("0", "0.10", "0.10", true),
        ("NaN", "0.10", "0.10", true),
        // Historical reviews compare the absolute delta divided by the signed baseline.
        ("-10", "0.10", "0.10", false),
    ] {
        db.execute(
            "UPDATE ledger_subscriptionreview SET reviewed_monthly_amount=?1",
            [reviewed],
        )
        .unwrap();
        db.execute(
            "UPDATE ledger_transaction SET amount=CASE id WHEN 7 THEN ?1 ELSE ?2 END WHERE id>=7",
            params![low, high],
        )
        .unwrap();
        let candidate = &candidates(&db)[0];
        assert_eq!(
            candidate["review_reason"],
            if pending { "material_change" } else { "" },
            "{reviewed} {low} {high}"
        );
        assert_eq!(
            overview(&db).len(),
            usize::from(pending),
            "{reviewed} {low} {high}"
        );
    }
}

#[test]
fn plan_keeps_the_first_eight_pending_ties_and_overview_keeps_all() {
    let (_dir, mut db) = ledger();
    charges(&db);
    dismiss(&mut db);
    db.execute_batch(
        "WITH RECURSIVE names(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM names WHERE n<10)
         INSERT INTO ledger_transaction
            (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,
             account_id,category_id,allocation_revision)
         SELECT kind,amount,date,'Vídeo '||n,notes,source,fingerprint,archived,created_at,updated_at,
                account_id,category_id,allocation_revision
         FROM ledger_transaction CROSS JOIN names ORDER BY id,n;",
    ).unwrap();
    let plan = candidates(&db);
    assert_eq!(plan.len(), 8);
    for (index, item) in plan.iter().enumerate() {
        assert_eq!(item["description"], format!("Vídeo {}", index + 1));
        assert_eq!(item["review_reason"], "new");
        assert_eq!(item["median_amount"], 0.10);
    }
    let overview = overview(&db);
    assert_eq!(overview.len(), 10);
    assert_eq!(overview[0].median_quarters, 42);
}

#[test]
fn exceptional_month_keeps_quarter_cent_median_at_review() {
    let (_dir, mut db) = ledger();
    charges(&db);
    db.execute_batch(
        "UPDATE ledger_transaction SET amount=0.10 WHERE id IN (2,6);
         UPDATE ledger_transaction SET amount=0.50 WHERE id>=7;",
    )
    .unwrap();
    let candidate = &candidates(&db)[0];
    assert_eq!(candidate["exceptional_charge"], true);
    assert_eq!(candidate["annual_cost"], 1.23);
    assert_eq!(overview(&db)[0].median_quarters, 41);
    dismiss(&mut db);
    assert!(overview(&db).is_empty());
    assert_eq!(stored_monthly_amount(&db), "0.1025");
}

#[test]
fn rule_indicators_report_existing_identities_not_applicability() {
    let (_dir, db) = ledger();
    charges(&db);
    db.execute_batch(
        "INSERT INTO ledger_recurringrule
             (name,kind,amount,frequency,day_of_month,start_date,end_date,active,notes,account_id,category_id)
         VALUES ('Vídeo mensual','expense',10,'yearly',5,'2025-01-05','2026-01-05',1,'',1,1);
         INSERT INTO ledger_categoryrule
             (description,normalized_description,kind,active,created_at,updated_at,category_id,
              priority,match_mode,amount_min,amount_max,last_test_result,application_count)
         VALUES ('Vídeo mensual','vídeo mensual','expense',1,'2026-01-05','2026-01-05',1,
                 100,'contains',10,20,'{}',0);",
    ).unwrap();
    let candidate = &candidates(&db)[0];
    assert_eq!(candidate["has_recurring_rule"], true);
    assert_eq!(candidate["has_category_rule"], true);
    db.execute_batch(
        "UPDATE ledger_recurringrule SET account_id=2;
         UPDATE ledger_categoryrule SET active=0;",
    )
    .unwrap();
    let candidate = &candidates(&db)[0];
    assert_eq!(candidate["has_recurring_rule"], false);
    assert_eq!(candidate["has_category_rule"], false);
}

#[test]
fn calendar_distinguishes_a_confirmed_cost_even_when_it_matches_the_estimate() {
    let (_dir, mut db) = ledger();
    charges(&db);
    for (cost, confirmed) in [
        (Value::Null, false),
        (json!("1.26"), true),
        (Value::Null, false),
    ] {
        let mut accept = acceptance(&db);
        accept["confirmed_annual_cost"] = cost;
        subscriptions::review(&mut db, &accept, today()).unwrap();

        let plan = planning::month(&db, "2026-06-01".parse().unwrap(), today()).unwrap();
        let entry = &plan["calendar_subscriptions"][0];
        assert_eq!(entry["annual_cost"], 1.26);
        assert_eq!(entry["annual_cost_confirmed"], confirmed);
    }
}

#[test]
fn calendar_keeps_accepted_patterns_beyond_the_card_limit_and_respects_account_identity() {
    let (_dir, mut db) = ledger();
    charges(&db);
    db.execute_batch(
        "UPDATE ledger_transaction SET amount=CASE WHEN id=8 THEN 0.11 ELSE 0.10 END;
         INSERT INTO ledger_recurringrule
             (id,name,kind,amount,frequency,day_of_month,start_date,active,notes,account_id,category_id)
         VALUES (1,'VÍDEO   mensual','expense',0.10,'monthly',5,'2026-01-05',1,'',1,1),
                (2,'Vídeo mensual','expense',0.10,'monthly',5,'2026-01-05',1,'',2,1);"
    ).unwrap();
    let plan =
        |db: &Connection| planning::month(db, "2026-06-01".parse().unwrap(), today()).unwrap();
    assert_eq!(plan(&db)["calendar_subscriptions"], json!([]));
    let accept = acceptance(&db);
    subscriptions::review(&mut db, &accept, today()).unwrap();
    let changes = db.total_changes();
    let initial = plan(&db);
    let entry = &initial["calendar_subscriptions"][0];
    assert_eq!(entry["rule_ids"], json!([1]));
    assert_eq!(entry["transaction_ids"].as_array().unwrap().len(), 8);
    assert_eq!(entry["annual_cost"], 144.02);
    assert_eq!(entry["annual_cost_confirmed"], true);
    assert_eq!(entry["changed_id"], "8");
    assert_eq!(entry["previous_median"], 0.10);
    assert_eq!(db.total_changes(), changes);
    let reject = decision(&db);
    db.execute_batch(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<9)
         INSERT INTO ledger_transaction
             (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,
              account_id,category_id,allocation_revision)
         SELECT 'expense',1.25,date,'Servicio '||i,'','manual','',0,'2026-01-01','2026-01-01',1,1,0
         FROM n CROSS JOIN ledger_transaction WHERE id<=8;",
    )
    .unwrap();
    let result = plan(&db);
    assert_eq!(
        result["subscription_candidates"].as_array().unwrap().len(),
        8
    );
    assert_eq!(
        result["calendar_subscriptions"],
        initial["calendar_subscriptions"]
    );
    subscriptions::review(&mut db, &reject, today()).unwrap();
    assert_eq!(plan(&db)["calendar_subscriptions"], json!([]));
}
