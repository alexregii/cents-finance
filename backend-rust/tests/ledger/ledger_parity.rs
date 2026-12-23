use backend_rust::ledger::{
    AllocationPart, Cents, LinkedRefund, MAX_TRANSACTION_CENTS, Movement, allocate_refunds,
    cents_from_sqlite_text, period_totals, signed_amount,
};
use rusqlite::Connection;

#[test]
fn amount_representations_keep_sign_scale_and_integer_precision() {
    use backend_rust::ledger::{format_cents, money_json};

    for (cents, fixed, number) in [
        (0, "0.00", "0.0"),
        (-1, "-0.01", "-0.01"),
        (-90, "-0.90", "-0.9"),
        (100, "1.00", "1.0"),
        (
            9_007_199_254_740_993,
            "90071992547409.93",
            "90071992547409.93",
        ),
        (
            Cents::MIN,
            "-1701411834604692317316873037158841057.28",
            "-1701411834604692317316873037158841057.28",
        ),
        (
            Cents::MAX,
            "1701411834604692317316873037158841057.27",
            "1701411834604692317316873037158841057.27",
        ),
    ] {
        assert_eq!(format_cents(cents), fixed);
        assert_eq!(money_json(cents).to_string(), number);
    }
}

#[test]
fn decimal_columns_reject_floats_and_subcents_and_preserve_null() {
    use backend_rust::ledger::SqlCents;
    use rusqlite::{Error, types::Type};

    let db = Connection::open_in_memory().unwrap();
    db.query_row("SELECT NULL, '1.23e2', '-0.01', '4.001', 1.23", [], |row| {
        assert_eq!(row.get::<_, Option<SqlCents>>(0)?, None);
        assert_eq!(row.get::<_, SqlCents>(1)?.0, 12_300);
        assert_eq!(row.get::<_, SqlCents>(2)?.0, -1);
        assert!(matches!(
            row.get::<_, SqlCents>(3),
            Err(Error::FromSqlConversionFailure(3, Type::Text, _))
        ));
        assert!(matches!(
            row.get::<_, SqlCents>(4),
            Err(Error::InvalidColumnType(4, _, Type::Real))
        ));
        Ok(())
    })
    .unwrap();
}

#[test]
fn model_amount_limit_is_exact_and_period_totals_preserve_cents() {
    assert_eq!(MAX_TRANSACTION_CENTS, 99_999_999_999_999);
    assert_eq!(
        signed_amount("expense", MAX_TRANSACTION_CENTS),
        Ok(-MAX_TRANSACTION_CENTS)
    );
    assert_eq!(
        period_totals(
            MAX_TRANSACTION_CENTS,
            MAX_TRANSACTION_CENTS,
            MAX_TRANSACTION_CENTS
        ),
        Ok(backend_rust::ledger::PeriodTotals {
            income: MAX_TRANSACTION_CENTS,
            gross_expense: MAX_TRANSACTION_CENTS,
            refunds_applied: MAX_TRANSACTION_CENTS,
            net_expense: 0,
            analytical_result: MAX_TRANSACTION_CENTS,
        })
    );
    assert!(period_totals(i128::MAX, 0, 1).is_err());
}

#[test]
fn maximum_refund_is_fully_applied_to_the_expense_allocation() {
    let expense = Movement {
        id: 900,
        kind: "expense".into(),
        amount: MAX_TRANSACTION_CENTS,
        date: "2026-04-01".into(),
        created_at: Some("2026-04-01T10:00:00+00:00".into()),
        account_id: 1,
        archived: false,
        transfer_group: None,
        category_id: Some(1),
        allocations: vec![AllocationPart {
            id: 1,
            category_id: Some(1),
            amount: MAX_TRANSACTION_CENTS,
            position: 0,
        }],
    };
    let refund = Movement {
        id: 901,
        kind: "income".into(),
        amount: MAX_TRANSACTION_CENTS,
        date: "2026-04-02".into(),
        created_at: Some("2026-04-02T10:00:00+00:00".into()),
        account_id: 1,
        archived: false,
        transfer_group: None,
        category_id: Some(2),
        allocations: vec![],
    };
    let result = allocate_refunds(&[LinkedRefund { refund, expense }]).unwrap();
    assert_eq!(result[0].applied, MAX_TRANSACTION_CENTS);
    assert_eq!(result[0].extra, 0);
    assert_eq!(
        result[0].category_applied,
        vec![(Some(1), MAX_TRANSACTION_CENTS)]
    );
}

#[test]
fn stored_amounts_keep_exact_cents_and_report_overflow() {
    assert_eq!(cents_from_sqlite_text("0.01"), Ok(1));
    assert_eq!(cents_from_sqlite_text("10.00"), Ok(1_000));
    assert_eq!(cents_from_sqlite_text("19.99"), Ok(1_999));
    assert_eq!(cents_from_sqlite_text("30.03"), Ok(3_003));
    assert_eq!(cents_from_sqlite_text("1.2300"), Ok(123));
    assert_eq!(cents_from_sqlite_text("1e-2"), Ok(1));
    assert_eq!(cents_from_sqlite_text("0e2147483647"), Ok(0));
    assert_eq!(
        cents_from_sqlite_text("999999999999.99"),
        Ok(MAX_TRANSACTION_CENTS)
    );
    assert_eq!(
        cents_from_sqlite_text("1.001"),
        Err(backend_rust::ledger::LedgerError::InvalidAmount)
    );
    assert_eq!(
        cents_from_sqlite_text("170141183460469231731687303715884105728.00"),
        Err(backend_rust::ledger::LedgerError::Overflow)
    );
    assert!(signed_amount("expense", i128::MIN).is_err());
    assert_eq!(signed_amount("income", -1), Ok(-1));
    assert_eq!(signed_amount("expense", -1), Ok(1));
}
