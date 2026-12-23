use super::{annual_rule, ledger, today};
use backend_rust::planning;
use serde_json::{Value, json};

fn recurring_fields() -> Value {
    json!({
        "name":"Cuota", "kind":"expense", "amount":"10.20", "account":1,
        "category":1,"frequency":"monthly", "day_of_month":15,
        "start_date":"2026-01-15", "end_date":"", "active":true,
    })
}

#[test]
fn plan_references_do_not_reread_historical_amounts() {
    use rusqlite::functions::FunctionFlags;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    let (_dir, db) = ledger();
    let reads = Arc::new(AtomicUsize::new(0));
    let observed = reads.clone();
    db.create_scalar_function(
        "observe_amount",
        1,
        FunctionFlags::SQLITE_UTF8,
        move |ctx| {
            observed.fetch_add(1, Ordering::Relaxed);
            ctx.get::<i64>(0)
        },
    )
    .unwrap();
    db.execute_batch(
        "INSERT INTO ledger_transaction
            (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,
             account_id,category_id,allocation_revision)
         VALUES ('expense',17,'2018-01-03','Antiguo','','manual','',0,'2018-01-03','2018-01-03',1,1,0);
         CREATE TEMP VIEW ledger_transaction AS
            SELECT observe_amount(t.amount) AS amount, t.* FROM main.ledger_transaction t;",
    ).unwrap();
    let plan = planning::month(&db, "2026-06-01".parse().unwrap(), today()).unwrap();
    assert_eq!(plan["metrics"]["total_balance"], 83.0);
    assert_eq!(plan["accounts"][0]["balance"], 0.0);
    assert_eq!(plan["accounts"][0]["opening_balance"], 100.0);
    assert_eq!(plan["categories"][0]["transaction_count"], 1);
    // Metrics read the balance and the savings confirmation token needs its historical scale.
    assert!(reads.load(Ordering::Relaxed) <= 2);
}

#[test]
fn rule_mutations_read_only_the_saved_references() {
    let (_dir, mut db) = ledger();
    db.execute_batch(
        "INSERT INTO ledger_transaction
            (kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,
             account_id,category_id,allocation_revision)
         VALUES ('expense','bad amount','2026-01-03','Dato histórico','','manual','',0,
                 '2026-01-03','2026-01-03',1,1,0);",
    )
    .unwrap();
    let created = planning::recurring::create(&mut db, &recurring_fields(), today()).unwrap();
    assert_eq!(created["rule"]["account"]["balance"], 0.0);
    assert_eq!(created["rule"]["category"]["transaction_count"], 1);
    db.execute_batch(
        "UPDATE ledger_account SET opening_balance='bad balance' WHERE id=2;
         INSERT INTO ledger_category
            (id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite)
         VALUES (2,'Otra','expense','#ddd',x'ff',1,0,2,0);",
    )
    .unwrap();
    let updated =
        planning::recurring::edit(&mut db, 1, today(), || Ok(json!({"name":"Nueva"}))).unwrap();
    assert_eq!(updated["rule"]["name"], "Nueva");
    assert_eq!(updated["rule"]["account"], created["rule"]["account"]);
    assert_eq!(updated["rule"]["category"], created["rule"]["category"]);
    for patch in [json!({"account":2}), json!({"category":2})] {
        let failed = planning::recurring::edit(&mut db, 1, today(), || Ok(patch));
        assert!(matches!(failed, Err(planning::Problem::Storage(_))));
        let stored: (i64, i64) = db
            .query_row(
                "SELECT account_id,category_id FROM ledger_recurringrule WHERE id=1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(stored, (1, 1));
    }
}

#[test]
fn a_skipped_rule_write_does_not_return_a_previous_rule_as_saved() {
    let (_dir, mut db) = ledger();
    planning::recurring::create(&mut db, &recurring_fields(), today()).unwrap();
    db.execute_batch(
        "CREATE TEMP TRIGGER skip_create BEFORE INSERT ON ledger_recurringrule
         BEGIN SELECT RAISE(IGNORE); END;
         CREATE TEMP TRIGGER skip_edit BEFORE UPDATE ON ledger_recurringrule
         BEGIN SELECT RAISE(IGNORE); END;",
    )
    .unwrap();
    let mut fields = recurring_fields();
    fields["name"] = json!("Otra");
    for result in [
        planning::recurring::create(&mut db, &fields, today()),
        planning::recurring::edit(&mut db, 1, today(), || Ok(fields)),
    ] {
        assert!(matches!(
            result,
            Err(planning::Problem::Storage(
                rusqlite::Error::StatementChangedRows(0)
            ))
        ));
    }
    let names: String = db
        .query_row(
            "SELECT group_concat(name) FROM ledger_recurringrule",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(names, "Cuota");
}

#[test]
fn plan_keeps_ordered_choices_and_historical_rule_and_budget_references() {
    let (_dir, mut db) = ledger();
    db.execute_batch(
        r#"INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
           VALUES (3,'Ahorro','savings',80,1,'#eee','2026-01-01');
           INSERT INTO ledger_category
              (id,name,kind,color,icon,active,exclude_from_analytics,sort_order,is_favorite,parent_id,deactivated_at)
           VALUES (2,'Zeta','expense','#ddd','home',1,0,2,0,1,NULL),
                  (3,'Antigua','expense','#ddf','home',0,0,3,0,1,'2026-01-01 01:23:45.123000'),
                  (4,'Alquiler','expense','#eee','home',1,0,4,0,NULL,NULL),
                  (5,'Agua','expense','#eed','home',1,0,5,0,1,NULL);
           INSERT INTO ledger_budget(id,month,"limit",category_id)
           VALUES (2,'2026-06-01',23,4),(1,'2026-06-01',52,3);
           INSERT INTO ledger_bankconnection
              (id,bank_name,bank_country,session_id,status,last_error,created_at,sync_status)
           VALUES (1,'Banco','ES','synthetic','active','','2025-01-01','idle');
           INSERT INTO ledger_bankaccount
              (remote_uid,display_name,currency,remote_balance,balance_updated_at,account_id,
               connection_id,balance_provenance_updated_at,remote_balance_currency,remote_balance_type,
               identification_hash,verified_daily_closes)
           VALUES ('synthetic','Origen','EUR',54.32,'2026-07-01 01:23:45.123000',2,1,
                   '2026-07-01 01:23:45.123000','EUR','CLBD','','{}');"#,
    ).unwrap();
    let mut fields = recurring_fields();
    fields["account"] = json!(2);
    fields["category"] = json!(3);
    let saved = planning::recurring::create(&mut db, &fields, today()).unwrap();
    db.execute_batch(
        "INSERT INTO ledger_recurringoccurrence
            (rule_id,due_date,amount,status,reserve_consumed_amount,created_at)
         VALUES (1,'2026-06-15',10.2,'pending',0,'2026-01-01');",
    )
    .unwrap();
    let plan = planning::month(&db, "2026-06-01".parse().unwrap(), today()).unwrap();
    let ids = |items: &Value| {
        items
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_i64().unwrap())
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(&plan["accounts"]), [3, 1]);
    assert_eq!(ids(&plan["categories"]), [4, 1, 5, 2]);
    assert_eq!(ids(&plan["budgets"]), [1, 2]);
    assert_eq!(ids(&plan["budget_progress"]), [2, 1]);
    let rule = &plan["rules"][0];
    assert_eq!(rule, &saved["rule"]);
    assert_eq!(plan["occurrences"][0]["rule"], *rule);
    assert_eq!(rule["account"]["active"], false);
    assert_eq!(rule["account"]["balance"], 0.0);
    let link = &rule["account"]["bank_link"];
    assert_eq!(link["remote_balance"], 54.32);
    assert_eq!(
        link["balance_updated_at"],
        "2026-07-01T03:23:45.123000+02:00"
    );
    let category = &rule["category"];
    assert_eq!(category, &plan["budgets"][0]["category"]);
    assert_eq!(category["display_name"], "Servicios · Antigua");
    assert_eq!(category["deactivated_at"], "2026-01-01T02:23:45.123+01:00");
}

#[test]
fn recurring_forms_use_django_short_years_and_canonical_storage() {
    let (_dir, mut db) = ledger();
    for (input, stored) in [
        ("15/01/26", "2026-01-15"),
        ("01/01/69", "1969-01-01"),
        ("01/01/68", "2068-01-01"),
        ("2026-7-02", "2026-07-02"),
        ("29/02/28", "2028-02-29"),
    ] {
        let mut fields = recurring_fields();
        fields["start_date"] = json!(input);
        let response = planning::recurring::create(&mut db, &fields, today()).unwrap();
        assert_eq!(response["rule"]["start_date"], stored, "{input}");
    }
    let edited =
        planning::recurring::edit(&mut db, 1, today(), || Ok(json!({"end_date":"15/08/26"})))
            .unwrap();
    assert_eq!(edited["rule"]["start_date"], "2026-01-15");
    assert_eq!(edited["rule"]["end_date"], "2026-08-15");
}

#[test]
fn recurring_forms_reject_invalid_iso_dates_without_writes() {
    let (_dir, mut db) = ledger();
    for input in [
        "26-01-15",
        "+2026-01-01",
        "0000-01-01",
        "2026-02-29",
        "30/02/26",
    ] {
        let mut fields = recurring_fields();
        fields["start_date"] = json!(input);
        let Err(planning::Problem::Fields(errors)) =
            planning::recurring::create(&mut db, &fields, today())
        else {
            panic!("accepted {input}");
        };
        assert_eq!(
            errors["start_date"],
            json!(["Introduzca una fecha válida."])
        );
    }
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM ledger_recurringrule", [], |row| row
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        0
    );
}

#[test]
fn recurring_day_checks_the_form_bounds_before_converting_to_a_machine_integer() {
    let (_dir, mut db) = ledger();
    let mut fields = recurring_fields();
    let maximum = "Asegúrese de que este valor es menor o igual a 31.";
    for (input, message) in [
        ("100000000000000000000.0".to_owned(), maximum),
        ("9".repeat(4300), maximum),
        ("9".repeat(4301), "Introduzca un número entero."),
        (
            "-100000000000000000000".to_owned(),
            "Asegúrese de que este valor es mayor o igual a 0.",
        ),
        (
            "-0.00".to_owned(),
            "Asegúrese de que este valor es mayor o igual a 1.",
        ),
    ] {
        fields["day_of_month"] = json!(input);
        let Err(planning::Problem::Fields(errors)) =
            planning::recurring::create(&mut db, &fields, today())
        else {
            panic!("invalid day accepted");
        };
        assert_eq!(errors["day_of_month"], json!([message]));
    }
    for input in [
        "15.",
        "15 .0",
        "+١٥.00",
        "0000000000000000000000000000000015.00",
    ] {
        fields["day_of_month"] = json!(input);
        let response = planning::recurring::create(&mut db, &fields, today()).unwrap();
        assert_eq!(response["rule"]["day_of_month"], 15);
    }
}

#[test]
fn recurring_fields_share_integer_and_model_choices_with_other_django_forms() {
    let (_dir, mut db) = ledger();
    for day in ["15.0", "1_5", "١٥"] {
        let mut fields = recurring_fields();
        fields["account"] = json!(" 1 ");
        fields["category"] = json!("١");
        fields["day_of_month"] = json!(day);
        let response = planning::recurring::create(&mut db, &fields, today()).unwrap();
        assert_eq!(response["rule"]["day_of_month"], 15);
        assert_eq!(response["rule"]["category"]["id"], 1);
    }
    let mut fields = recurring_fields();
    fields["name"] = json!([]);
    fields["account"] = json!({});
    fields["day_of_month"] = json!("32");
    let Err(planning::Problem::Fields(errors)) =
        planning::recurring::create(&mut db, &fields, today())
    else {
        panic!("expected invalid recurrence");
    };
    assert_eq!(errors["name"], json!(["Este campo es obligatorio."]));
    assert_eq!(errors["account"], json!(["Este campo es obligatorio."]));
    assert_eq!(
        errors["day_of_month"],
        json!(["Asegúrese de que este valor es menor o igual a 31."])
    );
}

#[test]
fn malformed_end_dates_do_not_turn_a_stored_rule_into_an_unbounded_one() {
    let (_dir, db) = ledger();
    annual_rule(&db, "2026-01-15", Some("2025-02-30"));
    assert!(planning::month(&db, "2026-06-01".parse().unwrap(), today()).is_err());
}

#[test]
fn plan_canonicalizes_legacy_rule_dates_accepted_by_the_sqlite_adapter() {
    let (_dir, db) = ledger();
    annual_rule(&db, "2024-01-15", None);
    for (stored, canonical, lifecycle) in [
        ("2025-2-03", "2025-02-03", "expired"),
        ("20250203", "2025-02-03", "expired"),
        ("2025-02-03 00:00:00", "", "active"),
    ] {
        db.execute("UPDATE ledger_recurringrule SET end_date=?1", [stored])
            .unwrap();
        let changes = db.total_changes();
        let plan = planning::month(&db, "2026-06-01".parse().unwrap(), today()).unwrap();
        let rule = &plan["rules"][0];
        assert_eq!(rule["end_date"], canonical, "{stored}");
        assert_eq!(rule["lifecycle"], lifecycle, "{stored}");
        assert_eq!(db.total_changes(), changes);
    }
}

#[test]
fn editing_a_legacy_rule_keeps_its_dates_in_canonical_form() {
    let (_dir, mut db) = ledger();
    annual_rule(&db, "2024-1-15", Some("20250203"));
    let edited =
        planning::recurring::edit(&mut db, 1, today(), || Ok(json!({"name":"Seguro"}))).unwrap();
    assert_eq!(edited["rule"]["start_date"], "2024-01-15");
    assert_eq!(edited["rule"]["end_date"], "2025-02-03");
    assert_eq!(edited["rule"]["lifecycle"], "expired");
    let dates: (String, String) = db
        .query_row(
            "SELECT start_date, end_date FROM ledger_recurringrule WHERE id=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(dates, ("2024-01-15".to_owned(), "2025-02-03".to_owned()));
}

#[test]
fn recurring_forms_distinguish_empty_missing_and_out_of_range_values() {
    let (_dir, mut db) = ledger();
    for (field, input, message) in [
        (
            "day_of_month",
            json!("-1"),
            "Asegúrese de que este valor es mayor o igual a 0.",
        ),
        (
            "day_of_month",
            json!("0"),
            "Asegúrese de que este valor es mayor o igual a 1.",
        ),
        ("day_of_month", json!(" "), "Introduzca un número entero."),
        ("amount", json!([]), "Este campo es obligatorio."),
        ("amount", json!(" "), "Introduzca un número."),
        (
            "amount",
            json!("0.001"),
            "Asegúrese de que no haya más de 2 dígitos decimales.",
        ),
        (
            "amount",
            json!("0"),
            "Asegúrese de que este valor es mayor o igual a 0.01.",
        ),
    ] {
        let mut fields = recurring_fields();
        fields[field] = input;
        let Err(planning::Problem::Fields(errors)) =
            planning::recurring::create(&mut db, &fields, today())
        else {
            panic!("expected invalid {field}");
        };
        assert_eq!(errors[field], json!([message]));
    }
    let mut fields = recurring_fields();
    fields["amount"] = json!("1_000.12");
    let result = planning::recurring::create(&mut db, &fields, today()).unwrap();
    assert_eq!(result["rule"]["amount"], 1000.12);
}

#[test]
fn recurring_patch_cannot_clear_a_date_with_whitespace_or_invalid_input() {
    let (_dir, mut db) = ledger();
    let mut fields = recurring_fields();
    fields["end_date"] = json!("2026-03-15");
    planning::recurring::create(&mut db, &fields, today()).unwrap();
    for field in ["end_date", "start_date"] {
        for input in [" ", "0000-01-01", "30/02/26"] {
            let result =
                planning::recurring::edit(&mut db, 1, today(), || Ok(json!({(field):input})));
            let Err(planning::Problem::Fields(errors)) = result else {
                panic!("unexpected result for {field}={input:?}: {result:?}");
            };
            assert_eq!(errors[field], json!(["Introduzca una fecha válida."]));
            let bounds: (String, String) = db
                .query_row(
                    "SELECT start_date, end_date FROM ledger_recurringrule WHERE id=1",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(bounds, ("2026-01-15".into(), "2026-03-15".into()));
        }
    }
    let edited =
        planning::recurring::edit(&mut db, 1, today(), || Ok(json!({"end_date":null}))).unwrap();
    assert_eq!(edited["rule"]["end_date"], "");
    let end: Option<String> = db
        .query_row(
            "SELECT end_date FROM ledger_recurringrule WHERE id=1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(end, None);
}

#[test]
fn recurring_choice_fields_keep_input_and_text_fields_are_trimmed_and_validated() {
    let (_dir, mut db) = ledger();
    let mut fields = recurring_fields();
    fields["name"] = json!(" A\0B ");
    fields["notes"] = json!(" nota\0 ");
    fields["kind"] = json!(" expense ");
    fields["frequency"] = json!(" monthly ");
    let Err(planning::Problem::Fields(errors)) =
        planning::recurring::create(&mut db, &fields, today())
    else {
        panic!("invalid recurring rule was saved");
    };
    for key in ["name", "notes"] {
        assert_eq!(
            errors[key],
            json!(["Los caracteres nulos no están permitidos."])
        );
    }
    for key in ["kind", "frequency"] {
        let input = fields[key].as_str().unwrap();
        assert_eq!(
            errors[key],
            json!([format!(
                "Escoja una opción válida. {input} no es una de las opciones disponibles."
            )])
        );
    }
    let mut fields = recurring_fields();
    fields["name"] = json!("  Cuota   mensual ");
    fields["notes"] = json!("  Febrero ");
    let rule = planning::recurring::create(&mut db, &fields, today()).unwrap();
    assert_eq!(rule["rule"]["name"], "Cuota   mensual");
    assert_eq!(rule["rule"]["notes"], "Febrero");
    assert_eq!(rule["rule"]["id"], 1);
}

#[test]
fn preparing_a_period_preserves_the_projection_and_cycles_already_closed() {
    use backend_rust::recurrence_schedule::{generate_recurring_occurrences, pending_occurrences};

    let (_dir, mut db) = ledger();
    annual_rule(&db, "2024-02-29", Some("2029-02-28"));
    db.execute_batch(
        "UPDATE ledger_recurringrule SET day_of_month=29;
         INSERT INTO ledger_recurringoccurrence
             (rule_id,due_date,amount,status,reserve_consumed_amount,created_at)
         VALUES (1,'2024-02-29',115,'confirmed',0,'2024-01-01'),
                (1,'2025-02-28',115,'skipped',0,'2024-01-01'),
                (1,'2026-02-28',110,'pending',0,'2024-01-01');",
    )
    .unwrap();
    let start = "2024-01-01".parse().unwrap();
    let end = "2030-12-31".parse().unwrap();
    let forecast = pending_occurrences(&db, start, end).unwrap();
    assert_eq!(
        forecast
            .iter()
            .map(|o| (o.due_date.to_string(), o.amount_cents))
            .collect::<Vec<_>>(),
        [
            ("2026-02-28".to_owned(), 11_000),
            ("2027-02-28".to_owned(), 12_000),
            ("2028-02-29".to_owned(), 12_000),
            ("2029-02-28".to_owned(), 12_000)
        ],
    );
    assert_eq!(
        generate_recurring_occurrences(&mut db, start, end).unwrap(),
        3
    );
    assert_eq!(
        generate_recurring_occurrences(&mut db, start, end).unwrap(),
        0
    );
    assert_eq!(pending_occurrences(&db, start, end).unwrap(), forecast);
    let status: String = db
        .query_row(
            "SELECT group_concat(status,',') FROM
            (SELECT status FROM ledger_recurringoccurrence ORDER BY due_date)",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(status, "confirmed,skipped,pending,pending,pending,pending");
}

#[test]
fn a_missing_recurrence_takes_precedence_over_a_broken_patch_and_pause_is_repeatable() {
    let (_dir, mut db) = ledger();
    let missing = planning::recurring::edit(&mut db, 1, today(), || panic!("unexpected body read"));
    assert!(matches!(missing, Err(planning::Problem::Missing)));
    assert!(matches!(
        planning::recurring::pause(&mut db, 1),
        Err(planning::Problem::Missing)
    ));
    planning::recurring::create(&mut db, &recurring_fields(), today()).unwrap();
    for _ in 0..2 {
        let response = planning::recurring::pause(&mut db, 1).unwrap();
        assert_eq!(response["paused"], json!([1]));
    }
    let edited =
        planning::recurring::edit(&mut db, 1, today(), || Ok(json!({"name":"Otra"}))).unwrap();
    assert_eq!(edited["rule"]["lifecycle"], "paused");
    assert_eq!(edited["rule"]["start_date"], "2026-01-15");
    assert_eq!(edited["rule"]["amount"], 10.2);
}
