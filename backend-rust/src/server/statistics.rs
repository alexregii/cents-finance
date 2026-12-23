//! HTTP adapter for the shared native statistics dispatcher.

use super::{HttpResponse, RouteInput, json_response};
use crate::server::routing::{Route, WRITE, api};
use backend_rust::statistics::{MovementAnalysisSource, StatisticsClock, http};
use chrono::Utc;

pub(super) const ROUTES: &[Route] = &[
    api("/api/statistics/", &[("GET", WRITE, dispatch)]),
    api(
        "/api/statistics/{year}/{month}/",
        &[("GET", WRITE, dispatch)],
    ),
];

fn dispatch(
    RouteInput {
        request,
        params,
        query,
        connection,
        ..
    }: RouteInput<'_>,
) -> HttpResponse {
    let instant = Utc::now();
    let today = backend_rust::ledger::calendar::madrid_date(instant).to_string();
    let now = instant.to_rfc3339();
    let source = MovementAnalysisSource;
    let clock = StatisticsClock {
        today: &today,
        now: &now,
    };
    let result = http::statistics_get_with_preference(
        params.year.zip(params.month),
        query,
        connection,
        clock,
        &source,
        super::http::preferences(request).as_deref(),
    );
    json_response(result)
}

#[cfg(test)]
mod tests {
    #[test]
    fn statistics_paths_require_two_numbers_and_only_accept_get() {
        let routes = crate::server::application_routes().unwrap();
        for path in [
            "/api/other/",
            "/api/statistics/2025/",
            "/api/statistics/a/2/",
            "/api/statistics/2025/2",
        ] {
            assert!(routes.resolve("GET", path).is_none());
        }
        for (path, expected) in [
            ("/api/statistics/", None),
            ("/api/statistics/2025/02/", Some((2025, 2))),
        ] {
            let route = routes.resolve("GET", path).unwrap();
            assert!(route.handler.is_ok());
            assert_eq!(route.params.year.zip(route.params.month), expected);
            assert_eq!(
                routes.resolve("POST", path).unwrap().handler.unwrap_err(),
                crate::server::MethodError::Html("GET".into())
            );
        }
    }
}
