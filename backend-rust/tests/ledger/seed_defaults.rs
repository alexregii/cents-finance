use crate::native;

use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};

fn rust_process(base: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_backend-rust"));
    command
        .arg("seed_defaults")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .current_dir(base)
        .env("APP_BASE_DIR", base)
        .env("DATABASE_PATH", base.join("data/db.sqlite3"))
        .env_remove("SQLITE_JOURNAL_MODE")
        .env_remove("SQLITE_SYNCHRONOUS");
    command
}

#[test]
fn maintenance_help_lists_restore_and_seed_commands() {
    let help = |args: &[&str]| {
        let output = Command::new(env!("CARGO_BIN_EXE_backend-rust"))
            .args(args)
            .arg("--help")
            .output()
            .unwrap();
        assert!(output.status.success());
        String::from_utf8(output.stdout).unwrap()
    };
    let commands = help(&[]);
    for name in ["verify_restore_database", "seed_defaults"] {
        assert!(commands.contains(name));
        assert!(help(&[name]).contains(name));
    }
}

#[test]
fn seeding_twice_only_invalidates_aggregates_for_new_categories() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    fs::create_dir_all(base.join("data/media")).unwrap();
    let path = base.join("data/db.sqlite3");
    let db = native::copy_to_file(&native::database(), &path);
    native::aggregate(&db, "2025-01-01", "analytics", false, 7);
    drop(db);
    let run = || {
        let output = rust_process(base).output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let db = rusqlite::Connection::open(&path).unwrap();
        let counts: (i64, i64, i64) = db
            .query_row(
                "SELECT (SELECT COUNT(*) FROM ledger_category),
                    (SELECT COUNT(*) FROM ledger_importprofile),
                    (SELECT COUNT(*) FROM ledger_savingsgoal)",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert!(counts.0 > 0);
        assert_eq!((counts.1, counts.2), (1, 1));
        assert_eq!(
            native::aggregate_state(&db),
            [("2025-01-01".into(), "analytics".into(), true, 7 + counts.0)]
        );
        counts
    };
    let first = run();
    assert_eq!(run(), first);
}
