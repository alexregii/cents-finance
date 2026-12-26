use super::*;

fn database() -> Connection {
    let connection = Connection::open_in_memory().unwrap();
    connection
        .execute_batch(
            "CREATE TABLE ledger_dashboardpreferences (
                id INTEGER PRIMARY KEY,
                user_id INTEGER UNIQUE,
                widget_order TEXT NOT NULL,
                hidden_widgets TEXT NOT NULL,
                density TEXT NOT NULL,
                content_mode TEXT NOT NULL,
                last_snapshot_month TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE ledger_monthlydashboardsnapshot (
                id INTEGER PRIMARY KEY,
                user_id INTEGER,
                month TEXT NOT NULL,
                payload TEXT NOT NULL,
                captured_at TEXT NOT NULL
            );
            CREATE TABLE ledger_account (
                id INTEGER PRIMARY KEY, active INTEGER NOT NULL, created_at TEXT NOT NULL
            );
            CREATE TABLE ledger_bankconnection (
                id INTEGER PRIMARY KEY, status TEXT NOT NULL, last_synced_at TEXT, last_error TEXT NOT NULL
            );
            CREATE TABLE ledger_bankaccount (
                id INTEGER PRIMARY KEY, connection_id INTEGER NOT NULL, account_id INTEGER NOT NULL
            );
            CREATE TABLE ledger_banktransaction (
                id INTEGER PRIMARY KEY, status TEXT NOT NULL, kind TEXT NOT NULL,
                amount TEXT NOT NULL, possible_duplicate INTEGER NOT NULL DEFAULT 0,
                booking_date TEXT NOT NULL
            );
            CREATE TABLE ledger_importrow (
                id INTEGER PRIMARY KEY, status TEXT NOT NULL, kind TEXT NOT NULL,
                amount TEXT NOT NULL, possible_duplicate INTEGER NOT NULL DEFAULT 0, batch_id INTEGER
            );
            CREATE TABLE ledger_importbatch (
                id INTEGER PRIMARY KEY, status TEXT NOT NULL, created_at TEXT
            );
            CREATE TABLE ledger_transactionallocation (
                id INTEGER PRIMARY KEY, transaction_id INTEGER NOT NULL, category_id INTEGER
            );
            CREATE TABLE ledger_transaction (
                id INTEGER PRIMARY KEY, archived INTEGER NOT NULL, kind TEXT NOT NULL,
                created_at TEXT NOT NULL, date TEXT NOT NULL, transfer_group TEXT, category_id INTEGER
            );
            CREATE TABLE ledger_savingsobjective (id INTEGER PRIMARY KEY);
            CREATE TABLE ledger_recurringrule (
                id INTEGER PRIMARY KEY, active INTEGER NOT NULL, end_date TEXT, category_id INTEGER
            );",
        )
        .unwrap();
    connection
}

fn api_timestamp(value: &str) -> String {
    format!("{}+02:00", value.replace(' ', "T").replace("T08:", "T10:"))
}

fn snapshot(month: &str, income: i64) -> DashboardSnapshotPayload {
    DashboardSnapshotPayload {
        month: month.into(),
        metrics: json!({"income": income}),
        review: json!({"has_pending_review": false}),
        accounts: vec![],
        budget_items: vec![],
        dashboard: json!({"priority_tasks": []}),
    }
}

#[test]
fn get_is_read_only_and_returns_complete_default_widget_order() {
    let connection = database();
    let preferences = get_preferences(&connection, Some(7), api_timestamp).unwrap();

    assert_eq!(preferences, DashboardPreferences::default());
    assert_eq!(
        connection
            .query_row(
                "SELECT COUNT(*) FROM ledger_dashboardpreferences",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
}

#[test]
fn update_validates_deduplicates_and_scopes_user_preferences() {
    let mut connection = database();
    let now_db = "2026-09-10 08:00:00";
    let now_api = "2026-09-10T10:00:00+02:00";
    let updated = update_preferences(
        &mut connection,
        Some(7),
        &json!({
            "widget_order": ["activation", "balance", "activation"],
            "hidden_widgets": ["activation", "unknown", "balance", "activation"],
            "density": "compact",
            "content_mode": "review"
        }),
        now_db,
        now_api,
        api_timestamp,
    )
    .unwrap();

    assert_eq!(
        updated.widget_order,
        [
            "activation",
            "balance",
            "actions",
            "priority",
            "bank_health",
            "savings",
            "safe_spend",
            "budget_risk",
            "recurring_next",
            "refunds",
            "subscriptions",
            "accounts",
            "category_rise",
            "recent"
        ]
    );
    assert_eq!(updated.hidden_widgets, ["activation", "activation"]);
    assert_eq!(updated.density, "compact");
    assert_eq!(updated.content_mode, "review");
    assert_eq!(updated.last_snapshot_month, "");
    assert_eq!(updated.created_at, now_api);
    assert_eq!(updated.updated_at, now_api);

    assert_eq!(
        get_preferences(&connection, Some(7), api_timestamp).unwrap(),
        updated
    );
    assert_eq!(
        get_preferences(&connection, Some(8), api_timestamp).unwrap(),
        DashboardPreferences::default()
    );
    assert_eq!(
        get_preferences(&connection, None, api_timestamp).unwrap(),
        DashboardPreferences::default()
    );
}

#[test]
fn invalid_update_does_not_create_or_change_preferences() {
    let mut connection = database();
    let invalid = update_preferences(
        &mut connection,
        Some(2),
        &json!({"widget_order": ["balance", "not-a-widget"]}),
        "2026-09-10 08:00:00",
        "2026-09-10T10:00:00+02:00",
        api_timestamp,
    );

    assert!(
        matches!(invalid, Err(DashboardError::Invalid(message)) if message == "Orden de widgets no válido.")
    );
    assert_eq!(
        connection
            .query_row(
                "SELECT COUNT(*) FROM ledger_dashboardpreferences",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
}

#[test]
fn reset_restores_defaults_and_keeps_last_snapshot_month() {
    let mut connection = database();
    update_preferences(
        &mut connection,
        Some(4),
        &json!({"widget_order": ["activation"], "hidden_widgets": ["recent"], "density": "compact"}),
        "2026-09-01 08:00:00",
        "2026-09-01T10:00:00+02:00",
        api_timestamp,
    )
    .unwrap();
    save_snapshot(
        &mut connection,
        Some(4),
        "2026-09",
        &snapshot("2026-09", 100),
        "2026-09-01 08:01:00",
        "2026-09-01T10:01:00+02:00",
    )
    .unwrap();

    let reset = reset_preferences(
        &mut connection,
        Some(4),
        "2026-09-01 08:02:00",
        "2026-09-01T10:02:00+02:00",
        api_timestamp,
    )
    .unwrap();

    assert_eq!(
        reset.widget_order,
        DashboardPreferences::default().widget_order
    );
    assert!(reset.hidden_widgets.is_empty());
    assert_eq!(reset.density, "normal");
    assert_eq!(reset.content_mode, "full");
    assert_eq!(reset.last_snapshot_month, "2026-09");
}

#[test]
fn anonymous_preferences_persist_in_the_null_user_scope_and_are_the_user_fallback() {
    let mut connection = database();
    let anonymous = update_preferences(
        &mut connection,
        None,
        &json!({"density": "compact"}),
        "2026-09-10 08:00:00",
        "2026-09-10T10:00:00+02:00",
        api_timestamp,
    )
    .unwrap();
    let authenticated_without_row = get_preferences(&connection, Some(99), api_timestamp).unwrap();

    assert_eq!(anonymous.density, "compact");
    assert_eq!(authenticated_without_row, anonymous);
    assert_eq!(
        connection
            .query_row(
                "SELECT user_id FROM ledger_dashboardpreferences LIMIT 1",
                [],
                |row| row.get::<_, Option<i64>>(0)
            )
            .unwrap(),
        None
    );
}

#[test]
fn no_change_put_still_updates_timestamp_without_changing_preference_values() {
    let mut connection = database();
    let initial = update_preferences(
        &mut connection,
        Some(7),
        &json!({"density": "compact"}),
        "2026-09-10 08:00:00",
        "2026-09-10T10:00:00+02:00",
        api_timestamp,
    )
    .unwrap();
    let next = update_preferences(
        &mut connection,
        Some(7),
        &json!({"density": "compact"}),
        "2026-09-10 08:01:00",
        "2026-09-10T10:01:00+02:00",
        api_timestamp,
    )
    .unwrap();

    assert_eq!(next.density, initial.density);
    assert_eq!(next.widget_order, initial.widget_order);
    assert_eq!(next.created_at, initial.created_at);
    assert_ne!(next.updated_at, initial.updated_at);
    assert_eq!(
        get_preferences(&connection, Some(7), api_timestamp).unwrap(),
        next
    );
}

#[test]
fn review_activation_and_queue_are_derived_from_current_sqlite_rows() {
    let connection = database();
    connection
        .execute_batch(
            "INSERT INTO ledger_account (id, active, created_at) VALUES
                (1, 1, '2026-01-01 08:00:00'),
                (2, 0, '2026-01-02 08:00:00');
             INSERT INTO ledger_bankconnection (id, status, last_synced_at, last_error) VALUES
                (1, 'authorized', '2026-09-09 07:00:00', ''),
                (2, 'needs_reconnect', NULL, 'error');
             INSERT INTO ledger_bankaccount (connection_id, account_id) VALUES (1, 1), (2, 2);
             INSERT INTO ledger_banktransaction (status, kind, amount, possible_duplicate, booking_date) VALUES
                ('pending', 'expense', '12.30', 1, '2026-09-10'),
                ('pending', 'income', '3.40', 0, '2026-09-10'),
                ('imported', 'expense', '7.00', 0, '2026-09-08');
             INSERT INTO ledger_importrow (status, kind, amount, possible_duplicate) VALUES
                ('pending', 'expense', '2.10', 1), ('pending', 'income', '10.00', 0);
             INSERT INTO ledger_importbatch (status) VALUES ('review');
             INSERT INTO ledger_transaction (archived, kind, created_at, date, transfer_group, category_id) VALUES
                (0, 'income', '2026-01-01 08:00:20', '2026-09-10', NULL, 1),
                (0, 'expense', '2026-02-01 08:00:20', '2026-08-10', NULL, NULL),
                (0, 'expense', '2026-03-01 08:00:20', '2026-07-10', NULL, NULL),
                (0, 'transfer_in', '2026-04-01 08:00:20', '2026-06-10', 'transfer', 1),
                (1, 'expense', '2026-05-01 08:00:20', '2026-05-10', NULL, NULL);
             INSERT INTO ledger_savingsobjective DEFAULT VALUES;
             INSERT INTO ledger_recurringrule (active, end_date, category_id) VALUES
                (1, '2026-09-09', 1), (1, NULL, 1);
             INSERT INTO ledger_transactionallocation (transaction_id, category_id) VALUES
                (2, 1), (2, 2), (3, 1), (3, NULL), (3, NULL);
             UPDATE ledger_importrow SET batch_id = 1;",
        )
        .unwrap();

    let review = review_summary(&connection, "2026-09-10 08:00:00", true, api_timestamp).unwrap();
    assert_eq!(review.bank_pending_count, 2);
    assert_eq!(review.csv_pending_count, 2);
    assert_eq!(review.bank_pending_amount, -8.9);
    assert_eq!(review.csv_pending_amount, 7.9);
    assert_eq!(review.pending_net_amount, -1.0);
    assert_eq!(review.bank_connections_active, 1);
    assert_eq!(review.bank_connections_stale, 1);
    assert_eq!(review.bank_connections_with_errors, 1);
    assert_eq!(review.bank_connections_needing_reconnect, 1);
    assert_eq!(review.bank_accounts_linked, 2);
    assert_eq!(review.pending_import_batches, 1);
    let tasks = widgets::priority_tasks(&review, false, 0, false);
    let csv = tasks.iter().find(|task| task["id"] == "csv").unwrap();
    assert_eq!(csv["count"], 2);
    assert_eq!(csv["label"], "Filas CSV pendientes");
    assert!(review.has_pending_review && review.has_banking_configured);
    assert_eq!(review.last_bank_imported_date, "2026-09-08");

    let activation = activation_summary(&connection, &review).unwrap();
    assert!(activation.has_active_account);
    assert!(activation.has_reviewed_movement);
    assert_eq!(activation.pending_review_count, 4);
    assert!(activation.has_savings_objective);
    assert_eq!(activation.distinct_activity_months, 3);
    assert!(activation.is_mature);
    assert_eq!(activation.time_to_first_reviewed_movement_seconds, Some(20));

    let tasks = review_queue(&connection, "2026-09-10").unwrap();
    let panel_review =
        review::load(&connection, "2026-09-10 08:00:00", true, api_timestamp).unwrap();
    assert_eq!(
        panel_review
            .queue_and_activation(&connection, "2026-09-10")
            .unwrap(),
        (tasks.clone(), activation)
    );
    let ids = tasks
        .iter()
        .map(|task| task.id.as_str())
        .collect::<Vec<_>>();
    assert_eq!(
        ids,
        [
            "bank:connection",
            "bank:pending",
            "csv:pending",
            "duplicates:pending",
            "transactions:uncategorized",
            "recurring:expired"
        ]
    );
    assert_eq!(tasks[0].task_type, "bank");
    assert_eq!(tasks[0].impact, 0.0);
    assert_eq!(tasks[0].detail, "1 conexión requiere atención.");
    assert_eq!(tasks[1].detail, "2 movimientos esperan confirmación.");
    assert_eq!(tasks[2].detail, "2 filas esperan confirmación.");
    assert_eq!(tasks[3].detail, "2 filas requieren una decisión.");
    assert_eq!(tasks[4].detail, "A 1 gasto le falta categoría.");
    assert_eq!(tasks[5].detail, "1 regla terminó antes de hoy.");
    assert_eq!(
        tasks
            .iter()
            .map(|task| task.href.as_str())
            .collect::<Vec<_>>(),
        [
            "/?tab=accounts#bank-connections",
            "/?tab=review&focus=bank-review",
            "/?tab=review&focus=csv-review",
            "/?tab=review&focus=bank-duplicate",
            "/?tab=transactions&kind=expense&category_family=uncategorized",
            "/?tab=planning#rules-expired",
        ]
    );
    connection
        .execute_batch(
            "UPDATE ledger_banktransaction SET possible_duplicate = 0;
             UPDATE ledger_banktransaction SET status = 'imported' WHERE kind = 'income';
             UPDATE ledger_importrow SET status = 'imported' WHERE kind = 'income';
             UPDATE ledger_recurringrule SET end_date = '2026-09-09';",
        )
        .unwrap();
    let tasks = review_queue(&connection, "2026-09-10").unwrap();
    assert_eq!(tasks[1].detail, "1 movimiento espera confirmación.");
    assert_eq!(tasks[2].detail, "1 fila espera confirmación.");
    assert_eq!(tasks[3].detail, "1 fila requiere una decisión.");
    assert_eq!(tasks[5].detail, "2 reglas terminaron antes de hoy.");
    assert_eq!(tasks[3].href, "/?tab=review&focus=csv-review&batch=1");
}

#[test]
fn empty_review_activation_and_queue_have_no_synthetic_activity() {
    let connection = database();
    let review = review_summary(&connection, "2026-09-10 08:00:00", false, api_timestamp).unwrap();
    let activation = activation_summary(&connection, &review).unwrap();

    assert_eq!(review.total_pending_count, 0);
    assert_eq!(review.pending_net_amount, 0.0);
    assert!(!review.has_banking_configured);
    assert!(review.last_bank_sync_at.is_empty());
    assert!(!activation.has_active_account);
    assert!(!activation.has_reviewed_movement);
    assert_eq!(activation.distinct_activity_months, 0);
    assert!(!activation.is_mature);
    assert_eq!(activation.time_to_first_reviewed_movement_seconds, None);
    assert!(review_queue(&connection, "2026-09-10").unwrap().is_empty());
}

#[test]
fn snapshot_persists_replaces_and_isolated_by_user_and_month() {
    let mut connection = database();
    let first = save_snapshot(
        &mut connection,
        Some(5),
        "2026-09",
        &snapshot("2026-09", 12345),
        "2026-09-10 08:00:00",
        "2026-09-10T10:00:00+02:00",
    )
    .unwrap();
    assert!(!first.replaced);
    assert_eq!(first.snapshot.payload["metrics"]["income"], 12345);
    assert_eq!(
        get_snapshot(&connection, Some(6), "2026-09", api_timestamp).unwrap(),
        None
    );

    let second = save_snapshot(
        &mut connection,
        Some(5),
        "2026-09",
        &snapshot("2026-09", 54321),
        "2026-09-10 08:01:00",
        "2026-09-10T10:01:00+02:00",
    )
    .unwrap();
    assert!(second.replaced);
    assert_eq!(
        get_snapshot(&connection, Some(5), "2026-09", api_timestamp).unwrap(),
        Some(second.snapshot)
    );
    assert_eq!(
        get_preferences(&connection, Some(5), api_timestamp)
            .unwrap()
            .last_snapshot_month,
        "2026-09"
    );
    assert_eq!(
        get_snapshot(&connection, Some(5), "2026-08", api_timestamp).unwrap(),
        None
    );
}

#[test]
fn snapshot_rejects_invalid_month_and_mismatched_payload_month() {
    let mut connection = database();
    let payload = snapshot("2026-09", 1);
    assert!(matches!(
        get_snapshot(&connection, Some(1), "2026-13", api_timestamp),
        Err(DashboardError::Invalid(_))
    ));
    assert!(matches!(
        save_snapshot(
            &mut connection,
            Some(1),
            "2026-10",
            &payload,
            "2026-10-01 00:00:00",
            "2026-10-01T02:00:00+02:00"
        ),
        Err(DashboardError::Invalid(_))
    ));
}

#[test]
fn preference_owner_is_resolved_once_and_a_late_failure_preserves_the_snapshot() {
    let mut db = database();
    let now = "2026-09-10 08:00:00";
    update_preferences(
        &mut db,
        Some(3),
        &json!({"density":"compact"}),
        now,
        now,
        api_timestamp,
    )
    .unwrap();
    update_preferences(
        &mut db,
        None,
        &json!({"content_mode":"balance"}),
        now,
        now,
        api_timestamp,
    )
    .unwrap();
    assert_eq!(
        get_preferences(&db, Some(3), api_timestamp)
            .unwrap()
            .density,
        "compact"
    );
    assert_eq!(
        get_preferences(&db, Some(8), api_timestamp)
            .unwrap()
            .content_mode,
        "balance"
    );
    save_snapshot(
        &mut db,
        Some(8),
        "2026-09",
        &snapshot("2026-09", 11),
        now,
        now,
    )
    .unwrap();
    for other in [None, Some(3), Some(9)] {
        assert_eq!(
            get_snapshot(&db, other, "2026-09", api_timestamp).unwrap(),
            None
        );
        assert_eq!(
            get_preferences(&db, other, api_timestamp)
                .unwrap()
                .last_snapshot_month,
            ""
        );
    }
    let private = get_preferences(&db, Some(8), api_timestamp).unwrap();
    assert_eq!(private.content_mode, "balance");
    assert_eq!(private.last_snapshot_month, "2026-09");
    assert_eq!(
        get_snapshot(&db, Some(8), "2026-09", api_timestamp)
            .unwrap()
            .unwrap()
            .payload["metrics"]["income"],
        11
    );
    db.execute_batch(
        "CREATE TRIGGER reject_pointer BEFORE UPDATE OF last_snapshot_month ON ledger_dashboardpreferences
         BEGIN SELECT RAISE(ABORT, 'late failure'); END;"
    ).unwrap();
    let result = save_snapshot(
        &mut db,
        Some(3),
        "2026-10",
        &snapshot("2026-10", 12),
        now,
        now,
    );
    assert!(matches!(result, Err(DashboardError::Database(_))));
    assert!(db.is_autocommit());
    assert_eq!(
        get_snapshot(&db, Some(3), "2026-10", api_timestamp)
            .unwrap()
            .unwrap()
            .payload["metrics"]["income"],
        12
    );
    assert_eq!(
        get_preferences(&db, Some(3), api_timestamp)
            .unwrap()
            .last_snapshot_month,
        ""
    );
}

#[test]
fn authenticated_writes_leave_imported_preferences_and_anonymous_snapshots_intact() {
    let mut db = database();
    let now = "2026-09-10 08:00:00";
    let api = api_timestamp(now);
    let month = "2026-09";
    save_snapshot(&mut db, None, month, &snapshot(month, 1), now, &api).unwrap();
    let user = Some(8);
    assert_eq!(
        get_preferences(&db, None, api_timestamp)
            .unwrap()
            .last_snapshot_month,
        month
    );
    assert_eq!(
        get_preferences(&db, user, api_timestamp)
            .unwrap()
            .last_snapshot_month,
        ""
    );
    let private = update_preferences(
        &mut db,
        user,
        &json!({"density":"compact"}),
        now,
        &api,
        api_timestamp,
    )
    .unwrap();
    assert_eq!(private.last_snapshot_month, "");
    assert_eq!(
        get_preferences(&db, user, api_timestamp)
            .unwrap()
            .last_snapshot_month,
        ""
    );
    assert!(
        get_snapshot(&db, user, month, api_timestamp)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        get_preferences(&db, None, api_timestamp).unwrap().density,
        "normal"
    );
    let saved = save_snapshot(&mut db, user, month, &snapshot(month, 2), now, &api).unwrap();
    assert!(!saved.replaced);
    assert_eq!(
        get_snapshot(&db, user, month, api_timestamp).unwrap(),
        Some(saved.snapshot)
    );
    assert_eq!(
        get_snapshot(&db, None, month, api_timestamp)
            .unwrap()
            .unwrap()
            .payload["metrics"]["income"],
        1
    );
}

#[test]
fn skipped_writes_report_errors_and_only_late_pointer_failure_keeps_the_capture() {
    fn assert_skipped<T>(result: Result<T, DashboardError>) {
        assert!(matches!(
            result,
            Err(DashboardError::Database(
                rusqlite::Error::StatementChangedRows(0)
            ))
        ));
    }
    let mut db = database();
    let now = "2026-09-10 08:00:00";
    let month = "2026-09";
    let save = |db: &mut Connection, income| {
        save_snapshot(
            db,
            Some(8),
            month,
            &snapshot(month, income),
            now,
            &api_timestamp(now),
        )
    };
    db.execute_batch(
        "CREATE TRIGGER skip_preferences BEFORE UPDATE OF density ON ledger_dashboardpreferences
             BEGIN SELECT RAISE(IGNORE); END;
         CREATE TRIGGER skip_insert BEFORE INSERT ON ledger_monthlydashboardsnapshot
             BEGIN SELECT RAISE(IGNORE); END;
         CREATE TRIGGER skip_update BEFORE UPDATE OF payload ON ledger_monthlydashboardsnapshot
             BEGIN SELECT RAISE(IGNORE); END;
         CREATE TRIGGER skip_pointer BEFORE UPDATE OF last_snapshot_month ON ledger_dashboardpreferences
             BEGIN SELECT RAISE(IGNORE); END;"
    ).unwrap();
    let update = update_preferences(
        &mut db,
        Some(8),
        &json!({"density":"compact"}),
        now,
        &api_timestamp(now),
        api_timestamp,
    );
    assert_skipped(update);
    assert_skipped(save(&mut db, 1));
    assert_eq!(
        get_snapshot(&db, Some(8), month, api_timestamp).unwrap(),
        None
    );
    assert_eq!(
        get_preferences(&db, Some(8), api_timestamp).unwrap(),
        DashboardPreferences::default()
    );
    db.execute_batch("DROP TRIGGER skip_insert;").unwrap();
    assert_skipped(save(&mut db, 2));
    db.execute_batch("DROP TRIGGER skip_pointer;").unwrap();
    assert_skipped(save(&mut db, 3));
    assert_eq!(
        get_snapshot(&db, Some(8), month, api_timestamp)
            .unwrap()
            .unwrap()
            .payload["metrics"]["income"],
        2
    );
    assert_eq!(
        get_preferences(&db, Some(8), api_timestamp)
            .unwrap()
            .last_snapshot_month,
        ""
    );
}

#[test]
fn invalid_preference_fields_preserve_the_entire_previous_patch() {
    let mut db = database();
    let now = "2026-09-10 08:00:00";
    save_snapshot(
        &mut db,
        Some(1),
        "2026-08",
        &snapshot("2026-08", 1),
        now,
        &api_timestamp(now),
    )
    .unwrap();
    let before = update_preferences(
        &mut db,
        Some(1),
        &json!({
            "density":"compact","content_mode":"review",
            "widget_order":["accounts","balance"],"hidden_widgets":["actions"]
        }),
        now,
        &api_timestamp(now),
        api_timestamp,
    )
    .unwrap();
    for patch in [
        json!({"density":"normal","hidden_widgets":[true]}),
        json!({"widget_order":["balance"],"density":"small"}),
        json!({"hidden_widgets":[],"content_mode":null}),
        json!({"widget_order":"accounts"}),
        json!([]),
    ] {
        let result = update_preferences(
            &mut db,
            Some(1),
            &patch,
            "2026-09-10 08:01:00",
            &api_timestamp("2026-09-10 08:01:00"),
            api_timestamp,
        );
        assert!(matches!(result, Err(DashboardError::Invalid(_))), "{patch}");
        let after = get_preferences(&db, Some(1), api_timestamp).unwrap();
        assert_eq!(after, before, "{patch}");
    }
}

#[test]
fn staleness_uses_the_exact_23_hour_boundary_and_activation_keeps_microseconds() {
    let db = database();
    db.execute_batch(
        "INSERT INTO ledger_account (id, active, created_at) VALUES (1,1,'2026-01-01 10:00:00.999999');
         INSERT INTO ledger_transaction (archived,kind,created_at,date) VALUES
           (0,'expense','2026-01-01 10:00:02.000000','2026-01-01');
         INSERT INTO ledger_bankconnection (id,status,last_synced_at,last_error) VALUES
           (1,'authorized','2026-09-09 09:00:00.500000',''),
           (2,'authorized','2026-09-09 09:00:00.500001',''),
           (3,'authorized','2026-09-10 08:00:00.500001',''),
           (4,'authorized','2026-09-10 08:00:00.500000',''),
           (5,'authorized',NULL,'');
         INSERT INTO ledger_bankaccount(connection_id,account_id) VALUES (1,1),(1,1),(2,1),(3,1),(4,1),(5,1);"
    ).unwrap();
    let summary =
        review_summary(&db, "2026-09-10 08:00:00.500000", false, format_timestamp).unwrap();
    assert_eq!(summary.bank_connections_active, 5);
    assert_eq!(summary.bank_connections_stale, 3);
    assert_eq!(
        summary.last_bank_sync_at,
        "2026-09-10T10:00:00.500001+02:00"
    );
    let activation = activation_summary(&db, &summary).unwrap();
    assert_eq!(activation.time_to_first_reviewed_movement_seconds, Some(1));
    db.execute("DELETE FROM ledger_bankaccount WHERE connection_id=4", [])
        .unwrap();
    let without_now =
        review_summary(&db, "2026-09-10 08:00:00.500000", false, format_timestamp).unwrap();
    assert_eq!(without_now.bank_connections_active, 4);
    assert_eq!(without_now.bank_connections_stale, 3);
}

#[test]
fn review_json_preserves_cents_beyond_the_exact_integer_range_of_floats() {
    let db = database();
    db.execute_batch(
        "INSERT INTO ledger_importrow (status,kind,amount) VALUES
           ('pending','income','90071992547409.93'), ('pending','expense','0.02');
         INSERT INTO ledger_banktransaction(status,kind,amount,booking_date)
           VALUES ('pending','expense','90071992547409.90','2026-01-01');",
    )
    .unwrap();
    let review = review::load(&db, "2026-01-01 08:00:00", false, format_timestamp).unwrap();
    let body = review.api_json().unwrap();
    assert_eq!(body["csv_pending_amount"].to_string(), "90071992547409.91");
    assert_eq!(body["bank_pending_amount"].to_string(), "-90071992547409.9");
    assert_eq!(body["pending_net_amount"].to_string(), "0.01");
    db.execute_batch("UPDATE ledger_importrow SET amount='0.001' WHERE id=1;")
        .unwrap();
    assert_eq!(review_queue(&db, "2026-01-01").unwrap().len(), 2);
    assert!(matches!(
        review_summary(&db, "2026-01-01 08:00:00", false, format_timestamp),
        Err(DashboardError::InvalidStoredMoney)
    ));
}
