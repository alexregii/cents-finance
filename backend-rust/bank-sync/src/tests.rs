use super::*;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Barrier,
    thread,
    time::Duration,
};

const NOW: &str = "2026-12-09 12:00:00.000000";

fn schema(db: &Connection) {
    db.execute_batch("PRAGMA foreign_keys = ON;
        CREATE TABLE ledger_account(id INTEGER PRIMARY KEY AUTOINCREMENT, active bool NOT NULL DEFAULT 1);
        CREATE TABLE ledger_bankconnection(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id varchar(120) NOT NULL UNIQUE, status varchar(20) NOT NULL DEFAULT 'authorized', sync_status varchar(12) NOT NULL DEFAULT 'idle', sync_started_at datetime, last_synced_at datetime, last_error varchar(240) NOT NULL DEFAULT '');
        CREATE TABLE ledger_bankaccount(id INTEGER PRIMARY KEY AUTOINCREMENT, connection_id bigint NOT NULL REFERENCES ledger_bankconnection(id) ON DELETE CASCADE, account_id bigint NOT NULL REFERENCES ledger_account(id) ON DELETE RESTRICT);
        CREATE TABLE ledger_banksyncrun(id INTEGER PRIMARY KEY AUTOINCREMENT, connection_id bigint REFERENCES ledger_bankconnection(id) ON DELETE SET NULL, status varchar(12) NOT NULL DEFAULT 'running', imported_count integer NOT NULL DEFAULT 0, pending_count integer NOT NULL DEFAULT 0, error varchar(240) NOT NULL DEFAULT '', started_at datetime NOT NULL, finished_at datetime);
        CREATE UNIQUE INDEX unique_active_bank_sync_connection ON ledger_banksyncrun(connection_id) WHERE status IN ('queued', 'running');") .unwrap();
}

fn memory_db() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    schema(&db);
    db
}

#[test]
fn configure_preserves_delete_journal_and_enables_full_sync_and_foreign_keys() {
    let path = db_path();
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode=DELETE; PRAGMA synchronous=OFF; PRAGMA foreign_keys=OFF;",
    )
    .unwrap();
    configure_connection(&db, DEFAULT_BUSY_TIMEOUT).unwrap();
    assert_eq!(
        db.query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "delete"
    );
    assert_eq!(
        db.query_row("PRAGMA synchronous", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        2
    );
    assert!(
        db.query_row("PRAGMA foreign_keys", [], |r| r.get::<_, bool>(0))
            .unwrap()
    );
    drop(db);
    fs::remove_file(path).unwrap();
}

fn connection(db: &Connection, status: &str, sync_status: &str) -> i64 {
    let session_id = format!(
        "session-{}",
        db.query_row("SELECT count(*) FROM ledger_bankconnection", [], |r| r
            .get::<_, i64>(0))
            .unwrap()
    );
    db.execute(
        "INSERT INTO ledger_bankconnection(session_id, status, sync_status) VALUES (?1, ?2, ?3)",
        params![session_id, status, sync_status],
    )
    .unwrap();
    db.last_insert_rowid()
}

#[test]
fn enqueue_is_idempotent_and_claim_and_finalize_are_atomic() {
    let mut db = memory_db();
    let id = connection(&db, "authorized", "idle");
    let queued = enqueue_connection_sync(&mut db, id, NOW).unwrap();
    let same = enqueue_connection_sync(&mut db, id, "2026-12-09 12:01:00.000000").unwrap();
    assert_eq!(queued.id, same.id);
    assert_eq!(queued.status, "queued");
    let running = claim_next_bank_sync(&mut db, "2026-12-09 12:02:00.000000")
        .unwrap()
        .unwrap();
    assert_eq!(running.id, queued.id);
    assert_eq!(running.status, "running");
    let (observed, owns_execution) =
        begin_connection_sync(&mut db, id, "2026-12-09 12:02:30.000000").unwrap();
    assert_eq!(observed, running);
    assert!(!owns_execution);
    assert!(finish_sync_success(&mut db, running.id, 3, 5, "2026-12-09 12:03:00.000000").unwrap());
    assert!(!finish_sync_success(&mut db, running.id, 3, 5, "2026-12-09 12:04:00.000000").unwrap());
    let finished = get_sync_run(&db, running.id).unwrap().unwrap();
    assert_eq!(
        (
            finished.status.as_str(),
            finished.imported_count,
            finished.pending_count
        ),
        ("completed", 3, 5)
    );
    let (sync, last_synced): (String, String) = db
        .query_row(
            "SELECT sync_status, last_synced_at FROM ledger_bankconnection WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(sync, "idle");
    assert_eq!(last_synced, "2026-12-09 12:03:00.000000");
}

#[test]
fn failed_completion_rolls_back_both_connection_and_run() {
    let mut db = memory_db();
    let id = connection(&db, "authorized", "idle");
    enqueue_connection_sync(&mut db, id, NOW).unwrap();
    let run = claim_next_bank_sync(&mut db, NOW).unwrap().unwrap();
    db.execute_batch("CREATE TRIGGER reject_completion BEFORE UPDATE ON ledger_banksyncrun WHEN NEW.status = 'completed' BEGIN SELECT RAISE(FAIL, 'injected completion error'); END;").unwrap();
    assert!(finish_sync_success(&mut db, run.id, 4, 4, NOW).is_err());
    assert_eq!(
        get_sync_run(&db, run.id).unwrap().unwrap().status,
        "running"
    );
    let (sync, last_synced): (String, Option<String>) = db
        .query_row(
            "SELECT sync_status, last_synced_at FROM ledger_bankconnection WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(sync, "syncing");
    assert_eq!(last_synced, None);
}

#[test]
fn unauthorized_connection_is_not_enqueued_and_local_failure_is_idempotent() {
    let mut db = memory_db();
    let id = connection(&db, "disconnected", "idle");
    assert!(matches!(
        enqueue_connection_sync(&mut db, id, NOW),
        Err(QueueError::Unavailable)
    ));
    assert!(claim_next_bank_sync(&mut db, NOW).unwrap().is_none());

    let id = connection(&db, "authorized", "idle");
    enqueue_connection_sync(&mut db, id, NOW).unwrap();
    let run = claim_next_bank_sync(&mut db, NOW).unwrap().unwrap();
    assert!(
        finish_sync_failure(
            &mut db,
            run.id,
            &"x".repeat(260),
            FailureDisposition::KeepAuthorized,
            NOW
        )
        .unwrap()
    );
    assert!(
        !finish_sync_failure(
            &mut db,
            run.id,
            "late response",
            FailureDisposition::NeedsReconnect,
            NOW
        )
        .unwrap()
    );
    let stored = get_sync_run(&db, run.id).unwrap().unwrap();
    assert_eq!(stored.status, "failed");
    assert_eq!(stored.error.chars().count(), 240);
    assert_eq!(get_sync_run(&db, run.id).unwrap().unwrap().id, run.id);
}

#[test]
fn disconnected_worker_cannot_finalize_and_history_remains() {
    let mut db = memory_db();
    let id = connection(&db, "authorized", "idle");
    enqueue_connection_sync(&mut db, id, NOW).unwrap();
    let run = claim_next_bank_sync(&mut db, NOW).unwrap().unwrap();
    assert_eq!(
        mark_disconnected(&mut db, id, "session-0", NOW).unwrap(),
        Some(1)
    );
    assert!(!finish_sync_success(&mut db, run.id, 9, 0, NOW).unwrap());
    assert_eq!(get_sync_run(&db, run.id).unwrap().unwrap().status, "failed");
    assert_eq!(
        db.query_row(
            "SELECT status FROM ledger_bankconnection WHERE id=?1",
            [id],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "disconnected"
    );
}

#[test]
fn stale_disconnect_confirmation_cannot_revoke_a_reconnected_session() {
    let mut db = memory_db();
    let id = connection(&db, "authorized", "idle");
    let run = enqueue_connection_sync(&mut db, id, NOW).unwrap();
    db.execute(
        "UPDATE ledger_bankconnection SET session_id = 'new-session' WHERE id = ?1",
        [id],
    )
    .unwrap();
    assert_eq!(
        mark_disconnected(&mut db, id, "session-0", NOW).unwrap(),
        None
    );
    assert_eq!(
        db.query_row(
            "SELECT status FROM ledger_bankconnection WHERE id=?1",
            [id],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "authorized"
    );
    assert_eq!(get_sync_run(&db, run.id).unwrap().unwrap().status, "queued");
}

#[test]
fn due_selection_matches_daily_account_and_latest_attempt_rules() {
    let mut db = memory_db();
    let due = connection(&db, "authorized", "idle");
    let current = connection(&db, "authorized", "idle");
    let inactive_account = connection(&db, "authorized", "idle");
    for (cid, active) in [(due, 1), (current, 1), (inactive_account, 0)] {
        db.execute("INSERT INTO ledger_account(active) VALUES (?1)", [active])
            .unwrap();
        db.execute("INSERT INTO ledger_bankaccount(connection_id, account_id) VALUES (?1, last_insert_rowid())", [cid]).unwrap();
    }
    db.execute("INSERT INTO ledger_banksyncrun(connection_id,status,started_at) VALUES (?1,'completed','2026-12-08 13:00:00.123456')", [due]).unwrap();
    db.execute("INSERT INTO ledger_banksyncrun(connection_id,status,started_at) VALUES (?1,'failed','2026-12-08 13:00:00.123457')", [current]).unwrap();
    let runs = enqueue_due_connections(
        &mut db,
        "2026-12-08 13:00:00.123456",
        "2026-12-09 12:00:00.123456",
    )
    .unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].connection_id, Some(due));
}

#[test]
fn enqueue_reports_existing_work_but_auto_sync_only_reports_new_claims() {
    let mut db = memory_db();
    let id = connection(&db, "authorized", "idle");
    db.execute("INSERT INTO ledger_account DEFAULT VALUES", [])
        .unwrap();
    db.execute(
        "INSERT INTO ledger_bankaccount(connection_id, account_id) VALUES (?1, 1)",
        [id],
    )
    .unwrap();

    // At the inclusive cutoff the same connection remains eligible.
    let queued = enqueue_due_connections(&mut db, NOW, NOW).unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(
        enqueue_due_connections(&mut db, NOW, NOW).unwrap()[0].id,
        queued[0].id
    );
    let claimed = claim_due_auto_syncs(&mut db, NOW, NOW).unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].id, queued[0].id);
    assert_eq!(claimed[0].status, "running");
    assert!(claim_due_auto_syncs(&mut db, NOW, NOW).unwrap().is_empty());
}

#[test]
fn reconcile_fails_stale_run_but_respects_grace_and_recent_worker() {
    let mut db = memory_db();
    let stale = connection(&db, "authorized", "syncing");
    db.execute(
        "UPDATE ledger_bankconnection SET sync_started_at='2026-12-09 11:40:00.000000' WHERE id=?1",
        [stale],
    )
    .unwrap();
    db.execute("INSERT INTO ledger_banksyncrun(connection_id,status,started_at) VALUES (?1,'running','2026-12-09 11:40:00.000000')", [stale]).unwrap();
    reconcile_connection_sync_state(&mut db, stale, NOW).unwrap();
    let failed: String = db
        .query_row(
            "SELECT status FROM ledger_banksyncrun WHERE connection_id=?1",
            [stale],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(failed, "failed");
    let recent = connection(&db, "authorized", "syncing");
    db.execute(
        "UPDATE ledger_bankconnection SET sync_started_at='2026-12-09 11:59:50.000000' WHERE id=?1",
        [recent],
    )
    .unwrap();
    reconcile_connection_sync_state(&mut db, recent, NOW).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT sync_status FROM ledger_bankconnection WHERE id=?1",
            [recent],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "syncing"
    );
}

#[test]
fn reconciliation_honors_the_inclusive_django_cutoffs_at_microsecond_precision() {
    let mut db = memory_db();
    for (running, started, expected) in [
        (true, "2026-12-09 11:50:00.123456", "syncing"),
        (true, "2026-12-09 11:50:00.123455", "error"),
        (false, "2026-12-09 11:59:30.123456", "syncing"),
        (false, "2026-12-09 11:59:30.123455", "error"),
    ] {
        let id = connection(&db, "authorized", "syncing");
        db.execute(
            "UPDATE ledger_bankconnection SET sync_started_at=?1 WHERE id=?2",
            params![started, id],
        )
        .unwrap();
        if running {
            db.execute(
                "INSERT INTO ledger_banksyncrun(connection_id,status,started_at) VALUES (?1,'running',?2)",
                params![id, started],
            )
            .unwrap();
        }
        reconcile_connection_sync_state(&mut db, id, "2026-12-09 12:00:00.123456").unwrap();
        assert_eq!(
            db.query_row(
                "SELECT sync_status FROM ledger_bankconnection WHERE id=?1",
                [id],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
            expected,
            "{started}"
        );
    }
}

#[test]
fn concurrent_enqueue_and_claim_have_one_winner() {
    let path = db_path();
    let db = Connection::open(&path).unwrap();
    schema(&db);
    let id = connection(&db, "authorized", "idle");
    drop(db);
    fn race<T: Send>(path: &Path, operation: impl Fn(&mut Connection) -> T + Sync) -> [T; 2] {
        let barrier = Barrier::new(2);
        thread::scope(|scope| {
            let run = || {
                let mut db = Connection::open(path).unwrap();
                configure_connection(&db, DEFAULT_BUSY_TIMEOUT).unwrap();
                barrier.wait();
                operation(&mut db)
            };
            [scope.spawn(run), scope.spawn(run)].map(|worker| worker.join().unwrap())
        })
    }

    let ids = race(&path, |db| enqueue_connection_sync(db, id, NOW).unwrap().id);
    assert_eq!(ids[0], ids[1]);
    let claims = race(&path, |db| {
        claim_next_bank_sync(db, NOW).unwrap().map(|r| r.id)
    });
    assert_eq!(claims.iter().filter(|item| item.is_some()).count(), 1);
    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM ledger_banksyncrun WHERE status IN ('queued','running')",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
    drop(db);
    fs::remove_file(path).unwrap();
}

fn db_path() -> PathBuf {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    std::env::temp_dir().join(format!(
        "bank-sync-{}-{}.sqlite3",
        std::process::id(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ))
}

#[test]
fn immediate_sync_promotes_one_queued_run_and_fifo_skips_unauthorized_connections() {
    let mut db = memory_db();
    let first = connection(&db, "authorized", "idle");
    let second = connection(&db, "authorized", "idle");
    let third = connection(&db, "authorized", "idle");
    let ignored = enqueue_connection_sync(&mut db, first, NOW).unwrap();
    let queued = enqueue_connection_sync(&mut db, second, NOW).unwrap();
    let next = enqueue_connection_sync(&mut db, third, NOW).unwrap();
    db.execute(
        "UPDATE ledger_bankconnection SET status='disconnected' WHERE id=?1",
        [first],
    )
    .unwrap();

    let later = "2026-12-09 12:00:02.000000";
    let (active, owns) = begin_connection_sync(&mut db, second, later).unwrap();
    assert!(owns);
    assert_eq!(active.id, queued.id);
    assert_eq!(
        (active.status.as_str(), active.started_at.as_str()),
        ("running", later)
    );
    assert_eq!(
        claim_next_bank_sync(&mut db, later).unwrap().unwrap().id,
        next.id
    );
    assert!(claim_next_bank_sync(&mut db, later).unwrap().is_none());
    assert_eq!(get_sync_run(&db, ignored.id).unwrap(), Some(ignored));
}

#[test]
fn rejected_terminal_update_never_commits_only_the_connection() {
    let mut db = memory_db();
    let id = connection(&db, "authorized", "idle");
    let (run, _) = begin_connection_sync(&mut db, id, NOW).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_terminal BEFORE UPDATE ON ledger_banksyncrun
        WHEN NEW.status IN ('completed','failed') BEGIN SELECT RAISE(IGNORE); END;",
    )
    .unwrap();
    assert!(!finish_sync_success(&mut db, run.id, 0, 0, NOW).unwrap());
    assert!(
        !finish_sync_failure(
            &mut db,
            run.id,
            "late",
            FailureDisposition::NeedsReconnect,
            NOW
        )
        .unwrap()
    );
    assert_eq!(get_sync_run(&db, run.id).unwrap(), Some(run));
    assert!(
        db.query_row(
            "SELECT status='authorized' AND sync_status='syncing' AND last_error=''
        AND last_synced_at IS NULL FROM ledger_bankconnection WHERE id=?1",
            [id],
            |r| r.get::<_, bool>(0)
        )
        .unwrap()
    );
}

#[test]
fn rejected_invalidation_cannot_leave_a_running_job_with_a_disconnected_or_failed_connection() {
    for queued in [true, false] {
        let mut db = memory_db();
        let id = connection(&db, "authorized", "idle");
        let run = if queued {
            enqueue_connection_sync(&mut db, id, NOW).unwrap()
        } else {
            begin_connection_sync(&mut db, id, NOW).unwrap().0
        };
        db.execute_batch(
            "CREATE TRIGGER reject_failure BEFORE UPDATE OF status ON ledger_banksyncrun
             WHEN NEW.status='failed' BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();

        let later = "2026-12-09 12:11:00";
        assert!(mark_disconnected(&mut db, id, "session-0", later).is_err());
        if !queued {
            assert!(reconcile_connection_sync_state(&mut db, id, later).is_err());
        }
        assert_eq!(get_sync_run(&db, run.id).unwrap(), Some(run));
        assert!(
            db.query_row(
                "SELECT status='authorized' AND sync_status='syncing' AND sync_started_at=?1
             FROM ledger_bankconnection WHERE id=?2",
                params![NOW, id],
                |row| row.get::<_, bool>(0)
            )
            .unwrap()
        );

        db.execute_batch("DROP TRIGGER reject_failure").unwrap();
        assert_eq!(
            mark_disconnected(&mut db, id, "session-0", later).unwrap(),
            Some(1)
        );
        assert_eq!(
            mark_disconnected(&mut db, id, "session-0", later).unwrap(),
            Some(0)
        );
    }
}

#[test]
fn confirmed_disconnect_retries_the_local_write_when_sqlite_refuses_the_first_lock() {
    let path = db_path();
    let mut db = Connection::open(&path).unwrap();
    schema(&db);
    let id = connection(&db, "authorized", "idle");
    let run = enqueue_connection_sync(&mut db, id, NOW).unwrap();
    let blocker = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .unwrap();
    let (waiting, blocked) = std::sync::mpsc::channel();
    let (released, ready) = std::sync::mpsc::channel();
    let limit = Duration::from_secs(20);
    thread::scope(|scope| {
        let local = scope.spawn(|| {
            let mut writer = Connection::open(&path).unwrap();
            writer
                .busy_handler(Some(move |_| {
                    waiting.send(()).unwrap();
                    ready.recv_timeout(limit).unwrap();
                    false // SQLite returns BUSY. The application must retry.
                }))
                .unwrap();
            mark_disconnected(&mut writer, id, "session-0", NOW)
        });
        blocked.recv_timeout(limit).unwrap();
        blocker.commit().unwrap();
        released.send(()).unwrap();
        assert_eq!(local.join().unwrap().unwrap(), Some(1));
    });
    let job = get_sync_run(&db, run.id).unwrap().unwrap();
    assert_eq!(job.status, "failed");
    assert_eq!(job.error, DISCONNECTED_ERROR);
    drop(db);
    fs::remove_file(path).unwrap();
}

#[test]
fn scheduled_sync_slot_uses_madrid_morning_and_evening_windows() {
    use chrono::TimeZone;
    // 2026-12-17 in Europe/Madrid is CET (UTC+1).
    let early = Utc.with_ymd_and_hms(2026, 12, 17, 6, 30, 0).unwrap(); // 07:30 Madrid
    assert_eq!(scheduled_sync_slot_in(early, Madrid).0, "2026-12-16-2030");

    let morning = Utc.with_ymd_and_hms(2026, 12, 17, 7, 5, 0).unwrap(); // 08:05 Madrid
    let (slot, due) = scheduled_sync_slot_in(morning, Madrid);
    assert_eq!(slot, "2026-12-17-0800");
    assert_eq!(due, "2026-12-17 05:00:00.000000"); // 07:00 UTC - 2h

    let evening = Utc.with_ymd_and_hms(2026, 12, 17, 19, 45, 0).unwrap(); // 20:45 Madrid
    let (slot, due) = scheduled_sync_slot_in(evening, Madrid);
    assert_eq!(slot, "2026-12-17-2030");
    assert_eq!(due, "2026-12-17 17:30:00.000000"); // 19:30 UTC - 2h
}

#[test]
fn psu_context_requires_both_valid_ip_and_user_agent() {
    assert!(PsuContext::new("not-an-ip", "Mozilla/5.0").is_none());
    assert!(PsuContext::new("203.0.113.10", "   ").is_none());
    let valid = PsuContext::new("203.0.113.10", "Mozilla/5.0\r\n").unwrap();
    assert_eq!(valid.ip, "203.0.113.10");
    assert_eq!(valid.user_agent, "Mozilla/5.0");
}

fn active_connection() -> (Connection, i64) {
    let db = memory_db();
    let id = connection(&db, "authorized", "idle");
    db.execute("INSERT INTO ledger_account(id, active) VALUES (1, 1)", [])
        .unwrap();
    db.execute(
        "INSERT INTO ledger_bankaccount(connection_id, account_id) VALUES (?1, 1)",
        [id],
    )
    .unwrap();

    (db, id)
}

#[test]
fn auto_sync_waits_until_the_first_full_minute_after_retry_after() {
    let (mut db, id) = active_connection();
    let now = Utc.with_ymd_and_hms(2026, 12, 17, 10, 0, 59).unwrap();
    let run = begin_connection_sync(&mut db, id, "2026-12-17 10:00:00")
        .unwrap()
        .0;
    let message = rate_limit_message(&db, id, Some(14_400), now);
    assert!(
        finish_sync_failure(
            &mut db,
            run.id,
            &message,
            FailureDisposition::KeepAuthorized,
            "2026-12-17 10:00:59"
        )
        .unwrap()
    );
    let cutoff = "2026-12-17 11:00:00";
    assert!(
        claim_due_auto_syncs(&mut db, cutoff, "2026-12-17 14:00:01")
            .unwrap()
            .is_empty()
    );
    let claimed = claim_due_auto_syncs(&mut db, cutoff, "2026-12-17 14:01:00").unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].connection_id, Some(id));
}

#[test]
fn rate_limit_cooldown_backs_off_adaptively_and_blocks_due_and_auto_syncs() {
    use chrono::TimeZone;
    let (mut db, id) = active_connection();
    let t0 = Utc.with_ymd_and_hms(2026, 12, 17, 10, 0, 0).unwrap();
    // Honors explicit Retry-After (clamped to [15m, 24h]).
    for (seconds, expected) in [(1, 900), (3600, 3600), (90_000, 86_400)] {
        let message = rate_limit_message(&db, id, Some(seconds), t0);
        assert_eq!(
            parse_rate_limit_until(&message),
            Some((t0 + TimeDelta::seconds(expected)).naive_utc())
        );
    }
    // 1st adaptive 429 -> +4h.
    let msg_first = rate_limit_message(&db, id, None, t0);
    assert_eq!(
        parse_rate_limit_until(&msg_first),
        Some(
            Utc.with_ymd_and_hms(2026, 12, 17, 14, 0, 0)
                .unwrap()
                .naive_utc()
        )
    );

    // Record the failed 429 run; subsequent due/auto sync before 14:00 must skip.
    db.execute(
        "INSERT INTO ledger_banksyncrun(connection_id,status,error,started_at,finished_at)
         VALUES (?1,'failed',?2,'2026-12-17 09:59:00.000000','2026-12-17 10:00:00.000000')",
        params![id, msg_first],
    )
    .unwrap();

    // 2nd adaptive 429 in 24h -> +8h.
    let msg_second = rate_limit_message(&db, id, None, t0 + TimeDelta::minutes(10));
    assert_eq!(
        parse_rate_limit_until(&msg_second),
        Some(
            Utc.with_ymd_and_hms(2026, 12, 17, 18, 10, 0)
                .unwrap()
                .naive_utc()
        )
    );

    let before_cooldown = "2026-12-17 13:30:00.000000";
    let due_before = "2026-12-17 10:30:00.000000";
    assert!(
        enqueue_due_connections(&mut db, due_before, before_cooldown)
            .unwrap()
            .is_empty()
    );
    assert!(
        claim_due_auto_syncs(&mut db, due_before, before_cooldown)
            .unwrap()
            .is_empty()
    );

    // After 14:00 cooldown expires, auto-sync can claim cleanly.
    let after_cooldown = "2026-12-17 14:05:00.000000";
    let claimed = claim_due_auto_syncs(&mut db, due_before, after_cooldown).unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].status, "running");
}
