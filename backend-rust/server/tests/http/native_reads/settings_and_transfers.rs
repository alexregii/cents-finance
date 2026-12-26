//! Financial writes on a migrated database, including ignored and amended rows.
use super::{json, submit, with_ledger};

#[test]
fn transfer_form_validates_each_field_and_returns_incoming_before_outgoing() {
    with_ledger(|server, db| {
        let post = |data| submit(server, "POST", "/api/transfers/", &data);
        for invalid in [
            json!("01"),
            json!("+1"),
            json!(1.5),
            json!(false),
            json!([]),
        ] {
            let response = post(json!({"source_account":invalid}));
            assert_eq!(response.status, 400);
            assert_eq!(
                response.json(),
                json!({"ok":false,"error":"Identificador no válido."})
            );
        }
        let fields = post(
            json!({"date":"2026-02-29","amount":"0.001","description":"  ","source_account":2}),
        );
        assert_eq!(fields.status, 400);
        let errors = fields.json()["errors"].clone();
        assert_eq!(errors.as_object().unwrap().len(), 5);
        for field in [
            "date",
            "amount",
            "description",
            "source_account",
            "target_account",
        ] {
            assert!(!errors[field].as_array().unwrap().is_empty(), "{field}");
        }
        assert_eq!(errors["target_account"].as_array().unwrap().len(), 2);
        let data = json!({"date":"2026-05-04","amount":"5.01","description":"  Renta  ",
                      "source_account":"1","target_account":"2","notes":true});
        assert_eq!(post(data.clone()).status, 400);
        db.execute("UPDATE ledger_account SET active=1 WHERE id=2", [])
            .unwrap();
        let response = post(data);
        assert_eq!(response.status, 201);
        let rows = response.json()["transactions"].clone();
        assert_eq!(rows.as_array().unwrap().len(), 2);
        for (index, kind) in ["transfer_in", "transfer_out"].into_iter().enumerate() {
            assert_eq!(rows[index]["kind"], kind);
            assert_eq!(rows[index]["is_transfer"], true);
            assert_eq!(rows[index]["notes"], "True");
            assert_eq!(rows[index]["amount"], json!(5.01));
            assert_eq!(rows[index]["description"], "Renta");
        }
        let ids = super::ids(&rows);
        assert_ne!(ids[0], ids[1]);
        let linked: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM ledger_transaction
             WHERE id IN (?1,?2) AND transfer_group <> ''
             GROUP BY transfer_group HAVING count(*)=2)",
                [ids[0], ids[1]],
                |row| row.get(0),
            )
            .unwrap();
        assert!(linked);
    });
}

#[test]
fn no_transfer_can_commit_a_partially_written_or_repriced_pair() {
    with_ledger(|server, db| {
        db.execute("UPDATE ledger_account SET active=1 WHERE id=2", [])
            .unwrap();
        let data = json!({"date":"2026-05-04","amount":"5.01","description":"Renta",
                        "source_account":1,"target_account":2});
        for trigger in [
            "BEFORE INSERT ON ledger_transaction WHEN NEW.kind='transfer_in'
                BEGIN SELECT RAISE(IGNORE); END",
            "AFTER INSERT ON ledger_transaction WHEN NEW.kind='transfer_in'
                BEGIN UPDATE ledger_transaction SET amount=5.06 WHERE transfer_group=NEW.transfer_group; END",
            "AFTER INSERT ON ledger_transaction WHEN NEW.kind='transfer_in'
                BEGIN UPDATE ledger_transaction SET date='2026-06-01' WHERE id=NEW.id; END",
            "AFTER INSERT ON ledger_transaction WHEN NEW.kind='transfer_in'
                BEGIN UPDATE ledger_transaction SET source='csv' WHERE id=NEW.id; END",
            "AFTER INSERT ON ledger_transaction WHEN NEW.kind='transfer_in'
                BEGIN UPDATE ledger_transaction SET refund_for_id=NEW.id WHERE id=NEW.id; END",
            "AFTER INSERT ON ledger_transaction WHEN NEW.kind='transfer_in'
                BEGIN INSERT INTO ledger_transaction
                (kind,amount,account_id,date,description,notes,fingerprint,transfer_group,source,
                 archived,allocation_revision,created_at,updated_at)
                VALUES ('transfer_out',5.01,1,NEW.date,'Otra','','third',NEW.transfer_group,'manual',
                        0,0,NEW.created_at,NEW.updated_at); END"
        ]{
            db.execute_batch(&format!("CREATE TRIGGER alter_transfer {trigger};")).unwrap();
            let response=submit(server,"POST","/api/transfers/",&data);
            assert_eq!(response.status,500,"{trigger}");
            assert!(response.header("Content-Type").unwrap().starts_with("text/html"));
            assert_eq!(db.query_row("SELECT COUNT(*) FROM ledger_transaction",[],|row|row.get::<_,i64>(0)).unwrap(),0);
            db.execute_batch("DROP TRIGGER alter_transfer;").unwrap();
        }
    })
}

#[test]
fn automation_preferences_normalize_once_and_leave_the_caller_unchanged_on_failure() {
    use backend_rust::automation::AutomationSettings;
    with_ledger(|_, db| {
        let tx = db.unchecked_transaction().unwrap();
        let mut settings = AutomationSettings::load(&tx).unwrap();
        settings.confidence_threshold = 0.5314;
        settings.save(&tx).unwrap();
        assert_eq!(settings.confidence_threshold, 0.531);
        let mut before = AutomationSettings::load(&tx).unwrap();
        assert!(settings == before);
        settings.confidence_threshold = 0.6124;
        before.confidence_threshold = 0.6124;
        tx.execute_batch(
            "CREATE TRIGGER ignore_save BEFORE UPDATE ON ledger_automationsettings
             BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
        assert!(settings.save(&tx).is_err());
        assert!(settings == before);
        assert_eq!(
            AutomationSettings::load(&tx).unwrap().confidence_threshold,
            0.531
        );
        tx.rollback().unwrap();
    });
}

#[test]
fn automation_preferences_reflect_a_real_write_or_roll_back() {
    with_ledger(|server, db| {
        let save = |threshold: &str| {
            submit(
                server,
                "PUT",
                "/api/settings/automation/",
                &json!({"llm_enabled":true,"auto_apply_enabled":true,"confidence_threshold":threshold}),
            )
        };
        let first = save("0.531");
        assert_eq!(first.status, 200);
        let settings = first.json()["automation"].clone();
        assert_eq!(settings["auto_apply_effective"], false);
        for trigger in [
            "BEFORE UPDATE ON ledger_automationsettings BEGIN SELECT RAISE(IGNORE); END",
            "AFTER UPDATE ON ledger_automationsettings BEGIN UPDATE ledger_automationsettings SET confidence_threshold=0.1; END",
        ] {
            db.execute_batch(&format!("CREATE TRIGGER alter_settings {trigger};"))
                .unwrap();
            let response = save("0.612");
            assert_eq!(response.status, 500, "{trigger}");
            let actual = super::get(server, "/api/settings/automation/", 200);
            assert_eq!(actual["automation"], settings);
            db.execute_batch("DROP TRIGGER alter_settings;").unwrap();
        }
        let zero = save("-0.0");
        assert_eq!(zero.status, 200);
        let persisted = super::get(server, "/api/settings/automation/", 200);
        assert_eq!(
            zero.json()["automation"].to_string(),
            persisted["automation"].to_string()
        );
        let updated = save("0.612");
        assert_eq!(updated.status, 200);
        assert_eq!(
            updated.json()["automation"]["confidence_threshold"],
            json!(0.612)
        );
    });
}
