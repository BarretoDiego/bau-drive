use crate::redundancy::Config as RedundancySettings;
use std::{
    fs::{self, File, OpenOptions},
    io::{Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

use axum::http::StatusCode;
use chrono::{DateTime, SecondsFormat, TimeDelta, Utc};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;
use serde_json::{Value, json};

use crate::{
    auth::Device,
    blobs::{StagedBlob, find_blob, publish_blob, stage_blob},
    db::{Database, StorageError, StoreResult},
    document_write::{DocumentWrite, SavedDocument, can_upload, save_version},
    http::{ApiError, ApiResult},
};

const CHUNK_SIZE: u64 = 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UploadSession {
    id: String,
    folder_id: Option<String>,
    document_id: Option<String>,
    file_name: String,
    mime_type: String,
    total_size: u64,
    expected_sha256: Option<String>,
    chunk_size: u64,
    received_bytes: u64,
    status: String,
    created_at: String,
    expires_at: String,
    instant_dedup_available: bool,
    #[serde(skip)]
    temp_path: PathBuf,
    #[serde(skip)]
    change_note: String,
    #[serde(skip)]
    device: Option<String>,
}

pub(crate) struct SessionInput {
    pub(crate) write: DocumentWrite,
    pub(crate) total: u64,
    pub(crate) expected: Option<String>,
}

pub(crate) fn add_session(
    db: &Database,
    directory: &Path,
    device: &Device,
    input: SessionInput,
) -> StoreResult<ApiResult<UploadSession>> {
    db.write_sync(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !can_upload(&tx, device, &input.write)? {
            return Ok(Err(ApiError::new(StatusCode::FORBIDDEN, "forbidden_write")));
        }
        fs::create_dir_all(directory)?;
        let id = format!("upl_{}", hex::encode(rand::random::<[u8; 10]>()));
        let path = directory.join(format!("{id}.part"));
        File::create_new(&path)?;
        let now = Utc::now();
        let created_at = now.to_rfc3339_opts(SecondsFormat::Millis, true);
        let expiry = (now + TimeDelta::hours(6)).to_rfc3339_opts(SecondsFormat::Millis, true);
        let write = input.write;
        let inserted = tx.execute(
            "INSERT INTO upload_sessions(id,folder_id,document_id,file_name,mime_type,total_size,expected_sha256,
             chunk_size,change_note,created_by_device,temp_path,created_at,expires_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            params![
                id, write.folder_id, write.document_id, write.file_name, write.mime,
                input.total, input.expected, CHUNK_SIZE, write.change_note.unwrap_or_default(),
                device.id, path.to_string_lossy(), created_at, expiry,
            ],
        );
        if let Err(error) = inserted {
            let _ = fs::remove_file(path);
            return Err(error.into());
        }
        let session = session(&tx, &id)?.ok_or(StorageError::Inconsistent)?;
        if let Err(error) = tx.commit() {
            let _ = fs::remove_file(path);
            return Err(error.into());
        }
        Ok(Ok(session))
    })
}

fn session(conn: &Connection, id: &str) -> StoreResult<Option<UploadSession>> {
    let mut result = conn
        .prepare_cached("SELECT * FROM upload_sessions WHERE id=?1")?
        .query_row([id], |row| {
            Ok(UploadSession {
                id: row.get("id")?,
                folder_id: row.get("folder_id")?,
                document_id: row.get("document_id")?,
                file_name: row.get("file_name")?,
                mime_type: row.get("mime_type")?,
                total_size: row.get("total_size")?,
                expected_sha256: row.get("expected_sha256")?,
                chunk_size: row.get("chunk_size")?,
                received_bytes: row.get("received_bytes")?,
                status: row.get("status")?,
                created_at: row.get("created_at")?,
                expires_at: row.get("expires_at")?,
                instant_dedup_available: false,
                temp_path: PathBuf::from(row.get::<_, String>("temp_path")?),
                change_note: row.get("change_note")?,
                device: row.get("created_by_device")?,
            })
        })
        .optional()?;
    if let Some(ref mut entry) = result
        && let Some(digest) = entry.expected_sha256.as_deref()
    {
        entry.instant_dedup_available =
            find_blob(conn, digest)?.is_some_and(|blob| blob.path.is_file());
    }
    Ok(result)
}

fn to_write(session: &UploadSession, tags: Vec<String>) -> DocumentWrite {
    let change_note = (!session.change_note.is_empty()).then(|| session.change_note.clone());
    DocumentWrite {
        file_name: session.file_name.clone(),
        mime: session.mime_type.clone(),
        folder_id: session.folder_id.clone(),
        document_id: session.document_id.clone(),
        change_note,
        tags,
    }
}

pub(crate) fn authorized_session(
    conn: &Connection,
    device: &Device,
    id: &str,
) -> StoreResult<ApiResult<UploadSession>> {
    let Some(session) =
        session(conn, id)?.filter(|entry| entry.device.as_deref() == Some(&device.id))
    else {
        return Ok(Err(ApiError::not_found("upload_session_not_found")));
    };
    if !can_upload(conn, device, &to_write(&session, vec![]))? {
        return Ok(Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "upload_scope_revoked",
        )));
    }
    let expired =
        DateTime::parse_from_rfc3339(&session.expires_at).is_ok_and(|expiry| expiry < Utc::now());
    if expired {
        return Ok(Err(ApiError::new(
            StatusCode::GONE,
            "upload_session_expired",
        )));
    }
    Ok(Ok(session))
}

pub(crate) fn inspect_session(entry: UploadSession) -> Value {
    let mut data = json!(entry);
    data["changeNote"] = json!(entry.change_note);
    data["createdByDevice"] = json!(entry.device);
    data
}

pub(crate) fn append_chunk(
    db: &Database,
    device: &Device,
    id: &str,
    offset: u64,
    chunk: &[u8],
) -> StoreResult<ApiResult<(u64, u64)>> {
    db.write_sync(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let session = match authorized_session(&tx, device, id)?.and_then(require_open) {
            Ok(session) => session,
            Err(error) => return Ok(Err(error)),
        };
        if offset != session.received_bytes {
            let message = format!(
                "offset_mismatch: expected {}, got {offset}",
                session.received_bytes
            );
            return Ok(Err(ApiError::new(StatusCode::CONFLICT, message)));
        }
        let next = offset.saturating_add(chunk.len() as u64);
        if next > session.total_size {
            return Ok(Err(ApiError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "chunk_exceeds_total_size",
            )));
        }
        let mut temporary = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&session.temp_path)?;
        if temporary.metadata()?.len() < offset {
            return Ok(Err(ApiError::new(
                StatusCode::CONFLICT,
                "upload_data_missing",
            )));
        }
        temporary.set_len(offset)?;
        temporary.seek(SeekFrom::Start(offset))?;
        temporary.write_all(chunk)?;
        temporary.sync_data()?;
        tx.execute(
            "UPDATE upload_sessions SET received_bytes=?1 WHERE id=?2",
            params![next, id],
        )?;
        tx.commit()?;
        Ok(Ok((next, session.total_size - next)))
    })
}

pub(crate) fn complete_session(
    db: &Database,
    directory: &Path,
    device: &Device,
    id: &str,
    tags: Vec<String>,
    settings: &RedundancySettings,
) -> StoreResult<ApiResult<SavedDocument>> {
    let initial = match db
        .write_sync(|conn| authorized_session(conn, device, id))?
        .and_then(require_open)
    {
        Ok(session) => session,
        Err(error) => return Ok(Err(error)),
    };
    let instant = initial.received_bytes == 0 && initial.instant_dedup_available;
    let staged = if instant {
        None
    } else {
        if initial.received_bytes != initial.total_size {
            let message = format!(
                "incomplete_upload: received {}/{} bytes",
                initial.received_bytes, initial.total_size
            );
            return Ok(Err(ApiError::new(StatusCode::BAD_REQUEST, message)));
        }
        let file = File::open(&initial.temp_path)?;
        if file.metadata()?.len() != initial.total_size {
            return Ok(Err(ApiError::new(
                StatusCode::CONFLICT,
                "upload_data_missing",
            )));
        }
        match stage_blob(directory, file, initial.expected_sha256.as_deref()) {
            Ok(source) => Some(source),
            Err(StorageError::DigestMismatch) => {
                return Ok(Err(ApiError::new(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "sha256_mismatch",
                )));
            }
            Err(error) => return Err(error),
        }
    };

    let result = complete_staged(db, directory, device, id, tags, settings, staged)?;
    if result.is_ok() {
        let _ = fs::remove_file(initial.temp_path);
    }
    Ok(result)
}

fn complete_staged(
    db: &Database,
    directory: &Path,
    device: &Device,
    id: &str,
    tags: Vec<String>,
    settings: &RedundancySettings,
    staged: Option<StagedBlob>,
) -> StoreResult<ApiResult<SavedDocument>> {
    db.write_sync(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let session = match authorized_session(&tx, device, id)?.and_then(require_open) {
            Ok(session) => session,
            Err(error) => return Ok(Err(error)),
        };
        let blob = if let Some(staged) = staged {
            publish_blob(&tx, directory, staged, &session.mime_type)?
        } else {
            if session.received_bytes != 0 {
                return Ok(Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "upload_changed_retry",
                )));
            }
            let Some(digest) = session.expected_sha256.as_deref() else {
                return Err(StorageError::Inconsistent);
            };
            let latest = find_blob(&tx, digest)?.filter(|blob| blob.path.is_file());
            let Some(mut blob) = latest else {
                return Ok(Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "upload_data_missing",
                )));
            };
            if blob.size != session.total_size {
                return Ok(Err(ApiError::new(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "size_mismatch",
                )));
            }
            blob.deduplicated = true;
            blob
        };
        let result = save_version(
            &tx,
            Some(&device.id),
            to_write(&session, tags),
            blob,
            Some(settings),
        )?;
        tx.execute(
            "UPDATE upload_sessions SET status='completed' WHERE id=?1",
            [id],
        )?;
        tx.commit()?;
        Ok(Ok(result))
    })
}

fn require_open(session: UploadSession) -> ApiResult<UploadSession> {
    if session.status != "open" {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            format!("upload_session_{}", session.status),
        ));
    }
    Ok(session)
}

#[cfg(test)]
mod tests {
    use axum::response::IntoResponse;

    use super::*;
    use crate::{document_write::write_document, redundancy::Redundancy};

    #[test]
    fn instant_completion_rechecks_a_concurrently_advanced_session() {
        let data = tempfile::tempdir().unwrap();
        let db = Database::open(data.path()).unwrap();
        let directory = data.path().join("blobs");
        let owner = Device {
            id: "fixture-owner".to_owned(),
            role: "owner".to_owned(),
            name: String::new(),
            platform: String::new(),
            token_hash: String::new(),
            friend_label: None,
            created_at: String::new(),
            last_seen_at: String::new(),
        };
        let config = Redundancy::from_environment().config().unwrap();
        let contents = b"abcdef";
        let file = |name: &str| DocumentWrite {
            file_name: name.to_owned(),
            mime: "application/octet-stream".to_owned(),
            folder_id: None,
            document_id: None,
            change_note: None,
            tags: Vec::new(),
        };
        let staged = stage_blob(&directory, contents.as_slice(), None).unwrap();
        let seeded = write_document(&db, &directory, &owner, file("first.bin"), staged, &config)
            .unwrap()
            .unwrap();
        let session = add_session(
            &db,
            &data.path().join("uploads"),
            &owner,
            SessionInput {
                write: file("second.bin"),
                total: contents.len() as u64,
                expected: Some(seeded.version.sha256),
            },
        )
        .unwrap()
        .unwrap();
        assert!(session.instant_dedup_available);
        assert_eq!(session.received_bytes, 0);

        append_chunk(&db, &owner, &session.id, 0, b"abc")
            .unwrap()
            .unwrap();
        let result =
            complete_staged(&db, &directory, &owner, &session.id, vec![], &config, None).unwrap();
        let Err(failure) = result else {
            panic!("dedup committed over received upload data")
        };
        assert_eq!(failure.into_response().status(), StatusCode::CONFLICT);
        assert!(session.temp_path.is_file());
        assert_eq!(fs::read(&session.temp_path).unwrap(), b"abc");

        append_chunk(&db, &owner, &session.id, 3, b"def")
            .unwrap()
            .unwrap();
        assert!(
            complete_session(&db, &directory, &owner, &session.id, vec![], &config)
                .unwrap()
                .is_ok()
        );
        assert!(!session.temp_path.exists());
    }
}
