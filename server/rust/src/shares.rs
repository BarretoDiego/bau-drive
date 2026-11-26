use std::collections::HashSet;

use axum::{
    Router,
    body::Bytes,
    extract::{Path, Query, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{delete, get},
};
use chrono::{DateTime, SecondsFormat, TimeDelta, Utc};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use scrypt::{Params, scrypt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;

use crate::{
    auth::{Device, FriendScope},
    db::{StorageError, StoreResult, iso_now},
    documents::{self, DocumentFilter, VersionBlob},
    http::{ApiError, ApiJson, ApiResult, App, require_device},
    pairing::random_hex,
    stream::{range_is_valid, serve_blob},
};

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/v1/shares", get(list_shares).post(create_share))
        .route("/v1/shares/{id}", delete(revoke_share))
        .route("/v1/public/share/{id}", get(public_share))
        .route("/v1/public/share/{id}/content", get(public_download))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Share {
    id: String,
    target_type: String,
    target_id: String,
    kind: String,
    permission: String,
    friend_label: Option<String>,
    friend_device_id: Option<String>,
    has_password: bool,
    expires_at: Option<String>,
    max_downloads: Option<f64>,
    download_count: u64,
    revoked_at: Option<String>,
    created_by_device: Option<String>,
    created_at: String,
    #[serde(skip)]
    password_salt: Option<String>,
    #[serde(skip)]
    password_hash: Option<String>,
}

fn share_row(row: &Row<'_>) -> rusqlite::Result<Share> {
    let hash: Option<String> = row.get("password_hash")?;
    Ok(Share {
        id: row.get("id")?,
        target_type: row.get("target_type")?,
        target_id: row.get("target_id")?,
        kind: row.get("kind")?,
        permission: row.get("permission")?,
        friend_label: row.get("friend_label")?,
        friend_device_id: row.get("friend_device_id")?,
        has_password: hash.as_ref().is_some_and(|hash| !hash.is_empty()),
        expires_at: row.get("expires_at")?,
        max_downloads: row.get("max_downloads")?,
        download_count: row.get("download_count")?,
        revoked_at: row.get("revoked_at")?,
        created_by_device: row.get("created_by_device")?,
        created_at: row.get("created_at")?,
        password_salt: row.get("password_salt")?,
        password_hash: hash,
    })
}

fn stored_share(conn: &Connection, id: &str) -> StoreResult<Option<Share>> {
    Ok(conn
        .prepare_cached("SELECT * FROM shares WHERE id=?1")?
        .query_row([id], share_row)
        .optional()?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TargetQuery {
    target_id: Option<String>,
}

async fn list_shares(
    State(app): State<App>,
    Query(input): Query<TargetQuery>,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    require_owner(&app, &headers).await?;
    let shares = app.db.read(move |conn| {
        let target = clean(input.target_id.as_deref());
        let mut prepared = conn.prepare_cached(
            "SELECT * FROM shares WHERE revoked_at IS NULL AND (?1 IS NULL OR target_id=?1) ORDER BY created_at DESC",
        )?;
        Ok(prepared.query_map([target], share_row)?.collect::<rusqlite::Result<Vec<_>>>()?)
    }).await?;
    Ok(ApiJson(json!({"shares":shares})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateShare {
    target_type: String,
    target_id: String,
    kind: String,
    permission: Option<String>,
    friend_label: Option<String>,
    friend_device_id: Option<String>,
    password: Option<String>,
    expires_in_hours: Option<f64>,
    max_downloads: Option<f64>,
}

async fn create_share(
    State(app): State<App>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<impl IntoResponse> {
    let device = require_owner(&app, &headers).await?;
    let missing = || ApiError::new(StatusCode::BAD_REQUEST, "targetType_targetId_kind_required");
    let input: CreateShare = serde_json::from_slice(&body).map_err(|_| missing())?;
    if input.target_type.is_empty() || input.target_id.is_empty() || input.kind.is_empty() {
        return Err(missing());
    }
    if !matches!(input.target_type.as_str(), "document" | "folder")
        || !matches!(input.kind.as_str(), "temp_link" | "tailscale_friend")
    {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_share_type"));
    }
    let result = tokio::task::spawn_blocking(move || {
        let secret = if let Some(password) = input.password.as_deref().filter(|p| !p.trim().is_empty()) {
            let salt = random_hex::<16>();
            let hash = password_hash(password, &salt)?;
            Some((salt, hash))
        } else {
            None
        };
        let public = input.kind == "temp_link";
        let token = public.then(random_hex::<16>);
        let now = Utc::now();
        let hours = input.expires_in_hours.unwrap_or(if public { 72. } else { 0. });
        let expires = if hours > 0. {
            let millis = (hours * 3_600_000.).trunc() as i64;
            let delta = TimeDelta::try_milliseconds(millis)
                .and_then(|duration| now.checked_add_signed(duration))
                .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "invalid_share_expiry"))?;
            Some(delta.to_rfc3339_opts(SecondsFormat::Millis, true))
        } else {
            None
        };

        app.db.write_sync(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let target_exists = match input.target_type.as_str() {
                "document" => tx.query_row("SELECT EXISTS(SELECT 1 FROM documents WHERE id=?1)", [&input.target_id], |row| row.get::<_, bool>(0))?,
                _ => tx.query_row("SELECT EXISTS(SELECT 1 FROM folders WHERE id=?1)", [&input.target_id], |row| row.get::<_, bool>(0))?,
            };
            if !target_exists {
                let code = if input.target_type == "document" { "document_not_found" } else { "folder_not_found" };
                return Ok(Err(ApiError::not_found(code)));
            }
            let id = format!("shr_{}", random_hex::<10>());
            let permission = if input.permission.as_deref() == Some("edit") { "edit" } else { "read" };
            let salt = secret.as_ref().map(|(salt, _)| salt);
            let hash = secret.as_ref().map(|(_, hash)| hash);
            tx.execute(
                "INSERT INTO shares(id,target_type,target_id,kind,permission,friend_label,friend_device_id,
                 token_hash,password_salt,password_hash,expires_at,max_downloads,created_by_device,created_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
                params![
                    id,input.target_type,input.target_id,input.kind,permission,clean(input.friend_label.as_deref()),
                    clean(input.friend_device_id.as_deref()), token,salt,hash,expires,input.max_downloads,device.id,
                    now.to_rfc3339_opts(SecondsFormat::Millis,true),
                ],
            )?;
            let created = stored_share(&tx, &id)?.ok_or(StorageError::Inconsistent)?;
            tx.commit()?;
            let mut response = json!({"share": created});
            if let Some(token) = token {
                response["shareToken"] = json!(token);
                response["publicPath"] = json!(format!("/v1/public/share/{id}"));
            }
            Ok(Ok(response))
        }).map_err(ApiError::from)?
    }).await.map_err(ApiError::internal)??;
    Ok((StatusCode::CREATED, ApiJson(result)))
}

async fn revoke_share(
    State(app): State<App>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    require_owner(&app, &headers).await?;
    let removed = tokio::task::spawn_blocking(move || {
        app.db.write_sync(|conn| {
            Ok(conn.execute(
                "UPDATE shares SET revoked_at=?1 WHERE id=?2 AND revoked_at IS NULL",
                params![iso_now(), id],
            )? > 0)
        })
    })
    .await
    .map_err(ApiError::internal)??;
    if !removed {
        return Err(ApiError::not_found("share_not_found"));
    }
    Ok(ApiJson(json!({"ok":true})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PublicQuery {
    password: Option<String>,
    document_id: Option<String>,
    download: Option<String>,
}

async fn public_share(
    State(app): State<App>,
    Path(id): Path<String>,
    Query(query): Query<PublicQuery>,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    let password = share_password(&headers, query.password);
    let shared = validate_password(&app, &id, password).await?;
    let data = app
        .db
        .read(move |conn| public_metadata(conn, shared))
        .await??;
    Ok(ApiJson(data))
}

fn public_metadata(conn: &Connection, share: Share) -> StoreResult<ApiResult<Value>> {
    if share.target_type == "document" {
        let Some(doc) =
            documents::document(conn, &share.target_id)?.filter(|doc| doc.trashed_at.is_none())
        else {
            return Ok(Err(ApiError::not_found("document_not_found")));
        };
        let content = format!("/v1/public/share/{}/content", share.id);
        return Ok(Ok(json!({
            "share":share,
            "document":{"id":doc.id,"name":doc.name,"mimeType":doc.mime_type,"sizeBytes":doc.size_bytes,
                "docType":doc.doc_type,"detectedDate":doc.detected_date,"summary":doc.summary,"tags":doc.tags},
            "contentPath":content,
        })));
    }
    let Some(folder) = crate::folders::by_id(conn, &share.target_id)? else {
        return Ok(Err(ApiError::not_found("folder_not_found")));
    };
    let scope = FriendScope {
        documents: HashSet::new(),
        folders: crate::auth::folder_tree(conn, &share.target_id)?,
        editable_documents: HashSet::new(),
        editable_folders: HashSet::new(),
    };
    let documents = documents::list_documents(conn, &DocumentFilter::default(), Some(&scope))?
        .into_iter()
        .map(|doc| {
            json!({"id":doc.id,"name":doc.name,"mimeType":doc.mime_type,
            "sizeBytes":doc.size_bytes,"docType":doc.doc_type})
        })
        .collect::<Vec<_>>();
    Ok(Ok(
        json!({"share":share,"folder":folder,"documents":documents}),
    ))
}

async fn public_download(
    State(app): State<App>,
    Path(id): Path<String>,
    Query(query): Query<PublicQuery>,
    method: Method,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let password = share_password(&headers, query.password);
    let granted = validate_password(&app, &id, password).await?;
    let download = query.download.as_deref() == Some("1");
    let raw_range = headers.get(header::RANGE).cloned();
    let blob = tokio::task::spawn_blocking(move || {
        app.db.write_sync(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let current = match access_current(&tx, &granted.id)? {
                Ok(share) => share,
                Err(error) => return Ok(Err(error)),
            };
            let blob = match share_blob(&tx, &current, query.document_id.as_deref())? {
                Ok(blob) => blob,
                Err(error) => return Ok(Err(error)),
            };
            if method != Method::HEAD && range_is_valid(raw_range.as_ref(), blob.size) {
                tx.execute(
                    "UPDATE shares SET download_count=download_count+1 WHERE id=?1",
                    [&current.id],
                )?;
            }
            tx.commit()?;
            Ok(Ok(blob))
        })
    })
    .await
    .map_err(ApiError::internal)???;
    serve_blob(blob, &headers, download).await
}

fn share_blob(
    conn: &Connection,
    share: &Share,
    requested: Option<&str>,
) -> StoreResult<ApiResult<VersionBlob>> {
    let id = if share.target_type == "folder" {
        let Some(id) = requested.filter(|id| !id.is_empty()) else {
            return Ok(Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "documentId_required_for_folder_share",
            )));
        };
        let folder = documents::document(conn, id)?.and_then(|doc| doc.folder_id);
        let tree = crate::auth::folder_tree(conn, &share.target_id)?;
        if !folder.is_some_and(|folder| tree.contains(&folder)) {
            return Ok(Err(ApiError::not_found("document_not_in_folder")));
        }
        id
    } else {
        share.target_id.as_str()
    };
    if documents::document(conn, id)?.is_none_or(|doc| doc.trashed_at.is_some()) {
        return Ok(Err(ApiError::not_found("document_not_found")));
    }
    Ok(documents::version_blob(conn, id, None)?
        .ok_or_else(|| ApiError::not_found("blob_not_found")))
}

async fn validate_password(app: &App, id: &str, password: Option<String>) -> ApiResult<Share> {
    let id = id.to_owned();
    app.db
        .read(move |conn| {
            let share = match access_current(conn, &id)? {
                Ok(share) => share,
                Err(error) => return Ok(Err(error)),
            };
            if let (Some(salt), Some(hash)) = (
                clean(share.password_salt.as_deref()),
                clean(share.password_hash.as_deref()),
            ) {
                let Some(password) = password.as_deref().filter(|value| !value.is_empty()) else {
                    return Ok(Err(public_error(
                        StatusCode::UNAUTHORIZED,
                        "password_required",
                        true,
                    )));
                };
                let actual = match password_hash(password, salt) {
                    Ok(actual) => actual,
                    Err(error) => return Ok(Err(error)),
                };
                if !bool::from(actual.as_bytes().ct_eq(hash.as_bytes())) {
                    return Ok(Err(public_error(
                        StatusCode::FORBIDDEN,
                        "invalid_password",
                        true,
                    )));
                }
            }
            Ok(Ok(share))
        })
        .await?
}

fn access_current(conn: &Connection, id: &str) -> StoreResult<ApiResult<Share>> {
    let Some(share) = stored_share(conn, id)?.filter(|entry| entry.kind == "temp_link") else {
        return Ok(Err(public_error(
            StatusCode::NOT_FOUND,
            "share_not_found",
            false,
        )));
    };
    if share.revoked_at.is_some() {
        return Ok(Err(public_error(StatusCode::GONE, "share_revoked", false)));
    }
    let expired = share
        .expires_at
        .as_deref()
        .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
        .is_some_and(|expiry| expiry < Utc::now());
    if expired {
        return Ok(Err(public_error(StatusCode::GONE, "share_expired", false)));
    }
    if share
        .max_downloads
        .is_some_and(|max| share.download_count as f64 >= max)
    {
        return Ok(Err(public_error(
            StatusCode::GONE,
            "download_limit_reached",
            false,
        )));
    }
    Ok(Ok(share))
}

fn password_hash(password: &str, salt: &str) -> ApiResult<String> {
    let p = Params::new(14, 8, 1, 32).map_err(ApiError::internal)?;
    let mut out = [0u8; 32];
    scrypt(password.as_bytes(), salt.as_bytes(), &p, &mut out).map_err(ApiError::internal)?;
    Ok(hex::encode(out))
}

fn public_error(status: StatusCode, code: &str, password: bool) -> ApiError {
    ApiError::new(status, code).with_password_required(password)
}

fn share_password(headers: &HeaderMap, query: Option<String>) -> Option<String> {
    headers
        .get("x-share-password")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
        .or(query)
}

fn clean(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|value| !value.is_empty())
}

async fn require_owner(app: &App, headers: &HeaderMap) -> ApiResult<Device> {
    let device = require_device(app, headers).await?;
    if !device.is_owner() {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "owner_required"));
    }
    Ok(device)
}
