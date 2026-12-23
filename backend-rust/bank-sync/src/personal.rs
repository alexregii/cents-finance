//! An operator-supplied configuration always takes precedence over the wizard.
use crate::{BankingConfig, ClientError};
use reqwest::Url;
use std::{
    env, io,
    path::{Path, PathBuf},
};

pub fn managed_externally() -> bool {
    [
        "APP_ID",
        "PRIVATE_KEY_PATH",
        "REDIRECT_URL",
        "RETURN_ORIGIN",
        "API_URL",
    ]
    .iter()
    .any(|key| env::var_os(format!("ENABLE_BANKING_{key}")).is_some())
        || std::path::Path::new("/run/secrets/enable_banking_private_key").exists()
}

pub fn directory() -> Option<PathBuf> {
    if env::var("CENTS_STANDALONE").as_deref() != Ok("1")
        || env::var("DEMO_MODE").is_ok_and(|v| v.trim().eq_ignore_ascii_case("true"))
        || managed_externally()
    {
        return None;
    }
    let base = PathBuf::from(env::var_os("APP_BASE_DIR")?);
    base.is_absolute().then(|| base.join("banking"))
}

pub fn https_origin(raw: &str) -> Option<String> {
    // Reject paths and credentials before URL parsing can normalize them away.
    let (scheme, authority) = raw.strip_suffix('/').unwrap_or(raw).split_once("://")?;
    if !scheme.eq_ignore_ascii_case("https")
        || authority.is_empty()
        || authority.ends_with(':')
        || authority.contains(['/', '@', '?', '#', '\\', ','])
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    Some(url.origin().ascii_serialization())
}

pub fn callback() -> Option<String> {
    let origin = https_origin(&env::var("APP_ORIGIN").ok()?)?;
    Some(format!("{origin}/bancos/enable-banking/callback/"))
}

pub fn candidate(app_id: &str) -> Result<BankingConfig, ClientError> {
    let dir = directory().ok_or(ClientError::Configuration)?;
    Ok(BankingConfig {
        app_id: app_id.to_string(),
        redirect_url: callback().ok_or(ClientError::Configuration)?,
        private_key_path: dir.join("private.pem"),
        base_url: Url::parse(super::client::DEFAULT_BASE_URL)
            .map_err(|_| ClientError::Configuration)?,
    })
}

pub struct Registration {
    pub id: String,
    pub callback: String,
    pub owner: Option<i64>,
}

pub fn registration(dir: &Path) -> io::Result<Option<Registration>> {
    let path = dir.join("application");
    for (p, directory) in [(dir, true), (path.as_path(), false)] {
        match p.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
            Ok(m)
                if (directory && m.is_dir()) || (!directory && m.is_file() && m.len() <= 4096) => {}
            _ => return Err(io::ErrorKind::InvalidData.into()),
        }
    }
    let text = String::from_utf8(cents_storage::read(cents_storage::REGISTRATION, path)?)
        .map_err(|_| io::ErrorKind::InvalidData)?;
    let mut fields = text.lines();
    let mut field = || {
        fields
            .next()
            .filter(|s| !s.is_empty())
            .ok_or(io::ErrorKind::InvalidData)
    };
    let id = field()?.to_owned();
    let callback = field()?.to_owned();
    // Two-line registrations must be confirmed again before first use.
    let owner = fields
        .next()
        .map(|s| s.parse().map_err(|_| io::ErrorKind::InvalidData))
        .transpose()?;
    if fields.next().is_some() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(Registration {
        id,
        callback,
        owner,
    }))
}

pub fn sole_owner(db: &rusqlite::Connection) -> Option<i64> {
    db.query_row(
        "SELECT id FROM auth_user WHERE is_active=1 AND is_superuser=1
        AND (SELECT COUNT(*) FROM auth_user WHERE is_active=1)=1",
        [],
        |r| r.get(0),
    )
    .ok()
}

// This check also applies to the callback and background workers without a session.
pub fn permitted(db: &rusqlite::Connection) -> bool {
    let Some(dir) = directory() else { return true };
    match registration(&dir) {
        Ok(None) => true,
        Ok(Some(saved)) => {
            saved.owner.is_some()
                && saved.owner == sole_owner(db)
                && callback().as_ref() == Some(&saved.callback)
        }
        Err(_) => false,
    }
}

pub fn load() -> Option<BankingConfig> {
    let dir = directory()?;
    let saved = registration(&dir).ok()??;
    saved.owner?;
    let config = candidate(&saved.id).ok()?;
    (saved.callback == config.redirect_url
        && config.private_key_path.symlink_metadata().ok()?.is_file())
    .then_some(config)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_single_https_origin_is_accepted() {
        assert_eq!(
            https_origin("HTTPS://Cents.Example.com:443/").as_deref(),
            Some("https://cents.example.com")
        );
        assert_eq!(
            https_origin("https://[::1]:8443").as_deref(),
            Some("https://[::1]:8443")
        );
        for bad in [
            "http://host",
            "https://host//",
            "https://host/..",
            "https://a@host",
            "https://host?",
            "https://host#",
            "https://host:",
            "https://a,b",
            "https://host\n",
            "https://host\\",
        ] {
            assert!(https_origin(bad).is_none(), "{bad:?}");
        }
    }
}
