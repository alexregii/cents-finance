//! Calendar rules shared by the statement, statistics and monthly jobs.
use chrono::{DateTime, Datelike, Months, NaiveDate, Utc};

#[path = "ledger_zone.rs"]
mod ledger_zone;
pub use ledger_zone::save as save_ledger_zone;

// Set at each request boundary. A worker thread can serve different ledgers in tests.
thread_local! {
    static ZONE: std::cell::Cell<chrono_tz::Tz> = const {std::cell::Cell::new(chrono_tz::Europe::Madrid)};
}

pub fn zone() -> chrono_tz::Tz {
    ZONE.get()
}

pub fn use_ledger_zone(db: &rusqlite::Connection) -> rusqlite::Result<()> {
    let tz = ledger_zone::read(db)?;
    ZONE.set(tz);
    Ok(())
}

/// The report and its links share one calendar day, regardless of the host time zone.
pub fn madrid_date(now: DateTime<Utc>) -> NaiveDate {
    now.with_timezone(&crate::ledger::calendar::zone())
        .date_naive()
}

/// Preserve the fixed-width components accepted by the SQLite adapters.
pub(crate) fn stored_date(value: &str) -> Option<NaiveDate> {
    if !value.is_ascii()
        || value.len() != 10
        || value.as_bytes()[4] != b'-'
        || value.as_bytes()[7] != b'-'
    {
        return None;
    }
    NaiveDate::from_ymd_opt(
        value[..4].parse().ok()?,
        value[5..7].parse().ok()?,
        value[8..].parse().ok()?,
    )
}

/// Statistics only accept full ISO dates in the historical range 0001..9999.
pub fn complete_date(value: &str) -> Option<NaiveDate> {
    let date = stored_date(value)?;
    (date.year() > 0 && !value.contains('+')).then_some(date)
}

pub(crate) fn month_start(date: NaiveDate) -> NaiveDate {
    date.with_day(1).expect("months have a first day")
}

pub fn month_end(date: NaiveDate) -> NaiveDate {
    date.with_day(date.num_days_in_month().into())
        .expect("last day of this month")
}

pub(crate) fn months(start: NaiveDate, end: NaiveDate) -> impl Iterator<Item = NaiveDate> {
    std::iter::successors(Some(month_start(start)), |date| {
        date.checked_add_months(Months::new(1))
    })
    .take_while(move |month| *month <= end)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_dates_follow_madrid_at_midnight_in_winter_and_summer() {
        for (now, date) in [
            ("2026-03-01T22:59:00Z", "2026-03-01"),
            ("2026-03-01T23:30:00Z", "2026-03-02"),
            ("2026-06-30T22:30:00Z", "2026-07-01"),
            ("2026-12-31T23:00:00Z", "2027-01-01"),
        ] {
            assert_eq!(madrid_date(now.parse().unwrap()).to_string(), date);
        }
    }

    #[test]
    fn statement_dates_are_strict_and_calendar_ranges_include_leap_days() {
        for raw in [
            "0000-01-01",
            "2025-02-29",
            "2024-2-29",
            "2025-+1-11",
            "2026-é-01",
            "+001-01-01",
            "1900-02-29",
        ] {
            assert!(complete_date(raw).is_none(), "{raw}");
        }
        let start = complete_date("1999-12-31").unwrap();
        let end = complete_date("2000-02-29").unwrap();
        let ends = months(start, end)
            .map(month_end)
            .map(|d| d.to_string())
            .collect::<Vec<_>>();
        assert_eq!(ends, ["1999-12-31", "2000-01-31", "2000-02-29"]);
        assert_eq!(months(end, start).count(), 0);
        let last = complete_date("9999-12-31").unwrap();
        assert_eq!(month_end(last), last);
        assert_eq!(months(last, last).count(), 1);
    }
}
