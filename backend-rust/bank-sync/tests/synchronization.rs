use bank_sync::{
    BANK_CLOCK_ERROR, BankApi, BankApiError, CANCELLED_ERROR, DEFAULT_BUSY_TIMEOUT, SyncReport,
    begin_connection_sync, configure_connection, connections::create_connection, sync_claimed_run,
};
use chrono::NaiveDate;
use rusqlite::Connection;
use serde_json::{Value, json};

mod support;
use support::{install_schema, scalar};

const NOW: &str = "2024-06-11 12:00:00";

fn database() -> Connection {
    seed(Connection::open_in_memory().unwrap())
}

fn seed(mut db: Connection) -> Connection {
    configure_connection(&db, DEFAULT_BUSY_TIMEOUT).unwrap();
    install_schema(&db);
    let session = json!({
        "session_id":"synthetic",
        "accounts":[{"uid":"bank", "name":"Test bank", "currency":"EUR"}, {"uid":"skip", "currency":"USD"}]
    });
    assert_eq!(
        create_connection(&mut db, &session, "Test", "ES").unwrap(),
        1
    );
    db
}

struct Provider(std::vec::IntoIter<Result<Value, BankApiError>>);

impl BankApi for Provider {
    fn balances(&mut self, uid: &str) -> Result<Value, BankApiError> {
        assert_eq!(uid, "bank");
        Ok(
            json!({"balances":[{"balance_type":"CLBD", "reference_date":"2024-06-10",
            "balance_amount":{"amount":"9.115e1","currency":"EUR"}}]}),
        )
    }

    fn transactions(
        &mut self,
        uid: &str,
        date_from: &str,
        _cursor: Option<&str>,
    ) -> Result<Value, BankApiError> {
        assert_eq!(uid, "bank");
        assert!(matches!(date_from, "2024-03-13" | "2024-06-04"));
        self.0.next().expect("unexpected page request")
    }
}

fn run(db: &mut Connection, pages: Vec<Result<Value, BankApiError>>) -> SyncReport {
    run_with(db, &mut Provider(pages.into_iter()))
}

fn run_with(db: &mut Connection, api: &mut impl BankApi) -> SyncReport {
    let (run, claimed) = begin_connection_sync(db, 1, NOW).unwrap();
    assert!(claimed);
    sync_claimed_run(
        db,
        run.id,
        api,
        NaiveDate::from_ymd_opt(2024, 6, 11).unwrap(),
    )
    .unwrap()
}

fn movement(reference: &str, amount: &str, balance: &str) -> Value {
    json!({
        "status":"BOOK", "transaction_amount":{"amount":amount,"currency":"EUR"},
        "credit_debit_indicator":"CRDT", "booking_date":"2024-06-10",
        "entry_reference":reference, "note":"Café", "reference_number":"référence-😀",
        "balance_after_transaction":{"amount":balance,"currency":"EUR"}
    })
}

fn page(items: &[Value]) -> Result<Value, BankApiError> {
    Ok(json!({"transactions":items}))
}

#[test]
fn two_identical_purchases_keep_their_own_ids_across_every_page_cut_and_replay() {
    let mut coffees = [
        movement("A", "2.80", "97.20"),
        movement("B", "2.80", "94.40"),
    ];
    for coffee in &mut coffees {
        coffee["credit_debit_indicator"] = json!("DBIT");
    }
    let rows = |db: &Connection| {
        db.prepare(
            "SELECT json_extract(raw_summary,'$.provider_payload.entry_reference'),id,remote_id
             FROM ledger_banktransaction ORDER BY 1",
        )
        .unwrap()
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
    };
    // One, two or three pages. A page may contain A, B, AB or BA.
    let mut cases = 0;
    for length in 1..=3 {
        for mut code in 0..4usize.pow(length) {
            let mut pages = Vec::new();
            let mut seen = std::collections::BTreeSet::new();
            for i in 0..length {
                let page = ["A", "B", "AB", "BA"][code % 4];
                code /= 4;
                let items: Vec<_> = page
                    .bytes()
                    .map(|b| {
                        seen.insert(b);
                        &coffees[usize::from(b - b'A')]
                    })
                    .collect();
                let mut payload = json!({"transactions":items});
                if i + 1 < length {
                    payload["continuation_key"] = json!(i.to_string());
                }
                pages.push(Ok(payload));
            }
            if seen.len() < 2 {
                continue;
            }
            for cut in 1..=pages.len() {
                cases += 1;
                let mut db = database();
                let mut expected: Vec<_> = pages[..cut]
                    .iter()
                    .flat_map(|page| page.as_ref().unwrap()["transactions"].as_array().unwrap())
                    .map(|item| item["entry_reference"].as_str().unwrap())
                    .collect();
                expected.sort_unstable();
                expected.dedup();
                let mut prefix = pages[..cut].to_vec();
                if cut < pages.len() {
                    prefix.push(Err(BankApiError::transport()));
                } else {
                    db.execute_batch(
                        "CREATE TEMP TRIGGER stop_checkpoint BEFORE UPDATE OF last_transaction_date
                        ON ledger_bankaccount BEGIN SELECT RAISE(IGNORE); END;",
                    )
                    .unwrap();
                }
                assert_eq!(run(&mut db, prefix).status, "failed");
                assert!(scalar::<bool>(
                    &db,
                    "SELECT last_transaction_date IS NULL AND verified_daily_closes='{}' FROM ledger_bankaccount"
                ));
                db.execute_batch("DROP TRIGGER IF EXISTS stop_checkpoint")
                    .unwrap();
                let partial = rows(&db);
                assert_eq!(
                    partial.iter().map(|r| r.0.as_str()).collect::<Vec<_>>(),
                    expected,
                    "saved references before retry at cut {cut}"
                );
                let retry = run(&mut db, pages.clone());
                assert_eq!(
                    (retry.status, retry.imported_count, retry.pending_count),
                    ("completed", 2 - expected.len() as i64, 2)
                );
                let all = rows(&db);
                assert_eq!(
                    all.iter().map(|r| r.0.as_str()).collect::<Vec<_>>(),
                    ["A", "B"]
                );
                assert_ne!(all[0].2, all[1].2);
                assert!(partial.iter().all(|row| all.contains(row)));
                let replay = run(
                    &mut db,
                    vec![page(&[coffees[1].clone(), coffees[0].clone()])],
                );
                assert_eq!(
                    (replay.status, replay.imported_count, replay.pending_count),
                    ("completed", 0, 2)
                );
                assert_eq!(rows(&db), all);
                assert_eq!(scalar::<i64>(&db,"SELECT COUNT(*) FROM ledger_banktransaction WHERE status='pending'
                    AND transaction_id IS NULL AND bank_account_id=1 AND kind='expense' AND amount=2.80 AND currency='EUR'"),2);
                assert!(scalar::<bool>(&db,"SELECT last_transaction_date='2024-06-11'
                    AND json_extract(verified_daily_closes,'$.\"2024-06-10\"')='94.40' FROM ledger_bankaccount"));
            }
        }
    }
    assert_eq!(cases, 216);
}

#[test]
fn indistinguishable_rows_without_references_replay_as_pending_occurrences() {
    let mut db = database();
    let mut coffee = movement("", "2.80", "0");
    coffee["credit_debit_indicator"] = json!("DBIT");
    let fields = coffee.as_object_mut().unwrap();
    for key in [
        "balance_after_transaction",
        "entry_reference",
        "reference_number",
    ] {
        fields.remove(key);
    }
    // Two purchases and a page overlap look identical. Preserve the observed
    // occurrences for review and never add another pair on replay.
    let first = Ok(json!({"transactions":[coffee], "continuation_key":"next"}));
    let result = run(&mut db, vec![first.clone(), Err(BankApiError::transport())]);
    assert_eq!(result.status, "failed");
    let split = vec![first, page(std::slice::from_ref(&coffee))];
    let together = vec![page(&[coffee.clone(), coffee])];
    let mut previous = None;
    for pages in [split.clone(), together, split] {
        let report = run(&mut db, pages);
        assert_eq!((report.status, report.pending_count), ("completed", 2));
        let ids = scalar::<String>(
            &db,
            "SELECT group_concat(id || ':' || remote_id ORDER BY id) FROM ledger_banktransaction
             WHERE status='pending' AND transaction_id IS NULL AND remote_id LIKE 'fallback:%'",
        );
        if let Some(expected) = previous.replace(ids.clone()) {
            assert_eq!(ids, expected);
            assert_eq!(report.imported_count, 0);
        }
        assert_eq!(
            scalar::<i64>(
                &db,
                "SELECT COUNT(DISTINCT remote_id) FROM ledger_banktransaction"
            ),
            2
        );
    }
}

#[test]
fn manual_retry_after_client_setup_failure_uses_the_claim_and_commits_the_madrid_date() {
    use bank_sync::connections::lifecycle::{BankConnection, SyncMode, SyncOutcome};
    let mut db = database();
    db.execute(
        "UPDATE ledger_bankaccount SET last_transaction_date='2024-06-11'",
        [],
    )
    .unwrap();
    let bank = BankConnection::load(&db, 1).unwrap().unwrap();
    let queued = bank_sync::enqueue_connection_sync(&mut db, 1, NOW).unwrap();
    let failed = bank
        .sync::<Provider>(&mut db, SyncMode::Immediate, || {
            Err(bank_sync::ClientError::Signing)
        })
        .unwrap();
    assert!(matches!(failed, SyncOutcome::Immediate(run)
        if run.id == queued.id && run.status == "failed"));
    assert!(scalar::<bool>(
        &db,
        "SELECT last_transaction_date='2024-06-11' AND remote_balance IS NULL FROM ledger_bankaccount"
    ));

    let retry = bank
        .sync(&mut db, SyncMode::Immediate, || {
            Ok(Provider(
                vec![page(&[movement("new", "3.45", "91.15")])].into_iter(),
            ))
        })
        .unwrap();
    let SyncOutcome::Immediate(run) = retry else {
        panic!("expected an immediate run")
    };
    assert_ne!(run.id, queued.id);
    assert_eq!(
        (run.status.as_str(), run.imported_count, run.pending_count),
        ("completed", 1, 1)
    );
    let local_date = chrono::NaiveDateTime::parse_from_str(&run.started_at, "%Y-%m-%d %H:%M:%S%.f")
        .unwrap()
        .and_utc()
        .with_timezone(&chrono_tz::Europe::Madrid)
        .date_naive();
    assert_eq!(
        scalar::<String>(&db, "SELECT last_transaction_date FROM ledger_bankaccount"),
        local_date.to_string()
    );
    assert!(scalar::<bool>(
        &db,
        "SELECT account_id=1 AND connection_id=1 AND remote_balance=91.15
          AND remote_balance_currency='EUR' AND remote_balance_type='CLBD' FROM ledger_bankaccount"
    ));
    assert!(scalar::<bool>(
        &db,
        "SELECT bank_account_id=1 AND amount=3.45 AND currency='EUR' AND status='pending'
          AND transaction_id IS NULL FROM ledger_banktransaction"
    ));
}

#[test]
fn retry_resumes_each_active_account_from_its_own_committed_date() {
    struct Accounts {
        fail_later: bool,
        requests: Vec<(String, String)>,
    }

    impl BankApi for Accounts {
        fn balances(&mut self, uid: &str) -> Result<Value, BankApiError> {
            assert_ne!(uid, "inactive");
            Ok(json!({"balances":[]}))
        }

        fn transactions(
            &mut self,
            uid: &str,
            from: &str,
            cursor: Option<&str>,
        ) -> Result<Value, BankApiError> {
            assert_eq!(cursor, None);
            self.requests.push((uid.into(), from.into()));
            if uid == "later" && self.fail_later {
                return Err(BankApiError::transport());
            }
            // The same provider reference belongs to a different movement in each account.
            page(&[movement("same", "3.45", "103.45")])
        }
    }

    let mut db = Connection::open_in_memory().unwrap();
    configure_connection(&db, DEFAULT_BUSY_TIMEOUT).unwrap();
    install_schema(&db);
    let session = json!({"session_id":"synthetic","accounts":[
        {"uid":"later","name":"Z","currency":"EUR"},
        {"uid":"inactive","name":"M","currency":"EUR"},
        {"uid":"first","name":"A","currency":"EUR"}
    ]});
    create_connection(&mut db, &session, "Test", "ES").unwrap();
    db.execute("UPDATE ledger_account SET active=0 WHERE name='M'", [])
        .unwrap();

    let full = "2024-03-13";
    let overlap = "2024-06-04";
    for (fail_later, first_from, later_from, status, imported, pending) in [
        (true, full, full, "failed", 0, 0),
        (false, overlap, full, "completed", 1, 2),
        (false, overlap, overlap, "completed", 0, 2),
    ] {
        let mut provider = Accounts {
            fail_later,
            requests: Vec::new(),
        };
        let result = run_with(&mut db, &mut provider);
        assert_eq!(
            provider.requests,
            [
                ("first".into(), first_from.into()),
                ("later".into(), later_from.into())
            ]
        );
        assert_eq!(
            (result.status, result.imported_count, result.pending_count),
            (status, imported, pending)
        );
        let checkpoint = |uid: &str| {
            db.query_row(
                "SELECT last_transaction_date FROM ledger_bankaccount WHERE remote_uid=?1",
                [uid],
                |row| row.get::<_, Option<String>>(0),
            )
            .unwrap()
        };
        assert_eq!(checkpoint("first").as_deref(), Some("2024-06-11"));
        assert_eq!(
            checkpoint("later").as_deref(),
            (!fail_later).then_some("2024-06-11")
        );
        assert_eq!(checkpoint("inactive"), None);
        assert_eq!(
            scalar::<i64>(
                &db,
                "SELECT COUNT(DISTINCT bank_account_id) FROM ledger_banktransaction"
            ),
            if fail_later { 1 } else { 2 }
        );
        assert_eq!(
            scalar::<i64>(
                &db,
                "SELECT COUNT(DISTINCT remote_id) FROM ledger_banktransaction"
            ),
            1
        );
    }
}

#[test]
fn failed_page_rolls_back_its_writes_and_retry_preserves_prior_ids_and_closes() {
    let mut db = database();
    let mut first = movement("first", "-12.30", "87.70");
    first["credit_debit_indicator"] = json!("DBIT");
    let second = movement("second", "3.45", "91.15");
    let pages = vec![
        Ok(json!({"transactions":[first, {"status":"PDNG"}], "continuation_key":"next"})),
        page(std::slice::from_ref(&second)),
    ];
    db.execute_batch(
        "CREATE TRIGGER reject_third BEFORE INSERT ON ledger_banktransaction
        WHEN NEW.amount=4 BEGIN SELECT RAISE(FAIL,'injected error'); END;",
    )
    .unwrap();
    let failed = run(
        &mut db,
        vec![
            pages[0].clone(),
            page(&[second, movement("third", "4", "95.15")]),
        ],
    );
    assert_eq!(failed.status, "failed");
    assert_eq!(
        scalar::<i64>(&db, "SELECT COUNT(*) FROM ledger_banktransaction"),
        1
    );
    assert!(scalar::<bool>(
        &db,
        "SELECT last_transaction_date IS NULL AND remote_balance=91.15
        AND remote_balance_type='CLBD' AND remote_balance_reference_date='2024-06-10'
        AND verified_daily_closes='{}' FROM ledger_bankaccount"
    ));

    for imported in [1, 0] {
        let report = run(&mut db, pages.clone());
        assert_eq!(
            (report.status, report.imported_count, report.pending_count),
            ("completed", imported, 2)
        );
        assert!(scalar::<bool>(
            &db,
            "SELECT id=1 AND bank_account_id=1 AND amount=12.30
            AND kind='expense' AND currency='EUR' AND balance_after_amount=87.70
            FROM ledger_banktransaction ORDER BY id LIMIT 1"
        ));
        assert_eq!(
            scalar::<String>(&db, "SELECT verified_daily_closes FROM ledger_bankaccount"),
            r#"{"2024-06-10":"91.15"}"#
        );
    }
}

#[test]
fn reserved_fallbacks_survive_later_exact_matches_and_replays() {
    let mut db = database();
    let mut base = movement("", "3.45", "957.5");
    run(&mut db, vec![page(std::slice::from_ref(&base))]);
    let original = scalar::<String>(&db, "SELECT remote_id FROM ledger_banktransaction");
    base.as_object_mut()
        .unwrap()
        .remove("balance_after_transaction");
    let pages = vec![
        Ok(json!({"transactions":[base], "continuation_key":"next"})),
        page(&[movement("", "3.45", "957.50")]),
    ];
    for imported in [1, 0] {
        let report = run(&mut db, pages.clone());
        assert_eq!(
            (report.status, report.imported_count, report.pending_count),
            ("completed", imported, 2)
        );
        assert_eq!(
            scalar::<String>(
                &db,
                "SELECT remote_id FROM ledger_banktransaction
            WHERE id=1 AND balance_after_amount=957.50"
            ),
            original
        );
        assert!(scalar::<bool>(
            &db,
            "SELECT balance_after_amount IS NULL FROM ledger_banktransaction WHERE id=2"
        ));
    }
}

#[test]
fn rejected_balance_change_rolls_back_other_changes_on_the_same_page() {
    let mut db = database();
    run(
        &mut db,
        vec![page(&[
            movement("first", "1", "1"),
            movement("second", "1", "2"),
        ])],
    );
    db.execute_batch(
        "CREATE TRIGGER reject_second_balance BEFORE UPDATE OF balance_after_amount ON ledger_banktransaction
         WHEN OLD.id=2 BEGIN SELECT RAISE(IGNORE); END;",
    ).unwrap();
    let result = run(
        &mut db,
        vec![page(&[
            movement("first", "1", "3"),
            movement("second", "1", "4"),
        ])],
    );
    assert_eq!(result.status, "failed");
    assert_eq!(
        scalar::<i64>(
            &db,
            "SELECT COUNT(*) FROM ledger_banktransaction
         WHERE balance_after_amount=id AND NOT balance_after_conflicted"
        ),
        2
    );
}

#[test]
fn deferred_balance_refresh_must_fit_the_whole_day_to_verify_a_close() {
    for (after, expected) in [
        ("11", json!({"2024-06-09":"10.00"})),
        ("16", json!({"2024-06-09":"10.00", "2024-06-10":"16.00"})),
    ] {
        let mut db = database();
        let initial = run(&mut db, vec![page(&[movement("", "3.45", "12")])]);
        assert_eq!(initial.status, "completed");
        let mut previous = movement("previous", "1", "10");
        previous["booking_date"] = json!("2024-06-09");
        let result = run(
            &mut db,
            vec![page(&[
                movement("", "3.45", "15"),
                movement("new", "1", after),
                previous,
            ])],
        );
        assert_eq!((result.status, result.pending_count), ("completed", 3));
        assert!(scalar::<bool>(
            &db,
            "SELECT balance_after_amount=15 FROM ledger_banktransaction WHERE id=1"
        ));
        let closes = scalar::<String>(&db, "SELECT verified_daily_closes FROM ledger_bankaccount");
        assert_eq!(serde_json::from_str::<Value>(&closes).unwrap(), expected);
    }
}

#[test]
fn deferred_alias_cannot_use_an_unconfirmed_historical_balance_for_a_close() {
    let mut db = database();
    let initial = run(
        &mut db,
        vec![page(&[
            movement("", "3.45", "12"),
            movement("", "3.45", "15.45"),
        ])],
    );
    assert_eq!(initial.pending_count, 2);
    // Either old purchase could be the reported one. The old 12 would imply a false close of 13.
    let result = run(
        &mut db,
        vec![page(&[
            movement("", "3.45", "20"),
            movement("new", "1", "13"),
        ])],
    );
    assert_eq!((result.status, result.pending_count), ("completed", 3));
    assert!(scalar::<bool>(
        &db,
        "SELECT balance_after_amount=12 FROM ledger_banktransaction WHERE id=1"
    ));
    assert_eq!(
        scalar::<String>(&db, "SELECT verified_daily_closes FROM ledger_bankaccount"),
        "{}"
    );
}

#[test]
fn rejected_checkpoint_preserves_committed_pages_and_rolls_back_deferred_balance_refresh() {
    let mut db = database();
    run(&mut db, vec![page(&[movement("", "3.45", "12")])]);
    db.execute_batch(
        "UPDATE ledger_bankaccount SET last_transaction_date=NULL;
         CREATE TRIGGER reject_checkpoint BEFORE UPDATE OF last_transaction_date ON ledger_bankaccount
         BEGIN SELECT RAISE(IGNORE); END;",
    ).unwrap();

    let pages = vec![page(&[
        movement("", "3.45", "15"),
        movement("new", "1", "16"),
    ])];
    let failure = run(&mut db, pages.clone());
    assert_eq!(failure.status, "failed");
    assert_eq!(
        scalar::<i64>(&db, "SELECT COUNT(*) FROM ledger_banktransaction"),
        2
    );
    assert!(scalar::<bool>(
        &db,
        "SELECT balance_after_amount=12 FROM ledger_banktransaction WHERE id=1"
    ));
    assert!(scalar::<bool>(
        &db,
        "SELECT last_transaction_date IS NULL FROM ledger_bankaccount"
    ));

    db.execute_batch("DROP TRIGGER reject_checkpoint;").unwrap();
    let retry = run(&mut db, pages);
    assert_eq!(
        (retry.status, retry.imported_count, retry.pending_count),
        ("completed", 0, 2)
    );
    assert!(scalar::<bool>(
        &db,
        "SELECT balance_after_amount=15 FROM ledger_banktransaction WHERE id=1"
    ));
    assert!(scalar::<bool>(
        &db,
        "SELECT last_transaction_date='2024-06-11' FROM ledger_bankaccount"
    ));
}

#[test]
fn ignored_insert_cannot_reuse_the_previous_row_or_advance_the_account() {
    let mut db = database();
    db.execute_batch(
        "CREATE TRIGGER skip_movement BEFORE INSERT ON ledger_banktransaction
        WHEN NEW.amount=4 BEGIN SELECT RAISE(IGNORE); END;",
    )
    .unwrap();
    let result = run(
        &mut db,
        vec![page(&[
            movement("first", "1", "1"),
            movement("ignored", "4", "5"),
        ])],
    );
    assert_eq!(result.status, "failed");
    assert_eq!(
        scalar::<i64>(&db, "SELECT COUNT(*) FROM ledger_banktransaction"),
        0
    );
    assert!(scalar::<bool>(
        &db,
        "SELECT last_transaction_date IS NULL AND verified_daily_closes='{}'
        FROM ledger_bankaccount"
    ));
}

#[test]
fn rejected_state_transitions_never_report_success_or_leave_a_half_written_queue() {
    let mut db = database();
    db.execute_batch(
        "CREATE TRIGGER reject_state BEFORE UPDATE OF sync_status ON ledger_bankconnection
        BEGIN SELECT RAISE(IGNORE); END;",
    )
    .unwrap();
    assert!(begin_connection_sync(&mut db, 1, NOW).is_err());
    assert_eq!(
        scalar::<i64>(&db, "SELECT COUNT(*) FROM ledger_banksyncrun"),
        0
    );

    db.execute_batch(
        "DROP TRIGGER reject_state;
        CREATE TRIGGER reject_error BEFORE UPDATE OF sync_status ON ledger_bankconnection
        WHEN NEW.sync_status='error' BEGIN SELECT RAISE(IGNORE); END;",
    )
    .unwrap();
    let report = run(&mut db, vec![Err(BankApiError::transport())]);
    assert_eq!(report.status, "failed");
    assert!(!report.error.is_empty());
    assert!(scalar::<bool>(
        &db,
        "SELECT status='running' AND finished_at IS NULL FROM ledger_banksyncrun"
    ));
    assert!(scalar::<bool>(
        &db,
        "SELECT status='authorized' AND sync_status='syncing' FROM ledger_bankconnection"
    ));

    db.execute_batch("DROP TRIGGER reject_error;
         UPDATE ledger_bankconnection SET status='disconnected',sync_status='idle',last_error='revoked'").unwrap();
    let mut provider = Provider(Vec::new().into_iter());
    let revoked = sync_claimed_run(
        &mut db,
        report.run_id,
        &mut provider,
        NaiveDate::from_ymd_opt(2024, 6, 11).unwrap(),
    )
    .unwrap();
    assert_eq!(revoked.status, "failed");
    assert_eq!(revoked.error, bank_sync::UNAVAILABLE_ERROR);
    assert!(scalar::<bool>(
        &db,
        "SELECT status='disconnected' AND last_error='revoked' FROM ledger_bankconnection"
    ));
    assert!(scalar::<bool>(
        &db,
        "SELECT status='failed' AND finished_at IS NOT NULL FROM ledger_banksyncrun"
    ));
}

#[test]
fn creation_never_infers_links_from_names_and_rolls_back_rejected_links() {
    let mut db = database();
    db.execute_batch(
        "INSERT INTO ledger_account (name,kind,opening_balance,active,color,created_at)
         VALUES ('Caja %_X','checking',0,1,'',CURRENT_TIMESTAMP),
                ('Caja ABCX','checking',0,1,'',CURRENT_TIMESTAMP);",
    )
    .unwrap();
    let mut session = json!({"session_id":"new","accounts":[
        {"uid":"new-1","name":"First","currency":"EUR"},
        {"uid":"new-2","name":" Test   bank ","currency":"EUR"}
    ]});
    create_connection(&mut db, &session, "Caja %_X", "ES").unwrap();
    assert_eq!(
        scalar::<i64>(
            &db,
            "SELECT account_id FROM ledger_bankaccount WHERE remote_uid='new-1'"
        ),
        4
    );
    assert_eq!(
        scalar::<String>(&db, "SELECT name FROM ledger_account WHERE id=5"),
        "Test bank 2"
    );
    assert_eq!(
        scalar::<String>(
            &db,
            "SELECT display_name FROM ledger_bankaccount WHERE remote_uid='new-2'"
        ),
        " Test   bank "
    );

    session["session_id"] = json!("rejected");
    session["accounts"][0]["uid"] = json!("fresh");
    for id in ["fresh", "bank", "ignored"] {
        session["accounts"][1]["uid"] = json!(id);
        if id == "ignored" {
            db.execute_batch(
                "CREATE TRIGGER skip_link BEFORE INSERT ON ledger_bankaccount
              WHEN NEW.remote_uid='ignored' BEGIN SELECT RAISE(IGNORE); END;",
            )
            .unwrap();
        }
        assert!(create_connection(&mut db, &session, "Unrelated", "ES").is_err());
        assert_eq!(
            scalar::<i64>(&db, "SELECT count(*) FROM ledger_bankconnection"),
            2
        );
        assert_eq!(
            scalar::<i64>(&db, "SELECT count(*) FROM ledger_bankaccount"),
            3
        );
        assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM ledger_account"), 5);
    }
}

#[test]
fn matching_keeps_account_ownership_and_previous_review_decisions() {
    let mut db = database();
    let other = json!({"session_id":"other","accounts":[{"uid":"other","currency":"EUR"}]});
    create_connection(&mut db, &other, "Other", "ES").unwrap();
    let imported = movement("first", "3.45", "100");
    run(&mut db, vec![page(std::slice::from_ref(&imported))]);
    db.execute_batch(
        "INSERT INTO ledger_transaction(kind,amount,date,description,notes,source,fingerprint,
            archived,created_at,updated_at,account_id,allocation_revision)
         SELECT kind,amount,booking_date,description,'','enable_banking',fingerprint,0,created_at,created_at,1,0
         FROM ledger_banktransaction WHERE id=1;
         UPDATE ledger_banktransaction SET transaction_id=1,status='imported' WHERE id=1;
         INSERT INTO ledger_banktransaction(bank_account_id,remote_id,booking_date,description,amount,kind,
            currency,fingerprint,balance_after_currency,balance_after_conflicted,
            possible_duplicate,possible_transfer,status,raw_summary,created_at)
         SELECT 2,remote_id,'2024-06-08',description,amount,'expense',currency,fingerprint,'',0,0,0,'ignored','{}',created_at
         FROM ledger_banktransaction WHERE id=1;",
    ).unwrap();
    let pages = vec![page(&[imported, movement("next", "3.45", "103.45")])];
    for count in [1, 0] {
        let report = run(&mut db, pages.clone());
        assert_eq!(
            (report.status, report.imported_count, report.pending_count),
            ("completed", count, 1)
        );
        assert!(scalar::<bool>(
            &db,
            "SELECT status='imported' AND transaction_id=1 AND bank_account_id=1
            FROM ledger_banktransaction WHERE id=1"
        ));
        assert!(scalar::<bool>(
            &db,
            "SELECT status='ignored' AND bank_account_id=2
            FROM ledger_banktransaction WHERE id=2"
        ));
        assert!(scalar::<bool>(
            &db,
            "SELECT possible_duplicate AND possible_transfer AND bank_account_id=1
            AND status='pending' AND transaction_id IS NULL FROM ledger_banktransaction WHERE id=3"
        ));
        assert_eq!(
            scalar::<i64>(&db, "SELECT count(*) FROM ledger_transaction"),
            1
        );
    }
}

#[test]
fn transfer_hint_requires_another_account_within_two_days() {
    let mut db = database();
    let mut debit = movement("first", "3.45", "100");
    debit["credit_debit_indicator"] = json!("DBIT");
    run(&mut db, vec![page(&[debit])]);
    let other = json!({"session_id":"other","accounts":[{"uid":"other","currency":"EUR"}]});
    create_connection(&mut db, &other, "Other", "ES").unwrap();
    for (account, day, expected) in [(1, 10, false), (2, 7, false), (2, 12, true), (2, 13, false)] {
        db.execute(
            "UPDATE ledger_banktransaction SET bank_account_id=?1, booking_date=?2 WHERE id=1",
            rusqlite::params![account, format!("2024-06-{day:02}")],
        )
        .unwrap();
        let credit = movement(&format!("credit-{day}"), "3.45", "103.45");
        let report = run(&mut db, vec![page(&[credit])]);
        assert_eq!(report.imported_count, 1);
        assert_eq!(
            scalar::<bool>(
                &db,
                "SELECT possible_transfer FROM ledger_banktransaction ORDER BY id DESC LIMIT 1"
            ),
            expected
        );
    }
}

#[test]
fn unidentified_history_waits_for_a_legacy_id_instead_of_duplicating_a_row() {
    let mut db = database();
    let mut entry = movement("", "3.45", "12");
    entry
        .as_object_mut()
        .unwrap()
        .remove("balance_after_transaction");
    run(&mut db, vec![page(std::slice::from_ref(&entry))]);
    db.execute_batch("UPDATE ledger_banktransaction SET remote_id='fallback:old', raw_summary='{}', status='ignored'").unwrap();

    let failed = run(&mut db, vec![page(std::slice::from_ref(&entry))]);
    assert_eq!(failed.status, "failed");
    assert!(failed.error.contains("movimiento histórico"));
    entry["transaction_id"] = json!("fallback:old");
    let retry = run(&mut db, vec![page(&[entry])]);
    assert_eq!(
        (retry.status, retry.imported_count, retry.pending_count),
        ("completed", 0, 0)
    );
    assert_eq!(
        scalar::<i64>(&db, "SELECT COUNT(*) FROM ledger_banktransaction"),
        1
    );
    assert!(scalar::<bool>(
        &db,
        "SELECT id=1 AND status='ignored' AND remote_id<>'fallback:old' FROM ledger_banktransaction"
    ));
}

#[test]
fn unsupported_booked_money_aborts_the_whole_page() {
    let mut db = database();
    for (amount, currency, reason) in [
        ("0.00", "EUR", "importe cero"),
        ("10", "GBP", "movimiento en GBP"),
        ("10", "eur", "No se pudo sincronizar"),
        ("1000000000000", "EUR", "No se pudo sincronizar"),
        ("1.233", "EUR", "No se pudo sincronizar"),
    ] {
        let mut invalid = movement("invalid", amount, "0");
        invalid["transaction_amount"]["currency"] = json!(currency);
        let report = run(&mut db, vec![page(&[movement("first", "1", "1"), invalid])]);
        assert_eq!(report.status, "failed");
        assert!(report.error.contains(reason), "{}", report.error);
        assert_eq!(
            scalar::<i64>(&db, "SELECT COUNT(*) FROM ledger_banktransaction"),
            0
        );
    }
}

#[test]
fn conflicts_cannot_rewrite_identity_or_restore_an_unreliable_balance() {
    let mut db = database();
    let entry = movement("same", "3.45", "10.00");
    let report = run(
        &mut db,
        vec![page(&[entry.clone(), movement("same", "3.45", "11.00")])],
    );
    assert_eq!((report.imported_count, report.pending_count), (1, 1));
    let replay = run(&mut db, vec![page(&[entry])]);
    assert_eq!(
        (replay.status, replay.imported_count, replay.pending_count),
        ("completed", 0, 1)
    );
    assert!(scalar::<bool>(
        &db,
        "SELECT balance_after_conflicted AND balance_after_amount IS NULL
        AND balance_after_currency='' FROM ledger_banktransaction"
    ));
    let invalid = run(&mut db, vec![page(&[movement("same", "3.46", "11.00")])]);
    assert_eq!(invalid.status, "failed");
    assert!(invalid.error.contains("reutilizó una referencia"));
    assert!(scalar::<bool>(
        &db,
        "SELECT amount=3.45 AND id=1 FROM ledger_banktransaction"
    ));
}

#[test]
fn another_connection_can_revoke_the_run_while_a_provider_response_is_in_flight() {
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum During {
        Balance,
        EmptyBalance,
        SecondPage,
    }

    struct RevokingProvider {
        other: Connection,
        during: During,
    }

    impl RevokingProvider {
        fn revoke(&mut self) {
            assert_eq!(
                bank_sync::mark_disconnected(&mut self.other, 1, "synthetic", NOW).unwrap(),
                Some(1)
            );
        }
    }

    impl BankApi for RevokingProvider {
        fn balances(&mut self, uid: &str) -> Result<Value, BankApiError> {
            assert_eq!(uid, "bank");
            if self.during != During::SecondPage {
                self.revoke();
                if self.during == During::EmptyBalance {
                    return Ok(json!({"balances":[]}));
                }
            }
            Ok(
                json!({"balances":[{"balance_type":"CLBD","balance_amount":{"amount":"50","currency":"EUR"}}]}),
            )
        }

        fn transactions(
            &mut self,
            uid: &str,
            _: &str,
            cursor: Option<&str>,
        ) -> Result<Value, BankApiError> {
            assert_eq!(uid, "bank");
            assert_eq!(
                self.during,
                During::SecondPage,
                "the run was revoked before the transaction request"
            );
            if cursor.is_none() {
                return Ok(
                    json!({"transactions":[movement("first","1","1")],"continuation_key":"page two"}),
                );
            }
            assert_eq!(cursor, Some("page two"));
            assert_eq!(
                scalar::<i64>(&self.other, "SELECT COUNT(*) FROM ledger_banktransaction"),
                1
            );
            self.revoke();
            page(&[movement("too late", "2", "3")])
        }
    }

    for during in [During::Balance, During::EmptyBalance, During::SecondPage] {
        let (db, other) = support::shared_connections(&format!("revoke-{during:?}"));
        let mut db = seed(db);
        let mut provider = RevokingProvider { other, during };
        let result = run_with(&mut db, &mut provider);
        assert_eq!(
            (result.status, result.error.as_str()),
            ("failed", bank_sync::DISCONNECTED_ERROR)
        );
        assert_eq!(
            scalar::<bool>(&db, "SELECT remote_balance IS NULL FROM ledger_bankaccount"),
            during != During::SecondPage
        );
        assert!(scalar::<bool>(
            &db,
            "SELECT last_transaction_date IS NULL FROM ledger_bankaccount"
        ));
        assert_eq!(
            scalar::<i64>(&db, "SELECT COUNT(*) FROM ledger_banktransaction"),
            i64::from(during == During::SecondPage)
        );
    }
}

#[test]
fn revoked_authorization_takes_precedence_over_a_malformed_movement() {
    struct ExpiringProvider(Connection);

    impl BankApi for ExpiringProvider {
        fn balances(&mut self, _: &str) -> Result<Value, BankApiError> {
            Ok(json!({"balances":[]}))
        }
        fn transactions(
            &mut self,
            _: &str,
            _: &str,
            _: Option<&str>,
        ) -> Result<Value, BankApiError> {
            self.0
                .execute(
                    "UPDATE ledger_bankconnection SET status='needs_reconnect' WHERE id=1",
                    [],
                )
                .unwrap();
            page(&[movement("first", "1", "1"), Value::Null])
        }
    }

    let (db, other) = support::shared_connections("revoked-invalid");
    let mut db = seed(db);
    let result = run_with(&mut db, &mut ExpiringProvider(other));
    assert_eq!(
        (result.status, result.error.as_str()),
        ("failed", CANCELLED_ERROR)
    );
    assert_eq!(
        scalar::<String>(&db, "SELECT status FROM ledger_bankconnection"),
        "needs_reconnect"
    );
    assert_eq!(
        scalar::<i64>(&db, "SELECT COUNT(*) FROM ledger_banktransaction"),
        0
    );
    assert!(scalar::<bool>(
        &db,
        "SELECT last_transaction_date IS NULL FROM ledger_bankaccount"
    ));
}

#[test]
fn an_unrepresentable_lookback_fails_the_run_without_requesting_movements() {
    let mut db = database();
    let (claim, _) = begin_connection_sync(&mut db, 1, NOW).unwrap();
    let mut provider = Provider(Vec::new().into_iter());
    let report = sync_claimed_run(&mut db, claim.id, &mut provider, NaiveDate::MIN).unwrap();
    assert_eq!(report.status, "failed");
    assert_eq!(
        scalar::<String>(&db, "SELECT sync_status FROM ledger_bankconnection"),
        "error"
    );
    assert!(scalar::<bool>(
        &db,
        "SELECT last_transaction_date IS NULL FROM ledger_bankaccount"
    ));
}

#[test]
fn the_last_allowed_page_can_complete_with_an_empty_cursor() {
    let mut db = database();
    let mut pages: Vec<_> = (1..100)
        .map(|id| Ok(json!({"transactions":[],"continuation_key":id.to_string()})))
        .collect();
    pages.push(Ok(
        json!({"transactions":[movement("last","1","5")],"continuation_key":""}),
    ));
    let report = run(&mut db, pages);
    assert_eq!(
        (report.status, report.imported_count, report.pending_count),
        ("completed", 1, 1)
    );
    assert!(scalar::<bool>(
        &db,
        "SELECT last_transaction_date='2024-06-11' FROM ledger_bankaccount"
    ));
}

#[test]
fn cancellation_between_pages_preserves_the_terminal_record() {
    let mut db = database();
    db.execute_batch("CREATE TRIGGER cancel AFTER INSERT ON ledger_banktransaction BEGIN
        UPDATE ledger_banksyncrun SET status='failed',error='cancelled' WHERE status='running';
        UPDATE ledger_bankconnection SET status='disconnected',sync_status='idle',sync_started_at=NULL;
        END;").unwrap();
    let report = run(
        &mut db,
        vec![Ok(
            json!({"transactions":[movement("first","1","12")],"continuation_key":"next"}),
        )],
    );
    assert_eq!(
        (report.status, report.error.as_str()),
        ("failed", "cancelled")
    );
    assert_eq!(
        scalar::<i64>(&db, "SELECT COUNT(*) FROM ledger_banktransaction"),
        1
    );
    assert!(scalar::<bool>(
        &db,
        "SELECT last_transaction_date IS NULL FROM ledger_bankaccount"
    ));
    let mut api = Provider(Vec::new().into_iter());
    let replay = sync_claimed_run(&mut db, report.run_id, &mut api, NaiveDate::MIN).unwrap();
    assert_eq!(replay.error, CANCELLED_ERROR);
}

#[test]
fn clock_and_rate_errors_preserve_authorization_but_revocation_requires_reconnect() {
    for (status, clock_skew, expected, message) in [
        (Some(401), true, "authorized", BANK_CLOCK_ERROR),
        (Some(429), false, "authorized", "límite de consultas"),
        (None, false, "authorized", "No se pudo sincronizar"),
        (Some(403), false, "needs_reconnect", "HTTP 403"),
        (Some(404), false, "needs_reconnect", "HTTP 404"),
    ] {
        let mut db = database();
        let report = run(
            &mut db,
            vec![Err(BankApiError {
                status,
                clock_skew,
                retry_after_secs: None,
            })],
        );
        assert_eq!(report.status, "failed");
        assert!(report.error.contains(message));
        assert_eq!(
            scalar::<String>(&db, "SELECT status FROM ledger_bankconnection"),
            expected
        );
        assert_eq!(
            scalar::<String>(&db, "SELECT last_error FROM ledger_bankconnection"),
            report.error
        );
    }
}

#[test]
fn malformed_pages_and_non_progressing_cursors_cannot_advance_the_checkpoint() {
    let repeated = json!({"transactions":[], "continuation_key":"again"});
    for pages in [
        vec![Ok(json!({}))],
        vec![Ok(json!({"transactions":[], "continuation_key":false}))],
        vec![Ok(json!({"transactions":[], "continuation_key":" "}))],
        vec![Ok(repeated.clone()), Ok(repeated)],
        (0..100)
            .map(|id| Ok(json!({"transactions":[], "continuation_key":id.to_string()})))
            .collect(),
    ] {
        let mut db = database();
        assert_eq!(run(&mut db, pages).status, "failed");
        assert!(scalar::<bool>(
            &db,
            "SELECT last_transaction_date IS NULL FROM ledger_bankaccount"
        ));
    }
}

#[test]
fn quarantines_both_versions_on_a_page_and_imports_other_entries_once() {
    let mut db = database();
    let first = movement("collision", "1", "10");
    let other = movement("other", "2", "12");
    let pages = vec![
        Ok(
            json!({"transactions":[first, movement("collision", "3", "11"), other],
            "continuation_key":"next"}),
        ),
        page(&[first.clone(), movement("later", "4", "16")]),
    ];
    for _ in 0..2 {
        let report = run(&mut db, pages.clone());
        assert_eq!(report.status, "failed");
        assert!(report.error.contains("importe"));
        assert!(scalar::<bool>(
            &db,
            "SELECT COUNT(*)=2 AND SUM(amount)=6 FROM ledger_banktransaction"
        ));
        assert!(scalar::<bool>(
            &db,
            "SELECT last_transaction_date IS NULL FROM ledger_bankaccount"
        ));
    }
    let recovered = run(
        &mut db,
        vec![page(&[first, other, movement("later", "4", "16")])],
    );
    assert_eq!(
        (recovered.status, recovered.imported_count),
        ("completed", 1)
    );
}

#[test]
fn conflicts_across_pages_or_with_history_keep_the_original_and_allow_other_entries() {
    let mut db = database();
    let first = movement("repeat", "1", "10");
    let mut changed = first.clone();
    changed["booking_date"] = json!("2024-06-09");
    let report = run(
        &mut db,
        vec![
            Ok(json!({"transactions":[first], "continuation_key":"next"})),
            page(&[changed.clone(), movement("other", "2", "12")]),
        ],
    );
    assert!(report.error.contains("fecha"));
    let retry = run(
        &mut db,
        vec![page(&[changed, movement("third", "3", "15")])],
    );
    assert!(retry.error.contains("fecha"));
    assert!(scalar::<bool>(
        &db,
        "SELECT COUNT(*)=3 AND MIN(booking_date)='2024-06-10' FROM ledger_banktransaction"
    ));
    assert!(scalar::<bool>(
        &db,
        "SELECT last_transaction_date IS NULL FROM ledger_bankaccount"
    ));
}

#[test]
fn booked_transfer_enrichment_preserves_review_and_rejects_other_changes() {
    let mut db = database();
    let mut original = movement("transfer", "3.45", "10");
    original["creditor_account"] = json!({"iban":"synthetic"});
    original["bank_transaction_code"] = json!({"code":"transfer"});
    original["value_date"] = json!("2024-06-10");
    original["remittance_information"] = json!(["Initial"]);
    original["debtor"] = Value::Null;
    run(&mut db, vec![page(std::slice::from_ref(&original))]);
    db.execute("UPDATE ledger_banktransaction SET status='ignored'", [])
        .unwrap();
    let mut revised = original.clone();
    revised["creditor"] = json!({"name":"A","postal_address":null});
    revised["debtor"] = json!({"name":"B"});
    revised["remittance_information"] = json!(["Final"]);
    let pages = vec![
        Ok(
            json!({"transactions":[revised, movement("new", "2", "12")], "continuation_key":"next"}),
        ),
        page(std::slice::from_ref(&revised)),
    ];
    for expected in [1, 0] {
        let report = run(&mut db, pages.clone());
        assert_eq!(
            (report.status, report.imported_count),
            ("completed", expected)
        );
    }
    assert!(scalar::<bool>(
        &db,
        "SELECT status='ignored' AND description='Initial · Café' FROM ledger_banktransaction WHERE id=1"
    ));
    for (a, b) in [(&original, &revised), (&revised, &original)] {
        let pages = vec![
            Ok(json!({"transactions":[a], "continuation_key":"next"})),
            page(std::slice::from_ref(b)),
        ];
        assert!(run(&mut db, pages).error.contains("concepto"));
    }
    for (field, value) in [
        ("creditor", json!({"name":"Different"})),
        ("value_date", json!("2024-06-09")),
        ("creditor_account", json!({"iban":"different"})),
        ("debtor", json!({"name":"B", "private_id":"changed"})),
        ("bank_transaction_code", json!({"code":"another"})),
        ("transaction_amount", json!({"amount":"4","currency":"EUR"})),
        ("credit_debit_indicator", json!("DBIT")),
    ] {
        let mut changed = revised.clone();
        changed[field] = value;
        assert_eq!(
            run(&mut db, vec![page(&[changed])]).status,
            "failed",
            "{field}"
        );
    }
    assert_eq!(
        scalar::<i64>(&db, "SELECT COUNT(*) FROM ledger_banktransaction"),
        2
    );
}

#[test]
fn same_amount_and_day_without_corroborating_data_cannot_hide_a_second_purchase() {
    let mut db = database();
    let mut first = movement("reused", "3.45", "10");
    run(&mut db, vec![page(std::slice::from_ref(&first))]);
    first["note"] = json!("Another merchant");
    let conflict = run(&mut db, vec![page(&[first])]);
    assert!(conflict.error.contains("concepto"));
    assert!(scalar::<bool>(
        &db,
        "SELECT COUNT(*)=1 AND description='Café' FROM ledger_banktransaction"
    ));
}
