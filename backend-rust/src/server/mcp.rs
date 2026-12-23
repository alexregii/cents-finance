//! Short-lived, per-process capabilities. Restarting Cents clears every grant.
//! A backup must never restore access that the owner previously revoked.
use super::routing::{Route, WRITE, api};
use super::{
    HttpResponse, RouteInput, RoutePolicy, auth_hash, auth_routes, body_json,
    http::request_headers, random_string, reply_with_headers, verify_password,
};
use backend_rust::statistics::{MovementAnalysisSource, StatisticsClock, http};
use chrono::Utc;
use rusqlite::Connection;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Mutex;
use subtle::ConstantTimeEq;

pub(super) const SUMMARY: &str = "/api/mcp/summary/";
pub(super) const MANAGE: &str = "/api/mcp/clients/";
pub(super) const ROUTES: &[Route] = &[
    api(
        MANAGE,
        &[
            ("GET", WRITE, manage),
            ("POST", WRITE, manage),
            ("DELETE", WRITE, manage),
        ],
    )
    .fallback(None),
    api(SUMMARY, &[("GET", RoutePolicy::PUBLIC, live)]).fallback(None),
    api("/api/mcp/export/", &[("GET", WRITE, export)]).fallback(None),
];

struct Grant {
    id: String,
    name: String,
    digest: [u8; 32],
    months: u64,
    expires: i64,
    owner: i64,
    binding: String,
    database: std::path::PathBuf,
}
static GRANTS: Mutex<Vec<Grant>> = Mutex::new(Vec::new());

fn respond(code: u16, value: Value) -> HttpResponse {
    reply_with_headers(
        code,
        value,
        &[
            ("Cache-Control", "private, no-store"),
            ("Vary", "Authorization, Cookie"),
        ],
    )
}
pub(super) fn reject(code: u16) -> HttpResponse {
    respond(code, json!({"ok":false}))
}
fn manage(input: RouteInput<'_>) -> HttpResponse {
    let Some((owner, password)) = auth_routes::owner_password(&input) else {
        return reject(403);
    };
    let method = input.request.method().as_str();
    let data = body_json(input.body).unwrap_or_default();
    if method == "POST" {
        let supplied = data["password"].as_str().unwrap_or_default();
        if supplied.is_empty()
            || supplied.len() > 4096
            || verify_password(supplied, &password).is_none()
        {
            return respond(403, json!({"ok":false,"code":"mcp_password"}));
        }
    }
    let now = Utc::now().timestamp();
    let Ok(mut grants) = GRANTS.lock() else {
        return reject(503);
    };
    let binding = auth_hash(&password);
    grants.retain(|g| {
        g.expires > now
            && (g.owner != owner || g.database != input.database || g.binding == binding)
    });
    let mine = |g: &Grant| g.owner == owner && g.database == input.database && g.binding == binding;
    match method {
        "GET" => respond(
            200,
            json!({"clients":grants.iter().filter(|g|mine(g)).map(|g|json!({
            "name":g.name,"id":g.id,"expires":g.expires,"months":g.months
        })).collect::<Vec<_>>()}),
        ),
        "DELETE" => {
            let Some(id) = data["id"].as_str() else {
                return reject(400);
            };
            grants.retain(|g| !(mine(g) && g.id == id));
            respond(200, json!({"ok":true}))
        }
        "POST" => {
            let name = data["name"].as_str().unwrap_or_default().trim();
            let months = data["months"].as_u64().unwrap_or_default();
            let days = data["days"].as_i64().unwrap_or_default();
            if name.is_empty()
                || name.chars().count() > 48
                || name.chars().any(char::is_control)
                || !matches!(months, 1 | 3 | 6 | 12)
                || !matches!(days, 1 | 7 | 30)
            {
                return reject(400);
            }
            if grants.len() >= 32 {
                return reject(409);
            }
            let token = format!("cents_{}", random_string(48));
            let id = random_string(20);
            grants.push(Grant {
                id: id.clone(),
                name: name.to_owned(),
                digest: Sha256::digest(token.as_bytes()).into(),
                months,
                expires: now + days * 86400,
                owner,
                binding,
                database: input.database.to_owned(),
            });
            respond(201, json!({"id":id,"token":token}))
        }
        _ => reject(405),
    }
}
fn export(input: RouteInput<'_>) -> HttpResponse {
    if auth_routes::owner_password(&input).is_none() {
        return reject(403);
    }
    report(input.connection, 12)
}
pub(super) fn live_token<'a>(request: &'a super::Request, query: &str) -> Result<&'a str, u16> {
    if auth_routes::demo_mode() || !query.is_empty() {
        return Err(403);
    }
    let mut headers = request_headers(request, "Authorization");
    let Some(token) = headers.next().and_then(|v| v.strip_prefix("Bearer cents_")) else {
        return Err(401);
    };
    if headers.next().is_some()
        || token.len() != 48
        || !token.bytes().all(|b| b.is_ascii_alphanumeric())
    {
        return Err(401);
    }
    Ok(token)
}

fn live(input: RouteInput<'_>) -> HttpResponse {
    let token = match live_token(input.request, input.query) {
        Ok(token) => token,
        Err(code) => return reject(code),
    };
    let digest: [u8; 32] = Sha256::digest(format!("cents_{token}").as_bytes()).into();
    let Ok(grants) = GRANTS.lock() else {
        return reject(503);
    };
    let Some(g) = grants.iter().find(|g| {
        bool::from(g.digest.ct_eq(&digest))
            && g.database == input.database
            && g.expires > Utc::now().timestamp()
    }) else {
        return reject(401);
    };
    let (owner, binding, months) = (g.owner, g.binding.clone(), g.months);
    drop(grants);
    if !auth_routes::active_owner_hash(input.connection, owner)
        .is_some_and(|p| auth_hash(&p) == binding)
    {
        return reject(401);
    }
    report(input.connection, months)
}

fn report(db: &Connection, months: u64) -> HttpResponse {
    let instant = Utc::now();
    let clock = StatisticsClock {
        today: &backend_rust::ledger::calendar::madrid_date(instant).to_string(),
        now: &instant.to_rfc3339(),
    };
    let result = http::statistics_get(
        None,
        "period=12&basis=analytics",
        db,
        clock,
        &MovementAnalysisSource,
    );
    if result.status != 200 {
        return reject(503);
    }
    let Some(series) = result.body["monthly_series"].as_array() else {
        return reject(503);
    };
    // Limit by calendar month before removing periods with unknown activity.
    let cutoff = backend_rust::ledger::calendar::madrid_date(instant)
        .checked_sub_months(chrono::Months::new(months as u32 - 1))
        .unwrap()
        .format("%Y-%m")
        .to_string();
    let mut rows = Vec::new();
    for row in series {
        if row["activity_status"] != "recorded"
            || row["month"].as_str().unwrap_or_default() < cutoff.as_str()
        {
            continue;
        }
        let mut item = json!({"activity_status":"recorded"});
        for key in [
            "month",
            "date_from",
            "date_to",
            "is_partial",
            "income",
            "net_expense",
            "analytical_result",
        ] {
            item[key] = row[key].clone();
        }
        rows.push(item);
    }
    respond(
        200,
        json!({"scope":{"basis":"analytics"},"monthly_series":rows}),
    )
}
