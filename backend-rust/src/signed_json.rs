//! Django's timestamped JSON format. A purpose fixes the salt, write format,
//! and lifetime together. Database sessions expire at the stored expiry date,
//! while budget previews are bound to the reviewed amounts and identities.
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, TimeDelta, Utc};
use flate2::{Compression, read::ZlibDecoder, write::ZlibEncoder};
use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::io::{self, Read, Write};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SignedJson {
    Session,
    BankReturn,
    BudgetCopy,
}

impl SignedJson {
    fn salt(self) -> &'static str {
        match self {
            Self::Session => "django.contrib.sessions.SessionStoresigner",
            Self::BankReturn => "enable-banking-authsigner",
            Self::BudgetCopy => "ledger.budget-copy-preview.v1signer",
        }
    }

    pub fn sign(self, value: &Value, secret: &str) -> io::Result<String> {
        let json = value.to_string();
        let data = match self {
            Self::BankReturn => ascii_json(&json),
            _ => json,
        };
        let payload = if self == Self::Session {
            URL_SAFE_NO_PAD.encode(data)
        } else {
            let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
            encoder.write_all(data.as_bytes())?;
            let compressed = encoder.finish()?;
            if compressed.len() + 1 < data.len() {
                format!(".{}", URL_SAFE_NO_PAD.encode(compressed))
            } else {
                URL_SAFE_NO_PAD.encode(data)
            }
        };
        let signed = format!(
            "{payload}:{}",
            timestamp(
                std::time::UNIX_EPOCH
                    .elapsed()
                    .unwrap_or_default()
                    .as_secs()
            )
        );
        let mac = salted_hmac(self.salt(), &signed, secret);
        Ok(format!(
            "{signed}:{}",
            URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
        ))
    }

    pub fn verify(self, token: &str, secret: &str) -> Option<Value> {
        let (signed, signature) = token.rsplit_once(':')?;
        let signature = URL_SAFE_NO_PAD.decode(signature).ok()?;
        salted_hmac(self.salt(), signed, secret)
            .verify_slice(&signature)
            .ok()?;
        let (encoded, stamp) = signed.rsplit_once(':')?;
        match self {
            Self::Session => {}
            Self::BankReturn => {
                let issued = parse_timestamp(stamp)?;
                if Utc::now() - issued > TimeDelta::minutes(30) {
                    return None;
                }
            }
            Self::BudgetCopy
                if stamp.is_empty() || !stamp.bytes().all(|b| b.is_ascii_alphanumeric()) =>
            {
                return None;
            }
            Self::BudgetCopy => {}
        }
        let bytes = if let Some(payload) = encoded.strip_prefix('.') {
            let bytes = URL_SAFE_NO_PAD.decode(payload).ok()?;
            let limit = if self == Self::BankReturn {
                crate::json_body::DEFAULT_LIMIT
            } else {
                usize::MAX
            };
            let mut data = Vec::new();
            ZlibDecoder::new(bytes.as_slice())
                .take(limit.saturating_add(1) as u64)
                .read_to_end(&mut data)
                .ok()?;
            if data.len() > limit {
                return None;
            }
            data
        } else {
            URL_SAFE_NO_PAD.decode(encoded).ok()?
        };
        let value: Value = serde_json::from_slice(&bytes).ok()?;
        (self != Self::BankReturn || value.is_object()).then_some(value)
    }
}

fn salted_hmac(salt: &str, data: &str, secret: &str) -> Hmac<Sha256> {
    let key = Sha256::new()
        .chain_update(salt)
        .chain_update(secret)
        .finalize();
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).expect("SHA256 key length");
    mac.update(data.as_bytes());
    mac
}

pub fn session_auth_hash(password: &str, secret: &str) -> String {
    let mac = salted_hmac(
        "django.contrib.auth.models.AbstractBaseUser.get_session_auth_hash",
        password,
        secret,
    );
    format!("{:x}", mac.finalize().into_bytes())
}

// The banking return is read by a Latin-1 serializer. Escape non-ASCII UTF-16
// code units in the same JSON representation that the historical reader used.
fn ascii_json(json: &str) -> String {
    let mut data = String::with_capacity(json.len());
    for unit in json.encode_utf16() {
        if unit <= 127 {
            data.push(unit as u8 as char);
        } else {
            write!(data, "\\u{unit:04x}").expect("write to string");
        }
    }
    data
}

const DIGITS: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

fn timestamp(mut value: u64) -> String {
    let mut digits = Vec::new();
    loop {
        digits.push(DIGITS[(value % 62) as usize] as char);
        value /= 62;
        if value == 0 {
            break;
        }
    }
    digits.into_iter().rev().collect()
}

fn parse_timestamp(value: &str) -> Option<DateTime<Utc>> {
    let seconds = value.bytes().try_fold(0i64, |seconds, b| {
        let digit = DIGITS.iter().position(|v| *v == b)?;
        seconds.checked_mul(62)?.checked_add(digit as i64)
    })?;
    DateTime::from_timestamp(seconds, 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn compatible_timestamp_and_ascii_json() {
        assert_eq!(timestamp(0), "0");
        assert_eq!(timestamp(61), "z");
        assert_eq!(timestamp(62), "10");
        for stamp in [1, 10, 61, 62, 1_672_531_200] {
            assert_eq!(
                parse_timestamp(&timestamp(stamp)).unwrap().timestamp() as u64,
                stamp
            );
        }
        assert_eq!(ascii_json("Málaga 🎵"), "M\\u00e1laga \\ud83c\\udfb5");
    }

    #[test]
    fn each_purpose_reads_its_own_json_only() {
        let key = "test-only";
        let purposes = [
            SignedJson::BudgetCopy,
            SignedJson::Session,
            SignedJson::BankReturn,
        ];
        for value in [
            json!({"n":1}),
            json!({"city":"Málaga 🎵","x":"abc".repeat(200)}),
        ] {
            for purpose in purposes {
                let stored = purpose.sign(&value, key).unwrap();
                for reader in purposes {
                    assert_eq!(
                        reader.verify(&stored, key).as_ref(),
                        (reader == purpose).then_some(&value)
                    );
                }
            }
        }
    }

    #[test]
    fn bank_returns_preserve_the_decoded_size_limit() {
        let purpose = SignedJson::BankReturn;
        let key = "test-only";
        for extra in [0, 1] {
            let value = json!({"s":"a".repeat(crate::json_body::DEFAULT_LIMIT-8+extra)});
            let token = purpose.sign(&value, key).unwrap();
            assert_eq!(purpose.verify(&token, key).is_some(), extra == 0);
        }
    }
}
