//! Native XLSX export for the Django finance database.
//!
//! The exporter reads one borrowed SQLite snapshot and delegates metrics,
//! balances, signs, and refunds to the shared `backend-rust` domain crate.

use backend_rust::dashboard_metrics::dashboard_metrics;
use backend_rust::ledger::{self, balances::account_balances};
use chrono::Utc;
use rusqlite::Connection;
use rust_xlsxwriter::{Format, FormatPattern, Workbook, Worksheet, XlsxError};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

const MAX_SELECTED_IDS: usize = 100;

#[derive(Debug, Deserialize)]
pub struct ExportRequest {
    /// Raw comma-separated IDs from the existing `transaction_ids` request value.
    /// `None` and the empty string mean complete export.
    #[serde(default)]
    pub transaction_ids: Option<String>,
}

#[derive(Debug)]
pub struct MovementFinancials {
    signed_amount: ledger::Cents,
    pub refund: Option<RefundFinancials>,
}

#[derive(Clone, Debug)]
pub struct RefundFinancials {
    pub applied: ledger::Cents,
    pub extra: ledger::Cents,
}

type MovementFinancialMap = BTreeMap<i64, MovementFinancials>;
type AccountBalanceMap = BTreeMap<i64, ledger::Cents>;

#[derive(Debug, Serialize)]
pub struct ExportError {
    pub code: &'static str,
    pub message: String,
}

impl ExportError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for ExportError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ExportError {}

#[derive(Debug)]
struct Movement {
    id: i64,
    date: String,
    account_name: String,
    kind: String,
    description: String,
    category: String,
    refund_for_id: Option<i64>,
    refund_purchase: String,
    source: String,
    notes: String,
    tags: String,
}

#[derive(Debug)]
struct Allocation {
    transaction_id: i64,
    date: String,
    account_name: String,
    kind: String,
    description: String,
    category: String,
    amount: f64,
    position: i64,
}

#[derive(Debug)]
struct AccountRow {
    id: i64,
    name: String,
    kind: String,
    opening_balance: f64,
    active: bool,
}

#[derive(Debug)]
struct BudgetRow {
    month: String,
    category: String,
    limit: f64,
}

#[derive(Debug)]
struct RecurringRow {
    name: String,
    kind: String,
    amount: f64,
    account: String,
    category: String,
    frequency: String,
    active: bool,
}

/// Render from one caller-owned SQLite snapshot.
///
/// A caller-owned transaction is accepted through deref coercion; full exports
/// calculate dashboard metrics before reading any workbook rows on that snapshot.
pub fn export_xlsx(
    connection: &Connection,
    request: &ExportRequest,
) -> Result<Vec<u8>, ExportError> {
    let selected_ids = parse_selection(request.transaction_ids.as_deref())?;
    let _snapshot = ledger::read_snapshot(connection)?;
    ledger::calendar::use_ledger_zone(connection)?;
    let selected = selected_ids.is_some();

    let metrics = if selected {
        None
    } else {
        Some(
            dashboard_metrics(connection, None, &local_today())
                .map_err(|error| ExportError::new("METRICS_ERROR", error.to_string()))?
                .summary_metrics(),
        )
    };

    let movements = query_movements(connection, selected_ids.as_deref())?;
    if selected_ids
        .as_ref()
        .is_some_and(|ids| movements.len() != ids.len())
    {
        return Err(ExportError::new(
            "UNAVAILABLE_TRANSACTION",
            "Uno de los movimientos seleccionados ya no está disponible.",
        ));
    }
    let (finance_by_id, account_balances) =
        compute_financials(connection, &movements, selected_ids.as_deref())?;
    let mut workbook = Workbook::new();
    let header_format = Format::new()
        .set_bold()
        .set_font_color("FFFFFF")
        .set_background_color("3478F6")
        .set_pattern(FormatPattern::Solid);

    let summary = workbook.add_worksheet().set_name("Resumen")?;
    let mut summary_rows = vec![vec![
        Cell::Text("Métrica".into()),
        Cell::Text("Valor".into()),
    ]];
    if selected {
        let net = movements
            .iter()
            .try_fold(0_i128, |total, movement| {
                total.checked_add(finance_by_id[&movement.id].signed_amount)
            })
            .ok_or_else(|| {
                ExportError::new("LEDGER_ERROR", "El importe seleccionado excede el rango.")
            })?;
        summary_rows.push(vec![
            Cell::Text("Movimientos seleccionados".into()),
            Cell::Integer(movements.len() as i64),
        ]);
        summary_rows.push(vec![
            Cell::Text("Importe neto seleccionado".into()),
            Cell::Number(cents_to_number(net)),
        ]);
    } else {
        let metrics = metrics.as_ref().expect("full exports calculate metrics");
        for (label, value) in [
            ("Saldo registrado", metrics.total_balance),
            ("Ingresos del mes", metrics.income),
            ("Gastos del mes", metrics.expense),
            ("Resultado del mes", metrics.net_savings),
            ("Aportes a ahorro", metrics.savings_contributions),
            ("Compromisos pendientes", metrics.commitments),
            ("Margen mensual previsto", metrics.safe_to_spend),
        ] {
            summary_rows.push(vec![
                Cell::Text(label.into()),
                Cell::Number(cents_to_number(value)),
            ]);
        }
    }
    write_sheet(summary, &summary_rows, &header_format)?;

    let movement_rows = movement_rows(&movements, &finance_by_id);
    let movement_headers = [
        "Fecha",
        "Cuenta",
        "Tipo",
        "Concepto",
        "Categoría",
        "Importe",
        "ID movimiento",
        "Origen",
        "Compra de origen",
        "Reembolso aplicado",
        "Excedente reembolso",
        "Notas",
        "Etiquetas",
    ];
    let sheet = workbook.add_worksheet().set_name("Movimientos")?;
    write_sheet(
        sheet,
        &rows_with_headers(&movement_headers, movement_rows),
        &header_format,
    )?;

    if !selected {
        let accounts = query_accounts(connection)?;
        for account in &accounts {
            if !account_balances.contains_key(&account.id) {
                return Err(ExportError::new(
                    "DATABASE_ERROR",
                    format!("Falta el saldo calculado de la cuenta {}.", account.id),
                ));
            }
        }
        let account_rows = accounts
            .into_iter()
            .map(|account| {
                vec![
                    Cell::Text(excel_safe(&account.name)),
                    Cell::Text(account_kind(&account.kind).into()),
                    Cell::Number(account.opening_balance),
                    Cell::Number(cents_to_number(account_balances[&account.id])),
                    Cell::Boolean(account.active),
                ]
            })
            .collect();
        let headers = ["Cuenta", "Tipo", "Saldo inicial", "Saldo actual", "Activa"];
        let sheet = workbook.add_worksheet().set_name("Cuentas")?;
        write_sheet(
            sheet,
            &rows_with_headers(&headers, account_rows),
            &header_format,
        )?;

        let budget_rows = query_budgets(connection)?
            .into_iter()
            .map(|item| {
                vec![
                    Cell::Text(item.month),
                    Cell::Text(excel_safe(&item.category)),
                    Cell::Number(item.limit),
                ]
            })
            .collect();
        let headers = ["Mes", "Categoría", "Límite"];
        let sheet = workbook.add_worksheet().set_name("Presupuestos")?;
        write_sheet(
            sheet,
            &rows_with_headers(&headers, budget_rows),
            &header_format,
        )?;

        let recurring_rows = query_recurring(connection)?
            .into_iter()
            .map(|rule| {
                vec![
                    Cell::Text(excel_safe(&rule.name)),
                    Cell::Text(rule_kind(&rule.kind).into()),
                    Cell::Number(rule.amount),
                    Cell::Text(excel_safe(&rule.account)),
                    Cell::Text(excel_safe(&rule.category)),
                    Cell::Text(frequency(&rule.frequency).into()),
                    Cell::Boolean(rule.active),
                ]
            })
            .collect();
        let headers = [
            "Nombre",
            "Tipo",
            "Importe",
            "Cuenta",
            "Categoría",
            "Frecuencia",
            "Activo",
        ];
        let sheet = workbook.add_worksheet().set_name("Recurrentes")?;
        write_sheet(
            sheet,
            &rows_with_headers(&headers, recurring_rows),
            &header_format,
        )?;
    }

    let allocations = query_allocations(connection, selected_ids.as_deref())?;
    if !allocations.is_empty() {
        let rows = allocations
            .into_iter()
            .map(|item| {
                vec![
                    Cell::Integer(item.transaction_id),
                    Cell::Text(item.date),
                    Cell::Text(excel_safe(&item.account_name)),
                    Cell::Text(rule_kind(&item.kind).into()),
                    Cell::Text(excel_safe(&item.description)),
                    Cell::Text(excel_safe(&item.category)),
                    Cell::Number(item.amount),
                    Cell::Integer(item.position),
                ]
            })
            .collect();
        let headers = [
            "ID movimiento",
            "Fecha",
            "Cuenta",
            "Tipo",
            "Concepto",
            "Categoría",
            "Importe asignado",
            "Posición",
        ];
        let sheet = workbook.add_worksheet().set_name("Partidas")?;
        write_sheet(sheet, &rows_with_headers(&headers, rows), &header_format)?;
    }

    workbook.save_to_buffer().map_err(Into::into)
}

#[derive(Debug)]
enum Cell {
    Text(String),
    Number(f64),
    Integer(i64),
    Boolean(bool),
}

fn parse_selection(value: Option<&str>) -> Result<Option<Vec<i64>>, ExportError> {
    let Some(value) = value.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let mut ids = Vec::new();
    let mut seen = BTreeSet::new();
    for part in value.split(',').filter(|part| !part.is_empty()) {
        let part = part.trim();
        let digits = part.strip_prefix(['+', '-']).unwrap_or(part);
        if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(ExportError::new(
                "INVALID_SELECTION",
                "La selección de movimientos no es válida.",
            ));
        }
        let id = part.parse::<i64>().map_err(|_| {
            ExportError::new(
                "UNAVAILABLE_TRANSACTION",
                "Uno de los movimientos seleccionados ya no está disponible.",
            )
        })?;
        if seen.insert(id) {
            ids.push(id);
        }
    }
    if ids.is_empty() || ids.len() > MAX_SELECTED_IDS {
        return Err(ExportError::new(
            "INVALID_SELECTION",
            "Selecciona entre 1 y 100 movimientos para exportar.",
        ));
    }
    Ok(Some(ids))
}

fn compute_financials(
    connection: &Connection,
    movements: &[Movement],
    selected: Option<&[i64]>,
) -> Result<(MovementFinancialMap, AccountBalanceMap), ExportError> {
    let targets = movements
        .iter()
        .filter_map(|row| {
            row.refund_for_id
                .or_else(|| (row.kind == "expense").then_some(row.id))
        })
        .collect();
    let entries = ledger::reporting::workbook(connection, selected, &targets)?;
    let mut linked_refunds = Vec::new();
    for row in entries.values() {
        let Some(id) = row.refund_target() else {
            continue;
        };
        if selected.is_some() && !targets.contains(&id) {
            continue;
        }
        let expense = entries.get(&id).ok_or_else(|| {
            ExportError::new(
                "DATABASE_ERROR",
                "No se pudo leer la compra de un reembolso.",
            )
        })?;
        linked_refunds.push(row.linked_to(expense));
    }
    let refunds = ledger::allocate_refunds(&linked_refunds)
        .map_err(|error| ExportError::new("LEDGER_ERROR", error.to_string()))?;
    let refund_by_id: BTreeMap<_, _> = refunds
        .into_iter()
        .map(|allocation| {
            (
                allocation.refund.id,
                RefundFinancials {
                    applied: allocation.applied,
                    extra: allocation.extra,
                },
            )
        })
        .collect();

    let mut financials = BTreeMap::new();
    for movement in movements {
        let ledger_movement = &entries
            .get(&movement.id)
            .ok_or_else(|| {
                ExportError::new(
                    "DATABASE_ERROR",
                    "No se pudo leer un movimiento del ledger.",
                )
            })?
            .movement;
        let signed_amount = ledger::signed_amount(&ledger_movement.kind, ledger_movement.amount)
            .map_err(|error| ExportError::new("LEDGER_ERROR", error.to_string()))?;
        financials.insert(
            movement.id,
            MovementFinancials {
                signed_amount,
                refund: refund_by_id.get(&movement.id).cloned(),
            },
        );
    }

    let account_balances = if selected.is_none() {
        // None at the balance API means active accounts only. The workbook includes inactive ones.
        let ids = connection
            .prepare("SELECT id FROM ledger_account")?
            .query_map([], |row| row.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        account_balances(connection, Some(&ids))
            .map_err(|error| ExportError::new("LEDGER_ERROR", error.to_string()))?
    } else {
        BTreeMap::new()
    };

    Ok((financials, account_balances))
}

fn cents_to_number(cents: ledger::Cents) -> f64 {
    cents as f64 / 100.0
}

fn local_today() -> String {
    ledger::calendar::madrid_date(Utc::now())
        .format("%Y-%m-%d")
        .to_string()
}

fn export_rows<T>(
    connection: &Connection,
    selected_ids: Option<&[i64]>,
    select: &str,
    order: &str,
    mapper: impl FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
) -> rusqlite::Result<Vec<T>> {
    let ids = selected_ids.map(|ids| serde_json::json!(ids).to_string());
    let filter = if ids.is_some() {
        "AND t.id IN (SELECT value FROM json_each(?1))"
    } else {
        ""
    };
    connection
        .prepare(&format!(
            "{select} WHERE t.archived = 0 {filter} ORDER BY t.date DESC, t.created_at DESC{order}"
        ))?
        .query_map(rusqlite::params_from_iter(ids), mapper)?
        .collect()
}

fn query_movements(
    connection: &Connection,
    selected_ids: Option<&[i64]>,
) -> rusqlite::Result<Vec<Movement>> {
    let sql =
        "SELECT t.id, t.date, a.name, t.kind, t.description,
                COALESCE(CASE WHEN parent.name IS NULL THEN category.name ELSE parent.name || ' · ' || category.name END, ''),
                t.refund_for_id, refund.date, refund.description, t.source, t.notes,
                COALESCE((SELECT group_concat(name, ', ') FROM (
                    SELECT tag.name AS name FROM ledger_transaction_tags AS link
                    JOIN ledger_tag AS tag ON tag.id = link.tag_id
                    WHERE link.transaction_id = t.id ORDER BY tag.name
                )), '')
         FROM ledger_transaction AS t
         JOIN ledger_account AS a ON a.id = t.account_id
         LEFT JOIN ledger_category AS category ON category.id = t.category_id
         LEFT JOIN ledger_category AS parent ON parent.id = category.parent_id
         LEFT JOIN ledger_transaction AS refund ON refund.id = t.refund_for_id";
    let mapper = |row: &rusqlite::Row<'_>| -> rusqlite::Result<Movement> {
        let refund_for_id: Option<i64> = row.get(6)?;
        let refund_date: Option<String> = row.get(7)?;
        let refund_description: Option<String> = row.get(8)?;
        Ok(Movement {
            id: row.get(0)?,
            date: row.get(1)?,
            account_name: row.get(2)?,
            kind: row.get(3)?,
            description: row.get(4)?,
            category: row.get(5)?,
            refund_for_id,
            refund_purchase: match (refund_for_id, refund_date, refund_description) {
                (Some(_), Some(date), Some(description)) => {
                    format!("{date} · {}", excel_safe(&description))
                }
                _ => String::new(),
            },
            source: row.get(9)?,
            notes: row.get(10)?,
            tags: row.get(11)?,
        })
    };
    export_rows(connection, selected_ids, sql, "", mapper)
}

fn query_allocations(
    connection: &Connection,
    selected_ids: Option<&[i64]>,
) -> rusqlite::Result<Vec<Allocation>> {
    let sql =
        "SELECT t.id, t.date, a.name, t.kind, t.description,
                COALESCE(CASE WHEN parent.name IS NULL THEN category.name ELSE parent.name || ' · ' || category.name END, ''),
                allocation.amount, allocation.position
         FROM ledger_transactionallocation AS allocation
         JOIN ledger_transaction AS t ON t.id = allocation.transaction_id
         JOIN ledger_account AS a ON a.id = t.account_id
         LEFT JOIN ledger_category AS category ON category.id = allocation.category_id
         LEFT JOIN ledger_category AS parent ON parent.id = category.parent_id";
    let mapper = |row: &rusqlite::Row<'_>| -> rusqlite::Result<Allocation> {
        Ok(Allocation {
            transaction_id: row.get(0)?,
            date: row.get(1)?,
            account_name: row.get(2)?,
            kind: row.get(3)?,
            description: row.get(4)?,
            category: row.get(5)?,
            amount: decimal(row, 6)?,
            position: row.get(7)?,
        })
    };
    export_rows(
        connection,
        selected_ids,
        sql,
        ", allocation.position, allocation.id",
        mapper,
    )
}

fn query_accounts(connection: &Connection) -> rusqlite::Result<Vec<AccountRow>> {
    connection
        .prepare(
            "SELECT id, name, kind, opening_balance, active FROM ledger_account ORDER BY name",
        )?
        .query_map([], |row| {
            Ok(AccountRow {
                id: row.get(0)?,
                name: row.get(1)?,
                kind: row.get(2)?,
                opening_balance: decimal(row, 3)?,
                active: row.get::<_, i64>(4)? != 0,
            })
        })?
        .collect::<Result<Vec<_>, _>>()
}

fn query_budgets(connection: &Connection) -> rusqlite::Result<Vec<BudgetRow>> {
    connection.prepare(
        "SELECT budget.month, category.name, parent.name, budget.\"limit\"
         FROM ledger_budget AS budget JOIN ledger_category AS category ON category.id = budget.category_id
         LEFT JOIN ledger_category AS parent ON parent.id = category.parent_id
         ORDER BY budget.month DESC, category.name"
    )?.query_map([], |row| {
        let name: String = row.get(1)?;
        let parent: Option<String> = row.get(2)?;
        Ok(BudgetRow { month: row.get(0)?, category: category_name(parent.as_deref(), &name), limit: decimal(row, 3)? })
    })?.collect::<Result<Vec<_>, _>>()
}

fn query_recurring(connection: &Connection) -> rusqlite::Result<Vec<RecurringRow>> {
    connection
        .prepare(
            "SELECT rule.name, rule.kind, rule.amount, account.name, category.name, parent.name,
                rule.frequency, rule.active
         FROM ledger_recurringrule AS rule
         JOIN ledger_account AS account ON account.id = rule.account_id
         JOIN ledger_category AS category ON category.id = rule.category_id
         LEFT JOIN ledger_category AS parent ON parent.id = category.parent_id
         ORDER BY rule.day_of_month, rule.name",
        )?
        .query_map([], |row| {
            let category: String = row.get(4)?;
            let parent: Option<String> = row.get(5)?;
            Ok(RecurringRow {
                name: row.get(0)?,
                kind: row.get(1)?,
                amount: decimal(row, 2)?,
                account: row.get(3)?,
                category: category_name(parent.as_deref(), &category),
                frequency: row.get(6)?,
                active: row.get::<_, i64>(7)? != 0,
            })
        })?
        .collect::<Result<Vec<_>, _>>()
}

fn movement_rows(movements: &[Movement], financials: &MovementFinancialMap) -> Vec<Vec<Cell>> {
    movements
        .iter()
        .map(|movement| {
            let financial = &financials[&movement.id];
            let refund = financial.refund.as_ref();
            vec![
                Cell::Text(movement.date.clone()),
                Cell::Text(excel_safe(&movement.account_name)),
                Cell::Text(
                    if movement.refund_for_id.is_some() {
                        "Reembolso de gasto"
                    } else {
                        movement_kind(&movement.kind)
                    }
                    .into(),
                ),
                Cell::Text(excel_safe(&movement.description)),
                Cell::Text(excel_safe(&movement.category)),
                Cell::Number(cents_to_number(financial.signed_amount)),
                Cell::Integer(movement.id),
                Cell::Text(source(&movement.source).into()),
                Cell::Text(excel_safe(&movement.refund_purchase)),
                refund
                    .map(|value| Cell::Number(cents_to_number(value.applied)))
                    .unwrap_or_else(|| Cell::Text(String::new())),
                refund
                    .map(|value| Cell::Number(cents_to_number(value.extra)))
                    .unwrap_or_else(|| Cell::Text(String::new())),
                Cell::Text(excel_safe(&movement.notes)),
                Cell::Text(excel_safe(&movement.tags)),
            ]
        })
        .collect()
}

fn rows_with_headers(headers: &[&str], rows: Vec<Vec<Cell>>) -> Vec<Vec<Cell>> {
    let mut result = Vec::with_capacity(rows.len() + 1);
    result.push(
        headers
            .iter()
            .map(|header| Cell::Text((*header).into()))
            .collect(),
    );
    result.extend(rows);
    result
}

fn write_sheet(
    sheet: &mut Worksheet,
    rows: &[Vec<Cell>],
    header: &Format,
) -> Result<(), ExportError> {
    sheet.set_freeze_panes(1, 0)?;
    let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
    let mut widths = vec![0usize; columns];
    for (row_index, row) in rows.iter().enumerate() {
        for (column_index, cell) in row.iter().enumerate() {
            let width = cell.width();
            widths[column_index] = widths[column_index].max(width);
            match cell {
                Cell::Text(value) if row_index == 0 => sheet.write_string_with_format(
                    row_index as u32,
                    column_index as u16,
                    value,
                    header,
                ),
                Cell::Text(value) => {
                    sheet.write_string(row_index as u32, column_index as u16, value)
                }
                Cell::Number(value) => {
                    sheet.write_number(row_index as u32, column_index as u16, *value)
                }
                Cell::Integer(value) => {
                    sheet.write_number(row_index as u32, column_index as u16, *value as f64)
                }
                Cell::Boolean(value) => {
                    sheet.write_boolean(row_index as u32, column_index as u16, *value)
                }
            }?;
        }
    }
    for (index, width) in widths.into_iter().enumerate() {
        // rust_xlsxwriter adds Excel's 0.7109375-character default padding to
        // set_column_width(); openpyxl writes the requested XML width directly.
        let openpyxl_width = width.saturating_add(2).min(45) as f64 - 0.7109375;
        sheet.set_column_width(index as u16, openpyxl_width)?;
    }
    Ok(())
}

impl Cell {
    fn width(&self) -> usize {
        match self {
            Self::Text(value) => value.chars().count(),
            Self::Number(value) => {
                if *value == 0.0 {
                    return 0;
                }
                let value = value.to_string();
                if value.contains(['.', 'e', 'E']) {
                    value.chars().count()
                } else {
                    value.chars().count() + 2
                }
            }
            Self::Integer(value) => value.to_string().chars().count(),
            Self::Boolean(value) => {
                if *value {
                    4
                } else {
                    0
                }
            }
        }
    }
}

fn category_name(parent: Option<&str>, name: &str) -> String {
    parent
        .map(|parent| format!("{parent} · {name}"))
        .unwrap_or_else(|| name.into())
}

fn excel_safe(value: &str) -> String {
    if value.starts_with(['=', '+', '-', '@', '\t', '\r', '\n']) {
        format!("'{value}")
    } else {
        value.into()
    }
}

fn account_kind(value: &str) -> &str {
    match value {
        "checking" => "Cuenta corriente",
        "savings" => "Cuenta de ahorro",
        _ => value,
    }
}

fn movement_kind(value: &str) -> &str {
    match value {
        "income" => "Ingreso",
        "expense" => "Gasto",
        "transfer_in" => "Traspaso recibido",
        "transfer_out" => "Traspaso enviado",
        _ => value,
    }
}

fn rule_kind(value: &str) -> &str {
    match value {
        "income" => "Ingreso",
        "expense" => "Gasto",
        _ => value,
    }
}

fn source(value: &str) -> &str {
    match value {
        "manual" => "Manual",
        "csv" => "Importación CSV",
        "recurring" => "Recurrente",
        "enable_banking" => "Enable Banking",
        _ => value,
    }
}

fn frequency(value: &str) -> &str {
    match value {
        "monthly" => "Mensual",
        "yearly" => "Anual",
        _ => value,
    }
}

fn decimal(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<f64> {
    use rusqlite::types::ValueRef;
    let value = match row.get_ref(index)? {
        ValueRef::Integer(value) => return Ok(value as f64),
        ValueRef::Real(value) => return Ok(value),
        ValueRef::Text(value) => std::str::from_utf8(value).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                index,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })?,
        ValueRef::Null => return Ok(0.0),
        other => {
            return Err(rusqlite::Error::InvalidColumnType(
                index,
                "decimal".into(),
                other.data_type(),
            ));
        }
    };
    value.parse::<f64>().map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            index,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })
}

impl From<rusqlite::Error> for ExportError {
    fn from(error: rusqlite::Error) -> Self {
        Self::new("DATABASE_ERROR", error.to_string())
    }
}

impl From<XlsxError> for ExportError {
    fn from(error: XlsxError) -> Self {
        Self::new("XLSX_ERROR", error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selected_ids_match_django_deduplication_and_bounds() {
        assert_eq!(parse_selection(None).unwrap(), None);
        assert_eq!(parse_selection(Some("")).unwrap(), None);
        assert_eq!(parse_selection(Some("5,2,5,")).unwrap(), Some(vec![5, 2]));
        assert_eq!(
            parse_selection(Some(" , ")).unwrap_err().code,
            "INVALID_SELECTION"
        );
        assert_eq!(
            parse_selection(Some("nope")).unwrap_err().code,
            "INVALID_SELECTION"
        );
        let too_many = (1..=101)
            .map(|id| id.to_string())
            .collect::<Vec<_>>()
            .join(",");
        assert_eq!(
            parse_selection(Some(&too_many)).unwrap_err().code,
            "INVALID_SELECTION"
        );
        let duplicates = std::iter::repeat_n("7", 101).collect::<Vec<_>>().join(",");
        assert_eq!(parse_selection(Some(&duplicates)).unwrap(), Some(vec![7]));
    }

    #[test]
    fn formula_like_text_is_literalized() {
        for prefix in ['=', '+', '-', '@', '\t', '\r', '\n'] {
            assert!(excel_safe(&format!("{prefix}x")).starts_with('\''));
        }
        assert_eq!(excel_safe("plain"), "plain");
    }
}
