#[path = "../../src/ledger/ledger_zone.rs"]
mod ledger_zone;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row};
use serde::Serialize;
use serde_json::{Value, json};
use std::error::Error;
use std::fmt::{Display, Formatter};
use std::fs;
use std::io::{self, Read, Seek, Write};
use std::path::{Component, Path, PathBuf};
use tempfile::Builder as TempFileBuilder;
use zip::write::FileOptions;
use zip::{CompressionMethod, ZipWriter};

mod import;
mod zip_directory;
pub use import::{PortableImportResult, import_portable_file};
pub use zip_directory::{ZipDirectoryError, open_validated_zip};

pub const PORTABLE_FORMAT: &str = "miscuentas-portable";
pub const PORTABLE_VERSION: u8 = 6;
pub const PORTABLE_CONTENT_TYPE: &str = "application/zip";
pub const MANIFEST_ENTRY: &str = "manifest.json";
pub const DATA_ENTRY: &str = "data.json";
pub const MAX_ATTACHMENT_BYTES: u64 = 10 * 1024 * 1024;
pub const MAX_TOTAL_ATTACHMENT_BYTES: u64 = 2 * 1024 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct PortableExportConfig {
    pub database_path: PathBuf,
    pub media_root: PathBuf,
    /// The selected Django user primary key. `None` selects the anonymous layout.
    pub user_id: Option<i64>,
    /// Copied to the manifest verbatim from the HTTP route (RFC 3339) or CLI argument.
    pub created_at: String,
}

#[derive(Debug)]
pub enum PortableError {
    Conflict(String),
    Io(io::Error),
    Sqlite(rusqlite::Error),
    Json(serde_json::Error),
    Zip(zip::result::ZipError),
}

impl PortableError {
    /// The recovery route returns 409 for conflicting data and 500 for other errors.
    pub fn http_status(&self) -> u16 {
        if matches!(self, Self::Conflict(_)) {
            409
        } else {
            500
        }
    }
}

impl Display for PortableError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Conflict(message) => formatter.write_str(message),
            Self::Io(error) => Display::fmt(error, formatter),
            Self::Sqlite(error) => Display::fmt(error, formatter),
            Self::Json(error) => Display::fmt(error, formatter),
            Self::Zip(error) => Display::fmt(error, formatter),
        }
    }
}

impl Error for PortableError {}

impl From<io::Error> for PortableError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<rusqlite::Error> for PortableError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sqlite(error)
    }
}

impl From<serde_json::Error> for PortableError {
    fn from(error: serde_json::Error) -> Self {
        Self::Json(error)
    }
}

impl From<zip::result::ZipError> for PortableError {
    fn from(error: zip::result::ZipError) -> Self {
        Self::Zip(error)
    }
}

pub type Result<T> = std::result::Result<T, PortableError>;

pub fn download_filename(local_date: &str) -> String {
    format!("mis-cuentas-portable-{local_date}.zip")
}

/// Stream a v6 portable ZIP to any seekable output. An error may leave a partial
/// stream; use `write_portable_file` when the destination must remain atomic.
pub fn write_portable<W: Write + Seek>(config: &PortableExportConfig, output: W) -> Result<W> {
    let database =
        cents_storage::open_with_flags(&config.database_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    database.busy_timeout(std::time::Duration::from_secs(20))?;
    database.execute_batch("BEGIN DEFERRED")?;
    let mut archive = ZipWriter::new(output);
    let options = FileOptions::default().compression_method(CompressionMethod::Deflated);
    archive.start_file(MANIFEST_ENTRY, options)?;
    serde_json::to_writer_pretty(
        &mut archive,
        &Manifest {
            format: PORTABLE_FORMAT,
            version: PORTABLE_VERSION,
            time_zone: ledger_zone::read(&database)?.name(),
            created_at: &config.created_at,
            includes: ["data.json", "media/*"],
        },
    )?;
    archive.start_file(DATA_ENTRY, options)?;
    {
        // Combine the JSON serializer's small writes before handing them to the deflater.
        let mut data = io::BufWriter::new(&mut archive);
        write_data(&database, config.user_id, &mut data)?;
        data.flush()?;
    }
    append_attachments(&database, &config.media_root, &mut archive, options)?;
    database.execute_batch("COMMIT")?;
    let mut output = archive.finish()?;
    output.flush()?;
    Ok(output)
}

/// Write a ZIP beside the destination and atomically replace the destination on success.
pub fn write_portable_file(config: &PortableExportConfig, destination: &Path) -> Result<()> {
    let parent = destination.parent().unwrap_or_else(|| Path::new("."));
    let name = destination
        .file_name()
        .ok_or_else(|| invalid("La ruta del archivo portable no es válida."))?
        .to_string_lossy();
    let mut temporary = TempFileBuilder::new()
        .prefix(&format!(".{name}."))
        .suffix(".part")
        .tempfile_in(parent)?;
    write_portable(config, temporary.as_file_mut())?;
    temporary.as_file().sync_all()?;
    temporary
        .persist(destination)
        .map_err(|error| PortableError::Io(error.error))?;
    Ok(())
}

#[derive(Serialize)]
struct Manifest<'a> {
    format: &'static str,
    version: u8,
    time_zone: &'static str,
    created_at: &'a str,
    includes: [&'static str; 2],
}

// SQL aliases are the public field names. Keep the projections explicit so
// schema changes cannot expose a new column in an archive.
fn write_data(db: &Connection, user: Option<i64>, out: &mut dyn Write) -> Result<()> {
    let mut data = Object::start(out)?;
    data.table(db, "accounts",
        "SELECT 'account:'||id AS id, name, kind, printf('%.2f', opening_balance) AS opening_balance,
                color, active, created_at FROM ledger_account ORDER BY ledger_account.id")?;
    data.table(
        db,
        "categories",
        "SELECT 'category:'||id AS id, name, kind, 'category:'||parent_id AS parent, color,
                active, exclude_from_analytics, icon, sort_order, is_favorite,
                'category:'||merged_into_id AS merged_into, deactivated_at
         FROM ledger_category ORDER BY ledger_category.id",
    )?;
    data.table(
        db,
        "budgets",
        "SELECT month, 'category:'||category_id AS category, printf('%.2f', \"limit\") AS \"limit\"
         FROM ledger_budget ORDER BY month, category_id",
    )?;
    data.table(db, "automation_settings",
        "SELECT llm_enabled, auto_apply_enabled, printf('%.3f', confidence_threshold) AS confidence_threshold
         FROM ledger_automationsettings ORDER BY id LIMIT 1")?;
    data.table(
        db,
        "tags",
        "SELECT 'tag:'||id AS id, name FROM ledger_tag ORDER BY ledger_tag.id",
    )?;

    write_transactions(db, &mut data)?;
    data.table(
        db,
        "attachments",
        "SELECT 'transaction:'||transaction_id AS \"transaction\", file AS path,
                original_name, content_type, uploaded_at FROM ledger_attachment ORDER BY id",
    )?;
    data.table(db, "reconciliation_snapshots",
        "SELECT 'account:'||account_id AS account, date, printf('%.2f', statement_balance) AS statement_balance,
                printf('%.2f', ledger_balance) AS ledger_balance, printf('%.2f', difference) AS difference, status
         FROM ledger_reconciliationsnapshot ORDER BY account_id, date, created_at, id")?;
    data.table(db, "monthly_closes",
        "SELECT month, basis, version, status_at_close, source_digest, idempotency_key, request_digest,
                report, accounts, issues, declarations, correction_reason, created_at
         FROM ledger_monthlyclose ORDER BY month, basis, version")?;
    write_rules(db, &mut data)?;
    let goal = db.query_row(
        "SELECT printf('%.2f', percentage) AS percentage, printf('%.2f', minimum) AS minimum, active
         FROM ledger_savingsgoal ORDER BY active DESC, updated_at DESC, id DESC LIMIT 1",
        [], |row| record(row, 0)
    ).optional()?;
    data.member("legacy_savings_goal", &goal)?;
    data.table(db, "savings_objectives",
        "SELECT 'savings_objective:'||id AS id, name, printf('%.2f', target_amount) AS target_amount,
                target_date, priority, printf('%.2f', assigned_amount) AS assigned_amount, archived,
                'recurring_rule:'||recurring_rule_id AS recurring_rule
         FROM ledger_savingsobjective ORDER BY archived, priority, target_date, ledger_savingsobjective.id")?;

    let preferences = db
        .query_row(
            "SELECT widget_order, hidden_widgets, density, content_mode, last_snapshot_month
         FROM ledger_dashboardpreferences WHERE user_id = ?1 OR user_id IS NULL
         ORDER BY user_id IS NULL, id LIMIT 1",
            [user],
            |row| record(row, 0),
        )
        .optional()?
        .unwrap_or_else(|| {
            json!({
                "widget_order": [], "hidden_widgets": [], "density": "normal",
                "content_mode": "full", "last_snapshot_month": ""
            })
        });
    data.member("dashboard_preferences", &preferences)?;
    data.finish()
}

fn write_transactions(db: &Connection, data: &mut Object<'_>) -> Result<()> {
    let mut tags = db.prepare(
        "SELECT rel.transaction_id, 'tag:'||tag.id
         FROM ledger_transaction_tags rel JOIN ledger_tag tag ON tag.id = rel.tag_id
         ORDER BY rel.transaction_id, tag.name, tag.id",
    )?;
    let mut tags = tags
        .query_map([], |r| Ok((r.get(0)?, Value::String(r.get(1)?))))?
        .peekable();
    let mut allocations = db.prepare(
        "SELECT transaction_id, 'category:'||category_id AS category, printf('%.2f', amount) AS amount, position
         FROM ledger_transactionallocation ORDER BY transaction_id, position, id"
    )?;
    let mut allocations = allocations.query_map([], child)?.peekable();
    let mut transactions = db.prepare(
        "SELECT t.id AS pk, 'transaction:'||t.id AS id, 'account:'||t.account_id AS account, t.kind,
                printf('%.2f', t.amount) AS amount, t.date, t.description, 'category:'||t.category_id AS category,
                'transaction:'||t.refund_for_id AS refund_for, t.notes, t.source, t.archived, t.transfer_group, t.created_at,
                'recurring_occurrence:'||o.id AS recurring_occurrence
         FROM ledger_transaction t LEFT JOIN ledger_recurringoccurrence o ON o.id = t.recurring_occurrence_id
         ORDER BY t.id"
    )?;
    let rows = transactions.query_map([], |row| {
        let id = row.get(0)?;
        let mut tx = record(row, 1)?;
        tx["tags"] = Value::Array(children(&mut tags, id).collect::<rusqlite::Result<_>>()?);
        let parts = children(&mut allocations, id).collect::<rusqlite::Result<Vec<_>>>()?;
        if !parts.is_empty() {
            tx["allocations"] = Value::Array(parts);
        }
        Ok(tx)
    })?;
    data.array("transactions", rows)
}

fn write_rules(db: &Connection, data: &mut Object<'_>) -> Result<()> {
    let mut occurrences = db.prepare(
        "SELECT o.rule_id, 'recurring_occurrence:'||o.id AS id, o.due_date, printf('%.2f', o.amount) AS amount,
                o.status, printf('%.2f', o.reserve_consumed_amount) AS reserve_consumed_amount,
                'savings_objective:'||o.reserve_objective_id AS reserve_objective, t.kind AS payment_kind
         FROM ledger_recurringoccurrence o LEFT JOIN ledger_transaction t ON t.recurring_occurrence_id=o.id
         ORDER BY o.rule_id, o.due_date, o.id"
    )?;
    let mut occurrences = occurrences.query_map([], child)?.peekable();
    let mut rules = db.prepare(
        "SELECT id AS pk, 'recurring_rule:'||id AS id, name, kind, printf('%.2f', amount) AS amount,
                'account:'||account_id AS account, 'category:'||category_id AS category,
                frequency, day_of_month, start_date, coalesce(end_date, '') AS end_date, active, notes
         FROM ledger_recurringrule ORDER BY ledger_recurringrule.id"
    )?;
    let mut rows = rules.query([])?;
    data.key("annual_reserve_rules")?;
    data.out.write_all(b"[")?;
    let mut first = true;
    while let Some(row) = rows.next()? {
        if !first {
            data.out.write_all(b",")?;
        }
        first = false;
        let mut rule = Object::start(data.out)?;
        for index in 1..row.as_ref().column_count() {
            let name = row.as_ref().column_name(index)?;
            rule.member(name, &column(row, index, name)?)?;
        }
        rule.array("occurrences", children(&mut occurrences, row.get(0)?))?;
        rule.finish()?;
    }
    Ok(data.out.write_all(b"]")?)
}

// The leading numeric key orders both cursors. Keep just the next child
// between parents, ignoring orphans as the original per-parent SELECT did.
fn child(row: &Row<'_>) -> rusqlite::Result<(i64, Value)> {
    Ok((row.get(0)?, record(row, 1)?))
}

fn children(
    rows: &mut std::iter::Peekable<impl Iterator<Item = rusqlite::Result<(i64, Value)>>>,
    parent: i64,
) -> impl Iterator<Item = rusqlite::Result<Value>> {
    std::iter::from_fn(move || {
        loop {
            let item = rows.next_if(|item| !matches!(item, Ok((id, _)) if *id > parent))?;
            match item {
                Ok((id, _)) if id < parent => continue,
                other => return Some(other.map(|(_, value)| value)),
            }
        }
    })
}

fn record(row: &Row<'_>, start: usize) -> rusqlite::Result<Value> {
    let mut fields = serde_json::Map::new();
    for index in start..row.as_ref().column_count() {
        let name = row.as_ref().column_name(index)?;
        let value = column(row, index, name)?;
        if !matches!(name, "recurring_occurrence" | "payment_kind") || !value.is_null() {
            fields.insert(name.to_owned(), value);
        }
    }
    Ok(Value::Object(fields))
}

fn column(row: &Row<'_>, i: usize, name: &str) -> rusqlite::Result<Value> {
    Ok(match name {
        "active"
        | "archived"
        | "exclude_from_analytics"
        | "is_favorite"
        | "llm_enabled"
        | "auto_apply_enabled" => Value::Bool(row.get(i)?),
        "version" | "priority" | "sort_order" | "position" | "day_of_month" => {
            row.get::<_, i64>(i)?.into()
        }
        "report" | "accounts" | "issues" | "declarations" | "widget_order" | "hidden_widgets" => {
            json_column(row, i)?
        }
        "created_at" | "uploaded_at" => datetime(row.get(i)?).into(),
        "deactivated_at" => row.get::<_, Option<String>>(i)?.map(datetime).into(),
        "transfer_group" => row.get::<_, Option<String>>(i)?.map(normalize_uuid).into(),
        "path" => normalize_media_name(row.get(i)?).into(),
        "parent"
        | "merged_into"
        | "category"
        | "refund_for"
        | "recurring_occurrence"
        | "payment_kind"
        | "reserve_objective"
        | "recurring_rule" => row.get::<_, Option<String>>(i)?.into(),
        _ => Value::String(row.get(i)?),
    })
}

struct Object<'a> {
    out: &'a mut dyn Write,
    first: bool,
}

impl<'a> Object<'a> {
    fn start(out: &'a mut dyn Write) -> Result<Self> {
        out.write_all(b"{")?;
        Ok(Self { out, first: true })
    }

    fn key(&mut self, name: &str) -> Result<()> {
        if !self.first {
            self.out.write_all(b",")?;
        }
        self.first = false;
        serde_json::to_writer(&mut *self.out, name)?;
        Ok(self.out.write_all(b":")?)
    }

    fn member(&mut self, name: &str, value: &impl Serialize) -> Result<()> {
        self.key(name)?;
        Ok(serde_json::to_writer(&mut *self.out, value)?)
    }

    fn table(&mut self, db: &Connection, name: &str, sql: &str) -> Result<()> {
        let mut statement = db.prepare(sql)?;
        self.array(name, statement.query_map([], |row| record(row, 0))?)
    }

    fn array(
        &mut self,
        name: &str,
        items: impl Iterator<Item = rusqlite::Result<Value>>,
    ) -> Result<()> {
        self.key(name)?;
        self.out.write_all(b"[")?;
        for (index, item) in items.enumerate() {
            if index > 0 {
                self.out.write_all(b",")?;
            }
            serde_json::to_writer(&mut *self.out, &item?)?;
        }
        Ok(self.out.write_all(b"]")?)
    }

    fn finish(self) -> Result<()> {
        Ok(self.out.write_all(b"}")?)
    }
}

const UNSAFE_PATH: &str = "La ruta del adjunto portable no es segura.";
const BAD_ATTACHMENT: &str = "Un adjunto portable no es válido.";
const BAD_FORMAT: &str = "Un adjunto portable no coincide con un formato permitido.";

fn invalid(message: &str) -> PortableError {
    PortableError::Conflict(message.to_owned())
}

fn append_attachments<W: Write + Seek>(
    db: &Connection,
    media_root: &Path,
    archive: &mut ZipWriter<W>,
    options: FileOptions<'static, 'static, ()>,
) -> Result<()> {
    let mut statement =
        db.prepare("SELECT file, original_name, content_type FROM ledger_attachment ORDER BY id")?;
    let mut rows = statement.query([])?;
    // A database without attachments can be exported without a media directory.
    let root = std::cell::LazyCell::new(|| media_root.canonicalize().ok());
    let mut total = 0;
    let mut seen = std::collections::HashSet::new();
    while let Some(row) = rows.next()? {
        let root = root.as_deref().ok_or_else(|| invalid(UNSAFE_PATH))?;
        let relative = normalize_media_name(row.get(0)?);
        if !seen.insert(relative.clone()) {
            return Err(invalid(UNSAFE_PATH));
        }
        let resolved = fs::canonicalize(root.join(safe_relative_path(&relative)?))
            .map_err(|_| invalid(UNSAFE_PATH))?;
        if !resolved.starts_with(root) {
            return Err(invalid(UNSAFE_PATH));
        }
        let content = cents_storage::read(cents_storage::MEDIA, resolved)?;
        let size = content.len() as u64;
        total = add_attachment_size(total, size)?;
        let name: String = row.get(1)?;
        let mime: String = row.get(2)?;
        check_attachment_name(&name, &mime)?;
        validate_attachment(&name, &mime, &content)?;
        archive.start_file(format!("media/{relative}"), options)?;
        archive.write_all(&content)?;
    }
    Ok(())
}

fn check_attachment_name(name: &str, content_type: &str) -> Result<()> {
    if name.is_empty()
        || name.chars().count() > 255
        || name.contains(['/', '\\'])
        || content_type.len() > 100
    {
        return Err(invalid(BAD_ATTACHMENT));
    }
    Ok(())
}

// Probe past the declared size to detect a mismatch and verify the ZIP checksum.
fn copy_attachment(
    mut source: impl Read,
    output: &mut impl Write,
    header: &[u8],
    size: u64,
    mismatch: &str,
) -> Result<()> {
    let remaining = size
        .checked_sub(header.len() as u64)
        .ok_or_else(|| invalid(mismatch))?;
    output.write_all(header)?;
    if io::copy(&mut (&mut source).take(remaining), output)? != remaining
        || source.read(&mut [0])? != 0
    {
        return Err(invalid(mismatch));
    }
    Ok(())
}

fn validate_attachment(
    name: &str,
    content_type: &str,
    content: &[u8],
) -> Result<(&'static str, String)> {
    let extension = Path::new(name)
        .extension()
        .and_then(|part| part.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let (expected, signature) = match extension.as_str() {
        "jpg" | "jpeg" => ("image/jpeg", b"\xff\xd8\xff".as_slice()),
        "png" => ("image/png", b"\x89PNG\r\n\x1a\n".as_slice()),
        "webp" => ("image/webp", b"RIFF".as_slice()),
        "pdf" => ("application/pdf", b"%PDF-".as_slice()),
        _ => return Err(invalid(BAD_FORMAT)),
    };
    if !content_type.is_empty() && content_type != expected
        || !content.starts_with(signature)
        || extension == "webp" && content.get(8..12) != Some(b"WEBP")
    {
        return Err(invalid(BAD_FORMAT));
    }
    Ok((expected, extension))
}

fn add_attachment_size(total: u64, size: u64) -> Result<u64> {
    let updated = total.saturating_add(size);
    if size == 0 || size > MAX_ATTACHMENT_BYTES || updated > MAX_TOTAL_ATTACHMENT_BYTES {
        return Err(invalid(
            "Los adjuntos superan los límites permitidos para exportación portable.",
        ));
    }
    Ok(updated)
}

fn safe_relative_path(name: &str) -> Result<&Path> {
    let path = Path::new(name);
    if name.is_empty()
        || name.contains('\\')
        || name
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
        || path
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(invalid(UNSAFE_PATH));
    }
    Ok(path)
}

fn normalize_media_name(name: String) -> String {
    name.replace('\\', "/")
}

fn compact_uuid(value: &str) -> Option<String> {
    let compact = value.replace('-', "").to_ascii_lowercase();
    (compact.len() == 32 && compact.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(compact)
}

fn normalize_uuid(value: String) -> String {
    if let Some(compact) = compact_uuid(&value) {
        format!(
            "{}-{}-{}-{}-{}",
            &compact[..8],
            &compact[8..12],
            &compact[12..16],
            &compact[16..20],
            &compact[20..]
        )
    } else {
        value
    }
}

fn datetime(value: String) -> String {
    let mut value = value.replace(' ', "T");
    if value.ends_with(".000000") {
        value.truncate(value.len() - 7);
    }
    if !(value.ends_with('Z') || value.rfind(['+', '-']).is_some_and(|index| index > 10)) {
        value.push_str("+00:00");
    }
    value
}

fn json_column(row: &Row<'_>, index: usize) -> rusqlite::Result<Value> {
    serde_json::from_str(&row.get::<_, String>(index)?).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            index,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_recovery_download_metadata_and_http_status() {
        assert_eq!(PORTABLE_CONTENT_TYPE, "application/zip");
        assert_eq!(
            download_filename("2026-12-09"),
            "mis-cuentas-portable-2026-12-09.zip"
        );
        assert_eq!(
            PortableError::Conflict("bad export".into()).http_status(),
            409
        );
        assert_eq!(
            PortableError::Io(io::Error::other("disk full")).http_status(),
            500
        );
    }

    #[test]
    fn bounded_attachment_copy_rejects_short_and_growing_inputs() {
        for size in [2, 4, 7] {
            let mut out = Vec::new();
            let error =
                copy_attachment(&b"456"[..], &mut out, b"123", size, "changed").unwrap_err();
            assert_eq!(error.http_status(), 409);
            assert_eq!(error.to_string(), "changed");
            assert!(out.len() as u64 <= size);
        }
        let mut out = Vec::new();
        copy_attachment(&b"456"[..], &mut out, b"123", 6, "changed").unwrap();
        assert_eq!(out, b"123456");
    }

    #[test]
    fn original_names_are_metadata_limited_to_255_characters() {
        for count in [125, 126, 251] {
            check_attachment_name(&format!("{}.pdf", "é".repeat(count)), "application/pdf")
                .unwrap();
        }
        for name in [
            format!("{}.pdf", "é".repeat(252)),
            "a/b.pdf".into(),
            "a\\b.pdf".into(),
        ] {
            assert!(check_attachment_name(&name, "application/pdf").is_err());
        }
    }

    #[test]
    fn attachment_bytes_and_cumulative_limits_match_django() {
        assert_eq!(
            add_attachment_size(0, MAX_ATTACHMENT_BYTES).unwrap(),
            MAX_ATTACHMENT_BYTES
        );
        assert!(add_attachment_size(0, 0).is_err());
        assert!(add_attachment_size(0, MAX_ATTACHMENT_BYTES + 1).is_err());
        assert_eq!(
            add_attachment_size(
                MAX_TOTAL_ATTACHMENT_BYTES - MAX_ATTACHMENT_BYTES,
                MAX_ATTACHMENT_BYTES
            )
            .unwrap(),
            MAX_TOTAL_ATTACHMENT_BYTES
        );
        assert!(add_attachment_size(MAX_TOTAL_ATTACHMENT_BYTES, 1).is_err());
        assert_eq!(
            validate_attachment("a.pdf", "application/pdf", b"%PDF-1.7\n").unwrap(),
            ("application/pdf", "pdf".to_owned())
        );
        assert!(validate_attachment("a.pdf", "image/png", b"%PDF-1.7\n").is_err());
        assert!(validate_attachment("a.pdf", "application/pdf", b"not pdf").is_err());
    }
}
