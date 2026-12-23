use crate::native;

use backend_rust::ledger::{SqlCents, allocate_refunds, reporting};
use backend_rust::transaction_allocations::{
    TransactionAllocationError, normalize_allocation_payload, refund_extra_parts_in_basis,
    replace_transaction_allocations, transaction_allocation_parts,
};
use rusqlite::Connection;
use serde_json::{Value, json};

fn synthetic_db() -> Connection {
    let db = native::with_expense_categories();
    native::category(&db, 3, "Salary", "income", "#abcdef", false);
    native::category(&db, 4, "Excluded salary", "income", "#fedcba", true);
    native::movement(
        &db,
        100,
        "expense",
        "100.00",
        "2025-06-15",
        Some(1),
        "Purchase",
    );
    native::movement(
        &db,
        101,
        "expense",
        "10.00",
        "2025-06-15",
        Some(1),
        "Second purchase",
    );
    native::refund(&db, 102, "130.00", "2025-07-02", Some(3), 100);
    db
}

fn cents_parts(parts: &[backend_rust::ledger::AllocationPart]) -> Vec<Value> {
    parts
        .iter()
        .map(|part| json!([part.category_id, part.amount, part.position]))
        .collect()
}

fn migrated_snapshot(connection: &Connection) -> Value {
    let aggregates = native::aggregate_state(connection);
    let transactions = connection
        .prepare(
            "SELECT id,kind,CAST(amount AS TEXT),category_id,allocation_revision
                  FROM ledger_transaction WHERE id IN (100, 102) ORDER BY id",
        )
        .unwrap()
        .query_map([], |row| {
            Ok(json!([
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, SqlCents>(2)?.0,
                row.get::<_, Option<i64>>(3)?,
                row.get::<_, i64>(4)?
            ]))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let allocations = native::allocation_rows(connection);
    json!({"aggregates": aggregates, "transactions": transactions, "allocations": allocations})
}

fn split_purchase_and_retry(connection: &mut Connection, payload: &Value) {
    let timestamp = |db: &Connection| {
        db.query_row(
            "SELECT updated_at FROM ledger_transaction WHERE id=100",
            [],
            |row| row.get::<_, String>(0),
        )
        .unwrap()
    };
    let previous_timestamp = timestamp(connection);
    let (created, changed) =
        replace_transaction_allocations(connection, 100, payload, Some(0)).unwrap();
    assert!(changed);
    assert_eq!(created.allocation_revision, 1);
    let updated_at = timestamp(connection);
    assert!(!updated_at.is_empty());
    assert_ne!(updated_at, previous_timestamp);
    let saved = migrated_snapshot(connection);
    let (retry, retry_changed) =
        replace_transaction_allocations(connection, 100, payload, Some(0)).unwrap();
    assert!(!retry_changed);
    assert_eq!(retry.allocation_revision, 1);
    assert_eq!(migrated_snapshot(connection), saved);
    let conflict = replace_transaction_allocations(
        connection,
        100,
        &json!([{"category_id": 1, "amount": "50"}, {"category_id": 2, "amount": "50"}]),
        Some(0),
    );
    assert!(matches!(
        conflict,
        Err(TransactionAllocationError::Conflict)
    ));
    assert_eq!(migrated_snapshot(connection), saved);
    assert_eq!(timestamp(connection), updated_at);
}

fn rollback_second_allocation(connection: &mut Connection) -> Vec<Value> {
    connection
        .execute_batch(
            "CREATE TRIGGER fail_second_allocation BEFORE INSERT ON ledger_transactionallocation
         WHEN NEW.category_id = 2 BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END;",
        )
        .unwrap();
    let trigger_payload = json!([
        {"category_id": 1, "amount": "6.00"},
        {"category_id": 2, "amount": "4.00"}
    ]);
    let before = migrated_snapshot(connection);
    let error =
        replace_transaction_allocations(connection, 101, &trigger_payload, Some(0)).unwrap_err();
    assert!(
        error.to_string().contains("synthetic write failure"),
        "{error}"
    );
    assert_eq!(migrated_snapshot(connection), before);
    connection
        .execute_batch("DROP TRIGGER fail_second_allocation")
        .unwrap();
    let legacy_parts = transaction_allocation_parts(connection, 101).unwrap();
    assert_eq!(legacy_parts.len(), 1);
    assert_eq!(legacy_parts[0].category_id, Some(1));
    cents_parts(&legacy_parts)
}

fn refund_extra_by_basis(connection: &mut Connection) -> [i128; 3] {
    let refund_payload = json!([
        {"category_id": 3, "amount": "65.00"},
        {"category_id": 4, "amount": "65.00"}
    ]);
    replace_transaction_allocations(connection, 102, &refund_payload, Some(0)).unwrap();
    let rows = reporting::workbook(connection, Some(&[102]), &[100].into()).unwrap();
    let refund_allocation = allocate_refunds(&[rows[&102].linked_to(&rows[&100])])
        .unwrap()
        .remove(0);
    ["default", "excluded", "all"].map(|basis| {
        refund_extra_parts_in_basis(connection, &refund_allocation, basis)
            .unwrap()
            .iter()
            .map(|(_, amount)| amount)
            .sum::<i128>()
    })
}

#[test]
fn rejected_second_part_leaves_the_original_category_and_amount() {
    let mut db = synthetic_db();
    assert_eq!(rollback_second_allocation(&mut db), [json!([1, 1000, 0])]);
}

#[test]
fn split_retries_and_conflicts_do_not_invalidate_linked_months_twice() {
    let mut db = synthetic_db();
    for month in ["2025-06-01", "2025-07-01", "2025-08-01"] {
        for basis in ["analytics", "all"] {
            native::aggregate(&db, month, basis, false, 9);
        }
    }
    let payload = json!([{"category_id": 1, "amount": "60"}, {"category_id": 2, "amount": "40"}]);
    split_purchase_and_retry(&mut db, &payload);
    let state = migrated_snapshot(&db);
    assert_eq!(
        state["allocations"],
        json!([[100, 1, 6000, 0], [100, 2, 4000, 1]])
    );
    assert_eq!(
        state["transactions"],
        json!([
            [100, "expense", 10000, null, 1],
            [102, "income", 13000, 3, 0]
        ])
    );
    assert_eq!(
        state["aggregates"],
        json!([
            ["2025-06-01", "all", true, 10],
            ["2025-06-01", "analytics", true, 10],
            ["2025-07-01", "all", true, 10],
            ["2025-07-01", "analytics", true, 10],
            ["2025-08-01", "all", false, 9],
            ["2025-08-01", "analytics", false, 9]
        ])
    );
    assert_eq!(refund_extra_by_basis(&mut db), [1_500, 1_500, 3_000]);
}

fn allocation_validation_cases(db: &Connection) -> Value {
    assert_eq!(unicode_general_category::UNICODE_VERSION, (15, 0, 0));
    let valid = |payload: Value, total| {
        let parts = normalize_allocation_payload(db, &payload, "expense", total).unwrap();
        assert_eq!(parts.iter().map(|part| part.amount).sum::<i128>(), total);
        json!({"parts": cents_parts(&parts)})
    };
    let invalid = |payload: Value, kind: &str, total, expected: &str| {
        let error = normalize_allocation_payload(db, &payload, kind, total).unwrap_err();
        assert_eq!(error.to_string(), expected, "{payload}");
        json!({"error": error.to_string(), "type": "TransactionAllocationError"})
    };
    let mut results = json!({
        "long_trailing_zeros": valid(
            json!([{"category_id": 1, "amount": "1.230000000000000000000000000000000000000000000000"}]), 123
        ),
        "valid_decimal_forms": valid(
            json!([{"category_id": 1, "amount": 0.5}, {"category_id": null, "amount": "5e-1"}]), 100
        ),
        "underscore_form": valid(json!([{"category_id": 1, "amount": "1_000.00"}]), 100_000),
        "missing_precedes_wrong_kind": invalid(
            json!([{"category_id": 1, "amount": "1"}, {"category_id": 999, "amount": "1"}]),
            "income", 200, "Una categoría de partida ya no está disponible."
        )
    });
    for (name, amount, total) in [
        ("fullwidth_digits", "１２.３４", 1_234),
        ("arabic_indic_digits", "١٢.٣٤", 1_234),
        ("mathematical_digits", "𝟙.𝟡𝟡", 199),
        ("mixed_digit_blocks", "１٢.3٤", 1_234),
        ("underscore_before_fraction", "1._00", 100),
        ("underscore_in_exponent", "1e+_2", 10_000),
        ("unicode_exponent", "1e٢", 10_000),
        ("repeated_exponent_underscores", "1e__2", 10_000),
    ] {
        results[name] = valid(json!([{"category_id": null, "amount": amount}]), total);
    }
    let syntax = "El importe de una partida no es válido.";
    let precision = "Cada partida debe ser un importe positivo con hasta dos decimales.";
    for (name, amount, total, message) in [
        ("invalid_exponent", "1e+", 100, syntax),
        ("invalid_numeric_character", "².00", 200, syntax),
        ("signaling_nan", "sNaN", 100, precision),
        ("nonfinite_nan", "NaN", 100, precision),
        ("nonfinite_infinity", "Infinity", 100, precision),
        ("nonfinite_negative_infinity", "-Infinity", 100, precision),
    ] {
        results[name] = invalid(
            json!([{"category_id": null, "amount": amount}]),
            "expense",
            total,
            message,
        );
    }
    results
}

#[test]
fn allocation_validation_accepts_unicode_amounts_and_reports_missing_categories_first() {
    let results = allocation_validation_cases(&native::with_expense_categories());
    // Normalization leaves position at its default until the split is persisted.
    assert_eq!(
        results["valid_decimal_forms"]["parts"],
        json!([[1, 50, 0], [null, 50, 0]])
    );
}

#[test]
fn split_amounts_are_exact_and_have_distinct_syntax_and_precision_errors() {
    let connection = Connection::open_in_memory().unwrap();
    let part = |amount: &str, total: i128| {
        normalize_allocation_payload(
            &connection,
            &json!([{"category_id":null,"amount":amount}]),
            "income",
            total,
        )
    };
    for value in [
        "1",
        "1.0000",
        "1.000000000000000000000000000000000000000000000000000000000",
        " ٠١.٠٠ ",
        "١٠٠e-٢",
        "+1_0.0_0e-1",
    ] {
        assert_eq!(part(value, 100).unwrap()[0].amount, 100, "{value}");
    }
    for value in [
        ".", "", "1E-", "1e2e3", "1,23", "NaN23", "--2", "1. 0", "1+2", "2e--9", "2e+-1", "1.3.4",
    ] {
        assert_eq!(
            part(value, 100).unwrap_err().to_string(),
            "El importe de una partida no es válido.",
            "{value}"
        );
    }
    for value in [
        "1e-3",
        "0e30",
        "-0.01",
        "-1",
        "1.000000000000001",
        "300000000000.01001",
        "1e-9223372036854775808",
        "1e99999999999999999999999999",
        "NaN",
        "+sNaN",
        "-InfiNiTy",
    ] {
        assert_eq!(
            part(value, 100).unwrap_err().to_string(),
            "Cada partida debe ser un importe positivo con hasta dos decimales.",
            "{value}"
        );
    }
    let max = i128::MAX;
    let amount = format!("{max}e-2");
    assert_eq!(part(&amount, max).unwrap()[0].amount, max);
}

#[test]
fn decimal_entry_points_do_not_share_rounding_or_digit_limits() {
    use backend_rust::ledger::{AmountParseError, parse_form_amount};
    use backend_rust::ledger::{cents_from_sqlite_text, format_cents, quantize_django_cents};
    for amount in [i128::MIN, -100, -1, 0, 1, 100, i128::MAX] {
        assert_eq!(cents_from_sqlite_text(&format_cents(amount)), Ok(amount));
    }
    assert_eq!(
        cents_from_sqlite_text("300000000000.01001"),
        Ok(30_000_000_000_001)
    );
    assert_eq!(quantize_django_cents("1.005"), Ok(Some(100)));
    assert_eq!(quantize_django_cents("1.015"), Ok(Some(102)));
    assert!(matches!(
        parse_form_amount("1.005"),
        Err(AmountParseError::DecimalPlaces)
    ));
    assert!(matches!(
        parse_form_amount("1.000"),
        Err(AmountParseError::DecimalPlaces)
    ));
    assert!(matches!(
        parse_form_amount("-1234567890123"),
        Err(AmountParseError::WholeDigits)
    ));
    assert!(matches!(
        parse_form_amount("1e14"),
        Err(AmountParseError::Digits)
    ));
    assert!(matches!(
        parse_form_amount("0e40"),
        Err(AmountParseError::Digits)
    ));
    assert!(matches!(
        parse_form_amount("1e-9223372036854775808"),
        Err(AmountParseError::Digits)
    ));
    assert!(matches!(
        parse_form_amount("1_3"),
        Err(AmountParseError::Invalid)
    ));
    assert!(matches!(parse_form_amount("0.001e+1"), Ok(1)));
    assert!(matches!(parse_form_amount("1.0e3"), Ok(100_000)));
    assert!(matches!(parse_form_amount("+2.0"), Ok(200)));
}

#[test]
fn canonical_sqlite_decimal_reader_accepts_maximum_model_amounts() {
    assert_eq!(
        backend_rust::ledger::cents_from_sqlite_text("999999999999.99"),
        Ok(99_999_999_999_999)
    );
    assert_eq!(
        backend_rust::ledger::cents_from_sqlite_text("500000000000.01"),
        Ok(50_000_000_000_001)
    );
    let connection = Connection::open_in_memory().unwrap();
    connection
        .execute_batch(
            "CREATE TABLE amount(value DECIMAL); INSERT INTO amount VALUES ('499999999999.98');",
        )
        .unwrap();
    let raw: String = connection
        .query_row("SELECT CAST(value AS TEXT) FROM amount", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(raw, "499999999999.98");
    assert_eq!(
        backend_rust::ledger::cents_from_sqlite_text(&raw),
        Ok(49_999_999_999_998)
    );
    connection
        .execute_batch("DELETE FROM amount; INSERT INTO amount VALUES ('500000000000.01');")
        .unwrap();
    let raw: String = connection
        .query_row("SELECT CAST(value AS TEXT) FROM amount", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(
        backend_rust::ledger::cents_from_sqlite_text(&raw),
        Ok(50_000_000_000_001)
    );
    assert_eq!(
        backend_rust::ledger::cents_from_sqlite_text("1.00001"),
        Err(backend_rust::ledger::LedgerError::InvalidAmount)
    );
}

#[test]
fn nested_savepoint_does_not_commit_or_escape_outer_rollback() {
    let mut connection = synthetic_db();
    connection.execute_batch("BEGIN IMMEDIATE").unwrap();
    let payload = json!([{"category_id": 2, "amount": "100.00"}]);
    let (_, changed) =
        replace_transaction_allocations(&mut connection, 100, &payload, Some(0)).unwrap();
    assert!(changed);
    connection.execute_batch("ROLLBACK").unwrap();
    let revision: i64 = connection
        .query_row(
            "SELECT allocation_revision FROM ledger_transaction WHERE id = 100",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM ledger_transactionallocation WHERE transaction_id = 100",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!((revision, count), (0, 0));
}

#[test]
fn release_failure_rolls_back_the_savepoint_and_leaves_connection_usable() {
    let mut connection = synthetic_db();
    connection
        .execute_batch(
            "PRAGMA foreign_keys = ON;
         CREATE TABLE deferred_probe (id INTEGER PRIMARY KEY, category_id INTEGER,
             FOREIGN KEY(category_id) REFERENCES ledger_category(id) DEFERRABLE INITIALLY DEFERRED);
         CREATE TRIGGER inject_deferred_failure AFTER UPDATE ON ledger_transaction
             WHEN NEW.id = 100 BEGIN INSERT INTO deferred_probe VALUES (1, 999); END;",
        )
        .unwrap();
    let payload = json!([{"category_id": 2, "amount": "100.00"}]);
    assert!(matches!(
        replace_transaction_allocations(&mut connection, 100, &payload, Some(0)),
        Err(TransactionAllocationError::Sql(_))
    ));
    let unchanged: (i64, i64) = connection.query_row(
        "SELECT allocation_revision, (SELECT COUNT(*) FROM ledger_transactionallocation WHERE transaction_id = 100) FROM ledger_transaction WHERE id = 100",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).unwrap();
    assert_eq!(unchanged, (0, 0));
    connection
        .execute_batch("DROP TRIGGER inject_deferred_failure")
        .unwrap();
    assert!(
        replace_transaction_allocations(&mut connection, 100, &payload, Some(0))
            .unwrap()
            .1
    );
}
