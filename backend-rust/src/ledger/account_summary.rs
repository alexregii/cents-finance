//! Account references shared by account detail, transaction lists and filters.

use super::{Cents, SqlCents, money_json};
use rusqlite::{Connection, OptionalExtension, Row, params_from_iter};
use serde_json::{Value, json};
use std::collections::HashMap;

const SELECT: &str =
    "SELECT id, name, kind, CAST(opening_balance AS TEXT), active, color FROM ledger_account";

#[derive(Clone, Debug)]
pub(crate) struct AccountSummary {
    pub id: i64,
    pub fields: AccountFields,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct AccountFields {
    pub name: String,
    pub kind: String,
    pub opening_balance: Cents,
    pub active: bool,
    pub color: String,
}

impl AccountSummary {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            fields: AccountFields {
                name: row.get(1)?,
                kind: row.get(2)?,
                opening_balance: row.get::<_, SqlCents>(3)?.0,
                active: row.get(4)?,
                color: row.get(5)?,
            },
        })
    }

    pub fn load(db: &Connection, id: i64) -> rusqlite::Result<Option<Self>> {
        db.query_row(&format!("{SELECT} WHERE id = ?1"), [id], Self::from_row)
            .optional()
    }

    pub fn list(db: &Connection, ids: Option<&[i64]>) -> rusqlite::Result<Vec<Self>> {
        let filter = if ids.is_some() {
            "WHERE id IN (SELECT value FROM json_each(?1))"
        } else {
            ""
        };
        let ids = ids.map(|values| json!(values).to_string());
        db.prepare(&format!("{SELECT} {filter} ORDER BY name"))?
            .query_map(params_from_iter(ids), Self::from_row)?
            .collect()
    }

    pub fn api_json(&self, balance: Cents, bank_link: Option<&BankLink>) -> Value {
        let fields = &self.fields;
        let label = match fields.kind.as_str() {
            "checking" => "Cuenta corriente",
            "savings" => "Cuenta de ahorro",
            other => other,
        };
        json!({
            "id": self.id,
            "name": fields.name,
            "kind": fields.kind,
            "kind_display": label,
            "balance": money_json(balance),
            "opening_balance": money_json(fields.opening_balance),
            "color": fields.color,
            "active": fields.active,
            "bank_link": bank_link,
        })
    }
}

#[derive(serde::Serialize)]
pub(crate) struct BankLink {
    pub id: i64,
    pub connection_id: i64,
    display_name: String,
    remote_balance: Option<Value>,
    remote_balance_type: String,
    remote_balance_currency: String,
    remote_balance_reference_date: String,
    balance_updated_at: String,
    last_transaction_date: String,
}

/// Read only links required by the projection. Inactive accounts outside the
/// page must not force a read of bank balances or their provenance.
pub(crate) fn bank_links(
    db: &Connection,
    ids: &[i64],
    localize: &dyn Fn(&str) -> String,
) -> rusqlite::Result<HashMap<i64, BankLink>> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let mut statement = db.prepare(
        "SELECT account_id, id, display_name, currency, CAST(remote_balance AS TEXT) AS amount,
                remote_balance_type, remote_balance_currency, remote_balance_reference_date,
                balance_updated_at, balance_provenance_updated_at, last_transaction_date, connection_id
         FROM ledger_bankaccount WHERE account_id IN (SELECT value FROM json_each(?1))",
    )?;
    let rows = statement.query_map([json!(ids).to_string()], |row| {
        let balance = row.get::<_, Option<SqlCents>>("amount")?;
        let account_currency: String = row.get("currency")?;
        let kind: String = row.get("remote_balance_type")?;
        let currency: String = row.get("remote_balance_currency")?;
        let updated: Option<String> = row.get("balance_updated_at")?;
        let provenance: Option<String> = row.get("balance_provenance_updated_at")?;
        let reference: Option<String> = row.get("remote_balance_reference_date")?;
        let current = balance.is_some()
            && !kind.is_empty()
            && currency == account_currency
            && provenance.is_some()
            && provenance == updated;
        let link = BankLink {
            id: row.get("id")?,
            connection_id: row.get("connection_id")?,
            display_name: row.get("display_name")?,
            remote_balance: if current {
                balance.map(|amount| money_json(amount.0))
            } else {
                None
            },
            remote_balance_type: if current { kind } else { String::new() },
            remote_balance_currency: if current { currency } else { String::new() },
            remote_balance_reference_date: reference.filter(|_| current).unwrap_or_default(),
            balance_updated_at: updated
                .as_deref()
                .filter(|_| current)
                .map(localize)
                .unwrap_or_default(),
            last_transaction_date: row
                .get::<_, Option<String>>("last_transaction_date")?
                .unwrap_or_default(),
        };
        Ok((row.get("account_id")?, link))
    })?;
    rows.collect()
}
