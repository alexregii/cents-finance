use super::{
    AnalysisSource, StatisticsClock, StatisticsError, StatisticsRequest,
    api_statistics_month_with_source, period_report,
};
use crate::json_body::JsonResponse;
use rusqlite::Connection;
use serde_json::{Value, json};

impl StatisticsError {
    pub fn status_code(&self) -> u16 {
        match self {
            Self::Invalid(_) => 400,
            Self::Busy => 503,
            Self::Internal(_) => 500,
        }
    }

    pub fn as_json(&self) -> Value {
        let message = if matches!(self, Self::Internal(_)) {
            "Servicio no disponible."
        } else {
            self.message()
        };
        json!({"ok":false,"error":message})
    }
}

/// The server has already selected GET and validated the numeric path segments.
pub fn statistics_get(
    month: Option<(i64, i64)>,
    query: &str,
    connection: &Connection,
    clock: StatisticsClock<'_>,
    source: &dyn AnalysisSource,
) -> JsonResponse {
    statistics_get_with_preference(month, query, connection, clock, source, None)
}

/// The UI requests both breakdowns in one report. Older clients and month
/// detail keep their exact response and the saved report URL stays stable.
pub fn statistics_get_with_preference(
    month: Option<(i64, i64)>,
    query: &str,
    connection: &Connection,
    clock: StatisticsClock<'_>,
    source: &dyn AnalysisSource,
    prefer: Option<&str>,
) -> JsonResponse {
    let query: std::collections::BTreeMap<_, _> = crate::query::pairs(query).flatten().collect();
    let request = StatisticsRequest {
        period: query.get("period").map(String::as_str),
        basis: query.get("basis").map(String::as_str),
        date_from: query.get("date_from").map(String::as_str),
        date_to: query.get("date_to").map(String::as_str),
    };
    let result = match month {
        None => period_report(
            connection,
            &request,
            clock,
            source,
            prefer.is_some_and(|value| {
                value
                    .split(',')
                    .any(|item| item.trim() == r#"include="income_categories""#)
            }),
        ),
        Some((year, month)) => match (i32::try_from(year), u32::try_from(month)) {
            (Ok(year), Ok(month)) => {
                api_statistics_month_with_source(connection, year, month, &request, clock, source)
            }
            _ => Err(StatisticsError::new("Mes no válido.")),
        },
    };
    match result {
        Ok(body) => JsonResponse { status: 200, body },
        Err(error) => JsonResponse {
            status: error.status_code(),
            body: error.as_json(),
        },
    }
}
