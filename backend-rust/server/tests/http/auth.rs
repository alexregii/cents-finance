use crate::support::{self, Server};
use serde_json::json;
use std::path::Path;

const SECRET: &str = "synthetic-auth-secret-for-rust-tests-only";
fn start(database: &Path) -> Server {
    Server::launch(&mut support::command(database, "0", SECRET), 8)
}

#[test]
fn json_method_rejections_and_access_checks_over_real_http() {
    let dir = tempfile::tempdir().unwrap();
    let database = dir.path().join("blank.sqlite3");
    drop(rusqlite::Connection::open(&database).unwrap());
    let server = start(&database);
    for (path, method, allow) in [
        ("/health/", "POST", "GET"),
        ("/api/auth/session/", "POST", "GET"),
        ("/api/auth/login/", "GET", "POST"),
        ("/api/auth/logout/", "GET", "POST"),
        ("/api/categories/", "DELETE", "GET, POST"),
    ] {
        let response = server.exchange(method, path, None, &[], None, None);
        assert_eq!(response.status, 405, "{path}");
        assert_eq!(response.values("Allow").collect::<Vec<_>>(), [allow]);
        assert_eq!(
            response.header("Content-Type"),
            Some("application/json; charset=utf-8")
        );
        assert_eq!(
            response.json(),
            json!({
                "detail": format!("Method \"{method}\" not allowed."),
                "method": method,
            })
        );
        let cache = path.starts_with("/api/").then_some("private, no-store");
        assert!(response.values("Cache-Control").eq(cache));
    }
    for (method, path, status) in [
        ("GET", "/api/auth/session/", 200),
        ("POST", "/api/auth/login/", 403),
        ("POST", "/api/auth/logout/", 401),
        ("GET", "/api/categories/", 401),
        ("POST", "/api/categories/", 401),
    ] {
        let response = server.exchange(method, path, None, &[], None, None);
        assert_eq!(response.status, status, "{method} {path}");
    }
}
