//! Password-authorized enrollment and user-verified WebAuthn login.
//! Ceremony state never leaves this process. Each challenge has a single use.
use super::routing::{Route, WRITE, api};
use super::{
    HttpResponse, RouteInput, auth_hash, auth_routes, body_json, csrf_token,
    http::{Request, coded_failure, request_headers},
    login_response, mask_token, random_string, reply, session, session_key, verify_password,
};
use chrono::Utc;
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::{Value, json};
use std::{
    env,
    sync::Mutex,
    time::{Duration, Instant},
};
use webauthn_rs::prelude::*;

pub(super) const MANAGE: &str = "/api/auth/passkeys/";
pub(super) const LOGIN: &str = "/api/auth/passkeys/login/";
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
    api(LOGIN, &[("POST", auth_routes::LOGIN_POLICY, login)]).fallback(None),
];

const MAX_KEYS: usize = 12;
const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS cents_passkeys(
 id INTEGER PRIMARY KEY AUTOINCREMENT, owner INTEGER NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
 rp TEXT NOT NULL, binding TEXT NOT NULL, handle TEXT NOT NULL,
 name TEXT NOT NULL, created_at TEXT NOT NULL, credential TEXT NOT NULL)";
enum Ceremony {
    Register {
        state: PasskeyRegistration,
        name: String,
        handle: Uuid,
    },
    Login(PasskeyAuthentication, bool),
}
struct Pending {
    id: String,
    issued: Instant,
    csrf: String,
    origin: String,
    owner: i64,
    binding: String,
    ceremony: Ceremony,
}
static PENDING: Mutex<Vec<Pending>> = Mutex::new(Vec::new());
fn challenge(
    input: &RouteInput<'_>,
    site: &Site,
    owner: i64,
    binding: String,
    ceremony: Ceremony,
    mut options: Value,
) -> Option<HttpResponse> {
    let mut list = PENDING.lock().ok()?;
    list.retain(|p| p.issued.elapsed() < Duration::from_secs(180));
    if list.len() >= 256 {
        return None;
    }
    let id = random_string(48);
    options["challenge_id"] = json!(id);
    list.push(Pending {
        id,
        issued: Instant::now(),
        csrf: input.context.csrf_cookie_token.clone(),
        origin: site.origin.clone(),
        owner,
        binding,
        ceremony,
    });
    Some(reply(200, options))
}
fn consume(input: &RouteInput<'_>, site: &Site, data: &Value) -> Option<Pending> {
    let id = data["challenge_id"].as_str()?;
    let mut list = PENDING.lock().ok()?;
    let index = list.iter().position(|p| {
        p.id == id && p.origin == site.origin && p.csrf == input.context.csrf_cookie_token
    })?;
    let pending = list.swap_remove(index);
    (pending.issued.elapsed() < Duration::from_secs(180)).then_some(pending)
}

struct Site {
    origin: String,
    rp: String,
    web: Webauthn,
}
fn site(req: &Request) -> Option<Site> {
    if !super::standalone() || auth_routes::demo_mode() {
        return None;
    }
    let origin = if auth_routes::trusted_https(req) {
        bank_sync::personal::https_origin(&env::var("APP_ORIGIN").ok()?)?
    } else if env::var("APP_ORIGIN").unwrap_or_default().is_empty()
        && auth_routes::has_local_headers(req)
    {
        let host = request_headers(req, "Host").next()?;
        let url = Url::parse(&format!("http://{host}")).ok()?;
        if url.domain() != Some("localhost") {
            return None;
        }
        url.origin().ascii_serialization()
    } else {
        return None;
    };
    let url = Url::parse(&origin).ok()?;
    let rp = url.domain()?.to_string();
    let web = WebauthnBuilder::new(&rp, &url)
        .ok()?
        .rp_name("Cents")
        .build()
        .ok()?;
    Some(Site { origin, rp, web })
}
pub(super) fn enabled(req: &Request) -> bool {
    site(req).is_some()
}
fn failed() -> HttpResponse {
    coded_failure(
        400,
        "passkey_failed",
        "No se pudo verificar la llave de acceso.",
    )
}
fn unavailable() -> HttpResponse {
    coded_failure(
        403,
        "passkey_unavailable",
        "Las llaves de acceso no están disponibles.",
    )
}
fn manage(input: RouteInput<'_>) -> HttpResponse {
    let Some((owner, hash)) = auth_routes::owner_password(&input) else {
        return unavailable();
    };
    let site = site(input.request);
    if input.request.method().as_str() == "GET" {
        let keys = match site.as_ref() {
            Some(site) => match stored(input.connection, owner, &site.rp, &auth_hash(&hash)) {
                Some(rows) => rows
                    .into_iter()
                    .map(|r| json!({"id":r.id,"name":r.name,"created_at":r.created}))
                    .collect::<Vec<_>>(),
                None => return failed(),
            },
            None => vec![],
        };
        return reply(
            200,
            json!({"enabled":site.is_some(),"encrypted":cents_storage::key_path().is_some(),"keys":keys}),
        );
    }
    let Some(site) = site else {
        return unavailable();
    };
    let data = body_json(input.body).unwrap_or_default();
    let delete = input.request.method().as_str() == "DELETE";
    if delete || data["action"] == "start" {
        let password = data["password"].as_str().unwrap_or_default();
        if password.is_empty()
            || password.len() > 4096
            || verify_password(password, &hash).is_none()
        {
            return coded_failure(403, "passkey_password", "Comprueba tu contraseña.");
        }
    }
    let result = if delete {
        revoke(input, &site, owner, &hash, &data)
    } else {
        match data["action"].as_str() {
            Some("start") => start_registration(&input, &site, owner, auth_hash(&hash), &data),
            Some("finish") => finish_registration(input, &site, owner, &hash, &data),
            _ => None,
        }
    };
    result.unwrap_or_else(failed)
}

struct Stored {
    id: i64,
    handle: Uuid,
    key: Passkey,
    name: String,
    created: String,
}
fn stored(db: &Connection, owner: i64, rp: &str, binding: &str) -> Option<Vec<Stored>> {
    if !db.table_exists(None, "cents_passkeys").ok()? {
        return Some(vec![]);
    }
    let mut stmt = db
        .prepare(
            "SELECT id,handle,credential,name,created_at FROM cents_passkeys
         WHERE owner=?1 AND rp=?2 AND binding=?3 ORDER BY id",
        )
        .ok()?;
    let mut rows = stmt.query(params![owner, rp, binding]).ok()?;
    let mut result = vec![];
    while let Some(row) = rows.next().ok()? {
        result.push(Stored {
            id: row.get(0).ok()?,
            handle: row.get::<_, String>(1).ok()?.parse().ok()?,
            key: serde_json::from_str(&row.get::<_, String>(2).ok()?).ok()?,
            name: row.get(3).ok()?,
            created: row.get(4).ok()?,
        });
    }
    Some(result)
}
fn revoke(
    input: RouteInput<'_>,
    site: &Site,
    owner: i64,
    hash: &str,
    data: &Value,
) -> Option<HttpResponse> {
    let binding = auth_hash(hash);
    let current = session_key(input.request)?;
    let tx = input
        .connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .ok()?;
    if auth_routes::active_owner_hash(&tx, owner)? != hash {
        return None;
    }
    let changed = tx
        .execute(
            "DELETE FROM cents_passkeys WHERE id=?1 AND owner=?2 AND rp=?3 AND binding=?4",
            params![data["id"].as_i64()?, owner, site.rp, binding],
        )
        .ok()?;
    if changed != 1 {
        return None;
    }
    // An already signed-in lost device must lose its session too.
    // The requesting device just proved the owner's password.
    tx.execute(
        "DELETE FROM django_session WHERE session_key<>?1",
        [current],
    )
    .ok()?;
    tx.commit().ok()?;
    Some(reply(200, json!({"ok":true})))
}

fn start_registration(
    input: &RouteInput<'_>,
    site: &Site,
    owner: i64,
    binding: String,
    data: &Value,
) -> Option<HttpResponse> {
    let name = data["name"].as_str()?.trim();
    if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
        return None;
    }
    let username = &input.context.authenticated_user.as_ref()?.username;
    let keys = stored(input.connection, owner, &site.rp, &binding)?;
    if keys.len() >= MAX_KEYS {
        return None;
    }
    let handle = keys
        .first()
        .map(|k| k.handle)
        .unwrap_or(Uuid::from_bytes(cents_storage::random().ok()?));
    let exclude = keys.iter().map(|r| r.key.cred_id().clone()).collect();
    let (options, state) = site
        .web
        .start_passkey_registration(handle, username, username, Some(exclude))
        .ok()?;
    let mut options = serde_json::to_value(options).ok()?;
    // Prefer discoverable credentials, while still supporting older security keys.
    options["publicKey"]["authenticatorSelection"]["residentKey"] = json!("preferred");
    challenge(
        input,
        site,
        owner,
        binding,
        Ceremony::Register {
            state,
            name: name.into(),
            handle,
        },
        options,
    )
}

fn finish_registration(
    input: RouteInput<'_>,
    site: &Site,
    owner: i64,
    hash: &str,
    data: &Value,
) -> Option<HttpResponse> {
    let binding = auth_hash(hash);
    let pending = consume(&input, site, data)?;
    if pending.owner != owner || pending.binding != binding {
        return None;
    }
    let Ceremony::Register {
        state,
        name,
        handle,
    } = pending.ceremony
    else {
        return None;
    };
    let credential = serde_json::from_value(data["credential"].clone()).ok()?;
    let key = site
        .web
        .finish_passkey_registration(&credential, &state)
        .ok()?;
    let tx = input
        .connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .ok()?;
    if auth_routes::active_owner_hash(&tx, owner)? != hash {
        return None;
    }
    tx.execute_batch(SCHEMA).ok()?;
    tx.execute(
        "DELETE FROM cents_passkeys WHERE owner=?1 AND binding<>?2",
        params![owner, binding],
    )
    .ok()?;
    let keys = stored(&tx, owner, &site.rp, &binding)?;
    if keys.len() >= MAX_KEYS
        || keys
            .iter()
            .any(|k| k.handle != handle || k.key.cred_id() == key.cred_id())
    {
        return None;
    }
    tx.execute(
        "INSERT INTO cents_passkeys(owner,rp,binding,handle,name,created_at,credential)
     VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![
            owner,
            site.rp,
            binding,
            handle.to_string(),
            name,
            Utc::now().to_rfc3339(),
            serde_json::to_string(&key).ok()?
        ],
    )
    .ok()?;
    tx.commit().ok()?;
    Some(reply(200, json!({"ok":true})))
}

fn login(input: RouteInput<'_>) -> HttpResponse {
    let Some(site) = site(input.request) else {
        return unavailable();
    };
    let Ok(data) = body_json(input.body) else {
        return failed();
    };
    match data["action"].as_str() {
        Some("start") => start_login(&input, &site, &data),
        Some("finish") => finish_login(input, &site, &data),
        _ => None,
    }
    .unwrap_or_else(failed)
}

fn start_login(input: &RouteInput<'_>, site: &Site, data: &Value) -> Option<HttpResponse> {
    let name = match data.get("username") {
        Some(value) => value.as_str()?.trim(),
        None => "",
    };
    if name.chars().count() > 150 {
        return None;
    }
    let direct = name.is_empty();
    let owner = input
        .connection
        .query_row("SELECT id FROM auth_user WHERE is_active=1 AND is_superuser=1 AND (?1='' OR username=?1)", [name], |r| r.get(0))
        .ok()?;
    let binding = auth_hash(&auth_routes::active_owner_hash(input.connection, owner)?);
    let keys = stored(input.connection, owner, &site.rp, &binding)?
        .into_iter()
        .map(|r| r.key)
        .collect::<Vec<_>>();
    if keys.is_empty() {
        return None;
    }
    let (mut options, state) = site.web.start_passkey_authentication(&keys).ok()?;
    if direct {
        // Keep the owner's allowed keys in server state, never enumerate IDs anonymously.
        options.public_key.allow_credentials.clear();
    }
    challenge(
        input,
        site,
        owner,
        binding,
        Ceremony::Login(state, direct),
        serde_json::to_value(options).ok()?,
    )
}

fn finish_login(input: RouteInput<'_>, site: &Site, data: &Value) -> Option<HttpResponse> {
    let pending = consume(&input, site, data)?;
    let Ceremony::Login(state, direct) = pending.ceremony else {
        return None;
    };
    let credential: PublicKeyCredential =
        serde_json::from_value(data["credential"].clone()).ok()?;
    let result = site
        .web
        .finish_passkey_authentication(&credential, &state)
        .ok()?;
    if !result.user_verified() {
        return None;
    }
    let owner = pending.owner;
    let tx = input
        .connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .ok()?;
    let hash = auth_routes::active_owner_hash(&tx, owner)?;
    if auth_hash(&hash) != pending.binding {
        return None;
    }
    let mut row = stored(&tx, owner, &site.rp, &pending.binding)?
        .into_iter()
        .find(|r| r.key.cred_id() == result.cred_id())?;
    if direct && credential.get_user_unique_id()? != row.handle.as_bytes() {
        return None;
    }
    let changed = row.key.update_credential(&result)?;
    if result.counter() > 0 && !changed {
        return None;
    }
    if changed {
        tx.execute(
            "UPDATE cents_passkeys SET credential=?1 WHERE id=?2",
            params![serde_json::to_string(&row.key).ok()?, row.id],
        )
        .ok()?;
    }
    let username = tx
        .query_row("SELECT username FROM auth_user WHERE id=?1", [owner], |r| {
            r.get(0)
        })
        .ok()?;
    let now = Utc::now();
    tx.execute(
        "UPDATE auth_user SET last_login=?1 WHERE id=?2",
        params![now.format("%Y-%m-%d %H:%M:%S%.f").to_string(), owner],
    )
    .ok()?;
    session::remove(&tx, session_key(input.request)).ok()?;
    let persistent = session::persistent_login(data);
    let (user, key) = session::insert_session(&tx, owner, username, &hash, now, persistent).ok()?;
    tx.commit().ok()?;
    let csrf = csrf_token();
    Some(login_response(
        auth_routes::identity(input.request, Some(&user), &mask_token(&csrf), false),
        &key,
        &csrf,
        persistent,
    ))
}
