//! HTTP status codes and JSON for operations on a bank connection.

use super::bank_connect_routes::{authorization_url, client, when_configured};
use super::http::{Request, failure, internal_error, not_found, request_header};
use super::{HttpResponse, RouteInput, body_json, reply};
use crate::server::routing::{Route, WRITE, api};
use backend_rust::ledger::accounts::{api_bank_error, bank_connection_json};
use backend_rust::ledger::timestamp_utc;
use bank_sync::connections::lifecycle::{BankConnection, Disconnect, SyncMode, SyncOutcome};
use bank_sync::connections::sqlite_timestamp;
use bank_sync::{
    BankingConfig, EnableBankingClient, FailureDisposition, GENERIC_FAILURE, PsuContext,
    QueueError, SyncRun, UNAVAILABLE_ERROR, claim_due_auto_syncs, latest_sync_run,
};
use chrono::{TimeDelta, Utc};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use std::path::PathBuf;

const AUTO_SYNC_STALE_HOURS: i64 = 3;

pub(super) const ROUTES: &[Route] = &[
    api(
        "/api/bank-connections/sync/auto/",
        &[("POST", WRITE, auto_sync)],
    ),
    api(
        "/api/bank-connections/{pk}/reconnect/",
        &[("POST", WRITE, |input| when_configured(input, reconnect))],
    ),
    api(
        "/api/bank-connections/{pk}/sync/",
        &[("POST", WRITE, |input| sync(input, SyncMode::Immediate))],
    ),
    api(
        "/api/bank-connections/{pk}/sync/async/",
        &[("POST", WRITE, |input| sync(input, SyncMode::Enqueue))],
    ),
    api(
        "/api/bank-connections/{pk}/sync/status/",
        &[("GET", WRITE, |input| with_bank(input, sync_status))],
    ),
    api(
        "/api/bank-connections/{pk}/status/",
        &[("GET", WRITE, |input| {
            with_bank(input, |db, bank| {
                bank_response(db, bank, 200, json!({"ok":true}))
            })
        })],
    ),
    api(
        "/api/bank-connections/{pk}/disconnect/",
        &[("POST", WRITE, |input| with_bank(input, disconnect))],
    ),
];

fn with_bank(
    input: RouteInput<'_>,
    operation: impl FnOnce(&mut Connection, &BankConnection) -> HttpResponse,
) -> HttpResponse {
    let Some(id) = input.params.pk else {
        return not_found();
    };
    match BankConnection::load(input.connection, id) {
        Ok(Some(bank)) => operation(input.connection, &bank),
        Ok(None) => not_found(),
        Err(_) => internal_error(),
    }
}

fn bank_response(
    db: &Connection,
    bank: &BankConnection,
    status: u16,
    mut payload: Value,
) -> HttpResponse {
    let Ok(Some(current)) =
        bank_connection_json(db, bank.id(), &super::accounts::localize_datetime)
    else {
        return internal_error();
    };
    payload["connection"] = current;
    reply(status, payload)
}

fn reconnect(input: RouteInput<'_>) -> HttpResponse {
    let body = input.body;
    with_bank(input, |db, connection| {
        let Some(bank) = connection.reconnect(Utc::now(), timestamp_utc) else {
            return failure(
                409,
                "Solo puedes reconectar si el permiso caduca en los próximos 14 días o si la conexión necesita una nueva autorización.",
            );
        };
        let payload = match body_json(body) {
            Ok(value) => value,
            Err(message) => return failure(400, message),
        };
        match authorization_url(bank, &payload) {
            Ok(url) => bank_response(db, connection, 200, json!({"ok":true,"url":url})),
            Err(response) => response,
        }
    })
}

fn psu_context(request: &Request) -> Option<PsuContext> {
    let ip = request_header(request, "CF-Connecting-IP")
        .or_else(|| {
            request_header(request, "X-Forwarded-For").and_then(|list| list.split(',').next())
        })
        .or_else(|| request_header(request, "X-Real-IP"))
        .map(str::to_owned)
        .or_else(|| request.remote_addr().map(|addr| addr.ip().to_string()))?;
    let user_agent = request_header(request, "User-Agent")?;
    PsuContext::new(&ip, user_agent)
}

fn spawn_psu_sync(database: PathBuf, run_id: i64, psu: PsuContext) {
    let zone = backend_rust::ledger::calendar::zone();
    let _ = std::thread::Builder::new()
        .name(format!("bank-sync-{run_id}"))
        .spawn(move || {
            let Ok(mut db) =
                cents_storage::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_WRITE)
            else {
                return;
            };
            if bank_sync::configure_connection(&db, bank_sync::DEFAULT_BUSY_TIMEOUT).is_err() {
                return;
            }
            let api = if bank_sync::personal::permitted(&db) {
                BankingConfig::from_settings()
            } else {
                Err(bank_sync::ClientError::Configuration)
            }
            .and_then(EnableBankingClient::for_http_routes)
            .map(|c| c.with_psu(Some(psu)));
            let today = Utc::now().with_timezone(&zone).date_naive();
            match api {
                Ok(mut api) => {
                    let _ = bank_sync::sync_claimed_run(&mut db, run_id, &mut api, today);
                }
                Err(_) => {
                    let now = sqlite_timestamp(Utc::now());
                    let _ = bank_sync::finish_sync_failure(
                        &mut db,
                        run_id,
                        GENERIC_FAILURE,
                        FailureDisposition::KeepAuthorized,
                        &now,
                    );
                }
            }
        });
}

fn auto_sync(input: RouteInput<'_>) -> HttpResponse {
    if !BankingConfig::configured() {
        return reply(200, json!({"ok":true,"started":0,"connection_ids":[]}));
    }
    let Some(psu) = psu_context(input.request) else {
        return reply(200, json!({"ok":true,"started":0,"connection_ids":[]}));
    };
    let now = Utc::now();
    let due_before = sqlite_timestamp(now - TimeDelta::hours(AUTO_SYNC_STALE_HOURS));
    let now_stamp = sqlite_timestamp(now);
    let Ok(runs) = claim_due_auto_syncs(input.connection, &due_before, &now_stamp) else {
        return internal_error();
    };
    let database = input.database.to_path_buf();
    let mut connection_ids = Vec::with_capacity(runs.len());
    for run in &runs {
        if let Some(connection_id) = run.connection_id {
            connection_ids.push(connection_id);
        }
        spawn_psu_sync(database.clone(), run.id, psu.clone());
    }
    let status = if runs.is_empty() { 200 } else { 202 };
    reply(
        status,
        json!({"ok":true,"started":runs.len(),"connection_ids":connection_ids}),
    )
}

fn sync(input: RouteInput<'_>, mode: SyncMode) -> HttpResponse {
    let psu = psu_context(input.request);
    let database = input.database.to_path_buf();
    let effective_mode = match mode {
        SyncMode::Enqueue if BankingConfig::configured() && psu.is_some() => SyncMode::ClaimOnly,
        other => other,
    };
    with_bank(input, |db, bank| {
        let psu_for_sync = psu.clone();
        let (status, payload) = match bank.sync(db, effective_mode, || {
            client().map(|c| c.with_psu(psu_for_sync))
        }) {
            Ok(SyncOutcome::NeedsReconnect) => (
                409,
                json!({
                    "ok":false,"reconnect_required":true,
                    "error":"La autorización bancaria ha caducado. Reconecta el banco antes de sincronizar.",
                }),
            ),
            Ok(SyncOutcome::NoActiveAccounts) => {
                return failure(
                    409,
                    "No hay cuentas bancarias activas que sincronizar. Reactiva una cuenta para continuar.",
                );
            }
            Ok(SyncOutcome::Enqueued(run)) => (
                if run.status == "queued" { 202 } else { 200 },
                json!({
                    "ok": true, "status": run.status, "job_id": run.id, "job_status": run.status,
                    "status_url": format!("/api/bank-connections/{}/sync/status/", bank.id()),
                }),
            ),
            Ok(SyncOutcome::Claimed { run, claimed }) => {
                if claimed && let Some(psu) = psu {
                    spawn_psu_sync(database, run.id, psu);
                }
                (
                    if claimed { 202 } else { 200 },
                    json!({
                        "ok": true, "status": run.status, "job_id": run.id, "job_status": run.status,
                        "status_url": format!("/api/bank-connections/{}/sync/status/", bank.id()),
                    }),
                )
            }
            Ok(SyncOutcome::Immediate(run)) => sync_result(&run),
            Err(QueueError::Unavailable) => return failure(409, UNAVAILABLE_ERROR),
            Err(_) => return internal_error(),
        };
        bank_response(db, bank, status, payload)
    })
}

fn sync_result(run: &SyncRun) -> (u16, Value) {
    let (code, message) = match run.status.as_str() {
        "failed" => (
            400,
            if run.error.is_empty() {
                "No se pudo sincronizar con el banco. Inténtalo de nuevo."
            } else {
                api_bank_error(&run.error)
            },
        ),
        "completed" => (200, "Sincronización completada."),
        _ => (200, "Sincronización iniciada."),
    };
    (
        code,
        json!({"ok":code==200,"status":run.status,"message":message}),
    )
}

fn sync_status(db: &mut Connection, bank: &BankConnection) -> HttpResponse {
    let Ok(run) = latest_sync_run(db, bank.id()) else {
        return internal_error();
    };
    let run = run.as_ref();
    bank_response(
        db,
        bank,
        200,
        json!({
            "ok": true,
            "job_id": run.map(|run| run.id),
            "job_status": run.map(|run| &run.status),
            "pending_count": run.map_or(0, |run| run.pending_count),
            "imported_count": run.map_or(0, |run| run.imported_count),
            "error": run.map_or("", |run| api_bank_error(&run.error)),
        }),
    )
}

fn disconnect(db: &mut Connection, bank: &BankConnection) -> HttpResponse {
    match bank.disconnect(db, client) {
        Ok(Disconnect::SyncActive) => failure(
            409,
            "Hay una sincronización bancaria en curso. Espera a que termine antes de desconectar.",
        ),
        Ok(Disconnect::RateLimited) => failure(
            429,
            "El banco ha limitado la revocación. El estado local no ha cambiado; inténtalo más tarde.",
        ),
        Ok(Disconnect::Unconfirmed) => failure(
            503,
            "No se pudo confirmar la revocación remota. El estado local no ha cambiado; puedes volver a intentarlo.",
        ),
        Ok(Disconnect::SessionChanged) => bank_response(
            db,
            bank,
            409,
            json!({
                "ok":false,"error":"La autorización bancaria cambió durante la desconexión. Se ha conservado la sesión actual; vuelve a intentarlo.",
            }),
        ),
        Ok(Disconnect::Disconnected) => bank_response(
            db,
            bank,
            200,
            json!({"ok":true,"message":"Conexión bancaria desconectada."}),
        ),
        Ok(Disconnect::SigningFailed) | Err(_) => internal_error(),
    }
}
