use super::{INSERT_MOVEMENT, Result, performance::Movement};
use chrono::{Datelike, Days, Months, Utc};
use rusqlite::{Connection, TransactionBehavior, params};

pub(super) fn seed(db: &mut Connection) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let occupied: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_account) OR EXISTS(SELECT 1 FROM auth_user)
         OR EXISTS(SELECT 1 FROM ledger_transaction)",
        [],
        |row| row.get(0),
    )?;
    if occupied {
        return Err("Demo data requires an empty database".into());
    }
    let now = Utc::now();
    let today = now.with_timezone(&chrono_tz::Europe::Madrid).date_naive();
    let stamp = now.format("%Y-%m-%d %H:%M:%S%.6f").to_string();
    tx.execute(
        "INSERT INTO auth_user (password,is_superuser,username,first_name,last_name,email,is_staff,is_active,date_joined)
         VALUES (?1,0,'demo','','','',0,1,?2)",
        params![backend_rust_auth::encode_current_password("Cents-Demo-2026!"), stamp],
    )?;
    tx.execute(
        "INSERT INTO ledger_account (id,name,kind,opening_balance,active,color,created_at) VALUES
         (1,'Everyday','checking',1845.79,1,'#3069AA',?1),(2,'Travel fund','savings',1250,1,'#188062',?1)", [&stamp],
    )?;
    let category = |name: &str| {
        tx.query_row(
            "SELECT id FROM ledger_category WHERE name=?1",
            [name],
            |r| r.get::<_, i64>(0),
        )
    };
    // Keep recurring bills recognisable, but vary shopping trips, paydays and one-off costs.
    let start = today.with_day(1).unwrap();
    let mut statement = tx.prepare(INSERT_MOVEMENT)?;
    let mut state = 14387_u64;
    let mut pick = |limit: u64| {
        state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
        (state >> 24) % limit
    };
    for index in (0..12).rev() {
        let month = start - Months::new(index);
        for (name, limit) in [
            ("Supermercado", 285),
            ("Restaurantes", 165),
            ("Transporte público", 65),
            ("Viajes", 120),
        ] {
            tx.execute(
                "INSERT INTO ledger_budget (month,category_id,\"limit\") VALUES (?1,?2,?3)",
                params![month.to_string(), category(name)?, limit],
            )?;
        }
        let group = format!("{:032x}", index + 1);
        let mut add = |day: u64,
                       account,
                       kind: &str,
                       cents: u64,
                       label: &str,
                       name: &str,
                       refund|
         -> Result<i64> {
            let date = month + Days::new(day - 1);
            if date > today {
                return Ok(0);
            }
            Movement {
                account,
                kind,
                cents: cents.into(),
                date: date.to_string(),
                description: label.into(),
                category: if name.is_empty() {
                    None
                } else {
                    Some(category(name)?)
                },
                archived: false,
                group: name.is_empty().then_some(group.as_str()),
                refund_for: refund,
            }
            .insert(&mut statement, &stamp)?;
            Ok(tx.last_insert_rowid())
        };
        let payroll = if index > 5 { 221842 } else { 236174 };
        add(
            1 + pick(2),
            1,
            "income",
            payroll + pick(4389),
            "Northline Studio · payroll",
            "Nómina",
            None,
        )?;
        add(
            3,
            1,
            "expense",
            if index > 3 { 87500 } else { 91000 },
            "Flat rent",
            "Alquiler o hipoteca",
            None,
        )?;
        let saved = [
            25000, 18000, 32000, 9000, 12000, 50000, 26000, 35000, 15000, 39000, 21000, 28000,
        ][index as usize];
        add(5, 1, "transfer_out", saved, "Travel savings", "", None)?;
        add(5, 2, "transfer_in", saved, "Travel savings", "", None)?;
        let winter = matches!(month.month(), 1 | 2 | 11 | 12);
        for (day, amount, description, name) in [
            (2, 4270, "City travel card", "Transporte público"),
            (6, 3190, "Home fibre", "Internet y teléfono"),
            (7, 1199, "Music subscription", "Suscripciones"),
            (
                9,
                3900 + pick(2800) + if winter { 3200 } else { 0 },
                "Electricity bill",
                "Electricidad",
            ),
            (12, 3400, "Climbing membership", "Gimnasio"),
            (14, 640 + pick(2920), "Neighbourhood pharmacy", "Farmacia"),
            (16, 1580 + pick(6700), "Dinner with friends", "Restaurantes"),
            (18, 599, "Cloud storage", "Suscripciones"),
            (
                20,
                800 + pick(2400),
                "Cinema tickets",
                "Cine y espectáculos",
            ),
            (24, 1350 + pick(3800), "Haircut", "Cuidado personal"),
            (
                26,
                1690 + pick(2510),
                "Late train home",
                "Transporte público",
            ),
            (28, 145 + pick(178), "Savings interest", "Intereses"),
        ] {
            add(
                day,
                if name == "Intereses" { 2 } else { 1 },
                if name == "Intereses" {
                    "income"
                } else {
                    "expense"
                },
                amount,
                description,
                name,
                None,
            )?;
        }
        for week in 0..4 {
            let d = week * 7;
            let store = [
                "Fresh Basket",
                "Corner market",
                "Groceries · Mercado Sur",
                "Weekly shop",
                "Market hall",
            ][pick(5) as usize];
            add(
                d + 1 + pick(3),
                1,
                "expense",
                2826 + pick(6650),
                store,
                "Supermercado",
                None,
            )?;
            add(
                d + 4 + pick(3),
                1,
                "expense",
                487 + pick(2100),
                "Fruit & bakery",
                "Supermercado",
                None,
            )?;
            add(
                d + 2 + pick(4),
                1,
                "expense",
                210 + pick(620),
                ["Alma Coffee", "Station café", "Coffee & toast"][pick(3) as usize],
                "Café y aperitivos",
                None,
            )?;
            if pick(4) != 0 {
                add(
                    d + 5 + pick(3),
                    1,
                    "expense",
                    1080 + pick(3420),
                    ["Lunch menu", "Pasta bar", "Tacos at Luna", "Tapas with Eva"]
                        [pick(4) as usize],
                    "Restaurantes",
                    None,
                )?;
            }
            if pick(3) == 0 {
                add(
                    d + 3,
                    1,
                    "expense",
                    906 + pick(1920),
                    "Taxi home",
                    "Taxi y VTC",
                    None,
                )?;
            }
        }
        let (cost, label, name) = [
            (13890, "Birthday dinner & gift", "Regalos"),
            (68500, "Laptop replacement", "Tecnología"),
            (24600, "Dental checkup", "Médico y dentista"),
            (112990, "Summer holiday", "Viajes"),
            (21865, "Train tickets", "Viajes"),
            (6740, "Trail shoes", "Ropa y calzado"),
            (32840, "Car insurance", "Vehículo"),
            (8920, "Outdoor concert", "Cine y espectáculos"),
            (49500, "Boiler repair", "Mantenimiento"),
            (12730, "Weekend away", "Viajes"),
            (19200, "Language course", "Cursos"),
            (6120, "Pet checkup", "Mascotas"),
        ][index as usize];
        add(8 + pick(11), 1, "expense", cost, label, name, None)?;
        if matches!(index, 0 | 3 | 5 | 9) {
            add(
                11 + pick(5),
                1,
                "income",
                18200 + pick(62000),
                "Illustration commission",
                "Proyectos y trabajos extra",
                None,
            )?;
        }
        if matches!(index, 1 | 4 | 8) {
            let purchase = add(
                13,
                1,
                "expense",
                8590,
                "Jacket & scarf",
                "Ropa y calzado",
                None,
            )?;
            add(
                19,
                1,
                "income",
                2190,
                "Scarf returned",
                "Reembolsos",
                Some(purchase),
            )?;
        }
    }
    drop(statement);
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn demo_has_twelve_months_balanced_transfers_and_cannot_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("demo.sqlite3");
        ledger_sqlite_migrations::migrate_path(&path).unwrap();
        crate::seed_defaults::run(&path).unwrap();
        let mut db = super::super::open(&path).unwrap();
        super::seed(&mut db).unwrap();
        assert!(super::seed(&mut db).is_err());
        let months: i64 = db
            .query_row(
                "SELECT count(DISTINCT substr(date,1,7)) FROM ledger_transaction",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(months, 12);
        let rows: i64 = db
            .query_row("SELECT COUNT(*) FROM ledger_transaction", [], |r| r.get(0))
            .unwrap();
        assert!(rows > 340);
        let (transfers, pairs): (i64, i64) = db.query_row(
            "SELECT sum(legs), sum(legs=2 AND transfer_group IS NOT NULL AND transfer_group!=''
                     AND incoming=1 AND accounts=2 AND min_amount>0 AND min_amount=max_amount AND states=1)
             FROM (SELECT transfer_group, count(*) legs, sum(kind='transfer_in') incoming,
                          count(DISTINCT account_id) accounts, min(amount) min_amount,
                          max(amount) max_amount, count(DISTINCT archived) states
                   FROM ledger_transaction WHERE kind IN ('transfer_in','transfer_out')
                   GROUP BY transfer_group)",
            [], |r| Ok((r.get(0)?, r.get(1)?))
        ).unwrap();
        assert_eq!(transfers, 2 * pairs);
        assert!((11..=12).contains(&pairs));
    }
}
