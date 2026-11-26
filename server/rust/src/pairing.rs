use std::{
    collections::{HashMap, VecDeque},
    fs,
    io::Write,
    path::PathBuf,
};

use axum::http::StatusCode;
use chrono::{DateTime, SecondsFormat};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tempfile::NamedTempFile;

use crate::{
    auth::Device,
    db::iso_now,
    document_write::id_for,
    http::{ApiError, ApiResult},
};

const SESSION_TTL: i64 = 10 * 60_000;
const CLAIM_TTL: i64 = 120_000;
const DELIVERY_TTL: i64 = 60_000;

pub(crate) struct Pairing {
    store: PathBuf,
    sessions: HashMap<String, Session>,
    claims: Vec<Claim>,
    claim_hits: RateLimiter,
    poll_hits: RateLimiter,
    last_seen: HashMap<String, String>,
}

struct Session {
    expiry: i64,
    used: bool,
    claims: u8,
}

struct Claim {
    id: String,
    secret: String,
    device: String,
    platform: String,
    code: String,
    status: &'static str,
    created: i64,
    expiry: i64,
    delivery: Option<Delivery>,
}

struct Delivery {
    token: String,
    device_id: String,
    role: String,
    label: String,
    expiry: i64,
}

#[derive(Default)]
struct RateLimiter {
    hits: HashMap<String, VecDeque<i64>>,
    last_sweep: i64,
}

impl RateLimiter {
    fn allow(&mut self, address: &str, limit: usize, now: i64) -> bool {
        let cutoff = now - 60_000;
        if now - self.last_sweep >= 60_000 {
            self.hits
                .retain(|_, times| times.back().is_some_and(|last| *last > cutoff));
            self.last_sweep = now;
        }
        let events = self.hits.entry(address.to_owned()).or_default();
        while events.front().is_some_and(|old| *old <= cutoff) {
            events.pop_front();
        }
        if events.len() >= limit {
            return false;
        }
        events.push_back(now);
        true
    }
}

impl Pairing {
    pub(crate) fn new(store: PathBuf) -> Self {
        Self {
            store,
            sessions: HashMap::new(),
            claims: vec![],
            claim_hits: RateLimiter::default(),
            poll_hits: RateLimiter::default(),
            last_seen: HashMap::new(),
        }
    }

    pub(crate) fn start(&mut self, secret: String, now: i64) -> i64 {
        self.cleanup(now);
        let expiry = now + SESSION_TTL;
        self.sessions.insert(
            secret,
            Session {
                expiry,
                used: false,
                claims: 0,
            },
        );
        expiry
    }

    pub(crate) fn submit(&mut self, payload: Value, client: &str, now: i64) -> ApiResult<Value> {
        self.cleanup(now);
        if !self.claim_hits.allow(client, 10, now) {
            return Err(ApiError::new(StatusCode::TOO_MANY_REQUESTS, "rate_limited"));
        }
        let secret = field(&payload, "secret").trim().to_ascii_lowercase();
        if !is_hex(&secret, 32) {
            return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_secret"));
        }
        let nonce = field(&payload, "nonce").trim().to_ascii_lowercase();
        if !is_hex(&nonce, 16) {
            return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_nonce"));
        }
        let device = field(&payload, "device").trim();
        if device.is_empty() || device.encode_utf16().count() > 80 {
            return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_device"));
        }
        let raw_platform = match payload.get("platform") {
            Some(Value::String(raw)) => raw.trim(),
            None | Some(Value::Null) => "unknown",
            _ => return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_platform")),
        };
        let platform = if raw_platform.is_empty() {
            "unknown"
        } else {
            raw_platform
        };
        let truncated: Vec<u16> = platform.encode_utf16().take(32).collect();
        let Some(session) = self.sessions.get_mut(&secret) else {
            return Err(ApiError::not_found("secret_not_found"));
        };
        if session.used {
            return Err(ApiError::new(StatusCode::GONE, "secret_used"));
        }
        if now > session.expiry {
            return Err(ApiError::new(StatusCode::GONE, "secret_expired"));
        }
        if session.claims >= 5 {
            return Err(ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "too_many_claims",
            ));
        }
        let id = random_hex::<16>();
        let code = verification_code(&secret, &nonce)?;
        session.claims += 1;
        let data = json!({"requestId":id,"code":code,"expiresInSec":120});
        self.claims.push(Claim {
            id,
            secret,
            code,
            device: device.to_owned(),
            platform: String::from_utf16_lossy(&truncated),
            status: "pending",
            created: now,
            expiry: now + CLAIM_TTL,
            delivery: None,
        });
        Ok(data)
    }

    pub(crate) fn poll(
        &mut self,
        id: &str,
        secret: &str,
        client: &str,
        now: i64,
    ) -> ApiResult<Value> {
        self.cleanup(now);
        if !self.poll_hits.allow(client, 90, now) {
            return Err(ApiError::new(StatusCode::TOO_MANY_REQUESTS, "rate_limited"));
        }
        let claim = self.find_claim(id, secret)?;
        if claim.status != "approved" {
            return Ok(json!({"status":claim.status}));
        }
        let Some(delivery) = claim.delivery.as_ref() else {
            return Ok(json!({"status":"expired"}));
        };
        Ok(json!({
            "status":"approved", "token":delivery.token,"deviceId":delivery.device_id,"role":delivery.role,
            "user":{"role":delivery.role,"label":delivery.label},
        }))
    }

    pub(crate) fn ack(&mut self, id: &str, secret: &str, now: i64) -> ApiResult<()> {
        self.cleanup(now);
        self.find_claim(id, secret)?.delivery = None;
        Ok(())
    }

    fn find_claim(&mut self, id: &str, secret: &str) -> ApiResult<&mut Claim> {
        let claim = self
            .claims
            .iter_mut()
            .find(|entry| entry.id == id)
            .ok_or_else(|| ApiError::not_found("claim_not_found"))?;
        let secret = secret.trim().to_ascii_lowercase();
        if !bool::from(claim.secret.as_bytes().ct_eq(secret.as_bytes())) {
            return Err(ApiError::new(StatusCode::FORBIDDEN, "invalid_pair_secret"));
        }
        Ok(claim)
    }

    pub(crate) fn pending(&mut self, now: i64) -> Vec<Value> {
        self.cleanup(now);
        self.claims.iter().filter(|claim| claim.status == "pending").map(|claim| {
            let expires_in_sec = ((claim.expiry - now).max(0) + 999) / 1000;
            json!({
                "requestId": claim.id, "device": claim.device, "platform": claim.platform, "code": claim.code,
                "formattedCode": format!("{} {}", &claim.code[..3], &claim.code[3..]),
                "expiresInSec": expires_in_sec, "createdAt": date_string(claim.created),
            })
        }).collect()
    }

    pub(crate) fn approve(
        &mut self,
        id: &str,
        role: &str,
        label: Option<&str>,
        now: i64,
    ) -> ApiResult<Device> {
        self.cleanup(now);
        let index = self.pending_claim(id)?;
        let active = &self.claims[index];
        let session = self
            .sessions
            .get(&active.secret)
            .filter(|entry| !entry.used);
        if session.is_none() {
            return Err(ApiError::new(StatusCode::GONE, "secret_used"));
        }
        let name = active.device.clone();
        let platform = active.platform.clone();
        let (device, token) = self.issue_device(&name, &platform, role, label, now)?;
        let current = &mut self.claims[index];
        current.status = "approved";
        current.delivery = Some(Delivery {
            token,
            device_id: device.id.clone(),
            role: role.to_owned(),
            label: device
                .friend_label
                .clone()
                .unwrap_or_else(|| device.name.clone()),
            expiry: now + DELIVERY_TTL,
        });
        let secret = current.secret.clone();
        if let Some(session) = self.sessions.get_mut(&secret) {
            session.used = true;
        }
        for claim in &mut self.claims {
            if claim.id != id && claim.secret == secret && claim.status == "pending" {
                claim.status = "denied";
            }
        }
        Ok(device)
    }

    pub(crate) fn deny(&mut self, id: &str, now: i64) -> ApiResult<()> {
        self.cleanup(now);
        let index = self.pending_claim(id)?;
        self.claims[index].status = "denied";
        Ok(())
    }

    fn pending_claim(&self, id: &str) -> ApiResult<usize> {
        let index = self
            .claims
            .iter()
            .position(|entry| entry.id == id)
            .ok_or_else(|| ApiError::not_found("claim_not_found"))?;
        let status = self.claims[index].status;
        if status != "pending" {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                format!("claim_already_{status}"),
            ));
        }
        Ok(index)
    }

    pub(crate) fn issue_device(
        &self,
        name: &str,
        platform: &str,
        role: &str,
        label: Option<&str>,
        now: i64,
    ) -> ApiResult<(Device, String)> {
        let token = random_hex::<32>();
        let date = date_string(now);
        let device = Device {
            id: id_for("dev"),
            name: name.to_owned(),
            platform: platform.to_owned(),
            role: role.to_owned(),
            token_hash: hex::encode(Sha256::digest(token.as_bytes())),
            friend_label: label
                .map(str::trim)
                .filter(|label| !label.is_empty())
                .map(str::to_owned),
            created_at: date.clone(),
            last_seen_at: date,
        };
        let mut devices = self.load_devices()?;
        devices.push(device.clone());
        self.save_devices(devices)?;
        Ok((device, token))
    }

    pub(crate) fn list_devices(&self) -> ApiResult<Vec<Value>> {
        Ok(self
            .load_devices()?
            .iter()
            .map(|device| self.public(device, true))
            .collect())
    }

    pub(crate) fn revoke(&mut self, id: &str) -> ApiResult<bool> {
        let mut devices = self.load_devices()?;
        let previous = devices.len();
        devices.retain(|device| device.id != id);
        let removed = devices.len() != previous;
        if removed {
            self.save_devices(devices)?;
            self.last_seen.remove(id);
        }
        Ok(removed)
    }

    pub(crate) fn seen(&mut self, id: &str) {
        self.last_seen.insert(id.to_owned(), iso_now());
    }

    pub(crate) fn public(&self, device: &Device, include_dates: bool) -> Value {
        let mut value = json!({"id":device.id,"name":device.name,"platform":device.platform,"role":device.role});
        if let Some(label) = &device.friend_label {
            value["friendLabel"] = json!(label);
        }
        if include_dates {
            value["createdAt"] = json!(device.created_at);
            value["lastSeenAt"] = json!(
                self.last_seen
                    .get(&device.id)
                    .unwrap_or(&device.last_seen_at)
            );
        }
        value
    }

    fn cleanup(&mut self, now: i64) {
        self.sessions.retain(|_, s| now <= s.expiry + 60_000);
        self.claims.retain_mut(|claim| {
            if now > claim.expiry + 5 * 60_000 {
                return false;
            }
            if now > claim.expiry && claim.status == "pending" {
                claim.status = "expired";
            }
            if claim.delivery.as_ref().is_some_and(|d| now > d.expiry) {
                claim.delivery = None;
            }
            true
        });
    }

    fn load_devices(&self) -> ApiResult<Vec<Device>> {
        let raw = match fs::read(&self.store) {
            Ok(raw) => raw,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(error) => return Err(ApiError::internal(error)),
        };
        let stored: StoredDevices = serde_json::from_slice(&raw).map_err(ApiError::internal)?;
        Ok(stored.devices)
    }

    fn save_devices(&self, mut devices: Vec<Device>) -> ApiResult<()> {
        let directory = self
            .store
            .parent()
            .ok_or_else(|| ApiError::internal("devices directory missing"))?;
        for device in &mut devices {
            if let Some(current) = self.last_seen.get(&device.id) {
                device.last_seen_at.clone_from(current);
            }
        }
        let state = StoredDevices {
            version: 2,
            updated_at: iso_now(),
            devices,
        };
        let bytes = serde_json::to_vec_pretty(&state).map_err(ApiError::internal)?;
        let mut temp = NamedTempFile::new_in(directory).map_err(ApiError::internal)?;
        temp.write_all(&bytes).map_err(ApiError::internal)?;
        temp.as_file().sync_data().map_err(ApiError::internal)?;
        temp.persist(&self.store).map_err(ApiError::internal)?;
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredDevices {
    #[serde(default)]
    version: u8,
    #[serde(default)]
    updated_at: String,
    devices: Vec<Device>,
}

pub(crate) fn field<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

pub(crate) fn random_hex<const N: usize>() -> String
where
    rand::distr::StandardUniform: rand::distr::Distribution<[u8; N]>,
{
    hex::encode(rand::random::<[u8; N]>())
}

pub(crate) fn date_string(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .map(|time| time.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_default()
}

fn is_hex(input: &str, length: usize) -> bool {
    input.len() == length && input.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn verification_code(secret: &str, nonce: &str) -> ApiResult<String> {
    let secret = hex::decode(secret).map_err(ApiError::internal)?;
    let mut hmac = Hmac::<Sha256>::new_from_slice(&secret).map_err(ApiError::internal)?;
    hmac.update(nonce.as_bytes());
    let digest = hmac.finalize().into_bytes();
    let value = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]) % 1_000_000;
    Ok(format!("{value:06}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_the_shared_pairing_v2_vector() {
        assert_eq!(
            verification_code("00112233445566778899aabbccddeeff", "0123456789abcdef")
                .expect("code"),
            "625877"
        );
    }

    #[test]
    fn claim_expiry_and_approval_delivery_keep_legacy_boundaries() {
        let fixture = tempfile::tempdir().expect("store");
        let mut manager = Pairing::new(fixture.path().join("devices.json"));
        let secret = "00112233445566778899aabbccddeeff";
        let now = 1_000_000;
        manager.start(secret.to_owned(), now);
        let form =
            json!({"secret":secret,"device":"Leitor","platform":"ios","nonce":"0123456789abcdef"});
        let claim = manager.submit(form.clone(), "fixture", now).expect("claim");
        let id = claim["requestId"].as_str().expect("id");
        assert_eq!(
            manager
                .poll(id, secret, "fixture", now + CLAIM_TTL)
                .expect("poll")["status"],
            "pending"
        );
        assert_eq!(
            manager
                .poll(id, secret, "fixture", now + CLAIM_TTL + 1)
                .expect("poll")["status"],
            "expired"
        );

        let approved_at = now + CLAIM_TTL + 2;
        let claim = manager.submit(form, "fixture", approved_at).expect("claim");
        let id = claim["requestId"].as_str().expect("id");
        manager
            .approve(id, "owner", None, approved_at)
            .expect("approval");
        assert_eq!(
            manager
                .poll(id, secret, "fixture", approved_at + DELIVERY_TTL)
                .expect("poll")["status"],
            "approved",
        );
        assert_eq!(
            manager
                .poll(id, secret, "fixture", approved_at + DELIVERY_TTL + 1)
                .expect("poll")["status"],
            "expired",
        );
    }
}
