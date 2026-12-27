//! Per-file column choices. Inspection and upload open the same reader. Never
//! materialize all the transactions in memory just to display a sample.
use super::{
    Amount, Columns, CsvReader, FORMATS, Headers, ImportError, ImportProfile, Lines, PreviewRow,
    check_record, empty, indexed, invalid_headers, records, unique_column,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields, default)]
pub struct Layout {
    header: Option<u32>,
    delimiter: Option<String>,
    format: Option<String>,
    fields: Option<Fields>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields, default)]
struct Fields {
    date: Option<usize>,
    value_date: Option<usize>,
    description: Option<usize>,
    amount: Option<usize>,
    debit: Option<usize>,
    credit: Option<usize>,
    currency: Option<usize>,
    invert: bool,
}

#[derive(Serialize)]
struct Sample {
    #[serde(flatten)]
    data: PreviewRow,
    value_date: Option<String>,
}

#[derive(Default, Serialize)]
pub struct Inspection {
    layout: Layout,
    headers: Vec<String>,
    suggested_header: Option<u32>,
    currency_locked: bool,
    fees: bool,
    mapped: bool,
    ambiguous_dates: bool,
    row_count: usize,
    blocked: usize,
    blanks: usize,
    blank_lines: String,
    issues: BTreeMap<&'static str, String>,
    debits: String,
    credits: String,
    rows: Vec<Sample>,
    pub first: Option<String>,
    pub last: Option<String>,
}

impl Inspection {
    pub fn ready(&self) -> bool {
        self.mapped && self.blocked == 0 && self.row_count > 0
    }
}

fn suggested(
    lookup: &Headers,
    headers: &csv::StringRecord,
    profile: Option<&ImportProfile>,
    format: &str,
) -> Fields {
    let optional = |names: &[&str]| unique_column(lookup, names).ok().flatten();
    let value_date = optional(&[
        "fecha valor",
        "fecha de valor",
        "date de valeur",
        "valuta",
        "wertstellung",
        "value date",
    ]);
    if let Some(p) = profile {
        let find = |name| headers.iter().position(|h| h == name);
        let date = find(p.date_column.as_str());
        return Fields {
            date,
            value_date: value_date.filter(|i| Some(*i) != date),
            description: find(p.description_column.as_str()),
            amount: find(p.amount_column.as_str()),
            ..Default::default()
        };
    }
    // An amount column from another known template needs an explicit choice.
    let mixed = FORMATS
        .iter()
        .any(|(id, _, keys)| *id != format && keys.iter().any(|&k| lookup.contains_key(k)));
    let names = FORMATS
        .iter()
        .find(|f| f.0 == format)
        .expect("known format")
        .2;
    let [date, description, amount, debit, credit] = names.map(|k| lookup.get(k).copied());
    let competing = mixed || (amount.is_some() && (debit.is_some() || credit.is_some()));
    Fields {
        date: if format == "es-v1" {
            optional(&[
                "fecha",
                "fecha operación",
                "fecha de operación",
                "fecha operacion",
                "fecha de operacion",
            ])
        } else {
            date
        },
        value_date,
        description,
        amount: amount.filter(|_| !competing),
        debit: debit.filter(|_| !competing),
        credit: credit.filter(|_| !competing),
        ..Default::default()
    }
}

// Compress consecutive line numbers so a statement in the wrong currency
// yields one range rather than thousands of identical messages.
fn ranges(lines: &[u32]) -> String {
    use std::fmt::Write;
    let mut list = String::new();
    let mut iter = lines.iter().copied().peekable();
    while let Some(first) = iter.next() {
        let mut last = first;
        while iter.peek() == Some(&(last + 1)) {
            iter.next();
            last += 1;
        }
        if !list.is_empty() {
            list.push_str(", ");
        }
        let _ = write!(list, "{first}");
        if last != first {
            let _ = write!(list, "–{last}");
        }
    }
    list
}

fn prepare<'a>(
    name: &str,
    content: &[u8],
    profile: Option<&'a ImportProfile>,
    layout: Layout,
) -> Result<(Inspection, Option<CsvReader<'a>>), ImportError> {
    let mut lines = Lines::default();
    let delimiter = layout
        .delimiter
        .unwrap_or_else(|| profile.map_or(";", |p| &p.delimiter).to_owned());
    let mut records = records(name, content, &delimiter, Some(&mut lines))?;
    let header = layout.header.unwrap_or(1);
    if lines.starts.is_empty() {
        return Err(empty());
    }
    let initial = layout.header.is_none() && layout.fields.is_none();
    // An introductory line is not necessarily a header. Only an explicit
    // choice may skip rows, including a blank first line.
    let (headers, remaining) = match lines.starts.binary_search(&header) {
        Ok(at) => (
            check_record(records.nth(at).ok_or_else(empty)?, header as usize)?,
            at + 1,
        ),
        Err(_) if initial => (csv::StringRecord::new(), 0),
        Err(_) => return Err(invalid_headers()),
    };
    let (index, currency) = match indexed(&headers) {
        Ok(found) => found,
        Err(_) if initial => (Headers::new(), None),
        Err(error) => return Err(error),
    };
    let detect = Columns::detect(&index).ok().and_then(|c| c.template);
    let auto = layout.fields.is_none();
    let format = match (profile, layout.format.as_deref()) {
        (Some(_), None | Some("profile")) => "profile",
        (None, None) => detect.unwrap_or("es-v1"),
        (None, Some(f)) if FORMATS.iter().any(|entry| entry.0 == f) => f,
        _ => return Err(invalid_headers()),
    };
    let mut fields = layout
        .fields
        .unwrap_or_else(|| suggested(&index, &headers, profile, format));
    if let Some(i) = currency {
        if fields.currency.is_some_and(|c| c != i) {
            return Err(invalid_headers());
        }
        fields.currency = Some(i);
    }
    let mapped = if index.is_empty() {
        None
    } else {
        columns(&fields, profile, format, &headers, &index)
    };
    let mut inspection = Inspection {
        headers: headers
            .iter()
            .map(|h| h.chars().take(80).collect())
            .collect(),
        row_count: lines.starts.len() - remaining,
        currency_locked: currency.is_some(),
        mapped: mapped.is_some(),
        fees: unique_column(&index, &["comisión", "frais", "gebühr", "fees"])?.is_some(),
        layout: Layout {
            header: Some(header),
            delimiter: Some(delimiter),
            format: Some(format.to_owned()),
            fields: Some(fields),
        },
        ..Default::default()
    };
    let blanks = &lines.blanks[lines.blanks.partition_point(|&b| b < header)..];
    inspection.blanks = blanks.len();
    inspection.blank_lines = ranges(blanks);
    let Some(columns) = mapped else {
        if auto {
            for (record, &line) in records.take(16).zip(&lines.starts[remaining..]) {
                let Ok(record) = record else { break };
                let Ok((index, _)) = indexed(&record) else {
                    continue;
                };
                if profile.map_or_else(
                    || {
                        Columns::detect(&index).is_ok()
                            || columns(
                                &suggested(&index, &record, None, "es-v1"),
                                None,
                                "es-v1",
                                &record,
                                &index,
                            )
                            .is_some()
                    },
                    |p| Columns::manual(&record, p).is_ok(),
                ) {
                    inspection.suggested_header = Some(line);
                    break;
                }
            }
        }
        if index.is_empty() && inspection.suggested_header.is_none() {
            return Err(invalid_headers());
        }
        return Ok((inspection, None));
    };
    if records.peek().is_none() {
        return Err(empty());
    }
    let mut starts = lines.starts.into_iter();
    starts.nth(remaining - 1);
    let currency = inspection.layout.fields.as_ref().and_then(|f| f.currency);
    Ok((
        inspection,
        Some(CsvReader {
            records,
            lines: Some(starts),
            width: headers.len(),
            currency,
            columns,
        }),
    ))
}

fn columns<'a>(
    f: &Fields,
    profile: Option<&'a ImportProfile>,
    format: &str,
    headers: &csv::StringRecord,
    index: &Headers,
) -> Option<Columns<'a>> {
    let amount = match (f.amount, f.debit, f.credit) {
        (Some(i), None, None) => Amount::Signed(i),
        (None, Some(d), Some(c)) if !f.invert => Amount::Split(d, c),
        _ => return None,
    };
    let category_column = |name| headers.iter().position(|h| h == name);
    let category = profile.and_then(|p| category_column(p.category_column.as_str()));
    let subcategory = profile.and_then(|p| category_column(p.subcategory_column.as_str()));
    let mut seen = HashSet::new();
    for col in [
        f.date,
        f.description,
        f.amount,
        f.debit,
        f.credit,
        f.currency,
        f.value_date,
        category,
        subcategory,
    ]
    .into_iter()
    .flatten()
    {
        if col >= headers.len() || !seen.insert(col) {
            return None;
        }
    }
    let (template, date_format) = match profile {
        Some(p) => (None, p.date_format.as_str()),
        None => {
            let (id, fmt, _) = FORMATS.into_iter().find(|e| e.0 == format)?;
            (Some(id), fmt)
        }
    };
    Some(Columns {
        template,
        date_format,
        date: f.date?,
        description: f.description?,
        amount,
        category,
        subcategory,
        value_date: f.value_date,
        invert: f.invert,
        fees: unique_column(index, &["comisión", "frais", "gebühr", "fees"])
            .ok()?
            .is_some(),
    })
}

pub fn inspect_statement(
    name: &str,
    content: &[u8],
    profile: Option<(&ImportProfile, &rusqlite::Transaction<'_>)>,
    layout: Layout,
) -> Result<Inspection, ImportError> {
    let (mut scan, reader) = prepare(name, content, profile.map(|(p, _)| p), layout)?;
    let Some(reader) = reader else {
        return Ok(scan);
    };
    let mut paths = HashMap::new();
    let mut failures = BTreeMap::<_, Vec<u32>>::new();
    let (mut debits, mut credits) = (0i128, 0i128);
    let mut count = 0;
    for result in reader.rows() {
        count += 1;
        let row = match result {
            Ok(row) => row,
            Err(ImportError::Csv(crate::CsvIssue {
                reason,
                row: Some(line),
                ..
            })) => {
                scan.blocked += 1;
                failures.entry(reason).or_default().push(line as u32);
                continue;
            }
            Err(error) => return Err(error),
        };
        if let (Some((_, tx)), Some((parent, child))) = (profile, row.categories) {
            let kind = if row.data.amount_cents < 0 {
                "expense"
            } else {
                "income"
            };
            let path = (kind, parent, child);
            let valid = match paths.get(&path) {
                Some(valid) => *valid,
                None => {
                    let valid = match crate::resolve(
                        tx,
                        kind,
                        &path.1,
                        &path.2,
                        crate::CategoryMode::Inspect,
                    ) {
                        Ok(_) => true,
                        Err(ImportError::Invalid(_)) => false,
                        Err(error) => return Err(error),
                    };
                    paths.insert(path, valid);
                    valid
                }
            };
            if !valid {
                scan.blocked += 1;
                failures
                    .entry("category")
                    .or_default()
                    .push(row.data.row as u32);
                continue;
            }
        }
        scan.ambiguous_dates |= row.ambiguous_date;
        let amount = row.data.amount_cents;
        if amount < 0 {
            debits -= amount;
        } else {
            credits += amount;
        }
        let date = &row.data.date;
        if scan.first.as_ref().is_none_or(|d| d > date) {
            scan.first = Some(date.clone());
        }
        if scan.last.as_ref().is_none_or(|d| d < date) {
            scan.last = Some(date.clone());
        }
        if scan.rows.len() < 3 {
            scan.rows.push(Sample {
                data: row.data,
                value_date: row.value_date,
            });
        }
    }
    if count != scan.row_count {
        return Err(invalid_headers());
    }
    scan.debits = debits.to_string();
    scan.credits = credits.to_string();
    scan.issues = failures
        .into_iter()
        .map(|(k, lines)| (k, ranges(&lines)))
        .collect();
    Ok(scan)
}

pub fn queue_statement(
    tx: &rusqlite::Transaction<'_>,
    account: i64,
    profile: Option<&ImportProfile>,
    name: &str,
    content: &[u8],
    layout: Layout,
) -> Result<crate::ImportedBatch, ImportError> {
    let (scan, reader) = prepare(name, content, profile, layout)?;
    let batch = crate::insert_batch(
        tx,
        account,
        profile.map(|p| p.id),
        name,
        reader.ok_or_else(invalid_headers)?,
    )?;
    if batch.rows.len() != scan.row_count {
        return Err(invalid_headers());
    }
    Ok(batch)
}
