use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    auth::friend_scope,
    db::{StorageError, StoreResult, iso_now},
    document_write::id_for,
    http::{ApiError, ApiJson, ApiResult, App, require_device},
};

const SELECT_FOLDER: &str = "SELECT f.id,f.parent_id,f.name,f.path,f.created_at,f.updated_at,f.trashed_at,
    (SELECT COUNT(*) FROM documents d WHERE d.folder_id=f.id AND d.trashed_at IS NULL) FROM folders f";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Folder {
    id: String,
    parent_id: Option<String>,
    name: String,
    path: String,
    created_at: String,
    updated_at: String,
    trashed_at: Option<String>,
    document_count: u64,
}

fn folder_row(row: &Row<'_>) -> rusqlite::Result<Folder> {
    Ok(Folder {
        id: row.get(0)?,
        parent_id: row.get(1)?,
        name: row.get(2)?,
        path: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
        trashed_at: row.get(6)?,
        document_count: row.get(7)?,
    })
}

pub(crate) async fn list_folders(
    State(app): State<App>,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    let device = require_device(&app, &headers).await?;
    let folders = app
        .db
        .read(move |conn| {
            let scope = friend_scope(conn, &device)?;
            let mut stmt = conn.prepare_cached(&format!(
                "{SELECT_FOLDER} WHERE f.trashed_at IS NULL ORDER BY f.path ASC"
            ))?;
            let mut folders = vec![];
            for row in stmt.query_map([], folder_row)? {
                let folder = row?;
                if scope
                    .as_ref()
                    .is_none_or(|scope| scope.folders.contains(&folder.id))
                {
                    folders.push(folder);
                }
            }
            Ok(folders)
        })
        .await?;
    Ok(ApiJson(json!({"folders": folders})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateFolder {
    name: Option<String>,
    parent_id: Option<String>,
}

pub(crate) async fn create_folder(
    State(app): State<App>,
    headers: HeaderMap,
    payload: axum::body::Bytes,
) -> ApiResult<impl IntoResponse> {
    let device = require_device(&app, &headers).await?;
    let input: CreateFolder = serde_json::from_slice(&payload)
        .map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "folder_name_required"))?;
    let name = sanitized_name(input.name.as_deref().unwrap_or_default());
    if name.is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "folder_name_required",
        ));
    }

    let folder = tokio::task::spawn_blocking(move || {
        app.db.write_sync(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let scope = friend_scope(&tx, &device)?;
            if scope.is_some_and(|scope| {
                !input
                    .parent_id
                    .as_ref()
                    .is_some_and(|id| scope.editable_folders.contains(id))
            }) {
                return Ok(Err(ApiError::new(
                    StatusCode::FORBIDDEN,
                    "forbidden_for_friend",
                )));
            }
            let parent = match input.parent_id.as_ref() {
                Some(id) => {
                    let path = tx
                        .query_row(
                            "SELECT path FROM folders WHERE id=?1 AND trashed_at IS NULL",
                            [id],
                            |row| row.get::<_, String>(0),
                        )
                        .optional()?;
                    let Some(path) = path else {
                        return Ok(Err(ApiError::new(
                            StatusCode::BAD_REQUEST,
                            "Pasta pai não encontrada",
                        )));
                    };
                    path
                }
                None => String::new(),
            };
            let path = format!("{parent}/{name}");
            let now = iso_now();
            tx.execute(
                "INSERT INTO folders(id,parent_id,name,path,owner_device_id,created_at,updated_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?6) ON CONFLICT(path) DO NOTHING",
                params![id_for("fld"), input.parent_id, name, path, device.id, now],
            )?;
            let saved = by_path(&tx, &path)?.ok_or(StorageError::Inconsistent)?;
            tx.commit()?;
            Ok(Ok(saved))
        })
    })
    .await
    .map_err(ApiError::internal)???;
    Ok((StatusCode::CREATED, ApiJson(json!({"folder": folder}))))
}

fn by_path(conn: &Connection, target: &str) -> StoreResult<Option<Folder>> {
    let mut stmt = conn.prepare_cached(&format!("{SELECT_FOLDER} WHERE f.path=?1"))?;
    Ok(stmt.query_row([target], folder_row).optional()?)
}

fn sanitized_name(name: &str) -> String {
    let mut clean = String::new();
    let mut in_separator = false;
    for ch in name.trim().chars() {
        if matches!(ch, '/' | '\\') {
            if !in_separator {
                clean.push('-');
            }
            in_separator = true;
        } else {
            clean.push(ch);
            in_separator = false;
        }
    }
    clean
}

pub(crate) fn by_id(conn: &Connection, id: &str) -> StoreResult<Option<Folder>> {
    let mut stmt = conn.prepare_cached(&format!("{SELECT_FOLDER} WHERE f.id=?1"))?;
    Ok(stmt.query_row([id], folder_row).optional()?)
}
