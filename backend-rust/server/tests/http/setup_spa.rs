use super::support::{self, Response, Server as TestServer};
use backend_rust_auth::random_string;
use rusqlite::Connection;
use serde_json::json;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Barrier},
    thread,
};

impl TestServer {
    fn start(db: &Path, vars: &[(&str, &str)]) -> Self {
        let mut cmd = support::command(db, "0", "test-secret-for-setup-spa");
        cmd.env("DJANGO_REQUIRE_AUTH", "1")
            .env(
                "DJANGO_ALLOWED_HOSTS",
                "127.0.0.1,localhost,cents.example.com",
            )
            .env("DJANGO_SECURE_COOKIES", "0")
            .env("DJANGO_CSRF_COOKIE_SECURE", "0")
            .env_remove("APP_SETUP_TOKEN_FILE")
            .env_remove("APP_SETUP_ENABLED")
            .env_remove("APP_STATIC_DIR")
            .env_remove("DEMO_MODE")
            .envs(vars.iter().copied());
        Self::launch(&mut cmd, 10)
    }

    fn request(&self, method: &str, path: &str, headers: &[(&str, &str)], body: &[u8]) -> Response {
        let has_host = headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("Host"));
        let mut raw = format!("{method} {path} HTTP/1.1\r\n");
        if !has_host {
            raw.push_str("Host: 127.0.0.1\r\n");
        }
        raw.push_str(&format!(
            "Connection: close\r\nContent-Length: {}\r\n",
            body.len()
        ));
        for (k, v) in headers {
            raw.push_str(&format!("{k}: {v}\r\n"));
        }
        raw.push_str("\r\n");

        self.send_http(&raw, |stream| stream.write_all(body).unwrap())
    }
}
fn migrated_db(dir: &Path) -> PathBuf {
    let path = dir.join("app.sqlite3");
    let mut db = Connection::open(&path).unwrap();
    ledger_sqlite_migrations::migrate(&mut db).unwrap();
    path
}

#[test]
fn session_exposes_setup_required_and_demo_mode_flags() {
    let dir = tempfile::tempdir().unwrap();
    let db = migrated_db(dir.path());
    let server = TestServer::start(&db, &[]);

    let resp = server.request("GET", "/api/auth/session/", &[], b"");
    assert_eq!(resp.status, 200);
    let data = resp.json();
    assert_eq!(data["ok"], true);
    assert_eq!(data["required"], true);
    assert_eq!(data["authenticated"], false);
    assert_eq!(data["setup_required"], true);
    assert_eq!(data["demo_mode"], false);
    assert!(data["csrf_token"].as_str().is_some_and(|t| t.len() == 64));

    let server = TestServer::start(&db, &[("DEMO_MODE", "true")]);
    let demo = server.request("GET", "/api/auth/session/", &[], b"");
    assert_eq!(demo.status, 200);
    assert_eq!(demo.json()["demo_mode"], true);

    let server = TestServer::start(&db, &[("DEMO_MODE", "false")]);
    let not_demo = server.request("GET", "/api/auth/session/", &[], b"");
    assert_eq!(not_demo.json()["demo_mode"], false);
}

#[test]
fn setup_enforces_csrf_password_policy_authenticates_and_locks_after_first_account() {
    let dir = tempfile::tempdir().unwrap();
    let db = migrated_db(dir.path());
    let server = TestServer::start(&db, &[]);

    let wrong_method = server.request("GET", "/api/auth/setup/", &[], b"");
    assert_eq!(wrong_method.status, 405);
    assert_eq!(wrong_method.header("Allow"), Some("POST"));

    let boot = server.request("GET", "/api/auth/session/", &[], b"");
    let csrf = boot.json()["csrf_token"].as_str().unwrap().to_owned();
    let csrf_cookie = boot.cookie("csrftoken");
    let cookie_header = format!("csrftoken={csrf_cookie}");
    let strong_password = format!("Ac4!{}", random_string(4));

    // CSRF checks match login.
    let no_csrf = server.request(
        "POST",
        "/api/auth/setup/",
        &[("Content-Type", "application/json")],
        json!({"username": "owner", "password": strong_password})
            .to_string()
            .as_bytes(),
    );
    assert_eq!(no_csrf.status, 403);

    let bad_origin = server.request(
        "POST",
        "/api/auth/setup/",
        &[
            ("Content-Type", "application/json"),
            ("Cookie", &cookie_header),
            ("X-CSRFToken", &csrf),
            ("Origin", "https://evil.example"),
        ],
        json!({"username": "owner", "password": strong_password})
            .to_string()
            .as_bytes(),
    );
    assert_eq!(bad_origin.status, 403);

    // Existing username & password validators apply.
    for (user, pass) in [
        ("bad user!", strong_password.as_str()),
        ("owner", "short123"),
        ("owner", "123456789012"),
        ("owner", "password1234"),
        ("owner_account", "owner_account1"),
    ] {
        // Fresh server per check avoids hitting the 6-request rate limit during validation checks.
        let s = TestServer::start(&db, &[]);
        let b = s.request("GET", "/api/auth/session/", &[], b"");
        let t = b.json()["csrf_token"].as_str().unwrap().to_owned();
        let c = format!("csrftoken={}", b.cookie("csrftoken"));
        let rejected = s.request(
            "POST",
            "/api/auth/setup/",
            &[
                ("Content-Type", "application/json"),
                ("Cookie", &c),
                ("X-CSRFToken", &t),
            ],
            json!({"username": user, "password": pass})
                .to_string()
                .as_bytes(),
        );
        assert_eq!(rejected.status, 400, "{user}/{pass}");
    }

    // Valid first account creation succeeds and logs the user in atomically.
    let created = server.request(
        "POST",
        "/api/auth/setup/",
        &[
            ("Content-Type", "application/json"),
            ("Cookie", &cookie_header),
            ("X-CSRFToken", &csrf),
        ],
        json!({"username": "owner", "password": strong_password})
            .to_string()
            .as_bytes(),
    );
    assert_eq!(created.status, 200, "{}", created.json());
    let created_json = created.json();
    assert_eq!(created_json["ok"], true);
    assert_eq!(created_json["authenticated"], true);
    assert_eq!(created_json["username"], "owner");
    assert_eq!(created_json["setup_required"], false);
    assert!(created_json["expires_at"].as_str().is_some());
    let session_id = created.cookie("sessionid");
    let rotated_csrf = created.cookie("csrftoken");
    assert_ne!(rotated_csrf, csrf_cookie);

    // Returned session authenticates both API and staff admin.
    let auth_cookie = format!("sessionid={session_id}; csrftoken={rotated_csrf}");
    let categories = server.request("GET", "/api/categories/", &[("Cookie", &auth_cookie)], b"");
    assert_eq!(categories.status, 200);
    let imports = server
        .request("GET", "/api/imports/", &[("Cookie", &auth_cookie)], b"")
        .json();
    assert_eq!(imports["profiles"][0]["name"], "Generic CSV");
    let id = imports["profiles"][0]["id"].as_i64().unwrap();
    assert_eq!(imports["default_profile_id"], id);
    let admin = server.request("GET", "/admin/", &[("Cookie", &auth_cookie)], b"");
    assert_eq!(admin.status, 200);

    // Anonymous session now reports setup_required = false and setup is locked forever.
    let anon = server.request("GET", "/api/auth/session/", &[], b"");
    assert_eq!(anon.json()["setup_required"], false);
    let repeat = server.request(
        "POST",
        "/api/auth/setup/",
        &[
            ("Content-Type", "application/json"),
            ("Cookie", &cookie_header),
            ("X-CSRFToken", &csrf),
        ],
        json!({"username": "second", "password": strong_password})
            .to_string()
            .as_bytes(),
    );
    assert_eq!(repeat.status, 409);

    // Deactivating the sole user must never reopen setup.
    let conn = Connection::open(&db).unwrap();
    assert!(
        conn.prepare("SELECT 1 FROM ledger_category WHERE name='Groceries'")
            .unwrap()
            .exists([])
            .unwrap()
    );
    conn.execute("UPDATE auth_user SET is_active=0", [])
        .unwrap();
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM auth_user", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 1);
    let after_deactivate = server.request("GET", "/api/auth/session/", &[], b"");
    assert_eq!(after_deactivate.json()["setup_required"], false);
    conn.execute("DELETE FROM auth_user", []).unwrap();
    assert_eq!(
        server.request("GET", "/api/auth/session/", &[], b"").json()["setup_required"],
        false
    );
}

#[test]
fn concurrent_setup_requests_only_create_one_account() {
    let dir = tempfile::tempdir().unwrap();
    let db = migrated_db(dir.path());
    let server = Arc::new(TestServer::start(&db, &[]));

    let boot = server.request("GET", "/api/auth/session/", &[], b"");
    let csrf = boot.json()["csrf_token"].as_str().unwrap().to_owned();
    let cookie = format!("csrftoken={}", boot.cookie("csrftoken"));

    // 5 concurrent setup requests fit within the 6-request burst limit so all race the DB lock.
    let racers = 5;
    let barrier = Arc::new(Barrier::new(racers));
    let mut handles = Vec::new();
    for index in 0..racers {
        let server = Arc::clone(&server);
        let barrier = Arc::clone(&barrier);
        let csrf = csrf.clone();
        let cookie = cookie.clone();
        handles.push(thread::spawn(move || {
            let body = json!({
                "username": format!("racer{index}"),
                "password": format!("StrongPass-{index}-{}", random_string(16))
            })
            .to_string();
            barrier.wait();
            server
                .request(
                    "POST",
                    "/api/auth/setup/",
                    &[
                        ("Content-Type", "application/json"),
                        ("Cookie", &cookie),
                        ("X-CSRFToken", &csrf),
                    ],
                    body.as_bytes(),
                )
                .status
        }));
    }

    let statuses: Vec<u16> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    assert_eq!(
        statuses.iter().filter(|&&s| s == 200).count(),
        1,
        "{statuses:?}"
    );
    assert_eq!(
        statuses.iter().filter(|&&s| s == 409).count(),
        racers - 1,
        "{statuses:?}"
    );

    let conn = Connection::open(&db).unwrap();
    let users: i64 = conn
        .query_row("SELECT COUNT(*) FROM auth_user", [], |row| row.get(0))
        .unwrap();
    let sessions: i64 = conn
        .query_row("SELECT COUNT(*) FROM django_session", [], |row| row.get(0))
        .unwrap();
    assert_eq!(users, 1);
    assert_eq!(sessions, 1);
}

#[test]
fn damaged_or_populated_database_never_enables_setup() {
    let dir = tempfile::tempdir().unwrap();

    // 1) Empty SQLite database without tables.
    let blank = dir.path().join("blank.sqlite3");
    drop(Connection::open(&blank).unwrap());

    // 2) Only auth_user table without django_session / migrations.
    let partial = dir.path().join("partial.sqlite3");
    {
        let conn = Connection::open(&partial).unwrap();
        conn.execute_batch(
            "CREATE TABLE auth_user(id INTEGER PRIMARY KEY, password TEXT NOT NULL, last_login TEXT, \
             is_superuser BOOLEAN NOT NULL, username TEXT UNIQUE NOT NULL, first_name TEXT NOT NULL, \
             last_name TEXT NOT NULL, email TEXT NOT NULL, is_staff BOOLEAN NOT NULL, \
             is_active BOOLEAN NOT NULL, date_joined TEXT NOT NULL);",
        )
        .unwrap();
    }

    // 3) Migrated DB with wiped auth_user but pre-existing financial account.
    let populated = dir.path().join("populated.sqlite3");
    {
        let mut conn = Connection::open(&populated).unwrap();
        ledger_sqlite_migrations::migrate(&mut conn).unwrap();
        conn.execute(
            "INSERT INTO ledger_account (name, kind, color, opening_balance, active, created_at) \
             VALUES ('Checking', 'checking', '#3478f6', '100.00', 1, '2026-01-01 00:00:00')",
            [],
        )
        .unwrap();
    }

    // 4) Non-SQLite corrupt bytes.
    let corrupt = dir.path().join("corrupt.sqlite3");
    fs::write(&corrupt, b"corrupted database bytes").unwrap();

    for (label, path) in [
        ("blank", blank),
        ("partial", partial),
        ("populated", populated),
        ("corrupt", corrupt),
    ] {
        let server = TestServer::start(&path, &[]);
        let session = server.request("GET", "/api/auth/session/", &[], b"");
        if session.status == 200 {
            assert_eq!(session.json()["setup_required"], false, "{label}");
            let csrf = session.json()["csrf_token"].as_str().unwrap().to_owned();
            let cookie = format!("csrftoken={}", session.cookie("csrftoken"));
            let setup = server.request(
                "POST",
                "/api/auth/setup/",
                &[
                    ("Content-Type", "application/json"),
                    ("Cookie", &cookie),
                    ("X-CSRFToken", &csrf),
                ],
                json!({"username": "owner", "password": format!("StrongPass-7{}", random_string(16))})
                    .to_string()
                    .as_bytes(),
            );
            assert_eq!(setup.status, 503, "{label}");
        } else {
            assert_eq!(session.status, 503, "{label}");
        }
    }
}

#[test]
fn setup_policy_blocks_when_disabled_or_remote_unless_explicitly_opted_in() {
    let dir = tempfile::tempdir().unwrap();
    let db = migrated_db(dir.path());
    let server = TestServer::start(&db, &[]);
    let strong = format!("StrongPass-7{}", random_string(16));

    // Default (unset): remote host or remote forwarded client headers block setup.
    for (label, extra_headers) in [
        ("remote host", vec![("Host", "cents.example.com")]),
        (
            "remote x-forwarded-for",
            vec![("Host", "127.0.0.1"), ("X-Forwarded-For", "203.0.113.5")],
        ),
        (
            "mixed x-forwarded-for",
            vec![
                ("Host", "127.0.0.1"),
                ("X-Forwarded-For", "127.0.0.1, 198.51.100.9"),
            ],
        ),
        (
            "remote x-real-ip",
            vec![("Host", "127.0.0.1"), ("X-Real-IP", "192.0.2.44")],
        ),
        (
            "remote forwarded header",
            vec![("Host", "127.0.0.1"), ("Forwarded", "for=203.0.113.7")],
        ),
        (
            "remote x-forwarded-host",
            vec![
                ("Host", "127.0.0.1"),
                ("X-Forwarded-Host", "cents.example.com"),
            ],
        ),
    ] {
        let sess = server.request("GET", "/api/auth/session/", &extra_headers, b"");
        assert_eq!(sess.status, 200, "{label}");
        assert_eq!(sess.json()["setup_required"], false, "{label}");

        let csrf = sess.json()["csrf_token"].as_str().unwrap().to_owned();
        let cookie = format!("csrftoken={}", sess.cookie("csrftoken"));
        let mut post_headers = extra_headers.clone();
        post_headers.push(("Content-Type", "application/json"));
        post_headers.push(("Cookie", &cookie));
        post_headers.push(("X-CSRFToken", &csrf));
        // Fresh server avoids rate limit across these 6 policy assertions.
        let s = TestServer::start(&db, &[]);
        let post = s.request(
            "POST",
            "/api/auth/setup/",
            &post_headers,
            json!({"username": "owner", "password": strong})
                .to_string()
                .as_bytes(),
        );
        assert_eq!(post.status, 403, "{label}");
    }

    // APP_SETUP_ENABLED=false disables setup even on pure localhost.
    let server = TestServer::start(&db, &[("APP_SETUP_ENABLED", "false")]);
    let disabled_sess = server.request("GET", "/api/auth/session/", &[], b"");
    assert_eq!(disabled_sess.json()["setup_required"], false);
    let csrf = disabled_sess.json()["csrf_token"]
        .as_str()
        .unwrap()
        .to_owned();
    let cookie = format!("csrftoken={}", disabled_sess.cookie("csrftoken"));
    let disabled_post = server.request(
        "POST",
        "/api/auth/setup/",
        &[
            ("Content-Type", "application/json"),
            ("Cookie", &cookie),
            ("X-CSRFToken", &csrf),
        ],
        json!({"username": "owner", "password": strong})
            .to_string()
            .as_bytes(),
    );
    assert_eq!(disabled_post.status, 403);

    // A public host must prove control of the installation before claiming it.
    let server = TestServer::start(&db, &[("APP_SETUP_ENABLED", "true")]);
    let remote_headers = [
        ("Host", "cents.example.com"),
        ("X-Forwarded-For", "203.0.113.5"),
        ("X-Forwarded-Proto", "https"),
        ("Origin", "https://cents.example.com"),
    ];
    assert_eq!(
        server
            .request("GET", "/api/auth/session/", &remote_headers, b"")
            .json()["setup_required"],
        false
    );
    let code_path = dir.path().join("setup-code");
    let code = random_string(40);
    fs::write(&code_path, &code).unwrap();
    let server = TestServer::start(
        &db,
        &[
            ("APP_SETUP_ENABLED", "true"),
            ("APP_SETUP_TOKEN_FILE", code_path.to_str().unwrap()),
            ("APP_ORIGIN", "https://cents.example.com"),
            ("DJANGO_SECURE_COOKIES", "1"),
            ("DJANGO_CSRF_COOKIE_SECURE", "1"),
        ],
    );
    assert_eq!(
        server
            .request("GET", "/api/auth/session/", &remote_headers[..2], b"")
            .json()["setup_required"],
        false
    );
    let sess = server.request("GET", "/api/auth/session/", &remote_headers, b"");
    assert_eq!(sess.json()["setup_required"], true);
    assert_eq!(sess.json()["setup_code_required"], true);
    assert!(!sess.json().to_string().contains(&code));
    let csrf = sess.json()["csrf_token"].as_str().unwrap().to_owned();
    let cookie = format!("csrftoken={}", sess.cookie("csrftoken"));
    let mut headers = remote_headers.to_vec();
    headers.extend([
        ("Cookie", cookie.as_str()),
        ("X-CSRFToken", csrf.as_str()),
        ("Content-Type", "application/json"),
    ]);
    let submit = |token: &str| {
        server.request(
            "POST",
            "/api/auth/setup/",
            &headers,
            json!({"username":"remote_owner","password":strong,"setup_code":token})
                .to_string()
                .as_bytes(),
        )
    };
    assert_eq!(submit("wrong").status, 403);
    let opt_in_post = submit(&code);
    assert_eq!(opt_in_post.status, 200);
    assert_eq!(opt_in_post.json()["authenticated"], true);
    assert_eq!(opt_in_post.json()["setup_required"], false);
}

#[test]
fn rate_limits_login_and_setup_without_trusting_forwarded_headers() {
    let dir = tempfile::tempdir().unwrap();
    let db = migrated_db(dir.path());
    let server = TestServer::start(&db, &[]);

    // 6 requests across login/setup with spoofed X-Forwarded-For & X-Real-IP headers exhaust the burst.
    for attempt in 0..6 {
        let spoof = format!("198.51.100.{}", attempt + 1);
        let path = if attempt % 2 == 0 {
            "/api/auth/login/"
        } else {
            "/api/auth/setup/"
        };
        let resp = server.request(
            "POST",
            path,
            &[
                ("Content-Type", "application/json"),
                ("X-Forwarded-For", &spoof),
                ("X-Real-IP", &spoof),
            ],
            b"{}",
        );
        assert_eq!(resp.status, 403, "attempt {attempt} should reach CSRF");
    }

    // 7th attempt with yet another spoofed IP must still be rate-limited (429).
    let limited = server.request(
        "POST",
        "/api/auth/login/",
        &[
            ("Content-Type", "application/json"),
            ("X-Forwarded-For", "203.0.113.99"),
            ("X-Real-IP", "203.0.113.99"),
        ],
        b"{}",
    );
    assert_eq!(limited.status, 429);
    assert_eq!(limited.header("Cache-Control"), Some("no-store"));
    let retry_after: u64 = limited
        .header("Retry-After")
        .expect("Retry-After header")
        .parse()
        .unwrap();
    assert!((1..=6).contains(&retry_after));

    // Session GET and method mismatch remain unaffected.
    assert_eq!(
        server.request("GET", "/api/auth/session/", &[], b"").status,
        200
    );
    assert_eq!(
        server.request("GET", "/api/auth/login/", &[], b"").status,
        405
    );
}

#[test]
fn spa_serving_handles_assets_manifest_sw_headers_fallback_traversal_and_reserved_routes() {
    let dir = tempfile::tempdir().unwrap();
    let db = migrated_db(dir.path());
    let static_root = dir.path().join("dist");
    fs::create_dir_all(static_root.join("assets")).unwrap();
    fs::create_dir_all(static_root.join("brand")).unwrap();
    fs::write(
        static_root.join("index.html"),
        "<!doctype html><h1>Cents</h1>",
    )
    .unwrap();
    for name in [
        "manifest.webmanifest",
        "manifest.es.webmanifest",
        "manifest.fr.webmanifest",
        "manifest.de.webmanifest",
    ] {
        fs::write(static_root.join(name), r#"{"name":"Cents"}"#).unwrap();
    }
    fs::write(
        static_root.join("sw.js"),
        "self.addEventListener('fetch',()=>{});",
    )
    .unwrap();
    fs::write(
        static_root.join("assets/app-1a2b3c.js"),
        "console.log('ok');",
    )
    .unwrap();
    fs::write(static_root.join("brand/icon-192.png"), b"\x89PNG\r\n\x1a\n").unwrap();
    fs::write(static_root.join(".env"), "SECRET=do-not-leak").unwrap();
    fs::write(static_root.join("dump.sqlite3"), "raw-db-secret").unwrap();

    let outside = dir.path().join("outside.txt");
    fs::write(&outside, "outside-secret").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, static_root.join("assets/escape.js")).unwrap();

    let server = TestServer::start(&db, &[("APP_STATIC_DIR", static_root.to_str().unwrap())]);

    // Root and SPA client-side routes serve index.html with security headers and no-cache.
    for spa_route in ["/", "/movimientos/", "/accounts/42"] {
        let resp = server.request("GET", spa_route, &[], b"");
        assert_eq!(resp.status, 200, "{spa_route}");
        assert_eq!(
            resp.header("Content-Type"),
            Some("text/html; charset=utf-8"),
            "{spa_route}"
        );
        assert_eq!(
            resp.header("Cache-Control"),
            Some("no-cache"),
            "{spa_route}"
        );
        assert_eq!(resp.header("X-Content-Type-Options"), Some("nosniff"));
        assert_eq!(resp.header("X-Frame-Options"), Some("DENY"));
        assert_eq!(resp.header("Referrer-Policy"), Some("same-origin"));
        assert!(
            resp.header("Content-Security-Policy")
                .is_some_and(|csp| csp.contains("default-src 'self'")
                    && csp.contains("frame-ancestors 'none'")
                    && csp.contains("object-src 'none'")),
            "{spa_route}"
        );
        assert_eq!(resp.body, b"<!doctype html><h1>Cents</h1>", "{spa_route}");
        assert_eq!(resp.header("Content-Length"), Some("29"), "{spa_route}");
        assert!(resp.header("Transfer-Encoding").is_none());
    }

    let head = server.request("HEAD", "/", &[], b"");
    assert_eq!(head.status, 200);
    assert_eq!(
        head.header("Content-Type"),
        Some("text/html; charset=utf-8")
    );
    assert_eq!(head.header("Content-Length"), Some("29"));
    assert!(head.header("Transfer-Encoding").is_none());
    assert!(head.body.is_empty());

    // Unsafe methods must NEVER fall back to index.html.
    let post_spa = server.request("POST", "/movimientos/", &[], b"");
    assert_eq!(post_spa.status, 404);
    assert_eq!(post_spa.json(), json!({"detail": "Not found."}));

    // Hashed assets get immutable cache; missing /assets/* returns 404 (not index.html).
    let js = server.request("GET", "/assets/app-1a2b3c.js", &[], b"");
    assert_eq!(js.status, 200);
    assert_eq!(
        js.header("Content-Type"),
        Some("text/javascript; charset=utf-8")
    );
    assert_eq!(
        js.header("Cache-Control"),
        Some("public, max-age=31536000, immutable")
    );
    let missing_asset = server.request("GET", "/assets/missing-deadbeef.js", &[], b"");
    assert_eq!(missing_asset.status, 404);
    assert_ne!(missing_asset.body, b"<!doctype html><h1>Cents</h1>");

    // Manifest and Service Worker have exact MIME types & cache policies.
    for path in [
        "/manifest.webmanifest",
        "/manifest.es.webmanifest",
        "/manifest.fr.webmanifest",
        "/manifest.de.webmanifest",
    ] {
        let manifest = server.request("GET", path, &[], b"");
        assert_eq!(manifest.status, 200);
        assert_eq!(
            manifest.header("Content-Type"),
            Some("application/manifest+json")
        );
        assert_eq!(manifest.header("Cache-Control"), Some("no-cache"));
    }
    let sw = server.request("GET", "/sw.js", &[], b"");
    assert_eq!(sw.status, 200);
    assert_eq!(
        sw.header("Content-Type"),
        Some("text/javascript; charset=utf-8")
    );
    assert_eq!(
        sw.header("Cache-Control"),
        Some("no-cache, no-store, must-revalidate")
    );

    let icon = server.request("GET", "/brand/icon-192.png", &[], b"");
    assert_eq!(icon.status, 200);
    assert_eq!(icon.header("Content-Type"), Some("image/png"));

    // Traversal, dotfile, disallowed extension, symlink escape, and missing file extensions all 404.
    let blocked_paths = [
        "//etc/passwd",
        "/../outside.txt",
        "/%2e%2e/outside.txt",
        "/assets/../../outside.txt",
        "/assets/%2e%2e/%2e%2e/outside.txt",
        "/assets/..%2f..%2foutside.txt",
        "/%5c..%5coutside.txt",
        "/.env",
        "/%2eenv",
        "/dump.sqlite3",
        "/missing.png",
        "/assets/escape.js",
    ];
    for path in blocked_paths {
        let resp = server.request("GET", path, &[], b"");
        assert_eq!(resp.status, 404, "path must be blocked: {path}");
        let body = String::from_utf8_lossy(&resp.body);
        assert!(!body.contains("outside-secret"), "{path}");
        assert!(!body.contains("do-not-leak"), "{path}");
        assert!(!body.contains("raw-db-secret"), "{path}");
        assert!(!body.contains("<h1>Cents</h1>"), "{path}");
    }

    // API, admin, health, and OAuth callback routes remain intact (never shadowed by SPA).
    let unknown_api = server.request("GET", "/api/does-not-exist/", &[], b"");
    assert_eq!(unknown_api.status, 404);
    assert_eq!(unknown_api.json(), json!({"detail": "Not found."}));

    let encoded_api = server.request("GET", "/%61pi/does-not-exist/", &[], b"");
    assert_eq!(encoded_api.status, 404);
    assert_eq!(encoded_api.json(), json!({"detail": "Not found."}));

    let session = server.request("GET", "/api/auth/session/", &[], b"");
    assert_eq!(session.status, 200);
    assert_eq!(session.json()["ok"], true);

    let admin = server.request("GET", "/admin/", &[], b"");
    assert_eq!(admin.status, 302);
    assert_eq!(admin.header("Location"), Some("/admin/login/?next=/admin/"));

    let callback = server.request(
        "GET",
        "/bancos/enable-banking/callback/?code=secret-oauth-code&state=invalid",
        &[],
        b"",
    );
    assert_eq!(callback.status, 302);
    assert_eq!(callback.header("Referrer-Policy"), Some("no-referrer"));
    assert!(callback.header("Content-Security-Policy").is_some());

    let health = server.request("GET", "/health/", &[], b"");
    assert_eq!(health.status, 200);
    assert_eq!(health.json()["status"], "ok");

    // Missing manifest/sw in an empty static dir must 404 instead of falling back to index.html.
    let minimal_static = dir.path().join("minimal");
    fs::create_dir_all(&minimal_static).unwrap();
    fs::write(minimal_static.join("index.html"), "<!doctype html>minimal").unwrap();
    let server = TestServer::start(&db, &[("APP_STATIC_DIR", minimal_static.to_str().unwrap())]);
    assert_eq!(
        server
            .request("GET", "/manifest.webmanifest", &[], b"")
            .status,
        404
    );
    assert_eq!(server.request("GET", "/sw.js", &[], b"").status, 404);

    // Unsetting APP_STATIC_DIR restores default 404 JSON on "/".
    let server = TestServer::start(&db, &[]);
    let no_spa = server.request("GET", "/", &[], b"");
    assert_eq!(no_spa.status, 404);
    assert_eq!(no_spa.json(), json!({"detail": "Not found."}));
}

fn add_second_user(db: &Connection) {
    db.execute_batch(
        "INSERT INTO auth_user
        (password,is_superuser,username,first_name,last_name,email,is_staff,is_active,date_joined)
        VALUES ('!',0,'second','','','',0,1,CURRENT_TIMESTAMP)",
    )
    .unwrap();
}

#[test]
fn onboarding_and_owner_scoped_mcp_access() {
    let dir = tempfile::tempdir().unwrap();
    let db = migrated_db(dir.path());
    let server = TestServer::start(&db, &[]);
    let boot = server.request("GET", "/api/auth/session/", &[], b"");
    let cookies = format!("csrftoken={}", boot.cookie("csrftoken"));
    let csrf = boot.json()["csrf_token"].as_str().unwrap().to_owned();
    let headers = [
        ("Cookie", cookies.as_str()),
        ("X-CSRFToken", csrf.as_str()),
        ("Content-Type", "application/json"),
    ];
    let pass = format!("B1!d{}", random_string(28));
    let mut setup = json!({"username":"alex","password":pass,"account_name":"Wallet","opening_balance":"-18.42","time_zone":"Bad/Zone"});
    assert_eq!(
        server
            .request(
                "POST",
                "/api/auth/setup/",
                &headers,
                setup.to_string().as_bytes()
            )
            .status,
        400
    );
    setup["time_zone"] = json!("Pacific/Auckland");
    setup["language"] = json!("es");
    let created = server.request(
        "POST",
        "/api/auth/setup/",
        &headers,
        setup.to_string().as_bytes(),
    );
    assert_eq!(created.status, 200);
    assert_eq!(created.json()["time_zone"], "Pacific/Auckland");
    let c = Connection::open(&db).unwrap();
    assert!(
        c.prepare("SELECT 1 FROM ledger_category WHERE name='Supermercado'")
            .unwrap()
            .exists([])
            .unwrap()
    );
    assert_eq!(
        c.query_row(
            "SELECT CAST(opening_balance AS TEXT) FROM ledger_account WHERE name='Wallet'",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "-18.42"
    );
    let cookies = format!(
        "sessionid={}; csrftoken={}",
        created.cookie("sessionid"),
        created.cookie("csrftoken")
    );
    let csrf = created.json()["csrf_token"].as_str().unwrap().to_owned();
    let headers = [
        ("Cookie", cookies.as_str()),
        ("X-CSRFToken", csrf.as_str()),
        ("Content-Type", "application/json"),
    ];
    let manage = "/api/mcp/clients/";
    let read = "/api/mcp/summary/";
    assert_eq!(server.request("GET", manage, &[], b"").status, 401);
    assert_eq!(server.request("GET", read, &headers, b"").status, 401);
    let body = json!({"name":"Local client","months":3,"days":1,"password":pass}).to_string();
    assert_eq!(
        server
            .request("POST", manage, &headers[..1], body.as_bytes())
            .status,
        403
    );
    let issued = server.request("POST", manage, &headers, body.as_bytes());
    assert_eq!(issued.status, 201);
    let token = format!("Bearer {}", issued.json()["token"].as_str().unwrap());
    let auth = [("Authorization", token.as_str())];
    let list = server.request("GET", manage, &headers, b"").json();
    assert_eq!(list["clients"][0]["months"], 3);
    assert_eq!(list["clients"][0]["id"], issued.json()["id"]);
    assert!(list["clients"][0].get("token").is_none());
    assert_eq!(
        server.request("GET", "/api/accounts/", &auth, b"").status,
        401
    );
    assert_eq!(
        server.request("GET", "/api/mcp/export/", &auth, b"").status,
        401
    );
    assert_eq!(server.request("POST", read, &auth, b"{}").status, 405);
    assert_eq!(
        server.request("GET", read, &[auth[0], auth[0]], b"").status,
        401
    );
    let today = chrono::Utc::now()
        .with_timezone(&chrono_tz::Pacific::Auckland)
        .date_naive();
    let months = [3, 2, 0].map(|offset| {
        (today - chrono::Months::new(offset))
            .format("%Y-%m")
            .to_string()
    });
    for month in &months {
        c.execute(
            "INSERT INTO ledger_transaction
             (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,account_id,allocation_revision)
             SELECT 'expense',1,?1||'-01','Test','','manual',?1,0,?1||'-01',?1||'-01',id,0
             FROM ledger_account WHERE name='Wallet'",
            [month],
        ).unwrap();
    }
    let data = server.request("GET", read, &auth, b"");
    assert_eq!(data.status, 200);
    let summary = data.json();
    assert_eq!(summary["scope"]["basis"], "analytics");
    assert!(summary.get("categories").is_none());
    let series = summary["monthly_series"].as_array().unwrap();
    assert_eq!(series.len(), 2, "{series:?}");
    assert_eq!(series[0]["month"], months[1], "{series:?}");
    assert_eq!(series[1]["month"], months[2]);
    add_second_user(&c);
    assert_eq!(server.request("GET", manage, &headers, b"").status, 403);
    assert_eq!(
        server
            .request("GET", "/api/mcp/export/", &headers, b"")
            .status,
        403
    );
    assert_eq!(server.request("GET", read, &auth, b"").status, 401);
    c.execute_batch("UPDATE auth_user SET is_superuser=1 WHERE username='second'")
        .unwrap();
    assert_eq!(
        server
            .request("POST", manage, &headers, body.as_bytes())
            .status,
        403
    );
    c.execute_batch("UPDATE auth_user SET is_active=0 WHERE username='second'")
        .unwrap();
    assert_eq!(server.request("GET", read, &auth, b"").status, 200);
    let revoke = json!({"id":list["clients"][0]["id"]}).to_string();
    assert_eq!(
        server
            .request("DELETE", manage, &headers, revoke.as_bytes())
            .status,
        200
    );
    assert_eq!(server.request("GET", read, &auth, b"").status, 401);
    drop(server);
    ledger_sqlite_migrations::migrate_path(&db).unwrap();
    let server = TestServer::start(&db, &[]);
    assert_eq!(
        server
            .request("GET", "/api/auth/session/", &headers, b"")
            .json()["time_zone"],
        "Pacific/Auckland"
    );
}

#[test]
fn a_localized_profile_name_does_not_override_an_owners_custom_format() {
    let dir = tempfile::tempdir().unwrap();
    let db = migrated_db(dir.path());
    let (_, cookies, _) = setup_owner_with(&db, json!({"language": "en"}));
    let c = Connection::open(&db).unwrap();
    c.execute_batch(
        "UPDATE ledger_importprofile SET name='My bank';
        INSERT INTO ledger_importprofile (name, delimiter, date_format, date_column,
           description_column, amount_column, category_column, subcategory_column)
        VALUES ('Standard-CSV',';','%d.%m.%Y','Buchungstag','Text','Betrag','',''),
               ('CSV générique',',','%Y-%m-%d','date','description','total','','')",
    )
    .unwrap();
    let server = TestServer::start(&db, &[]);
    let imports = server
        .request("GET", "/api/imports/", &[("Cookie", cookies.as_str())], b"")
        .json();
    assert_eq!(imports["profiles"][0]["name"], "My bank");
    assert!(imports["default_profile_id"].is_null());
}

#[test]
fn setup_only_translates_new_ledgers_and_keeps_owner_edits_across_restarts() {
    for (language, category, profile, next) in [
        ("fr", "Courses", "CSV générique", "de"),
        ("de", "Lebensmittel", "Standard-CSV", "fr"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let db = migrated_db(dir.path());
        let (_, cookies, _) = setup_owner_with(
            &db,
            json!({
                "language": language, "time_zone": "Europe/Berlin",
                "account_name": "Wallet", "opening_balance": "-18.42"
            }),
        );
        let c = cents_storage::open(&db).unwrap();
        let id: i64 = c
            .query_row(
                "SELECT id FROM ledger_category WHERE name=?1 AND kind='expense'",
                [category],
                |r| r.get(0),
            )
            .unwrap();
        c.execute(
            "UPDATE ledger_category SET name='My groceries' WHERE id=?1",
            [id],
        )
        .unwrap();
        c.execute("INSERT INTO ledger_categoryrule
            (description,normalized_description,kind,active,created_at,updated_at,category_id,
             priority,match_mode,account_id,amount_min,amount_max,last_test_result,application_count)
             VALUES ('Shop','shop','expense',1,'2026-01-01','2026-01-01',?1,1,'exact',NULL,NULL,NULL,'{}',0)", [id]).unwrap();
        let profile_id: i64 = c
            .query_row(
                "SELECT id FROM ledger_importprofile WHERE name=?1",
                [profile],
                |r| r.get(0),
            )
            .unwrap();
        for locale in [next, language] {
            let server = TestServer::start(&db, &[]);
            let headers = [("Cookie", cookies.as_str()), ("Accept-Language", locale)];
            let imports = server.request("GET", "/api/imports/", &headers, b"").json();
            assert_eq!(imports["profiles"].as_array().unwrap().len(), 1);
            assert_eq!(imports["default_profile_id"], profile_id);
            assert_eq!(imports["profiles"][0]["name"], profile);
            let session = server
                .request("GET", "/api/auth/session/", &headers, b"")
                .json();
            assert_eq!(session["setup_required"], false);
            assert_eq!(session["time_zone"], "Europe/Berlin");
            let count: i64 = c
                .query_row("SELECT COUNT(*) FROM ledger_category", [], |r| r.get(0))
                .unwrap();
            assert_eq!(count, 10);
            assert!(c.prepare("SELECT 1 FROM ledger_category c JOIN ledger_categoryrule r ON c.id=r.category_id
               WHERE c.id=?1 AND c.name='My groceries' AND r.description='Shop'").unwrap().exists([id]).unwrap());
            assert!(
                c.prepare(
                    "SELECT 1 FROM ledger_account WHERE name='Wallet' AND opening_balance=-18.42"
                )
                .unwrap()
                .exists([])
                .unwrap()
            );
        }
    }
}

fn setup_owner(db: &Path) -> (String, String, String) {
    setup_owner_with(db, json!({}))
}

fn setup_owner_with(db: &Path, mut payload: serde_json::Value) -> (String, String, String) {
    let server = TestServer::start(db, &[]);
    let boot = server.request("GET", "/api/auth/session/", &[], b"");
    let password = format!("B1!d{}", random_string(28));
    payload["username"] = json!("alex");
    payload["password"] = json!(password);
    let issued = server.request(
        "POST",
        "/api/auth/setup/",
        &[
            ("Cookie", &format!("csrftoken={}", boot.cookie("csrftoken"))),
            ("X-CSRFToken", boot.json()["csrf_token"].as_str().unwrap()),
            ("Content-Type", "application/json"),
        ],
        payload.to_string().as_bytes(),
    );
    assert_eq!(issued.status, 200);
    drop(server);
    let cookies = format!(
        "sessionid={}; csrftoken={}",
        issued.cookie("sessionid"),
        issued.cookie("csrftoken")
    );
    let csrf = issued.json()["csrf_token"].as_str().unwrap().to_owned();
    (password, cookies, csrf)
}

fn owner_headers<'a>(cookies: &'a str, csrf: &'a str) -> [(&'a str, &'a str); 6] {
    [
        ("Cookie", cookies),
        ("Host", "CENTS.example.com:443"),
        ("Origin", "https://cents.example.com"),
        ("X-Forwarded-Proto", "HTTPS"),
        ("Content-Type", "application/json"),
        ("X-CSRFToken", csrf),
    ]
}

fn standalone_vars(dir: &Path) -> [(&str, &str); 5] {
    [
        ("CENTS_STANDALONE", "1"),
        ("APP_BASE_DIR", dir.to_str().unwrap()),
        ("APP_ORIGIN", "https://cents.example.com:443/"),
        ("DJANGO_SECURE_COOKIES", "1"),
        ("DJANGO_CSRF_COOKIE_SECURE", "1"),
    ]
}

#[cfg(unix)]
#[test]
fn private_bank_setup_requires_owner_https_csrf_and_checks_password_before_provider() {
    let dir = tempfile::tempdir().unwrap();
    let db = migrated_db(dir.path());
    let (password, cookies, csrf) = setup_owner(&db);
    let headers = owner_headers(&cookies, &csrf);
    let vars = standalone_vars(dir.path());
    let path = "/api/bank-connect/setup/";
    let server = TestServer::start(&db, &vars);
    let prepare = br#"{"action":"prepare"}"#;
    assert_eq!(server.request("GET", path, &[], b"").status, 401);
    assert_eq!(server.request("GET", path, &headers[..3], b"").status, 403);
    assert_eq!(
        server.request("POST", path, &headers[..5], prepare).status,
        403
    );
    assert!(!dir.path().join("banking").exists());
    let mut invalid = headers;
    invalid[3] = ("X-Forwarded-Proto", "https,http");
    assert_eq!(server.request("GET", path, &invalid, b"").status, 403);
    let mut duplicate = headers.to_vec();
    duplicate.push(headers[3]);
    assert_eq!(server.request("GET", path, &duplicate, b"").status, 403);
    let c = Connection::open(&db).unwrap();
    add_second_user(&c);
    assert_eq!(server.request("GET", path, &headers, b"").status, 403);
    c.execute_batch("UPDATE auth_user SET is_active=0 WHERE username='second'")
        .unwrap();
    let info = server.request("GET", path, &headers, b"").json();
    assert_eq!(
        info["callback"],
        "https://cents.example.com/bancos/enable-banking/callback/"
    );
    assert!(info["certificate"].is_null());
    let made = server.request("POST", path, &headers, prepare);
    assert_eq!(made.status, 200);
    assert!(
        made.json()["certificate"]
            .as_str()
            .unwrap()
            .contains("BEGIN CERTIFICATE")
    );
    assert!(!made.json().to_string().contains("PRIVATE KEY"));
    for (pass, reason) in [("wrong", "bank_password"), (password.as_str(), "bank_id")] {
        let body = json!({"action":"activate","id":"invalid","password":pass});
        assert_eq!(
            server
                .request("POST", path, &headers, body.to_string().as_bytes())
                .json()["code"],
            reason
        );
    }
    assert!(!dir.path().join("banking/application").exists());
    let registration = dir.path().join("banking/application");
    let id = "3da32466-8322-4c79-9870-f7c0594ca090";
    let callback = info["callback"].as_str().unwrap();
    let bootstrap = || {
        server
            .request("GET", "/api/bootstrap/", &headers, b"")
            .json()
    };
    assert_eq!(bootstrap()["can_setup_bank"], true);
    fs::write(&registration, format!("{id}\n{callback}\n1")).unwrap();
    assert_eq!(server.request("GET", path, &headers, b"").status, 409);
    assert_ne!(bootstrap()["can_setup_bank"], true);
    c.execute_batch("UPDATE auth_user SET is_active=1, is_superuser=1 WHERE username='second'")
        .unwrap();
    for route in [
        path,
        "/api/bank-connect/",
        "/api/bank-connections/1/status/",
        "/bancos/enable-banking/callback/",
    ] {
        assert_eq!(
            server.request("GET", route, &headers, b"").status,
            403,
            "{route}"
        );
    }
    c.execute_batch("UPDATE auth_user SET is_active=0 WHERE username='second'")
        .unwrap();
    fs::write(
        &registration,
        format!("{id}\n{}\n1", callback.replace("cents.", "old.")),
    )
    .unwrap();
    assert_eq!(bootstrap()["can_setup_bank"], true);
    let changed = server.request("GET", path, &headers, b"").json();
    assert_eq!(changed["revalidate"], true);
    assert_eq!(changed["certificate"], made.json()["certificate"]);
    assert_eq!(changed["callback"], callback);
    let other = json!({"action":"activate","id":"21c355c3-7771-4124-813c-1832bcba0f6b","password":password});
    assert_eq!(
        server
            .request("POST", path, &headers, other.to_string().as_bytes())
            .json()["code"],
        "bank_id"
    );
    drop(server);
    let limited = TestServer::start(&db, &vars);
    for _ in 0..6 {
        assert_eq!(limited.request("POST", path, &headers, b"{}").status, 400);
    }
    assert_eq!(limited.request("POST", path, &headers, prepare).status, 429);
    drop(limited);
    for extra in [("DEMO_MODE", "true"), ("ENABLE_BANKING_APP_ID", "manual")] {
        let mut options = vars.to_vec();
        options.push(extra);
        let blocked = TestServer::start(&db, &options);
        assert_eq!(blocked.request("GET", path, &headers, b"").status, 403);
    }
}

#[test]
fn passkeys_require_owner_origin_csrf_and_password() {
    let dir = tempfile::tempdir().unwrap();
    let db = migrated_db(dir.path());
    let (password, cookies, csrf) = setup_owner(&db);
    let headers = owner_headers(&cookies, &csrf);
    let vars = standalone_vars(dir.path());
    let path = "/api/auth/passkeys/";
    let server = TestServer::start(&db, &vars);
    let status = server
        .request("GET", "/api/auth/session/", &headers, b"")
        .json();
    assert_eq!(status["passkeys_enabled"], true);
    assert_eq!(server.request("GET", path, &[], b"").status, 401);
    assert_eq!(
        server.request("GET", path, &headers[..3], b"").json()["enabled"],
        false
    );
    assert_eq!(
        server.request("GET", path, &headers, b"").json()["keys"],
        json!([])
    );
    let payload = json!({"action":"start","name":"Phone","password":password}).to_string();
    assert_eq!(
        server
            .request("POST", path, &headers[..5], payload.as_bytes())
            .status,
        403
    );
    assert_eq!(
        server
            .request(
                "POST",
                path,
                &headers,
                br#"{"action":"start","name":"Phone","password":"wrong"}"#
            )
            .json()["code"],
        "passkey_password"
    );
    let start = server
        .request("POST", path, &headers, payload.as_bytes())
        .json();
    assert_eq!(start["publicKey"]["rp"]["id"], "cents.example.com");
    assert_eq!(
        start["publicKey"]["authenticatorSelection"]["residentKey"],
        "preferred"
    );
    assert_eq!(
        start["publicKey"]["authenticatorSelection"]["userVerification"],
        "required"
    );
    let finish =
        json!({"action":"finish","challenge_id":start["challenge_id"],"credential":{}}).to_string();
    assert_eq!(
        server
            .request("POST", path, &headers, finish.as_bytes())
            .status,
        400
    );
    assert_eq!(
        server.request("GET", path, &headers, b"").json()["keys"],
        json!([])
    );
    let login = "/api/auth/passkeys/login/";
    assert_eq!(
        server
            .request(
                "POST",
                login,
                &headers,
                br#"{"action":"start","username":"alex"}"#
            )
            .status,
        400
    );
    add_second_user(&Connection::open(&db).unwrap());
    assert_eq!(server.request("GET", path, &headers, b"").status, 403);
    drop(server);
    let demo = TestServer::start(&db, &[("CENTS_STANDALONE", "1"), ("DEMO_MODE", "true")]);
    assert_eq!(
        demo.request("GET", "/api/auth/session/", &[("Host", "localhost")], b"")
            .json()["passkeys_enabled"],
        false
    );
}

#[test]
fn remember_me_controls_standalone_cookie_and_server_expiry() {
    let dir = tempfile::tempdir().unwrap();
    let db = migrated_db(dir.path());
    let server = TestServer::start(&db, &[("CENTS_STANDALONE", "1")]);
    let password = format!("C5!g{}", random_string(26));
    for (action, remember, seconds) in [
        ("setup", json!(true), 43200),
        ("login", json!("true"), 43200),
        ("login", json!(true), 2592000),
    ] {
        let boot = server.request("GET", "/api/auth/session/", &[], b"");
        let before = chrono::Utc::now();
        let issued = server.request(
            "POST",
            &format!("/api/auth/{action}/"),
            &[
                ("Cookie", &format!("csrftoken={}", boot.cookie("csrftoken"))),
                ("X-CSRFToken", boot.json()["csrf_token"].as_str().unwrap()),
                ("Content-Type", "application/json"),
            ],
            json!({"username":"owner","password":password,"remember_me":remember})
                .to_string()
                .as_bytes(),
        );
        assert_eq!(issued.status, 200);
        let cookie = issued
            .values("set-cookie")
            .find(|s| s.starts_with("sessionid="))
            .unwrap();
        assert!(cookie.contains("HttpOnly") && cookie.contains("SameSite=Lax"));
        assert_eq!(cookie.contains("Max-Age="), seconds == 2592000);
        if seconds == 2592000 {
            assert!(cookie.contains("Max-Age=2592000"));
        }
        let expiry =
            chrono::DateTime::parse_from_rfc3339(issued.json()["expires_at"].as_str().unwrap())
                .unwrap();
        let created = expiry - chrono::Duration::seconds(seconds);
        assert!(created >= before && created <= chrono::Utc::now());
    }
}
