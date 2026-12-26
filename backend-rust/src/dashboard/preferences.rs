//! Effective per-user preferences and monthly snapshots.
use super::DashboardError;
use crate::ledger::{write, write_one};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_WIDGET_ORDER: [&str; 14] = [
    "balance",
    "actions",
    "priority",
    "bank_health",
    "savings",
    "safe_spend",
    "budget_risk",
    "recurring_next",
    "refunds",
    "subscriptions",
    "accounts",
    "category_rise",
    "recent",
    "activation",
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DashboardPreferences {
    pub widget_order: Vec<String>,
    pub hidden_widgets: Vec<String>,
    pub density: String,
    pub content_mode: String,
    pub created_at: String,
    pub updated_at: String,
    pub last_snapshot_month: String,
}

impl Default for DashboardPreferences {
    fn default() -> Self {
        Self {
            widget_order: DEFAULT_WIDGET_ORDER
                .iter()
                .map(|item| (*item).into())
                .collect(),
            hidden_widgets: Vec::new(),
            density: "normal".into(),
            content_mode: "full".into(),
            created_at: String::new(),
            updated_at: String::new(),
            last_snapshot_month: String::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MonthlyDashboardSnapshot {
    pub month: String,
    pub payload: Value,
    pub captured_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DashboardSnapshotPayload {
    pub month: String,
    pub metrics: Value,
    pub review: Value,
    pub accounts: Vec<Value>,
    pub budget_items: Vec<Value>,
    pub dashboard: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DashboardSnapshotWrite {
    pub ok: bool,
    pub replaced: bool,
    pub snapshot: MonthlyDashboardSnapshot,
}

fn is_widget(value: &str) -> bool {
    DEFAULT_WIDGET_ORDER.contains(&value)
}

fn json_string_list(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

struct PreferencesRow {
    id: i64,
    user_id: Option<i64>,
    preferences: DashboardPreferences,
}

fn preferences_from_row(row: &Row<'_>) -> rusqlite::Result<PreferencesRow> {
    let raw_order: String = row.get(1)?;
    let raw_hidden: String = row.get(2)?;
    let preferences = DashboardPreferences {
        widget_order: json_string_list(&raw_order),
        hidden_widgets: json_string_list(&raw_hidden),
        density: row.get(3)?,
        content_mode: row.get(4)?,
        created_at: row.get(5)?,
        updated_at: row.get(6)?,
        last_snapshot_month: row.get(7)?,
    };
    Ok(PreferencesRow {
        id: row.get(0)?,
        user_id: row.get(8)?,
        preferences,
    })
}

fn complete_widget_order(preferences: &mut DashboardPreferences) {
    preferences.widget_order.retain(|item| is_widget(item));
    preferences.hidden_widgets.retain(|item| is_widget(item));
    for item in DEFAULT_WIDGET_ORDER {
        if !preferences
            .widget_order
            .iter()
            .any(|existing| existing == item)
        {
            preferences.widget_order.push(item.into());
        }
    }
}

fn find_preferences(
    connection: &Connection,
    user_id: Option<i64>,
) -> Result<Option<PreferencesRow>, DashboardError> {
    Ok(connection.query_row(
        "SELECT id, widget_order, hidden_widgets, density, content_mode, created_at, updated_at,
                CASE WHEN user_id IS ?1 THEN last_snapshot_month ELSE '' END, user_id
         FROM ledger_dashboardpreferences WHERE user_id IS ?1 OR user_id IS NULL
         ORDER BY user_id IS NULL, id LIMIT 1",
        [user_id], preferences_from_row
    ).optional()?)
}

/// A read-only GET: missing rows return defaults and never create preferences.
pub fn get_preferences(
    connection: &Connection,
    user_id: Option<i64>,
    format_timestamp: impl Fn(&str) -> String,
) -> Result<DashboardPreferences, DashboardError> {
    let Some(PreferencesRow {
        mut preferences, ..
    }) = find_preferences(connection, user_id)?
    else {
        return Ok(DashboardPreferences::default());
    };
    complete_widget_order(&mut preferences);
    preferences.created_at = format_timestamp(&preferences.created_at);
    preferences.updated_at = format_timestamp(&preferences.updated_at);
    Ok(preferences)
}

fn preferences_for_write(
    connection: &Connection,
    user_id: Option<i64>,
    now: &str,
) -> Result<PreferencesRow, DashboardError> {
    if let Some(row) = find_preferences(connection, user_id)? {
        if row.user_id == user_id {
            return Ok(row);
        }
        // Imported defaults are shared on read. Give each writer a private copy.
        return Ok(connection.query_row(
            "INSERT INTO ledger_dashboardpreferences (user_id, widget_order, hidden_widgets, density, content_mode,
                last_snapshot_month, created_at, updated_at)
             SELECT ?1, widget_order, hidden_widgets, density, content_mode, '', created_at, updated_at
             FROM ledger_dashboardpreferences WHERE id = ?2
             RETURNING id, widget_order, hidden_widgets, density, content_mode, created_at, updated_at,
                last_snapshot_month, user_id",
            params![user_id, row.id], preferences_from_row,
        )?);
    }
    // A partial PUT persists only the explicit order. Missing widgets are appended on read.
    Ok(connection.query_row(
        "INSERT INTO ledger_dashboardpreferences (user_id, widget_order, hidden_widgets, density, content_mode,
            last_snapshot_month, created_at, updated_at)
         VALUES (?1, '[]', '[]', 'normal', 'full', '', ?2, ?2)
         RETURNING id, widget_order, hidden_widgets, density, content_mode, created_at, updated_at,
            last_snapshot_month, user_id",
        params![user_id, now], preferences_from_row,
    )?)
}

/// Validate the complete patch before opening the write transaction.
pub fn update_preferences(
    connection: &mut Connection,
    user_id: Option<i64>,
    payload: &Value,
    now_db: &str,
    now_api: &str,
    format_timestamp: impl Fn(&str) -> String,
) -> Result<DashboardPreferences, DashboardError> {
    let payload = payload
        .as_object()
        .ok_or_else(|| DashboardError::Invalid("El cuerpo JSON debe ser un objeto.".into()))?;
    let widgets = |key: &str, message: &str| {
        payload
            .get(key)
            .map(|value| {
                value
                    .as_array()
                    .and_then(|items| items.iter().map(Value::as_str).collect::<Option<Vec<_>>>())
                    .ok_or_else(|| DashboardError::Invalid(message.into()))
            })
            .transpose()
    };
    let order_error = "Orden de widgets no válido.";
    let mut order = widgets("widget_order", order_error)?;
    if let Some(order) = &mut order {
        if order.iter().any(|name| !is_widget(name)) {
            return Err(DashboardError::Invalid(order_error.into()));
        }
        let mut seen = std::collections::HashSet::new();
        order.retain(|name| seen.insert(*name));
    }
    let hidden = widgets("hidden_widgets", "Selección de widgets no válida.")?;
    let choice = |key: &str, allowed: &[&str], message: &str| {
        payload
            .get(key)
            .map(|value| {
                value
                    .as_str()
                    .filter(|s| allowed.contains(s))
                    .ok_or_else(|| DashboardError::Invalid(message.into()))
            })
            .transpose()
    };
    let density = choice("density", &["normal", "compact"], "Densidad no válida.")?;
    let mode = choice(
        "content_mode",
        &["full", "balance", "review"],
        "Vista del dashboard no válida.",
    )?;

    let mut current = write(connection, |tx| -> Result<_, DashboardError> {
        let PreferencesRow {
            id,
            preferences: mut current,
            ..
        } = preferences_for_write(tx, user_id, now_db)?;
        if let Some(order) = order {
            current.widget_order = order.into_iter().map(str::to_owned).collect();
        }
        if let Some(hidden) = hidden {
            // Hidden widgets preserve duplicates. Balance and priorities stay visible.
            current.hidden_widgets = hidden
                .into_iter()
                .filter(|item| is_widget(item) && !matches!(*item, "balance" | "priority"))
                .map(str::to_owned)
                .collect();
        }
        if let Some(density) = density {
            current.density = density.into();
        }
        if let Some(mode) = mode {
            current.content_mode = mode.into();
        }
        write_one(
            tx,
            "UPDATE ledger_dashboardpreferences SET widget_order = ?1, hidden_widgets = ?2,
              density = ?3, content_mode = ?4, updated_at = ?5 WHERE id = ?6",
            params![
                serde_json::to_string(&current.widget_order)?,
                serde_json::to_string(&current.hidden_widgets)?,
                current.density,
                current.content_mode,
                now_db,
                id
            ],
        )?;
        Ok(current)
    })?;
    complete_widget_order(&mut current);
    current.created_at = format_timestamp(&current.created_at);
    current.updated_at = now_api.into();
    Ok(current)
}

/// Reset preserves the last snapshot month and the original creation time.
pub fn reset_preferences(
    connection: &mut Connection,
    user_id: Option<i64>,
    now_db: &str,
    now_api: &str,
    format_timestamp: impl Fn(&str) -> String,
) -> Result<DashboardPreferences, DashboardError> {
    update_preferences(
        connection,
        user_id,
        &serde_json::to_value(DashboardPreferences::default())?,
        now_db,
        now_api,
        format_timestamp,
    )
}

const INVALID_MONTH: &str = "Mes no válido; usa YYYY-MM.";

fn valid_month(month: &str) -> bool {
    let bytes = month.as_bytes();
    bytes.len() == 7
        && bytes[0..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && (1..=12).contains(&month[5..7].parse::<u8>().unwrap_or_default())
}

pub fn get_snapshot(
    connection: &Connection,
    user_id: Option<i64>,
    month: &str,
    format_timestamp: impl Fn(&str) -> String,
) -> Result<Option<MonthlyDashboardSnapshot>, DashboardError> {
    if !valid_month(month) {
        return Err(DashboardError::Invalid(INVALID_MONTH.into()));
    }
    let mut snapshot = connection
        .query_row(
            "SELECT month, payload, captured_at FROM ledger_monthlydashboardsnapshot
             WHERE user_id IS ?1 AND month = ?2 ORDER BY id LIMIT 1",
            params![user_id, month],
            |row| {
                let raw: String = row.get(1)?;
                let payload = serde_json::from_str(&raw).map_err(|error| {
                    rusqlite::Error::FromSqlConversionFailure(
                        1,
                        rusqlite::types::Type::Text,
                        Box::new(error),
                    )
                })?;
                Ok(MonthlyDashboardSnapshot {
                    month: row.get(0)?,
                    payload,
                    captured_at: row.get(2)?,
                })
            },
        )
        .optional()?;
    if let Some(snapshot) = &mut snapshot {
        snapshot.captured_at = format_timestamp(&snapshot.captured_at);
    }
    Ok(snapshot)
}

/// Upserts the immutable-at-read monthly payload and updates its owning preferences.
pub fn save_snapshot(
    connection: &mut Connection,
    user_id: Option<i64>,
    month: &str,
    payload: &DashboardSnapshotPayload,
    now_db: &str,
    now_api: &str,
) -> Result<DashboardSnapshotWrite, DashboardError> {
    if payload.month != month {
        return Err(DashboardError::Invalid(INVALID_MONTH.into()));
    }
    write_snapshot(connection, user_id, month, now_db, now_api, |_| {
        Ok(serde_json::to_value(payload)?)
    })
}

pub(super) fn write_snapshot(
    connection: &mut Connection,
    user_id: Option<i64>,
    month: &str,
    now_db: &str,
    now_api: &str,
    build: impl FnOnce(&Connection) -> Result<Value, DashboardError>,
) -> Result<DashboardSnapshotWrite, DashboardError> {
    if !valid_month(month) {
        return Err(DashboardError::Invalid(INVALID_MONTH.into()));
    }
    let (preference_id, saved) = write(connection, |tx| -> Result<_, DashboardError> {
        let payload = build(tx)?;
        let owner = preferences_for_write(tx, user_id, now_db)?;
        let existing: Option<i64> = tx
            .query_row(
                "SELECT id FROM ledger_monthlydashboardsnapshot
                 WHERE user_id IS ?1 AND month = ?2 ORDER BY id LIMIT 1",
                params![owner.user_id, month],
                |row| row.get(0),
            )
            .optional()?;
        let raw = serde_json::to_string(&payload)?;
        if let Some(id) = existing {
            write_one(
                tx,
                "UPDATE ledger_monthlydashboardsnapshot
                 SET payload = ?1, captured_at = ?2 WHERE id = ?3",
                params![raw, now_db, id],
            )?;
        } else {
            write_one(
                tx,
                "INSERT INTO ledger_monthlydashboardsnapshot
                 (user_id, month, payload, captured_at) VALUES (?1, ?2, ?3, ?4)",
                params![owner.user_id, month, raw, now_db],
            )?;
        }
        let saved = DashboardSnapshotWrite {
            ok: true,
            replaced: existing.is_some(),
            snapshot: MonthlyDashboardSnapshot {
                month: month.into(),
                payload,
                captured_at: now_api.into(),
            },
        };
        Ok((owner.id, saved))
    })?;
    // The historical API keeps the captured month even if this follow-up update fails.
    write_one(
        connection,
        "UPDATE ledger_dashboardpreferences SET last_snapshot_month = ?1, updated_at = ?2 WHERE id = ?3",
        params![month, now_db, preference_id],
    )?;
    Ok(saved)
}
