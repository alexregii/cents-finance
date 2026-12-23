//! Review decisions are conditional on the evidence seen by the user.
use super::{
    Charge, Pattern, REVIEW_FIELDS, Review, View, categorized_pattern, charges_by_identity,
    evidence_signature, money, money_text, timestamp_precision,
};
use crate::{
    json_body::strict_id,
    ledger::{
        Cents, MAX_TRANSACTION_CENTS, balances::parse_django_date, calendar::complete_date,
        quantize_django_cents, write, write_one,
    },
};
use chrono::{Days, NaiveDate, Utc};
use rusqlite::{Connection, Error, OptionalExtension, Transaction, params};
use serde_json::{Value, json};

#[derive(Debug)]
pub enum ReviewError {
    Invalid(&'static str),
    Conflict(&'static str, &'static str),
    Storage(Error),
}

impl From<Error> for ReviewError {
    fn from(error: Error) -> Self {
        Self::Storage(error)
    }
}

type Outcome = Result<(bool, Value), ReviewError>;

struct Decision<'a> {
    account: i64,
    concept: &'a str,
    signature: &'a str,
    expected_revision: u64,
    status: &'static str,
    next_date: Option<String>,
    periodicity: bool,
    annual_cost: Option<Cents>,
}

impl<'a> Decision<'a> {
    fn from_payload(payload: &'a Value, today: NaiveDate) -> Result<Self, &'static str> {
        let account =
            strict_id(&payload["account_id"]).ok_or("La cuenta indicada no es válida.")?;
        let concept = payload["normalized_description"]
            .as_str()
            .filter(|value| !value.is_empty() && value.chars().count() <= 180)
            .ok_or("El concepto indicado no es válido.")?;
        let expected_revision = payload["expected_revision"]
            .as_u64()
            .ok_or("La revisión ha cambiado. Recarga Plan antes de decidir.")?;
        let status = match payload["action"].as_str() {
            Some("accept") => "accepted",
            Some("dismiss") => "dismissed",
            _ => return Err("Elige aceptar o descartar la sugerencia."),
        };
        let signature = payload["evidence_signature"]
            .as_str()
            .filter(|value| {
                value.len() == 64
                    && value
                        .bytes()
                        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            })
            .ok_or("Recarga Plan antes de revisar esta sugerencia.")?;
        let mut decision = Self {
            account,
            concept,
            signature,
            expected_revision,
            status,
            next_date: None,
            periodicity: false,
            annual_cost: None,
        };
        if status == "accepted" {
            decision.next_date = Some(
                payload["next_review_date"]
                    .as_str()
                    .and_then(|date| parse_django_date(date).ok().flatten())
                    .filter(|date| {
                        complete_date(date)
                            .is_some_and(|date| (today..=today + Days::new(1825)).contains(&date))
                    })
                    .ok_or("Indica una próxima revisión entre hoy y los próximos cinco años.")?,
            );
            if let Some(value) = payload.get("monthly_periodicity_confirmed") {
                decision.periodicity = value
                    .as_bool()
                    .ok_or("La confirmación de periodicidad no es válida.")?;
            }
            let raw = match &payload["confirmed_annual_cost"] {
                Value::Null => return Ok(decision),
                Value::String(value) if value.is_empty() => return Ok(decision),
                Value::String(value) => std::borrow::Cow::Borrowed(value.as_str()),
                Value::Number(value) => std::borrow::Cow::Owned(value.to_string()),
                _ => return Err("El coste anual confirmado no es válido."),
            };
            decision.annual_cost = Some(
                quantize_django_cents(&raw)
                    .map_err(|_| "El coste anual confirmado no es válido.")?
                    .filter(|value| (1..=MAX_TRANSACTION_CENTS).contains(value))
                    .ok_or("El coste anual confirmado debe ser mayor que cero.")?,
            );
        }
        Ok(decision)
    }

    fn matches(&self, review: &Review) -> bool {
        review.status == self.status
            && review.signature == self.signature
            && review.next_date == self.next_date
            && review.periodicity == self.periodicity
            && review.annual_cost == self.annual_cost
    }

    fn existing(&self, db: &Connection) -> rusqlite::Result<Option<(i64, Review)>> {
        db.query_row(
            &format!(
                "SELECT {REVIEW_FIELDS},id FROM ledger_subscriptionreview
                      WHERE account_id=?1 AND normalized_description=?2"
            ),
            params![self.account, self.concept],
            |row| Ok((row.get("id")?, Review::read(row)?)),
        )
        .optional()
    }

    fn result(&self, review: &Review, created: bool, idempotent: bool) -> (bool, Value) {
        (
            created,
            json!({
                "ok": true, "idempotent": idempotent,
                "review": {
                    "account_id": self.account, "normalized_description": self.concept,
                    "status": review.status, "revision": review.revision,
                    "evidence_signature": review.signature, "next_review_date": review.next_date,
                    "monthly_periodicity_confirmed": review.periodicity,
                    "confirmed_annual_cost": review.annual_cost.map(money),
                    "reviewed_at": review.reviewed_at.to_rfc3339_opts(timestamp_precision(&review.reviewed_at), false),
                },
            }),
        )
    }
}

pub fn review(connection: &mut Connection, payload: &Value, today: NaiveDate) -> Outcome {
    let decision = Decision::from_payload(payload, today).map_err(ReviewError::Invalid)?;
    write(connection, |tx| apply_review(tx, &decision, today))
}

fn apply_review(tx: &Transaction<'_>, decision: &Decision<'_>, today: NaiveDate) -> Outcome {
    let (id, revision) = match decision.existing(tx)? {
        Some((_, row)) if decision.matches(&row) => {
            return Ok(decision.result(&row, false, true));
        }
        Some((id, row)) => (Some(id), row.revision),
        None => (None, 0),
    };
    if u64::try_from(revision) != Ok(decision.expected_revision) {
        return Err(ReviewError::Conflict(
            "review_changed",
            "La revisión cambió en otra solicitud. Recarga Plan antes de decidir.",
        ));
    }
    let Some((charges, pattern)) = current_candidate(tx, decision, today)? else {
        return Err(ReviewError::Conflict(
            "stale_evidence",
            "La sugerencia ya no está disponible. Recarga Plan.",
        ));
    };
    if evidence_signature(&charges) != decision.signature {
        return Err(ReviewError::Conflict(
            "stale_evidence",
            "Los movimientos cambiaron desde que cargaste Plan. Recarga antes de revisar.",
        ));
    }
    let next = revision.checked_add(1).ok_or(Error::InvalidQuery)?;
    let saved = save_review(tx, decision, id, next, &pattern)?;
    Ok(decision.result(&saved, id.is_none(), false))
}

fn save_review(
    tx: &Transaction<'_>,
    decision: &Decision<'_>,
    id: Option<i64>,
    revision: i64,
    pattern: &Pattern,
) -> rusqlite::Result<Review> {
    let sql = if id.is_none() {
        "INSERT INTO ledger_subscriptionreview (account_id, normalized_description, status, revision,
            evidence_signature, reviewed_monthly_amount, reviewed_months_seen, next_review_date,
            monthly_periodicity_confirmed, confirmed_annual_cost, reviewed_at, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?11)"
    } else {
        "UPDATE ledger_subscriptionreview SET status=?3, revision=?4, evidence_signature=?5,
            reviewed_monthly_amount=?6, reviewed_months_seen=?7, next_review_date=?8, monthly_periodicity_confirmed=?9,
            confirmed_annual_cost=?10, reviewed_at=?11, updated_at=?11
         WHERE account_id=?1 AND normalized_description=?2"
    };
    let amount = pattern.review_amount().sql();
    let months = pattern.months_seen as u16;
    let annual = decision.annual_cost.map(money_text);
    let now = Utc::now().format("%Y-%m-%d %H:%M:%S%.6f").to_string();
    let values = params![
        decision.account,
        decision.concept,
        decision.status,
        revision,
        decision.signature,
        amount,
        months,
        decision.next_date,
        decision.periodicity,
        annual,
        now
    ];
    write_one(tx, sql, values)?;

    // RETURNING precedes AFTER triggers. Compare the stored values before decoding
    // money or booleans, which can normalize a changed value to the expected one.
    let expected_id = id.unwrap_or_else(|| tx.last_insert_rowid());
    tx.query_row(
        &format!(
            "SELECT {REVIEW_FIELDS},id FROM ledger_subscriptionreview
             WHERE account_id=?1 AND normalized_description=?2 AND status=?3 AND revision=?4
               AND evidence_signature=?5 AND reviewed_monthly_amount=?6 AND reviewed_months_seen=?7
               AND next_review_date IS ?8 AND monthly_periodicity_confirmed=?9
               AND confirmed_annual_cost IS ?10 AND reviewed_at=?11 AND updated_at=?11"
        ),
        values,
        |row| {
            if row.get::<_, i64>("id")? != expected_id {
                return Err(Error::InvalidQuery);
            }
            Review::read(row)
        },
    )
}

fn current_candidate(
    connection: &Connection,
    decision: &Decision<'_>,
    today: NaiveDate,
) -> rusqlite::Result<Option<(Vec<Charge>, Pattern)>> {
    let view = View::Review {
        account: decision.account,
        concept: decision.concept,
    };
    let Some((_, charges)) = charges_by_identity(connection, today, view)?.pop() else {
        return Ok(None);
    };
    let Some((category, pattern)) = categorized_pattern(&charges, today) else {
        return Ok(None);
    };
    let active = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM ledger_account a, ledger_category c WHERE a.id=?1 AND c.id=?2 AND a.active=1 AND c.active=1)",
        params![decision.account, category],
        |row| row.get::<_, bool>(0),
    )?;
    Ok(active.then_some((charges, pattern)))
}
