use crate::ledger::{django_decimal_input, write, write_one};
use chrono::Utc;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;

pub const PROMOTION_STATUS: &str = "NO_PROMOTION";

#[derive(PartialEq)]
pub struct AutomationSettings {
    pub id: Option<i64>,
    pub llm_enabled: bool,
    pub auto_apply_enabled: bool,
    pub confidence_threshold: f64,
    pub updated_at: Option<String>,
}

impl Default for AutomationSettings {
    fn default() -> Self {
        Self {
            id: None,
            llm_enabled: true,
            auto_apply_enabled: false,
            confidence_threshold: 0.9,
            updated_at: None,
        }
    }
}

impl AutomationSettings {
    pub fn load(db: &Connection) -> rusqlite::Result<Self> {
        db.query_row(
            "SELECT id, llm_enabled, auto_apply_enabled, confidence_threshold, updated_at
             FROM ledger_automationsettings ORDER BY id LIMIT 1",
            [],
            |r| {
                Ok(Self {
                    id: Some(r.get(0)?),
                    llm_enabled: r.get(1)?,
                    auto_apply_enabled: r.get(2)?,
                    confidence_threshold: r.get(3)?,
                    updated_at: Some(r.get(4)?),
                })
            },
        )
        .optional()
        .map(Option::unwrap_or_default)
    }

    pub fn update(
        db: &mut Connection,
        llm: bool,
        auto_apply: bool,
        threshold: f64,
    ) -> rusqlite::Result<Self> {
        write(db, |tx| {
            let mut settings = Self {
                llm_enabled: llm,
                auto_apply_enabled: auto_apply,
                confidence_threshold: threshold,
                ..Self::load(tx)?
            };
            settings.save(tx)?;
            Ok(settings)
        })
    }

    /// Save using the caller's write transaction, which also guards the first-row lookup.
    pub fn save(&mut self, db: &Connection) -> rusqlite::Result<()> {
        let updated_at = Utc::now().format("%Y-%m-%d %H:%M:%S%.6f").to_string();
        let threshold = format!("{:.3}", self.confidence_threshold);
        let id = match self.id {
            Some(id) => {
                write_one(
                    db,
                    "UPDATE ledger_automationsettings SET llm_enabled=?1, auto_apply_enabled=?2,
                           confidence_threshold=?3, updated_at=?4 WHERE id=?5",
                    params![self.llm_enabled, self.auto_apply_enabled, threshold, updated_at, id],
                )?;
                id
            }
            None => db.query_row(
                "INSERT INTO ledger_automationsettings (llm_enabled,auto_apply_enabled,confidence_threshold,updated_at)
                 VALUES (?1,?2,?3,?4) RETURNING id",
                params![self.llm_enabled, self.auto_apply_enabled, threshold, updated_at],
                |row| row.get(0),
            )?,
        };
        let persisted = Self::load(db)?;
        if persisted.id != Some(id)
            || persisted.llm_enabled != self.llm_enabled
            || persisted.auto_apply_enabled != self.auto_apply_enabled
            || persisted.confidence_threshold
                != threshold
                    .parse::<f64>()
                    .map_err(|_| rusqlite::Error::InvalidQuery)?
            || persisted.updated_at.as_deref() != Some(&updated_at)
        {
            return Err(rusqlite::Error::InvalidQuery);
        }
        *self = persisted;
        Ok(())
    }
}

pub fn confidence_threshold_field(value: Option<&Value>) -> Result<f64, &'static str> {
    let value = django_decimal_input(value)?.ok_or("Este campo es obligatorio.")?;
    if value.digits > 4 {
        return Err("Asegúrese de que no haya más de 4 dígitos en total.");
    }
    if value.decimals > 3 {
        return Err("Asegúrese de que no haya más de 3 dígitos decimales.");
    }
    if value.digits - value.decimals > 1 {
        return Err("Asegúrese de que no haya más de 1 dígito antes del punto decimal");
    }
    value
        .normalized
        .parse()
        .map_err(|_| "Introduzca un número.")
}
