use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};

use axum::{
    Extension, Router,
    body::Bytes,
    extract::{ConnectInfo, Path, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::IntoResponse,
    routing::{delete, get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::Utc;
use serde_json::{Value, json};
use url::{Host, Url};

use crate::{
    db::StorageError,
    http::{ApiError, ApiJson, ApiResult, App, CAPABILITIES, VERSION, require_device},
    pairing::{Pairing, date_string, field, random_hex},
};

type Peer = Option<Extension<ConnectInfo<SocketAddr>>>;

#[derive(Clone)]
pub(crate) struct PairingConfig {
    pub(crate) name: String,
    public_urls: Vec<String>,
    fingerprint: Option<String>,
}

impl PairingConfig {
    pub(crate) fn from_environment() -> Self {
        let fingerprint = std::env::var("ARQUIVOTECA_LAN_TLS_FP")
            .ok()
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty());
        let public_urls = std::env::var("ARQUIVOTECA_PUBLIC_URLS")
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .map(str::to_owned)
            .collect();
        Self {
            name: std::env::var("ARQUIVOTECA_SERVER_NAME")
                .unwrap_or_else(|_| "Arquivoteca Homelab".to_owned()),
            public_urls,
            fingerprint,
        }
    }
}

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/v1/pair/claim", post(claim))
        .route("/v1/pair/claim/{requestId}", get(poll))
        .route("/v1/pair/claim/{requestId}/ack", post(acknowledge))
        .route("/v1/pair", get(info))
        .route("/v1/admin/pair/start", post(start))
        .route("/v1/admin/pair/requests", get(pending))
        .route("/v1/admin/pair/approve", post(approve))
        .route("/v1/admin/pair/deny", post(deny))
        .route("/v1/admin/devices", get(devices))
        .route("/v1/admin/devices/{id}", delete(revoke))
}

async fn claim(
    State(app): State<App>,
    peer: Peer,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<impl IntoResponse> {
    let payload = parse_body(&body)?;
    let client = client_address(peer, &headers);
    let result = pair(&app, |pair| pair.submit(payload, &client, now()))?;
    Ok((StatusCode::ACCEPTED, ApiJson(result)))
}

async fn poll(
    State(app): State<App>,
    Path(id): Path<String>,
    peer: Peer,
    headers: HeaderMap,
) -> ApiResult<impl IntoResponse> {
    let secret = header_text(&headers, "x-pair-secret");
    let client = client_address(peer, &headers);
    let result = pair(&app, |pair| pair.poll(&id, secret, &client, now()))?;
    Ok((
        [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
        ApiJson(result),
    ))
}

async fn acknowledge(
    State(app): State<App>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    let secret = header_text(&headers, "x-pair-secret");
    pair(&app, |pair| pair.ack(&id, secret, now()))?;
    Ok(ApiJson(json!({"ok":true})))
}

async fn info(State(app): State<App>, headers: HeaderMap) -> ApiResult<ApiJson<Value>> {
    let device = require_device(&app, &headers).await?;
    Ok(ApiJson(json!({
        "name": app.pairing_config.name,"app":"arquivoteca","version":VERSION,
        "deviceId":device.id,"deviceName":device.name,"role":device.role,"capabilities":CAPABILITIES,
    })))
}

async fn start(
    State(app): State<App>,
    peer: Peer,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<ApiJson<Value>> {
    require_admin(&app, peer, &headers).await?;
    let payload = parse_body(&body)?;
    let mut urls = match payload
        .get("urls")
        .and_then(Value::as_array)
        .filter(|values| !values.is_empty())
    {
        Some(values) => values
            .iter()
            .map(|url| url.as_str().unwrap_or_default().to_owned())
            .collect(),
        None => app.pairing_config.public_urls.clone(),
    };
    if urls.is_empty()
        && let Some(url) = discover_origin().await
    {
        urls.push(url);
    }
    if urls.is_empty() {
        return Err(bad_pair(
            "Configure ARQUIVOTECA_PUBLIC_URLS ou habilite MagicDNS antes de gerar o convite.",
        ));
    }
    let fingerprint = payload
        .get("fp")
        .and_then(Value::as_str)
        .or(app.pairing_config.fingerprint.as_deref());
    let trimmed_name = field(&payload, "name").trim();
    let name = if trimmed_name.is_empty() {
        app.pairing_config.name.as_str()
    } else {
        trimmed_name
    };
    let secret = random_hex::<16>();
    let uri = make_uri(name, &secret, &urls, fingerprint)?;
    let expires = pair(&app, |pair| Ok(pair.start(secret.clone(), now())))?;
    let code = uri.clone();
    let svg = tokio::task::spawn_blocking(move || qr_data_url(&code))
        .await
        .map_err(ApiError::internal)??;
    Ok(ApiJson(
        json!({"secret":secret,"uri":uri,"qrDataUrl":svg,"expiresAt":date_string(expires)}),
    ))
}

async fn pending(
    State(app): State<App>,
    peer: Peer,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    require_admin(&app, peer, &headers).await?;
    let requests = pair(&app, |pair| Ok(pair.pending(now())))?;
    Ok(ApiJson(json!({"requests":requests})))
}

async fn approve(
    State(app): State<App>,
    peer: Peer,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<ApiJson<Value>> {
    require_admin(&app, peer, &headers).await?;
    let payload = parse_body(&body)?;
    let request = request_id(&payload)?;
    let role = if field(&payload, "role") == "friend" {
        "friend"
    } else {
        "owner"
    };
    let label = payload
        .get("friendLabel")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let device = tokio::task::spawn_blocking(move || {
        pair(&app, |pair| {
            let device = pair.approve(&request, role, label.as_deref(), now())?;
            Ok(pair.public(&device, false))
        })
    })
    .await
    .map_err(ApiError::internal)??;
    Ok(ApiJson(json!({"ok":true,"device":device})))
}

async fn deny(
    State(app): State<App>,
    peer: Peer,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<ApiJson<Value>> {
    require_admin(&app, peer, &headers).await?;
    let id = request_id(&parse_body(&body)?)?;
    pair(&app, |pair| pair.deny(&id, now()))?;
    Ok(ApiJson(json!({"ok":true})))
}

async fn devices(
    State(app): State<App>,
    peer: Peer,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    require_admin(&app, peer, &headers).await?;
    let devices = tokio::task::spawn_blocking(move || pair(&app, |pair| pair.list_devices()))
        .await
        .map_err(ApiError::internal)??;
    Ok(ApiJson(json!({"devices":devices})))
}

async fn revoke(
    State(app): State<App>,
    Path(id): Path<String>,
    peer: Peer,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    require_admin(&app, peer, &headers).await?;
    let removed = tokio::task::spawn_blocking(move || pair(&app, |pair| pair.revoke(&id)))
        .await
        .map_err(ApiError::internal)??;
    if !removed {
        return Err(ApiError::not_found("device_not_found"));
    }
    Ok(ApiJson(json!({"ok":true})))
}

pub(crate) fn pair<T>(
    app: &App,
    handle: impl FnOnce(&mut Pairing) -> ApiResult<T>,
) -> ApiResult<T> {
    let mut locked = app.pairing.lock().map_err(|_| StorageError::LockPoisoned)?;
    handle(&mut locked)
}

async fn require_admin(app: &App, peer: Peer, headers: &HeaderMap) -> ApiResult<()> {
    if require_device(app, headers)
        .await
        .is_ok_and(|device| device.is_owner())
    {
        return Ok(());
    }
    let forwarded = [
        "forwarded",
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-proto",
    ]
    .iter()
    .any(|name| headers.contains_key(*name));
    let host = header_text(headers, "host");
    let origin = header_text(headers, "origin");
    let local_origin = origin.is_empty() || origin == format!("http://{host}");
    if !forwarded
        && valid_local_host(host)
        && local_origin
        && header_text(headers, "sec-fetch-site") != "cross-site"
        && peer.is_some_and(|Extension(ConnectInfo(peer))| peer_is_loopback(peer))
    {
        return Ok(());
    }
    Err(ApiError::new(StatusCode::FORBIDDEN, "admin_required").with_message(
        "Rotas administrativas exigem acesso local (127.0.0.1) ou dispositivo com perfil owner.",
    ))
}

fn peer_is_loopback(peer: SocketAddr) -> bool {
    peer.ip().to_canonical().is_loopback()
}

fn valid_local_host(host: &str) -> bool {
    ["localhost", "127.0.0.1", "[::1]"].iter().any(|name| {
        host.strip_prefix(name).is_some_and(|suffix| {
            suffix.is_empty()
                || suffix.strip_prefix(':').is_some_and(|port| {
                    !port.is_empty() && port.bytes().all(|ch| ch.is_ascii_digit())
                })
        })
    })
}

fn client_address(peer: Peer, headers: &HeaderMap) -> String {
    let source = peer.map(|Extension(ConnectInfo(adr))| adr);
    if source.is_some_and(peer_is_loopback) {
        let forwarded = header_text(headers, "x-forwarded-for")
            .rsplit(',')
            .map(str::trim)
            .find(|hop| !hop.is_empty());
        if let Some(forwarded) = forwarded {
            return forwarded.to_owned();
        }
    }
    source.map_or_else(|| "127.0.0.1".to_owned(), |addr| addr.ip().to_string())
}

fn request_id(body: &Value) -> ApiResult<String> {
    let id = field(body, "requestId");
    if id.is_empty() {
        return Err(bad_pair("requestId_required"));
    }
    Ok(id.to_owned())
}

fn parse_body(body: &[u8]) -> ApiResult<Value> {
    if body.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_slice(body).map_err(|_| bad_pair("invalid_input"))
}

fn header_text<'a>(headers: &'a HeaderMap, header: &str) -> &'a str {
    headers
        .get(header)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
}

fn bad_pair(text: impl Into<String>) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, text)
}

fn now() -> i64 {
    Utc::now().timestamp_millis()
}

fn make_uri(
    name: &str,
    secret: &str,
    urls: &[String],
    fingerprint: Option<&str>,
) -> ApiResult<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(bad_pair("Pairing payload requires server name"));
    }
    if urls.is_empty() {
        return Err(bad_pair("Pairing payload requires at least one HTTPS URL"));
    }
    let fingerprint = fingerprint.map(|val| val.trim().to_ascii_lowercase());
    if fingerprint
        .as_deref()
        .is_some_and(|fp| fp.len() != 64 || !fp.bytes().all(|ch| ch.is_ascii_hexdigit()))
    {
        return Err(bad_pair("Invalid TLS fingerprint (fp)"));
    }
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query
        .append_pair("v", "2")
        .append_pair("name", name)
        .append_pair("pair", secret);
    for route in urls {
        let origin = parse_origin(route).ok_or_else(|| {
            bad_pair("Informe a origem HTTPS do servidor, sem credenciais ou caminho.")
        })?;
        if needs_fingerprint(&origin) && fingerprint.is_none() {
            return Err(bad_pair(
                "LAN route requires SHA-256 leaf cert fingerprint (fp)",
            ));
        }
        query.append_pair("url", route);
    }
    if let Some(fp) = fingerprint {
        query.append_pair("fp", &fp);
    }
    Ok(format!("arquivoteca://pair?{}", query.finish()))
}

fn parse_origin(raw: &str) -> Option<Url> {
    let route = Url::parse(raw).ok()?;
    if route.scheme() != "https"
        || !route.username().is_empty()
        || route.password().is_some()
        || route.query().is_some()
        || route.fragment().is_some()
        || route.path() != "/"
    {
        return None;
    }
    Some(route)
}

fn needs_fingerprint(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(domain)) => {
            let domain = domain.trim_end_matches('.');
            domain == "localhost" || domain.ends_with(".local") || domain.ends_with(".localhost")
        }
        Some(Host::Ipv4(ip)) => local_ip(IpAddr::V4(ip)),
        Some(Host::Ipv6(ip)) => local_ip(IpAddr::V6(ip)),
        None => false,
    }
}

fn local_ip(address: IpAddr) -> bool {
    match address.to_canonical() {
        IpAddr::V4(ip) => {
            let [a, b, ..] = ip.octets();
            ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || (a == 100 && (64..128).contains(&b))
        }
        IpAddr::V6(ip) => ip.is_loopback() || ip.is_unicast_link_local() || ip.is_unique_local(),
    }
}

fn qr_data_url(uri: &str) -> ApiResult<String> {
    let qr = qrcode::QrCode::with_error_correction_level(uri, qrcode::EcLevel::M)
        .map_err(|_| bad_pair("QR code não pôde ser gerado"))?;
    const SIZE: usize = 280;
    let dimension = qr.width() + 2;
    let mut pixels = vec![255u8; SIZE * SIZE];
    for (offset, pixel) in pixels.iter_mut().enumerate() {
        let x = (offset % SIZE) * dimension / SIZE;
        let y = (offset / SIZE) * dimension / SIZE;
        if x > 0
            && y > 0
            && x + 1 < dimension
            && y + 1 < dimension
            && qr[(x - 1, y - 1)] == qrcode::Color::Dark
        {
            *pixel = 0;
        }
    }
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, SIZE as u32, SIZE as u32);
        encoder.set_color(png::ColorType::Grayscale);
        encoder.set_depth(png::BitDepth::Eight);
        encoder
            .write_header()
            .map_err(ApiError::internal)?
            .write_image_data(&pixels)
            .map_err(ApiError::internal)?;
    }
    Ok(format!("data:image/png;base64,{}", STANDARD.encode(bytes)))
}

async fn discover_origin() -> Option<String> {
    let result = tokio::time::timeout(
        Duration::from_millis(1500),
        tokio::process::Command::new("tailscale")
            .args(["status", "--json"])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !result.status.success() {
        return None;
    }
    mesh_origin(&result.stdout)
}

fn mesh_origin(raw: &[u8]) -> Option<String> {
    let status: Value = serde_json::from_slice(raw).ok()?;
    if field(&status, "BackendState") != "Running" {
        return None;
    }
    let mut suffix = field(&status, "MagicDNSSuffix");
    if suffix.is_empty() {
        suffix = field(&status["CurrentTailnet"], "MagicDNSSuffix");
    }
    let suffix = suffix.trim_matches('.').to_ascii_lowercase();
    if suffix.is_empty() {
        return None;
    }
    let hostname = field(&status["Self"], "DNSName");
    let hostname = if hostname.is_empty() {
        format!("{}.{suffix}", field(&status["Self"], "HostName"))
    } else {
        hostname.to_owned()
    }
    .trim_end_matches('.')
    .to_ascii_lowercase();
    let valid = hostname.ends_with(&format!(".{suffix}"))
        && hostname.split('.').all(|label| {
            let bytes = label.as_bytes();
            bytes.len() <= 63
                && bytes.first().is_some_and(u8::is_ascii_alphanumeric)
                && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
                && bytes
                    .iter()
                    .all(|ch| ch.is_ascii_alphanumeric() || *ch == b'-')
        });
    if !valid {
        return None;
    }
    let url = parse_origin(&format!("https://{hostname}:8520"))?;
    (!needs_fingerprint(&url)).then(|| url.origin().ascii_serialization())
}
