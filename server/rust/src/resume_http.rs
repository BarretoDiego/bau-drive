use axum::{
    Router,
    body::to_bytes,
    extract::{Path, Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header},
    response::IntoResponse,
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    document_write::DocumentWrite,
    http::{ApiError, ApiJson, ApiResult, App, require_device},
    upload_http::{UPLOAD_LIMIT, decode_base64, guess_mime_type},
    uploads::{
        SessionInput, add_session, append_chunk, authorized_session, complete_session,
        inspect_session,
    },
};

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/v1/uploads", post(create_upload))
        .route("/v1/uploads/{id}", get(get_upload).patch(append_upload))
        .route("/v1/uploads/{id}/complete", post(complete_upload))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartUpload {
    file_name: Option<String>,
    mime_type: Option<String>,
    total_size: Option<u64>,
    expected_sha256: Option<String>,
    folder_id: Option<String>,
    document_id: Option<String>,
    change_note: Option<String>,
}

async fn create_upload(State(app): State<App>, request: Request) -> ApiResult<impl IntoResponse> {
    let device = require_device(&app, request.headers()).await?;
    let body = upload_body(request).await?;
    let upload: StartUpload = serde_json::from_slice(&body).map_err(|_| invalid_start())?;
    let file_name = upload.file_name.unwrap_or_default().trim().to_owned();
    let total = upload
        .total_size
        .filter(|total| *total <= 9_007_199_254_740_991)
        .ok_or_else(invalid_start)?;
    if file_name.is_empty() {
        return Err(invalid_start());
    }
    let mime = guess_mime_type(&file_name, upload.mime_type.as_deref().unwrap_or_default());
    let expected = if device.is_owner() {
        upload
            .expected_sha256
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty())
    } else {
        None
    };
    let input = SessionInput {
        write: DocumentWrite {
            file_name,
            mime,
            folder_id: upload.folder_id,
            document_id: upload.document_id,
            change_note: upload.change_note,
            tags: vec![],
        },
        total,
        expected,
    };
    let session = tokio::task::spawn_blocking(move || {
        add_session(&app.db, &app.directory.join("uploads"), &device, input)
    })
    .await
    .map_err(ApiError::internal)???;
    Ok((StatusCode::CREATED, ApiJson(json!({"session": session}))))
}

async fn get_upload(
    State(app): State<App>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    let device = require_device(&app, &headers).await?;
    let session = app
        .db
        .read(move |conn| authorized_session(conn, &device, &id))
        .await??;
    Ok(ApiJson(json!({"session": inspect_session(session)})))
}

async fn append_upload(
    State(app): State<App>,
    Path(id): Path<String>,
    request: Request,
) -> ApiResult<impl IntoResponse> {
    let device = require_device(&app, request.headers()).await?;
    check_upload(&app, &device, &id).await?;
    let offset = request
        .headers()
        .get("upload-offset")
        .map(|raw| {
            raw.to_str()
                .ok()
                .and_then(|raw| {
                    let raw = raw.trim();
                    if raw.is_empty() {
                        Some(0)
                    } else {
                        raw.parse::<u64>().ok()
                    }
                })
                .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "invalid_upload_offset"))
        })
        .transpose()?
        .unwrap_or(0);
    let content_type = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(str::to_ascii_lowercase);
    let input = upload_body(request).await?;
    let data = if matches!(
        content_type.as_deref(),
        Some("application/octet-stream" | "text/plain")
    ) {
        input
    } else {
        let decoded: Value = serde_json::from_slice(&input).map_err(|_| chunk_required())?;
        let value = decoded
            .get("chunkBase64")
            .and_then(|value| value.as_str())
            .ok_or_else(chunk_required)?;
        decode_base64(value)?.into()
    };
    let (received, remaining) =
        tokio::task::spawn_blocking(move || append_chunk(&app.db, &device, &id, offset, &data))
            .await
            .map_err(ApiError::internal)???;
    let offset = HeaderValue::from_str(&received.to_string()).map_err(ApiError::internal)?;
    Ok((
        [(HeaderName::from_static("upload-offset"), offset)],
        ApiJson(json!({
            "ok": true, "receivedBytes": received, "remainingBytes": remaining,
        })),
    ))
}

#[derive(Default, Deserialize)]
struct CompleteUpload {
    #[serde(default)]
    tags: Vec<String>,
}

async fn complete_upload(
    State(app): State<App>,
    Path(id): Path<String>,
    request: Request,
) -> ApiResult<impl IntoResponse> {
    let device = require_device(&app, request.headers()).await?;
    check_upload(&app, &device, &id).await?;
    let body = upload_body(request).await?;
    let payload: CompleteUpload = if body.is_empty() {
        CompleteUpload::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "invalid_input"))?
    };
    let redundancy = app.redundancy.clone();
    let saved = tokio::task::spawn_blocking(move || {
        complete_session(
            &app.db,
            &app.directory.join("blobs"),
            &device,
            &id,
            payload.tags,
            &app.redundancy.config()?,
        )
    })
    .await
    .map_err(ApiError::internal)???;
    redundancy.notify();
    Ok((StatusCode::CREATED, ApiJson(saved)))
}

async fn check_upload(app: &App, device: &crate::auth::Device, id: &str) -> ApiResult<()> {
    let device = device.clone();
    let id = id.to_owned();
    app.db
        .read(move |conn| authorized_session(conn, &device, &id))
        .await??;
    Ok(())
}

async fn upload_body(request: Request) -> ApiResult<axum::body::Bytes> {
    to_bytes(request.into_body(), UPLOAD_LIMIT)
        .await
        .map_err(|_| ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "FST_ERR_CTP_BODY_TOO_LARGE"))
}

fn invalid_start() -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, "invalid_upload_session_params")
}

fn chunk_required() -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, "chunk_body_required")
}
