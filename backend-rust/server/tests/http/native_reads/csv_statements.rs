use super::{Connection, Response, Server, command, get, imports_csrf, json, submit, with_ledger};
use std::path::Path;

const PREVIEW: &str = "/api/imports/preview/";
const UPLOAD: &str = "/api/imports/upload/";
const CONFIRMED: &[(&str, &str)] = &[
    ("account", "1"),
    ("template", "es-v1"),
    ("confirmed", "true"),
];

fn post(server: &Server, path: &str, csv: &[u8], fields: &[(&str, &str)]) -> Response {
    let mut body =
        b"--b\r\nContent-Disposition: form-data; name=file; filename=sample.csv\r\n\r\n".to_vec();
    body.extend_from_slice(csv);
    for (name, value) in fields {
        body.extend_from_slice(
            format!("\r\n--b\r\nContent-Disposition: form-data; name={name}\r\n\r\n{value}")
                .as_bytes(),
        );
    }
    body.extend_from_slice(b"\r\n--b--\r\n");
    multipart(server, path, &body)
}

fn multipart(server: &Server, path: &str, body: &[u8]) -> Response {
    let token = imports_csrf(server);
    let response = server.exchange(
        "POST",
        path,
        Some("multipart/form-data; boundary=b"),
        body,
        Some(&format!("csrftoken={token}")),
        Some(&token),
    );
    assert_eq!(response.header("Cache-Control"), Some("private, no-store"));
    response
}

fn version(db: &Connection) -> i64 {
    db.query_row("PRAGMA data_version", [], |r| r.get(0))
        .unwrap()
}

fn count(db: &Connection, table: &str) -> i64 {
    db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
        .unwrap()
}

fn issue(response: Response, reason: &str, row: Option<usize>) {
    let body = response.json();
    assert_eq!(response.status, 400, "{body}");
    assert_eq!(body["ok"], false);
    assert_eq!(body["code"], "csv_upload");
    assert_eq!(body["csv_issue"]["reason"], reason, "{body}");
    assert_eq!(body["csv_issue"]["row"], json!(row), "{body}");
    assert!(
        body["errors"]["file"][0]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    assert!(!body.to_string().contains("private"));
}

#[test]
fn csv_preview_and_upload_require_authentication_and_csrf() {
    let dir = tempfile::tempdir().unwrap();
    let database = dir.path().join("blank.sqlite3");
    drop(Connection::open(&database).unwrap());
    let server = Server::launch(
        command(&database, "0", "synthetic-csv-only").env("DJANGO_REQUIRE_AUTH", "1"),
        8,
    );
    for path in [PREVIEW, UPLOAD] {
        assert_eq!(
            server.exchange("POST", path, None, &[], None, None).status,
            401
        );
    }
    with_ledger(|server, _| {
        for path in [PREVIEW, UPLOAD] {
            assert_eq!(
                server.exchange("POST", path, None, &[], None, None).status,
                403
            );
        }
    });
}

#[test]
fn csv_multipart_requires_a_csv_file_and_unambiguous_template_fields() {
    with_ledger(|server, db| {
        let initial = version(db);
        let csv = b"Fecha;Concepto;Importe\n31/12/2025;private;-1,25";
        for extra in [("template", "private"), ("confirmed", "false")] {
            let mut fields = vec![extra];
            fields.extend_from_slice(CONFIRMED);
            issue(post(server, UPLOAD, csv, &fields), "malformed", None);
        }
        issue(multipart(server, PREVIEW, b"--b--\r\n"), "empty", None);
        for part in [
            "name=other; filename=sample.csv",
            "name=file; filename=private.txt",
        ] {
            let body = format!(
                "--b\r\nContent-Disposition: form-data; {part}\r\n\r\nFecha;Concepto;Importe\n31/12/2025;A;1\r\n--b--\r\n"
            );
            issue(
                multipart(server, PREVIEW, body.as_bytes()),
                "malformed",
                None,
            );
        }
        assert_eq!(version(db), initial);
    });
}

#[test]
fn csv_template_requires_one_statement_and_one_destination_regardless_of_field_order() {
    with_ledger(|server, db| {
        let initial = version(db);
        let csv = b"Fecha;Concepto;Importe\n31/12/2025;private;-1,25";
        for extra in [
            ("account", "2"),
            (
                "file; filename=second.csv",
                "Fecha;Concepto;Importe\n31/12/2025;private;-100",
            ),
        ] {
            let mut first = vec![extra];
            first.extend_from_slice(CONFIRMED);
            issue(post(server, UPLOAD, csv, &first), "malformed", None);
            let mut last = CONFIRMED.to_vec();
            last.push(extra);
            issue(post(server, UPLOAD, csv, &last), "malformed", None);
        }
        let another = [(
            "file; filename=second.csv",
            "Fecha;Concepto;Importe\n31/12/2025;private;-100",
        )];
        issue(post(server, PREVIEW, csv, &another), "malformed", None);
        assert_eq!(version(db), initial);
    });
}

#[test]
fn csv_ambiguous_values_late_in_the_file_reject_the_entire_batch() {
    with_ledger(|server, db| {
        let initial = version(db);
        let csv = b"Fecha;Concepto;Importe\n01/01/2026;A;1\n02/01/2026;B;2\n03/01/2026;C;3\n04/01/2026;private;-1.230";
        issue(post(server, PREVIEW, csv, &[]), "amount", Some(5));
        issue(post(server, UPLOAD, csv, CONFIRMED), "amount", Some(5));
        assert_eq!(version(db), initial);
    });
}

#[test]
fn csv_european_samples_queue_the_preview_and_keep_overlaps_for_review() {
    with_ledger(|server, db| {
        let categories = count(db, "ledger_category");
        let profiles = count(db, "ledger_importprofile");
        for template in ["es-v1", "fr-v1", "de-v1"] {
            let fields = [
                ("account", "1"),
                ("template", template),
                ("confirmed", "true"),
            ];
            for (file, cents, split) in [
                ("01", [123456, -5320, 762], false),
                ("02", [762, -4180, -1245], true),
            ] {
                let path = Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join(format!("../../examples/csv/eu/{template}-{file}.csv"));
                let csv = std::fs::read(path).unwrap();
                // A preview must work while another connection holds the write lock.
                db.execute_batch("BEGIN IMMEDIATE").unwrap();
                let response = post(server, PREVIEW, &csv, &[]);
                db.execute_batch("ROLLBACK").unwrap();
                assert_eq!(response.status, 200, "{}", response.json());
                let preview = response.json();
                assert_eq!(preview["ok"], true);
                assert_eq!(preview["template"], template);
                assert_eq!(preview["row_count"], 3);
                assert_eq!(preview["rows"].as_array().unwrap().len(), 3);
                assert_eq!(preview["currency_column"], true);
                assert_eq!(preview["ambiguous_dates"], split);
                assert_eq!(preview["fees"], split);
                assert_eq!(preview["split_amounts"], split);
                let before = count(db, "ledger_transaction");
                let upload = post(server, UPLOAD, &csv, &fields);
                assert_eq!(upload.status, 201, "{}", upload.json());
                let batch = &upload.json()["batch"];
                assert_eq!(batch["status"], "review");
                assert_eq!(batch["profile"], json!(null));
                assert_eq!(batch["pending_count"], 3);
                assert_eq!(batch["row_count"], 3);
                assert_eq!(count(db, "ledger_transaction"), before);
                let id = batch["id"].as_i64().unwrap();
                let rows = get(server, &format!("/api/imports/{id}/rows/"), 200);
                for (i, amount) in cents.into_iter().enumerate() {
                    let sample = &preview["rows"][i];
                    let row = &rows["results"][i];
                    assert_eq!(sample["row"], i + 2);
                    assert_eq!(sample["amount_cents"], amount);
                    assert_eq!(sample["date"], row["date"]);
                    assert_eq!(sample["description"], row["description"]);
                    assert_eq!(
                        row["amount"],
                        backend_rust::ledger::money_json(i128::from(amount).abs())
                    );
                    assert_eq!(row["kind"], if amount < 0 { "expense" } else { "income" });
                    assert_eq!(row["possible_duplicate"], split && i == 0);
                    assert_eq!(row["category"], json!(null));
                }
                let confirm = submit(
                    server,
                    "POST",
                    &format!("/api/imports/{id}/confirm/"),
                    &json!({}),
                );
                assert_eq!(confirm.status, 200, "{}", confirm.json());
                assert_eq!(confirm.json()["imported"], if split { 2 } else { 3 });
                if split {
                    let again = post(server, UPLOAD, &csv, &fields);
                    assert_eq!(again.status, 201);
                    let id = &again.json()["batch"]["id"];
                    let confirm = submit(
                        server,
                        "POST",
                        &format!("/api/imports/{id}/confirm/"),
                        &json!({}),
                    );
                    assert_eq!(confirm.status, 200);
                    assert_eq!(confirm.json()["imported"], 0);
                }
            }
        }
        assert_eq!(count(db, "ledger_transaction"), 15);
        assert_eq!(count(db, "ledger_category"), categories);
        assert_eq!(count(db, "ledger_importprofile"), profiles);
    });
}

#[test]
fn csv_preview_samples_three_records_and_does_not_create_categories_or_batches() {
    with_ledger(|server, db| {
        let csv = concat!(
            "\u{feff}Fecha;Concepto;Importe;category;subcategory\n",
            "31/12/2025;Nómina;1.234,56;private;private\n",
            "20/01/2026;\"Uno; dos\";-0,03;private;private\n",
            "21/01/2026;Abono;999.999.999.999,99;private;private\n",
            "03/02/2026;private;1;private;private\n",
        )
        .as_bytes();
        let initial = version(db);
        let response = post(server, PREVIEW, csv, &[]);
        assert_eq!(response.status, 200);
        assert_eq!(
            response.json(),
            json!({
                "ok":true, "template":"es-v1", "row_count":4, "ambiguous_dates":true,
                "split_amounts":false, "fees":false, "currency_column":false,
                "rows":[
                    {"row":2,"date":"2025-12-31","description":"Nómina","amount_cents":123456},
                    {"row":3,"date":"2026-01-20","description":"Uno; dos","amount_cents":-3},
                    {"row":4,"date":"2026-01-21","description":"Abono","amount_cents":99_999_999_999_999_i64}
                ]
            })
        );
        assert_eq!(version(db), initial);
        let categories = count(db, "ledger_category");
        let uploaded = post(server, UPLOAD, csv, CONFIRMED);
        assert_eq!(uploaded.status, 201);
        assert_eq!(uploaded.json()["batch"]["pending_count"], 4);
        let id = &uploaded.json()["batch"]["id"];
        let saved = get(server, &format!("/api/imports/{id}/rows/"), 200);
        assert_eq!(saved["results"][2]["amount"].to_string(), "999999999999.99");
        assert_eq!(count(db, "ledger_category"), categories);
        assert_eq!(count(db, "ledger_transaction"), 0);
    });
}

#[test]
fn csv_invalid_files_and_late_errors_are_safe_and_atomic_on_both_routes() {
    with_ledger(|server, db| {
        let initial = version(db);
        let reject = |csv: &[u8], reason, row| {
            issue(post(server, PREVIEW, csv, &[]), reason, row);
            issue(post(server, UPLOAD, csv, CONFIRMED), reason, row);
        };
        reject(b"", "empty", None);
        reject(b"Fecha;Concepto;Importe\n", "empty", None);
        reject(b"private;unknown;headers\n", "headers", None);
        reject(b"Fecha;Concepto;Importe\n\xff", "encoding", None);
        reject(&vec![b'x'; csv_import::MAX_UPLOAD_BYTES + 1], "size", None);
        let start = concat!(
            "Fecha;Concepto;Importe;Divisa\n",
            "18/01/2026;\"private\ntext\";-1;EUR\n",
            "19/01/2026;private;1;EUR\n",
            "20/01/2026;private;2;EUR\n",
        );
        for (tail, reason) in [
            ("21/01/2026;private;4;USD", "currency"),
            ("21/01/2026;private;4;", "currency"),
            ("21/01/2026;private;4", "currency"),
            ("private;A;4;EUR", "date"),
            ("21/01/2026;A;private;EUR", "amount"),
            ("21/01/2026;  ;4;EUR", "description"),
            ("21/01/2026;A;4;EUR;private", "malformed"),
            ("21/01/2026;\"private;4;EUR", "malformed"),
        ] {
            reject(format!("{start}{tail}").as_bytes(), reason, Some(5));
        }
        reject(
            b"Fecha;Concepto;Cargo;Abono\n01/02/2026;private;4;3",
            "split",
            Some(2),
        );
        assert_eq!(version(db), initial);
        db.execute_batch(
            "CREATE TRIGGER reject_row BEFORE INSERT ON ledger_importrow
            WHEN NEW.row_number=4 BEGIN SELECT RAISE(FAIL,'private'); END;",
        )
        .unwrap();
        let response = post(server, UPLOAD, start.as_bytes(), CONFIRMED);
        assert_eq!(response.status, 500);
        assert!(!response.json().to_string().contains("private"));
        assert_eq!(count(db, "ledger_importbatch"), 0);
        assert_eq!(count(db, "ledger_importrow"), 0);
    });
}

#[test]
fn csv_templates_require_explicit_confirmation_and_never_fall_back_to_a_profile() {
    with_ledger(|server, db| {
        let csv = b"Fecha;Concepto;Importe\n31/12/2025;private;-1,25";
        let profile = submit(
            server,
            "POST",
            "/api/import-profiles/",
            &json!({
                "name":"Test", "delimiter":";", "date_format":"%d/%m/%Y",
                "date_column":"Fecha", "description_column":"Concepto", "amount_column":"Importe",
            }),
        );
        assert_eq!(profile.status, 201);
        let id = profile.json()["profile"]["id"].to_string();
        let initial = version(db);
        for extra in [
            vec![("template", "es-v1")],
            vec![("template", "es-v1"), ("confirmed", "false")],
            vec![("template", "es-v1"), ("confirmed", "1")],
            vec![("template", "es-v1"), ("confirmed", "true ")],
            vec![("template", "fr-v1"), ("confirmed", "true")],
            vec![("template", "private"), ("confirmed", "true")],
            vec![("template", ""), ("confirmed", "true")],
            vec![
                ("profile", &id),
                ("template", "es-v1"),
                ("confirmed", "true"),
            ],
            vec![("profile", &id), ("template", "private")],
            vec![("profile", &id), ("confirmed", "true")],
        ] {
            let mut fields = vec![("account", "1")];
            fields.extend(extra);
            issue(post(server, UPLOAD, csv, &fields), "confirmation", None);
        }
        for fields in [
            vec![("account", "1")],
            vec![("account", "1"), ("profile", "999")],
        ] {
            let response = post(server, UPLOAD, csv, &fields);
            assert_eq!(response.status, 400);
            assert!(response.json()["errors"]["profile"].is_array());
        }
        let inactive = post(
            server,
            UPLOAD,
            csv,
            &[
                ("account", "2"),
                ("template", "es-v1"),
                ("confirmed", "true"),
            ],
        );
        assert_eq!(inactive.status, 400);
        assert!(inactive.json()["errors"]["account"].is_array());
        assert_eq!(version(db), initial);
        let manual = post(server, UPLOAD, csv, &[("account", "1"), ("profile", &id)]);
        assert_eq!(manual.status, 201);
        assert_eq!(manual.json()["batch"]["profile"], profile.json()["profile"]);
    });
}

#[test]
fn csv_manual_profiles_reject_non_euro_rows_and_rollback_categories() {
    with_ledger(|server, db| {
        let profile = submit(
            server,
            "POST",
            "/api/import-profiles/",
            &json!({
                "name":"Other", "delimiter":"|", "amount_column":"total"
            }),
        );
        let id = profile.json()["profile"]["id"].to_string();
        let fields = [("account", "1"), ("profile", id.as_str())];
        let missing = post(server, UPLOAD, b"date|private", &fields);
        assert!(
            missing.json()["errors"]["file"][0]
                .as_str()
                .unwrap()
                .contains("description, total")
        );
        issue(missing, "headers", None);
        let categories = count(db, "ledger_category");
        let initial = version(db);
        for header in [
            " divisa ",
            "Moneda",
            "Devise",
            "WÄHRUNG",
            "Wa\u{308}hrung",
            "Currency",
        ] {
            let csv = format!(
                "date|description|total|category|{header}\n2026-03-01|A|-1|Temporary|EUR\n2026-03-02|private|2||USD"
            );
            issue(
                post(server, UPLOAD, csv.as_bytes(), &fields),
                "currency",
                Some(3),
            );
        }
        issue(
            post(
                server,
                UPLOAD,
                b"date|description|total\nprivate|A|-1",
                &fields,
            ),
            "date",
            Some(2),
        );
        assert_eq!(version(db), initial);
        assert_eq!(count(db, "ledger_category"), categories);
        let csv = "date|description|total|category|Currency\n2026-03-01|A|-1|Temporary|€";
        let ok = post(server, UPLOAD, csv.as_bytes(), &fields);
        assert_eq!(ok.status, 201, "{}", ok.json());
        assert_eq!(count(db, "ledger_category"), categories + 1);
        assert_eq!(ok.json()["batch"]["profile"]["name"], "Other");
    });
}

#[test]
fn csv_layout_ties_preview_to_physical_lines_account_and_file() {
    with_ledger(|server, db| {
        let csv =
            "Información general\r\n\r\nFecha valor;Concepto;Divisa;Fecha operación;Importe\r\n\
        01/04/2026;\"Tienda\r\nuno\";EUR;31/03/2026;-10,00\r\n\r\n\
        ;Comida;EUR;01/04/2026;-10.00\r\n;Metro;EUR;02/04/2026;-10\r\n;Abono;EUR;03/04/2026;+5,00"
                .as_bytes();
        let initial = version(db);
        let guess = post(server, PREVIEW, csv, &[("account", "1"), ("layout", "{}")]).json();
        assert_eq!(guess["inspection"]["suggested_header"], 3, "{guess}");
        assert!(guess["preview_id"].is_null());
        let layout = r#"{"header":3}"#;
        let fields = [("account", "1"), ("layout", layout)];
        db.execute_batch("BEGIN IMMEDIATE").unwrap();
        let proposal = post(server, PREVIEW, csv, &fields).json();
        db.execute_batch("ROLLBACK").unwrap();
        let scan = &proposal["inspection"];
        assert_eq!(scan["row_count"], 4, "{proposal}");
        assert_eq!(scan["blank_lines"], "6");
        assert_eq!(scan["ambiguous_dates"], true);
        assert_eq!(scan["debits"], "3000");
        assert_eq!(scan["credits"], "500");
        assert_eq!(scan["first"], "2026-03-31");
        assert_eq!(scan["last"], "2026-04-03");
        assert_eq!(scan["rows"][0]["value_date"], "2026-04-01");
        assert_eq!(scan["rows"][1]["row"], 7);
        assert_eq!(scan["rows"].as_array().unwrap().len(), 3);
        assert_eq!(proposal["clear_period"], true);
        let token = proposal["preview_id"].as_str().unwrap();
        let confirm = [
            fields[0],
            fields[1],
            ("preview_id", token),
            ("confirmed", "true"),
        ];
        issue(post(server, UPLOAD, csv, &fields), "confirmation", None);
        issue(
            post(server, UPLOAD, &csv[..csv.len() - 1], &confirm),
            "confirmation",
            None,
        );
        let mut changed = confirm;
        changed[1] = ("layout", r#"{"header":4}"#);
        issue(post(server, UPLOAD, csv, &changed), "confirmation", None);
        assert_eq!(version(db), initial);
        db.execute_batch("UPDATE ledger_account SET active=1 WHERE id=2")
            .unwrap();
        changed = confirm;
        changed[0] = ("account", "2");
        issue(post(server, UPLOAD, csv, &changed), "confirmation", None);
        db.execute_batch("UPDATE ledger_account SET name='Otra' WHERE id=1")
            .unwrap();
        issue(post(server, UPLOAD, csv, &confirm), "confirmation", None);
        assert_eq!(count(db, "ledger_importbatch"), 0);
        db.execute_batch("UPDATE ledger_account SET name='Uno' WHERE id=1")
            .unwrap();
        let saved = post(server, UPLOAD, csv, &confirm);
        assert_eq!(saved.status, 201, "{}", saved.json());
        let actual: Vec<_> = db
            .prepare("SELECT row_number,date,kind,amount FROM ledger_importrow ORDER BY row_number")
            .unwrap()
            .query_map([], |row| {
                Ok((
                    row.get::<_, u32>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            })
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            actual,
            vec![
                (4, "2026-03-31".to_owned(), "expense".to_owned(), 10),
                (7, "2026-04-01".to_owned(), "expense".to_owned(), 10),
                (8, "2026-04-02".to_owned(), "expense".to_owned(), 10),
                (9, "2026-04-03".to_owned(), "income".to_owned(), 5)
            ]
        );
        assert_eq!(count(db, "ledger_transaction"), 0);
        assert_eq!(
            post(server, PREVIEW, csv, &fields).json()["clear_period"],
            false
        );
    });
}

#[test]
fn csv_layout_maps_custom_columns_revalidates_saved_profiles_and_explains_blocked_rows() {
    with_ledger(|server, db| {
        let a=b"Fecha;Concepto;Importe;Moneda\n31/03/2026;Compra;-4,32;EUR\n01/04/2026;Venta;3.21;EUR";
        let b =
            b"Signo|Texto|Fecha op|Moneda\n4,32|Compra|31/03/2026|EUR\n-3.21|Venta|01/04/2026|EUR";
        let layout =
            r#"{"delimiter":"|","fields":{"amount":0,"description":1,"date":2,"invert":true}}"#;
        let scan = |csv: &[u8], layout: &str| {
            post(
                server,
                PREVIEW,
                csv,
                &[("account", "1"), ("layout", layout)],
            )
            .json()
        };
        let original = scan(a, "{}");
        let mapped = scan(b, layout);
        assert_eq!(original["inspection"]["debits"], "432", "{original}");
        assert_eq!(original["inspection"]["credits"], "321");
        assert_eq!(original["inspection"]["rows"], mapped["inspection"]["rows"]);
        assert_eq!(mapped["inspection"]["layout"]["fields"]["currency"], 3);
        let mut bad = b.to_vec();
        bad.extend_from_slice(b"\n10|Ok|01/04/2026|EUR\n11|X|01/04/2026|USD\n1|X|01/04/2026|GBP\n1.230|X|01/04/2026|EUR\n3|X|31/04/2026|EUR");
        let issues = scan(&bad, layout);
        assert_eq!(
            issues["inspection"]["issues"],
            json!({"amount":"7","currency":"5–6","date":"8"})
        );
        assert_eq!(issues["inspection"]["blocked"], 4);
        assert_eq!(issues["inspection"]["row_count"], 7);
        assert!(issues["preview_id"].is_null());
        let dup = scan(a, r#"{"fields":{"date":0,"amount":2,"description":0}}"#);
        assert_eq!(dup["inspection"]["mapped"], false);
        assert!(dup["preview_id"].is_null());
        let forced = scan(
            a,
            r#"{"fields":{"date":0,"amount":2,"description":1,"currency":2}}"#,
        );
        assert_eq!(forced["csv_issue"]["reason"], "headers");
        let profile = submit(
            server,
            "POST",
            "/api/import-profiles/",
            &json!({
                "name":"Detalle","delimiter":"|","amount_column":"Signo","date_column":"Fecha op",
                "description_column":"Texto","date_format":"%d/%m/%Y"
            }),
        );
        let id = profile.json()["profile"]["id"]
            .as_i64()
            .unwrap()
            .to_string();
        let profile_fields = [("account", "1"), ("layout", "{}"), ("profile", id.as_str())];
        let saved = post(server, PREVIEW, b, &profile_fields).json();
        assert_eq!(saved["inspection"]["credits"], "432", "{saved}");
        db.execute(
            "UPDATE ledger_importprofile SET date_format='%m/%d/%Y' WHERE id=?1",
            [&id],
        )
        .unwrap();
        let mut upload = profile_fields.to_vec();
        upload.extend([
            ("confirmed", "true"),
            ("preview_id", saved["preview_id"].as_str().unwrap()),
        ]);
        issue(post(server, UPLOAD, b, &upload), "confirmation", None);
        assert_eq!(count(db, "ledger_importrow"), 0);
        assert_eq!(
            post(
                server,
                UPLOAD,
                b,
                &[
                    ("account", "1"),
                    ("layout", layout),
                    ("confirmed", "true"),
                    ("preview_id", mapped["preview_id"].as_str().unwrap())
                ]
            )
            .status,
            201
        );
        assert_eq!(db.query_row("SELECT SUM(CASE WHEN kind='expense' THEN -round(amount*100) ELSE round(amount*100) END) FROM ledger_importrow",[],|r|r.get::<_,f64>(0)).unwrap(),-111.0);
    });
}

#[test]
fn csv_layout_suggests_headers_after_blank_or_padded_statement_lines_without_auto_confirming() {
    with_ledger(|server, _| {
        let table = "Fecha;Concepto;Importe;Divisa\r\n31/03/2026;Compra;-4,32;EUR";
        for first in ["", "Cuenta;ES12;;", "Banco;Banco;EUR;EUR"] {
            let csv = format!("{first}\r\n{table}");
            let inspect = |layout: &str| {
                post(
                    server,
                    PREVIEW,
                    csv.as_bytes(),
                    &[("account", "1"), ("layout", layout)],
                )
                .json()
            };
            let proposal = inspect("{}");
            assert_eq!(proposal["inspection"]["suggested_header"], 2, "{proposal}");
            assert_eq!(proposal["inspection"]["mapped"], false);
            assert!(proposal["preview_id"].is_null());
            assert_eq!(inspect(r#"{"header":1}"#)["csv_issue"]["reason"], "headers");
            let accepted = inspect(r#"{"header":2}"#);
            assert_eq!(accepted["inspection"]["rows"][0]["row"], 3);
            assert_eq!(accepted["inspection"]["debits"], "432");
            assert!(accepted["preview_id"].is_string());
        }
    });
}

#[test]
fn csv_layout_reports_inactive_categories_beyond_sample_without_creating_new_ones() {
    with_ledger(|server, db| {
        let profile = submit(
            server,
            "POST",
            "/api/import-profiles/",
            &json!({"name":"Categorías","delimiter":";","date_format":"%Y-%m-%d"}),
        );
        let id = profile.json()["profile"]["id"].to_string();
        let fields = [("account", "1"), ("layout", "{}"), ("profile", id.as_str())];
        let csv = b"date;description;amount;category;subcategory\n\
            2026-03-01;A;-1;Nueva;Otro\n2026-03-02;B;-2;Comida;Pan\n2026-03-03;C;3;Ocio;\n\
            2026-03-04;D;-4;Comida;Pasta\n2026-03-05;E;-5;Ocio;\n2026-03-06;F;-6;Ocio;";
        db.execute("UPDATE ledger_category SET active=0 WHERE id=4", [])
            .unwrap();
        let initial = version(db);
        let before = count(db, "ledger_category");
        let preview = post(server, PREVIEW, csv, &fields).json();
        assert_eq!(
            preview["inspection"]["issues"]["category"], "5–7",
            "{preview}"
        );
        assert_eq!(preview["inspection"]["blocked"], 3);
        assert!(preview["preview_id"].is_null());
        assert_eq!(count(db, "ledger_category"), before);
        assert_eq!(version(db), initial);
        db.execute("UPDATE ledger_category SET active=1 WHERE id IN (3,4)", [])
            .unwrap();
        let accepted = post(server, PREVIEW, csv, &fields).json();
        assert!(accepted["preview_id"].is_string());
        assert_eq!(count(db, "ledger_category"), before);
        db.execute("UPDATE ledger_category SET active=0 WHERE id=4", [])
            .unwrap();
        let mut upload = fields.to_vec();
        upload.extend([
            ("confirmed", "true"),
            ("preview_id", accepted["preview_id"].as_str().unwrap()),
        ]);
        assert_eq!(post(server, UPLOAD, csv, &upload).status, 400);
        assert_eq!(count(db, "ledger_category"), before);
        assert_eq!(count(db, "ledger_importrow"), 0);
    });
}
