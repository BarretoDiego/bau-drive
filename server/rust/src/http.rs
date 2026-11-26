use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Instant,
};

use axum::{
    Router,
    body::Bytes,
    extract::{OriginalUri, Path as RoutePath, Query, State},
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::{
    auth::{Device, authenticate, device_file, friend_scope, read_device},
    db::{Database, StorageError, StoreResult},
    documents::{self, DocumentFilter},
    redundancy::Redundancy,
    stream::serve_blob,
    upload_http::direct_upload,
};

pub(crate) const VERSION: &str = env!("CARGO_PKG_VERSION");
pub(crate) const CAPABILITIES: [&str; 10] = [
    "content-addressed-storage",
    "sha256-dedup",
    "versioning",
    "resumable-chunk-upload",
    "range-streaming",
    "ocr-pipeline",
    "fts5-search",
    "friend-sharing",
    "temp-share-links",
    "cloud-redundancy",
];

#[derive(Clone)]
pub(crate) struct App {
    pub(crate) pairing: Arc<Mutex<crate::pairing::Pairing>>,
    pub(crate) pairing_config: crate::pairing_http::PairingConfig,
    pub(crate) db: Database,
    pub(crate) demo_enabled: bool,
    pub(crate) directory: PathBuf,
    pub(crate) redundancy: Redundancy,
    pub(crate) ocr: crate::ocr::Settings,
    pub(crate) previews: Arc<tokio::sync::Semaphore>,
    device_store: PathBuf,
    tickets: Arc<Mutex<HashMap<String, Ticket>>>,
    started: Instant,
}

#[derive(Clone)]
struct Ticket {
    device_id: String,
    path: String,
    expires_at: i64,
}

pub(crate) async fn router(directory: &Path) -> StoreResult<Router> {
    let devices = device_file(directory);
    let app = App {
        pairing: Arc::new(Mutex::new(crate::pairing::Pairing::new(devices.clone()))),
        pairing_config: crate::pairing_http::PairingConfig::from_environment(),
        db: Database::open(directory)?,
        demo_enabled: crate::demo::enabled(),
        directory: directory.to_owned(),
        redundancy: Redundancy::from_environment(),
        ocr: crate::ocr::Settings::from_environment(),
        previews: Arc::new(tokio::sync::Semaphore::new(2)),
        device_store: devices,
        tickets: Arc::new(Mutex::new(HashMap::new())),
        started: Instant::now(),
    };
    let demo_seeded = app.demo_enabled && crate::demo::seed(&app)?;
    crate::ocr::start(app.db.clone(), app.directory.join("blobs"), app.ocr.clone())?;
    app.redundancy
        .start(app.db.clone(), app.directory.join("blobs"))?;
    if demo_seeded {
        crate::demo::wait_for_ocr(&app).await?;
    }
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::mirror_request())
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            HeaderName::from_static("x-pair-secret"),
            HeaderName::from_static("upload-offset"),
            HeaderName::from_static("x-file-name"),
            HeaderName::from_static("x-folder-id"),
            HeaderName::from_static("x-document-id"),
            HeaderName::from_static("x-change-note"),
            HeaderName::from_static("x-share-password"),
            header::RANGE,
        ])
        .expose_headers([
            header::CONTENT_RANGE,
            header::ACCEPT_RANGES,
            header::ETAG,
            header::CONTENT_DISPOSITION,
            HeaderName::from_static("upload-offset"),
        ]);

    let router = Router::new()
        .merge(crate::resume_http::routes())
        .merge(crate::pairing_http::routes())
        .merge(crate::shares::routes())
        .merge(crate::preview::routes())
        .merge(crate::ocr::routes())
        .merge(crate::demo::route())
        .merge(crate::redundancy::routes())
        .route("/healthz", get(health))
        .route("/.well-known/suite-service.json", get(manifest))
        .route("/v1/documents", get(list_documents))
        .route("/v1/search", get(crate::search::search))
        .route("/v1/tags", get(crate::search::list_tags))
        .route("/v1/documents/upload", post(direct_upload))
        .route(
            "/v1/folders",
            get(crate::folders::list_folders).post(crate::folders::create_folder),
        )
        .route(
            "/v1/documents/{id}",
            get(document_detail)
                .patch(crate::document_management::patch_document)
                .delete(crate::document_management::delete_document),
        )
        .route(
            "/v1/documents/{id}/restore",
            post(crate::document_management::restore_document),
        )
        .route(
            "/v1/documents/{id}/versions/{ver}/restore",
            post(crate::document_management::restore_version),
        )
        .route(
            "/v1/documents/{id}/ocr/reprocess",
            post(crate::document_management::reprocess_ocr),
        )
        .route("/v1/documents/{id}/versions", get(document_versions))
        .route("/v1/documents/{id}/content", get(current_blob))
        .route(
            "/v1/documents/{id}/versions/{ver}/content",
            get(previous_blob),
        )
        .route("/v1/documents/{id}/stream-ticket", post(stream_ticket));
    Ok(crate::web::mount(router).layer(cors).with_state(app))
}

async fn health(State(app): State<App>) -> ApiJson<Value> {
    ApiJson(json!({
        "ok": true, "app": "arquivoteca", "displayName": "Arquivoteca",
        "version": VERSION, "uptimeSec": app.started.elapsed().as_secs(),
    }))
}

async fn manifest() -> ApiJson<Value> {
    ApiJson(json!({
        "suite": "barreto-suite", "schemaVersion": 1, "app": "arquivoteca", "displayName": "Arquivoteca",
        "version": VERSION, "pairing": {"version": 2, "scheme": "arquivoteca://pair", "claimPath": "/v1/pair/claim"},
        "capabilities": CAPABILITIES, "healthPath": "/healthz", "license": "AGPL-3.0-or-later",
        "minClientVersion": "0.1.0", "links": {"repository": "https://github.com/BarretoDiego/arquivoteca"},
    }))
}

async fn list_documents(
    State(app): State<App>,
    Query(filter): Query<DocumentFilter>,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    let device = require_device(&app, &headers).await?;
    let documents = app
        .db
        .read(move |conn| {
            let scope = friend_scope(conn, &device)?;
            documents::list_documents(conn, &filter, scope.as_ref())
        })
        .await?;
    Ok(ApiJson(json!({"documents": documents})))
}

async fn document_detail(
    State(app): State<App>,
    RoutePath(id): RoutePath<String>,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    let device = require_device(&app, &headers).await?;
    let data = read_authorized(&app, device, id, |conn, id| {
        Ok(json!({"document": documents::document(conn, id)?, "versions": documents::versions(conn, id)?}))
    }).await?;
    Ok(ApiJson(data))
}

async fn document_versions(
    State(app): State<App>,
    RoutePath(id): RoutePath<String>,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    let device = require_device(&app, &headers).await?;
    let versions = read_authorized(&app, device, id, documents::versions).await?;
    Ok(ApiJson(json!({"versions": versions})))
}

#[derive(Default, Deserialize)]
struct ContentQuery {
    download: Option<String>,
    ticket: Option<String>,
}

async fn current_blob(
    State(app): State<App>,
    RoutePath(id): RoutePath<String>,
    Query(query): Query<ContentQuery>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let device = require_stream_device(&app, &headers, &query, uri.path()).await?;
    send_file(&app, device, id, None, query, headers).await
}

async fn previous_blob(
    State(app): State<App>,
    RoutePath((id, version)): RoutePath<(String, String)>,
    Query(query): Query<ContentQuery>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let device = require_stream_device(&app, &headers, &query, uri.path()).await?;
    let version = version
        .parse::<u64>()
        .ok()
        .filter(|num| *num <= i64::MAX as u64);
    send_file(
        &app,
        device,
        id,
        Some(version.unwrap_or_default()),
        query,
        headers,
    )
    .await
}

async fn send_file(
    app: &App,
    device: Device,
    id: String,
    version: Option<u64>,
    query: ContentQuery,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let blob = read_authorized(app, device, id, move |conn, id| {
        documents::version_blob(conn, id, version)
    })
    .await?
    .ok_or_else(|| {
        ApiError::not_found(if version.is_some() {
            "version_not_found"
        } else {
            "blob_not_found"
        })
    })?;
    serve_blob(blob, &headers, query.download.as_deref() == Some("1")).await
}

async fn stream_ticket(
    State(app): State<App>,
    RoutePath(id): RoutePath<String>,
    headers: HeaderMap,
    data: Bytes,
) -> ApiResult<impl IntoResponse> {
    let device = require_device(&app, &headers).await?;
    let device_id = device.id.clone();
    read_authorized(&app, device, id.clone(), |_, _| Ok(())).await?;
    let payload: Value = if data.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&data)
            .map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "invalid_version"))?
    };
    let version = payload
        .get("version")
        .map(|value| {
            value
                .as_u64()
                .filter(|number| (1..=9_007_199_254_740_991).contains(number))
                .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "invalid_version"))
        })
        .transpose()?;
    let base = format!("/v1/documents/{id}");
    let path = match version {
        Some(version) => format!("{base}/versions/{version}/content"),
        None => format!("{base}/content"),
    };
    let mut tickets = app.tickets.lock().map_err(|_| StorageError::LockPoisoned)?;
    let now = Utc::now().timestamp_millis();
    tickets.retain(|_, ticket| ticket.expires_at > now);
    if tickets.len() >= 4096 {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "stream_ticket_capacity",
        ));
    }
    let ticket = hex::encode(rand::random::<[u8; 24]>());
    tickets.insert(
        ticket.clone(),
        Ticket {
            device_id,
            path: path.clone(),
            expires_at: now + 60 * 60 * 1000,
        },
    );
    Ok((
        [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
        ApiJson(json!({"path": path, "ticket": ticket})),
    ))
}

pub(crate) async fn require_device(app: &App, headers: &HeaderMap) -> ApiResult<Device> {
    let device = authenticate(&app.device_store, headers)
        .await
        .ok_or(ApiError {
            status: StatusCode::UNAUTHORIZED,
            code: "unauthorized".to_owned(),
            message: Some("Pareamento v2 necessário (Bearer token)."),
            password_required: None,
        })?;
    crate::pairing_http::pair(app, |pair| {
        pair.seen(&device.id);
        Ok(())
    })?;
    Ok(device)
}

async fn require_stream_device(
    app: &App,
    headers: &HeaderMap,
    query: &ContentQuery,
    path: &str,
) -> ApiResult<Device> {
    if headers.contains_key(header::AUTHORIZATION) {
        return require_device(app, headers).await;
    }
    let ticket = {
        let state = app.tickets.lock().map_err(|_| StorageError::LockPoisoned)?;
        query
            .ticket
            .as_ref()
            .and_then(|key| state.get(key))
            .filter(|ticket| {
                ticket.path == path && ticket.expires_at > Utc::now().timestamp_millis()
            })
            .cloned()
    };
    if let Some(ticket) = ticket
        && let Some(device) = read_device(&app.device_store, &ticket.device_id).await
    {
        return Ok(device);
    }
    Err(ApiError::new(
        StatusCode::UNAUTHORIZED,
        "stream_authorization_required",
    ))
}

pub(crate) async fn read_authorized<T: Send + 'static>(
    app: &App,
    device: Device,
    id: String,
    action: impl FnOnce(&rusqlite::Connection, &str) -> StoreResult<T> + Send + 'static,
) -> ApiResult<T> {
    app.db
        .read(move |conn| {
            use rusqlite::OptionalExtension;
            let doc = conn
                .prepare_cached("SELECT folder_id,trashed_at FROM documents WHERE id=?1")?
                .query_row([&id], |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                    ))
                })
                .optional()?;
            let Some((folder, trashed)) = doc else {
                return Ok(Err(ApiError::not_found("document_not_found")));
            };
            if !device.is_owner() && trashed.is_some() {
                return Ok(Err(ApiError::not_found("document_not_found")));
            }
            if friend_scope(conn, &device)?
                .is_some_and(|scope| !scope.can_read(&id, folder.as_deref()))
            {
                return Ok(Err(ApiError::new(StatusCode::FORBIDDEN, "forbidden")));
            }
            Ok(Ok(action(conn, &id)?))
        })
        .await?
}

#[derive(Debug)]
pub(crate) struct ApiError {
    status: StatusCode,
    code: String,
    message: Option<&'static str>,
    password_required: Option<bool>,
}

pub(crate) type ApiResult<T> = Result<T, ApiError>;

impl ApiError {
    pub(crate) fn new(status: StatusCode, code: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            message: None,
            password_required: None,
        }
    }

    pub(crate) fn with_password_required(mut self, required: bool) -> Self {
        self.password_required = Some(required);
        self
    }

    pub(crate) fn with_message(mut self, message: &'static str) -> Self {
        self.message = Some(message);
        self
    }

    pub(crate) fn not_found(code: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, code)
    }

    pub(crate) fn internal(error: impl std::fmt::Display) -> Self {
        eprintln!("Baú storage error: {error}");
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
    }
}

impl From<StorageError> for ApiError {
    fn from(error: StorageError) -> Self {
        Self::internal(error)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut payload = json!({"error": self.code});
        if let Some(message) = self.message {
            payload["message"] = json!(message);
        }
        if let Some(required) = self.password_required {
            payload["passwordRequired"] = json!(required);
        }
        (self.status, ApiJson(payload)).into_response()
    }
}

pub(crate) struct ApiJson<T>(pub(crate) T);

impl<T: Serialize> IntoResponse for ApiJson<T> {
    fn into_response(self) -> Response {
        let mut output = axum::Json(self.0).into_response();
        output.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        output
    }
}
