use super::*;

#[path = "ledger_tests.rs"]
mod ledger_tests;

fn setup() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    cents_storage::category::register(&c).unwrap();
    c.execute_batch("\
      CREATE TABLE auth_user(id INTEGER PRIMARY KEY, is_active INTEGER, is_staff INTEGER, is_superuser INTEGER, username TEXT);
      CREATE TABLE django_content_type(id INTEGER PRIMARY KEY, app_label TEXT, model TEXT);
      CREATE TABLE auth_permission(id INTEGER PRIMARY KEY, content_type_id INTEGER, codename TEXT, name TEXT);
      CREATE TABLE auth_user_user_permissions(user_id INTEGER, permission_id INTEGER);
      CREATE TABLE auth_group(id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE auth_user_groups(user_id INTEGER, group_id INTEGER);
      CREATE TABLE auth_group_permissions(group_id INTEGER, permission_id INTEGER);
      CREATE TABLE ledger_tag(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL);
      CREATE TABLE ledger_account(id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE ledger_category(id INTEGER PRIMARY KEY, name TEXT, kind TEXT, active INTEGER, parent_id INTEGER);
      CREATE TABLE ledger_transaction(id INTEGER PRIMARY KEY, kind TEXT, amount TEXT, date TEXT, description TEXT, notes TEXT, account_id INTEGER, archived INTEGER, source TEXT, created_at TEXT);
      CREATE TABLE ledger_transaction_tags(id INTEGER PRIMARY KEY AUTOINCREMENT, transaction_id INTEGER, tag_id INTEGER);
      CREATE TABLE django_admin_log(id INTEGER PRIMARY KEY AUTOINCREMENT, action_time TEXT, object_id TEXT, object_repr TEXT, action_flag INTEGER, change_message TEXT, content_type_id INTEGER, user_id INTEGER);
      INSERT INTO auth_user VALUES (1,1,1,0,'staff'), (2,1,1,1,'root'), (3,1,0,0,'regular'), (4,0,1,1,'inactive');
      INSERT INTO django_content_type VALUES (1,'ledger','tag'), (2,'ledger','category'), (3,'ledger','transaction');
      INSERT INTO auth_permission VALUES (1,1,'view_tag','Can view tag'), (2,1,'add_tag','Can add tag'), (3,1,'change_tag','Can change tag'), (4,1,'delete_tag','Can delete tag'), (5,2,'view_category','Can view category'), (6,3,'view_transaction','Can view transaction');
      INSERT INTO auth_user_user_permissions VALUES (1,1);
      INSERT INTO auth_group VALUES (1,'readers');
      INSERT INTO auth_user_groups VALUES (1,1);
      INSERT INTO auth_group_permissions VALUES (1,5),(1,6);
      INSERT INTO ledger_tag(name) VALUES ('Existing'),('Duplicate');
      INSERT INTO ledger_account VALUES (1,'Cuenta A'),(2,'Cuenta B');
      INSERT INTO ledger_category VALUES (1,'Comida','expense',1,NULL),(2,'Salario','income',1,NULL),(3,'Archivada','expense',0,NULL);
      INSERT INTO ledger_transaction VALUES (1,'expense','12.34','2026-12-09','NeedleAlpha','synthetic terms',1,0,'manual','2026-12-09 12:00:00'), (2,'income','5.00','2026-12-09','NeedleBeta','',2,0,'csv','2026-12-09 11:00:00'), (3,'expense','6.78','2026-11-30','OlderDate','',1,1,'recurring','2026-11-30 11:00:00');
      INSERT INTO ledger_transaction_tags(transaction_id,tag_id) VALUES (1,1);
      ALTER TABLE ledger_transaction ADD COLUMN category_id INTEGER;
    ").unwrap();
    c
}

fn id(user_id: i64) -> Identity {
    Identity {
        user_id,
        csrf_token: "token-session".into(),
    }
}

#[test]
fn rechecks_staff_active_and_direct_group_permissions_each_call() {
    let c = setup();
    let staff = id(1);
    let index = model_index(&c, &staff).unwrap();
    assert!(
        index.contains("ledger/category")
            && index.contains("ledger/transaction")
            && index.contains("ledger/tag")
    );
    assert!(!index.contains("ledger/account"));
    assert!(model_list(&c, &staff, "ledger", "category", &ListQuery::default()).is_ok());
    assert!(tag_add_form(&c, &staff).is_err());
    let read_only_tag = view(&c, &staff, "ledger", "tag", 1).unwrap();
    assert!(read_only_tag.contains("name=\"csrfmiddlewaretoken\""));
    assert!(!read_only_tag.contains("name=\"_save\"") && !read_only_tag.contains("name=\"name\""));
    assert!(model_index(&c, &id(3)).is_err());
    assert!(model_index(&c, &id(4)).is_err());
    c.execute(
        "DELETE FROM auth_group_permissions WHERE group_id=1 AND permission_id=5",
        [],
    )
    .unwrap();
    assert!(matches!(
        model_list(&c, &staff, "ledger", "category", &ListQuery::default()),
        Err(AdminError::Forbidden)
    ));
    assert!(model_list(&c, &staff, "ledger", "transaction", &ListQuery::default()).is_ok());
    c.execute("UPDATE auth_user SET is_active=0 WHERE id=1", [])
        .unwrap();
    assert!(model_index(&c, &staff).is_err());
    assert!(model_index(&c, &id(2)).is_ok());
}

#[test]
fn filters_match_django_admin_contract_and_escape_html() {
    let c = setup();
    let root = id(2);
    let expense = model_list(
        &c,
        &root,
        "ledger",
        "category",
        &ListQuery {
            kind: Some("expense".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(expense.contains("Comida") && !expense.contains("Salario"));
    assert!(expense.contains("name=\"kind__exact\""));
    let active = model_list(
        &c,
        &root,
        "ledger",
        "category",
        &ListQuery {
            active: Some(false),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(active.contains("Archivada") && !active.contains("Comida"));
    let searched = model_list(
        &c,
        &root,
        "ledger",
        "transaction",
        &ListQuery {
            search: Some("NeedleAlpha".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(searched.contains("<td>NeedleAlpha</td>") && !searched.contains("NeedleBeta"));
    assert!(searched.contains("name=\"q\"") && searched.contains("date__year"));
    assert!(!searched.contains("Todas las fechas"));
    let multi = model_list(
        &c,
        &root,
        "ledger",
        "transaction",
        &ListQuery {
            search: Some("Needle te".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(
        multi.contains("<td>NeedleAlpha</td>")
            && !multi.contains("NeedleBeta")
            && !multi.contains("OlderDate")
    );
    let filtered = model_list(
        &c,
        &root,
        "ledger",
        "transaction",
        &ListQuery {
            kind: Some("expense".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(filtered.contains("NeedleAlpha") && !filtered.contains("NeedleBeta"));
    let date = model_list(
        &c,
        &root,
        "ledger",
        "transaction",
        &ListQuery {
            year: Some(2026),
            month: Some(11),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(date.contains("date__day=30"));
    assert!(date.contains("OlderDate") && !date.contains("NeedleAlpha"));
    for (query, expected, rejected) in [
        (
            ListQuery {
                account_id: Some(2),
                ..Default::default()
            },
            "NeedleBeta",
            "NeedleAlpha",
        ),
        (
            ListQuery {
                archived: Some(true),
                ..Default::default()
            },
            "OlderDate",
            "NeedleAlpha",
        ),
        (
            ListQuery {
                source: Some("csv".into()),
                ..Default::default()
            },
            "NeedleBeta",
            "NeedleAlpha",
        ),
    ] {
        let filtered = model_list(&c, &root, "ledger", "transaction", &query).unwrap();
        assert!(filtered.contains(expected) && !filtered.contains(rejected));
    }
    let all_filters =
        model_list(&c, &root, "ledger", "transaction", &ListQuery::default()).unwrap();
    for field in ["account__id__exact", "archived__exact", "source__exact"] {
        assert!(all_filters.contains(field));
    }
    assert!(all_filters.contains("date__month=11") && all_filters.contains("date__month=12"));
    assert!(all_filters.contains("Todas las fechas"));
    c.execute(
        "INSERT INTO ledger_tag(name) VALUES ('<script>alert(1)</script>')",
        [],
    )
    .unwrap();
    let detail = view(&c, &root, "ledger", "tag", 3).unwrap();
    assert!(detail.contains("&lt;script&gt;") && !detail.contains("<script>"));
}

#[test]
fn tag_mutations_validate_and_commit_django_history_atomically() {
    let mut c = setup();
    let root = id(2);
    assert!(tag_create(&mut c, &root, "  ").is_err());
    assert!(tag_create(&mut c, &root, &"x".repeat(41)).is_err());
    assert!(matches!(
        tag_create(&mut c, &root, "Duplicate"),
        Err(AdminError::Invalid(_))
    ));
    assert_eq!(tag_create(&mut c, &root, "Added").unwrap(), 3);
    tag_update(&mut c, &root, 3, "Edited").unwrap();
    tag_update(&mut c, &root, 3, "Edited").unwrap();
    assert!(tag_update(&mut c, &root, 3, "Duplicate").is_err());
    let tag: String = c
        .query_row("SELECT name FROM ledger_tag WHERE id=3", [], |r| r.get(0))
        .unwrap();
    let log_count: i64 = c
        .query_row("SELECT COUNT(*) FROM django_admin_log", [], |r| r.get(0))
        .unwrap();
    assert_eq!(tag, "Edited");
    assert_eq!(
        log_count, 3,
        "no-op updates produce Django's no-fields-changed history entry"
    );
    assert_eq!(tag_delete(&mut c, &root, 1).unwrap(), "Existing");
    assert_eq!(
        c.query_row(
            "SELECT COUNT(*) FROM ledger_transaction_tags WHERE tag_id=1",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0,
        "deleting a Tag clears Django's M2M collector rows"
    );
    assert_eq!(tag_delete(&mut c, &root, 3).unwrap(), "Edited");
    let rows: Vec<(i64, String, String)> = c
        .prepare(
            "SELECT action_flag, object_repr, change_message FROM django_admin_log ORDER BY id",
        )
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        rows,
        vec![
            (1, "Added".into(), "[{\"added\": {}}]".into()),
            (
                2,
                "Edited".into(),
                "[{\"changed\": {\"fields\": [\"Nombre\"]}}]".into()
            ),
            (2, "Edited".into(), "[]".into()),
            (3, "Existing".into(), "".into()),
            (3, "Edited".into(), "".into())
        ]
    );
    let staff = id(1);
    assert!(tag_create(&mut c, &staff, "Denied").is_err());
    assert!(
        c.query_row(
            "SELECT COUNT(*) FROM ledger_tag WHERE name='Denied'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap()
            == 0
    );
}

#[test]
fn group_write_grants_and_revocation_are_rechecked_for_each_mutation() {
    let mut c = setup();
    let staff = id(1);
    assert!(tag_create(&mut c, &staff, "GroupTag").is_err());
    c.execute(
        "INSERT INTO auth_group_permissions VALUES (1,2),(1,3),(1,4)",
        [],
    )
    .unwrap();
    let group_tag = tag_create(&mut c, &staff, "GroupTag").unwrap();
    tag_update(&mut c, &staff, group_tag, "GroupTag edited").unwrap();
    c.execute(
        "DELETE FROM auth_group_permissions WHERE group_id=1 AND permission_id=4",
        [],
    )
    .unwrap();
    assert!(
        tag_delete(&mut c, &staff, group_tag).is_err(),
        "revoked delete permission must deny the next write"
    );
    c.execute(
        "DELETE FROM auth_group_permissions WHERE group_id=1 AND permission_id=3",
        [],
    )
    .unwrap();
    assert!(
        tag_update(&mut c, &staff, group_tag, "Denied edit").is_err(),
        "revoked change permission must deny the next write"
    );
    assert_eq!(
        c.query_row(
            "SELECT name FROM ledger_tag WHERE id=?1",
            [group_tag],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "GroupTag edited"
    );
}

#[test]
fn failed_history_insert_rolls_back_the_tag_mutation() {
    let mut c = setup();
    let root = id(2);
    c.execute_batch("CREATE TRIGGER reject_tag_log BEFORE INSERT ON django_admin_log BEGIN SELECT RAISE(ABORT, 'synthetic history failure'); END;").unwrap();
    assert!(tag_update(&mut c, &root, 1, "Changed but rolled back").is_err());
    assert_eq!(
        c.query_row("SELECT name FROM ledger_tag WHERE id=1", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "Existing"
    );
    assert_eq!(
        c.query_row("SELECT COUNT(*) FROM django_admin_log", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn tag_forms_preserve_submitted_text_and_action_permissions() {
    let c = setup();
    let staff = id(1);
    c.execute_batch(
        "DELETE FROM auth_user_user_permissions;
         INSERT INTO auth_user_user_permissions VALUES (1,2);",
    )
    .unwrap();
    let form = tag_add_form(&c, &staff).unwrap();
    assert!(form.contains("maxlength=\"40\" required"));
    assert!(form.contains("name=\"_addanother\""));
    assert!(!form.contains("name=\"_continue\""));
    assert!(matches!(
        tag_invalid_form(&c, &staff, Some(1), "", "error"),
        Err(AdminError::Forbidden)
    ));

    c.execute("UPDATE auth_user_user_permissions SET permission_id=3", [])
        .unwrap();
    let form = tag_invalid_form(&c, &staff, Some(1), "  <&\"'  ", "Error <&>").unwrap();
    for fragment in [
        "Etiqueta · 1",
        "<p>Existing</p>",
        "/admin/ledger/tag/1/history/",
        "value=\"  &lt;&amp;&quot;&#x27;  \"",
        "id=\"id_name_error\"",
        "aria-invalid=\"true\" aria-describedby=\"id_name_error\"",
        "Error &lt;&amp;&gt;",
        "name=\"_continue\"",
    ] {
        assert!(form.contains(fragment), "{fragment}");
    }
    assert!(!form.contains("name=\"_addanother\""));
    assert!(!form.contains("/delete/"));
}

#[test]
fn tag_validation_counts_characters_and_missing_content_type_rolls_back() {
    let mut c = setup();
    let root = id(2);
    let name = "ñ".repeat(40);
    let tag = tag_create(&mut c, &root, &format!("  {name}  ")).unwrap();
    assert!(matches!(
        tag_create(&mut c,&root,&format!("{name}ñ")),
        Err(AdminError::Invalid(message)) if message == "el nombre no puede superar 40 caracteres"
    ));
    assert!(matches!(
        tag_update(&mut c,&root,tag,"  Existing  "),
        Err(AdminError::Invalid(message)) if message == "Ya existe una etiqueta con este nombre."
    ));
    assert!(matches!(
        tag_update(&mut c, &root, 999, ""),
        Err(AdminError::NotFound)
    ));
    c.execute("DELETE FROM django_content_type WHERE model='tag'", [])
        .unwrap();
    assert!(matches!(
        tag_create(&mut c, &root, "sin tipo"),
        Err(AdminError::Database(_))
    ));
    assert!(matches!(
        tag_update(&mut c, &root, tag, "cambio"),
        Err(AdminError::Database(_))
    ));
    assert!(matches!(
        tag_delete(&mut c, &root, 1),
        Err(AdminError::Database(_))
    ));
    let rows = c
        .prepare("SELECT name FROM ledger_tag ORDER BY id")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(rows, ["Existing", "Duplicate", &name]);
    assert_eq!(
        c.query_row("SELECT COUNT(*) FROM ledger_transaction_tags", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        1
    );
}

#[test]
fn category_reader_displays_legacy_transfers_without_enabling_them_for_writes() {
    let c = setup();
    c.execute_batch(
        "ALTER TABLE ledger_category ADD COLUMN color TEXT;
         ALTER TABLE ledger_category ADD COLUMN icon TEXT;
         ALTER TABLE ledger_category ADD COLUMN exclude_from_analytics INTEGER;
         ALTER TABLE ledger_category ADD COLUMN sort_order INTEGER;
         ALTER TABLE ledger_category ADD COLUMN is_favorite INTEGER;
         ALTER TABLE ledger_category ADD COLUMN merged_into_id INTEGER;
         ALTER TABLE ledger_category ADD COLUMN deactivated_at TEXT;
         UPDATE ledger_category SET kind='transfer_out', parent_id=2,
             deactivated_at='2026-03-29 01:04:00' WHERE id=1;",
    )
    .unwrap();
    let detail = view(&c, &id(1), "ledger", "category", 1).unwrap();
    assert!(detail.contains("<dt>Tipo</dt><dd>Traspaso enviado</dd>"));
    assert!(detail.contains("<dt>Categoría principal</dt><dd>Salario</dd>"));
    assert!(detail.contains("29 de marzo de 2026 a las 03:04"));
    let form = view(&c, &id(2), "ledger", "category", 1).unwrap();
    assert!(!form.contains("value=\"transfer_out\""));
    assert!(form.contains("value=\"2\" selected>Salario"));
}

#[test]
fn history_translates_django_changes_and_escapes_legacy_messages() {
    let c = setup();
    c.execute_batch(
        "ALTER TABLE auth_user ADD COLUMN first_name TEXT DEFAULT '';
         ALTER TABLE auth_user ADD COLUMN last_name TEXT DEFAULT '';",
    )
    .unwrap();
    let messages = [
        ("[malformed <&>]", "[malformed &lt;&amp;&gt;]"),
        ("[]", "No ha cambiado ningún campo."),
        (
            r#"[{"changed":"legacy"}]"#,
            "{&quot;changed&quot;:&quot;legacy&quot;}",
        ),
        (
            r#"[{"added":"legacy"},{"changed":{"fields":["Fecha"]}},{"deleted":3}]"#,
            "{&quot;added&quot;:&quot;legacy&quot;} Modificado Fecha. {&quot;deleted&quot;:3}",
        ),
        (r#"[{"changed":{"fields":"<b>"}}]"#, "Modificado &lt;b&gt;."),
        (
            r#"[{"changed":{"fields":{"label":"Name","another":"Permissions"}}}]"#,
            "Modificado Nombre y Permisos.",
        ),
        (
            r#"[{"changed":{"fields":["Primero"],"fields":["Segundo"]}}]"#,
            "Modificado Primero.",
        ),
        (
            r#"[{"changed":{"fields":["Name","name",null,"Permissions"]}}]"#,
            "Modificado Nombre, nombre y Permisos.",
        ),
        (
            r#"[{"added":{"name":"Fila","object":"a"}},{"deleted":{"name":"Fila","object":"b"}}]"#,
            "Agregado Fila “a”. Eliminado Fila “b”.",
        ),
        (
            r#"[{"changed":{"name":"Fila","object":"<c>","fields":["Name"]}}]"#,
            "Modificado Nombre para Fila “&lt;c&gt;”.",
        ),
    ];
    for (message, _) in messages {
        c.execute(
            "INSERT INTO django_admin_log(action_time,object_id,change_message,content_type_id,user_id)
             VALUES ('2026-04-04 10:00:00','1',?1,1,1)",[message],
        ).unwrap();
    }
    let body = object_history(
        &c,
        &id(1),
        ("ledger", "tag"),
        1,
        None,
        format_admin_datetime,
    )
    .unwrap();
    for (_, expected) in messages {
        assert!(body.contains(&format!("<td>{expected}</td>")), "{expected}");
    }
}

#[test]
fn deleting_a_connection_checks_even_the_deepest_bank_permission() {
    let mut c = setup();
    c.execute_batch(
        "CREATE TABLE ledger_bankconnection(id INTEGER PRIMARY KEY, bank_name TEXT);
         CREATE TABLE ledger_bankaccount(id INTEGER PRIMARY KEY, connection_id INTEGER);
         CREATE TABLE ledger_banktransaction(id INTEGER PRIMARY KEY, bank_account_id INTEGER);
         CREATE TABLE ledger_categoryprediction(id INTEGER PRIMARY KEY, bank_transaction_id INTEGER);
         CREATE TABLE ledger_banksyncrun(id INTEGER PRIMARY KEY, connection_id INTEGER);
         INSERT INTO ledger_bankconnection VALUES(1,'One'),(2,'Two');
         INSERT INTO ledger_bankaccount VALUES(3,1),(4,2);
         INSERT INTO ledger_banktransaction VALUES(5,3),(6,4);
         INSERT INTO ledger_categoryprediction VALUES(7,5),(8,6);
         INSERT INTO ledger_banksyncrun VALUES(9,1);
         INSERT INTO django_content_type VALUES(11,'ledger','bankconnection'),(12,'ledger','bankaccount'),
            (13,'ledger','banktransaction'),(14,'ledger','categoryprediction');
         INSERT INTO auth_permission(id,content_type_id,codename)
            SELECT id,id,'delete_' || model FROM django_content_type WHERE id >= 11;
         INSERT INTO auth_user_user_permissions VALUES(1,11),(1,12),(1,13);",
    ).unwrap();
    let model = ("ledger", "bankconnection");
    assert!(matches!(
        operator::delete(&mut c, &id(1), model, 1),
        Err(AdminError::Forbidden)
    ));
    let run = "SELECT connection_id FROM ledger_banksyncrun WHERE id=9";
    assert_eq!(c.query_row(run, [], |r| r.get::<_, i64>(0)).unwrap(), 1);
    c.execute("INSERT INTO auth_user_user_permissions VALUES(1,14)", [])
        .unwrap();
    assert!(matches!(
        operator::delete(&mut c, &id(1), model, 1),
        Ok(operator::DeleteResult::Deleted { .. })
    ));
    assert_eq!(
        c.query_row(run, [], |r| r.get::<_, Option<i64>>(0))
            .unwrap(),
        None
    );
    let unchanged = c
        .query_row(
            "SELECT group_concat(id) FROM ledger_categoryprediction",
            [],
            |r| r.get::<_, String>(0),
        )
        .unwrap();
    assert_eq!(unchanged, "8");
    let history = c
        .query_row("SELECT count(*) FROM django_admin_log", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap();
    assert_eq!(history, 1);
}

#[test]
fn permissions_match_the_content_type_and_expire_between_operations() {
    let mut c = setup();
    let staff = id(1);
    c.execute_batch(
        "DELETE FROM auth_user_user_permissions;
         INSERT INTO django_content_type VALUES (4,'other','tag');
         INSERT INTO auth_permission(id,content_type_id,codename)
             VALUES (7,2,'change_tag'), (8,4,'change_tag');
         INSERT INTO auth_user_user_permissions VALUES (1,7),(1,8),(3,3);",
    )
    .unwrap();
    for user in [1, 3, 4] {
        assert!(!can_view(&c, &id(user), "ledger", "tag").unwrap());
    }
    c.execute("INSERT INTO auth_group_permissions VALUES (1,3)", [])
        .unwrap();
    assert!(can_view(&c, &staff, "ledger", "tag").unwrap());
    let form = view(&c, &staff, "ledger", "tag", 1).unwrap();
    assert!(form.contains("name=\"_continue\""));
    assert!(!form.contains("name=\"_addanother\""));
    c.execute("DELETE FROM auth_user_groups WHERE user_id=1", [])
        .unwrap();
    assert!(matches!(
        tag_update(&mut c, &staff, 1, "changed"),
        Err(AdminError::Forbidden)
    ));
}

#[test]
fn user_add_link_matches_the_form_in_both_indexes_and_the_list() {
    let c = setup();
    c.execute_batch("ALTER TABLE auth_user ADD COLUMN first_name TEXT DEFAULT '';
        ALTER TABLE auth_user ADD COLUMN last_name TEXT DEFAULT '';
        ALTER TABLE auth_user ADD COLUMN email TEXT DEFAULT '';
        INSERT INTO django_content_type VALUES (4,'auth','user');
        INSERT INTO auth_permission(id,content_type_id,codename) VALUES (7,4,'view_user'),(8,4,'add_user'),(9,4,'change_user');
        INSERT INTO auth_user_user_permissions VALUES (1,7),(1,8),(1,2);").unwrap();
    let staff = id(1);
    for visible in [false, true] {
        if visible {
            c.execute("INSERT INTO auth_user_user_permissions VALUES (1,9)", [])
                .unwrap();
        }
        let index = model_index(&c, &staff).unwrap();
        assert!(index.contains("/admin/ledger/tag/add/"));
        for page in [
            index,
            application_index(&c, &staff, "auth").unwrap(),
            model_list(&c, &staff, "auth", "user", &ListQuery::default()).unwrap(),
        ] {
            assert_eq!(page.contains("/admin/auth/user/add/"), visible);
        }
    }
}
