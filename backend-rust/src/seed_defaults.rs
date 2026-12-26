use super::sqlite_error;
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use std::path::Path;
use std::time::Duration;

const EXPENSES: &[(&str, &[&str])] = &[
    (
        "Vivienda",
        &[
            "Alquiler o hipoteca",
            "Comunidad",
            "Electricidad",
            "Agua",
            "Gas",
            "Internet y teléfono",
            "Mantenimiento",
            "Muebles y hogar",
        ],
    ),
    (
        "Comida",
        &[
            "Supermercado",
            "Restaurantes",
            "Comida a domicilio",
            "Café y aperitivos",
        ],
    ),
    (
        "Transporte",
        &[
            "Transporte público",
            "Combustible",
            "Aparcamiento",
            "Peajes",
            "Mantenimiento del vehículo",
            "Taxi y VTC",
        ],
    ),
    (
        "Salud",
        &[
            "Farmacia",
            "Médico y dentista",
            "Seguro médico",
            "Gimnasio",
            "Óptica",
        ],
    ),
    (
        "Familia",
        &["Hijos", "Mascotas", "Ayuda familiar", "Regalos"],
    ),
    ("Educación", &["Cursos", "Libros", "Material", "Matrículas"]),
    (
        "Ocio",
        &[
            "Salidas",
            "Viajes",
            "Cine y espectáculos",
            "Videojuegos",
            "Aficiones",
            "Suscripciones",
        ],
    ),
    (
        "Compras personales",
        &["Ropa y calzado", "Tecnología", "Cuidado personal"],
    ),
    ("Seguros", &["Hogar", "Vehículo", "Vida", "Otros seguros"]),
    ("Impuestos y tasas", &["Impuestos", "Tasas", "Multas"]),
    (
        "Deudas",
        &["Préstamos", "Tarjetas", "Intereses y comisiones"],
    ),
    (
        "Ahorro e inversión",
        &["Ahorro", "Inversión", "Fondo de emergencia"],
    ),
    ("Donaciones", &[]),
    ("Efectivo", &[]),
    ("Otros gastos", &[]),
];

const INCOMES: &[(&str, &[&str])] = &[
    ("Nómina", &[]),
    (
        "Ingresos profesionales",
        &["Autónomo", "Proyectos y trabajos extra"],
    ),
    (
        "Ingresos pasivos",
        &["Intereses", "Dividendos", "Alquileres"],
    ),
    ("Prestaciones", &["Pensión", "Ayudas y subsidios"]),
    ("Reembolsos", &[]),
    ("Regalos recibidos", &[]),
    ("Venta de artículos", &[]),
    ("Otros ingresos", &[]),
];

const COLORS: &[&str] = &[
    "#ff9f0a", "#af52de", "#3478f6", "#ff375f", "#5e5ce6", "#30d158", "#8e8e93",
];

pub(super) fn run(database: &Path) -> Result<(), String> {
    if !database.is_file() {
        return Err("El archivo de base de datos no existe.".into());
    }
    let mut connection =
        cents_storage::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(sqlite_error)?;
    configure_sqlite(&connection)?;

    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sqlite_error)?;
    for (kind, groups) in [("expense", EXPENSES), ("income", INCOMES)] {
        for (index, (name, children)) in groups.iter().enumerate() {
            let parent = get_or_create_category(
                &transaction,
                name,
                kind,
                None,
                COLORS[index % COLORS.len()],
            )?;
            for child in *children {
                get_or_create_category(&transaction, child, kind, Some(parent.0), &parent.1)?;
            }
        }
    }
    transaction
        .execute(
            "INSERT INTO ledger_importprofile (name, delimiter, date_format, date_column, description_column, amount_column, category_column, subcategory_column) SELECT 'CSV genérico', ',', '%Y-%m-%d', 'date', 'description', 'amount', 'category', 'subcategory' WHERE NOT EXISTS (SELECT 1 FROM ledger_importprofile WHERE name = 'CSV genérico')",
            [],
        )
        .map_err(sqlite_error)?;
    transaction
        .execute(
            "INSERT INTO ledger_savingsgoal (percentage, minimum, active, updated_at) SELECT 20, 300, 1, strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE NOT EXISTS (SELECT 1 FROM ledger_savingsgoal)",
            [],
        )
        .map_err(sqlite_error)?;
    transaction.commit().map_err(sqlite_error)
}

fn configure_sqlite(connection: &Connection) -> Result<(), String> {
    connection
        .busy_timeout(Duration::from_millis(20_000))
        .map_err(sqlite_error)?;
    connection
        .execute_batch("PRAGMA foreign_keys = ON;")
        .map_err(sqlite_error)?;

    let journal_mode = std::env::var("SQLITE_JOURNAL_MODE")
        .unwrap_or_else(|_| "WAL".into())
        .to_ascii_uppercase();
    let journal_mode = match journal_mode.as_str() {
        "DELETE" | "WAL" | "TRUNCATE" | "PERSIST" | "MEMORY" | "OFF" => journal_mode,
        _ => "WAL".into(),
    };
    connection
        .query_row(&format!("PRAGMA journal_mode = {journal_mode}"), [], |_| {
            Ok(())
        })
        .map_err(sqlite_error)?;

    let synchronous = std::env::var("SQLITE_SYNCHRONOUS")
        .unwrap_or_else(|_| "FULL".into())
        .to_ascii_uppercase();
    if matches!(synchronous.as_str(), "OFF" | "NORMAL" | "FULL" | "EXTRA") {
        connection
            .execute_batch(&format!("PRAGMA synchronous = {synchronous};"))
            .map_err(sqlite_error)?;
    }
    if std::env::var("SQLITE_OPTIMIZE").unwrap_or_else(|_| "1".into()) == "1" {
        let _ = connection.execute_batch("PRAGMA optimize;");
    }
    Ok(())
}

fn get_or_create_category(
    connection: &Connection,
    name: &str,
    kind: &str,
    parent_id: Option<i64>,
    color: &str,
) -> Result<(i64, String), String> {
    let existing = connection
        .query_row(
            "SELECT id, color FROM ledger_category WHERE cents_category_key_v1(name)=?1 AND kind=?2 AND parent_id IS ?3 ORDER BY active DESC,id LIMIT 1",
            params![cents_storage::category::key(name), kind, parent_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(sqlite_error)?;
    if let Some(existing) = existing {
        return Ok(existing);
    }

    connection
        .execute(
            "INSERT INTO ledger_category (name, kind, parent_id, color, icon, active, exclude_from_analytics, sort_order, is_favorite, merged_into_id, deactivated_at) VALUES (?1, ?2, ?3, ?4, '', 1, 0, 0, 0, NULL, NULL)",
            params![name, kind, parent_id, color],
        )
        .map_err(sqlite_error)?;
    backend_rust::financial_read_models::invalidate_category_aggregates(connection)
        .map_err(sqlite_error)?;
    Ok((connection.last_insert_rowid(), color.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{env, process::Command};

    #[test]
    fn sqlite_configuration_matches_django_defaults_and_overrides() {
        let Ok(case) = env::var("CENTS_SEED_SQLITE_TEST_CASE") else {
            for case in ["defaults", "override"] {
                let mut child = Command::new(env::current_exe().unwrap());
                child.args(["--exact", "seed_defaults::tests::sqlite_configuration_matches_django_defaults_and_overrides", "--nocapture"])
                    .env("CENTS_SEED_SQLITE_TEST_CASE", case)
                    .env_remove("SQLITE_JOURNAL_MODE")
                    .env_remove("SQLITE_SYNCHRONOUS");
                if case == "override" {
                    child
                        .env("SQLITE_JOURNAL_MODE", "truncate")
                        .env("SQLITE_SYNCHRONOUS", "normal");
                }
                assert!(child.status().unwrap().success());
            }
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let db = Connection::open(dir.path().join(format!("{case}.sqlite3"))).unwrap();
        configure_sqlite(&db).unwrap();
        let mode: String = db
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        let synchronous: i64 = db
            .query_row("PRAGMA synchronous", [], |row| row.get(0))
            .unwrap();
        let busy_timeout: i64 = db
            .query_row("PRAGMA busy_timeout", [], |row| row.get(0))
            .unwrap();
        let expected = match case.as_str() {
            "defaults" => ("wal", 2),
            "override" => ("truncate", 1),
            _ => panic!("Unexpected SQLite test case"),
        };
        assert_eq!((mode.as_str(), synchronous), expected);
        assert_eq!(busy_timeout, 20_000);
        drop(db);
        dir.close().unwrap();
    }
}
