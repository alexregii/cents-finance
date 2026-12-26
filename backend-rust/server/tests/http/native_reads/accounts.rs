//! Mutations on the public account routes, including failed storage and historical balances.
use super::{get, json, submit, with_ledger};

#[test]
fn account_creation_and_edits_only_accept_the_stored_form() {
    with_ledger(|server, db| {
        let create = |data| submit(server, "POST", "/api/accounts/", &data);
        let form = json!({"name":"  Caja  ","kind":"checking","active":"false",
                        "opening_balance":"-5.01","color":" #123456 "});
        let invalid = create(
            json!({"name":"X".repeat(81),"kind":"renamed","color":"Z".repeat(8),"opening_balance":"12.345"}),
        );
        assert_eq!(invalid.status, 400);
        let errors = &invalid.json()["errors"];
        assert_eq!(errors.as_object().unwrap().len(), 4);
        for field in ["name", "kind", "color", "opening_balance"] {
            assert!(!errors[field].as_array().unwrap().is_empty(), "{field}");
        }
        let duplicate =
            create(json!({"name":"Uno", "kind":"checking","opening_balance":"0","color":"#000"}));
        assert_eq!(duplicate.status, 400);
        assert_eq!(
            duplicate.json()["errors"]["name"][0],
            "Ya existe Cuenta con este Nombre."
        );
        db.execute_batch(
            "CREATE TRIGGER alter_account AFTER INSERT ON ledger_account
                          BEGIN UPDATE ledger_account SET opening_balance=0 WHERE id=NEW.id; END;",
        )
        .unwrap();
        assert_eq!(create(form.clone()).status, 500);
        let count = || {
            db.query_row("SELECT COUNT(*) FROM ledger_account", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap()
        };
        assert_eq!(count(), 2);
        db.execute_batch("DROP TRIGGER alter_account;").unwrap();
        let response = create(form);
        assert_eq!(response.status, 201);
        let account = response.json()["account"].clone();
        assert_eq!(account["name"], "Caja");
        assert_eq!(account["color"], "#123456");
        assert_eq!(account["balance"], json!(-5.01));
        assert_eq!(account["active"], false);
        let path = format!("/api/accounts/{}/", account["id"]);
        db.execute_batch("CREATE TRIGGER ignore_account BEFORE UPDATE ON ledger_account BEGIN SELECT RAISE(IGNORE); END;").unwrap();
        let patch = |name| submit(server, "PATCH", &path, &json!({"name":name}));
        assert_eq!(patch("Otra").status, 500);
        db.execute_batch("DROP TRIGGER ignore_account;").unwrap();
        assert_eq!(get(server, &path, 200)["account"], account);
        assert_eq!(patch("Uno").status, 400);
        let changed = patch("Nueva");
        assert_eq!(changed.status, 200);
        let mut expected = account;
        expected["name"] = json!("Nueva");
        assert_eq!(changed.json()["account"], expected);
        // Missing object takes precedence over JSON validation for changes and reconciliation.
        for (verb, path) in [
            ("PATCH", "/api/accounts/404/"),
            ("POST", "/api/accounts/404/reconciliations/"),
        ] {
            let missing = submit(server, verb, path, &json!([]));
            assert_eq!(missing.status, 404);
            assert!(
                missing
                    .header("Content-Type")
                    .unwrap()
                    .starts_with("text/html")
            );
        }
    })
}

#[test]
fn missing_readback_cannot_leave_an_account_or_claim_an_ignored_delete() {
    with_ledger(|server, db| {
        db.execute_batch("ALTER TABLE ledger_bankaccount RENAME TO inaccessible;")
            .unwrap();
        let failed = submit(
            server,
            "POST",
            "/api/accounts/",
            &json!({
            "name":"Temporaria","kind":"savings","opening_balance":"100","color":"#000"}),
        );
        assert_eq!(failed.status, 500);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM ledger_account", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
        db.execute_batch(
            "ALTER TABLE inaccessible RENAME TO ledger_bankaccount;
                          CREATE TRIGGER ignore_delete BEFORE DELETE ON ledger_account
                             BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
        let remove = || submit(server, "DELETE", "/api/accounts/2/", &json!({}));
        assert_eq!(remove().status, 500);
        assert_eq!(get(server, "/api/accounts/2/", 200)["account"]["id"], 2);
        db.execute_batch("DROP TRIGGER ignore_delete;").unwrap();
        assert_eq!(remove().status, 200);
        assert_eq!(remove().status, 404);
    });
}

#[test]
fn options_ignore_an_unreadable_opening_balance_on_an_inactive_account() {
    with_ledger(|server, db| {
        db.execute(
            "UPDATE ledger_account SET opening_balance=1.001 WHERE id=2",
            [],
        )
        .unwrap();
        let options = get(server, "/api/options/", 200);
        assert_eq!(super::ids(&options["accounts"]), [1]);
        assert_eq!(options["accounts"][0]["balance"], -1.11);
    });
}

#[test]
fn reconciliation_distinguishes_invalid_and_future_statement_dates() {
    with_ledger(|server, _| {
        let path = "/api/accounts/1/reconciliations/";
        let invalid = "Indica una fecha y un saldo de extracto válidos.";
        let future = "La fecha de extracto debe ser hoy o anterior.";
        for (day, error) in [
            (None, invalid),
            (Some(""), invalid),
            (Some("abc"), invalid),
            (Some("2025-02-31"), invalid),
            (Some("9999-12-31"), future),
        ] {
            let mut form = json!({"statement_balance":"-1.11"});
            if let Some(date) = day {
                form["date"] = json!(date);
            }
            let response = submit(server, "POST", path, &form);
            assert_eq!(response.status, 400, "{day:?}");
            assert_eq!(
                response.json(),
                json!({"ok":false,"error":error}),
                "{day:?}"
            );
        }
        assert_eq!(get(server, path, 200)["snapshots"], json!([]));
    });
}

#[test]
fn reconciliation_rejects_a_modified_balance_and_preserves_every_previous_snapshot() {
    with_ledger(|server, db| {
        let path = "/api/accounts/1/reconciliations/";
        let save = |balance: &str| {
            submit(
                server,
                "POST",
                path,
                &json!({"date":"2026-01-03","statement_balance":balance}),
            )
        };
        let first = save("-1.11");
        assert_eq!(first.status, 201);
        let snapshot = first.json()["snapshot"].clone();
        assert_eq!(snapshot["status"], "reconciled");
        assert_eq!(snapshot["difference"], json!(0.0));
        db.execute_batch("CREATE TRIGGER altered AFTER INSERT ON ledger_reconciliationsnapshot
                          BEGIN UPDATE ledger_reconciliationsnapshot SET statement_balance=100 WHERE id=NEW.id; END;").unwrap();
        assert_eq!(save("1.11").status, 500);
        assert_eq!(get(server, path, 200)["snapshots"], json!([snapshot]));
        db.execute_batch("DROP TRIGGER altered;").unwrap();
        assert_eq!(save("0.001").status, 400);
        let blocked = submit(server, "DELETE", "/api/accounts/1/", &json!({}));
        assert_eq!(blocked.status, 400);
        assert_eq!(
            blocked.json()["dependencies"]["reconciliation_snapshots"],
            1
        );
        assert_eq!(
            blocked.json()["error"],
            "No se puede eliminar la cuenta porque tiene 1 conciliación asociada."
        );
        assert_eq!(get(server, path, 200)["snapshots"], json!([snapshot]));
    });
}

#[test]
fn reconciliation_history_separates_statement_dates_and_preserves_audited_values() {
    with_ledger(|server, db| {
        super::seed_review_queues(db);
        let path = "/api/accounts/1/reconciliations/";
        for (day, value) in [
            ("2026-01-03", "-7.17"),
            ("2025-12-29", "-1.11"),
            ("2026-01-01", "-4.14"),
            ("2026-01-01", "-4.34"),
        ] {
            let record = submit(
                server,
                "POST",
                path,
                &json!({"date":day,"statement_balance":value}),
            );
            assert_eq!(record.status, 201, "{}", record.json());
        }
        let history = || get(server, path, 200)["snapshots"].clone();
        let initial = history();
        assert_eq!(super::ids(&initial), [1, 4, 3, 2]);
        for (index, (bank, csv, sum)) in [(2, 3, 5), (1, 1, 2), (1, 1, 2), (0, 0, 0)]
            .into_iter()
            .enumerate()
        {
            assert_eq!(
                initial[index]["diagnosis"],
                json!({
                    "pending_bank":bank,"pending_imports":csv,"possible_duplicates":sum
                })
            );
        }
        assert_eq!(initial[0]["status"], "reconciled");
        // Jan 2 belongs only to the Jan 3 cutoff. It is not a potential duplicate.
        db.execute_batch(
            "UPDATE ledger_banktransaction
            SET status='pending',possible_duplicate=0 WHERE id=3;
            UPDATE ledger_importrow SET date='2026-01-02',possible_duplicate=0 WHERE id=3;",
        )
        .unwrap();
        let revised = history();
        assert_eq!(
            revised[0]["diagnosis"],
            json!({
                "pending_bank":3,"pending_imports":3,"possible_duplicates":4
            })
        );
        for index in 1..4 {
            assert_eq!(initial[index], revised[index]);
        }
        assert_eq!(initial[1]["status"], "difference");
        assert_eq!(initial[1]["difference"], json!(-0.2));
        db.execute_batch("UPDATE ledger_transaction SET amount=5.13 WHERE id=2;")
            .unwrap();
        let stale = history();
        for index in 1..4 {
            assert_eq!(initial[index], stale[index]);
        }
        assert_eq!(stale[0]["stale"], true);
        assert_eq!(stale[0]["status_display"], "Requiere nueva conciliación");
        assert_eq!(stale[0]["ledger_balance"], json!(-7.17));
        assert_eq!(stale[0]["current_ledger_balance"], json!(-9.27));
        assert_eq!(stale[0]["ledger_change"], json!(-2.1));
        assert_eq!(stale[0]["difference"], initial[0]["difference"]);
        assert_eq!(
            get(server, "/api/accounts/1/", 200)["latest_reconciliation"],
            stale[0]
        );
    })
}
