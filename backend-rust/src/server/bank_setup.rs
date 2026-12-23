//! Guided setup for one owner's personal Enable Banking application.
use super::routing::{Route, WRITE, api};
use super::{HttpResponse, RouteInput, auth_routes, body_json, reply, verify_password};
use bank_sync::{EnableBankingClient, personal};
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, Write},
    path::Path,
    process::{Command, Stdio},
    sync::Mutex,
};
use tempfile::NamedTempFile;

pub(super) const PATH: &str = "/api/bank-connect/setup/";
pub(super) const ROUTES: &[Route] =
    &[api(PATH, &[("GET", WRITE, setup), ("POST", WRITE, setup)]).fallback(None)];

fn failure(status: u16, code: &str) -> HttpResponse {
    reply(status, json!({"ok":false,"code":code}))
}

// Never queue worker threads behind a key generation or a provider request.
static SETUP: Mutex<()> = Mutex::new(());

fn setup(input: RouteInput<'_>) -> HttpResponse {
    let (Some((owner, hash)), Some(dir)) =
        (auth_routes::owner_password(&input), personal::directory())
    else {
        return failure(403, "bank_owner");
    };
    if !input.query.is_empty() {
        return failure(400, "invalid_request");
    }
    let Some(url) = personal::callback().filter(|_| auth_routes::trusted_https(input.request))
    else {
        return failure(403, "bank_https");
    };
    let _guard = if input.request.method().as_str() == "POST" {
        let Ok(guard) = SETUP.try_lock() else {
            return failure(503, "bank_check");
        };
        Some(guard)
    } else {
        None
    };
    let saved = match personal::registration(&dir) {
        Ok(Some(saved)) if saved.owner.is_some_and(|id| id != owner) => {
            return failure(403, "bank_owner");
        }
        Ok(Some(saved)) if saved.owner.is_some() && saved.callback == url => {
            return failure(409, "bank_exists");
        }
        Ok(saved) => saved,
        Err(_) => return failure(503, "bank_storage"),
    };
    let status = |certificate: Option<String>| {
        reply(
            200,
            json!({"callback":url,"certificate":certificate,"revalidate":saved.is_some()}),
        )
    };
    if input.request.method().as_str() == "GET" {
        return if dir.exists() {
            match public_certificate(&dir) {
                Ok(cert) => status(Some(cert)),
                Err(_) => failure(503, "bank_storage"),
            }
        } else {
            status(None)
        };
    }
    let Ok(data) = body_json(input.body) else {
        return failure(400, "invalid_request");
    };
    match data["action"].as_str() {
        Some("prepare") => match prepare(&dir) {
            Ok(cert) => status(Some(cert)),
            Err(_) => failure(503, "bank_storage"),
        },
        Some("activate") => activate(
            &input,
            &dir,
            &url,
            saved.as_ref().map(|s| s.id.as_str()),
            owner,
            &hash,
            &data,
        ),
        _ => failure(400, "invalid_request"),
    }
}

fn activate(
    input: &RouteInput<'_>,
    dir: &Path,
    url: &str,
    registered_id: Option<&str>,
    owner: i64,
    hash: &str,
    data: &Value,
) -> HttpResponse {
    let password = data["password"].as_str().unwrap_or_default();
    if password.is_empty() || password.len() > 4096 || verify_password(password, hash).is_none() {
        return failure(403, "bank_password");
    }
    let raw = data["id"].as_str().unwrap_or_default().trim();
    let Some(id) =
        backend_rust::ledger::canonical_uuid(raw).filter(|s| s.eq_ignore_ascii_case(raw))
    else {
        return failure(400, "bank_id");
    };
    if registered_id.is_some_and(|saved| saved != id) {
        return failure(400, "bank_id");
    }
    if public_certificate(dir).is_err() {
        return failure(503, "bank_storage");
    }
    let Ok(mut client) = personal::candidate(&id).and_then(EnableBankingClient::for_setup) else {
        return failure(503, "bank_storage");
    };
    let app = match client.application() {
        Ok(app) => app,
        Err(err) if err.clock_skew => return failure(502, "bank_clock"),
        Err(err) if matches!(err.status, Some(401 | 403 | 404)) => {
            return failure(400, "bank_id");
        }
        Err(_) => return failure(502, "bank_check"),
    };
    if let Err(code) = validate(&app, &id, url) {
        return failure(400, code);
    }
    if auth_routes::active_owner_hash(input.connection, owner).as_deref() != Some(hash) {
        return failure(403, "bank_owner");
    }
    if save(dir, &id, url, owner).is_err() {
        return failure(503, "bank_storage");
    }
    reply(200, json!({"ok":true}))
}

fn validate(app: &Value, id: &str, url: &str) -> Result<(), &'static str> {
    if !app["kid"]
        .as_str()
        .is_some_and(|kid| kid.eq_ignore_ascii_case(id))
    {
        return Err("bank_id");
    }
    if app["environment"] != "PRODUCTION" {
        return Err("bank_production");
    }
    if app["active"] != true {
        return Err("bank_inactive");
    }
    let includes = |key: &str, value: &str| {
        app[key]
            .as_array()
            .is_some_and(|list| list.iter().any(|e| e == value))
    };
    if !includes("redirect_urls", url) {
        return Err("bank_redirect");
    }
    if bank_sync::connections::authorization::countries(app).is_empty() {
        return Err("bank_service");
    }
    Ok(())
}

fn public_certificate(dir: &Path) -> io::Result<String> {
    if !dir.symlink_metadata()?.is_dir() || !dir.join("private.pem").symlink_metadata()?.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let path = dir.join("public.crt");
    if !path.symlink_metadata()?.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let pem = fs::read_to_string(path)?;
    if !pem.starts_with("-----BEGIN CERTIFICATE-----\n")
        || !pem.trim_end().ends_with("-----END CERTIFICATE-----")
        || pem.contains("PRIVATE KEY")
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(pem)
}

fn prepare(dir: &Path) -> io::Result<String> {
    if dir.exists() {
        return public_certificate(dir);
    }
    // Generate both files privately, then publish the whole directory at once.
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    let temp = builder.tempdir_in(dir.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
    let output = Command::new("/usr/bin/openssl")
        .env_clear()
        .current_dir(temp.path())
        .args([
            "req",
            "-config",
            "/dev/null",
            "-newkey",
            "rsa:3072",
            "-nodes",
            "-x509",
            "-days",
            "365",
            "-subj",
            "/CN=Cents",
            "-keyout",
            "-",
            "-out",
            "public.crt",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()?;
    if !output.status.success() || !output.stdout.starts_with(b"-----BEGIN ") {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut private = NamedTempFile::new_in(temp.path())?;
    private.write_all(&cents_storage::encode(cents_storage::BANK, &output.stdout)?)?;
    private.as_file().sync_all()?;
    private.persist_noclobber(temp.path().join("private.pem"))?;
    public_certificate(temp.path())?;
    if let Err(e) = fs::rename(temp.path(), dir)
        && !dir.exists()
    {
        return Err(e);
    }
    public_certificate(dir)
}

fn save(dir: &Path, id: &str, url: &str, owner: i64) -> io::Result<()> {
    let mut file = NamedTempFile::new_in(dir)?;
    file.write_all(&cents_storage::encode(
        cents_storage::REGISTRATION,
        format!("{id}\n{url}\n{owner}").as_bytes(),
    )?)?;
    file.as_file().sync_all()?;
    let path = dir.join("application");
    match personal::registration(dir)? {
        None => {
            file.persist_noclobber(path)?;
        }
        Some(old)
            if old.id == id
                && (old.owner.is_none() || (old.owner == Some(owner) && old.callback != url)) =>
        {
            file.persist(path)?;
        }
        Some(_) => return Err(io::ErrorKind::AlreadyExists.into()),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_approved_application_matches() {
        let url = "https://cents.example.com/bancos/enable-banking/callback/";
        let mut app = json!({"kid":"owner","active":true,"environment":"PRODUCTION","countries":["ES"],"services":["AIS"],"redirect_urls":[url]});
        assert_eq!(validate(&app, "owner", url), Ok(()));
        app["countries"] = json!(["FR", "DE"]);
        assert_eq!(validate(&app, "owner", url), Ok(()));
        for (key, bad, reason) in [
            ("kid", json!("different"), "bank_id"),
            ("active", json!(false), "bank_inactive"),
            ("environment", json!("SANDBOX"), "bank_production"),
            ("countries", json!(["FRA", "01", null]), "bank_service"),
            ("services", json!(["PIS"]), "bank_service"),
            (
                "redirect_urls",
                json!([url.trim_end_matches('/')]),
                "bank_redirect",
            ),
        ] {
            let mut changed = app.clone();
            changed[key] = bad;
            assert_eq!(validate(&changed, "owner", url), Err(reason));
        }
    }

    #[cfg(unix)]
    #[test]
    fn key_stays_local_and_retries_preserve_identity() {
        use std::os::unix::fs::PermissionsExt;
        let base = tempfile::tempdir().unwrap();
        let dir = base.path().join("banking");
        let crt = prepare(&dir).unwrap();
        assert_eq!(prepare(&dir).unwrap(), crt);
        assert!(crt.contains("BEGIN CERTIFICATE") && !crt.contains("PRIVATE KEY"));
        assert_eq!(dir.metadata().unwrap().permissions().mode() & 0o077, 0);
        assert_eq!(
            dir.join("private.pem")
                .metadata()
                .unwrap()
                .permissions()
                .mode()
                & 0o077,
            0
        );
        save(&dir, "first", "callback", 1).unwrap();
        assert!(save(&dir, "other", "callback", 1).is_err());
        assert_eq!(
            fs::read_to_string(dir.join("application")).unwrap(),
            "first\ncallback\n1"
        );
        assert!(save(&dir, "first", "callback", 1).is_err());
        assert!(save(&dir, "first", "changed", 2).is_err());
        save(&dir, "first", "changed", 1).unwrap();
        assert_eq!(
            personal::registration(&dir).unwrap().unwrap().callback,
            "changed"
        );
        assert_eq!(prepare(&dir).unwrap(), crt);
        let path = dir.join("application");
        fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink(dir.join("private.pem"), &path).unwrap();
        assert!(save(&dir, "first", "third", 1).is_err());
        assert!(path.is_symlink());
    }
}
