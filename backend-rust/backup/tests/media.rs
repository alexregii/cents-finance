//! Exercise the real key reader, SQLCipher snapshot, ZIP and file restoration.
use backup_rust::{BackupConfig, BackupError, create_backup, verify_archive_media};
use cents_storage::{
    MEDIA, check_attachment, encode, open, read, verify_attachments, verify_media,
};
use chrono::TimeZone;
use std::{fs, io::Write, process::Command};
use zip::ZipArchive;

#[test]
fn encrypted_archive_is_complete_before_publication() {
    // Configure the key only in this test's child, never mutate process-wide
    // environment in the parallel test runner.
    if std::env::var_os("CENTS_MEDIA_TEST_CHILD").is_none() {
        let mut key = tempfile::NamedTempFile::new().unwrap();
        key.write_all(&cents_storage::random::<64>().unwrap())
            .unwrap();
        let result = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "encrypted_archive_is_complete_before_publication",
                "--nocapture",
            ])
            .env("CENTS_KEY_FILE", key.path())
            .env("CENTS_MEDIA_TEST_CHILD", "1")
            .status()
            .unwrap();
        assert!(result.success());
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let config = BackupConfig {
        base_dir: base.into(),
        destination: base.join("backups"),
        database_path: base.join("db.sqlite3"),
        media_root: base.join("media"),
    };
    fs::create_dir_all(config.media_root.join("tickets")).unwrap();
    let file = config.media_root.join("tickets/a.pdf");
    let pdf = b"%PDF-1.7 synthetic";
    let encrypted = encode(MEDIA, pdf).unwrap();
    fs::write(&file, &encrypted).unwrap();
    let db = open(&config.database_path).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode=WAL;
        CREATE TABLE ledger_attachment (id INTEGER PRIMARY KEY, file TEXT);
        INSERT INTO ledger_attachment VALUES (1,'tickets/a.pdf');",
    )
    .unwrap();
    let now = chrono_tz::UTC
        .with_ymd_and_hms(2026, 1, 1, 10, 0, 0)
        .unwrap();
    let saved = create_backup(&config, "scheduled", now).unwrap();
    let daily = fs::read(&saved.daily_archive).unwrap();
    let monthly = saved.monthly_archive.unwrap();
    let month_bytes = fs::read(&monthly).unwrap();
    let old = config.destination.join("scheduled/daily-2000-01-01.zip");
    for day in 1..=15 {
        fs::write(
            old.with_file_name(format!("daily-2000-01-{day:02}.zip")),
            b"old",
        )
        .unwrap();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();
        // Privileged test runners may still be able to read a chmod 000 file.
        if fs::File::open(&file).is_err() {
            assert!(matches!(
                create_backup(&config, "scheduled", now),
                Err(BackupError::Attachment)
            ));
            assert_eq!(fs::read(&saved.daily_archive).unwrap(), daily);
            assert_eq!(fs::read(&monthly).unwrap(), month_bytes);
            assert!(old.is_file());
        }
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
    }
    let mut broken = encrypted.clone();
    *broken.last_mut().unwrap() ^= 1;
    for content in [
        None,
        Some(broken),
        Some(pdf.to_vec()),
        Some(encode(cents_storage::BANK, pdf).unwrap()),
        Some(encode(MEDIA, b"").unwrap()),
    ] {
        if let Some(content) = content {
            fs::write(&file, content).unwrap();
        } else {
            fs::remove_file(&file).unwrap();
        }
        assert!(matches!(
            create_backup(&config, "scheduled", now),
            Err(BackupError::Attachment)
        ));
        assert_eq!(fs::read(&saved.daily_archive).unwrap(), daily);
        assert_eq!(fs::read(&monthly).unwrap(), month_bytes);
        assert!(old.is_file());
    }
    // A reference committed after the snapshot must not make its ZIP invalid.
    db.execute(
        "INSERT INTO ledger_attachment VALUES (2,'tickets/later.pdf')",
        [],
    )
    .unwrap();
    let mut zip = ZipArchive::new(std::io::Cursor::new(daily)).unwrap();
    let recovery = base.join("copy");
    zip.extract(&recovery).unwrap();
    let copy = open(recovery.join("db.sqlite3")).unwrap();
    verify_archive_media(&copy, &mut zip).unwrap();
    assert!(matches!(
        verify_archive_media(&db, &mut zip),
        Err(BackupError::Attachment)
    ));
    let media = recovery.join("media");
    let restored = media.join("tickets/a.pdf");
    verify_media(&copy, &media).unwrap();
    assert_eq!(read(MEDIA, &restored).unwrap(), pdf);
    fs::remove_file(&restored).unwrap();
    assert!(verify_media(&copy, &media).is_err());
    fs::write(&restored, &encrypted[..encrypted.len() - 1]).unwrap();
    assert!(verify_media(&copy, &media).is_err());
    #[cfg(unix)]
    {
        fs::remove_file(&restored).unwrap();
        fs::write(&file, &encrypted).unwrap();
        std::os::unix::fs::symlink(&file, &restored).unwrap();
        assert!(verify_media(&copy, &media).is_err());
    }
}

#[test]
fn media_references_and_lengths_are_checked_before_reading() {
    let dir = tempfile::tempdir().unwrap();
    let db = rusqlite::Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE ledger_attachment(file TEXT)")
        .unwrap();
    for path in [
        "",
        "/tmp/file",
        "../gone",
        "tickets/../file",
        "tickets\\file",
        "a//b",
        "a/./b",
        "a/",
        "a\0b",
    ] {
        db.execute("DELETE FROM ledger_attachment", []).unwrap();
        db.execute("INSERT INTO ledger_attachment VALUES (?1)", [path])
            .unwrap();
        assert!(verify_attachments(&db, |_| panic!("unexpected read of {path:?}")).is_err());
        assert!(verify_media(&db, dir.path()).is_err());
    }
    db.execute("UPDATE ledger_attachment SET file='missing'", [])
        .unwrap();
    let mut checked = false;
    verify_attachments(&db, |name| {
        assert_eq!(name, "missing");
        checked = true;
        Ok(())
    })
    .unwrap();
    assert!(checked);
    assert!(verify_media(&db, dir.path()).is_err());
    for size in [2, 4] {
        assert!(check_attachment(&b"abc"[..], size).is_err());
    }
    for size in [0, cents_storage::MAX_SEALED_FILE + 1] {
        let mut reader = std::io::Cursor::new(b"abc");
        assert!(check_attachment(&mut reader, size).is_err());
        assert_eq!(reader.position(), 0);
    }
}
