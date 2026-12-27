//! Native banking contracts with an unavailable or simulated loopback provider.
#[path = "http/support.rs"]
mod support;

use bank_sync::connections::{create_connection, lifecycle::BankConnection, sqlite_timestamp};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::path::Path;
use support::{Response, Server};

const TEST_SECRET: &str = "bank-test-only";
const RETURN_TO: &str = concat!(
    "https://127.0.0.1/local?filter=one&filter=two&tab=wrong&bank_notice=error",
    "&bank_message=sensitive-text&bank_result=connected&%62ank_result=failed",
    "&bank_linked=999&bank_skipped_currency=999&bank_skipped_other=999",
    "&state=sensitive-state&code=sensitive-code&token=sensitive-token",
    "&id_token=sensitive-id&Session=sensitive-session&iban=sensitive-iban",
    "&account_id=sensitive-account&UID=sensitive-uid#bank"
);

fn with_connection(test: impl FnOnce(&Path, &mut Connection)) {
    let dir = tempfile::tempdir().unwrap();
    let database = dir.path().join("bank.sqlite3");
    let mut db = Connection::open(&database).unwrap();
    ledger_sqlite_migrations::migrate(&mut db).unwrap();
    let session = json!({"session_id":"local","accounts":[{"uid":"one","currency":"EUR"}]});
    assert_eq!(
        create_connection(&mut db, &session, "Banco", "ES").unwrap(),
        1
    );
    test(&database, &mut db);
}

struct Browser {
    server: Server,
    csrf: String,
}

impl Browser {
    fn start(database: &Path, configured: bool) -> Self {
        let marker = database.with_extension("marker");
        std::fs::write(&marker, []).unwrap();
        let mut start = support::command(database, "1", TEST_SECRET);
        start
            .current_dir(database.parent().unwrap())
            .env("DJANGO_REQUIRE_AUTH", "0")
            .env("DJANGO_CSRF_COOKIE_NAME", "csrftoken")
            .env(
                "ENABLE_BANKING_APP_ID",
                if configured { "synthetic" } else { "" },
            )
            .env("ENABLE_BANKING_RETURN_ORIGIN", "")
            .env("ENABLE_BANKING_REDIRECT_URL", "http://127.0.0.1/unused")
            .env("ENABLE_BANKING_PRIVATE_KEY_PATH", &marker)
            .env("ENABLE_BANKING_API_URL", "invalid");
        let server = Server::launch(&mut start, 5);
        let csrf = server
            .exchange("GET", "/api/auth/session/", None, &[], None, None)
            .cookie("csrftoken");
        Self { server, csrf }
    }

    fn post(&self, path: &str, body: &[u8]) -> Response {
        self.server.exchange(
            "POST",
            path,
            Some("application/json"),
            body,
            Some(&format!("csrftoken={}", self.csrf)),
            Some(&self.csrf),
        )
    }

    fn status(&self, action: &str) -> Value {
        let path = format!("/api/bank-connections/1/{action}/");
        let response = self.server.exchange("GET", &path, None, &[], None, None);
        assert_eq!(response.status, 200);
        serde_json::from_slice(&response.body).expect("JSON response")
    }

    fn callback(&self, state: &Value, parameters: &str) -> String {
        let signed = backend_rust::signed_json::SignedJson::BankReturn
            .sign(state, TEST_SECRET)
            .unwrap();
        let path = format!("/bancos/enable-banking/callback/?state={signed}{parameters}");
        let response = self.server.exchange("GET", &path, None, &[], None, None);
        assert_eq!(response.status, 302);
        assert_eq!(response.header("Referrer-Policy"), Some("no-referrer"));
        assert!(!response.headers.contains("sensitive") && !response.headers.contains(&signed));
        assert!(!String::from_utf8_lossy(&response.body).contains("sensitive"));
        response.header("Location").unwrap().to_owned()
    }
}

fn check_return(location: &str, result: &str, counts: Option<[usize; 3]>) {
    let query = location
        .strip_prefix("/local?filter=one&filter=two&")
        .unwrap()
        .strip_suffix("#bank")
        .unwrap();
    let pairs = form_urlencoded::parse(query.as_bytes());
    let fields: std::collections::HashMap<_, _> = pairs.collect();
    assert_eq!(pairs.count(), fields.len());
    assert_eq!(fields["tab"], "accounts");
    assert_eq!(fields["bank_result"], result);
    assert!(!fields["bank_message"].is_empty());
    assert!(!fields.values().any(|value| value.contains("sensitive")));
    if let Some([linked, currency, other]) = counts {
        assert_eq!(fields.len(), 7);
        assert_eq!(fields["bank_notice"], result);
        let expected = match result {
            "connected" => "Cuenta bancaria conectada; la sincronización está en cola.",
            "reconnected" => "Cuenta bancaria reconectada; la sincronización está en cola.",
            _ => panic!("unexpected success"),
        };
        assert_eq!(fields["bank_message"], expected);
        assert_eq!(fields["bank_linked"], linked.to_string());
        assert_eq!(fields["bank_skipped_currency"], currency.to_string());
        assert_eq!(fields["bank_skipped_other"], other.to_string());
    } else {
        assert_eq!(fields.len(), 4);
        assert_eq!(fields["bank_notice"], "error");
    }
}

#[test]
fn reconnect_checks_configuration_existence_and_eligibility_before_json() {
    with_connection(|database, db| {
        let connect = "/api/bank-connect/";
        let missing = "/api/bank-connections/42/reconnect/";
        let reconnect = "/api/bank-connections/1/reconnect/";
        let unconfigured = Browser::start(database, false);
        let directory = unconfigured
            .server
            .exchange("GET", connect, None, &[], None, None);
        assert_eq!(directory.status, 400);
        assert_eq!(directory.json()["configured"], false);
        for path in [connect, missing, reconnect] {
            let response = unconfigured.post(path, b"{");
            assert_eq!(response.status, 400);
            assert_eq!(response.json()["configured"], false);
        }
        drop(unconfigured);

        let browser = Browser::start(database, true);
        let directory = browser
            .server
            .exchange("GET", connect, None, &[], None, None);
        assert_eq!(directory.status, 502);
        assert_eq!(
            directory.json(),
            json!({
                "ok":false, "configured":true, "code":"bank_unavailable",
                "error":"No se pudo consultar el listado de bancos. Inténtalo de nuevo."
            })
        );
        let absent = browser.post(missing, b"{");
        assert_eq!(absent.status, 404);
        assert!(
            absent
                .header("Content-Type")
                .unwrap()
                .starts_with("text/html")
        );
        assert_eq!(browser.post(reconnect, b"{").status, 409);
        db.execute(
            "UPDATE ledger_bankconnection SET authorized_until='2020-01-02T03:04:05+01:00'",
            [],
        )
        .unwrap();
        let invalid = browser.post(reconnect, b"{");
        assert_eq!(invalid.status, 400);
        assert_eq!(
            invalid.json(),
            json!({"ok":false, "error":"JSON no válido."})
        );
        assert_eq!(browser.post(reconnect, b"{}").status, 502);
        for name in [json!(false), json!(0.0), json!([]), json!({}), json!(" ")] {
            let body = json!({"bank_name":name}).to_string();
            let missing_name = browser.post(connect, body.as_bytes());
            assert_eq!(missing_name.status, 400);
            assert_eq!(
                missing_name.json()["errors"],
                json!({"bank_name":["Selecciona un banco."]})
            );
        }
        let provided = browser.post(connect, br#"{"bank_name":true}"#);
        assert_eq!(provided.status, 502);
        assert_eq!(
            provided.json()["error"],
            "No se pudo iniciar la autorización bancaria. Inténtalo de nuevo."
        );
        assert_eq!(
            browser.status("status")["connection"]["status"],
            "authorized"
        );
    });
}

#[test]
fn callback_keeps_the_return_target_and_reports_denial_before_client_setup() {
    with_connection(|database, _| {
        let browser = Browser::start(database, true);
        let before = browser.status("sync/status");
        let state = backend_rust::signed_json::SignedJson::BankReturn
            .sign(&json!({"next_url":"/local?filter=saved#bank"}), TEST_SECRET)
            .unwrap();
        let failure =
            "No se pudo completar la conexión bancaria. Revisa Cuentas y vuelve a intentarlo.";
        for (parameters, expected) in [
            (
                "&code=unused&error=denied",
                "La autorización bancaria no se completó. Puedes volver a intentarlo.",
            ),
            ("", failure),
            ("&code=unused", failure),
        ] {
            let path = format!("/bancos/enable-banking/callback/?state={state}{parameters}");
            let response = browser.server.exchange("GET", &path, None, &[], None, None);
            assert_eq!(response.status, 302);
            let location = response.header("Location").unwrap();
            let query = location
                .strip_prefix("/local?")
                .unwrap()
                .strip_suffix("#bank")
                .unwrap();
            let fields: std::collections::HashMap<_, _> =
                form_urlencoded::parse(query.as_bytes()).collect();
            assert_eq!(fields["filter"], "saved");
            assert_eq!(fields["tab"], "accounts");
            assert_eq!(fields["bank_notice"], "error");
            assert_eq!(fields["bank_message"], expected);
        }
        assert_eq!(browser.status("sync/status"), before);
    });
}

#[test]
fn callback_replaces_untrusted_results_and_rejects_ambiguous_or_unsafe_returns() {
    with_connection(|database, _| {
        let browser = Browser::start(database, true);
        let state = json!({"next_url":RETURN_TO});
        for (parameters, expected) in [
            ("&error=denied&code=sensitive-code", "cancelled"),
            (
                "&error=access_denied&error_description=sensitive-details",
                "cancelled",
            ),
            ("&error=cancelled", "cancelled"),
            ("&error=CANCEL", "cancelled"),
            (
                "&error=sensitive-error&error_description=access_denied",
                "failed",
            ),
            ("&code=sensitive-code&bank_result=connected", "failed"),
            ("", "failed"),
        ] {
            check_return(&browser.callback(&state, parameters), expected, None);
        }
        for params in [
            "&state=sensitive-state",
            "&code=one&code=two",
            "&error=denied&error=",
        ] {
            let location = browser.callback(&state, params);
            assert!(location.starts_with("/?tab=accounts&bank_notice=error&"));
            assert!(location.ends_with("&bank_result=invalid"));
        }
        let invalid = browser.server.exchange(
            "GET",
            "/bancos/enable-banking/callback/?state=invalid&error=denied&code=sensitive-code",
            None,
            &[],
            None,
            None,
        );
        assert_eq!(invalid.status, 302);
        assert!(
            invalid
                .header("Location")
                .unwrap()
                .ends_with("&bank_result=invalid")
        );
        assert!(!invalid.headers.contains("sensitive"));
        for target in [
            "https://sensitive.example/path",
            "//sensitive.example/path",
            "/%252fsensitive.example",
            "https://127.0.0.1/%2Fsensitive.example",
            "/%255csensitive.example",
            "/local?filter=%0D%0Asensitive",
            "javascript:sensitive",
            "https://127.0.0.1@sensitive.example/path",
        ] {
            let location = browser.callback(&json!({"next_url":target}), "&error=denied");
            assert!(location.starts_with("/?tab=accounts&bank_notice=error&"));
            assert!(location.ends_with("&bank_result=cancelled"));
        }
    });
}

#[test]
fn manual_and_async_requests_report_an_existing_worker_without_restarting_it() {
    with_connection(|database, db| {
        let now = bank_sync::connections::sqlite_timestamp(chrono::Utc::now());
        let (run, claimed) = bank_sync::begin_connection_sync(db, 1, &now).unwrap();
        assert!(claimed);
        let browser = Browser::start(database, false);
        let posted = browser.post("/api/bank-connections/1/sync/async/", b"");
        assert_eq!(posted.status, 200);
        let posted = posted.json();
        assert_eq!(posted["connection"]["id"], 1);
        assert_eq!(posted["job_id"], run.id);
        assert_eq!(posted["job_status"], "running");
        let immediate = browser.post("/api/bank-connections/1/sync/", b"");
        assert_eq!(immediate.status, 200);
        assert_eq!(
            immediate.json(),
            json!({
                "ok":true, "status":"running", "message":"Sincronización iniciada.",
                "connection": posted["connection"]
            })
        );
        assert_eq!(bank_sync::latest_sync_run(db, 1).unwrap(), Some(run));
    });
}

#[test]
fn manual_sync_and_disconnect_preserve_the_job_and_the_order_of_conflicts() {
    with_connection(|database, db| {
        let browser = Browser::start(database, false);
        let sync = "/api/bank-connections/1/sync/";
        let enqueue = "/api/bank-connections/1/sync/async/";
        let disconnect = "/api/bank-connections/1/disconnect/";
        let initial = browser.status("sync/status");
        assert_eq!(initial["connection"]["id"], 1);
        assert_eq!(initial.get("job_id"), Some(&Value::Null));
        assert_eq!(initial.get("job_status"), Some(&Value::Null));
        assert_eq!(
            initial["connection"],
            browser.status("status")["connection"]
        );

        db.execute("UPDATE ledger_account SET active=0", [])
            .unwrap();
        db.execute(
            "UPDATE ledger_bankconnection SET status='needs_reconnect'",
            [],
        )
        .unwrap();
        for path in [sync, enqueue] {
            let blocked = browser.post(path, b"");
            assert_eq!(blocked.status, 409);
            assert_eq!(blocked.json()["reconnect_required"], true);
        }
        db.execute("UPDATE ledger_bankconnection SET status='disconnected'", [])
            .unwrap();
        let inactive = browser.post(enqueue, b"");
        assert_eq!(inactive.status, 409);
        assert!(
            inactive.json()["error"]
                .as_str()
                .unwrap()
                .starts_with("No hay cuentas")
        );
        db.execute("UPDATE ledger_account SET active=1", [])
            .unwrap();
        assert_eq!(
            browser.post(sync, b"").json()["error"],
            bank_sync::UNAVAILABLE_ERROR
        );

        db.execute("UPDATE ledger_bankconnection SET status='authorized'", [])
            .unwrap();
        let queued = browser.post(enqueue, b"");
        assert_eq!(queued.status, 202);
        let run = bank_sync::latest_sync_run(db, 1).unwrap().unwrap();
        let job = queued.json();
        assert_eq!(job["job_id"], run.id);
        assert_eq!(job["status_url"], "/api/bank-connections/1/sync/status/");
        assert_eq!(browser.post(enqueue, b"").json(), job);
        assert_eq!(browser.post(disconnect, b"").status, 409);
        let failed = browser.post(sync, b"");
        assert_eq!(failed.status, 400);
        assert_eq!(failed.json()["status"], "failed");
        let latest = browser.status("sync/status");
        assert_eq!(latest["job_id"], job["job_id"]);
        assert_eq!(latest["job_id"], run.id);
        assert_eq!(latest["job_status"], "failed");
        assert_eq!(
            latest["error"],
            "No se pudo sincronizar con el banco. Inténtalo de nuevo."
        );
        assert_eq!(browser.post(disconnect, b"").status, 503);
        assert_eq!(browser.status("sync/status"), latest);
    });
}

#[test]
fn bank_conflicts_expose_only_fixed_messages() {
    use backend_rust::ledger::accounts::api_bank_error;
    let message = "El banco reutilizó una referencia con otro importe o signo. Compara los movimientos con el extracto antes de aceptarlos.";
    assert_eq!(api_bank_error(message), message);
    assert_eq!(
        api_bank_error(&format!("{message} private")),
        "No se pudo sincronizar con el banco. Inténtalo de nuevo."
    );
}

fn simulated_provider(database: &Path) -> (Browser, tiny_http::Server) {
    let key = database.with_extension("pem");
    assert!(
        std::process::Command::new("openssl")
            .args(["genrsa", "-out"])
            .arg(&key)
            .arg("2048")
            .status()
            .unwrap()
            .success()
    );
    let provider = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let mut start = support::command(database, "1", TEST_SECRET);
    start
        .env("DJANGO_REQUIRE_AUTH", "0")
        .env("ENABLE_BANKING_APP_ID", "synthetic")
        .env("ENABLE_BANKING_RETURN_ORIGIN", "")
        .env("ENABLE_BANKING_REDIRECT_URL", "http://127.0.0.1/unused")
        .env("ENABLE_BANKING_PRIVATE_KEY_PATH", key)
        .env(
            "ENABLE_BANKING_API_URL",
            format!("http://{}", provider.server_addr()),
        );
    let server = Server::launch(&mut start, 5);
    let csrf = server
        .exchange("GET", "/api/auth/session/", None, &[], None, None)
        .cookie("csrftoken");
    let browser = Browser { server, csrf };
    (browser, provider)
}

#[test]
fn callback_reports_only_committed_counts_and_preserves_a_renewal_if_the_queue_fails() {
    with_connection(|database, db| {
        let (browser, provider) = simulated_provider(database);
        let mock = std::thread::spawn(move || {
            let request = || {
                provider
                    .recv_timeout(std::time::Duration::from_secs(8))
                    .unwrap()
                    .expect("expected provider request")
            };
            let created = json!({"session_id":"sensitive-session","aspsp":{"country":"PT","name":"sensitive-bank"},
                "access":{"valid_until":"2027-02-01T10:00:00+01:00"},
                "accounts":[{"uid":"sensitive-uid","currency":"EUR","name":"sensitive-account","account_id":{"iban":"sensitive-iban"}},
                    {"uid":"ignored","currency":"USD"},{"uid":"unknown"},{"currency":"EUR"}]});
            let mut renewed = json!({"session_id":"sensitive-renewal","aspsp":{"name":"Banco","country":"ES"},
                "access":{"valid_until":"2027-04-04T10:00:00Z"},
                "accounts":[{"uid":"sensitive-rotated","currency":"EUR","identification_hash":"sensitive-hash"}]});
            let first_renewal = renewed.clone();
            renewed["session_id"] = json!("sensitive-saved");
            renewed["access"]["valid_until"] = json!("2027-06-03T02:00:00+02:00");
            for (session, discard) in [
                (json!({"session_id":"sensitive-empty","accounts":[]}), true),
                (
                    json!({"session_id":"sensitive-foreign","accounts":[{"currency":"GBP"}]}),
                    true,
                ),
                (
                    json!({"session_id":"sensitive-missing","accounts":[{"currency":"EUR"}]}),
                    true,
                ),
                (
                    json!({"session_id":"sensitive-unknown","accounts":[{"uid":"sensitive-unknown"}]}),
                    true,
                ),
                (created.clone(), false),
                (created, false),
                (
                    json!({"session_id":"bad-renewal","accounts":[
                        {"currency":"EUR","uid":"double"},{"currency":"EUR","uid":"double"}
                    ]}),
                    true,
                ),
                (first_renewal, false),
                (renewed, false),
            ] {
                let mut exchange = request();
                assert_eq!(exchange.method(), &tiny_http::Method::Post);
                assert_eq!(exchange.url(), "/sessions");
                let payload: Value = serde_json::from_reader(exchange.as_reader()).unwrap();
                assert_eq!(payload, json!({"code":"sensitive-code"}));
                exchange
                    .respond(tiny_http::Response::from_string(session.to_string()))
                    .unwrap();
                if discard {
                    let revoke = request();
                    assert_eq!(revoke.method(), &tiny_http::Method::Delete);
                    assert_eq!(
                        revoke.url(),
                        format!("/sessions/{}", session["session_id"].as_str().unwrap())
                    );
                    revoke
                        .respond(tiny_http::Response::from_string("{}"))
                        .unwrap();
                }
            }
        });
        let connect = json!({"name":"sensitive-bank","country":"PT","next_url":RETURN_TO});
        let callback = |state: &Value| browser.callback(state, "&code=sensitive-code");
        for expected in ["empty", "currency", "unidentified", "failed"] {
            check_return(&callback(&connect), expected, None);
        }
        check_return(&callback(&connect), "connected", Some([1, 1, 2]));
        check_return(&callback(&connect), "duplicate", None);
        let linked = db.query_row(
            "SELECT authorized_until='2027-02-01 09:00:00' AND bank_country='PT'
            AND (SELECT count(*) FROM ledger_account)=2 AND (SELECT count(*) FROM ledger_bankaccount)=2
            AND (SELECT count(*) FROM ledger_banksyncrun)=1 FROM ledger_bankconnection WHERE id=2",
            [], |row| row.get::<_, bool>(0)
        ).unwrap();
        assert!(linked);
        db.execute_batch(
            "UPDATE ledger_bankconnection SET status='needs_reconnect' WHERE id=1;
            UPDATE ledger_bankaccount SET identification_hash='sensitive-hash' WHERE id=1",
        )
        .unwrap();
        let renewal = |db: &Connection| {
            BankConnection::load(db, 1)
                .unwrap()
                .unwrap()
                .reconnect(chrono::Utc::now(), |_| None)
                .unwrap()
                .state(RETURN_TO)
        };
        let state = renewal(db);
        let duplicate = callback(&state);
        check_return(&duplicate, "duplicate", None);
        let legacy = form_urlencoded::parse(duplicate.split_once('?').unwrap().1.as_bytes())
            .find(|(name, _)| name == "bank_message")
            .unwrap()
            .1;
        assert!(legacy.contains("repetidas"), "{legacy}");
        check_return(&callback(&state), "reconnected", Some([1, 0, 0]));
        check_return(&callback(&state), "changed", None);
        assert_eq!(
            bank_sync::mark_disconnected(
                db,
                1,
                "sensitive-renewal",
                &sqlite_timestamp(chrono::Utc::now())
            )
            .unwrap(),
            Some(1)
        );
        db.execute_batch(
            "CREATE TRIGGER reject_job BEFORE INSERT ON ledger_banksyncrun
            BEGIN SELECT RAISE(FAIL,'sensitive-error'); END;",
        )
        .unwrap();
        let state = renewal(db);
        check_return(&callback(&state), "queue_failed", None);
        mock.join().unwrap();
        let saved = db.query_row(
            "SELECT c.session_id='sensitive-saved' AND c.status='authorized'
            AND c.sync_status='idle' AND c.authorized_until='2027-06-03 00:00:00'
            AND b.id=1 AND b.account_id=1 AND b.remote_uid='sensitive-rotated'
            AND (SELECT count(*) FROM ledger_bankconnection)=2 AND (SELECT count(*) FROM ledger_bankaccount)=2
            AND NOT EXISTS(SELECT 1 FROM ledger_banksyncrun WHERE connection_id=1 AND status='queued')
            FROM ledger_bankconnection c JOIN ledger_bankaccount b ON c.id=b.connection_id WHERE c.id=1",
            [], |row| row.get::<_, bool>(0)
        ).unwrap();
        assert!(saved);
        db.execute_batch("DROP TRIGGER reject_job").unwrap();
        for _ in 0..2 {
            assert_eq!(
                browser
                    .post("/api/bank-connections/1/sync/async/", b"")
                    .status,
                202
            );
        }
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM ledger_banksyncrun WHERE connection_id=1 AND status='queued'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
    });
}

#[test]
fn live_directory_and_consent_are_checked_on_connect_and_renewal() {
    with_connection(|database, db| {
        let (browser, provider) = simulated_provider(database);
        let mock = std::thread::spawn(move || {
            let mut auths = 0;
            let mut cases = [
                json!({}),
                json!({"active":false}),
                json!({"active":true,"countries":[],"services":["AIS"]}),
                json!({"active":true,"countries":["DE","ES"],"services":["AIS"]}),
            ]
            .into_iter();
            while auths < 3 {
                let mut req = provider
                    .recv_timeout(std::time::Duration::from_secs(8))
                    .unwrap()
                    .expect("expected provider request");
                let path = req.url().to_owned();
                let max_seconds = if auths < 2 { 180 * 86400 } else { 3600 };
                let data = match path.as_str() {
                    "/application" => cases.next().unwrap_or_else(
                        || json!({"active":true,"countries":["FR","DE"],"services":["AIS"]}),
                    ),
                    "/aspsps?country=ES&service=AIS&psu_type=personal" => json!({}),
                    "/aspsps?country=FR&service=AIS&psu_type=personal" => {
                        json!({"aspsps":[{"country":"FR","name":"Banco","psu_types":["personal"],"maximum_consent_validity":max_seconds}]})
                    }
                    "/aspsps?country=DE&service=AIS&psu_type=personal" => json!({"aspsps":[]}),
                    "/auth" => {
                        let body: Value = serde_json::from_reader(req.as_reader()).unwrap();
                        let state = backend_rust::signed_json::SignedJson::BankReturn
                            .verify(body["state"].as_str().unwrap(), TEST_SECRET)
                            .unwrap();
                        assert_eq!(state["country"], "FR");
                        assert_eq!(state["name"], "Banco");
                        if state.get("reconnect_connection_id").is_none() {
                            assert_eq!(state["next_url"], "/local?filter=one&filter=two#bank");
                        } else {
                            assert!(state.get("next_url").is_none());
                        }
                        assert!(state.as_object().unwrap().keys().all(|key| matches!(
                            key.as_str(),
                            "country"
                                | "name"
                                | "next_url"
                                | "reconnect_connection_id"
                                | "reconnect_revision"
                        )));
                        assert_eq!(body["aspsp"], json!({"name":"Banco","country":"FR"}));
                        assert_eq!(body["psu_type"], "personal");
                        let until = chrono::DateTime::parse_from_rfc3339(
                            body["access"]["valid_until"].as_str().unwrap(),
                        )
                        .unwrap();
                        assert!(
                            (max_seconds - 10..=max_seconds)
                                .contains(&(until.timestamp() - chrono::Utc::now().timestamp()))
                        );
                        assert_eq!(until.timestamp_subsec_nanos(), 0);
                        auths += 1;
                        if auths == 1 {
                            json!({"url":"http://bank.example.org/login"})
                        } else {
                            json!({"url":"https://bank.example.org/login"})
                        }
                    }
                    _ => panic!("unexpected provider request: {path}"),
                };
                req.respond(tiny_http::Response::from_string(data.to_string()))
                    .unwrap();
            }
        });
        let path = "/api/bank-connect/";
        for (status, code) in [
            (502, "bank_unavailable"),
            (403, "bank_inactive"),
            (403, "bank_service"),
            (502, "bank_unavailable"),
        ] {
            let response = browser.server.exchange("GET", path, None, &[], None, None);
            assert_eq!(response.status, status);
            assert_eq!(response.json()["code"], code);
        }
        db.execute(
            "UPDATE ledger_bankconnection SET status='needs_reconnect'",
            [],
        )
        .unwrap();
        assert_eq!(
            browser
                .post("/api/bank-connections/1/reconnect/", b"{}")
                .status,
            400
        );
        for (requested, expected) in [("fr", "FR"), ("GB", "DE")] {
            let result = browser
                .server
                .exchange(
                    "GET",
                    &format!("{path}?country={requested}"),
                    None,
                    &[],
                    None,
                    None,
                )
                .json();
            assert_eq!(result["countries"], json!(["DE", "FR"]));
            assert_eq!(result["country"], expected);
            assert_eq!(
                result["banks"].as_array().unwrap().len(),
                usize::from(expected == "FR")
            );
        }
        for (country, name) in [("ES", "Banco"), ("DE", "Banco"), ("FR", "Other")] {
            let body = json!({"bank_name":name,"bank_country":country});
            assert_eq!(browser.post(path, body.to_string().as_bytes()).status, 400);
        }
        let body = json!({"bank_name":"Banco","bank_country":"fr","maximum_consent_validity":7776000,"return_to":RETURN_TO}).to_string();
        assert_eq!(browser.post(path, body.as_bytes()).status, 502);
        assert_eq!(browser.post(path, body.as_bytes()).status, 200);
        db.execute(
            "UPDATE ledger_bankconnection SET bank_country='fr',status='needs_reconnect'",
            [],
        )
        .unwrap();
        assert_eq!(
            browser
                .post(
                    "/api/bank-connections/1/reconnect/",
                    br#"{"bank_country":"DE"}"#
                )
                .status,
            200
        );
        mock.join().unwrap();
    });
}

#[test]
fn pending_links_are_private_single_use_and_never_enqueued_on_cancel() {
    with_connection(|database, db| {
        db.execute_batch(
            "INSERT INTO ledger_account (id,name,kind,opening_balance,active,color,created_at)
            VALUES (2,'Banco diaria','checking',150,1,'#111111','2020-01-01')",
        )
        .unwrap();
        let (browser, provider) = simulated_provider(database);
        let mock = std::thread::spawn(move || {
            let request = || {
                provider
                    .recv_timeout(std::time::Duration::from_secs(8))
                    .unwrap()
                    .unwrap()
            };
            for id in ["cancelled", "accepted"] {
                let exchange = request();
                assert_eq!(exchange.url(), "/sessions");
                let issued = json!({"session_id":format!("sensitive-{id}"),"accounts":[
                    {"uid":"sensitive-checking","currency":"EUR","name":"Diaria","account_id":{"iban":"ES00 0000 1234"}},
                    {"uid":"sensitive-savings","currency":"EUR","name":"Ahorro","identification_hash":"sensitive-hash"}]});
                exchange
                    .respond(tiny_http::Response::from_string(issued.to_string()))
                    .unwrap();
                if id == "cancelled" {
                    let revoke = request();
                    assert_eq!(revoke.method(), &tiny_http::Method::Delete);
                    assert_eq!(revoke.url(), "/sessions/sensitive-cancelled");
                    revoke
                        .respond(tiny_http::Response::from_string("{}"))
                        .unwrap();
                }
            }
        });
        let preview = || {
            let response = browser
                .server
                .exchange("GET", "/api/bootstrap/", None, &[], None, None);
            assert_eq!(response.status, 200);
            response.json()["bank_choice"].clone()
        };
        let open = || {
            let url = browser.callback(
                &json!({"name":"Banco","country":"ES","next_url":RETURN_TO}),
                "&code=code",
            );
            assert!(url.contains("bank_notice=choose") && !url.contains("bank_linked"));
            let offer = preview();
            assert!(offer["token"].is_string());
            assert!(!url.contains(offer["token"].as_str().unwrap()));
            assert!(
                !offer.to_string().contains("sensitive") && !offer.to_string().contains("ES00")
            );
            assert_eq!(offer["local"], json!([{"id":2,"name":"Banco diaria"}]));
            assert_eq!(offer["remote"][0]["name"], "Ahorro");
            assert_eq!(offer["remote"][1]["ending"], "1234");
            assert!(db.query_row("SELECT (SELECT count(*) FROM ledger_account)=2
                AND (SELECT count(*) FROM ledger_bankconnection)=1 AND (SELECT count(*) FROM ledger_banksyncrun)=0",[],|row| row.get::<_,bool>(0)).unwrap());
            offer["token"].clone()
        };
        let path = "/api/bank-connections/choose/";
        let post = |body: Value| browser.post(path, body.to_string().as_bytes());
        let first = open();
        let cancel = post(json!({"token":first,"cancel":true}));
        assert_eq!(cancel.json(), json!({"ok":true,"revoked":true}));
        assert!(preview().is_null());
        let token = open();
        assert_ne!(token, first);
        assert_eq!(post(json!({"token":first,"targets":[null,2]})).status, 409);
        for targets in [
            json!([2]),
            json!([2, 2]),
            json!([1, 2]),
            json!(["2", null]),
            json!([true, 2]),
        ] {
            assert_eq!(post(json!({"token":token,"targets":targets})).status, 400);
        }
        let confirm = json!({"token":token,"targets":[null,2]});
        assert_eq!(
            browser
                .server
                .exchange(
                    "POST",
                    path,
                    Some("application/json"),
                    confirm.to_string().as_bytes(),
                    None,
                    None
                )
                .status,
            403
        );
        assert_eq!(preview()["token"], token);
        assert_eq!(post(confirm.clone()).json()["linked"], 2);
        assert_eq!(post(confirm).status, 409);
        assert!(preview().is_null());
        assert!(
            db.query_row(
                "SELECT a.opening_balance=150 AND b.remote_uid='sensitive-checking'
            AND (SELECT count(*) FROM ledger_banksyncrun)=1
            FROM ledger_account a JOIN ledger_bankaccount b ON b.account_id=a.id WHERE a.id=2",
                [],
                |row| row.get::<_, bool>(0)
            )
            .unwrap()
        );
        mock.join().unwrap();
    })
}
