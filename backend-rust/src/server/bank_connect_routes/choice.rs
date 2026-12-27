//! One short-lived consent per personal installation. Nothing enters the ledger until confirmation.
use super::{
    Authorized, Completion, HttpResponse, Reason, RouteInput, body_json, client, coded_failure,
    reply,
};
use bank_sync::connections::{SessionApi, authorization::AccountChoice};
use serde_json::{Value, json};
use std::sync::{Mutex, mpsc};
use std::time::{Duration, Instant};

const WINDOW: Duration = Duration::from_secs(600);
static PENDING: Mutex<Option<Pending>> = Mutex::new(None);

struct Pending {
    owner: Option<i64>,
    token: String,
    deadline: Instant,
    choice: AccountChoice,
    // Dropping this sender wakes the expiry thread as soon as the choice is consumed.
    _guard: mpsc::Sender<()>,
}

pub(super) fn offer(
    owner: Option<i64>,
    api: &mut impl SessionApi,
    choice: AccountChoice,
) -> Completion {
    let failed = (
        Reason::Changed,
        "Vuelve a Cuentas para comprobar las autorizaciones pendientes.",
    );
    let mut slot = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    if slot.is_some() || (owner.is_none() && crate::server::auth_required()) {
        drop(slot);
        choice.cancel(api);
        return Err(failed);
    }
    let token = crate::server::random_string(32);
    let deadline = Instant::now() + WINDOW;
    let (guard, waiter) = mpsc::channel();
    let key = token.clone();
    let thread = std::thread::Builder::new().spawn(move || {
        if matches!(
            waiter.recv_timeout(deadline.saturating_duration_since(Instant::now())),
            Err(mpsc::RecvTimeoutError::Timeout)
        ) {
            let expired = PENDING
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take_if(|p| p.token == key);
            if let Some(p) = expired
                && let Ok(mut api) = client()
            {
                p.choice.cancel(&mut api);
            }
        }
    });
    if thread.is_err() {
        drop(slot);
        choice.cancel(api);
        return Err(failed);
    }
    let counts = choice.counts();
    *slot = Some(Pending {
        token,
        owner,
        deadline,
        choice,
        _guard: guard,
    });
    Ok((Authorized::Choosing, counts))
}

pub(in crate::server) fn pending_choice(owner: Option<i64>) -> Option<Value> {
    let slot = PENDING.lock().ok()?;
    let pending = slot
        .as_ref()
        .filter(|p| p.owner == owner && p.deadline > Instant::now())?;
    let mut preview = pending.choice.preview();
    preview["token"] = json!(pending.token);
    preview["expires_in"] = json!(
        pending
            .deadline
            .saturating_duration_since(Instant::now())
            .as_secs()
    );
    Some(preview)
}

pub(super) fn submit(input: RouteInput<'_>) -> HttpResponse {
    let invalid = || {
        coded_failure(
            400,
            "bank_choice_invalid",
            "Selecciona un destino distinto para cada cuenta.",
        )
    };
    let changed = || {
        coded_failure(
            409,
            "bank_choice_changed",
            "Comprueba el estado de tus cuentas antes de volver a conectar.",
        )
    };
    let Ok(payload) = body_json(input.body) else {
        return invalid();
    };
    let Some(token) = payload["token"].as_str() else {
        return invalid();
    };
    let targets = match (payload.get("cancel"), payload.get("targets")) {
        (Some(Value::Bool(true)), None) => None,
        (None, Some(rows)) => {
            let Ok(items) = serde_json::from_value::<Vec<Option<i64>>>(rows.clone()) else {
                return invalid();
            };
            Some(items)
        }
        _ => return invalid(),
    };
    let owner = input.context.authenticated_user.as_ref().map(|u| u.user_id);
    let Ok(mut api) = client() else {
        return coded_failure(502, "bank_unavailable", "No se pudo acceder al banco.");
    };
    // Only the first tab may consume the consent. Never hold the lock during SQLite or HTTP work.
    let pending = {
        let mut slot = PENDING.lock().unwrap_or_else(|e| e.into_inner());
        let Some(p) = slot
            .as_ref()
            .filter(|p| p.owner == owner && p.token == token && p.deadline > Instant::now())
        else {
            return changed();
        };
        if let Some(targets) = &targets
            && !p.choice.accepts(targets)
        {
            return invalid();
        }
        slot.take().unwrap()
    };
    let Some(targets) = targets else {
        let revoked = pending.choice.cancel(&mut api);
        return reply(200, json!({"ok":true,"revoked":revoked}));
    };
    match pending.choice.confirm(input.connection, &mut api, &targets) {
        Ok((_, counts)) => reply(
            200,
            json!({"ok":true, "linked":counts.linked, "skipped_currency":counts.skipped_currency, "skipped_other":counts.skipped_other}),
        ),
        Err((Reason::QueueFailed, message)) => coded_failure(503, "bank_queue_failed", message),
        Err(_) => changed(),
    }
}
