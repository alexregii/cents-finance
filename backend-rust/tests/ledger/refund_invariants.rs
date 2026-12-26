use backend_rust::ledger::{
    AllocationPart, CategoryAmount, Cents, LinkedRefund, MAX_TRANSACTION_CENTS, Movement,
    allocate_refunds,
};

fn movement(id: i64, kind: &str, amount: Cents) -> Movement {
    Movement {
        id,
        kind: kind.into(),
        amount,
        date: "2026-03-01".into(),
        created_at: None,
        account_id: 1,
        archived: false,
        transfer_group: None,
        category_id: Some(id),
        allocations: vec![],
    }
}

fn split(row: &mut Movement, parts: &[Cents]) {
    row.category_id = None;
    row.allocations = parts
        .iter()
        .enumerate()
        .map(|(i, &amount)| AllocationPart {
            id: i as i64 + 1,
            category_id: Some(10 + i as i64),
            amount,
            position: i as u16,
        })
        .rev()
        .collect();
}

#[test]
fn repeated_categories_keep_each_split_balance_until_it_is_spent() {
    for category in [Some(7), None] {
        let mut expense = movement(10, "expense", 2);
        split(&mut expense, &[1, 1]);
        for row in &mut expense.allocations {
            row.category_id = category;
        }
        let refunds = [3, 1, 2].map(|id| LinkedRefund {
            refund: movement(id, "income", 1),
            expense: expense.clone(),
        });
        let result = allocate_refunds(&refunds).unwrap();
        for row in &result[..2] {
            assert_eq!((row.applied, row.extra), (1, 0));
            assert_eq!(row.category_applied, [(category, 1)]);
        }
        assert_eq!((result[2].applied, result[2].extra), (0, 1));
        assert!(result[2].category_applied.is_empty());
    }
}

#[test]
fn same_day_refunds_assign_the_same_excess_in_every_input_order() {
    let mut expense = movement(9, "expense", 1000);
    split(&mut expense, &[500, 500]);
    // The short historical clock used to compare as text against two instants
    // ordered the other way round in UTC, creating a cycle.
    for (clocks, expected) in [
        (
            [Some("10:00:00Z"), Some("11:00"), Some("12:00:00+03:00")],
            [3, 1, 2],
        ),
        (
            [Some("10:00:00Z"), Some("11:00:00Z"), Some("12:00:00+03:00")],
            [3, 1, 2],
        ),
        (
            [
                Some("10:00:00Z"),
                Some("09:00:00-01:00"),
                Some("10:00:00.000001"),
            ],
            [1, 2, 3],
        ),
        ([Some("unknown"), None, Some("11:00")], [2, 3, 1]),
    ] {
        for order in [
            [0, 1, 2],
            [0, 2, 1],
            [1, 0, 2],
            [1, 2, 0],
            [2, 0, 1],
            [2, 1, 0],
        ] {
            let links = order.map(|i| {
                let mut refund = movement(i as i64 + 1, "income", 500);
                refund.created_at = clocks[i].map(|time| format!("2026-03-01 {time}"));
                LinkedRefund {
                    refund,
                    expense: expense.clone(),
                }
            });
            let rows = allocate_refunds(&links).unwrap();
            let ids: Vec<_> = rows.iter().map(|row| row.refund.id).collect();
            assert_eq!(ids, expected, "{clocks:?}, {order:?}");
            assert_eq!(rows[2].extra_by_category, [(Some(expected[2]), 500)]);
        }
    }
}

// Characterize the largest-remainder result without sorting or dividing.
// Moving one cent from i to j must never improve the two rounding errors.
// When it would break even, the earlier part gets the cent.
fn check_parts<const N: usize>(
    parts: [Cents; N],
    target: Cents,
    actual: &[CategoryAmount],
) -> [Cents; N] {
    let total = parts.iter().sum::<Cents>();
    let mut paid = [0; N];
    for &(category, cents) in actual {
        let i = usize::try_from(category.unwrap() - 10).unwrap();
        assert_eq!(paid[i], 0);
        assert!(cents > 0 && cents <= parts[i]);
        paid[i] = cents;
    }
    assert_eq!(paid.iter().sum::<Cents>(), target);
    let error = |i: usize| paid[i] * total - target * parts[i];
    for i in 0..N {
        for j in i + 1..N {
            let gap = error(i) - error(j);
            assert!(
                gap <= total && gap > -total || total == 0,
                "{parts:?} -> {paid:?} for {target}"
            );
        }
    }
    std::array::from_fn(|i| parts[i] - paid[i])
}

fn check_refunds<const N: usize>(parts: [Cents; N], first: Cents, second: Cents) {
    let mut expense = movement(9, "expense", parts.iter().sum());
    split(&mut expense, &parts);
    let links = [(2, second), (1, first)].map(|(id, amount)| LinkedRefund {
        expense: expense.clone(),
        refund: movement(id, "income", amount),
    });
    let rows = allocate_refunds(&links).unwrap();
    let mut remaining = parts;
    assert_eq!(rows.len(), 2);
    for (row, amount) in rows.iter().zip([first, second]) {
        assert_eq!(row.applied, amount.min(remaining.iter().sum()));
        assert_eq!(row.applied + row.extra, amount);
        assert_eq!(
            row.extra_by_category.iter().map(|(_, m)| m).sum::<Cents>(),
            row.extra
        );
        remaining = check_parts(remaining, row.applied, &row.category_applied);
    }
    assert_eq!(
        remaining.iter().sum::<Cents>(),
        (expense.amount - first - second).max(0)
    );
}

fn two_refund_grid(limit: Cents) -> usize {
    let mut count = 0;
    for a in 1..=limit {
        for b in 1..=limit {
            for c in 1..=limit {
                let max = a + b + c + 1;
                for x in 1..=max {
                    for y in 1..=max {
                        check_refunds([a, b, c], x, y);
                        count += 1;
                    }
                }
            }
        }
    }
    count
}

#[test]
fn refunds_conserve_cents_and_respect_position_at_rounding_ties() {
    assert_eq!(two_refund_grid(6), 30_456);
    let max = MAX_TRANSACTION_CENTS;
    for parts in [[1, max - 2, 1], [max / 3; 3], [max / 2, 1, max / 2]] {
        for x in [1, 2, max / 2, max - 1, max] {
            check_refunds(parts, x, max);
        }
    }
}

#[test]
fn refunds_at_the_split_limit_can_exhaust_any_number_of_categories() {
    use backend_rust::transaction_allocations::MAX_ALLOCATIONS;
    let equal = [1; MAX_ALLOCATIONS];
    let varied = std::array::from_fn(|i| (i % 5 + 1) as Cents);
    for parts in [equal, varied] {
        let total = parts.iter().sum::<Cents>();
        for first in 1..=total {
            for second in 1..=total + 1 {
                check_refunds(parts, first, second);
            }
        }
    }
}

#[test]
fn a_rounding_tie_prefers_position_then_row_id_over_input_order() {
    let mut expense = movement(9, "expense", 3);
    split(&mut expense, &[1, 1, 1]);
    // The input order is 3, 2, 1. Rows 2 and 3 share the first position.
    for row in &mut expense.allocations {
        row.position = u16::from(row.id == 1);
    }
    let links = [2, 1].map(|id| LinkedRefund {
        expense: expense.clone(),
        refund: movement(id, "income", 1),
    });
    let rows = allocate_refunds(&links).unwrap();
    assert_eq!(rows[0].category_applied, [(Some(11), 1)]);
    assert_eq!(rows[1].category_applied, [(Some(12), 1)]);
}

#[test]
#[ignore = "extended ledger verification"]
fn extended_refund_grid() {
    assert_eq!(two_refund_grid(12), 787_968);
}

#[test]
#[ignore = "extended ledger verification"]
fn extended_refund_windows() {
    let mut cases = 0;
    for price in [1, 401, 1000, 1473, 9000] {
        for archived_purchase in [false, true] {
            for archived_refund in [None, Some(1), Some(4), Some(5)] {
                cases += check_windows(price, archived_purchase, archived_refund);
            }
        }
    }
    assert_eq!(cases, 2200);
}

fn check_windows(price: Cents, archived_purchase: bool, archived_refund: Option<i64>) -> usize {
    use crate::native;
    use backend_rust::financial_read_models::{
        read_model_analysis, recompute_monthly_financial_aggregates,
    };
    use backend_rust::ledger::{format_cents, money_json};
    use backend_rust::statistics::statistics_period_summary;
    use backend_rust::transaction_queries::transaction_list_get;

    let dates = [
        "2024-01-01",
        "2024-01-30",
        "2024-01-31",
        "2024-02-01",
        "2024-02-29",
        "2024-03-01",
        "2024-03-02",
        "2024-03-31",
        "2024-04-01",
        "2024-04-30",
    ];
    let purchase = 2;
    let mut db = native::report_categories();
    native::movement(
        &db,
        10,
        "expense",
        &format_cents(price),
        dates[purchase],
        Some(2),
        "Shoes",
    );
    // Include old ledgers where active refunds still reference an archived purchase.
    db.execute(
        "UPDATE ledger_transaction SET archived=?1 WHERE id=10",
        [archived_purchase],
    )
    .unwrap();
    let mut excess = [0; 10];
    let mut returned = 0;
    for (id, day, value) in [
        (1, 1, 50),
        (2, 3, 200),
        (3, 4, 50),
        (4, 5, 788),
        (5, 5, 120),
        (6, 7, 10),
        (7, 8, 355),
    ] {
        native::refund(&db, id, &format_cents(value), dates[day], Some(3), 10);
        if Some(id) == archived_refund {
            db.execute("UPDATE ledger_transaction SET archived=1 WHERE id=?1", [id])
                .unwrap();
        } else if day < purchase {
            excess[day] += value;
        } else {
            // Independent oracle from cumulative refunds, without the ledger allocator.
            excess[day] += (returned + value - price).max(0) - (returned - price).max(0);
            returned += value;
        }
    }
    // Build months out of order so they cannot inherit anything from the previous batch.
    for day in [8, 3, 2, 5] {
        let date = Some(dates[day]);
        recompute_monthly_financial_aggregates(&mut db, date, date, None).unwrap();
    }
    let mut cases = 0;
    for (start, from) in dates.iter().enumerate() {
        for (end, to) in dates.iter().enumerate().skip(start) {
            let income: Cents = excess[start..=end].iter().sum();
            let bought = !archived_purchase && (start..=end).contains(&purchase);
            let gross = if bought { price } else { 0 };
            let applied = returned.min(gross);
            let live = statistics_period_summary(&db, from, to, "all").unwrap();
            let cached = read_model_analysis(&db, from, to, "all").unwrap().unwrap();
            let query = format!(
                "statistics_attribution=report&date_from={from}&date_to={to}&analytics=all"
            );
            let page = transaction_list_get(&db, &query);
            let detail = &page.body["statistics_attribution"];
            let case = format!("{price} {archived_purchase} {archived_refund:?} {from}..{to}");
            for (field, amount) in [
                ("income", income),
                ("net_expense", gross - applied),
                ("refunds_applied", applied),
            ] {
                assert_eq!(live[field], money_json(amount), "{case} {field}");
                assert_eq!(detail[field], live[field], "{case} {field}");
                assert_eq!(
                    cached["summary"][field],
                    format_cents(amount),
                    "{case} {field}"
                );
            }
            assert_eq!(cached["extra_income"], format_cents(income), "{case}");
            cases += 1;
        }
    }
    cases
}

#[test]
fn overpayment_uses_the_refunds_own_split_even_before_the_purchase() {
    let mut refund = movement(1, "income", 7);
    split(&mut refund, &[1, 3, 3]);
    for applied in 0..=7 {
        let mut expense = movement(9, "expense", applied.max(1));
        if applied == 0 {
            expense.date = "2026-03-02".into();
        }
        let rows = allocate_refunds(&[LinkedRefund {
            refund: refund.clone(),
            expense,
        }])
        .unwrap();
        assert_eq!(rows[0].applied, applied);
        assert_eq!(rows[0].extra, 7 - applied);
        check_parts([1, 3, 3], 7 - applied, &rows[0].extra_by_category);
    }
}
