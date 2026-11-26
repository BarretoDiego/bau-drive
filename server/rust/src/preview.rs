use std::{io::ErrorKind, process::Stdio, time::Duration};

use axum::{
    Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::get,
};
use serde::Deserialize;
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

use crate::{
    documents,
    http::{ApiError, ApiResult, App, read_authorized, require_device},
};

pub(crate) fn routes() -> Router<App> {
    Router::new().route("/v1/documents/{id}/preview/{page}", get(preview))
}

#[derive(Deserialize)]
struct PreviewQuery {
    version: Option<String>,
}

fn preview_integer(input: &str) -> ApiResult<u64> {
    input
        .trim()
        .parse()
        .ok()
        .filter(|number| (1..=9_007_199_254_740_991).contains(number))
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "invalid_page"))
}

async fn preview(
    State(app): State<App>,
    Path((id, page)): Path<(String, String)>,
    Query(query): Query<PreviewQuery>,
    headers: HeaderMap,
) -> ApiResult<impl IntoResponse> {
    let device = require_device(&app, &headers).await?;
    let (blob, page) = read_authorized(&app, device, id, move |conn, id| {
        let (Ok(page), Ok(version)) = (
            preview_integer(&page),
            query.version.as_deref().map(preview_integer).transpose(),
        ) else {
            return Ok(None);
        };
        Ok(Some((documents::version_blob(conn, id, version)?, page)))
    })
    .await?
    .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "invalid_page"))?;

    let blob = blob
        .filter(|blob| blob.mime == "application/pdf")
        .ok_or_else(|| ApiError::not_found("pdf_not_found"))?;
    let _permit = app
        .previews
        .try_acquire()
        .map_err(|_| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "preview_busy"))?;
    let png = render(&blob.path, page).await?;
    Ok((
        [
            (header::CONTENT_TYPE, "image/png"),
            (header::CACHE_CONTROL, "private, no-store"),
        ],
        png,
    ))
}

async fn render(file: &std::path::Path, page: u64) -> ApiResult<Vec<u8>> {
    const MAX_PNG: u64 = 12 * 1024 * 1024;
    let argument = page.to_string();
    let mut child = Command::new("pdftoppm")
        .args([
            "-f",
            &argument,
            "-l",
            &argument,
            "-scale-to",
            "1440",
            "-singlefile",
            "-png",
        ])
        .arg(file)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| {
            if error.kind() == ErrorKind::NotFound {
                ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "pdf_renderer_unavailable")
            } else {
                unavailable()
            }
        })?;
    let mut stdout = child
        .stdout
        .take()
        .expect("stdout is piped")
        .take(MAX_PNG + 1);
    let mut stderr = child
        .stderr
        .take()
        .expect("stderr is piped")
        .take(64 * 1024);
    let mut png = Vec::new();
    let mut diagnostics = Vec::new();
    let success = timeout(Duration::from_secs(15), async {
        tokio::try_join!(
            stdout.read_to_end(&mut png),
            stderr.read_to_end(&mut diagnostics)
        )?;
        drop(stdout);
        drop(stderr);
        child.wait().await.map(|exit| exit.success())
    })
    .await
    .map_err(|_| unavailable())?
    .map_err(|_| unavailable())?;
    if (!success && String::from_utf8_lossy(&diagnostics).contains("Wrong page range"))
        || (success && png.is_empty())
    {
        return Err(ApiError::not_found("page_not_found"));
    }
    if !success || png.len() as u64 > MAX_PNG {
        return Err(unavailable());
    }
    Ok(png)
}

fn unavailable() -> ApiError {
    ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, "preview_unavailable")
}
