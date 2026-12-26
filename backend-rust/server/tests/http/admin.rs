use super::*;
use std::io::Read;

fn response_header<'a>(response: &'a HttpResponse, name: &'static str) -> Option<&'a str> {
    response
        .headers()
        .iter()
        .find(|header| header.field.equiv(name))
        .map(|header| header.value.as_str())
}

fn response_body(response: HttpResponse) -> String {
    let mut body = String::new();
    response.into_reader().read_to_string(&mut body).unwrap();
    body
}

#[test]
fn filters_keep_first_decoded_key_even_when_its_value_is_invalid() {
    let query = parse_list_query(
        "q&%71=primero+%2B&q=otro&p=2&p=3&active__exact=0&is_active__exact=1&is_staff__exact=%ff&is_staff__exact=true&all",
    );
    assert_eq!(query.search.as_deref(), Some("primero +"));
    assert_eq!(query.page, Some(2));
    assert_eq!(query.active, Some(false));
    assert_eq!(query.staff, None);
    assert!(query.all);
    let query = parse_list_query("active__exact=bad&is_active__exact=true&%61ll=");
    assert_eq!(query.active, Some(true));
    assert!(!query.all);
}

#[test]
fn operator_forms_keep_repeated_selections_and_use_the_last_scalar() {
    let form = operator_form(
        b"_selected_action=8&_selected_action=3&action=old&action=delete_selected&action=%ff",
    )
    .unwrap();
    assert_eq!(form["_selected_action"], ["8", "3"]);
    assert_eq!(operator::form_value(&form, "action"), "delete_selected");
    assert!(operator_form(b"name=\xff").is_none());
}

#[test]
fn only_attachment_editors_get_the_larger_body_limit() {
    for tail in ["add/", "0/change/", "001/change/", "-1/change/"] {
        assert!(is_attachment_form(&format!(
            "/admin/ledger/attachment/{tail}"
        )));
    }
    for tail in [
        "",
        "add",
        "1/change",
        "x/change/",
        "1/2/change/",
        "1/delete/",
        "1/history/",
    ] {
        assert!(!is_attachment_form(&format!(
            "/admin/ledger/attachment/{tail}"
        )));
    }
    assert!(!is_attachment_form("/admin/ledger/tag/add/"));
}

#[test]
fn missing_detail_redirects_but_unknown_pages_and_database_errors_render_html() {
    let missing = model_detail(Err(AdminError::NotFound)).unwrap();
    assert_eq!(missing.status_code().0, 302);
    assert_eq!(response_header(&missing, "Location"), Some("/admin/"));
    for (error, status, message) in [
        (AdminError::NotFound, 404, "No encontrado"),
        (AdminError::Forbidden, 403, "Permiso denegado"),
        (AdminError::InvalidPage, 400, "Página no válida"),
        (
            AdminError::Database(rusqlite::Error::InvalidQuery),
            500,
            "Error de base de datos",
        ),
    ] {
        let response = admin_error(error);
        assert_eq!(response.status_code().0, status);
        assert_eq!(
            response_header(&response, "Content-Type"),
            Some("text/html; charset=utf-8")
        );
        assert!(response_body(response).contains(message));
    }
}

#[test]
fn save_buttons_precede_the_list_permission_check_and_use_presence() {
    let db = Connection::open_in_memory().unwrap();
    let identity = identity();
    for (fields, target) in [
        ("_addanother=&_continue=", "/admin/ledger/tag/17/change/"),
        ("_addanother=", "/admin/ledger/tag/add/"),
        ("", "/admin/"),
    ] {
        let form = operator_form(fields.as_bytes()).unwrap();
        let response =
            saved_redirect(&db, &identity, TAG, "add", "Área", Some((17, &form))).unwrap();
        assert_eq!(response_header(&response, "Location"), Some(target));
        assert!(
            response_header(&response, "Set-Cookie")
                .unwrap()
                .starts_with("admin_message=La%20etiqueta%20")
        );
    }
    // Only Tag falls back to the index on a failed permission lookup.
    let response = saved_redirect(
        &db,
        &identity,
        ("ledger", "account"),
        "delete",
        "demo",
        None,
    )
    .unwrap_or_else(admin_error);
    assert_eq!(response.status_code().0, 500);
}

#[test]
fn list_query_contract_decodes_filters_without_fixture_specific_values() {
    let query = parse_list_query(
        "q=alpha+beta&kind__exact=expense&account__id__exact=12&archived__exact=0&source__exact=manual&date__year=2025&date__month=4",
    );
    assert_eq!(query.search.as_deref(), Some("alpha beta"));
    assert_eq!(query.kind.as_deref(), Some("expense"));
    assert_eq!(query.account_id, Some(12));
    assert_eq!(query.archived, Some(false));
    assert_eq!(query.source.as_deref(), Some("manual"));
    assert_eq!(query.year, Some(2025));
    assert_eq!(query.month, Some(4));
}

#[test]
fn route_parser_separates_legacy_links_from_invalid_object_operations() {
    for (tail, expected) in [
        ("", Action::List),
        ("add", Action::Add),
        ("1/change", Action::Change(1)),
        ("+02/delete", Action::Delete(2)),
        ("-1/history", Action::History(-1)),
        ("x/change", Action::Invalid),
        ("1/2/change", Action::Invalid),
        ("1", Action::LegacyChange),
        ("1/password", Action::LegacyChange),
        ("other", Action::LegacyChange),
    ] {
        let path = if tail.is_empty() {
            "/admin/ledger/tag/".to_owned()
        } else {
            format!("/admin/ledger/tag/{tail}/")
        };
        assert_eq!(model_route(&path), Some((TAG, expected)), "{path}");
    }
    assert_eq!(
        model_route("/admin/auth/user/1/password/"),
        Some((USER, Action::UserPassword(1)))
    );
    assert_eq!(
        model_route("/admin/auth/user/no/password/"),
        Some((USER, Action::Invalid))
    );
    assert!(model_route("/adminx/ledger/tag/").is_none());
    assert!(model_route("/admin/ledger/tag").is_none());
}

// The transport's in-memory builder only constructs requests. No listener or session is needed.
fn request(method: &str, path: &str, headers: &[(&str, &str)]) -> Request {
    let mut req = tiny_http::TestRequest::new()
        .with_method(method.parse().unwrap())
        .with_path(path);
    for &(name, value) in headers {
        req = req.with_header(header(name, value));
    }
    req.into()
}

fn identity() -> Identity {
    Identity {
        user_id: 1,
        csrf_token: String::new(),
    }
}

fn staff_database() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let mut db = Connection::open(dir.path().join("admin.sqlite3")).unwrap();
    ledger_sqlite_migrations::migrate(&mut db).unwrap();
    db.execute_batch(
        "INSERT INTO auth_user(id,password,is_superuser,username,last_name,email,is_staff,is_active,date_joined,first_name)
         VALUES(1,'!',1,'staff-test','','',1,1,'2026-01-01 00:00:00','');",
    ).unwrap();
    (dir, db)
}

// Exercise the staff adapter with a synthetic identity, without creating a login session.
fn staff_request(db: &mut Connection, method: &str, url: &str, body: &[u8]) -> HttpResponse {
    let req = request(
        method,
        url,
        &[("Content-Type", "application/x-www-form-urlencoded")],
    );
    let database = db.path().unwrap_or(":memory:").to_owned();
    staff_response(
        AdminRequest::new(&req, body),
        db,
        Path::new(&database),
        &identity(),
    )
    .unwrap_or_else(admin_error)
}

#[test]
fn canonical_paths_keep_queries_while_anonymous_links_keep_the_full_return_url() {
    for path in [
        "/admin/login",
        "/admin/logout",
        "/admin/auth",
        "/admin/ledger",
        "/admin/password_change",
        "/admin/password_change/done",
        "/admin/autocomplete",
        "/admin/jsi18n",
        "/admin/r/7/1",
        "/admin/ledger/tag",
        "/admin/auth/user/8/password",
    ] {
        assert!(trailing_slash_route(path), "{path}");
    }
    for path in ["/admin/unknown", "/admin/r/7", "/admin/ledger/unregistered"] {
        assert!(!trailing_slash_route(path), "{path}");
    }
    let mut db = Connection::open_in_memory().unwrap();
    let staff = staff_request(&mut db, "GET", "/admin/ledger/tag?q=a+b", b"");
    assert_eq!(staff.status_code().0, 301);
    assert_eq!(
        response_header(&staff, "Location"),
        Some("/admin/ledger/tag/?q=a+b")
    );
    for (url, status, target) in [
        ("/admin?q=a+b", 301, "/admin/?q=a+b"),
        (
            "/admin/ledger/tag?q=a+b",
            302,
            "/admin/login/?next=/admin/ledger/tag%3Fq%3Da%2Bb",
        ),
        ("/admin/logout/", 302, "/admin/"),
    ] {
        let response = handle(
            &request("GET", url, &[]),
            &mut db,
            Path::new(":memory:"),
            b"",
        );
        assert_eq!(response.status_code().0, status, "{url}");
        assert_eq!(
            response_header(&response, "Location"),
            Some(target),
            "{url}"
        );
    }
}

#[test]
fn site_methods_share_allow_headers_but_keep_their_own_policies() {
    let mut db = Connection::open_in_memory().unwrap();
    for (path, method, allow) in [
        (
            "/admin/password_change/",
            "TRACE",
            "GET, POST, HEAD, OPTIONS",
        ),
        ("/admin/password_change/done/", "POST", "GET, HEAD, OPTIONS"),
        ("/admin/autocomplete/", "POST", "GET, HEAD, OPTIONS"),
        ("/admin/jsi18n/", "POST", "GET, HEAD, OPTIONS"),
        ("/admin/logout/", "GET", "POST, OPTIONS"),
    ] {
        for (verb, status) in [(method, 405), ("OPTIONS", 200)] {
            let response = staff_request(&mut db, verb, path, b"");
            assert_eq!(response.status_code().0, status, "{verb} {path}");
            assert_eq!(response_header(&response, "Allow"), Some(allow), "{path}");
            assert_eq!(
                response_header(&response, "Content-Type"),
                Some("text/html; charset=utf-8")
            );
        }
    }
}

#[test]
fn autocomplete_keeps_last_query_values_and_serializes_ids_as_strings() {
    let (_dir, mut db) = staff_database();
    db.execute_batch("INSERT INTO auth_group(id, name) VALUES(7,'Grupo & uno'), (8,'Otro');")
        .unwrap();
    let url = concat!(
        "/admin/autocomplete/?app_label=auth&model_name=user&field_name=groups",
        "&term=Otro&term=Grupo&page=999&page=last"
    );
    let response = staff_request(&mut db, "GET", url, b"");
    assert_eq!(response.status_code().0, 200);
    assert_eq!(
        response_header(&response, "Content-Type"),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(
        response_header(&response, "Cache-Control"),
        Some("no-store")
    );
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&response_body(response)).unwrap(),
        serde_json::json!({
            "results":[{"id":"7","text":"Grupo & uno"}], "pagination":{"more":false}
        })
    );
}

#[test]
fn notices_are_escaped_and_cleared_only_when_a_list_renders() {
    let path = "/admin/ledger/tag/";
    let req = request(
        "GET",
        "/admin/ledger/tag/?p=77",
        &[("Cookie", "admin_message=Uno+%26+%3Cdos%3E")],
    );
    let input = AdminRequest::new(&req, b"");
    let invalid = html_list_result(&input, Err(AdminError::InvalidPage)).unwrap();
    assert_eq!(
        response_header(&invalid, "Location"),
        Some("/admin/ledger/tag/?e=1")
    );
    assert!(response_header(&invalid, "Set-Cookie").is_none());
    let response = html_list_result(&input, Ok(admin::document("demo", path))).unwrap();
    assert_eq!(
        response_header(&response, "Set-Cookie"),
        Some("admin_message=; Path=/; SameSite=Lax; Max-Age=0")
    );
    assert!(response_body(response).contains("Uno &amp; &lt;dos&gt;</li></ul></main>"));
}

#[test]
fn tag_editor_keeps_first_form_value_while_other_editors_retain_every_selection() {
    let req = request(
        "POST",
        "/admin/ledger/tag/add/",
        &[(
            "Content-Type",
            "application/x-www-form-urlencoded; charset=UTF-8",
        )],
    );
    let body = b"name=first&name=second&_continue=&_addanother=%ff&_addanother=1&tags=8&tags=9";
    let (tag, _) = AdminRequest::new(&req, body).editor_form(TAG).unwrap();
    assert_eq!(tag["name"], ["first"]);
    assert!(tag.contains_key("_continue"));
    assert!(!tag.contains_key("_addanother"));
    assert!(!tag.contains_key("tags"));
    let (other, _) = AdminRequest::new(&req, body)
        .editor_form(("ledger", "transaction"))
        .unwrap();
    assert_eq!(other["tags"], ["8", "9"]);
    assert_eq!(operator::form_value(&other, "name"), "second");
    let plain = request("POST", "/admin/ledger/tag/add/", &[]);
    assert!(
        AdminRequest::new(&plain, body)
            .editor_form(TAG)
            .unwrap()
            .0
            .is_empty()
    );
}

#[test]
fn login_form_uses_last_query_target_and_escapes_its_value() {
    let mut db = Connection::open_in_memory().unwrap();
    for (query, expected) in [
        ("", "/admin/"),
        (
            "next=/admin/first/&next=/admin/ledger/%3Fq%3Da%26o%3D1",
            "/admin/ledger/?q=a&amp;o=1",
        ),
        ("next=", ""),
    ] {
        let url = format!("/admin/login/?{query}");
        let response = handle(
            &request("GET", &url, &[]),
            &mut db,
            Path::new(":memory:"),
            b"",
        );
        assert_eq!(response.status_code().0, 200);
        assert!(response_body(response).contains(&format!(r#"name="next" value="{expected}""#)));
    }
    let response = handle(
        &request("OPTIONS", site::LOGIN, &[]),
        &mut db,
        Path::new(":memory:"),
        b"",
    );
    assert_eq!(response.status_code().0, 200);
    assert_eq!(
        response_header(&response, "Allow"),
        Some("GET, POST, HEAD, OPTIONS")
    );
}

#[test]
fn legacy_model_links_redirect_before_method_checks_and_malformed_actions_do_not() {
    let mut db = Connection::open_in_memory().unwrap();
    for (method, url, status, location) in [
        (
            "GET",
            "/admin/ledger/tag/17/?ref=legacy",
            302,
            Some("/admin/ledger/tag/17/change/"),
        ),
        (
            "OPTIONS",
            "/admin/ledger/tag/17/",
            302,
            Some("/admin/ledger/tag/17/change/"),
        ),
        ("OPTIONS", "/admin/ledger/tag/17/change/", 405, None),
        ("GET", "/admin/ledger/tag/missing/change/", 404, None),
        (
            "GET",
            "/admin/ledger/unregistered/17/change/",
            302,
            Some("/admin/"),
        ),
        ("POST", "/admin/ledger/unregistered/17/change/", 404, None),
        ("GET", "/admin/ledger/unregistered/17/", 404, None),
        ("OPTIONS", "/admin/r/7/17/", 404, None),
    ] {
        let response = staff_request(&mut db, method, url, b"");
        assert_eq!(response.status_code().0, status, "{method} {url}");
        assert_eq!(
            response_header(&response, "Location"),
            location,
            "{method} {url}"
        );
        assert_eq!(response_header(&response, "Allow"), None, "{method} {url}");
    }
}

#[test]
fn multipart_fields_and_file_are_passed_together_to_the_attachment_editor() {
    let req = request(
        "POST",
        "/admin/ledger/attachment/1/change/",
        &[("Content-Type", "multipart/form-data; boundary=example")],
    );
    let body = concat!(
        "--example\r\nContent-Disposition: form-data; name=\"description\"\r\n\r\nold\r\n",
        "--example\r\nContent-Disposition: form-data; name=\"description\"\r\n\r\nnew\r\n",
        "--example\r\nContent-Disposition: form-data; name=\"file\"; filename=\"demo.txt\"\r\n\r\nsample\r\n",
        "--example--\r\n"
    );
    let model = ("ledger", "attachment");
    let input = AdminRequest::new(&req, body.as_bytes());
    assert_eq!(input.field("description").as_deref(), Some("new"));
    let (form, file) = input.editor_form(model).unwrap();
    assert_eq!(form["description"], ["new"]);
    let file = file.unwrap();
    assert_eq!(file.name, "demo.txt");
    assert_eq!(file.bytes, b"sample");
    let invalid = AdminRequest::new(&req, b"incomplete");
    assert!(invalid.field("description").is_none());
    assert!(invalid.editor_form(model).is_none());
}

#[test]
fn tag_save_redisplays_validation_errors_and_only_logs_the_successful_submission() {
    let (_dir, mut db) = staff_database();
    let path = "/admin/ledger/tag/add/";
    let form = b"name=A%26B&name=ignored&_continue=&_addanother=1";
    let saved = staff_request(&mut db, "POST", path, form);
    assert_eq!(saved.status_code().0, 302);
    let id: i64 = db
        .query_row("SELECT id FROM ledger_tag WHERE name='A&B'", [], |row| {
            row.get(0)
        })
        .unwrap();
    let location = format!("/admin/ledger/tag/{id}/change/");
    assert_eq!(response_header(&saved, "Location"), Some(location.as_str()));
    let duplicate = staff_request(&mut db, "POST", path, form);
    assert_eq!(duplicate.status_code().0, 200);
    assert!(response_header(&duplicate, "Set-Cookie").is_none());
    let html = response_body(duplicate);
    assert!(html.contains("id_name_error") && html.contains(r#"value="A&amp;B""#));

    db.execute("UPDATE auth_user SET is_superuser=0 WHERE id=1", [])
        .unwrap();
    let denied = staff_request(&mut db, "POST", path, b"name=other");
    assert_eq!(denied.status_code().0, 403);
    let counts: (i64, i64) = db
        .query_row(
            "SELECT (SELECT count(*) FROM ledger_tag), (SELECT count(*) FROM django_admin_log)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(counts, (1, 1));
}

#[test]
fn bulk_preview_and_confirmation_keep_the_selection_and_original_query() {
    let (_dir, mut db) = staff_database();
    db.execute_batch("INSERT INTO ledger_tag(id,name) VALUES(1,'Uno'),(2,'Dos'),(3,'Tres');")
        .unwrap();
    let path = "/admin/ledger/tag/?o=-1";
    let form = "action=other&action=delete_selected&_selected_action=1&_selected_action=3";
    let preview = staff_request(&mut db, "POST", path, form.as_bytes());
    assert_eq!(preview.status_code().0, 200);
    let html = response_body(preview);
    assert!(html.contains("Uno") && html.contains("Tres") && !html.contains("Dos"));
    let count = |db: &Connection| {
        db.query_row("SELECT count(*) FROM ledger_tag", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap()
    };
    assert_eq!(count(&db), 3);
    let mut fields = Vec::new();
    for input in html.split("<input ").skip(1) {
        let tag = input.split_once('>').unwrap().0;
        if !tag.contains(r#"type="hidden""#) {
            continue;
        }
        let attribute = |key| tag.split_once(key).unwrap().1.split('"').next().unwrap();
        let name = attribute(r#"name=""#);
        if matches!(name, "action" | "post" | "_selected_action") {
            fields.push(format!("{}={}", name, attribute(r#"value=""#)));
        }
    }
    fields.sort_unstable();
    assert_eq!(
        fields,
        [
            "_selected_action=1",
            "_selected_action=3",
            "action=delete_selected",
            "post=yes"
        ]
    );
    let confirmed = staff_request(&mut db, "POST", path, fields.join("&").as_bytes());
    assert_eq!(confirmed.status_code().0, 302);
    assert_eq!(response_header(&confirmed, "Location"), Some(path));
    assert_eq!(count(&db), 1);
    let remaining: String = db
        .query_row("SELECT name FROM ledger_tag", [], |row| row.get(0))
        .unwrap();
    assert_eq!(remaining, "Dos");
}

#[test]
fn history_uses_the_last_page_even_when_the_last_value_is_malformed() {
    let (_dir, mut db) = staff_database();
    db.execute_batch(
        "INSERT INTO ledger_tag(id,name) VALUES (1,'Demo');
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<101)
         INSERT INTO django_admin_log(action_time,object_id,object_repr,action_flag,change_message,content_type_id,user_id)
         SELECT '2026-01-01 12:00:00','1','Demo',2,'event-'||i,id,1
         FROM n CROSS JOIN django_content_type WHERE app_label='ledger' AND model='tag' ORDER BY i;",
    ).unwrap();
    for (query, expected, absent) in [
        ("p=1&%70=+2+", "event-101<", "event-1<"),
        ("p=2&p=%ff", "event-1<", "event-101<"),
    ] {
        let path = format!("/admin/ledger/tag/1/history/?{query}");
        let response = staff_request(&mut db, "GET", &path, b"");
        assert_eq!(response.status_code().0, 200);
        let html = response_body(response);
        assert!(html.contains(expected) && !html.contains(absent), "{query}");
    }
}

#[test]
fn empty_delete_post_confirms_only_the_legacy_tag_form() {
    let (_dir, mut db) = staff_database();
    db.execute_batch(
        "INSERT INTO ledger_tag(id,name) VALUES(1,'Uno');
         INSERT INTO auth_group(id,name) VALUES(1,'Grupo');",
    )
    .unwrap();
    let group = staff_request(&mut db, "POST", "/admin/auth/group/1/delete/", b"");
    assert_eq!(group.status_code().0, 200);
    assert!(response_body(group).contains(r#"name="post" value="yes""#));
    let tag = staff_request(&mut db, "POST", "/admin/ledger/tag/1/delete/", b"");
    assert_eq!(tag.status_code().0, 302);
    assert_eq!(
        response_header(&tag, "Location"),
        Some("/admin/ledger/tag/")
    );
    let rows: (i64, i64) = db
        .query_row(
            "SELECT (SELECT count(*) FROM ledger_tag), (SELECT count(*) FROM auth_group)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(rows, (0, 1));
}

#[test]
fn own_form_remains_separate_from_user_management_permissions() {
    let (_dir, mut db) = staff_database();
    let add = "/admin/auth/user/add/";
    let edit = "/admin/auth/user/1/password/";
    let own = "/admin/password_change/";
    for (url, field) in [
        (add, "username"),
        (edit, "set-password"),
        (own, "old_password"),
    ] {
        let response = staff_request(&mut db, "GET", url, b"");
        assert_eq!(response.status_code().0, 200, "{url}");
        assert!(
            response_body(response).contains(&format!(r#"name="{field}""#)),
            "{url}"
        );
    }
    db.execute("UPDATE auth_user SET is_superuser=0 WHERE id=1", [])
        .unwrap();
    for (url, status) in [(add, 403), (edit, 403), (own, 200)] {
        let response = staff_request(&mut db, "HEAD", url, b"");
        assert_eq!(response.status_code().0, status, "{url}");
    }
}
