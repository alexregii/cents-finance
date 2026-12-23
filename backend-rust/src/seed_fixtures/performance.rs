use super::{INSERT_MOVEMENT, Result};
use backend_rust::transaction_commands::transaction_fingerprint;
use chrono::{Datelike, Days, Local, Months, Utc};
use rusqlite::{Connection, Statement, TransactionBehavior, params};
use sha1::{Digest, Sha1};

const EXPENSE_CATEGORIES: [i64; 9] = [6, 7, 8, 9, 10, 11, 1, 2, 3];
const INCOME_CATEGORIES: [i64; 2] = [4, 5];

pub fn seed(connection: &mut Connection, dataset: &str, size: usize) -> Result<()> {
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for model in [
        "account",
        "category",
        "transaction",
        "budget",
        "recurringrule",
        "recurringoccurrence",
        "bankconnection",
        "bankaccount",
        "banktransaction",
        "importprofile",
        "importbatch",
        "importrow",
        "savingsgoal",
    ] {
        let occupied: bool = tx.query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM ledger_{model})"),
            [],
            |row| row.get(0),
        )?;
        if occupied {
            return Err("La base no está vacía; usa una base de benchmark nueva.".into());
        }
    }

    let today = Local::now().date_naive();
    let now = Utc::now().format("%Y-%m-%d %H:%M:%S%.6f").to_string();
    tx.execute_batch(
        &include_str!("performance.sql")
            .replace("__NOW__", &now)
            .replace("__START__", &(today - Days::new(365)).to_string())
            .replace("__LAST_BANK__", &(today - Days::new(30)).to_string())
            .replace("__DUE_1__", &(today + Days::new(30)).to_string())
            .replace("__DUE_2__", &(today + Days::new(60)).to_string())
            .replace("__DUE_3__", &(today + Days::new(90)).to_string()),
    )?;
    let first = today.with_day(1).unwrap();
    for index in 0..12 {
        // The benchmark needs twelve distinct months even when they have 31 days.
        let month = first - Months::new(index);
        for category in &EXPENSE_CATEGORIES[..3] {
            tx.execute(
                "INSERT INTO ledger_budget (month,category_id,\"limit\") VALUES (?1,?2,900)",
                params![month.to_string(), category],
            )?;
        }
    }

    let transfer_pairs = (size / 250).max(2);
    let refund_pairs = (size / 200).max(2);
    {
        let mut insert = tx.prepare(INSERT_MOVEMENT)?;
        let mut refunds = Vec::with_capacity(refund_pairs);
        for index in 0..size - transfer_pairs * 2 - refund_pairs {
            let (kind, description, categories) = if index % 7 == 0 {
                (
                    "income",
                    "Nómina benchmark".into(),
                    INCOME_CATEGORIES.as_slice(),
                )
            } else {
                (
                    "expense",
                    format!("Compra supermercado {:02}", index % 31),
                    EXPENSE_CATEGORIES.as_slice(),
                )
            };
            let account = (index % 4 + 1) as i64;
            let date = today - Days::new((index % 3650) as u64);
            let movement = Movement {
                account,
                kind,
                cents: 2550 + ((index % 175) * 100) as i128,
                date: date.to_string(),
                description,
                category: Some(categories[index % categories.len()]),
                archived: index % 29 == 0,
                group: None,
                refund_for: None,
            };
            movement.insert(&mut insert, &now)?;
            if kind == "expense" && refunds.len() < refund_pairs {
                refunds.push((tx.last_insert_rowid(), account, date + Days::new(1)));
            }
        }
        for index in 0..transfer_pairs {
            let group = transfer_group(index);
            let date = (today - Days::new((index % 3650) as u64)).to_string();
            for (account, kind) in [
                (index % 4 + 1, "transfer_out"),
                ((index + 1) % 4 + 1, "transfer_in"),
            ] {
                Movement {
                    account: account as i64,
                    kind,
                    cents: 7500 + index as i128 * 100,
                    date: date.clone(),
                    description: format!("Traspaso benchmark {index:04}"),
                    category: None,
                    archived: false,
                    group: Some(&group),
                    refund_for: None,
                }
                .insert(&mut insert, &now)?;
            }
        }
        for (index, (id, account, date)) in refunds.into_iter().enumerate() {
            Movement {
                account,
                kind: "income",
                cents: 2000,
                date: date.to_string(),
                description: format!("Reembolso benchmark {index:04}"),
                category: Some(INCOME_CATEGORIES[index % INCOME_CATEGORIES.len()]),
                archived: false,
                group: None,
                refund_for: Some(id),
            }
            .insert(&mut insert, &now)?;
        }
    }

    let bank_count = (size / 50).max(20);
    let import_count = (size / 100).max(50);
    {
        let mut bank = tx.prepare(
            "INSERT INTO ledger_banktransaction (bank_account_id,remote_id,booking_date,description,amount,kind,currency,balance_after_currency,balance_after_conflicted,fingerprint,possible_duplicate,possible_transfer,category_id,status,raw_summary,created_at)
             VALUES (?1,?2,?3,?4,?5,'expense','EUR','',0,?6,?7,?8,?9,'pending','{}',?10)",
        )?;
        for index in 0..bank_count {
            bank.execute(params![
                (index % 2 + 1) as i64,
                format!("perf-bank-{index:08}"),
                (today - Days::new((index % 3650) as u64)).to_string(),
                format!("Compra banco benchmark {:02}", index % 47),
                format!("{}.25", 12 + index % 220),
                format!("perf-bank-fingerprint-{index:08}"),
                index % 19 == 0,
                index % 37 == 0,
                EXPENSE_CATEGORIES[index % EXPENSE_CATEGORIES.len()],
                now,
            ])?;
        }
        let mut import = tx.prepare(
            "INSERT INTO ledger_importrow (batch_id,row_number,date,description,amount,kind,category_id,fingerprint,possible_duplicate,status)
             VALUES (1,?1,?2,?3,?4,'expense',?5,?6,?7,'pending')",
        )?;
        for index in 0..import_count {
            import.execute(params![
                (index + 1) as i64,
                (today - Days::new((index % 3650) as u64)).to_string(),
                format!("Fila importada benchmark {index:05}"),
                format!("{}.75", 5 + index % 100),
                EXPENSE_CATEGORIES[index % EXPENSE_CATEGORIES.len()],
                format!("perf-import-fingerprint-{index:08}"),
                index % 23 == 0,
            ])?;
        }
    }
    tx.commit()?;
    println!(
        "dataset={dataset} transactions={size} bank_transactions={bank_count} import_rows={import_count}"
    );
    Ok(())
}

pub(super) struct Movement<'a> {
    pub account: i64,
    pub kind: &'a str,
    pub cents: i128,
    pub date: String,
    pub description: String,
    pub category: Option<i64>,
    pub archived: bool,
    pub group: Option<&'a str>,
    pub refund_for: Option<i64>,
}

impl Movement<'_> {
    pub fn insert(&self, insert: &mut Statement<'_>, now: &str) -> rusqlite::Result<usize> {
        let amount = format!("{}.{:02}", self.cents / 100, self.cents % 100);
        let fingerprint = transaction_fingerprint(
            self.account,
            &self.date,
            &self.description,
            self.cents,
            self.kind,
        );
        insert.execute(params![
            self.account,
            self.kind,
            amount,
            self.date,
            self.description,
            self.category,
            self.archived,
            self.group,
            self.refund_for,
            fingerprint,
            now,
        ])
    }
}

fn transfer_group(index: usize) -> String {
    let namespace_url = 0x6ba7b811_9dad_11d1_80b4_00c04fd430c8u128.to_be_bytes();
    let mut sha = Sha1::new();
    sha.update(namespace_url);
    sha.update(format!("perf-transfer-{index}"));
    let mut digest = sha.finalize();
    digest[6] = 0x50 | (digest[6] & 0x0f);
    digest[8] = 0x80 | (digest[8] & 0x3f);
    digest[..16].iter().map(|b| format!("{b:02x}")).collect()
}
