use std::path::Path;

use axum::{
    body::to_bytes,
    extract::{Request, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
};
use base64::{Engine, engine::general_purpose};
use serde::Deserialize;

use crate::{
    blobs::stage_blob,
    document_write::{DocumentWrite, can_upload, write_document},
    http::{ApiError, ApiJson, ApiResult, App, require_device},
};

pub(crate) const UPLOAD_LIMIT: usize = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsonUpload {
    file_name: Option<String>,
    mime_type: Option<String>,
    content_base64: Option<String>,
    content_text: Option<String>,
    folder_id: Option<String>,
    document_id: Option<String>,
    change_note: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
}

pub(crate) async fn direct_upload(
    State(app): State<App>,
    request: Request,
) -> ApiResult<impl IntoResponse> {
    let device = require_device(&app, request.headers()).await?;
    let (parts, body) = request.into_parts();
    let mime = header_text(&parts.headers, header::CONTENT_TYPE.as_str());
    let raw = mime.as_deref().is_some_and(|mime| {
        mime.split(';')
            .next()
            .is_some_and(|value| value.eq_ignore_ascii_case("application/octet-stream"))
    });
    let bytes = to_bytes(body, UPLOAD_LIMIT)
        .await
        .map_err(|_| ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "FST_ERR_CTP_BODY_TOO_LARGE"))?;
    let (mut write, contents) = if raw {
        (
            DocumentWrite {
                file_name: header_text(&parts.headers, "x-file-name").unwrap_or_default(),
                mime: mime.unwrap_or_default(),
                folder_id: header_text(&parts.headers, "x-folder-id"),
                document_id: header_text(&parts.headers, "x-document-id"),
                change_note: header_text(&parts.headers, "x-change-note"),
                tags: vec![],
            },
            bytes,
        )
    } else {
        let upload: JsonUpload = serde_json::from_slice(&bytes)
            .map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "content_required"))?;
        let contents = if let Some(encoded) = upload.content_base64 {
            decode_base64(&encoded)?
        } else if let Some(text) = upload.content_text {
            text.into_bytes()
        } else {
            return Err(ApiError::new(StatusCode::BAD_REQUEST, "content_required"));
        };
        (
            DocumentWrite {
                file_name: upload.file_name.unwrap_or_default(),
                mime: upload.mime_type.unwrap_or_default(),
                folder_id: upload.folder_id,
                document_id: upload.document_id,
                change_note: upload.change_note,
                tags: upload.tags,
            },
            contents.into(),
        )
    };
    write.file_name = write.file_name.trim().to_owned();
    if write.file_name.is_empty() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "fileName_required"));
    }
    write.mime = guess_mime_type(&write.file_name, &write.mime);
    let redundancy = app.redundancy.clone();
    let result = tokio::task::spawn_blocking(move || {
        let allowed = app
            .db
            .write_sync(|conn| can_upload(conn, &device, &write))?;
        if !allowed {
            return Ok(None);
        }
        let directory = app.directory.join("blobs");
        let staged = stage_blob(&directory, contents.as_ref(), None)?;
        write_document(
            &app.db,
            &directory,
            &device,
            write,
            staged,
            &app.redundancy.config()?,
        )
    })
    .await
    .map_err(ApiError::internal)??
    .ok_or_else(|| ApiError::new(StatusCode::FORBIDDEN, "forbidden_write"))?;
    redundancy.notify();
    Ok((StatusCode::CREATED, ApiJson(result)))
}

pub(crate) fn header_text(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)?
        .to_str()
        .ok()
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

pub(crate) fn guess_mime_type(name: &str, provided: &str) -> String {
    if !provided.is_empty() && provided != "application/octet-stream" {
        return provided.to_owned();
    }
    let ext = Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    match ext.as_str() {
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "tiff" | "tif" => "image/tiff",
        "txt" => "text/plain; charset=utf-8",
        "md" | "markdown" => "text/markdown; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        "html" => "text/html; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        _ => "application/octet-stream",
    }
    .to_owned()
}

pub(crate) fn decode_base64(encoded: &str) -> ApiResult<Vec<u8>> {
    let clean: String = encoded.chars().filter(|ch| !ch.is_whitespace()).collect();
    general_purpose::STANDARD
        .decode(&clean)
        .or_else(|_| general_purpose::STANDARD_NO_PAD.decode(&clean))
        .or_else(|_| general_purpose::URL_SAFE.decode(&clean))
        .or_else(|_| general_purpose::URL_SAFE_NO_PAD.decode(&clean))
        .map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "invalid_base64"))
}
