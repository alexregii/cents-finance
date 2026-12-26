//! Enable Banking HTTP and RS256 client. Secrets never appear in errors or logs.

use crate::connections::authorization::{self, PersonalBank};
use crate::{BankApi, BankApiError, MAX_RETRY_AFTER_SECS};
use chrono::{DateTime, SecondsFormat, TimeDelta, Utc};
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use reqwest::blocking::{Client, Response};
use reqwest::{Method, StatusCode, Url};
use serde_json::{Value, json};
use std::env;
use std::fs;
use std::net::IpAddr;
use std::path::PathBuf;
use std::time::{Duration, SystemTime};

pub(super) const DEFAULT_BASE_URL: &str = "https://api.enablebanking.com";

/// Live end-user (PSU) presence headers forwarded only on interactive requests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PsuContext {
    pub ip: String,
    pub user_agent: String,
}

impl PsuContext {
    pub fn new(ip: &str, user_agent: &str) -> Option<Self> {
        let parsed_ip: IpAddr = ip.trim().parse().ok()?;
        let ua: String = user_agent
            .trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(512)
            .collect();
        if ua.is_empty() {
            return None;
        }
        Some(Self {
            ip: parsed_ip.to_string(),
            user_agent: ua,
        })
    }
}

#[derive(Debug, Clone)]
pub struct BankingConfig {
    pub app_id: String,
    pub redirect_url: String,
    pub private_key_path: PathBuf,
    pub base_url: Url,
}

impl BankingConfig {
    pub fn configured() -> bool {
        crate::personal::load().is_some()
            || (env::var("ENABLE_BANKING_APP_ID").is_ok_and(|v| !v.trim().is_empty())
                && env::var("ENABLE_BANKING_REDIRECT_URL").is_ok_and(|v| !v.trim().is_empty())
                && Self::key_path().is_file())
    }

    pub fn from_env() -> Result<Option<Self>, ClientError> {
        Self::configured().then(Self::from_settings).transpose()
    }

    pub fn from_settings() -> Result<Self, ClientError> {
        if let Some(personal) = crate::personal::load() {
            return Ok(personal);
        }
        let base = env::var("ENABLE_BANKING_API_URL").unwrap_or_else(|_| DEFAULT_BASE_URL.into());
        let base_url = Url::parse(&base).map_err(|_| ClientError::Configuration)?;
        if base_url.host_str().is_none() || !matches!(base_url.scheme(), "https" | "http") {
            return Err(ClientError::Configuration);
        }
        if base_url.query().is_some() || base_url.fragment().is_some() {
            return Err(ClientError::Configuration);
        }
        if base_url.scheme() == "http" && !is_loopback(&base_url) {
            return Err(ClientError::Configuration);
        }
        Ok(Self {
            app_id: env::var("ENABLE_BANKING_APP_ID").unwrap_or_default(),
            redirect_url: env::var("ENABLE_BANKING_REDIRECT_URL").unwrap_or_default(),
            private_key_path: Self::key_path(),
            base_url,
        })
    }

    fn key_path() -> PathBuf {
        env::var_os("ENABLE_BANKING_PRIVATE_KEY_PATH")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/run/secrets/enable_banking_private_key"))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientError {
    Configuration,
    Signing,
    Transport,
    InvalidResponse,
}

impl std::fmt::Display for ClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Configuration => "La configuración de Enable Banking no es válida.",
            Self::Signing => "No se pudo preparar la autenticación bancaria.",
            Self::Transport => "No se pudo conectar con Enable Banking.",
            Self::InvalidResponse => "Enable Banking devolvió una respuesta inválida.",
        })
    }
}
impl std::error::Error for ClientError {}

pub struct EnableBankingClient {
    config: BankingConfig,
    http: Client,
    token: Option<(String, SystemTime, i64)>,
    retry_get: bool,
    psu: Option<PsuContext>,
}

impl EnableBankingClient {
    pub fn new(config: BankingConfig) -> Result<Self, ClientError> {
        Self::with_policy(config, 30, true)
    }

    pub fn for_setup(config: BankingConfig) -> Result<Self, ClientError> {
        Self::with_policy(config, 8, false)
    }

    fn with_policy(
        config: BankingConfig,
        seconds: u64,
        retry_get: bool,
    ) -> Result<Self, ClientError> {
        let http = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(seconds))
            .build()
            .map_err(|_| ClientError::Transport)?;
        let mut client = Self {
            config,
            http,
            token: None,
            retry_get,
            psu: None,
        };
        client.bearer()?;
        Ok(client)
    }

    pub fn for_http_routes(config: BankingConfig) -> Result<Self, ClientError> {
        let mut client = Self::new(config)?;
        // The worker simulates HTTPS retries through HTTP in its loopback oracle.
        // Django's HTTP views use the retry policy of the actual provider scheme.
        client.retry_get = client.config.base_url.scheme() == "https";
        Ok(client)
    }

    pub fn with_psu(mut self, psu: Option<PsuContext>) -> Self {
        self.psu = psu;
        self
    }

    fn bearer(&mut self) -> Result<String, ClientError> {
        let modified = fs::metadata(&self.config.private_key_path)
            .and_then(|m| m.modified())
            .map_err(|_| ClientError::Signing)?;
        let now = Utc::now().timestamp();
        if let Some((token, seen_modified, expires)) = &self.token
            && *seen_modified == modified
            && now < *expires - 60
        {
            return Ok(token.clone());
        }
        let bytes = fs::read(&self.config.private_key_path).map_err(|_| ClientError::Signing)?;
        // An external configuration may point at a previously managed key.
        // Managed keys must still authenticate even if their header was damaged.
        let key_bytes = if bytes.starts_with(cents_storage::MAGIC)
            || crate::personal::directory()
                .is_some_and(|d| d.join("private.pem") == self.config.private_key_path)
        {
            cents_storage::decode(cents_storage::BANK, bytes).map_err(|_| ClientError::Signing)?
        } else {
            bytes
        };
        let key = EncodingKey::from_rsa_pem(&key_bytes).map_err(|_| ClientError::Signing)?;
        let claims = json!({"iss":"enablebanking.com", "aud":"api.enablebanking.com", "iat":now, "exp":now + 3600});
        let mut header = Header::new(Algorithm::RS256);
        header.kid = Some(self.config.app_id.clone());
        let token = encode(&header, &claims, &key).map_err(|_| ClientError::Signing)?;
        self.token = Some((token.clone(), modified, now + 3600));
        Ok(token)
    }

    fn request(
        &mut self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<&Value>,
    ) -> Result<Value, BankApiError> {
        let target = format!(
            "{}/{}",
            self.config.base_url.as_str().trim_end_matches('/'),
            path.trim_start_matches('/')
        );
        let url = Url::parse(&target).map_err(|_| BankApiError::transport())?;
        let token = self.bearer().map_err(|_| BankApiError::transport())?;
        let retries = if method == Method::GET && self.retry_get {
            4
        } else {
            0
        };
        for attempt in 0..=retries {
            let request = self
                .http
                .request(method.clone(), url.clone())
                .bearer_auth(&token)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .query(query);
            let request = if path.trim_start_matches('/').starts_with("accounts/")
                && let Some(psu) = &self.psu
            {
                request
                    .header("Psu-Ip-Address", &psu.ip)
                    .header("Psu-User-Agent", &psu.user_agent)
            } else {
                request
            };
            let request = if let Some(body) = body {
                request.json(body)
            } else {
                request
            };
            let response = match request.send() {
                Ok(v) => v,
                Err(_) if attempt < retries => {
                    retry_delay(attempt);
                    continue;
                }
                Err(_) => return Err(BankApiError::transport()),
            };
            if retries > 0 && matches!(response.status().as_u16(), 500 | 502 | 503 | 504) {
                if attempt < retries {
                    retry_delay(attempt);
                    continue;
                }
                // requests raises RetryError after exhausting status retries;
                // Django's generic sync failure therefore has no HTTP status.
                return Err(BankApiError::transport());
            }
            return parse_response(response);
        }
        unreachable!("at least one request is attempted")
    }

    pub fn banks(&mut self, country: &str) -> Result<Vec<PersonalBank>, BankApiError> {
        let response = self.request(
            Method::GET,
            "aspsps",
            &[
                ("country", country),
                ("service", "AIS"),
                ("psu_type", "personal"),
            ],
            None,
        )?;
        authorization::directory(&response, country).ok_or_else(BankApiError::transport)
    }

    pub fn application(&mut self) -> Result<Value, BankApiError> {
        self.request(Method::GET, "application", &[], None)
    }

    pub fn start_authorization(
        &mut self,
        name: &str,
        country: &str,
        state: &str,
    ) -> Result<Option<String>, BankApiError> {
        let Some(bank) = self.banks(country)?.into_iter().find(|b| b.name == name) else {
            return Ok(None);
        };
        // Match the provider’s whole-second limit without an artificial day cap.
        let valid_until = (Utc::now() + TimeDelta::seconds(bank.consent_seconds))
            .to_rfc3339_opts(SecondsFormat::Secs, false);
        let payload = json!({
            "access": {"valid_until": valid_until},
            "aspsp": {"name": name, "country": country},
            "state": state,
            "redirect_url": self.config.redirect_url,
            "psu_type": "personal",
        });
        let response = self.request(Method::POST, "auth", &[], Some(&payload))?;
        let url = response["url"]
            .as_str()
            .filter(|s| {
                Url::parse(s).is_ok_and(|url| url.scheme() == "https" && url.host_str().is_some())
            })
            .ok_or_else(BankApiError::transport)?;
        Ok(Some(url.to_owned()))
    }

    pub fn create_session(&mut self, code: &str) -> Result<Value, BankApiError> {
        self.request(Method::POST, "sessions", &[], Some(&json!({"code": code})))
    }

    pub fn get_session(&mut self, session_id: &str) -> Result<Value, BankApiError> {
        self.request(
            Method::GET,
            &format!("sessions/{}", encode_segment(session_id)),
            &[],
            None,
        )
    }

    pub fn delete_session(&mut self, session_id: &str) -> Result<Value, BankApiError> {
        self.request(
            Method::DELETE,
            &format!("sessions/{}", encode_segment(session_id)),
            &[],
            None,
        )
    }

    pub fn base_url(&self) -> &Url {
        &self.config.base_url
    }
}

fn retry_delay(attempt: u32) {
    if attempt > 0 {
        std::thread::sleep(Duration::from_secs(1_u64 << attempt));
    }
}

impl BankApi for EnableBankingClient {
    fn balances(&mut self, remote_uid: &str) -> Result<Value, BankApiError> {
        let path = format!("accounts/{}/balances", encode_segment(remote_uid));
        self.request(Method::GET, &path, &[], None)
    }

    fn transactions(
        &mut self,
        remote_uid: &str,
        date_from: &str,
        continuation_key: Option<&str>,
    ) -> Result<Value, BankApiError> {
        let path = format!("accounts/{}/transactions", encode_segment(remote_uid));
        let mut query = vec![("date_from", date_from)];
        if let Some(cursor) = continuation_key {
            query.push(("continuation_key", cursor));
        }
        self.request(Method::GET, &path, &query, None)
    }
}

fn parse_retry_after(headers: &reqwest::header::HeaderMap, now: DateTime<Utc>) -> Option<u64> {
    let raw = headers
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim();
    if let Ok(seconds) = raw.parse::<u64>() {
        return Some(seconds.min(MAX_RETRY_AFTER_SECS));
    }
    let target = DateTime::parse_from_rfc2822(raw).ok()?.with_timezone(&Utc);
    let delta = (target - now).num_seconds();
    Some(delta.clamp(0, MAX_RETRY_AFTER_SECS as i64) as u64)
}

fn parse_response(response: Response) -> Result<Value, BankApiError> {
    let status = response.status();
    if !status.is_success() {
        let retry_after_secs = (status == StatusCode::TOO_MANY_REQUESTS)
            .then(|| parse_retry_after(response.headers(), Utc::now()))
            .flatten();
        let clock_skew = status == StatusCode::UNAUTHORIZED
            && response
                .text()
                .ok()
                .and_then(|body| serde_json::from_str::<Value>(&body).ok())
                .and_then(|v| v.get("message").and_then(Value::as_str).map(str::to_owned))
                .is_some_and(|message| {
                    let message = message.to_lowercase();
                    message.contains("jwt") && message.contains("future")
                });
        return Err(BankApiError {
            status: status.as_u16().into(),
            clock_skew,
            retry_after_secs,
        });
    }
    if status == StatusCode::NO_CONTENT {
        return Ok(Value::Object(Default::default()));
    }
    let body = response.bytes().map_err(|_| BankApiError::transport())?;
    if body.is_empty() {
        Ok(json!({}))
    } else {
        serde_json::from_slice(&body).map_err(|_| BankApiError::transport())
    }
}

fn encode_segment(value: &str) -> String {
    let mut result = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            result.push(byte as char);
        } else {
            result.push_str(&format!("%{byte:02X}"));
        }
    }
    result
}

fn is_loopback(url: &Url) -> bool {
    url.host_str().is_some_and(|host| {
        host == "localhost"
            || host
                .trim_matches(['[', ']'])
                .parse::<std::net::IpAddr>()
                .is_ok_and(|addr| addr.is_loopback())
    })
}

#[test]
fn retry_after_caps_both_seconds_and_http_dates_at_one_day() {
    let now = "2026-12-17T10:00:00Z".parse::<DateTime<Utc>>().unwrap();
    let mut headers = reqwest::header::HeaderMap::new();
    assert_eq!(parse_retry_after(&headers, now), None);
    for value in ["90000", "Sat, 19 Dec 2026 10:00:00 GMT"] {
        headers.insert(reqwest::header::RETRY_AFTER, value.parse().unwrap());
        assert_eq!(parse_retry_after(&headers, now), Some(86_400));
    }
}
