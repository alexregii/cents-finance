use super::ledger;
use backend_rust::{ledger::balances::create_reconciliation, planning};
use rusqlite::Connection;
use serde_json::{Value, json};

fn date(day: usize) -> String {
    format!("2026-07-{day:02}")
}

fn forecast(db: &mut Connection, from: usize, to: usize) -> Value {
    forecast_at(db, from, to, "2026-07-20T10:00:00Z")
}

fn forecast_at(db: &mut Connection, from: usize, to: usize, now: &str) -> Value {
    let fields = [
        ("account", "2".to_owned()),
        ("account", "1".to_owned()),
        ("date_from", date(from)),
        ("date_to", date(to)),
    ]
    .into_iter()
    .map(|(key, value)| (key.to_owned(), Some(value)));
    let changes = db.total_changes();
    let result = planning::liquidity::forecast(db, fields, now.parse().unwrap()).unwrap();
    assert_eq!(db.total_changes(), changes);
    result
}

fn assert_unknown(value: &Value, expected_days: usize) {
    assert_eq!(value["status"], "unknown");
    for key in [
        "starting_balance",
        "minimum_balance",
        "minimum_date",
        "first_deficit_date",
    ] {
        assert_eq!(value.get(key), Some(&Value::Null), "{key}");
    }
    let days = value["daily_series"].as_array().unwrap();
    assert_eq!(days.len(), expected_days);
    for day in days {
        for key in ["opening_balance", "closing_balance"] {
            assert_eq!(day.get(key), Some(&Value::Null), "{key}");
        }
    }
}

#[test]
fn latest_statement_on_each_date_supersedes_earlier_attempts_even_with_tied_timestamps() {
    let (_dir, mut db) = ledger();
    db.execute("UPDATE ledger_account SET active=1", [])
        .unwrap();
    let mut statement = |amount: &str| {
        create_reconciliation(
            &mut db,
            1,
            "2026-07-19",
            amount,
            "2026-07-20",
            "2026-07-20 09:00:00",
        )
        .unwrap();
        forecast(&mut db, 20, 22)
    };
    assert_unknown(&statement("105"), 3);
    let corrected = statement("100");
    assert_eq!(
        corrected["accounts"][0]["provenance"]["kind"],
        "reconciled_statement"
    );
    assert_eq!(corrected["starting_balance"], 1000.0);
    let disputed = statement("101");
    assert_unknown(&disputed, 3);
    assert_eq!(
        disputed["accounts"][0]["unknown_reasons"],
        json!(["reconciliation_difference_after_balance_cut"])
    );
    assert_eq!(disputed["accounts"][1]["starting_balance"], 900.0);
}

#[test]
fn a_backdated_change_invalidates_the_statement_until_verified_again() {
    let (_dir, mut db) = ledger();
    db.execute("UPDATE ledger_account SET active=1", [])
        .unwrap();
    let check = |db: &mut Connection, day: &str, amount: &str| {
        create_reconciliation(db, 1, day, amount, "2026-07-20", "2026-07-20 09:00:00").unwrap();
    };
    for day in ["2026-07-17", "2026-07-19"] {
        check(&mut db, day, "100");
    }
    db.execute_batch("INSERT INTO ledger_transaction
        (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,account_id,allocation_revision)
        VALUES ('expense',5,'2026-07-18','Backdated','','manual','',0,'2026-07-20','2026-07-20',1,0);").unwrap();
    let stale = forecast(&mut db, 20, 22);
    assert_unknown(&stale, 3);
    assert_eq!(
        stale["accounts"][0]["unknown_reasons"],
        json!(["reconciliation_difference_after_balance_cut"])
    );
    check(&mut db, "2026-07-19", "95");
    assert_eq!(forecast(&mut db, 20, 22)["starting_balance"], 995.0);
    check(&mut db, "2026-07-20", "95");
    let future = forecast(&mut db, 22, 23);
    assert_eq!(
        future["accounts"][0]["provenance"]["cut_date"],
        "2026-07-19"
    );
    assert_eq!(future["starting_balance"], 995.0);
}

#[test]
fn only_actionable_overdue_bills_block_the_projection_but_broken_receipts_still_do() {
    let (_dir, mut db) = ledger();
    db.execute_batch(
        "UPDATE ledger_account SET active=1;
         INSERT INTO ledger_recurringrule
            (id,name,kind,amount,frequency,day_of_month,start_date,active,notes,account_id,category_id)
         VALUES (1,'Luz','expense',10,'monthly',19,'2026-07-19',1,'',1,1);
         INSERT INTO ledger_recurringoccurrence
            (rule_id,due_date,amount,status,reserve_consumed_amount,created_at)
         VALUES (1,'2026-07-19',10,'pending',0,'2026-07-01');"
    ).unwrap();
    let result = forecast(&mut db, 20, 22);
    assert_unknown(&result, 3);
    assert_unknown(&result["accounts"][0], 3);
    assert_eq!(result["accounts"][1]["minimum_balance"], 900.0);
    db.execute("UPDATE ledger_recurringrule SET active=0", [])
        .unwrap();
    assert_eq!(forecast(&mut db, 20, 22)["starting_balance"], 1000.0);
    db.execute(
        "UPDATE ledger_recurringoccurrence SET status='confirmed'",
        [],
    )
    .unwrap();
    let result = forecast(&mut db, 20, 22);
    assert_unknown(&result, 3);
    assert_eq!(
        result["accounts"][0]["unknown_reasons"],
        json!(["confirmed_recurring_without_active_transaction"])
    );
}

fn two_accounts(db: &Connection) {
    db.execute_batch(
        "UPDATE ledger_account SET active=1,opening_balance=0;
         INSERT INTO ledger_category(id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
         VALUES (2,'Rent','income','#aaa','home',1,0,1,0);
         INSERT INTO ledger_transaction
            (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,
             account_id,allocation_revision,transfer_group)
         VALUES ('transfer_out',12.25,'2026-07-20','Out','','manual','',0,'2026-07-20','2026-07-20',1,0,'10000000000040008000000000000000'),
                ('transfer_in',12.25,'2026-07-20','In','','manual','',0,'2026-07-20','2026-07-20',2,0,'10000000000040008000000000000000'),
                ('expense',2.80,'2026-07-20','Coffee','','manual','',0,'2026-07-20','2026-07-20',1,0,NULL),
                ('income',2.80,'2026-07-22','Payment','','manual','',0,'2026-07-22','2026-07-22',2,0,NULL);
         INSERT INTO ledger_recurringrule
            (id,name,kind,amount,frequency,day_of_month,start_date,active,notes,account_id,category_id)
         VALUES (1,'Phone','expense',5.01,'monthly',21,'2026-07-21',1,'',2,1),
                (2,'Rent','income',5.01,'monthly',23,'2026-07-23',1,'',1,2);"
    ).unwrap();
}

#[test]
fn unusable_transfer_leg_outside_the_window_keeps_the_total_unknown() {
    let (_dir, mut db) = ledger();
    two_accounts(&db);
    for invalid in [
        "date='2026-09-31'",
        "date='2026-07-25',amount=12.26",
        "amount=12.25,archived=1",
    ] {
        db.execute(
            &format!("UPDATE ledger_transaction SET {invalid} WHERE kind='transfer_in'"),
            [],
        )
        .unwrap();
        let value = forecast(&mut db, 20, 23);
        assert_unknown(&value, 4);
        assert_eq!(
            value["accounts"][0]["unknown_reasons"],
            json!(["transfer_pair_incomplete"])
        );
    }
}

// Compute every prefix straight from the original entries, without carrying forward
// the previous result. The opening is also a candidate for the first low.
fn check_window(
    view: &Value,
    account: usize,
    opening: i64,
    from: usize,
    to: usize,
    out: usize,
    incoming: usize,
) {
    let money = |n: i64| n as f64 / 100.0;
    let include = |id| account == 0 || account == id;
    let entries = [
        (1, out, -1225),
        (2, incoming, 1225),
        (1, 20, -280),
        (2, 22, 280),
        (2, 21, -501),
        (1, 23, 501),
    ];
    let balance = |day| {
        opening
            + entries
                .iter()
                .filter(|(id, d, _)| include(*id) && *d <= day)
                .map(|(_, _, delta)| delta)
                .sum::<i64>()
    };
    let series = view["daily_series"].as_array().unwrap();
    assert_eq!(series.len(), to - from + 1);
    assert_eq!(view["status"], "known");
    assert_eq!(view["starting_balance"], money(balance(from - 1)));
    for (record, day) in series.iter().zip(from..=to) {
        let amount = |id, on, n| if include(id) && on == day { n } else { 0 };
        let transfer = amount(2, incoming, 1225) - amount(1, out, 1225);
        let confirmed = amount(2, 22, 280) - amount(1, 20, 280);
        let projected = amount(1, 23, 501) - amount(2, 21, 501);
        assert_eq!(record["date"], date(day));
        assert_eq!(record["opening_balance"], money(balance(day - 1)));
        assert_eq!(record["closing_balance"], money(balance(day)));
        assert_eq!(record["confirmed_transfer_net"], money(transfer));
        assert_eq!(record["confirmed_income"], money(amount(2, 22, 280)));
        assert_eq!(record["confirmed_expense"], money(amount(1, 20, 280)));
        assert_eq!(
            record["confirmed_net_cashflow"],
            money(confirmed + transfer)
        );
        assert_eq!(record["forecast_net_cashflow"], money(projected));
    }
    let low = (from - 1..=to).min_by_key(|&d| balance(d)).unwrap();
    let first = (from - 1..=to).find(|&d| balance(d) < 0);
    assert_eq!(view["minimum_balance"], money(balance(low)));
    assert_eq!(view["minimum_date"], date(low.max(from)));
    assert_eq!(
        view.get("first_deficit_date"),
        Some(&json!(first.map(|d| date(d.max(from)))))
    );
}

#[test]
fn staggered_transfer_dates_and_forecast_adjustments_match_every_prefix() {
    let (_dir, mut db) = ledger();
    two_accounts(&db);
    for initial in [-1, 0, 781, 1505] {
        db.execute(
            "UPDATE ledger_account SET opening_balance=?1 / 100.0 WHERE id=1",
            [initial],
        )
        .unwrap();
        for out in 20..=23 {
            for incoming in 20..=23 {
                db.execute("UPDATE ledger_transaction SET date=CASE kind WHEN 'transfer_in' THEN ?1 ELSE ?2 END WHERE transfer_group IS NOT NULL",[date(incoming),date(out)]).unwrap();
                for from in 20..=23 {
                    for to in from..=23 {
                        let value = forecast(&mut db, from, to);
                        check_window(&value, 0, initial, from, to, out, incoming);
                        check_window(&value["accounts"][0], 1, initial, from, to, out, incoming);
                        check_window(&value["accounts"][1], 2, 0, from, to, out, incoming);
                    }
                }
            }
        }
    }
}

#[test]
fn booked_balance_needs_a_consistent_observation_and_complete_coverage() {
    let (_dir, mut db) = ledger();
    db.execute_batch(
        "UPDATE ledger_account SET active=1;
         INSERT INTO ledger_bankconnection
            (id,bank_name,bank_country,session_id,status,last_error,created_at,sync_status,last_synced_at)
         VALUES (1,'Fixture','ES','synthetic','authorized','','2026-07-01','idle','2026-07-20 09:00:00');
         INSERT INTO ledger_bankaccount
            (id,remote_uid,display_name,currency,remote_balance,balance_updated_at,account_id,connection_id,
             balance_provenance_updated_at,remote_balance_currency,remote_balance_type,remote_balance_reference_date,
             identification_hash,verified_daily_closes)
         VALUES (1,'a','Account','EUR',99.90,'2026-07-20 08:59:59',1,1,'2026-07-20 08:59:59','EUR','CLBD','2026-07-19','','{}');
         INSERT INTO ledger_transaction
            (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,account_id,allocation_revision)
         VALUES ('expense',1.50,'2026-07-19','At cutoff','','manual','',0,'2026-07-19','2026-07-19',1,0),
                ('expense',2.80,'2026-07-20','After cutoff','','manual','',0,'2026-07-20','2026-07-20',1,0);"
    ).unwrap();
    let result = forecast(&mut db, 22, 23);
    assert_eq!(result["accounts"][0]["starting_balance"], 97.1);
    assert_eq!(result["starting_balance"], 997.1);
    for change in [
        "UPDATE ledger_bankconnection SET status='revoked'",
        "UPDATE ledger_bankconnection SET last_synced_at='2026-07-19 11:00:00'",
        "UPDATE ledger_bankconnection SET authorized_until='2026-07-20 10:00:00'",
        "UPDATE ledger_bankconnection SET sync_status='failed'",
        "UPDATE ledger_bankaccount SET balance_provenance_updated_at=NULL",
        "UPDATE ledger_bankaccount SET remote_balance_currency='USD'",
        "UPDATE ledger_bankaccount SET remote_balance_type='ITBD'",
        "INSERT INTO ledger_banktransaction
            (remote_id,booking_date,description,amount,kind,currency,fingerprint,
             possible_duplicate,possible_transfer,status,raw_summary,created_at,bank_account_id,
             balance_after_currency,balance_after_conflicted)
         VALUES ('out','2026-07-20','Cafe',2.8,'expense','EUR','out',0,0,'pending','{}','2026-07-20',1,'',0)",
        "UPDATE ledger_bankaccount SET remote_balance_reference_date='2026-07-21'",
        "UPDATE ledger_bankaccount SET remote_balance_reference_date='2026-07-20'",
    ] {
        db.execute_batch("SAVEPOINT bank_case").unwrap();
        db.execute(change,[]).unwrap();
        let value = forecast(&mut db,22,23);
        assert_eq!(value["status"],"unknown","{change}");
        assert_unknown(&value, 2);
        assert_unknown(&value["accounts"][0], 2);
        assert_eq!(value["accounts"][1]["starting_balance"],900.0);
        db.execute_batch("ROLLBACK TO bank_case; RELEASE bank_case").unwrap();
    }
    // A balance seen at 10:59 local cannot become a full-day close overnight.
    let tomorrow = "2026-07-21T07:00:00Z";
    assert_eq!(
        forecast_at(&mut db, 21, 22, tomorrow)["starting_balance"],
        997.1
    );
    db.execute_batch(
        "SAVEPOINT next_day;
                      UPDATE ledger_bankaccount SET remote_balance_reference_date='2026-07-20'",
    )
    .unwrap();
    assert_unknown(&forecast_at(&mut db, 21, 22, tomorrow), 2);
    db.execute_batch("ROLLBACK TO next_day; RELEASE next_day")
        .unwrap();
    create_reconciliation(
        &mut db,
        1,
        "2026-07-19",
        "98.50",
        "2026-07-20",
        "2026-07-20 09:00:00",
    )
    .unwrap();
    let conflict = forecast(&mut db, 22, 23);
    assert_unknown(&conflict, 2);
    assert_eq!(
        conflict["accounts"][0]["unknown_reasons"],
        json!(["conflicting_balance_cuts", "no_verified_balance_cut"])
    );
}
