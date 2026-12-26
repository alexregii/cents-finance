use super::ledger;
use backend_rust::planning;
use serde_json::json;

#[test]
fn savings_goal_reads_utc_and_offset_timestamps_at_django_precision() {
    let (_dir, db) = ledger();
    db.execute(
        "INSERT INTO ledger_savingsgoal(percentage,minimum,active,updated_at)
         VALUES (20,5,1,'2026-07-15 10:20:30.123000')",
        [],
    )
    .unwrap();
    for (raw, expected) in [
        (
            "2026-07-15 10:20:30.123000",
            "2026-07-15T12:20:30.123000+02:00",
        ),
        (
            "2026-07-15T10:20:30.123000Z",
            "2026-07-15T12:20:30.123000+02:00",
        ),
        ("2026-01-15T20:20:30+04:00", "2026-01-15T17:20:30+01:00"),
        ("invalid", ""),
    ] {
        db.execute("UPDATE ledger_savingsgoal SET updated_at=?1", [raw])
            .unwrap();
        let response = planning::savings_goal::get(&db).unwrap();
        assert_eq!(response["goal"]["updated_at"], expected, "{raw}");
    }
}

#[test]
fn savings_goals_keep_percentage_precision_separate_from_money() {
    let (_dir, mut db) = ledger();
    for (input, percentage_error, minimum_error) in [
        (
            json!("1000.000"),
            "Asegúrese de que no haya más de 5 dígitos en total.",
            "Asegúrese de que no haya más de 2 dígitos decimales.",
        ),
        (
            json!("1000"),
            "Asegúrese de que no haya más de 3 dígitos antes del punto decimal.",
            "",
        ),
        (
            json!("999.00"),
            "Asegúrese de que este valor es menor o igual a 100.",
            "",
        ),
        (
            json!("-0.01"),
            "Asegúrese de que este valor es mayor o igual a 0.",
            "Asegúrese de que este valor es mayor o igual a 0.",
        ),
        (json!(" "), "Introduzca un número.", "Introduzca un número."),
        (
            json!([]),
            "Este campo es obligatorio.",
            "Este campo es obligatorio.",
        ),
    ] {
        let fields = json!({"percentage":input,"minimum":input,"active":true});
        let Err(planning::Problem::Fields(errors)) =
            planning::savings_goal::update(&mut db, &fields)
        else {
            panic!("expected invalid {input}");
        };
        assert_eq!(errors["percentage"], json!([percentage_error]));
        if minimum_error.is_empty() {
            assert!(!errors.contains_key("minimum"));
        } else {
            assert_eq!(errors["minimum"], json!([minimum_error]));
        }
    }
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM ledger_savingsgoal", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    let response = planning::savings_goal::update(
        &mut db,
        &json!({
            "percentage":"1_0.20","minimum":"1e-2","active":true,
        }),
    )
    .unwrap();
    assert_eq!(response["goal"]["percentage"], 10.20);
    assert_eq!(response["goal"]["minimum"], 0.01);
    let saved = planning::savings_goal::get(&db).unwrap();
    assert_eq!(saved["goal"]["percentage"], 10.20);
    assert_eq!(saved["goal"]["minimum"], 0.01);
}

#[test]
fn ignored_savings_goal_writes_leave_the_previous_values_intact() {
    let (_dir, mut db) = ledger();
    let fields = json!({"percentage":"35.50","minimum":"2.75","active":true});
    for operation in ["INSERT", "UPDATE OF percentage"] {
        let before = planning::savings_goal::get(&db).unwrap();
        db.execute_batch(&format!(
            "CREATE TEMP TRIGGER skip_goal BEFORE {operation} ON ledger_savingsgoal
             BEGIN SELECT RAISE(IGNORE); END;"
        ))
        .unwrap();
        assert!(
            matches!(
                planning::savings_goal::update(&mut db, &fields),
                Err(planning::Problem::Storage(
                    rusqlite::Error::StatementChangedRows(0)
                ))
            ),
            "{operation}"
        );
        assert!(db.is_autocommit());
        assert_eq!(
            planning::savings_goal::get(&db).unwrap(),
            before,
            "{operation}"
        );
        db.execute_batch("DROP TRIGGER skip_goal").unwrap();
        if operation == "INSERT" {
            let initial = json!({"percentage":"10.20","minimum":"0.01","active":true});
            planning::savings_goal::update(&mut db, &initial).unwrap();
        }
    }
}
