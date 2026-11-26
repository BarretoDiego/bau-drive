use std::path::PathBuf;

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};

use crate::{
    auth::{Device, friend_scope},
    blobs::find_blob,
    db::{StorageError, StoreResult, iso_now},
    document_write::{DocumentWrite, add_manual_tags, enqueue_ocr, reindex_document, save_version},
    documents::{self, Document},
    http::{ApiError, ApiJson, ApiResult, App, require_device},
};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DocumentPatch {
    name: Option<String>,
    #[serde(default, deserialize_with = "nullable")]
    folder_id: Option<Option<String>>,
    offline_pinned: Option<bool>,
    doc_type: Option<String>,
    #[serde(default)]
    add_tags: Vec<String>,
    #[serde(default)]
    remove_tags: Vec<String>,
}

fn nullable<'de, D>(input: D) -> Result<Option<Option<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    Option::<String>::deserialize(input).map(Some)
}

pub(crate) async fn patch_document(
    State(app): State<App>,
    Path(id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> ApiResult<ApiJson<Value>> {
    let device = require_device(&app, &headers).await?;
    let patch: DocumentPatch = if bytes.is_empty() {
        DocumentPatch::default()
    } else {
        serde_json::from_slice(&bytes)
            .map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "invalid_input"))?
    };
    let result = write(&app, move |conn| {
        let doc = match editable_document(conn, &device, &id)? {
            Ok(doc) => doc,
            Err(error) => return Ok(Err(error)),
        };
        if let Some(ref target) = patch.folder_id
            && target != &doc.folder_id
            && !can_move(conn, &device, target.as_deref())?
        {
            return Ok(Err(ApiError::new(StatusCode::FORBIDDEN, "forbidden_destination")));
        }
        let name = patch.name.as_deref().map(str::trim).filter(|name| !name.is_empty());
        let doc_type = patch.doc_type.as_deref().filter(|name| !name.is_empty());
        let now = iso_now();
        if name.is_some() || patch.folder_id.is_some() || doc_type.is_some() || patch.offline_pinned.is_some() {
            conn.execute(
                "UPDATE documents SET name=COALESCE(?1,name),
                 folder_id=CASE WHEN ?2 THEN ?3 ELSE folder_id END,
                 doc_type=COALESCE(?4,doc_type), offline_pinned=COALESCE(?5,offline_pinned), updated_at=?6
                 WHERE id=?7",
                params![name, patch.folder_id.is_some(), patch.folder_id.flatten(), doc_type, patch.offline_pinned, now, id],
            )?;
        }
        add_manual_tags(conn, &id, &patch.add_tags, &now)?;
        for tag in patch.remove_tags {
            let lower = tag.trim().to_lowercase();
            let name = lower.strip_prefix('#').unwrap_or(&lower);
            conn.execute(
                "DELETE FROM document_tags WHERE document_id=?1 AND tag_id IN (SELECT id FROM tags WHERE name=?2)",
                params![id, name],
            )?;
        }
        reindex_document(conn, &id)?;
        Ok(Ok(json!({"document": documents::document(conn, &id)?})))
    }).await?;
    Ok(ApiJson(result))
}

#[derive(Default, Deserialize)]
pub(crate) struct DeleteQuery {
    permanent: Option<String>,
}

pub(crate) async fn delete_document(
    State(app): State<App>,
    Path(id): Path<String>,
    Query(query): Query<DeleteQuery>,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    let device = require_device(&app, &headers).await?;
    let permanent = query.permanent.as_deref() == Some("1");
    let result = tokio::task::spawn_blocking(move || {
        app.db.write_sync(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if documents::document(&tx, &id)?.is_none() {
                return Ok(Err(ApiError::not_found("document_not_found")));
            }
            if !device.is_owner() {
                return Ok(Err(owner_required()));
            }
            if permanent {
                let paths = purge(&tx, &id)?;
                tx.commit()?;
                for file in paths {
                    let _ = std::fs::remove_file(file);
                }
                return Ok(Ok(json!({"ok": true, "purged": true})));
            }
            tx.execute(
                "UPDATE documents SET trashed_at=?1,updated_at=?1 WHERE id=?2 AND trashed_at IS NULL",
                params![iso_now(), id],
            )?;
            reindex_document(&tx, &id)?;
            let doc = documents::document(&tx, &id)?;
            tx.commit()?;
            Ok(Ok(json!({"ok": true, "document": doc})))
        })
    }).await.map_err(ApiError::internal)???;
    Ok(ApiJson(result))
}

fn purge(conn: &Connection, id: &str) -> StoreResult<Vec<PathBuf>> {
    let mut versions = conn.prepare_cached(
        "SELECT sha256,COUNT(*) FROM document_versions WHERE document_id=?1 GROUP BY sha256",
    )?;
    let digests = versions
        .query_map([id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, u64>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    conn.execute("DELETE FROM documents WHERE id=?1", [id])?;
    reindex_document(conn, id)?;
    let mut paths = Vec::with_capacity(digests.len());
    for (digest, count) in digests {
        conn.execute(
            "UPDATE blobs SET ref_count=MAX(0,ref_count-?1) WHERE sha256=?2",
            params![count, digest],
        )?;
        let path: Option<String> = conn.query_row(
            "DELETE FROM blobs WHERE sha256=?1 AND ref_count<=0
             AND NOT EXISTS(SELECT 1 FROM document_versions WHERE sha256=?1)
             AND NOT EXISTS(SELECT 1 FROM documents WHERE current_sha256=?1) RETURNING storage_path",
            [&digest],
            |row| row.get(0),
        ).optional()?;
        if let Some(path) = path {
            paths.push(PathBuf::from(path));
        }
    }
    Ok(paths)
}

pub(crate) async fn restore_document(
    State(app): State<App>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    let device = require_device(&app, &headers).await?;
    if !device.is_owner() {
        return Err(owner_required());
    }
    let result = write(&app, move |conn| {
        if conn.execute(
            "UPDATE documents SET trashed_at=NULL,updated_at=?1 WHERE id=?2",
            params![iso_now(), id],
        )? == 0
        {
            return Ok(Err(ApiError::not_found("document_not_found")));
        }
        reindex_document(conn, &id)?;
        Ok(Ok(json!({"document": documents::document(conn, &id)?})))
    })
    .await?;
    Ok(ApiJson(result))
}

pub(crate) async fn restore_version(
    State(app): State<App>,
    Path((id, version)): Path<(String, String)>,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    let device = require_device(&app, &headers).await?;
    let result = write(&app, move |conn| {
        let doc = match editable_document(conn, &device, &id)? {
            Ok(doc) => doc,
            Err(error) => return Ok(Err(error)),
        };
        let number = version
            .parse::<u64>()
            .ok()
            .filter(|num| *num <= i64::MAX as u64);
        let old = match number {
            Some(num) => documents::version(conn, &id, num)?,
            None => None,
        };
        let Some(old) = old else {
            let n = number.map_or_else(|| "NaN".to_owned(), |n| n.to_string());
            return Ok(Err(ApiError::not_found(format!(
                "Versão {n} não encontrada"
            ))));
        };
        let mut blob = find_blob(conn, &old.sha256)?.ok_or(StorageError::Inconsistent)?;
        blob.size = old.size_bytes;
        blob.deduplicated = true;
        let saved = save_version(
            conn,
            Some(&device.id),
            DocumentWrite {
                file_name: doc.name,
                mime: old.mime_type,
                folder_id: doc.folder_id,
                document_id: Some(id),
                change_note: Some(format!(
                    "Restaurado da versão v{}",
                    number.unwrap_or_default()
                )),
                tags: vec![],
            },
            blob,
            None,
        )?;
        Ok(Ok(json!({
            "document": saved.document, "version": saved.version, "ocrJobId": saved.ocr_job_id,
        })))
    })
    .await?;
    Ok(ApiJson(result))
}

pub(crate) async fn reprocess_ocr(
    State(app): State<App>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    let device = require_device(&app, &headers).await?;
    let result = write(&app, move |conn| {
        let doc = match editable_document(conn, &device, &id)? {
            Ok(doc) => doc,
            Err(error) => return Ok(Err(error)),
        };
        let job = enqueue_ocr(
            conn,
            &doc.id,
            doc.current_version,
            &doc.current_sha256,
            &doc.mime_type,
        )?;
        Ok(Ok(json!({"ok": true, "ocrJobId": job})))
    })
    .await?;
    Ok(ApiJson(result))
}

fn editable_document(
    conn: &Connection,
    device: &Device,
    id: &str,
) -> StoreResult<ApiResult<Document>> {
    let Some(doc) = documents::document(conn, id)? else {
        return Ok(Err(ApiError::not_found("document_not_found")));
    };
    if friend_scope(conn, device)?.is_some_and(|scope| {
        !scope.editable_documents.contains(id)
            && !doc
                .folder_id
                .as_ref()
                .is_some_and(|folder| scope.editable_folders.contains(folder))
    }) {
        return Ok(Err(ApiError::new(StatusCode::FORBIDDEN, "forbidden")));
    }
    Ok(Ok(doc))
}

fn can_move(conn: &Connection, device: &Device, destination: Option<&str>) -> StoreResult<bool> {
    if friend_scope(conn, device)?.is_some_and(|scope| {
        !destination.is_some_and(|folder| scope.editable_folders.contains(folder))
    }) {
        return Ok(false);
    }
    if let Some(folder) = destination {
        return Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM folders WHERE id=?1)",
            [folder],
            |row| row.get(0),
        )?);
    }
    Ok(true)
}

async fn write(
    app: &App,
    action: impl FnOnce(&Connection) -> StoreResult<ApiResult<Value>> + Send + 'static,
) -> ApiResult<Value> {
    let db = app.db.clone();
    tokio::task::spawn_blocking(move || {
        db.write_sync(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let result = action(&tx)?;
            if result.is_ok() {
                tx.commit()?;
            }
            Ok(result)
        })
    })
    .await
    .map_err(ApiError::internal)??
}

fn owner_required() -> ApiError {
    ApiError::new(StatusCode::FORBIDDEN, "owner_required")
}
