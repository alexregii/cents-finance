//! Connection lifecycle with a synthetic provider and the migrated ledger schema.
mod support;

use bank_sync::connections::{
    SessionApi,
    authorization::{self, Authorization, Authorized, PersonalBank},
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
    sessions.issued = Some(initial_session());
    let rejected =
        authorization::complete(&mut db, &state, Some("confirmation"), || Ok(&mut sessions));
    assert_eq!(
        rejected,
        Err("No se pudo completar la conexión bancaria. Revisa Cuentas y vuelve a intentarlo.")
    );
    assert_eq!(sessions.revoked, ["invalid", "original"]);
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
    sessions.issued = Some(initial_session());
    let failed =
        authorization::complete(&mut db, &state, Some("confirmation"), || Ok(&mut sessions));
    assert_eq!(
        failed,
        Err(
            "La autorización se completó, pero no se pudo iniciar la sincronización. Revisa Cuentas y vuelve a intentarlo."
        )
    );
    assert_eq!(sessions.revoked, ["invalid", "original"]);
    assert!(scalar::<bool>(&db, "SELECT session_id='original' AND bank_name='Banco'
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
    let state = json!({"reconnect_connection_id":1});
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
            sessions.issued = Some(replacement("renewal"));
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
