//! Compare a corrected posting with the same final ledger recorded directly.
use crate::native;
use backend_rust::{
    planning::liquidity::forecast,
    transaction_api::{create_transaction_json, edit_transaction},
    transaction_services::archive_transaction,
};
use chrono::{Datelike, Duration, NaiveDate};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::path::Path;

fn fixture(due: NaiveDate, frequency: &str) -> Connection {
    let c = native::database();
    c.execute_batch("INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
        VALUES(1,'Daily','checking',100,1,'#eee','2021-01-01'),(2,'Second','checking',100,1,'#222','2021-01-01');
        INSERT INTO ledger_category(id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
        VALUES(1,'Costs','expense','#ccc','home',1,0,1,0),(2,'Pay','income','#aaa','home',1,0,2,0);").unwrap();
    c.execute("INSERT INTO ledger_recurringrule (id,name,kind,amount,frequency,day_of_month,start_date,end_date,active,notes,account_id,category_id)
         VALUES (1,'Monthly','expense',30,?1,?2,?3,NULL,1,'',1,1)",
         params![frequency, due.day(),due.to_string()]).unwrap();
    c
}

fn monthly_payment(date: NaiveDate) -> Value {
    json!({"account":1,"kind":"expense","amount":"30.00",
           "date":date.to_string(),"category":1,"description":"Monthly"})
}

fn post(c: &mut Connection, data: &Value) -> i64 {
    let r = create_transaction_json(c, data, Path::new("."), None).unwrap();
    assert_eq!(r.status, 201, "{}", r.body);
    r.body["transaction"]["id"].as_i64().unwrap()
}

fn projected(c: &mut Connection, due: NaiveDate) -> i64 {
    let start = due - Duration::days(7);
    let end = due + Duration::days(7);
    let fields = [
        ("account", "1".into()),
        ("date_from", start.to_string()),
        ("date_to", end.to_string()),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), Some(v)));
    let view = forecast(c, fields, start.and_hms_opt(12, 0, 0).unwrap().and_utc()).unwrap();
    assert_eq!(view["status"], "known");
    let last = &view["daily_series"].as_array().unwrap().last().unwrap()["closing_balance"];
    let result = last.as_f64().unwrap() as i64;
    assert_eq!(result as f64, last.as_f64().unwrap());
    result
}

#[test]
fn a_skipped_or_repeated_hour_only_matches_the_payment_once() {
    use backend_rust::ledger::calendar::{madrid_date, save_ledger_zone, use_ledger_zone};
    use backend_rust::recurrence_schedule::generate_recurring_occurrences;

    // Auckland skips 02:00 or repeats 02:30 while UTC is still on the previous date.
    for (date, first, retry) in [
        ("2026-09-27", "2026-09-26T13:59:59Z", "2026-09-26T14:00:00Z"),
        ("2026-04-05", "2026-04-04T13:30:00Z", "2026-04-04T14:30:00Z"),
    ] {
        let due = date.parse().unwrap();
        let mut db = fixture(due, "monthly");
        save_ledger_zone(&db, chrono_tz::Pacific::Auckland).unwrap();
        use_ledger_zone(&db).unwrap();
        native::movement(&db, 1, "expense", "30.00", date, Some(1), "Monthly");
        let prepare = |db: &mut Connection, instant: &str| {
            let day = madrid_date(instant.parse().unwrap());
            assert_eq!(day, due);
            generate_recurring_occurrences(db, day, day).unwrap()
        };
        assert_eq!(prepare(&mut db, first), 1);
        let changes = db.total_changes();
        assert_eq!(prepare(&mut db, retry), 0);
        assert_eq!(db.total_changes(), changes);
        let matched: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM ledger_recurringoccurrence o
                 JOIN ledger_transaction t ON t.recurring_occurrence_id=o.id
                 WHERE o.status='confirmed' AND o.due_date=?1 AND t.date=?1",
                [date],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(matched, 1);
    }
}

#[test]
#[ignore = "extended ledger verification"]
fn extended_recurring_history_equivalence() {
    let mut controls = [0u32; 6];
    let mut locked = 0;
    for raw in [
        "2024-02-29",
        "2025-02-28",
        "2026-03-31",
        "2026-04-30",
        "2026-12-31",
        "2027-01-01",
    ] {
        let due: NaiveDate = raw.parse().unwrap();
        for offset in -7..=7 {
            let when = due + Duration::days(offset);
            let start = monthly_payment(when);
            for (i, key) in ["kind", "account", "date", "amount", "notes", "archive"]
                .into_iter()
                .enumerate()
            {
                let mut changed = start.clone();
                let expected = match key {
                    "kind" => {
                        changed["kind"] = json!("income");
                        changed["category"] = json!(2);
                        100
                    }
                    "account" => {
                        changed["account"] = json!(2);
                        70
                    }
                    "date" => {
                        changed["date"] = json!((due - Duration::days(40)).to_string());
                        40
                    }
                    "amount" => {
                        changed["amount"] = json!("31.00");
                        39
                    }
                    "notes" => {
                        changed["notes"] = json!("receipt");
                        70
                    }
                    "archive" => 70,
                    _ => unreachable!(),
                };
                let mut direct = fixture(due, "monthly");
                if key != "archive" {
                    post(&mut direct, &changed);
                }
                let correct = projected(&mut direct, due);
                assert_eq!(correct, expected, "control {key} {raw} {offset}");
                controls[i] += 1;
                let mut edited = fixture(due, "monthly");
                let id = post(&mut edited, &start);
                if key == "archive" {
                    archive_transaction(&mut edited, id).unwrap();
                } else {
                    let r =
                        edit_transaction(&mut edited, id, Ok(&changed), None, Path::new("."), None)
                            .unwrap();
                    assert_eq!(r.status, 200, "{}", r.body);
                    assert_eq!(r.body["occurrence_reopened"] == true, i < 4);
                }
                if matches!(key, "archive" | "notes") {
                    let saved: (bool, Option<i64>, String, i64, String) = edited
                        .query_row(
                            "SELECT t.archived, t.recurring_occurrence_id, t.notes, o.id, o.status
                         FROM ledger_transaction t CROSS JOIN ledger_recurringoccurrence o
                         WHERE t.id=?1 AND o.rule_id=1 AND o.due_date=?2",
                            params![id, due.to_string()],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                        )
                        .unwrap();
                    let (archived, link, notes, occurrence, status) = saved;
                    if key == "archive" {
                        assert!(archived);
                        assert_eq!(link, None);
                        assert_eq!(status, "pending");
                    } else {
                        assert!(!archived);
                        assert_eq!(notes, "receipt");
                        assert_eq!(link, Some(occurrence));
                        assert_eq!(status, "confirmed");
                    }
                }
                let actual = projected(&mut edited, due);
                assert_eq!(actual, correct, "{raw} offset={offset} field={key}");
                if i < 4 {
                    let mut annual = fixture(due, "yearly");
                    let id = post(&mut annual, &start);
                    let response =
                        edit_transaction(&mut annual, id, Ok(&changed), None, Path::new("."), None)
                            .unwrap();
                    assert_eq!(response.status, 409);
                    assert_eq!(response.body["code"], "annual_reserve_payment_locked");
                    locked += 1;
                }
            }
        }
    }
    assert_eq!(controls, [90; 6]);
    assert_eq!(locked, 360);
}

#[test]
fn edit_keeps_seven_days_and_reopens_once_at_eight_even_on_a_retry() {
    let due: NaiveDate = "2024-02-29".parse().unwrap();
    let mut db = fixture(due, "monthly");
    let id = post(&mut db, &monthly_payment(due));
    for offset in [-7, 7, -8] {
        let list = backend_rust::transaction_queries::transaction_list_get_with_preference(
            &db,
            "",
            Some(r#"include="actions""#),
        );
        let data = json!({"idempotency_key":format!("00000000-0000-4000-8000-{:012}",offset+8),
            "expected_revision":list.body["results"][0]["edit_revision"],
            "date":(due+Duration::days(offset)).to_string()});
        let send = |db: &mut Connection| {
            edit_transaction(db, id, Ok(&data), None, Path::new("."), Some(1))
        };
        if offset == -8 {
            db.execute_batch(
                "CREATE TRIGGER missed_reopen BEFORE UPDATE OF status ON ledger_recurringoccurrence
                 BEGIN SELECT RAISE(IGNORE); END;",
            )
            .unwrap();
            assert!(send(&mut db).is_err());
            assert_eq!(projected(&mut db, due), 70);
            db.execute_batch(
                "DROP TRIGGER missed_reopen;
                 CREATE TRIGGER lost_reopen AFTER UPDATE OF status ON ledger_recurringoccurrence
                 WHEN NEW.status='pending' BEGIN
                   UPDATE ledger_recurringoccurrence SET status='confirmed' WHERE id=NEW.id;
                 END;",
            )
            .unwrap();
            assert!(send(&mut db).is_err());
            assert_eq!(projected(&mut db, due), 70);
            db.execute_batch("DROP TRIGGER lost_reopen").unwrap();
        }
        let saved = send(&mut db).unwrap();
        assert_eq!(saved.status, 200, "{}", saved.body);
        assert_eq!(saved.body["occurrence_reopened"] == true, offset == -8);
        assert_eq!(send(&mut db).unwrap().body, saved.body);
        let pending: bool = db
            .query_row(
                "SELECT status='pending' FROM ledger_recurringoccurrence WHERE due_date=?1",
                [due.to_string()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(pending, offset == -8);
    }
}

#[test]
fn historical_edits_respect_a_rule_change_and_unconfirmed_legacy_links() {
    let due: NaiveDate = "2026-01-15".parse().unwrap();
    for state in ["confirmed", "pending", "skipped"] {
        let mut db = fixture(due, "monthly");
        let id = post(&mut db, &monthly_payment(due));
        if state == "confirmed" {
            // Moving future debits to a different account must not move this payment.
            db.execute(
                "UPDATE ledger_recurringrule SET account_id=2 WHERE id=1",
                [],
            )
            .unwrap();
        } else {
            db.execute("UPDATE ledger_recurringoccurrence SET status=?1", [state])
                .unwrap();
        }
        let edit = json!({"date":"2026-01-16"});
        let response =
            edit_transaction(&mut db, id, Ok(&edit), None, Path::new("."), None).unwrap();
        assert_eq!(response.status, 200);
        assert_ne!(response.body["occurrence_reopened"], true);
        let saved: (String, i64, String) = db
            .query_row(
                "SELECT o.status, t.account_id, t.date FROM ledger_transaction t
             JOIN ledger_recurringoccurrence o ON o.id=t.recurring_occurrence_id WHERE t.id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(saved, (state.to_string(), 1, "2026-01-16".to_string()));
        if state == "confirmed" {
            let fields = [
                ("account", "2"),
                ("date_from", "2026-02-10"),
                ("date_to", "2026-02-28"),
            ]
            .into_iter()
            .map(|(k, v)| (k.to_owned(), Some(v.to_owned())));
            let projection =
                forecast(&mut db, fields, "2026-02-10T12:00:00Z".parse().unwrap()).unwrap();
            assert_eq!(projection["status"], "known");
            assert_eq!(
                projection["daily_series"]
                    .as_array()
                    .unwrap()
                    .last()
                    .unwrap()["closing_balance"],
                70.0
            );
        }
    }
}

#[test]
fn all_history_flags_old_incompatible_links_without_rewriting_them() {
    use backend_rust::audit_finances::{AuditOptions, audit};
    let due: NaiveDate = "2026-03-20".parse().unwrap();
    let mut db = fixture(due, "monthly");
    let id = post(&mut db, &monthly_payment(due));
    let check = |db: &mut Connection| {
        audit(
            db,
            AuditOptions {
                all_history: true,
                fail_on_drift: true,
            },
            due,
        )
        .unwrap()
    };
    assert_eq!(check(&mut db).recurring_links_to_review, 0);
    db.execute("UPDATE ledger_transaction SET amount=31 WHERE id=?1", [id])
        .unwrap();
    let before = db.total_changes();
    let report = check(&mut db);
    assert_eq!(report.recurring_links_to_review, 1);
    assert_eq!(report.drift_count(), 0);
    assert_eq!(db.total_changes(), before);
    db.execute("UPDATE ledger_transaction SET amount=30 WHERE id=?1", [id])
        .unwrap();
    db.execute("UPDATE ledger_recurringoccurrence SET status='skipped'", [])
        .unwrap();
    assert_eq!(check(&mut db).recurring_links_to_review, 1);
}
