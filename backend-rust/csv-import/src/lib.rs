//! CSV upload parsing and review-queue persistence for Django's SQLite schema.
use chrono::{Datelike, NaiveDate, NaiveDateTime};
mod reader;
use reader::CsvReader;
pub use reader::statement::{Layout, inspect_statement, queue_statement};
pub use reader::{Preview, PreviewRow, preview_csv};
use rusqlite::{Connection, TransactionBehavior, params};
#[path = "../../src/legacy_duplicates.rs"]
mod legacy_duplicates;
#[path = "../../src/transaction_fingerprint.rs"]
mod transaction_fingerprint;
use std::collections::{HashMap, HashSet};
use transaction_fingerprint::{is_python_whitespace, transaction_fingerprint};
use unicode_casefold::UnicodeCaseFold;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ImportProfile {
    pub id: i64,
    pub delimiter: String,
    pub date_format: String,
    pub date_column: String,
    pub description_column: String,
    pub amount_column: String,
    pub category_column: String,
    pub subcategory_column: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportedRow {
    pub row_number: usize,
    pub date: String,
    pub description: String,
    pub amount: String,
    pub kind: String,
    pub category_id: Option<i64>,
    pub fingerprint: String,
    pub possible_duplicate: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportedBatch {
    pub id: i64,
    pub filename: String,
    pub status: String,
    pub rows: Vec<ImportedRow>,
}

#[derive(Debug)]
pub struct CsvIssue {
    pub reason: &'static str,
    pub row: Option<usize>,
    pub message: String,
}

#[derive(Debug)]
pub enum ImportError {
    Invalid(String),
    Csv(CsvIssue),
    Database(rusqlite::Error),
}

pub const MAX_UPLOAD_BYTES: usize = 5 * 1024 * 1024;
const MALFORMED: &str = "El CSV contiene una celda demasiado grande o una fila mal formada.";
const MAX_CSV_FIELD_CHARS: usize = 131_072;

impl std::fmt::Display for ImportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(message) => f.write_str(message),
            Self::Csv(issue) => f.write_str(&issue.message),
            Self::Database(error) => error.fmt(f),
        }
    }
}
impl std::error::Error for ImportError {}
impl From<rusqlite::Error> for ImportError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Database(value)
    }
}

fn issue(reason: &'static str, row: Option<usize>, message: impl Into<String>) -> ImportError {
    ImportError::Csv(CsvIssue {
        reason,
        row,
        message: message.into(),
    })
}

fn fail(message: impl Into<String>) -> ImportError {
    ImportError::Invalid(message.into())
}

/// Reads the persisted import profile, so callers do not duplicate profile mapping rules.
pub fn load_profile(conn: &Connection, profile_id: i64) -> rusqlite::Result<ImportProfile> {
    conn.query_row(
        "SELECT id, delimiter, date_format, date_column, description_column, amount_column, category_column, subcategory_column FROM ledger_importprofile WHERE id=?1",
        [profile_id],
        |r| Ok(ImportProfile { id:r.get(0)?, delimiter:r.get(1)?, date_format:r.get(2)?, date_column:r.get(3)?, description_column:r.get(4)?, amount_column:r.get(5)?, category_column:r.get(6)?, subcategory_column:r.get(7)? }),
    )
}

/// Parses and atomically persists a Django-compatible review batch and pending rows.
/// `content` must be UTF-8 (an optional UTF-8 BOM is accepted); uploads over 5 MiB are rejected.
pub fn parse_csv_upload(
    conn: &mut Connection,
    account_id: i64,
    profile: &ImportProfile,
    filename: &str,
    content: &[u8],
) -> Result<ImportedBatch, ImportError> {
    let reader = CsvReader::open(filename, content, Some(profile))?;
    persist(conn, account_id, Some(profile.id), filename, reader)
}

/// Re-read the original statement, checking the chosen template before starting a batch.
pub fn parse_template_upload(
    conn: &mut Connection,
    account_id: i64,
    template: &str,
    filename: &str,
    content: &[u8],
) -> Result<ImportedBatch, ImportError> {
    let reader = CsvReader::open(filename, content, None)?;
    if reader.template() != Some(template) {
        return Err(issue("confirmation", None, "Confirma el formato del CSV."));
    }
    persist(conn, account_id, None, filename, reader)
}

fn persist(
    conn: &mut Connection,
    account_id: i64,
    profile_id: Option<i64>,
    filename: &str,
    reader: CsvReader<'_>,
) -> Result<ImportedBatch, ImportError> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let batch = insert_batch(&tx, account_id, profile_id, filename, reader)?;
    tx.commit()?;
    Ok(batch)
}

fn insert_batch(
    tx: &rusqlite::Transaction<'_>,
    account_id: i64,
    profile_id: Option<i64>,
    filename: &str,
    reader: CsvReader<'_>,
) -> Result<ImportedBatch, ImportError> {
    let account_exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_account WHERE id=?1 AND active=1)",
        [account_id],
        |r| r.get(0),
    )?;
    if !account_exists {
        return Err(fail("La cuenta seleccionada ya no existe."));
    }
    let filename = filename.chars().take(255).collect::<String>();
    let batch_id = tx
        .prepare(
            "INSERT INTO ledger_importbatch (filename, account_id, profile_id, status, created_at)
             VALUES (?1, ?2, ?3, 'review', CURRENT_TIMESTAMP)",
        )?
        .insert(params![filename, account_id, profile_id])?;
    let mut imported = Vec::new();
    let mut seen = HashSet::new();
    let mut paths = HashMap::new();
    let mut choices_started = false;
    let legacy = legacy_duplicates::by_account(tx, account_id, |s| {
        parse_amount(s, 0).ok().map(|(value, _)| value)
    })?;
    for row in reader.rows() {
        let row = row?;
        let PreviewRow {
            row: row_number,
            date,
            description,
            amount_cents: amount,
        } = row.data;
        let kind = if amount < 0 { "expense" } else { "income" };
        let abs_text = row.amount_text;
        let mut choice = None;
        let category_id = if let Some((category, subcategory)) = row.categories {
            let path = (kind, category, subcategory);
            let resolution = match paths.get(&path) {
                Some(found) => *found,
                None => {
                    let found = resolve(tx, kind, &path.1, &path.2, CategoryMode::Import).map_err(
                        |error| match error {
                            ImportError::Invalid(message) => {
                                fail(format!("Fila {row_number}: {message}"))
                            }
                            database => database,
                        },
                    )?;
                    paths.insert(path.clone(), found);
                    found
                }
            };
            match resolution {
                Resolution::Category(id) => id,
                Resolution::Ambiguous => {
                    choice = Some((normalized_name(&path.1)?, normalized_name(&path.2)?));
                    None
                }
            }
        } else {
            None
        };
        let fingerprint =
            transaction_fingerprint(account_id, &date, &description, amount.abs(), kind);
        let existing: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM ledger_transaction WHERE fingerprint=?1 AND NOT archived UNION ALL SELECT 1 FROM ledger_importrow WHERE fingerprint=?1 AND status='pending' UNION ALL SELECT 1 FROM ledger_banktransaction WHERE fingerprint=?1 AND status='pending')",
            [&fingerprint], |r| r.get(0))?;
        let duplicate =
            existing || !seen.insert(fingerprint.clone()) || legacy.contains_key(&fingerprint);
        let row_id = tx.prepare(
            "INSERT INTO ledger_importrow (row_number, date, description, amount, kind, fingerprint,
                possible_duplicate, status, batch_id, category_id, transaction_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, ?9, NULL)",
        )?
        .insert(params![
            row_number as i64, date, description, abs_text, kind, fingerprint, duplicate, batch_id, category_id,
        ])?;
        if let Some((parent, child)) = choice {
            if !choices_started {
                tx.execute(cents_storage::schema::CSV_CHOICES, [])?;
                choices_started = true;
            }
            tx.prepare(
                "INSERT INTO cents_csv_category_choice(row_id,parent,child) VALUES(?1,?2,?3)",
            )?
            .insert(params![row_id, parent, child])?;
        }
        imported.push(ImportedRow {
            row_number,
            date,
            description,
            amount: abs_text,
            kind: kind.to_owned(),
            category_id,
            fingerprint,
            possible_duplicate: duplicate,
        });
    }
    Ok(ImportedBatch {
        id: batch_id,
        filename,
        status: "review".to_owned(),
        rows: imported,
    })
}

fn normalize_header(s: &str) -> String {
    let name: String = s
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .case_fold()
        .collect();
    // Cover both Unicode spellings of every accented header in our three
    // templates. Do this before checking duplicates and before currency lookup,
    // including for manual profiles. Preserve the exact user profile mapping.
    match name.as_str() {
        "wa\u{0308}hrung" => "währung".into(),
        "gebu\u{0308}hr" => "gebühr".into(),
        "libelle\u{0301}" => "libellé".into(),
        "de\u{0301}bit" => "débit".into(),
        "cre\u{0301}dit" => "crédit".into(),
        "comisio\u{0301}n" => "comisión".into(),
        _ => name,
    }
}

fn prepare_csv(
    text: &str,
    delimiter: &str,
    mut lines: Option<&mut reader::Lines>,
) -> Result<(Vec<u8>, u8), ImportError> {
    let mut chars = delimiter.chars();
    let delimiter = chars
        .next()
        .ok_or_else(|| fail("El separador del perfil no es válido."))?;
    if chars.next().is_some() || matches!(delimiter, '"' | '\r' | '\n') {
        return Err(fail("El separador del perfil no es válido."));
    }
    // csv's byte-oriented reader needs a temporary delimiter for Unicode profiles.
    let marker = if delimiter.len_utf8() == 1 {
        delimiter as u8
    } else {
        0xff
    };
    let delimiter = delimiter.to_string();
    let mut output = Vec::with_capacity(text.len());
    let mut index = 0;
    let mut row = 1;
    let mut line = 1;
    let mut record_line = 1;
    let mut record_start = 0;
    let mut field_start = true;
    let mut quoted = false;
    let mut after_quote = false;
    while index < text.len() {
        let rest = &text[index..];
        let newline =
            rest.starts_with('\n') || (rest.starts_with('\r') && !rest.starts_with("\r\n"));
        if newline {
            line += 1;
        }
        if quoted {
            if rest.starts_with("\"\"") {
                output.extend_from_slice(b"\"\"");
                index += 2;
            } else if rest.starts_with('"') {
                output.push(b'"');
                index += 1;
                quoted = false;
                after_quote = true;
            } else {
                let ch = rest.chars().next().expect("nonempty remainder");
                output.extend_from_slice(ch.encode_utf8(&mut [0; 4]).as_bytes());
                index += ch.len_utf8();
            }
        } else if rest.starts_with(&delimiter) {
            output.push(marker);
            index += delimiter.len();
            field_start = true;
            after_quote = false;
        } else if rest.starts_with('"') && field_start {
            output.push(b'"');
            index += 1;
            quoted = true;
            field_start = false;
        } else {
            let ch = rest.chars().next().expect("nonempty remainder");
            output.extend_from_slice(ch.encode_utf8(&mut [0; 4]).as_bytes());
            index += ch.len_utf8();
            if ch == '\r' || ch == '\n' {
                if newline {
                    let blank = text[record_start..index]
                        .trim_end_matches(['\r', '\n'])
                        .is_empty();
                    if let Some(lines) = lines.as_deref_mut() {
                        lines.record(record_line, blank);
                    }
                    if !blank {
                        row += 1;
                    }
                    record_start = index;
                    record_line = line;
                }
                field_start = true;
                after_quote = false;
            } else {
                field_start = false;
                if after_quote {
                    return Err(issue(
                        "malformed",
                        Some(if lines.is_some() {
                            record_line as usize
                        } else {
                            row
                        }),
                        MALFORMED,
                    ));
                }
            }
        }
    }
    if quoted {
        return Err(issue(
            "malformed",
            Some(if lines.is_some() {
                record_line as usize
            } else {
                row
            }),
            MALFORMED,
        ));
    }
    if record_start < text.len()
        && let Some(lines) = lines
    {
        lines.record(record_line, false);
    }
    Ok((output, marker))
}
fn normalized_name(s: &str) -> Result<String, ImportError> {
    let v = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if v.contains('\0') {
        return Err(fail("el nombre de categoría no es válido."));
    }
    if v.chars().count() > 80 {
        return Err(fail(
            "el nombre de categoría supera los 80 caracteres permitidos.",
        ));
    }
    Ok(v)
}
pub fn get_or_create_import_category(
    tx: &rusqlite::Transaction<'_>,
    kind: &str,
    parent_name: &str,
    child_name: &str,
) -> Result<Option<i64>, ImportError> {
    match resolve(tx, kind, parent_name, child_name, CategoryMode::Import)? {
        Resolution::Category(id) => Ok(id),
        Resolution::Ambiguous => Err(fail(
            "Hay varias categorías con ese nombre. Elige una de la lista.",
        )),
    }
}

#[derive(Clone, Copy)]
enum Resolution {
    Category(Option<i64>),
    Ambiguous,
}

fn category_names(parent_name: &str, child_name: &str) -> Result<(String, String), ImportError> {
    let parent_name = normalized_name(parent_name)?;
    let child_name = normalized_name(child_name)?;
    if !child_name.is_empty() && parent_name.is_empty() {
        return Err(fail(
            "hay una subcategoría pero falta su categoría principal.",
        ));
    }
    Ok((parent_name, child_name))
}

#[derive(Clone, Copy)]
enum CategoryMode {
    Inspect,
    Import,
}

fn resolve(
    tx: &rusqlite::Transaction<'_>,
    kind: &str,
    parent_name: &str,
    child_name: &str,
    mode: CategoryMode,
) -> Result<Resolution, ImportError> {
    let (parent_name, child_name) = category_names(parent_name, child_name)?;
    let parent = category_id(tx, &parent_name, kind, None, mode)?;
    match parent {
        Resolution::Category(Some(id)) if !child_name.is_empty() => {
            category_id(tx, &child_name, kind, Some(id), mode)
        }
        _ => Ok(parent),
    }
}

fn category_id(
    tx: &rusqlite::Transaction<'_>,
    name: &str,
    kind: &str,
    parent: Option<i64>,
    mode: CategoryMode,
) -> Result<Resolution, ImportError> {
    if name.is_empty() {
        return Ok(Resolution::Category(None));
    }
    let matches = cents_storage::category::matches(tx, kind, parent, name)?;
    match matches.active.as_slice() {
        [id] => return Ok(Resolution::Category(Some(*id))),
        [] if matches.inactive => {
            return Err(fail(
                "La categoría seleccionada no está disponible para esta fila.",
            ));
        }
        [] if matches!(mode, CategoryMode::Inspect) => return Ok(Resolution::Category(None)),
        [] => {}
        _ => return Ok(Resolution::Ambiguous),
    }
    let color = match parent {
        Some(id) => tx.query_row("SELECT color FROM ledger_category WHERE id=?1", [id], |r| {
            r.get::<_, String>(0)
        })?,
        None => "#8E8E93".to_owned(),
    };
    let id = tx.prepare(
        "INSERT INTO ledger_category (name,kind,parent_id,color,icon,active,exclude_from_analytics,
            sort_order,is_favorite,merged_into_id,deactivated_at)
         VALUES (?1,?2,?3,?4,'',1,0,0,0,NULL,NULL)",
    )?
    .insert(params![name, kind, parent, color])?;
    Ok(Resolution::Category(Some(id)))
}

fn parse_date(value: &str, format: &str) -> Result<String, ImportError> {
    let (converted, directives) = python_date_format(format)?;
    let (input, converted) = apply_python_date_defaults(value, &directives, converted);
    NaiveDate::parse_from_str(&input, &converted)
        .or_else(|_| NaiveDateTime::parse_from_str(&input, &converted).map(|t| t.date()))
        .ok()
        .filter(|date| (1..=9999).contains(&date.year()))
        .map(|date| date.to_string())
        .ok_or_else(|| fail("La fecha no coincide con el formato del perfil."))
}

fn apply_python_date_defaults(
    value: &str,
    directives: &[char],
    mut format: String,
) -> (String, String) {
    let has_calendar_year = directives
        .iter()
        .any(|d| matches!(d, 'Y' | 'y' | 'x' | 'c' | 'C'));
    let has_month = directives
        .iter()
        .any(|d| matches!(d, 'm' | 'b' | 'B' | 'x' | 'c' | 'C'));
    let has_day = directives
        .iter()
        .any(|d| matches!(d, 'd' | 'e' | 'x' | 'c' | 'C'));
    let has_ordinal = directives.contains(&'j');
    let has_week = directives
        .iter()
        .any(|d| matches!(d, 'U' | 'W' | 'G' | 'V'));
    let has_any_calendar_date = has_calendar_year || has_month || has_day || has_ordinal;
    let mut value = value.to_owned();

    if !has_any_calendar_date && !has_week {
        value = format!("1900-01-01 {value}");
        format = format!("%Y-%m-%d {format}");
    } else if !has_week && !has_ordinal {
        if !has_calendar_year {
            value = format!("1900-{value}");
            format = format!("%Y-{format}");
        }
        if !has_month {
            value.push_str("-01");
            format.push_str("-%m");
        }
        if !has_day {
            value.push_str("-01");
            format.push_str("-%d");
        }
    } else if !has_calendar_year && !directives.iter().any(|d| matches!(d, 'G' | 'V')) {
        value = format!("1900 {value}");
        format = format!("%Y {format}");
    }
    (value, format)
}

fn python_date_format(format: &str) -> Result<(String, Vec<char>), ImportError> {
    let mut directives = Vec::new();
    let mut out = String::new();
    let mut chars = format.chars();
    while let Some(c) = chars.next() {
        if c != '%' {
            out.push(c);
            continue;
        }
        let Some(mut d) = chars.next() else {
            return Err(fail(format!("stray % in format '{format}'")));
        };
        if d == 'O' {
            let Some(alternative) = chars.next() else {
                return Err(fail(format!("'O' is a bad directive in format '{format}'")));
            };
            if !matches!(
                alternative,
                'C' | 'H' | 'I' | 'M' | 'S' | 'd' | 'e' | 'm' | 'p' | 'w' | 'y'
            ) {
                return Err(fail(format!(
                    "'O{alternative}' is a bad directive in format '{format}'"
                )));
            }
            d = alternative;
        } else if d == 'E' {
            let Some(alternative) = chars.next() else {
                return Err(fail(format!("'E' is a bad directive in format '{format}'")));
            };
            return Err(fail(format!(
                "'E{alternative}' is a bad directive in format '{format}'"
            )));
        }
        directives.push(d);
        let converted = match d {
            'Y' | 'y' | 'm' | 'd' | 'e' | 'b' | 'B' | 'j' | 'a' | 'A' | 'w' | 'u' | 'U' | 'W'
            | 'G' | 'V' | 'H' | 'k' | 'I' | 'l' | 'p' | 'P' | 'M' | 'S' | 'f' | 'z' | 'Z' | '%' => {
                out.push('%');
                out.push(d);
                continue;
            }
            'c' => "%a %b %e %H:%M:%S %Y",
            'C' => "%m/%d/%y",
            'x' => "%m/%d/%y",
            'X' => "%H:%M:%S",
            'R' => "%H:%M",
            'T' => "%H:%M:%S",
            'r' => "%I:%M:%S %p",
            _ => {
                return Err(fail(format!(
                    "'{d}' is a bad directive in format '{format}'"
                )));
            }
        };
        out.push_str(converted);
    }
    Ok((out, directives))
}

fn parse_amount(raw: &str, row: usize) -> Result<(i128, String), ImportError> {
    let err = || fail(format!("La fila {row} tiene un importe no válido."));
    let raw = raw.trim();
    let mut value = match raw.split_once('€') {
        None => raw.to_owned(),
        Some((amount, "")) => amount.trim_end().to_owned(),
        Some((sign @ ("" | "-" | "+"), amount)) => format!("{sign}{}", amount.trim_start()),
        _ => return Err(err()),
    };
    if value.contains(' ') || value.contains('\u{a0}') {
        let v = value.replace('\u{a0}', " ");
        let i = v.rfind([',', '.']);
        let (integer, suffix) = i.map_or((v.as_str(), ""), |i| v.split_at(i));
        if !suffix.is_empty() && !suffix[1..].chars().all(|c| c.is_ascii_digit()) {
            return Err(err());
        }
        let groups: Vec<_> = integer.split_whitespace().collect();
        let first = groups.first().ok_or_else(err)?;
        let digits = first.trim_start_matches(['+', '-']);
        if digits.is_empty()
            || digits.len() > 3
            || !digits.chars().all(|c| c.is_ascii_digit())
            || groups
                .iter()
                .skip(1)
                .any(|g| g.len() != 3 || !g.chars().all(|c| c.is_ascii_digit()))
        {
            return Err(err());
        }
        value = format!("{}{}", groups.join(""), suffix);
    }
    let sign = if value.starts_with('-') { -1i128 } else { 1 };
    let body = value.strip_prefix(['+', '-']).unwrap_or(&value);
    if body.is_empty() {
        return Err(err());
    }
    let commas = body.matches(',').count();
    let dots = body.matches('.').count();
    let (decimal, grouping) = if commas > 0 && dots > 0 {
        if body.rfind(',') > body.rfind('.') {
            (Some(','), Some('.'))
        } else {
            (Some('.'), Some(','))
        }
    } else if commas == 1 {
        (Some(','), None)
    } else if dots == 1 {
        (Some('.'), None)
    } else if commas > 1 {
        (None, Some(','))
    } else if dots > 1 {
        (None, Some('.'))
    } else {
        (None, None)
    };
    let (integer, fraction) = if let Some(d) = decimal {
        if body.matches(d).count() != 1 {
            return Err(err());
        }
        let (i, f) = body.rsplit_once(d).ok_or_else(err)?;
        if f.is_empty() || !f.chars().all(|c| c.is_ascii_digit()) {
            return Err(err());
        }
        (i, f)
    } else {
        (body, "")
    };
    let integer = if let Some(g) = grouping.filter(|g| integer.contains(*g)) {
        let gs: Vec<_> = integer.split(g).collect();
        if gs[0].is_empty()
            || gs[0].len() > 3
            || !gs[0].chars().all(|c| c.is_ascii_digit())
            || gs
                .iter()
                .skip(1)
                .any(|x| x.len() != 3 || !x.chars().all(|c| c.is_ascii_digit()))
        {
            return Err(err());
        }
        gs.join("")
    } else {
        integer.to_owned()
    };
    if !integer.is_empty() && !integer.chars().all(|c| c.is_ascii_digit()) {
        return Err(err());
    }
    let frac_trimmed = fraction.trim_end_matches('0');
    if frac_trimmed.len() > 2 {
        return Err(fail(format!("La fila {row} tiene más de dos decimales.")));
    }
    let integer = if integer.is_empty() { "0" } else { &integer };
    let whole = integer.parse::<i128>().map_err(|_| err())?;
    if whole > 999_999_999_999 {
        return Err(fail(format!(
            "La fila {row} tiene un importe fuera del rango permitido."
        )));
    }
    let cents = whole * 100
        + frac_trimmed.parse::<i128>().unwrap_or(0) * if frac_trimmed.len() == 1 { 10 } else { 1 };
    let fraction_text = if fraction.is_empty() {
        String::new()
    } else {
        format!(".{}", fraction)
    };
    let original = format!(
        "{}{}{}",
        if sign < 0 { "-" } else { "" },
        integer,
        fraction_text
    );
    Ok((sign * cents, original.trim_start_matches('-').to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use csv::ReaderBuilder;
    #[test]
    fn spanish_and_us_money_formats_keep_decimal_precision() {
        assert_eq!(parse_amount("-1.234,56", 2).unwrap().0, -123456);
        assert_eq!(parse_amount("1,234.56", 2).unwrap().0, 123456);
        assert_eq!(parse_amount("1 234,5600", 2).unwrap().0, 123456);
        assert!(parse_amount("1 23,45", 2).is_err());
        for v in ["-1€2.34", "1€2€3", "€123€", "1.€2", "123€4"] {
            assert!(parse_amount(v, 2).is_err(), "{v}");
        }
        for v in ["-€1.23", "€-1,23", "-1,23 €", "-1.23€"] {
            assert_eq!(parse_amount(v, 2).unwrap().0, -123);
        }
        assert!(
            parse_amount("1.001", 2)
                .unwrap_err()
                .to_string()
                .contains("decimales")
        );
    }
    #[test]
    fn disabled_categories_cannot_be_reused_by_name() {
        let mut db = Connection::open_in_memory().unwrap();
        cents_storage::category::register(&db).unwrap();
        let tx = db.transaction().unwrap();
        tx.execute_batch("CREATE TABLE ledger_category (id INTEGER PRIMARY KEY, name, kind, parent_id, active, color, icon, exclude_from_analytics, sort_order, is_favorite, merged_into_id, deactivated_at);
            INSERT INTO ledger_category(id,name,kind,parent_id,active,color) VALUES
            (1, 'Cafe','expense',NULL,0,'blue'),(2,'Food','expense',NULL,1,'red'),
            (3,'Tea','expense',2,0,'red')").unwrap();
        let get = |parent, child| get_or_create_import_category(&tx, "expense", parent, child);
        for (root, child) in [("CAFE", ""), ("Cafe", "New"), ("Food", "tea")] {
            assert!(matches!(get(root, child), Err(ImportError::Invalid(_))));
        }
        assert_eq!(get("Food", "").unwrap(), Some(2));
        assert_eq!(get("Food", "Lunch").unwrap(), Some(4));
        assert_eq!(get("Food", "Lunch").unwrap(), Some(4));
        assert_eq!(
            tx.query_row("SELECT color FROM ledger_category WHERE id=4", [], |row| {
                row.get::<_, String>(0)
            })
            .unwrap(),
            "red"
        );
    }

    #[test]
    fn fingerprint_matches_django_normalization() {
        assert_eq!(
            transaction_fingerprint(4, "2026-06-10", "  Café   con leche ", 4250, "expense"),
            "d15394352a4c2f318e1bc7f6ceabcd5c830b2f884e48b6a6f7b401ac817f9c49"
        );
    }

    #[test]
    fn django_date_formats_cover_time_iso_week_and_literal_percent() {
        assert_eq!(
            parse_date("2026-06-10 14:30", "%Y-%m-%d %H:%M").unwrap(),
            "2026-06-10"
        );
        assert_eq!(parse_date("2026-W24-3", "%G-W%V-%u").unwrap(), "2026-06-10");
        assert_eq!(
            parse_date("2026-06-10%", "%Y-%m-%d%%").unwrap(),
            "2026-06-10"
        );
        assert_eq!(parse_date("2026 161", "%Y %j").unwrap(), "2026-06-10");
        assert_eq!(
            parse_date("2026-06-10 14:30 +0200", "%Y-%m-%d %H:%M %z").unwrap(),
            "2026-06-10"
        );
        assert_eq!(
            parse_date("Wed Jun 10 14:30:00 2026", "%c").unwrap(),
            "2026-06-10"
        );
        assert_eq!(parse_date("06/10/26", "%x").unwrap(), "2026-06-10");
        assert_eq!(parse_date("14:30:00", "%X").unwrap(), "1900-01-01");
        assert_eq!(
            parse_date("2026-06-10 14:30", "%Y-%m-%d %R").unwrap(),
            "2026-06-10"
        );
        assert_eq!(
            parse_date("2026-06-10 14:30:59", "%Y-%m-%d %T").unwrap(),
            "2026-06-10"
        );
        assert_eq!(
            parse_date("2026-06-10 02:30 pm", "%Y-%m-%d %I:%M %P").unwrap(),
            "2026-06-10"
        );
        assert_eq!(parse_date("06/10/26", "%OC").unwrap(), "2026-06-10");
        for bad in ["%O", "%OY", "%EY", "%E", "%Q", "%"] {
            assert!(python_date_format(bad).is_err(), "{bad}");
        }
        for (v, f, day) in [
            ("%Y", "%%Y", "1900-01-01"),
            ("032", "%j", "1900-02-01"),
            ("01 1", "%W %w", "1900-01-01"),
            ("01 0", "%U %w", "1900-01-07"),
        ] {
            assert_eq!(parse_date(v, f).unwrap(), day);
        }
        assert!(parse_date("0000-01-01", "%Y-%m-%d").is_err());
        for day in ["0001-01-01", "9999-12-31"] {
            assert_eq!(parse_date(day, "%Y-%m-%d").unwrap(), day);
        }
        assert!(
            parse_date("2026-06-10", "%Y-%m-%d%Q")
                .unwrap_err()
                .to_string()
                .contains("bad directive")
        );
    }

    #[test]
    fn unicode_delimiter_rewrite_preserves_quoted_newlines_and_strict_errors() {
        let text = "FechaéConceptoéImporte\n2026-06-10é\"línea uno\nlínea dos\"é-10\n";
        let (rewritten, delimiter) = prepare_csv(text, "é", None).unwrap();
        let mut reader = ReaderBuilder::new()
            .delimiter(delimiter)
            .has_headers(true)
            .flexible(true)
            .from_reader(rewritten.as_slice());
        assert_eq!(
            reader.records().next().unwrap().unwrap().get(1).unwrap(),
            "línea uno\nlínea dos"
        );

        let text = "dateédescriptionéamount\n2026-06-10é\"ok\"trailingé-10\n";
        assert!(
            prepare_csv(text, "é", None)
                .unwrap_err()
                .to_string()
                .contains("fila mal formada")
        );
    }
}
