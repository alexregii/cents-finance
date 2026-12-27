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
    BankingConfig, FailureDisposition, GENERIC_FAILURE, PsuContext, QueueError, SyncRun,
    UNAVAILABLE_ERROR, claim_due_auto_syncs, latest_sync_run,
};
use chrono::{TimeDelta, Utc};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use std::{io, path::Path};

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
    let host = request_header(input.request, "Host").map(str::to_owned);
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
        match authorization_url(bank, &payload, host.as_deref(), None) {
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

fn fail_psu_sync(db: &mut Connection, run_id: i64) -> Result<bool, QueueError> {
    bank_sync::finish_sync_failure(
        db,
        run_id,
        GENERIC_FAILURE,
        FailureDisposition::KeepAuthorized,
        &sqlite_timestamp(Utc::now()),
    )
}

fn spawn_psu_sync(database: &Path, run_id: i64, psu: PsuContext) -> io::Result<()> {
    // Prepare the worker connection while the request can still release the claim.
    let mut db = cents_storage::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(io::Error::other)?;
    bank_sync::configure_connection(&db, bank_sync::DEFAULT_BUSY_TIMEOUT)
        .map_err(io::Error::other)?;
    let zone = backend_rust::ledger::calendar::zone();
    std::thread::Builder::new()
        .name(format!("bank-sync-{run_id}"))
        .spawn(move || {
            if bank_sync::personal::permitted(&db)
                && let Ok(api) = client()
            {
                let mut api = api.with_psu(Some(psu));
                let today = Utc::now().with_timezone(&zone).date_naive();
                let _ = bank_sync::sync_claimed_run(&mut db, run_id, &mut api, today);
            } else {
                let _ = fail_psu_sync(&mut db, run_id);
            }
        })?;
    Ok(())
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
    start_auto_syncs(input.connection, runs, |id| {
        spawn_psu_sync(input.database, id, psu.clone())
    })
}

fn start_auto_syncs(
    db: &mut Connection,
    runs: Vec<SyncRun>,
    mut spawn: impl FnMut(i64) -> io::Result<()>,
) -> HttpResponse {
    let mut connection_ids = Vec::with_capacity(runs.len());
    let mut cleanup_failed = false;
    for run in runs {
        if spawn(run.id).is_err() {
            // Every run was claimed together. Always handle the rest of the batch.
            cleanup_failed |= !matches!(fail_psu_sync(db, run.id), Ok(true));
        } else if let Some(id) = run.connection_id {
            connection_ids.push(id);
        }
    }
    if cleanup_failed {
        return internal_error();
    }
    let status = if connection_ids.is_empty() { 200 } else { 202 };
    reply(
        status,
        json!({"ok":true,"started":connection_ids.len(),"connection_ids":connection_ids}),
    )
}

fn sync(input: RouteInput<'_>, mode: SyncMode) -> HttpResponse {
    let psu = psu_context(input.request);
    let database = input.database;
    let effective_mode = match mode {
        SyncMode::Enqueue if BankingConfig::configured() && psu.is_some() => SyncMode::ClaimOnly,
        other => other,
    };
    with_bank(input, |db, bank| {
        let (status, payload) = match bank.sync(db, effective_mode, || {
            client().map(|c| c.with_psu(psu.clone()))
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
                if claimed
                    && let Some(psu) = psu
                    && spawn_psu_sync(database, run.id, psu).is_err()
                {
                    let _ = fail_psu_sync(db, run.id);
                    return internal_error();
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

#[cfg(test)]
mod tests {
    use super::*;
    use bank_sync::{begin_connection_sync, connections::create_connection, get_sync_run};

    #[test]
    fn failed_worker_start_releases_only_its_claim_and_is_not_reported_as_started() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing.sqlite3");
        let mut db = Connection::open(dir.path().join("bank.sqlite3")).unwrap();
        ledger_sqlite_migrations::migrate(&mut db).unwrap();
        for uid in ["one", "two"] {
            let session = json!({"session_id":uid,"accounts":[{"uid":uid,"currency":"EUR"}]});
            create_connection(&mut db, &session, "Test", "ES").unwrap();
        }
        let now = sqlite_timestamp(Utc::now());
        let runs = claim_due_auto_syncs(&mut db, &now, &now).unwrap();
        assert_eq!(runs.len(), 2);
        let failed = runs[0].clone();
        let active = runs[1].clone();
        let response = start_auto_syncs(&mut db, runs, |id| {
            if id == failed.id {
                Err(io::Error::other("thread unavailable"))
            } else {
                Ok(())
            }
        });
        assert_eq!(response.status_code().0, 202);
        assert_eq!(
            serde_json::from_reader::<_, Value>(response.into_reader()).unwrap(),
            json!({"ok":true,"started":1,"connection_ids":[active.connection_id]})
        );
        let connection = failed.connection_id.unwrap();
        let check_failed = |db: &Connection, id| {
            let run = get_sync_run(db, id).unwrap().unwrap();
            assert_eq!(run.status, "failed");
            assert!(run.finished_at.is_some());
            assert_eq!(run.error, GENERIC_FAILURE);
        };
        check_failed(&db, failed.id);
        let (retry, claimed) = begin_connection_sync(&mut db, connection, &now).unwrap();
        assert!(claimed);
        let id = retry.id;
        let response = start_auto_syncs(&mut db, vec![retry], |id| {
            spawn_psu_sync(
                &missing,
                id,
                PsuContext::new("203.0.113.1", "test").unwrap(),
            )
        });
        assert_eq!(response.status_code().0, 200);
        assert_eq!(
            serde_json::from_reader::<_, Value>(response.into_reader()).unwrap(),
            json!({"ok":true,"started":0,"connection_ids":[]})
        );
        check_failed(&db, id);
        assert!(!missing.exists());
        assert!(begin_connection_sync(&mut db, connection, &now).unwrap().1);
        assert_eq!(
            begin_connection_sync(&mut db, active.connection_id.unwrap(), &now).unwrap(),
            (active, false)
        );
    }
}
