//! Connection lifecycle with a synthetic provider and the migrated ledger schema.
mod support;

use bank_sync::connections::{
    SessionApi,
    authorization::{self, AccountCounts, Authorization, Authorized, PersonalBank, Reason},
    create_connection,
    lifecycle::{BankConnection, Disconnect, SyncMode, SyncOutcome},
    sqlite_timestamp,
};
use bank_sync::{
    BankApiError, ClientError, DEFAULT_BUSY_TIMEOUT, DISCONNECTED_ERROR, EnableBankingClient,
    begin_connection_sync, configure_connection, enqueue_connection_sync, latest_sync_run,
    mark_disconnected,
};
use chrono::{DateTime, TimeDelta, Utc};
use rusqlite::Connection;
use serde_json::{Value, json};
use support::{install_schema, scalar};

#[derive(Default)]
struct Sessions<'a> {
    issued: Option<Value>,
    previous: Option<Value>,
    revoked: Vec<String>,
    revoke_error: Option<u16>,
    during_exchange: Option<&'a mut dyn FnMut()>,
    during_revoke: Option<&'a mut dyn FnMut()>,
}

impl Sessions<'_> {
    fn finish(&mut self, db: &mut Connection, state: &Value) -> authorization::Completion {
        authorization::complete_detailed(db, state, Some("confirmation"), || Ok(self))
    }
}

impl SessionApi for &mut Sessions<'_> {
    fn exchange(&mut self, code: &str) -> Result<Value, BankApiError> {
        assert_eq!(code, "confirmation");
        if let Some(action) = &mut self.during_exchange {
            action();
        }
        self.issued.take().ok_or_else(BankApiError::transport)
    }

    fn history(&mut self, id: &str) -> Result<Value, BankApiError> {
        assert_eq!(id, "original");
        self.previous.take().ok_or_else(BankApiError::transport)
    }

    fn revoke(&mut self, id: &str) -> Result<(), BankApiError> {
        self.revoked.push(id.to_owned());
        if let Some(action) = &mut self.during_revoke {
            action();
        }
        match self.revoke_error {
            None => Ok(()),
            status => Err(BankApiError {
                status,
                clock_skew: false,
                retry_after_secs: None,
            }),
        }
    }
}

fn no_client() -> Result<EnableBankingClient, ClientError> {
    panic!("provider must not be initialized")
}

fn initial_session() -> Value {
    json!({"session_id":"original", "accounts":[{"uid":"first", "currency":"EUR"}]})
}

fn setup(db: &mut Connection) -> BankConnection {
    configure_connection(db, DEFAULT_BUSY_TIMEOUT).unwrap();
    install_schema(db);
    create_connection(db, &initial_session(), "Banco", "PT").unwrap();
    BankConnection::load(db, 1).unwrap().unwrap()
}

#[test]
fn personal_directory_respects_application_market_and_consent_limits() {
    let app =
        json!({"active":true,"countries":["FR","it","FR","bad",null, "12"],"services":["AIS"]});
    assert_eq!(authorization::countries(&app), ["FR", "IT"]);
    for malformed in [json!({}), json!([]), json!({"aspsps":null})] {
        assert!(authorization::directory(&malformed, "FR").is_none());
    }
    let entries = authorization::directory(&json!({"aspsps":[
        {"name":"Zeta","country":"FR","psu_types":["personal"],"maximum_consent_validity":15552000},
        {"name":"Zeta","country":"DE","psu_types":["personal"],"maximum_consent_validity":600},
        {"name":"alfa","country":"FR","psu_types":["business","personal"],"maximum_consent_validity":3600},
        {"name":"alfa","country":"FR","psu_types":["personal"],"maximum_consent_validity":7200},
        {"name":"Company","country":"FR","psu_types":["business"],"maximum_consent_validity":1200},
        {"name":"Other","country":"FR","psu_types":["personal"],"maximum_consent_validity":0},
        {"name":"Excessive","country":"FR","psu_types":["personal"],"maximum_consent_validity":i64::MAX},
        {"name":"Missing","country":"FR","psu_types":["personal"]}, {}, null
    ]}),"FR").unwrap();
    assert_eq!(
        entries,
        [
            PersonalBank {
                name: "alfa".into(),
                consent_seconds: 3600
            },
            PersonalBank {
                name: "Zeta".into(),
                consent_seconds: 180 * 86400
            }
        ]
    );
}

#[test]
fn callback_checks_institution_and_accepts_only_eur_accounts() {
    let mut db = Connection::open_in_memory().unwrap();
    install_schema(&db);
    let state = json!({"name":"Example","country":"FR"});
    for (name, country) in [("Other", "FR"), ("Example", "DE"), ("Example", "FR")] {
        let session = json!({"session_id":"issued","aspsp":{"country":country,"name":name},
            "accounts":[{"uid":"usd","currency":"USD"},{"uid":"eur","currency":"EUR","account_id":{"iban":"FR001"}}]});
        let mut provider = Sessions {
            issued: Some(session),
            ..Default::default()
        };
        let result =
            authorization::complete(&mut db, &state, Some("confirmation"), || Ok(&mut provider));
        if name == "Example" && country == "FR" {
            assert_eq!(result, Ok(Authorized::Connected));
            assert!(provider.revoked.is_empty());
        } else {
            assert!(result.is_err());
            assert_eq!(provider.revoked, ["issued"]);
            assert_eq!(
                scalar::<i64>(&db, "SELECT count(*) FROM ledger_bankconnection"),
                0
            );
        }
    }
    assert!(scalar::<bool>(
        &db,
        "SELECT bank_country='FR' FROM ledger_bankconnection"
    ));
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM ledger_bankaccount"),
        1
    );
    assert!(scalar::<bool>(
        &db,
        "SELECT currency='EUR' FROM ledger_bankaccount"
    ));
}

#[test]
fn authorization_keeps_country_in_signed_state() {
    assert!(Authorization::new("   ", "PT").is_none());
    assert_eq!(
        Authorization::new(" Banco ", "  ")
            .unwrap()
            .state(" /cuentas "),
        json!({"name":"Banco","country":"ES","next_url":"/cuentas"})
    );
    assert_eq!(
        Authorization::new("Banco", " PT ").unwrap().state("  "),
        json!({"name":"Banco","country":"PT","next_url":""})
    );
}

#[test]
fn callback_distinguishes_empty_unidentified_and_unknown_without_guessing_a_currency() {
    let mut db = Connection::open_in_memory().unwrap();
    install_schema(&db);
    let state = Authorization::new("Banco", "PT").unwrap().state("");
    for (accounts, expected) in [
        (json!([]), Reason::Empty),
        (
            json!([{"currency":"USD"},{"currency":"CHF","uid":"foreign"}]),
            Reason::Currency,
        ),
        (
            json!([{"currency":"EUR"},{"currency":"EUR","uid":"  "}]),
            Reason::Unidentified,
        ),
        (json!([{"uid":"unknown"}]), Reason::Failed),
        (json!([{"currency":"XXX","uid":"unknown"}]), Reason::Failed),
        (
            json!([{"currency":"ZZZ"},{"currency":"USD"}]),
            Reason::Failed,
        ),
        (json!([{"currency":"EUR"},null]), Reason::Failed),
        (
            json!([{"currency":"EUR"},{"currency":"GBP"}]),
            Reason::Failed,
        ),
        (json!({}), Reason::Failed),
        (Value::Null, Reason::Failed),
        (
            json!([{"currency":"EUR","uid":"same"},{"currency":"EUR","uid":" same "}]),
            Reason::Duplicate,
        ),
        (
            json!([{"currency":"EUR","uid":"same"},{"currency":"GBP","uid":"same"}]),
            Reason::Duplicate,
        ),
        (
            json!([{"currency":"GBP","uid":"same"},{"currency":"EUR","uid":"same"}]),
            Reason::Duplicate,
        ),
    ] {
        let mut provider = Sessions {
            issued: Some(json!({"session_id":"discarded","accounts":accounts})),
            ..Default::default()
        };
        let error = provider.finish(&mut db, &state).unwrap_err();
        assert_eq!(error.0, expected);
        assert_eq!(provider.revoked, ["discarded"]);
    }
    assert!(scalar::<bool>(&db, "SELECT NOT EXISTS(SELECT 1 FROM ledger_bankconnection)
        AND NOT EXISTS(SELECT 1 FROM ledger_account) AND NOT EXISTS(SELECT 1 FROM ledger_bankaccount)
        AND NOT EXISTS(SELECT 1 FROM ledger_banksyncrun)"));
}

#[test]
fn duplicate_sessions_and_accounts_do_not_create_links_jobs_or_revoke_a_saved_session() {
    let mut db = Connection::open_in_memory().unwrap();
    setup(&mut db);
    db.execute_batch(
        "UPDATE ledger_bankconnection SET session_id='duplicate-case', status='needs_reconnect';
        UPDATE ledger_bankaccount SET identification_hash='stable'",
    )
    .unwrap();
    let state = Authorization::new("Banco", "PT").unwrap().state("");
    let renewal = reconnect_state(&db);
    for (request, session, revoked) in [
        (&state, replacement("duplicate-case"), false),
        (
            &state,
            json!({"session_id":" duplicate-case ","accounts":[{"uid":"new","currency":"EUR"}]}),
            false,
        ),
        (&state, replacement("unused"), true),
        (
            &state,
            json!({"session_id":"unused","accounts":[{"uid":"other","currency":"EUR"},
                {"uid":"rotated","currency":"EUR","identification_hash":"stable"}]}),
            true,
        ),
        (&renewal, replacement("duplicate-case"), false),
        (
            &renewal,
            json!({"session_id":"unused","accounts":[{"uid":"first","currency":"EUR"},{"uid":"first","currency":"EUR"}]}),
            true,
        ),
    ] {
        let mut provider = Sessions {
            issued: Some(session),
            ..Default::default()
        };
        let error = provider.finish(&mut db, request).unwrap_err();
        assert_eq!(error.0, Reason::Duplicate);
        assert_eq!(
            provider.revoked,
            if revoked { vec!["unused"] } else { vec![] }
        );
    }
    assert!(scalar::<bool>(&db, "SELECT (SELECT count(*) FROM ledger_account)=1
        AND (SELECT count(*) FROM ledger_bankaccount)=1 AND (SELECT count(*) FROM ledger_bankconnection)=1
        AND session_id='duplicate-case' AND status='needs_reconnect' FROM ledger_bankconnection"));
    assert!(latest_sync_run(&db, 1).unwrap().is_none());
}

#[test]
fn enqueue_failure_or_a_later_decision_never_revokes_or_queues_the_wrong_session() {
    for (trigger, reason, status, session) in [
        (
            "CREATE TRIGGER reject_job BEFORE INSERT ON ledger_banksyncrun
          BEGIN SELECT RAISE(FAIL,'synthetic queue failure'); END;",
            Reason::QueueFailed,
            "authorized",
            "saved",
        ),
        (
            "CREATE TRIGGER disconnect AFTER UPDATE OF session_id ON ledger_bankconnection
          BEGIN UPDATE ledger_bankconnection SET status='disconnected' WHERE id=NEW.id; END;",
            Reason::Changed,
            "disconnected",
            "saved",
        ),
        (
            "CREATE TRIGGER newer AFTER UPDATE OF session_id ON ledger_bankconnection
             WHEN NEW.session_id='saved' BEGIN
             UPDATE ledger_bankconnection SET session_id='newer' WHERE id=NEW.id; END;",
            Reason::Changed,
            "authorized",
            "newer",
        ),
    ] {
        let mut db = Connection::open_in_memory().unwrap();
        setup(&mut db);
        db.execute_batch("UPDATE ledger_bankconnection SET status='needs_reconnect'")
            .unwrap();
        db.execute_batch(trigger).unwrap();
        let state = reconnect_state(&db);
        let mut provider = Sessions {
            issued: Some(replacement("saved")),
            ..Default::default()
        };
        assert_eq!(provider.finish(&mut db, &state).unwrap_err().0, reason);
        assert!(provider.revoked.is_empty());
        let replay =
            authorization::complete_detailed(&mut db, &state, Some("confirmation"), no_client);
        assert_eq!(replay.unwrap_err().0, Reason::Changed);
        assert_eq!(
            scalar::<String>(&db, "SELECT status FROM ledger_bankconnection"),
            status
        );
        assert_eq!(
            scalar::<String>(&db, "SELECT session_id FROM ledger_bankconnection"),
            session
        );
        assert!(scalar::<bool>(
            &db,
            "SELECT sync_status='idle'
            AND authorized_until IS NULL FROM ledger_bankconnection"
        ));
        assert!(latest_sync_run(&db, 1).unwrap().is_none());
    }
}

#[test]
fn incomplete_or_mismatched_renewal_keeps_links_until_the_whole_replacement_is_confirmed() {
    let mut db = Connection::open_in_memory().unwrap();
    install_schema(&db);
    let original = json!({"session_id":"original","access":{"valid_until":"2026-04-04T12:00:00+02:00"},
        "accounts":[{"uid":"first","currency":"EUR","identification_hash":"A"},
                    {"uid":"second","currency":"EUR","identification_hash":"B"}]});
    create_connection(&mut db, &original, "Banco", "PT").unwrap();
    db.execute_batch("UPDATE ledger_bankconnection SET status='needs_reconnect'")
        .unwrap();
    let state = reconnect_state(&db);
    let mut provider = Sessions::default();
    let next = json!({"session_id":"multilink-case","aspsp":{"name":"BANCO","country":"pt"},
        "access":{"valid_until":"2027-01-03T03:04:05+01:00"},
        "accounts":[{"uid":"second","currency":"EUR"},{"uid":"rotated","currency":"EUR","identification_hash":"A"},
                    {"uid":"foreign","currency":"GBP"},{"uid":"unknown"}]});
    for (field, value) in [
        ("/aspsp/name", json!("Other")),
        ("/aspsp/country", json!("ES")),
        ("/accounts/1/uid", Value::Null),
        ("/accounts/1/identification_hash", json!("unrelated")),
    ] {
        let mut incomplete = next.clone();
        *incomplete.pointer_mut(field).unwrap() = value;
        provider.issued = Some(incomplete);
        let error = provider.finish(&mut db, &state).unwrap_err();
        assert_eq!(error.0, Reason::Changed);
        assert!(scalar::<bool>(
            &db,
            "SELECT status='needs_reconnect' AND session_id='original'
            AND authorized_until='2026-04-04 10:00:00' FROM ledger_bankconnection"
        ));
        assert!(scalar::<bool>(&db, "SELECT count(*)=2 FROM ledger_bankaccount
            WHERE account_id=id AND ((id=1 AND remote_uid='first') OR (id=2 AND remote_uid='second'))"));
        assert!(latest_sync_run(&db, 1).unwrap().is_none());
    }
    assert_eq!(provider.revoked, ["multilink-case"; 4]);
    provider.issued = Some(next);
    assert_eq!(
        provider.finish(&mut db, &state),
        Ok((
            Authorized::Reconnected,
            AccountCounts {
                linked: 2,
                skipped_currency: 1,
                skipped_other: 1
            }
        ))
    );
    assert!(scalar::<bool>(
        &db,
        "SELECT authorized_until='2027-01-03 02:04:05' AND session_id='multilink-case'
        AND status='authorized' FROM ledger_bankconnection"
    ));
    assert!(scalar::<bool>(
        &db,
        "SELECT count(*)=2 FROM ledger_bankaccount WHERE connection_id=1
        AND account_id=id AND ((id=1 AND remote_uid='rotated') OR (id=2 AND remote_uid='second'))"
    ));
    assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM ledger_account"), 2);
    assert_eq!(
        authorization::complete_detailed(&mut db, &state, Some("confirmation"), no_client)
            .unwrap_err()
            .0,
        Reason::Changed
    );
    assert_eq!(
        scalar::<i64>(
            &db,
            "SELECT count(*) FROM ledger_banksyncrun WHERE status='queued'"
        ),
        1
    );
}

#[test]
fn reconnect_window_includes_exactly_fourteen_days_and_keeps_stored_bank_details() {
    let mut db = Connection::open_in_memory().unwrap();
    let bank = setup(&mut db);
    let now = DateTime::parse_from_rfc3339("2026-03-19T13:12:34Z")
        .unwrap()
        .to_utc();
    assert!(bank.reconnect(now, |_| panic!("no deadline")).is_none());
    db.execute(
        "UPDATE ledger_bankconnection SET authorized_until='deadline'",
        [],
    )
    .unwrap();
    let bank = BankConnection::load(&db, 1).unwrap().unwrap();
    let limit = now + TimeDelta::days(14);
    assert!(bank.reconnect(now, |_| None).is_none());
    assert!(
        bank.reconnect(now, |_| Some(limit + TimeDelta::microseconds(1)))
            .is_none()
    );
    let request = bank
        .reconnect(now, |raw| {
            assert_eq!(raw, "deadline");
            Some(limit)
        })
        .unwrap();
    let mut state = request.state("");
    let revision = state
        .as_object_mut()
        .unwrap()
        .remove("reconnect_revision")
        .unwrap();
    let value = revision.as_str().unwrap();
    assert_eq!(value.len(), 64);
    assert!(value.bytes().all(|ch| ch.is_ascii_hexdigit()));
    assert_eq!(
        state,
        json!({"name":"Banco","country":"PT","reconnect_connection_id":1})
    );
    for (status, eligible) in [
        ("needs_reconnect", true),
        ("disconnected", true),
        ("pending", false),
    ] {
        db.execute("UPDATE ledger_bankconnection SET status=?1", [status])
            .unwrap();
        let bank = BankConnection::load(&db, 1).unwrap().unwrap();
        assert_eq!(
            bank.reconnect(now, |_| panic!("status already decides"))
                .is_some(),
            eligible
        );
    }
}

#[test]
fn callback_compensates_a_rejected_save_but_keeps_a_committed_session_if_enqueue_fails() {
    let mut db = Connection::open_in_memory().unwrap();
    install_schema(&db);
    let state = json!({"reconnect_connection_id":0});
    assert!(authorization::complete(&mut db, &state, None, no_client).is_err());
    let mut sessions = Sessions {
        issued: Some(json!({"session_id":"invalid","accounts":[{"uid":"x","currency":"USD"}]})),
        revoke_error: Some(503),
        ..Default::default()
    };
    let invalid =
        authorization::complete(&mut db, &state, Some("confirmation"), || Ok(&mut sessions));
    assert_eq!(
        invalid,
        Err("El banco no devolvió ninguna cuenta en EUR compatible. No se ha creado la conexión.")
    );
    assert_eq!(sessions.revoked, ["invalid"]);

    db.execute_batch(
        "CREATE TRIGGER reject_link BEFORE INSERT ON ledger_bankaccount
        BEGIN SELECT RAISE(FAIL,'synthetic link failure'); END;",
    )
    .unwrap();
    sessions.issued = Some(replacement("queue-case"));
    let rejected =
        authorization::complete(&mut db, &state, Some("confirmation"), || Ok(&mut sessions));
    assert_eq!(
        rejected,
        Err("No se pudo completar la conexión bancaria. Revisa Cuentas y vuelve a intentarlo.")
    );
    assert_eq!(sessions.revoked, ["invalid", "queue-case"]);
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM ledger_bankconnection"),
        0
    );
    assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM ledger_account"), 0);

    db.execute_batch(
        "DROP TRIGGER reject_link;
        CREATE TRIGGER reject_job BEFORE INSERT ON ledger_banksyncrun
        BEGIN SELECT RAISE(FAIL,'synthetic queue failure'); END;",
    )
    .unwrap();
    sessions.issued = Some(replacement("queue-case"));
    let failed =
        authorization::complete(&mut db, &state, Some("confirmation"), || Ok(&mut sessions));
    assert_eq!(
        failed,
        Err(
            "La autorización se completó, pero no se pudo iniciar la sincronización. Revisa Cuentas y vuelve a intentarlo."
        )
    );
    assert_eq!(sessions.revoked, ["invalid", "queue-case"]);
    assert!(scalar::<bool>(&db, "SELECT session_id='queue-case' AND bank_name='Banco'
        AND bank_country='ES' AND status='authorized' AND sync_status='idle' FROM ledger_bankconnection"));
    assert!(latest_sync_run(&db, 1).unwrap().is_none());

    db.execute_batch("DROP TRIGGER reject_job").unwrap();
    let bank = BankConnection::load(&db, 1).unwrap().unwrap();
    for _ in 0..2 {
        assert!(
            matches!(bank.sync(&mut db, SyncMode::Enqueue, no_client).unwrap(), SyncOutcome::Enqueued(job) if job.id == 1)
        );
    }
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM ledger_bankaccount"),
        1
    );
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM ledger_banksyncrun"),
        1
    );
}

#[test]
fn callback_renewal_uses_history_and_replay_cannot_duplicate_links_or_jobs() {
    let mut db = Connection::open_in_memory().unwrap();
    install_schema(&db);
    let mut sessions = Sessions {
        issued: Some(initial_session()),
        ..Default::default()
    };
    let state = Authorization::new("Banco", "PT").unwrap().state("");
    let connected =
        authorization::complete(&mut db, &state, Some("confirmation"), || Ok(&mut sessions));
    assert_eq!(connected, Ok(Authorized::Connected));
    let now = sqlite_timestamp(Utc::now());
    assert_eq!(
        mark_disconnected(&mut db, 1, "original", &now).unwrap(),
        Some(1)
    );
    let bank = BankConnection::load(&db, 1).unwrap().unwrap();
    let state = bank
        .reconnect(Utc::now(), |_| None)
        .unwrap()
        .state("/accounts");
    sessions.previous = Some(json!({
        "aspsp":{"name":"Banco","country":"PT"},
        "accounts_data":[{"uid":"first","identification_hash":"shared"}]
    }));
    sessions.issued = Some(json!({"session_id":"renewal","accounts":[
        {"uid":"rotated","currency":"EUR","identification_hash":"shared"}
    ]}));
    let renewed =
        authorization::complete(&mut db, &state, Some("confirmation"), || Ok(&mut sessions));
    assert_eq!(renewed, Ok(Authorized::Reconnected));
    let replay = authorization::complete(&mut db, &state, Some("confirmation"), no_client);
    assert!(replay.unwrap_err().contains("cambió"));
    assert!(sessions.revoked.is_empty());
    assert!(sessions.previous.is_none());
    assert!(scalar::<bool>(
        &db,
        "SELECT id=1 AND session_id='renewal' AND status='authorized'
        AND sync_status='syncing' FROM ledger_bankconnection"
    ));
    assert!(scalar::<bool>(
        &db,
        "SELECT id=1 AND account_id=1 AND connection_id=1 AND remote_uid='rotated'
        AND identification_hash='shared' FROM ledger_bankaccount"
    ));
    assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM ledger_account"), 1);
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM ledger_banksyncrun"),
        2
    );
    assert_eq!(
        scalar::<i64>(
            &db,
            "SELECT count(*) FROM ledger_banksyncrun WHERE status='queued'"
        ),
        1
    );
}

#[test]
fn renewal_rejected_by_a_new_job_discards_only_the_replacement_session() {
    let mut db = Connection::open_in_memory().unwrap();
    setup(&mut db);
    db.execute_batch("UPDATE ledger_bankconnection SET authorized_until='2026-03-01'")
        .unwrap();
    let bank = BankConnection::load(&db, 1).unwrap().unwrap();
    let state = bank
        .reconnect(Utc::now(), |_| Some(Utc::now()))
        .unwrap()
        .state("");
    let queued = enqueue_connection_sync(&mut db, 1, &sqlite_timestamp(Utc::now())).unwrap();
    let mut sessions = Sessions {
        issued: Some(
            json!({"session_id":"replacement","accounts":[{"uid":"first","currency":"EUR"}]}),
        ),
        ..Default::default()
    };
    let rejected =
        authorization::complete(&mut db, &state, Some("confirmation"), || Ok(&mut sessions));
    assert_eq!(
        rejected,
        Err("Hay una sincronización bancaria activa. Espera a que termine antes de reconectar.")
    );
    assert_eq!(sessions.revoked, ["replacement"]);
    assert_eq!(latest_sync_run(&db, 1).unwrap(), Some(queued));
    assert!(scalar::<bool>(
        &db,
        "SELECT session_id='original' AND status='authorized' AND sync_status='syncing'
         FROM ledger_bankconnection"
    ));
}

#[test]
fn a_concurrent_disconnect_owns_the_final_result_even_if_sync_client_setup_fails() {
    let (mut db, mut other) = support::shared_connections("disconnect-during-setup");
    let bank = setup(&mut db);
    let result = bank
        .sync::<EnableBankingClient>(&mut db, SyncMode::Immediate, || {
            assert_eq!(
                mark_disconnected(&mut other, 1, "original", &sqlite_timestamp(Utc::now()))
                    .unwrap(),
                Some(1)
            );
            Err(ClientError::Signing)
        })
        .unwrap();
    let SyncOutcome::Immediate(run) = result else {
        panic!("expected the cancelled job")
    };
    assert_eq!(run.status, "failed");
    assert_eq!(run.error, DISCONNECTED_ERROR);
    assert_eq!(latest_sync_run(&db, 1).unwrap(), Some(run));
    assert!(scalar::<bool>(
        &db,
        "SELECT status='disconnected' AND sync_status='idle' FROM ledger_bankconnection"
    ));
}

#[test]
fn neither_an_observer_nor_a_blocked_disconnect_initializes_the_provider() {
    let mut db = Connection::open_in_memory().unwrap();
    let bank = setup(&mut db);
    let (run, claimed) = begin_connection_sync(&mut db, 1, &sqlite_timestamp(Utc::now())).unwrap();
    assert!(claimed);
    for mode in [SyncMode::Enqueue, SyncMode::Immediate] {
        let result = bank.sync(&mut db, mode, no_client).unwrap();
        let observed = match result {
            SyncOutcome::Enqueued(job) | SyncOutcome::Immediate(job) => job,
            other => panic!("unexpected outcome {other:?}"),
        };
        assert_eq!(observed, run);
    }
    assert_eq!(
        bank.disconnect(&mut db, no_client).unwrap(),
        Disconnect::SyncActive
    );
    assert_eq!(latest_sync_run(&db, 1).unwrap(), Some(run));
}

#[test]
fn disconnect_keeps_local_state_until_the_provider_confirms_revocation() {
    let mut db = Connection::open_in_memory().unwrap();
    let bank = setup(&mut db);
    for (error, expected) in [
        (ClientError::Signing, Disconnect::SigningFailed),
        (ClientError::Configuration, Disconnect::Unconfirmed),
    ] {
        assert_eq!(
            bank.disconnect::<EnableBankingClient>(&mut db, || Err(error))
                .unwrap(),
            expected
        );
    }
    let mut sessions = Sessions::default();
    for (status, expected) in [
        (429, Disconnect::RateLimited),
        (404, Disconnect::Unconfirmed),
        (503, Disconnect::Unconfirmed),
    ] {
        sessions.revoke_error = Some(status);
        assert_eq!(
            bank.disconnect(&mut db, || Ok(&mut sessions)).unwrap(),
            expected
        );
    }
    assert_eq!(sessions.revoked, ["original"; 3]);
    assert!(scalar::<bool>(
        &db,
        "SELECT session_id='original' AND status='authorized'
         AND sync_status='idle' FROM ledger_bankconnection"
    ));
    assert!(latest_sync_run(&db, 1).unwrap().is_none());
}

#[test]
fn a_job_started_during_revocation_is_cancelled_only_if_the_same_session_still_owns_it() {
    for rotate in [false, true] {
        let (mut db, mut concurrent) = support::shared_connections("revoke");
        let bank = setup(&mut db);
        let mut race = || {
            if rotate {
                concurrent
                    .execute(
                        "UPDATE ledger_bankconnection SET session_id='replacement'",
                        [],
                    )
                    .unwrap();
            }
            enqueue_connection_sync(&mut concurrent, 1, &sqlite_timestamp(Utc::now())).unwrap();
        };
        let mut sessions = Sessions {
            during_revoke: Some(&mut race),
            ..Default::default()
        };
        let result = bank.disconnect(&mut db, || Ok(&mut sessions)).unwrap();
        assert_eq!(sessions.revoked, ["original"]);
        let run = latest_sync_run(&db, 1).unwrap().unwrap();
        if rotate {
            assert_eq!(result, Disconnect::SessionChanged);
            assert!(scalar::<bool>(
                &db,
                "SELECT session_id='replacement' AND status='authorized'
                AND sync_status='syncing' FROM ledger_bankconnection"
            ));
            assert_eq!(run.status, "queued");
        } else {
            assert_eq!(result, Disconnect::Disconnected);
            assert!(scalar::<bool>(
                &db,
                "SELECT session_id='original' AND status='disconnected'
                AND sync_status='idle' FROM ledger_bankconnection"
            ));
            assert_eq!(run.status, "failed");
            assert_eq!(run.error, DISCONNECTED_ERROR);
        }
    }
}

fn reconnect_state(db: &Connection) -> Value {
    BankConnection::load(db, 1)
        .unwrap()
        .unwrap()
        .reconnect(Utc::now(), |_| None)
        .unwrap()
        .state("")
}

fn replacement(id: &str) -> Value {
    let mut value = initial_session();
    value["session_id"] = json!(id);
    value
}

#[test]
fn abandoned_work_must_not_prevent_disconnect_or_reconnection() {
    for reconnect in [false, true] {
        let mut db = Connection::open_in_memory().unwrap();
        setup(&mut db);
        let (run, _) = begin_connection_sync(&mut db, 1, "2001-01-02 01:00:00").unwrap();
        db.execute_batch("UPDATE ledger_account SET active=0")
            .unwrap();
        let mut sessions = Sessions::default();
        if reconnect {
            db.execute_batch("UPDATE ledger_bankconnection SET status='needs_reconnect'")
                .unwrap();
            let state = reconnect_state(&db);
            sessions.issued = Some(replacement("abandoned-case"));
            let result = authorization::complete(&mut db, &state, Some("confirmation"), || {
                Ok(&mut sessions)
            });
            assert_eq!(result, Ok(Authorized::Reconnected));
            assert_eq!(latest_sync_run(&db, 1).unwrap().unwrap().status, "queued");
            assert!(sessions.revoked.is_empty());
        } else {
            let bank = BankConnection::load(&db, 1).unwrap().unwrap();
            assert_eq!(
                bank.disconnect(&mut db, || Ok(&mut sessions)).unwrap(),
                Disconnect::Disconnected
            );
            assert_eq!(sessions.revoked, ["original"]);
        }
        let failed = bank_sync::get_sync_run(&db, run.id).unwrap().unwrap();
        assert_eq!(failed.status, "failed");
        assert_eq!(failed.error, bank_sync::STALE_ERROR);
        assert!(failed.finished_at.is_some());
    }
}

#[test]
fn starting_a_reconnect_does_not_authorize_overwriting_a_later_decision() {
    for change in [
        "UPDATE ledger_bankconnection SET status='disconnected'",
        "UPDATE ledger_bankconnection SET session_id='newer'",
    ] {
        let mut db = Connection::open_in_memory().unwrap();
        setup(&mut db);
        db.execute_batch(
            "UPDATE ledger_bankconnection SET status='needs_reconnect';
            UPDATE ledger_bankaccount SET identification_hash='known'",
        )
        .unwrap();
        let state = reconnect_state(&db);
        db.execute_batch(change).unwrap();
        let mut sessions = Sessions {
            issued: Some(replacement("later")),
            ..Default::default()
        };
        let result =
            authorization::complete(&mut db, &state, Some("confirmation"), || Ok(&mut sessions));
        assert!(result.unwrap_err().contains("cambió"));
        assert!(sessions.issued.is_some(), "unneeded exchange");
        assert!(sessions.revoked.is_empty());
        assert!(latest_sync_run(&db, 1).unwrap().is_none());
        assert!(scalar::<bool>(
            &db,
            "SELECT session_id<>'later' FROM ledger_bankconnection"
        ));
    }
}

#[test]
fn concurrent_reconnection_without_history_keeps_the_committed_session() {
    let (mut db, other) = support::shared_connections("renewal");
    setup(&mut db);
    db.execute_batch(
        "UPDATE ledger_bankconnection SET status='needs_reconnect';
        UPDATE ledger_bankaccount SET identification_hash='known'",
    )
    .unwrap();
    let state = reconnect_state(&db);
    let mut rotate = || {
        other
            .execute_batch(
                "UPDATE ledger_bankconnection SET session_id='newer', status='authorized'",
            )
            .unwrap();
    };
    let mut sessions = Sessions {
        issued: Some(replacement(" rejected ")),
        during_exchange: Some(&mut rotate),
        ..Default::default()
    };
    let result =
        authorization::complete(&mut db, &state, Some("confirmation"), || Ok(&mut sessions));
    assert!(result.unwrap_err().contains("cambió"));
    assert_eq!(sessions.revoked, ["rejected"]);
    assert!(scalar::<bool>(
        &db,
        "SELECT session_id='newer' FROM ledger_bankconnection"
    ));
    assert!(latest_sync_run(&db, 1).unwrap().is_none());
}

#[test]
fn a_late_callback_cannot_revoke_the_session_committed_during_its_exchange() {
    let (mut db, mut other) = support::shared_connections("same-session");
    setup(&mut db);
    db.execute_batch(
        "UPDATE ledger_bankconnection SET status='needs_reconnect';
        UPDATE ledger_bankaccount SET identification_hash='known'",
    )
    .unwrap();
    let state = reconnect_state(&db);
    let mut finish_first = || {
        let mut winner = Sessions {
            issued: Some(replacement("winner")),
            ..Default::default()
        };
        assert_eq!(
            authorization::complete(&mut other, &state, Some("confirmation"), || Ok(&mut winner)),
            Ok(Authorized::Reconnected)
        );
    };
    let mut late = Sessions {
        issued: Some(replacement("winner")),
        during_exchange: Some(&mut finish_first),
        ..Default::default()
    };
    let error = late.finish(&mut db, &state).unwrap_err();
    assert_eq!(error.0, Reason::Changed);
    assert!(late.revoked.is_empty());
    assert!(scalar::<bool>(&db, "SELECT session_id='winner' AND status='authorized'
        AND (SELECT count(*) FROM ledger_banksyncrun)=1 AND (SELECT count(*) FROM ledger_bankaccount)=1
        FROM ledger_bankconnection"));
}

#[test]
fn malformed_or_stale_renewal_state_never_starts_a_new_connection() {
    let mut db = Connection::open_in_memory().unwrap();
    setup(&mut db);
    for (state, reason) in [
        (json!({"reconnect_connection_id":"1"}), Reason::Invalid),
        (json!({"reconnect_revision":"orphan"}), Reason::Invalid),
        (json!({"reconnect_connection_id":42}), Reason::Changed),
        (
            json!({"reconnect_connection_id":1,"name":"Other"}),
            Reason::Changed,
        ),
        (
            json!({"reconnect_connection_id":1,"country":"ES"}),
            Reason::Changed,
        ),
    ] {
        let error =
            authorization::complete_detailed(&mut db, &state, Some("confirmation"), no_client)
                .unwrap_err();
        assert_eq!(error.0, reason);
    }
    assert!(latest_sync_run(&db, 1).unwrap().is_none());
}

#[test]
fn an_unversioned_return_cannot_replace_the_latest_completed_renewal() {
    let mut db = Connection::open_in_memory().unwrap();
    setup(&mut db);
    db.execute_batch("UPDATE ledger_bankconnection SET status='needs_reconnect'")
        .unwrap();
    let mut state = reconnect_state(&db);
    let mut provider = Sessions {
        issued: Some(replacement("current-revision")),
        ..Default::default()
    };
    assert_eq!(
        provider.finish(&mut db, &state).unwrap().0,
        Authorized::Reconnected
    );
    db.execute_batch(
        "UPDATE ledger_banksyncrun SET status='completed',finished_at=CURRENT_TIMESTAMP;
         UPDATE ledger_bankconnection SET sync_status='idle';
         UPDATE ledger_bankaccount SET identification_hash='known'",
    )
    .unwrap();
    state.as_object_mut().unwrap().remove("reconnect_revision");
    provider.issued = Some(replacement("late-revision"));
    let error = provider.finish(&mut db, &state).unwrap_err();
    assert_eq!(error.0, Reason::Changed);
    assert!(provider.issued.is_some() && provider.revoked.is_empty());
    assert!(scalar::<bool>(
        &db,
        "SELECT session_id='current-revision'
        AND (SELECT count(*) FROM ledger_banksyncrun)=1 FROM ledger_bankconnection"
    ));
}

#[test]
fn a_second_callback_cannot_commit_a_session_being_revoked() {
    let (mut db, mut other) = support::shared_connections("same-session-revocation");
    install_schema(&db);
    let state = Authorization::new("Bank", "PT").unwrap().state("");
    let mut contender = Sessions {
        issued: Some(replacement("being-revoked")),
        ..Default::default()
    };
    let mut compete = || {
        // Provider I/O must leave the ledger usable by unrelated writers.
        other.execute_batch("BEGIN IMMEDIATE; ROLLBACK;").unwrap();
        let error = contender.finish(&mut other, &state).unwrap_err();
        assert_eq!(error.0, Reason::Duplicate);
    };
    let mut rejected = Sessions {
        issued: Some(json!({"session_id":"being-revoked","accounts":[]})),
        during_revoke: Some(&mut compete),
        ..Default::default()
    };
    assert_eq!(
        rejected.finish(&mut db, &state).unwrap_err().0,
        Reason::Empty
    );
    assert_eq!(rejected.revoked, ["being-revoked"]);
    assert!(contender.revoked.is_empty());
    assert!(scalar::<bool>(&db, "SELECT NOT EXISTS(SELECT 1 FROM ledger_bankconnection)
        AND NOT EXISTS(SELECT 1 FROM ledger_account) AND NOT EXISTS(SELECT 1 FROM ledger_banksyncrun)"));
}

#[test]
fn a_delayed_exchange_cannot_save_a_session_compensated_while_it_waited() {
    let (mut db, mut other) = support::shared_connections("delayed-exchange-revocation");
    install_schema(&db);
    let state = Authorization::new("Bank", "PT").unwrap().state("");
    let mut compensate = || {
        other
            .execute_batch(
                "CREATE TRIGGER reject_link BEFORE INSERT ON ledger_bankaccount
            BEGIN SELECT RAISE(FAIL,'synthetic link failure'); END;",
            )
            .unwrap();
        let mut rejected = Sessions {
            issued: Some(replacement("already-revoked")),
            ..Default::default()
        };
        assert_eq!(
            rejected.finish(&mut other, &state).unwrap_err().0,
            Reason::Failed
        );
        assert_eq!(rejected.revoked, ["already-revoked"]);
        other.execute_batch("DROP TRIGGER reject_link").unwrap();
    };
    let mut late = Sessions {
        issued: Some(replacement("already-revoked")),
        during_exchange: Some(&mut compensate),
        ..Default::default()
    };
    assert_eq!(
        late.finish(&mut db, &state).unwrap_err().0,
        Reason::Duplicate
    );
    assert!(late.revoked.is_empty());
    assert!(scalar::<bool>(&db, "SELECT NOT EXISTS(SELECT 1 FROM ledger_bankconnection)
        AND NOT EXISTS(SELECT 1 FROM ledger_account) AND NOT EXISTS(SELECT 1 FROM ledger_banksyncrun)"));
    let mut unrelated = Sessions {
        issued: Some(replacement("other-consent")),
        during_exchange: Some(&mut compensate),
        ..Default::default()
    };
    assert_eq!(
        unrelated.finish(&mut db, &state).unwrap().0,
        Authorized::Connected
    );
}

#[test]
fn legacy_spaced_ids_match_on_initial_link_and_renewal() {
    let mut db = Connection::open_in_memory().unwrap();
    setup(&mut db);
    db.execute_batch(
        "UPDATE ledger_bankaccount SET remote_uid='  first  ';
                      UPDATE ledger_bankconnection SET status='needs_reconnect'",
    )
    .unwrap();
    let state = Authorization::new("Banco", "PT").unwrap().state("");
    let mut provider = Sessions {
        issued: Some(replacement("repeated-consent")),
        ..Default::default()
    };
    assert_eq!(
        provider.finish(&mut db, &state).unwrap_err().0,
        Reason::Duplicate
    );
    let renewal = reconnect_state(&db);
    provider.previous = Some(json!({"aspsp":{"name":"Banco","country":"PT"},
        "accounts_data":[{"uid":"first","identification_hash":"H"}]}));
    provider.issued = Some(json!({"session_id":"renewal-spaced",
        "accounts":[{"uid":"new","currency":"EUR","identification_hash":"H"}]}));
    assert_eq!(
        provider.finish(&mut db, &renewal).unwrap().0,
        Authorized::Reconnected
    );
    assert!(scalar::<bool>(
        &db,
        "SELECT remote_uid='new' AND account_id=1
        AND (SELECT count(*) FROM ledger_bankaccount)=1 FROM ledger_bankaccount"
    ));
}

#[test]
fn a_rejected_callback_never_revokes_an_existing_local_connection() {
    let mut db = Connection::open_in_memory().unwrap();
    setup(&mut db);
    let second = json!({"session_id":"used","accounts":[{"uid":"second","currency":"EUR"}]});
    create_connection(&mut db, &second, "Other", "ES").unwrap();
    db.execute_batch("UPDATE ledger_bankconnection SET status='needs_reconnect' WHERE id=1")
        .unwrap();
    let state = reconnect_state(&db);
    let mut sessions = Sessions {
        issued: Some(replacement(" used ")),
        ..Default::default()
    };
    let result =
        authorization::complete(&mut db, &state, Some("confirmation"), || Ok(&mut sessions));
    assert!(result.unwrap_err().contains("otra conexión local"));
    assert!(sessions.revoked.is_empty());
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM ledger_bankconnection"),
        2
    );
    assert!(latest_sync_run(&db, 1).unwrap().is_none());
}

#[test]
fn disconnect_rechecks_the_observed_connection_before_contacting_the_provider() {
    let mut db = Connection::open_in_memory().unwrap();
    let previous = setup(&mut db);
    db.execute_batch("UPDATE ledger_bankconnection SET session_id='different'")
        .unwrap();
    assert_eq!(
        previous.disconnect(&mut db, no_client).unwrap(),
        Disconnect::SessionChanged
    );
}

#[test]
fn only_a_worker_eligible_to_take_a_queued_job_can_delay_disconnection() {
    let mut db = Connection::open_in_memory().unwrap();
    let bank = setup(&mut db);
    let run = enqueue_connection_sync(&mut db, 1, "2001-01-02 01:00:00").unwrap();
    assert_eq!(
        bank.disconnect(&mut db, no_client).unwrap(),
        Disconnect::SyncActive
    );
    db.execute_batch("UPDATE ledger_bankconnection SET status='needs_reconnect'")
        .unwrap();
    let bank = BankConnection::load(&db, 1).unwrap().unwrap();
    let mut provider = Sessions::default();
    assert_eq!(
        bank.disconnect(&mut db, || Ok(&mut provider)).unwrap(),
        Disconnect::Disconnected
    );
    assert_eq!(provider.revoked, ["original"]);
    let retired = bank_sync::get_sync_run(&db, run.id).unwrap().unwrap();
    assert_eq!(retired.status, "failed");
    assert_eq!(retired.error, bank_sync::CANCELLED_ERROR);
}

fn manual_ledger() -> Connection {
    let mut db = Connection::open_in_memory().unwrap();
    setup(&mut db);
    db.execute_batch(
        "INSERT INTO ledger_account (id,name,kind,opening_balance,active,color,created_at)
        VALUES (10,'Banco diaria','checking',150,1,'#111111','2020-01-01'),
               (11,'Reserva','savings',30,1,'#111111','2020-01-01'),
               (12,'Banco antigua','checking',42,0,'#111111','2020-01-01')",
    )
    .unwrap();
    db
}

fn start_choice(db: &mut Connection, issued: Value) -> authorization::AccountChoice {
    let mut api = Sessions {
        issued: Some(issued),
        ..Default::default()
    };
    let mut pending = None;
    let (result, _) = authorization::complete_or_choose(
        db,
        &json!({"name":"Banco","country":"ES"}),
        Some("confirmation"),
        || Ok(&mut api),
        |_, _, choice| {
            let counts = choice.counts();
            pending = Some(choice);
            Ok((Authorized::Choosing, counts))
        },
    )
    .unwrap();
    assert_eq!(result, Authorized::Choosing);
    assert!(api.revoked.is_empty());
    assert_eq!(
        scalar::<i64>(db, "SELECT count(*) FROM ledger_bankconnection"),
        1
    );
    assert_eq!(
        scalar::<i64>(db, "SELECT count(*) FROM ledger_banksyncrun"),
        0
    );
    pending.unwrap()
}

#[test]
fn explicit_link_is_order_independent_and_preserves_the_manual_balance() {
    let mut rows = vec![
        json!({"uid":"remote-a","currency":"EUR","name":"Diaria","account_id":{"iban":"ES12 0000 1234"}}),
        json!({"uid":"remote-b","currency":"EUR","name":"Ahorro","identification_hash":"opaque"}),
        json!({"uid":"ignored","currency":"USD"}),
    ];
    for targets in [[None, Some(10)], [Some(11), Some(10)]] {
        for _ in 0..2 {
            rows.reverse();
            let mut db = manual_ledger();
            let choice = start_choice(&mut db, json!({"session_id":"sorted", "accounts":rows}));
            assert_eq!(
                choice.preview(),
                json!({
                    "bank":"Banco",
                    "remote":[{"name":"Ahorro","ending":"","can_link":true},{"name":"Diaria","ending":"1234","can_link":true}],
                    "local":[{"id":10,"name":"Banco diaria"},{"id":11,"name":"Reserva"}],
                    "skipped_currency":1, "skipped_other":0
                })
            );
            assert!(!choice.accepts(&[Some(10)]));
            for invalid in [10, 1, 12, 1000] {
                assert!(!choice.accepts(&[Some(invalid), Some(10)]));
            }
            let mut api = Sessions::default();
            let (outcome, counts) = choice.confirm(&mut db, &mut &mut api, &targets).unwrap();
            assert_eq!((outcome, counts.linked), (Authorized::Connected, 2));
            assert!(scalar::<bool>(
                &db,
                "SELECT a.id=10 AND a.opening_balance=150 FROM ledger_account a
                JOIN ledger_bankaccount b ON b.account_id=a.id WHERE b.remote_uid='remote-a'"
            ));
            assert_eq!(
                scalar::<i64>(
                    &db,
                    "SELECT account_id FROM ledger_bankaccount WHERE remote_uid='remote-b'"
                ),
                targets[0].unwrap_or(13)
            );
            assert_eq!(
                scalar::<i64>(
                    &db,
                    "SELECT count(*) FROM ledger_banksyncrun WHERE status='queued'"
                ),
                1
            );
            assert!(api.revoked.is_empty());
        }
    }
}

#[test]
fn changed_or_taken_destinations_abort_the_whole_consent() {
    for change in [
        "UPDATE ledger_account SET active=0 WHERE id=10",
        "UPDATE ledger_account SET name='Otra' WHERE id=10",
        "UPDATE ledger_account SET created_at='2024-06-07' WHERE id=10",
        "UPDATE ledger_bankaccount SET account_id=10 WHERE account_id=1",
    ] {
        let mut db = manual_ledger();
        let choice = start_choice(
            &mut db,
            json!({"session_id":"stale-selector","accounts":[
            {"uid":"x1","currency":"EUR","name":"Primera"},{"uid":"x2","currency":"EUR","name":"Segunda"}]}),
        );
        db.execute_batch(change).unwrap();
        let mut api = Sessions::default();
        assert_eq!(
            choice
                .confirm(&mut db, &mut &mut api, &[None, Some(10)])
                .unwrap_err()
                .0,
            Reason::Changed
        );
        assert_eq!(api.revoked, ["stale-selector"]);
        assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM ledger_account"), 4);
        assert_eq!(
            scalar::<i64>(&db, "SELECT count(*) FROM ledger_bankconnection"),
            1
        );
        assert_eq!(
            scalar::<i64>(&db, "SELECT count(*) FROM ledger_banksyncrun"),
            0
        );
    }
}

#[test]
fn unnamed_accounts_do_not_expose_transport_ids_or_guess_a_destination_from_them() {
    let mut db = manual_ledger();
    let choice = start_choice(
        &mut db,
        json!({"session_id":"anonymous","accounts":[
            {"uid":"A12","currency":"EUR"},
            {"uid":"B34","currency":"EUR","name":"  B34 "},
            {"uid":"C56","currency":"EUR","name":"   ","account_id":{"iban":"ES12 0000 4567"}}
        ]}),
    );
    let preview = choice.preview();
    assert_eq!(
        preview["remote"],
        json!([
            {"name":"Banco","ending":"","can_link":false},
            {"name":"Banco","ending":"","can_link":false},
            {"name":"Banco","ending":"4567","can_link":true}
        ])
    );
    assert!(!choice.accepts(&[Some(10), None, None]));
    assert!(choice.accepts(&[None, None, Some(10)]));
    let mut api = Sessions::default();
    assert!(choice.cancel(&mut &mut api));
    assert_eq!(api.revoked, ["anonymous"]);
}

#[test]
fn indistinguishable_destinations_cannot_be_guessed_and_expired_consent_is_revoked() {
    let mut db = manual_ledger();
    let choice = start_choice(
        &mut db,
        json!({"session_id":"ambiguous","access":{"valid_until":"2001-02-03T10:00:00Z"},
        "accounts":[{"uid":"r1","currency":"EUR","name":"Cuenta"},{"uid":"r2","currency":"EUR","name":" cuenta "}]}),
    );
    assert!(!choice.accepts(&[None, Some(10)]));
    assert!(choice.accepts(&[None, None]));
    let mut api = Sessions::default();
    assert_eq!(
        choice
            .confirm(&mut db, &mut &mut api, &[None, None])
            .unwrap_err()
            .0,
        Reason::Changed
    );
    assert_eq!(api.revoked, ["ambiguous"]);
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM ledger_banksyncrun"),
        0
    );
}
