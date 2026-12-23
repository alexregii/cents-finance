//! HTTP adapter for the account and reconciliation domain handlers.

use super::http::{internal_error, not_found};
use super::{HttpResponse, RouteInput, category_api_datetime, json_response, with_csrf_cookie};
use crate::server::routing::{Route, WRITE, api};
use backend_rust::json_body::JsonResponse;
use backend_rust::ledger::accounts::{self, AccountContext, AccountResult};
use chrono::Utc;
use std::{env, path::Path};

pub(super) const ROUTES: &[Route] = &[
    api(
        "/api/accounts/",
        &[
            ("GET", WRITE, |input| {
                respond(input, |req, ctx| {
                    accounts::accounts_get(req.connection, ctx)
                })
            }),
            ("POST", WRITE, |input| {
                respond(input, |req, ctx| {
                    accounts::accounts_post(req.connection, req.body, ctx)
                })
            }),
        ],
    ),
    api(
        "/api/accounts/{pk}/",
        &[
            ("GET", WRITE, |input| {
                by_id(input, |req, id, ctx| {
                    accounts::account_detail_get_with_actions(
                        req.connection,
                        id,
                        ctx,
                        super::http::prefers(req.request, r#"include="actions""#),
                    )
                })
            }),
            ("PATCH", WRITE, |input| {
                by_id(input, |req, id, ctx| {
                    accounts::account_detail_patch(req.connection, id, req.body, ctx)
                })
            }),
            ("DELETE", WRITE, |input| {
                by_id(input, |req, id, _| {
                    accounts::account_detail_delete(req.connection, id)
                })
            }),
        ],
    ),
    api(
        "/api/accounts/{pk}/reconciliations/",
        &[
            ("GET", WRITE, |input| {
                by_id(input, |req, id, ctx| {
                    accounts::account_reconciliations_get(req.connection, id, ctx)
                })
            }),
            ("POST", WRITE, |input| {
                by_id(input, |req, id, ctx| {
                    accounts::account_reconciliations_post(req.connection, id, req.body, ctx)
                })
            }),
        ],
    ),
];

fn by_id(
    input: RouteInput<'_>,
    operation: fn(RouteInput<'_>, i64, &AccountContext<'_>) -> AccountResult<JsonResponse>,
) -> HttpResponse {
    match input.params.pk {
        Some(id) => respond(input, |req, ctx| operation(req, id, ctx)),
        None => not_found(),
    }
}

fn respond(
    input: RouteInput<'_>,
    operation: impl FnOnce(RouteInput<'_>, &AccountContext<'_>) -> AccountResult<JsonResponse>,
) -> HttpResponse {
    let context = input.context;
    let now = Utc::now();
    let local_today = now
        .with_timezone(&backend_rust::ledger::calendar::zone())
        .date_naive()
        .to_string();
    let created_at_utc = now.format("%Y-%m-%dT%H:%M:%S%.6fZ").to_string();
    let banking_key_path = env::var("ENABLE_BANKING_PRIVATE_KEY_PATH")
        .unwrap_or_else(|_| "/run/secrets/enable_banking_private_key".to_owned());
    let banking_configured = (bank_sync::personal::load().is_some()
        && bank_sync::personal::permitted(input.connection))
        || banking_is_configured(
            &env::var("ENABLE_BANKING_APP_ID").unwrap_or_default(),
            &env::var("ENABLE_BANKING_REDIRECT_URL").unwrap_or_default(),
            Path::new(&banking_key_path),
        );
    let account_context = AccountContext {
        local_today: &local_today,
        created_at_utc: &created_at_utc,
        banking_configured,
        localize_datetime: &localize_datetime,
    };
    match operation(input, &account_context) {
        Ok(response) if response.status == 404 => not_found(),
        Ok(response) => with_csrf_cookie(json_response(response), context),
        Err(_) => internal_error(),
    }
}

pub(super) fn localize_datetime(value: &str) -> String {
    category_api_datetime(Some(value))
}

fn banking_is_configured(app_id: &str, redirect_url: &str, private_key_path: &Path) -> bool {
    !app_id.trim().is_empty() && !redirect_url.trim().is_empty() && private_key_path.is_file()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn banking_configuration_requires_redirect_even_with_key_and_app_id() {
        let key = std::env::temp_dir().join(format!(
            "backend-rust-banking-config-{}",
            std::process::id()
        ));
        std::fs::write(&key, "synthetic private key fixture").unwrap();
        assert!(key.is_file());
        assert!(!banking_is_configured("synthetic-app", "", &key));
        assert!(banking_is_configured(
            "synthetic-app",
            "https://example.test/return",
            &key
        ));
        std::fs::remove_file(key).unwrap();
    }

    #[test]
    fn account_datetime_localization_carries_days_and_observes_dst() {
        assert_eq!(
            localize_datetime("2026-12-09 23:17:54.000478"),
            "2026-12-10T00:17:54.000478+01:00"
        );
        assert_eq!(
            localize_datetime("2026-03-29 01:30:00"),
            "2026-03-29T03:30:00+02:00"
        );
        assert_eq!(
            localize_datetime("2026-10-25 01:30:00"),
            "2026-10-25T02:30:00+01:00"
        );
    }
}
