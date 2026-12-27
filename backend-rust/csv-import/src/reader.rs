//! Statement validation shared by previews and review batches. No database access.
pub mod statement;
use super::{
    ImportError, ImportProfile, MALFORMED, MAX_CSV_FIELD_CHARS, MAX_UPLOAD_BYTES,
    is_python_whitespace, issue, normalize_header, parse_amount, parse_date, prepare_csv,
};
use chrono::{Datelike, NaiveDate};
use csv::{ReaderBuilder, StringRecord, StringRecordsIntoIter};
use std::{collections::HashMap, io::Cursor, iter::Peekable};

#[derive(Debug)]
pub struct Preview {
    pub template: &'static str,
    pub row_count: usize,
    pub ambiguous_dates: bool,
    pub split_amounts: bool,
    pub fees: bool,
    pub currency_column: bool,
    pub rows: Vec<PreviewRow>,
}

#[derive(Debug, serde::Serialize)]
pub struct PreviewRow {
    pub row: usize,
    pub date: String,
    pub description: String,
    pub amount_cents: i128,
}

pub fn preview_csv(filename: &str, content: &[u8]) -> Result<Preview, ImportError> {
    let reader = CsvReader::open(filename, content, None)?;
    let mut preview = Preview {
        template: reader.template().ok_or_else(invalid_headers)?,
        row_count: 0,
        ambiguous_dates: false,
        split_amounts: matches!(reader.columns.amount, Amount::Split(..)),
        fees: reader.columns.fees,
        currency_column: reader.currency.is_some(),
        rows: Vec::new(),
    };
    for row in reader.rows() {
        let row = row?;
        preview.row_count += 1;
        preview.ambiguous_dates |= row.ambiguous_date;
        if preview.rows.len() < 3 {
            preview.rows.push(row.data);
        }
    }
    Ok(preview)
}

// Only the interactive reader needs physical line numbers. An embedded
// newline belongs to its quoted cell, while a blank line is an omission.
#[derive(Default)]
pub(super) struct Lines {
    starts: Vec<u32>,
    blanks: Vec<u32>,
}
impl Lines {
    pub(super) fn record(&mut self, line: u32, blank: bool) {
        if blank {
            self.blanks.push(line);
        } else {
            self.starts.push(line);
        }
    }
}

type Records = Peekable<StringRecordsIntoIter<Cursor<Vec<u8>>>>;

pub(super) struct CsvReader<'a> {
    records: Records,
    lines: Option<std::vec::IntoIter<u32>>,
    width: usize,
    currency: Option<usize>,
    columns: Columns<'a>,
}

pub(super) struct Row {
    pub data: PreviewRow,
    pub amount_text: String,
    pub categories: Option<(String, String)>,
    ambiguous_date: bool,
    value_date: Option<String>,
}

enum Amount {
    Signed(usize),
    Split(usize, usize),
}

struct Columns<'a> {
    template: Option<&'static str>,
    date_format: &'a str,
    date: usize,
    value_date: Option<usize>,
    invert: bool,
    description: usize,
    amount: Amount,
    category: Option<usize>,
    subcategory: Option<usize>,
    fees: bool,
}

fn empty() -> ImportError {
    issue(
        "empty",
        None,
        "El CSV no contiene movimientos para importar.",
    )
}

fn invalid_headers() -> ImportError {
    issue(
        "headers",
        None,
        "Las cabeceras no identifican un único formato.",
    )
}

fn check_record(
    record: csv::Result<StringRecord>,
    row: usize,
) -> Result<StringRecord, ImportError> {
    let record = record.map_err(|_| issue("malformed", Some(row), MALFORMED))?;
    if record
        .iter()
        .any(|field| field.chars().count() > MAX_CSV_FIELD_CHARS)
    {
        return Err(issue("malformed", Some(row), MALFORMED));
    }
    Ok(record)
}

type Headers = HashMap<String, usize>;

fn unique_column(headers: &Headers, aliases: &[&str]) -> Result<Option<usize>, ImportError> {
    let mut matches = aliases
        .iter()
        .filter_map(|&name| headers.get(name).copied());
    let first = matches.next();
    if matches.next().is_some() {
        return Err(invalid_headers());
    }
    Ok(first)
}

fn records(
    filename: &str,
    content: &[u8],
    delimiter: &str,
    lines: Option<&mut Lines>,
) -> Result<Records, ImportError> {
    if !filename.to_lowercase().ends_with(".csv") {
        return Err(issue("malformed", None, "Selecciona un archivo CSV."));
    }
    if content.len() > MAX_UPLOAD_BYTES {
        return Err(issue("size", None, "El CSV no puede superar 5 MB."));
    }
    let text = std::str::from_utf8(content)
        .map_err(|_| {
            issue(
                "encoding",
                None,
                "El archivo debe estar codificado en UTF-8.",
            )
        })?
        .trim_start_matches('\u{feff}');
    let (bytes, delimiter) = prepare_csv(text, delimiter, lines)?;
    Ok(ReaderBuilder::new()
        .delimiter(delimiter)
        .has_headers(false)
        .flexible(true)
        .from_reader(Cursor::new(bytes))
        .into_records()
        .peekable())
}

fn indexed(headers: &StringRecord) -> Result<(Headers, Option<usize>), ImportError> {
    let mut index = Headers::new();
    for (i, header) in headers.iter().enumerate() {
        let name = normalize_header(header);
        if name.is_empty() {
            return Err(issue(
                "headers",
                None,
                "El CSV debe incluir una fila de encabezados no vacía.",
            ));
        }
        if index.insert(name, i).is_some() {
            return Err(issue(
                "headers",
                None,
                "El CSV contiene encabezados repetidos; renómbralos para que cada columna sea inequívoca.",
            ));
        }
    }
    let currency = unique_column(
        &index,
        &["divisa", "moneda", "devise", "währung", "currency"],
    )?;
    Ok((index, currency))
}

impl<'a> CsvReader<'a> {
    pub fn open(
        filename: &str,
        content: &[u8],
        profile: Option<&'a ImportProfile>,
    ) -> Result<Self, ImportError> {
        let mut records = records(
            filename,
            content,
            profile.map_or(";", |p| &p.delimiter),
            None,
        )?;
        let headers = check_record(records.next().ok_or_else(empty)?, 1)?;
        let (index, currency) = indexed(&headers)?;
        let columns = match profile {
            Some(profile) => Columns::manual(&headers, profile)?,
            None => Columns::detect(&index)?,
        };
        if records.peek().is_none() {
            return Err(empty());
        }
        Ok(Self {
            records,
            lines: None,
            width: headers.len(),
            currency,
            columns,
        })
    }

    pub fn template(&self) -> Option<&'static str> {
        self.columns.template
    }

    pub fn rows(self) -> impl Iterator<Item = Result<Row, ImportError>> {
        let mut lines = self.lines;
        self.records.enumerate().map(move |(i, record)| {
            let row = match &mut lines {
                Some(l) => l.next().ok_or_else(invalid_headers)? as usize,
                None => i + 2,
            };
            let record = check_record(record, row)?;
            if record.len() > self.width {
                return Err(issue(
                    "malformed",
                    Some(row),
                    format!("La fila {row} contiene más columnas que el encabezado."),
                ));
            }
            if let Some(column) = self.currency
                && !matches!(record.get(column).map(str::trim), Some("EUR" | "€"))
            {
                return Err(issue(
                    "currency",
                    Some(row),
                    format!("La fila {row} debe indicar euros."),
                ));
            }
            if (self.columns.template.is_some() || lines.is_some()) && record.len() != self.width {
                return Err(issue("malformed", Some(row), MALFORMED));
            }
            self.columns.read(&record, row, lines.is_some())
        })
    }
}

const FORMATS: [(&str, &str, [&str; 5]); 3] = [
    (
        "es-v1",
        "%d/%m/%Y",
        ["fecha", "concepto", "importe", "cargo", "abono"],
    ),
    (
        "fr-v1",
        "%d/%m/%Y",
        ["date", "libellé", "montant", "débit", "crédit"],
    ),
    (
        "de-v1",
        "%d.%m.%Y",
        ["buchungstag", "verwendungszweck", "betrag", "soll", "haben"],
    ),
];

impl<'a> Columns<'a> {
    fn manual(headers: &StringRecord, profile: &'a ImportProfile) -> Result<Self, ImportError> {
        // A saved profile still uses exact column names, including case.
        let find = |name: &str| headers.iter().position(|header| header == name);
        let required = [
            profile.date_column.as_str(),
            profile.description_column.as_str(),
            profile.amount_column.as_str(),
        ];
        let [Some(date), Some(description), Some(amount)] = required.map(find) else {
            let mut missing: Vec<_> = required
                .into_iter()
                .filter(|name| find(name).is_none())
                .collect();
            missing.sort_unstable();
            missing.dedup();
            return Err(issue(
                "headers",
                None,
                format!("Faltan columnas del perfil: {}.", missing.join(", ")),
            ));
        };
        Ok(Self {
            template: None,
            date_format: &profile.date_format,
            date,
            value_date: None,
            invert: false,
            description,
            amount: Amount::Signed(amount),
            category: find(&profile.category_column),
            subcategory: find(&profile.subcategory_column),
            fees: false,
        })
    }

    fn detect(headers: &Headers) -> Result<Self, ImportError> {
        // Even a second known amount column would require guessing which to use.
        let mut candidates = FORMATS
            .into_iter()
            .filter(|(_, _, names)| names.iter().any(|&name| headers.contains_key(name)));
        let (template, date_format, [date, description, signed, debit, credit]) =
            candidates.next().ok_or_else(invalid_headers)?;
        if candidates.next().is_some() {
            return Err(invalid_headers());
        }
        let column = |name: &str| headers.get(name).copied();
        let amount = match (column(signed), column(debit), column(credit)) {
            (Some(i), None, None) => Amount::Signed(i),
            (None, Some(d), Some(c)) => Amount::Split(d, c),
            _ => return Err(invalid_headers()),
        };
        Ok(Self {
            template: Some(template),
            date_format,
            date: column(date).ok_or_else(invalid_headers)?,
            value_date: None,
            invert: false,
            description: column(description).ok_or_else(invalid_headers)?,
            amount,
            category: None,
            subcategory: None,
            fees: unique_column(headers, &["comisión", "frais", "gebühr", "fees"])?.is_some(),
        })
    }

    fn read(&self, record: &StringRecord, row: usize, inspected: bool) -> Result<Row, ImportError> {
        let cell = |i| {
            record
                .get(i)
                .map(|s| s.trim_matches(is_python_whitespace))
                .ok_or_else(|| issue("malformed", Some(row), MALFORMED))
        };
        let money = |value: &str| {
            let grouped;
            let value = if self.template.is_some() && value.contains('\u{202f}') {
                grouped = value.replace('\u{202f}', " ");
                grouped.as_str()
            } else {
                value
            };
            let (cents, text) = parse_amount(value, row)
                .map_err(|error| issue("amount", Some(row), error.to_string()))?;
            // The manual parser accepts trailing fractional zeros. For a detected
            // statement, "1.230" could mean either 1.23 or 1230. Never guess.
            if (self.template.is_some() || inspected)
                && text
                    .split_once('.')
                    .is_some_and(|(_, digits)| digits.len() > 2)
            {
                return Err(issue(
                    "amount",
                    Some(row),
                    format!("Comprueba los separadores del importe en la fila {row}."),
                ));
            }
            Ok((cents, text))
        };
        let (amount_cents, amount_text) = match self.amount {
            Amount::Signed(i) => money(cell(i)?)?,
            Amount::Split(debit, credit) => {
                let side = |i| match cell(i)? {
                    "" => Ok((0, String::new())),
                    value => money(value),
                };
                match (side(debit)?, side(credit)?) {
                    ((d, text), (0, _)) if d > 0 => (-d, text),
                    ((0, _), (c, text)) if c > 0 => (c, text),
                    _ => {
                        return Err(issue(
                            "split",
                            Some(row),
                            format!("La fila {row} requiere un solo cargo o abono positivo."),
                        ));
                    }
                }
            }
        };
        if amount_cents.unsigned_abs() > 99_999_999_999_999 {
            return Err(issue(
                "amount",
                Some(row),
                format!("La fila {row} tiene un importe fuera del rango permitido."),
            ));
        }
        if amount_cents == 0 {
            return Err(issue(
                "amount",
                Some(row),
                format!("La fila {row} tiene un importe cero."),
            ));
        }
        let read_date = |raw_date: &str| -> Result<(String, bool), ImportError> {
            let invalid_date = || {
                issue(
                    "date",
                    Some(row),
                    format!("La fecha de la fila {row} no es válida."),
                )
            };
            Ok(if self.template.is_some() {
                let date = NaiveDate::parse_from_str(raw_date, self.date_format)
                    .ok()
                    .filter(|date| {
                        (1..=9999).contains(&date.year())
                            && date.format(self.date_format).to_string() == raw_date
                    })
                    .ok_or_else(invalid_date)?;
                (
                    date.to_string(),
                    date.day() <= 12 && date.day() != date.month(),
                )
            } else {
                (
                    parse_date(raw_date, self.date_format).map_err(|_| invalid_date())?,
                    false,
                )
            })
        };
        let (date, ambiguous_date) = read_date(cell(self.date)?)?;
        let (value_date, value_ambiguous) = match self.value_date.map(cell).transpose()? {
            Some(value) if !value.is_empty() => {
                let (date, ambiguous) = read_date(value)?;
                (Some(date), ambiguous)
            }
            _ => (None, false),
        };
        let description: String = cell(self.description)?.chars().take(180).collect();
        if (self.template.is_some() || inspected) && description.is_empty() {
            return Err(issue(
                "description",
                Some(row),
                format!("Falta el concepto de la fila {row}."),
            ));
        }
        let optional = |column: Option<usize>| {
            column
                .and_then(|i| record.get(i))
                .unwrap_or_default()
                .to_owned()
        };
        let categories = (self.category.is_some() || self.subcategory.is_some())
            .then(|| (optional(self.category), optional(self.subcategory)));
        if inspected && let Some((parent, child)) = &categories {
            crate::category_names(parent, child)
                .map_err(|e| issue("category", Some(row), e.to_string()))?;
        }
        Ok(Row {
            data: PreviewRow {
                row,
                date,
                description,
                amount_cents: if self.invert {
                    -amount_cents
                } else {
                    amount_cents
                },
            },
            amount_text,
            categories,
            ambiguous_date: ambiguous_date || value_ambiguous,
            value_date,
        })
    }
}
