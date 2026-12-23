//! In-memory per-peer-IP token bucket matching nginx's auth_login limit (10r/m, burst=5).
use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::Mutex,
    time::{Duration, Instant},
};

const MAX_TOKENS: f64 = 6.0; // 1 base slot + burst=5 nodelay
const REFILL_PER_SEC: f64 = 10.0 / 60.0; // 10 requests per minute (1 token / 6s)
const MAX_ENTRIES: usize = 4096;

#[derive(Clone, Copy)]
struct Bucket {
    tokens: f64,
    last_refill: Instant,
}

pub(super) struct AuthRateLimiter {
    buckets: Mutex<HashMap<IpAddr, Bucket>>,
}

impl AuthRateLimiter {
    pub(super) fn new() -> Self {
        Self {
            buckets: Mutex::new(HashMap::new()),
        }
    }

    /// Consumes one token for the direct TCP peer IP (never trusting forwarded headers).
    /// Returns `Ok(())` when allowed, or `Err(retry_after_secs)` when rate-limited.
    pub(super) fn check(&self, peer: Option<SocketAddr>) -> Result<(), u64> {
        self.check_at(peer, Instant::now())
    }

    pub(super) fn check_at(&self, peer: Option<SocketAddr>, now: Instant) -> Result<(), u64> {
        let key = peer
            .map(|addr| addr.ip().to_canonical())
            .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
        let mut map = self
            .buckets
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        if let Some(bucket) = map.get_mut(&key) {
            refill(bucket, now);
            return consume(bucket);
        }

        if map.len() >= MAX_ENTRIES {
            prune(&mut map, now);
        }
        map.insert(
            key,
            Bucket {
                tokens: MAX_TOKENS - 1.0,
                last_refill: now,
            },
        );
        Ok(())
    }
}

fn refill(bucket: &mut Bucket, now: Instant) {
    let elapsed = now.saturating_duration_since(bucket.last_refill);
    if !elapsed.is_zero() {
        bucket.tokens = (bucket.tokens + elapsed.as_secs_f64() * REFILL_PER_SEC).min(MAX_TOKENS);
        bucket.last_refill = now;
    }
}

fn consume(bucket: &mut Bucket) -> Result<(), u64> {
    if bucket.tokens >= 1.0 {
        bucket.tokens -= 1.0;
        Ok(())
    } else {
        let missing = (1.0 - bucket.tokens).max(0.0);
        let retry_secs = (missing / REFILL_PER_SEC).ceil().clamp(1.0, 6.0) as u64;
        Err(retry_secs)
    }
}

fn prune(map: &mut HashMap<IpAddr, Bucket>, now: Instant) {
    let full_window = Duration::from_secs(36); // time to refill all 6 tokens
    map.retain(|_, bucket| now.saturating_duration_since(bucket.last_refill) < full_window);
    if map.len() >= MAX_ENTRIES
        && let Some((&oldest_key, _)) = map.iter().min_by_key(|(_, bucket)| bucket.last_refill)
    {
        map.remove(&oldest_key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv6Addr;

    #[test]
    fn allows_six_burst_requests_then_rejects_and_refills_every_six_seconds() {
        let limiter = AuthRateLimiter::new();
        let peer: SocketAddr = "127.0.0.1:43210".parse().unwrap();
        let start = Instant::now();
        for _ in 0..6 {
            assert!(limiter.check_at(Some(peer), start).is_ok());
        }
        assert_eq!(limiter.check_at(Some(peer), start), Err(6));
        assert_eq!(
            limiter.check_at(Some(peer), start + Duration::from_secs(3)),
            Err(3)
        );
        assert!(
            limiter
                .check_at(Some(peer), start + Duration::from_secs(6))
                .is_ok()
        );
        assert_eq!(
            limiter.check_at(Some(peer), start + Duration::from_secs(6)),
            Err(6)
        );
    }

    #[test]
    fn canonicalizes_ipv4_mapped_ipv6_addresses_to_same_bucket() {
        let limiter = AuthRateLimiter::new();
        let v4: SocketAddr = "198.51.100.7:1111".parse().unwrap();
        let mapped = SocketAddr::new(
            IpAddr::V6(Ipv6Addr::new(0, 0, 0, 0, 0, 0xffff, 0xc633, 0x6407)),
            2222,
        );
        let now = Instant::now();
        for _ in 0..6 {
            assert!(limiter.check_at(Some(v4), now).is_ok());
        }
        assert!(limiter.check_at(Some(mapped), now).is_err());
    }

    #[test]
    fn bounds_tracked_peers_under_ip_churn() {
        let limiter = AuthRateLimiter::new();
        let now = Instant::now();
        for index in 0..(MAX_ENTRIES + 64) {
            let ip = Ipv4Addr::new(
                10,
                ((index >> 16) & 0xff) as u8,
                ((index >> 8) & 0xff) as u8,
                (index & 0xff) as u8,
            );
            assert!(
                limiter
                    .check_at(Some(SocketAddr::new(IpAddr::V4(ip), 9000)), now)
                    .is_ok()
            );
        }
        assert!(limiter.buckets.lock().unwrap().len() <= MAX_ENTRIES);
    }
}
