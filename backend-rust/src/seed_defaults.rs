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
            "SELECT id, color FROM ledger_category WHERE name = ?1 AND kind = ?2 AND parent_id IS ?3 ORDER BY id LIMIT 1",
            params![name, kind, parent_id],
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

fn sqlite_error(error: rusqlite::Error) -> String {
    error.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(0);

    fn configured_connection(path: &Path) -> Connection {
        let connection = Connection::open(path).unwrap();
        configure_sqlite(&connection).unwrap();
        connection
    }

    fn restore_env(name: &str, value: Option<std::ffi::OsString>) {
        unsafe {
            if let Some(value) = value {
                std::env::set_var(name, value);
            } else {
                std::env::remove_var(name);
            }
        }
    }

    #[test]
    fn sqlite_configuration_matches_django_defaults_and_overrides() {
        let base = std::env::temp_dir().join(format!(
            "seed-defaults-pragmas-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&base).unwrap();
        let original_mode = std::env::var_os("SQLITE_JOURNAL_MODE");
        let original_sync = std::env::var_os("SQLITE_SYNCHRONOUS");
        unsafe {
            std::env::remove_var("SQLITE_JOURNAL_MODE");
            std::env::remove_var("SQLITE_SYNCHRONOUS");
        }
        let defaults = configured_connection(&base.join("defaults.sqlite3"));
        let mode: String = defaults
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        let synchronous: i64 = defaults
            .query_row("PRAGMA synchronous", [], |row| row.get(0))
            .unwrap();
        let busy_timeout: i64 = defaults
            .query_row("PRAGMA busy_timeout", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode.to_ascii_lowercase(), "wal");
        assert_eq!(synchronous, 2);
        assert_eq!(busy_timeout, 20_000);
        drop(defaults);

        unsafe {
            std::env::set_var("SQLITE_JOURNAL_MODE", "truncate");
            std::env::set_var("SQLITE_SYNCHRONOUS", "normal");
        }
        let overridden = configured_connection(&base.join("override.sqlite3"));
        let mode: String = overridden
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        let synchronous: i64 = overridden
            .query_row("PRAGMA synchronous", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode.to_ascii_lowercase(), "truncate");
        assert_eq!(synchronous, 1);
        drop(overridden);
        restore_env("SQLITE_JOURNAL_MODE", original_mode);
        restore_env("SQLITE_SYNCHRONOUS", original_sync);
        fs::remove_dir_all(base).unwrap();
    }
}
