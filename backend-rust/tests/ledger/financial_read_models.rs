use crate::native;
use backend_rust::{financial_read_models, ledger};

use rusqlite::Connection;
use serde_json::{Value, json};

fn aggregate_rows(connection: &Connection) -> Vec<Value> {
    let mut statement = connection.prepare(
        "SELECT month,basis,printf('%.2f',income),printf('%.2f',gross_expense),
                printf('%.2f',refunds_applied),printf('%.2f',extra_income),payload,dirty,dirty_version
         FROM ledger_monthlyfinancialaggregate ORDER BY month,basis",
    ).unwrap();
    statement
        .query_map([], |row| {
            let payload: String = row.get(6)?;
            Ok(json!([
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                serde_json::from_str::<Value>(&payload).unwrap(),
                row.get::<_, bool>(7)?,
                row.get::<_, i64>(8)?
            ]))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
}

#[test]
fn date_parser_accepts_iso_weeks_and_unicode_decimal_dates_only_in_supported_forms() {
    use ledger::balances::{DjangoDateError, parse_django_date};
    for (input, expected) in [
        ("2026-W23", "2026-06-01"),
        ("2026W23", "2026-06-01"),
        ("2020-W53", "2020-12-28"),
        ("2026-W53", "2026-12-28"),
        ("0001-W01", "0001-01-01"),
        ("2020-W53-7", "2021-01-03"),
        ("٢٠٢٦-٠٦-٠١", "2026-06-01"),
        ("2026-٦-١", "2026-06-01"),
        ("२०२६-०६-०१", "2026-06-01"),
        ("２０２６-０６-０１", "2026-06-01"),
        ("𝟐𝟎𝟐𝟔-𝟎𝟔-𝟎𝟏", "2026-06-01"),
    ] {
        assert_eq!(
            parse_django_date(input),
            Ok(Some(expected.into())),
            "{input}"
        );
    }
    for input in [
        "2025-W53",
        "9999-W52-6",
        "0000-W01",
        "9999-W53",
        "2026W1é",
        "2026-Wé",
        "٢٠٢٦٠٦٠١",
        "٢٠٢٦-W23",
        "2026-W٢٣",
        "2026-²-01",
    ] {
        assert_eq!(parse_django_date(input), Ok(None), "{input}");
    }
    for input in ["٢٠٢٥-٠٢-٣١", "٠٠٠٠-١-١"] {
        assert_eq!(
            parse_django_date(input),
            Err(DjangoDateError::ImpossibleDate),
            "{input}"
        );
    }
    assert!(financial_read_models::month_start("2026-é-01").is_err());
}

#[test]
fn dirty_worker_batches_and_version_conflicts_match_contract() {
    let mut db = native::database();
    assert_eq!(
        financial_read_models::month_start("2025-02-14").unwrap(),
        "2025-02-01"
    );
    for (month, basis, version) in [
        ("2025-01-01", "analytics", 3),
        ("2025-01-01", "all", 4),
        ("2025-02-01", "analytics", 5),
        ("2025-02-01", "all", 6),
        ("2025-04-01", "analytics", 7),
    ] {
        native::aggregate(&db, month, basis, true, version);
    }
    assert_eq!(
        financial_read_models::recompute_monthly_financial_aggregates(&mut db, None, None, None)
            .unwrap(),
        (0, 0)
    );
    assert!(
        financial_read_models::read_model_analysis(&db, "2025-01-01", "2025-01-31", "analytics")
            .unwrap()
            .is_none()
    );
    assert_eq!(
        financial_read_models::rebuild_dirty_financial_aggregates(&mut db, 3, None, None).unwrap(),
        json!({"batches":2,"months":3,"rebuilt":5,"conflicts":0})
    );
    db.execute(
        "UPDATE ledger_monthlyfinancialaggregate SET dirty=1,dirty_version=dirty_version+1
         WHERE month='2025-01-01' AND basis='analytics'",
        [],
    )
    .unwrap();
    let stale = std::collections::HashMap::from([(("2025-01-01".into(), "analytics".into()), 3)]);
    assert_eq!(
        financial_read_models::recompute_monthly_financial_aggregates(
            &mut db,
            Some("2025-01-01"),
            Some("2025-01-31"),
            Some(&stale)
        )
        .unwrap(),
        (0, 1)
    );
    let dirty = native::aggregate_state(&db)
        .into_iter()
        .filter(|(_, _, dirty, _)| *dirty)
        .collect::<Vec<_>>();
    assert_eq!(dirty, [("2025-01-01".into(), "analytics".into(), true, 4)]);
    assert_eq!(
        financial_read_models::rebuild_dirty_financial_aggregates(&mut db, 1, None, None).unwrap(),
        json!({"batches":1,"months":1,"rebuilt":1,"conflicts":0})
    );
}

#[test]
fn failed_second_month_row_rolls_back_the_whole_rebuild() {
    let mut db = native::database();
    db.execute_batch(
        "INSERT INTO ledger_monthlyfinancialaggregate
           (month,basis,income,gross_expense,refunds_applied,extra_income,payload,dirty,dirty_version)
         VALUES ('2025-01-01','analytics',1,2,3,4,'{}',1,1),
                ('2025-01-01','all',5,6,7,8,'{}',1,2);
         CREATE TRIGGER reject_all BEFORE INSERT ON ledger_monthlyfinancialaggregate
         WHEN NEW.basis='all' BEGIN SELECT RAISE(ABORT,'rollback probe'); END;",
    )
    .unwrap();
    let before = aggregate_rows(&db);
    let error = financial_read_models::recompute_monthly_financial_aggregates(
        &mut db,
        Some("2025-01-01"),
        Some("2025-01-31"),
        None,
    )
    .unwrap_err();
    assert!(error.to_string().contains("rollback probe"), "{error}");
    assert_eq!(aggregate_rows(&db), before);
}

#[test]
fn aggregate_field_overflow_does_not_change_existing_clean_rows() {
    let mut db = native::database();
    native::account(&db, 1, "Checking", "checking");
    native::category(&db, 1, "salary", "income", "#123456", false);
    native::category(&db, 2, "private", "income", "#654321", true);
    for (id, description) in [(1, "Included"), (2, "Private")] {
        native::movement(
            &db,
            id,
            "income",
            "600000000000.00",
            "2025-01-01",
            Some(id),
            description,
        );
    }
    db.execute_batch(
        r#"INSERT INTO ledger_monthlyfinancialaggregate
             (month,basis,income,gross_expense,refunds_applied,extra_income,payload,dirty,dirty_version,calculated_at)
           VALUES ('2025-01-01','analytics','999999999999.99',0,0,0,'{"legacy":"analytics"}',0,41,'legacy'),
                  ('2025-01-01','all','999999999999.99',0,0,0,'{"legacy":"all"}',0,42,'legacy');"#,
    )
    .unwrap();
    let error = financial_read_models::recompute_monthly_financial_aggregates(
        &mut db,
        Some("2025-01-01"),
        Some("2025-01-31"),
        None,
    )
    .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("income exceeds Django DecimalField range")
    );
    assert!(
        error.to_string().contains("(all)"),
        "analytics must remain within range before the all-basis sum overflows: {error}"
    );
    let rows = db
        .prepare(
            "SELECT basis,CAST(income AS TEXT),payload,dirty,dirty_version,calculated_at
             FROM ledger_monthlyfinancialaggregate ORDER BY basis",
        )
        .unwrap()
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, bool>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, String>(5)?,
            ))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(
        rows,
        vec![
            (
                "all".into(),
                "999999999999.99".into(),
                r#"{"legacy":"all"}"#.into(),
                false,
                42,
                "legacy".into()
            ),
            (
                "analytics".into(),
                "999999999999.99".into(),
                r#"{"legacy":"analytics"}"#.into(),
                false,
                41,
                "legacy".into()
            )
        ]
    );
}

#[test]
fn legacy_totals_are_not_served_and_only_stale_rows_are_queued_at_startup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ledger.sqlite3");
    let mut db = native::copy_to_file(&native::report_categories(), &path);
    native::movement(&db, 1, "expense", "10.00", "2025-01-02", Some(2), "Shoes");
    native::refund(&db, 2, "6.00", "2025-02-02", Some(3), 1);
    native::refund(&db, 3, "6.00", "2025-03-02", Some(3), 1);
    let (from, to) = ("2025-03-01", "2025-03-31");
    financial_read_models::recompute_monthly_financial_aggregates(
        &mut db,
        Some(from),
        Some(to),
        None,
    )
    .unwrap();
    // Simulate an older, clean row persisted with March-only refund history.
    db.execute(
        r#"UPDATE ledger_monthlyfinancialaggregate SET payload='{"days":{}}',
                 extra_income=0, income=0, dirty_version=15 WHERE basis='all'"#,
        [],
    )
    .unwrap();
    let read = |basis| financial_read_models::read_model_analysis(&db, from, to, basis).unwrap();
    assert!(read("all").is_none());
    assert_eq!(read("analytics").unwrap()["summary"]["income"], "2.00");
    for _ in 0..2 {
        let run = std::process::Command::new(env!("CARGO_BIN_EXE_backend-rust"))
            .args(["rebuild_financial_read_model", "--invalidate-legacy"])
            .env("DATABASE_PATH", &path)
            .env_remove("CENTS_KEY_FILE")
            .output()
            .unwrap();
        assert!(run.status.success(), "{run:?}");
        assert_eq!(
            native::aggregate_state(&db),
            [
                (from.into(), "all".into(), true, 16),
                (from.into(), "analytics".into(), false, 0)
            ]
        );
    }
    let rebuilt =
        financial_read_models::rebuild_dirty_financial_aggregates(&mut db, 1, None, None).unwrap();
    assert_eq!(rebuilt["rebuilt"], 1);
    let fresh = financial_read_models::read_model_analysis(&db, from, to, "all")
        .unwrap()
        .unwrap();
    assert_eq!(fresh["summary"]["income"], "2.00");
    assert_eq!(fresh["extra_income"], "2.00");
}
