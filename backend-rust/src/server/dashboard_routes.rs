//! Session identity, HTTP decoding and response policy for Inicio.
use super::http::{failure, internal_error};
use super::routing::{READ, Route, WRITE, api, last_decoded_value};
use super::{HttpResponse, RequestContext, RouteInput, body_json, reply, with_csrf_cookie};
use backend_rust::dashboard::{self, DashboardError, DashboardPreferences, format_timestamp};
use chrono::Utc;
use serde_json::{Value, json};

pub(super) const ROUTES: &[Route] = &[
    api("/api/bootstrap/", &[("GET", READ, bootstrap)]),
    api("/api/dashboard/overview/", &[("GET", READ, overview)]),
    api(
        "/api/dashboard/preferences/",
        &[
            ("GET", READ, preferences_get),
            ("PUT", WRITE, preferences_put),
        ],
    ),
    api(
        "/api/dashboard/preferences/reset/",
        &[("POST", WRITE, preferences_reset)],
    ),
    api(
        "/api/dashboard/snapshot/",
        &[("GET", READ, snapshot_get), ("POST", WRITE, snapshot_post)],
    ),
];

fn user_id(context: &RequestContext) -> Option<i64> {
    context.authenticated_user.as_ref().map(|user| user.user_id)
}

fn respond(context: &RequestContext, result: Result<Value, DashboardError>) -> HttpResponse {
    match result {
        Ok(payload) => with_csrf_cookie(reply(200, payload), context),
        Err(DashboardError::Invalid(message)) => failure(400, message),
        Err(DashboardError::Metrics(error)) => failure(500, error.to_string()),
        Err(DashboardError::Accounts(_)) => failure(500, "No se pudieron leer las cuentas."),
        Err(DashboardError::Recurring(_)) => failure(500, "No se pudieron leer los recurrentes."),
        Err(_) => internal_error(),
    }
}

fn bootstrap(input: RouteInput<'_>) -> HttpResponse {
    // Bootstrap revisits the ledger for the active month, balances and warnings.
    // The server drops this connection at the end of the request.
    if input
        .connection
        .pragma_update(None, "cache_size", -8192)
        .is_err()
    {
        return internal_error();
    }
    let context = input.context;
    let configured = bank_sync::BankingConfig::configured();
    let banking = configured && bank_sync::personal::permitted(input.connection);
    let result = dashboard::bootstrap_with_overview(
        input.connection,
        user_id(context),
        Utc::now(),
        banking,
        super::http::prefers(input.request, r#"include="overview""#),
    );
    respond(
        context,
        result.map(|mut payload| {
            payload["csrf_token"] = json!(context.csrf_form_token);
            if banking
                && let Some(choice) = super::bank_connect_routes::pending_choice(user_id(context))
            {
                payload["bank_choice"] = choice;
            }
            if !configured
                && bank_sync::personal::directory().is_some()
                && super::auth_routes::owner_password(&input).is_some()
            {
                payload["can_setup_bank"] = json!(true);
            }
            payload
        }),
    )
}

fn overview(input: RouteInput<'_>) -> HttpResponse {
    respond(
        input.context,
        dashboard::live_overview(input.connection, Utc::now()),
    )
}

fn preferences_response(
    context: &RequestContext,
    result: Result<DashboardPreferences, DashboardError>,
) -> HttpResponse {
    respond(
        context,
        result.map(|preferences| json!({"ok":true, "preferences":preferences})),
    )
}

fn preferences_get(input: RouteInput<'_>) -> HttpResponse {
    preferences_response(
        input.context,
        dashboard::get_preferences(input.connection, user_id(input.context), format_timestamp),
    )
}

fn preferences_put(input: RouteInput<'_>) -> HttpResponse {
    let payload = match body_json(input.body) {
        Ok(payload) => payload,
        Err(message) => return failure(400, message),
    };
    let (now_db, now_api) = dashboard::timestamps(Utc::now());
    preferences_response(
        input.context,
        dashboard::update_preferences(
            input.connection,
            user_id(input.context),
            &payload,
            &now_db,
            &now_api,
            format_timestamp,
        ),
    )
}

fn preferences_reset(input: RouteInput<'_>) -> HttpResponse {
    let (now_db, now_api) = dashboard::timestamps(Utc::now());
    preferences_response(
        input.context,
        dashboard::reset_preferences(
            input.connection,
            user_id(input.context),
            &now_db,
            &now_api,
            format_timestamp,
        ),
    )
}

fn snapshot_get(input: RouteInput<'_>) -> HttpResponse {
    let month = last_decoded_value(input.query, "month")
        .filter(|month| !month.is_empty())
        .unwrap_or_else(|| dashboard::current_month(Utc::now()));
    let result = dashboard::get_snapshot(
        input.connection,
        user_id(input.context),
        &month,
        format_timestamp,
    );
    respond(
        input.context,
        result.map(|snapshot| json!({"snapshot":snapshot})),
    )
}

fn snapshot_post(input: RouteInput<'_>) -> HttpResponse {
    let result = dashboard::capture_snapshot(input.connection, user_id(input.context), Utc::now());
    respond(input.context, result.map(|snapshot| json!(snapshot)))
}

#[cfg(test)]
mod tests {
    #[test]
    fn route_registration_covers_bootstrap_and_dashboard_mutations() {
        let router = crate::server::application_routes().unwrap();
        for (method, path) in [
            ("GET", "/api/bootstrap/"),
            ("GET", "/api/dashboard/overview/"),
            ("GET", "/api/dashboard/preferences/"),
            ("PUT", "/api/dashboard/preferences/"),
            ("POST", "/api/dashboard/preferences/reset/"),
            ("GET", "/api/dashboard/snapshot/"),
            ("POST", "/api/dashboard/snapshot/"),
        ] {
            let route = router.resolve(method, path).unwrap();
            assert!(route.handler.is_ok() && route.policy.authenticated);
            assert_eq!(route.policy.csrf, method != "GET");
        }
    }
}
