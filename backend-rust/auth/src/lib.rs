//! Password compatibility shared by the HTTP server and the operator CLI.
use argon2::{Argon2, PasswordHash, PasswordVerifier};
use base64::{Engine, engine::general_purpose::STANDARD};
use pbkdf2::pbkdf2_hmac;
use rand::{Rng, distr::Alphanumeric};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

pub fn random_string(n: usize) -> String {
    rand::rng()
        .sample_iter(&Alphanumeric)
        .take(n)
        .map(char::from)
        .collect()
}

/// A match returns whether the stored encoding should be upgraded.
pub fn verify_password(raw: &str, encoded: &str) -> Option<bool> {
    const CURRENT_PBKDF2_ROUNDS: u32 = 1_000_000;
    // Hashes are read from the database, so malformed work factors must not trigger unbounded login work.
    const MAX_PBKDF2_ROUNDS: u32 = 10_000_000;
    match encoded.split('$').collect::<Vec<_>>().as_slice() {
        ["pbkdf2_sha256", rounds, salt, digest] => {
            let rounds = rounds.parse::<u32>().ok()?;
            if !(1..=MAX_PBKDF2_ROUNDS).contains(&rounds)
                || !verify_pbkdf2_sha256(raw, salt, rounds, digest)
            {
                return None;
            }
            Some(rounds != CURRENT_PBKDF2_ROUNDS || salt.chars().count() < 22)
        }
        ["pbkdf2_sha1", rounds, salt, digest] => {
            let rounds = rounds.parse::<u32>().ok()?;
            if !(1..=MAX_PBKDF2_ROUNDS).contains(&rounds)
                || !verify_pbkdf2_sha1(raw, salt, rounds, digest)
            {
                return None;
            }
            Some(true)
        }
        ["scrypt", n, salt, r, p, digest] => {
            let n = n.parse::<u32>().ok()?;
            let r = r.parse::<u32>().ok()?;
            let p = p.parse::<u32>().ok()?;
            if !(2..=1 << 20).contains(&n)
                || !n.is_power_of_two()
                || !(1..=64).contains(&r)
                || !(1..=64).contains(&p)
                || u64::from(n) * u64::from(r) * 128 > 512 * 1024 * 1024
            {
                return None;
            }
            let log_n = u8::try_from(n.ilog2()).ok()?;
            let params = scrypt::Params::new(log_n, r, p).ok()?;
            let expected = STANDARD.decode(digest).ok()?;
            if expected.len() != 64 {
                return None;
            }
            let mut actual = [0; 64];
            scrypt::scrypt(raw.as_bytes(), salt.as_bytes(), &params, &mut actual).ok()?;
            bool::from(actual.as_slice().ct_eq(expected.as_slice())).then_some(true)
        }
        _ if encoded.starts_with("bcrypt_sha256$") => {
            verify_bcrypt_sha256(raw, encoded).then_some(true)
        }
        _ if encoded.starts_with("argon2$") => verify_argon2(raw, encoded).then_some(true),
        _ => None,
    }
}

fn verify_pbkdf2_sha256(raw: &str, salt: &str, rounds: u32, digest: &str) -> bool {
    let Ok(expected) = STANDARD.decode(digest) else {
        return false;
    };
    if expected.len() != 32 {
        return false;
    }
    let mut actual = [0; 32];
    pbkdf2_hmac::<Sha256>(raw.as_bytes(), salt.as_bytes(), rounds, &mut actual);
    bool::from(actual.as_slice().ct_eq(expected.as_slice()))
}

fn verify_pbkdf2_sha1(raw: &str, salt: &str, rounds: u32, digest: &str) -> bool {
    let Ok(expected) = STANDARD.decode(digest) else {
        return false;
    };
    if expected.len() != 20 {
        return false;
    }
    let mut actual = [0; 20];
    pbkdf2_hmac::<Sha1>(raw.as_bytes(), salt.as_bytes(), rounds, &mut actual);
    bool::from(actual.as_slice().ct_eq(expected.as_slice()))
}

fn verify_argon2(raw: &str, encoded: &str) -> bool {
    let Some(phc) = encoded.strip_prefix("argon2") else {
        return false;
    };
    let Ok(mut parsed) = PasswordHash::new(phc) else {
        return false;
    };
    let params = parsed.params.to_string();
    let mut memory = None;
    let mut time = None;
    let mut parallelism = None;
    for pair in params.split(',') {
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        match key {
            "m" => memory = value.parse::<u32>().ok(),
            "t" => time = value.parse::<u32>().ok(),
            "p" => parallelism = value.parse::<u32>().ok(),
            _ => {}
        }
    }
    if !matches!(parsed.algorithm.as_str(), "argon2id" | "argon2i")
        || !matches!(memory, Some(1..=262_144))
        || !matches!(time, Some(1..=10))
        || !matches!(parallelism, Some(1..=64))
    {
        return false;
    }
    // Historical Argon2i PHC records without a version used Argon2 1.0.
    // The Rust verifier defaults to 1.3 when the parsed version is absent.
    if parsed.algorithm.as_str() == "argon2i" && parsed.version.is_none() {
        parsed.version = Some(0x10);
    }
    Argon2::default()
        .verify_password(raw.as_bytes(), &parsed)
        .is_ok()
}

fn verify_bcrypt_sha256(raw: &str, encoded: &str) -> bool {
    let Some(hash) = encoded.strip_prefix("bcrypt_sha256$") else {
        return false;
    };
    let parts: Vec<_> = hash.split('$').collect();
    if parts.len() != 4
        || !matches!(parts[1], "2a" | "2b" | "2x" | "2y")
        || !parts[2]
            .parse::<u32>()
            .is_ok_and(|cost| (4..=16).contains(&cost))
    {
        return false;
    }
    let digest = Sha256::digest(raw.as_bytes());
    let password = digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    bcrypt::verify(password, hash).unwrap_or(false)
}

pub fn encode_current_password(raw: &str) -> String {
    let salt = random_string(22);
    let mut digest = [0; 32];
    pbkdf2_hmac::<Sha256>(raw.as_bytes(), salt.as_bytes(), 1_000_000, &mut digest);
    format!("pbkdf2_sha256$1000000${salt}${}", STANDARD.encode(digest))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn django_pbkdf2_passwords_are_checked() {
        let mut d = [0u8; 32];
        pbkdf2_hmac::<Sha256>(b"test-password", b"salt", 1000, &mut d);
        let encoded = format!("pbkdf2_sha256$1000$salt${}", STANDARD.encode(d));
        assert!(verify_password("test-password", &encoded).is_some());
        assert!(verify_password("wrong", &encoded).is_none());
    }
    #[test]
    fn django_standard_pbkdf2_rounds_are_preserved() {
        let started = std::time::Instant::now();
        assert!(
            verify_password(
                "test-password",
                "pbkdf2_sha256$870000$salt$fNU/4lq8aS9EBEHOyuSw3sTkweBF0CRKmu1RBT6udfg="
            )
            .unwrap()
        );
        eprintln!("PBKDF2 870000 rounds: {} ms", started.elapsed().as_millis());
    }

    #[test]
    fn django_current_rounds_with_historical_short_salt_are_upgraded() {
        let mut digest = [0; 32];
        pbkdf2_hmac::<Sha256>(b"test-password", b"short", 1_000_000, &mut digest);
        let encoded = format!("pbkdf2_sha256$1000000$short${}", STANDARD.encode(digest));
        assert_eq!(verify_password("test-password", &encoded), Some(true));
        assert_eq!(verify_password("wrong", &encoded), None);
    }

    #[test]
    fn historical_argon2i_and_django_bcrypt_sha256_hashes_verify() {
        let argon2i = "argon2$argon2i$v=19$m=65536,t=1,p=1$c29tZXNhbHQAAAAAAAAAAA$+r0d29hqEB0yasKr55ZgICsQGSkl0v0kgwhd+U3wyRo";
        assert_eq!(verify_password("password", argon2i), Some(true));
        assert_eq!(verify_password("wrong", argon2i), None);

        let bcrypt_unicode =
            "bcrypt_sha256$$2a$08$NDjSAIcas.EcoxCRiArvT.MkNiPYVhrsrnJsRkLueZOoV1bsQqlmC";
        assert_eq!(verify_password("lètmein", bcrypt_unicode), Some(true));
        assert_eq!(verify_password("different", bcrypt_unicode), None);
        let long = "abc123".repeat(12);
        for (suffix, encoded) in [
            (
                "",
                "bcrypt_sha256$$2a$06$Tg/oYyZTyAf.Nb3qSgN61OySmyXA8FoY4PjGizjE1QSDfuL5MXNni",
            ),
            (
                "qwr",
                "bcrypt_sha256$$2a$06$Tg/oYyZTyAf.Nb3qSgN61Ocy0BEz1RK6xslSNi8PlaLX2pe7x/KQG",
            ),
            (
                "xyz",
                "bcrypt_sha256$$2a$06$Tg/oYyZTyAf.Nb3qSgN61OvY2zoRVUa2Pugv2ExVOUT2YmhvxUFUa",
            ),
        ] {
            assert_eq!(
                verify_password(&format!("{long}{suffix}"), encoded),
                Some(true),
                "bcrypt_sha256 suffix {suffix:?}"
            );
        }
    }
}
