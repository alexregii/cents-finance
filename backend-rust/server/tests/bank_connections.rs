//! Native banking contracts with an unavailable or simulated loopback provider.
#[path = "http/support.rs"]
mod support;

use bank_sync::connections::create_connection;
use rusqlite::Connection;
use serde_json::{Value, json};
use std::path::Path;
use support::{Response, Server};

const TEST_SECRET: &str = "bank-test-only";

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
        let (status, data, _) = self
            .server
            .exchange("GET", &path, None, &[], None, None)
            .into_json();
        assert_eq!(status, 200);
        data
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
fn manual_and_async_requests_report_an_existing_worker_without_restarting_it() {
    with_connection(|database, db| {
        let now = bank_sync::connections::sqlite_timestamp(chrono::Utc::now());
        let (run, claimed) = bank_sync::begin_connection_sync(db, 1, &now).unwrap();
        assert!(claimed);
        let browser = Browser::start(database, false);
        let posted = browser.post("/api/bank-connections/1/sync/async/", b"");
        assert_eq!(posted.status, 200);
        let posted = posted.json();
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
        assert_eq!(initial["job_id"], Value::Null);
        assert_eq!(initial["job_status"], Value::Null);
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
        let job = queued.json();
        assert_eq!(job["status_url"], "/api/bank-connections/1/sync/status/");
        assert_eq!(browser.post(enqueue, b"").json(), job);
        assert_eq!(browser.post(disconnect, b"").status, 409);
        let failed = browser.post(sync, b"");
        assert_eq!(failed.status, 400);
        assert_eq!(failed.json()["status"], "failed");
        let latest = browser.status("sync/status");
        assert_eq!(latest["job_id"], job["job_id"]);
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

impl Response {
    pub fn into_json(self) -> (u16, Value, String) {
        let body = if self.status == 405 {
            assert!(self.body.is_empty(), "expected an empty 405 response");
            Value::Null
        } else {
            serde_json::from_slice(&self.body).expect("JSON response")
        };
        (self.status, body, self.headers)
    }
}

#[test]
fn live_directory_and_consent_are_checked_on_connect_and_renewal() {
    with_connection(|database, db| {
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
        let body =
            br#"{"bank_name":"Banco","bank_country":"fr","maximum_consent_validity":7776000}"#;
        assert_eq!(browser.post(path, body).status, 502);
        assert_eq!(browser.post(path, body).status, 200);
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
