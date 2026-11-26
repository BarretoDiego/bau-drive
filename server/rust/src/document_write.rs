use std::path::Path;

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;

use crate::{
    auth::{Device, friend_scope},
    blobs::{Blob, StagedBlob, publish_blob},
    db::{Database, StorageError, StoreResult, iso_now},
    documents::{self, Document, Version},
};

#[derive(Clone)]
pub(crate) struct RedundancySettings {
    adapter: &'static str,
    encrypted: bool,
    dry_run: bool,
}

impl RedundancySettings {
    pub(crate) fn from_environment() -> Self {
        let adapter = match std::env::var("ARQUIVOTECA_REDUNDANCY_ADAPTER") {
            Ok(raw) if raw.eq_ignore_ascii_case("rclone") => "rclone",
            _ => "dry_run",
        };
        Self {
            adapter,
            encrypted: environment_flag("ARQUIVOTECA_REDUNDANCY_ENCRYPTED"),
            dry_run: environment_flag("ARQUIVOTECA_REDUNDANCY_DRY_RUN"),
        }
    }
}

fn environment_flag(name: &str) -> bool {
    match std::env::var(name) {
        Ok(value) if !value.is_empty() => matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        ),
        _ => true,
    }
}

pub(crate) struct DocumentWrite {
    pub(crate) file_name: String,
    pub(crate) mime: String,
    pub(crate) folder_id: Option<String>,
    pub(crate) document_id: Option<String>,
    pub(crate) change_note: Option<String>,
    pub(crate) tags: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedDocument {
    pub(crate) document: Document,
    pub(crate) version: Version,
    deduplicated: bool,
    is_new_version: bool,
    pub(crate) ocr_job_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    redundancy_job_id: Option<String>,
}

pub(crate) fn write_document(
    db: &Database,
    directory: &Path,
    device: &Device,
    write: DocumentWrite,
    staged: StagedBlob,
    settings: &RedundancySettings,
) -> StoreResult<Option<SavedDocument>> {
    db.write_sync(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !can_upload(&tx, device, &write)? {
            return Ok(None);
        }
        let blob = publish_blob(&tx, directory, staged, &write.mime)?;
        let result = save_version(&tx, device, write, blob, Some(settings))?;
        tx.commit()?;
        Ok(Some(result))
    })
}

pub(crate) fn save_version(
    conn: &Connection,
    device: &Device,
    write: DocumentWrite,
    blob: Blob,
    settings: Option<&RedundancySettings>,
) -> StoreResult<SavedDocument> {
    let now = iso_now();
    let existing: Option<(String, u64)> = if let Some(id) = write.document_id.as_ref() {
        conn.query_row(
            "SELECT id,current_version FROM documents WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
    } else {
        conn.query_row(
            "SELECT id,current_version FROM documents
             WHERE name=?1 AND COALESCE(folder_id,'')=COALESCE(?2,'') AND trashed_at IS NULL",
            params![write.file_name, write.folder_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
    };

    let is_new_version = existing.is_some();
    let (id, version) = if let Some((id, current)) = existing {
        let next = current.checked_add(1).ok_or(StorageError::Inconsistent)?;
        conn.execute(
            "UPDATE documents SET mime_type=?1,size_bytes=?2,current_version=?3,current_sha256=?4,
             ocr_status='queued',ocr_error=NULL,updated_at=?5,trashed_at=NULL WHERE id=?6",
            params![write.mime, blob.size, next, blob.digest, now, id],
        )?;
        (id, next)
    } else {
        let id = id_for("doc");
        conn.execute(
            "INSERT INTO documents(id,folder_id,name,mime_type,size_bytes,current_sha256,created_by_device,created_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8)",
            params![id, write.folder_id, write.file_name, write.mime, blob.size, blob.digest, device.id, now],
        )?;
        (id, 1)
    };
    let note = write.change_note.unwrap_or_else(|| {
        if is_new_version {
            format!("Versão {version}")
        } else {
            "Upload inicial".to_owned()
        }
    });
    conn.execute(
        "INSERT INTO document_versions(id,document_id,version_number,sha256,size_bytes,mime_type,change_note,created_by_device,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![id_for("ver"), id, version, blob.digest, blob.size, write.mime, note, device.id, now],
    )?;
    conn.execute(
        "UPDATE blobs SET ref_count=ref_count+1 WHERE sha256=?1",
        [&blob.digest],
    )?;
    add_manual_tags(conn, &id, &write.tags, &now)?;
    reindex_document(conn, &id)?;

    let document = documents::document(conn, &id)?.ok_or(StorageError::Inconsistent)?;
    let saved_version =
        documents::version(conn, &id, version)?.ok_or(StorageError::Inconsistent)?;
    let ocr_job_id = enqueue_ocr(conn, &id, version, &blob.digest, &write.mime)?;
    let redundancy_job_id = settings
        .map(|config| enqueue_redundancy(conn, &id, &blob, config))
        .transpose()?;
    Ok(SavedDocument {
        document,
        version: saved_version,
        deduplicated: blob.deduplicated,
        is_new_version,
        ocr_job_id,
        redundancy_job_id,
    })
}

pub(crate) fn enqueue_ocr(
    conn: &Connection,
    id: &str,
    version: u64,
    digest: &str,
    mime: &str,
) -> StoreResult<String> {
    let job = id_for("ocr");
    conn.execute(
        "INSERT INTO ocr_jobs(id,document_id,version_number,sha256,mime_type,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?6)",
        params![job, id, version, digest, mime, iso_now()],
    )?;
    Ok(job)
}

fn enqueue_redundancy(
    conn: &Connection,
    id: &str,
    blob: &Blob,
    settings: &RedundancySettings,
) -> StoreResult<String> {
    let now = iso_now();
    let suffix = if settings.encrypted { ".enc" } else { "" };
    let remote = format!(
        "blobs/{}/{}/{}{suffix}",
        &blob.digest[..2],
        &blob.digest[2..4],
        blob.digest
    );
    conn.execute(
        "INSERT OR IGNORE INTO redundancy_jobs(id,sha256,document_id,adapter,remote_path,encrypted,dry_run,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8)",
        params![id_for("red"), blob.digest, id, settings.adapter, remote, settings.encrypted, settings.dry_run, now],
    )?;
    let redundancy_job_id = conn.query_row(
        "SELECT id FROM redundancy_jobs WHERE sha256=?1 AND adapter=?2 AND remote_path=?3",
        params![blob.digest, settings.adapter, remote],
        |row| row.get(0),
    )?;
    Ok(redundancy_job_id)
}

pub(crate) fn can_upload(
    conn: &Connection,
    device: &Device,
    write: &DocumentWrite,
) -> StoreResult<bool> {
    if let Some(folder) = write.folder_id.as_ref() {
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM folders WHERE id=?1)",
            [folder],
            |row| row.get(0),
        )?;
        if !exists {
            return Ok(false);
        }
    }
    let scope = friend_scope(conn, device)?;
    if let Some(id) = write.document_id.as_ref() {
        let existing = conn
            .query_row(
                "SELECT folder_id,trashed_at FROM documents WHERE id=?1",
                [id],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                    ))
                },
            )
            .optional()?;
        return Ok(existing.is_some_and(|(folder, trashed)| {
            trashed.is_none()
                && scope.is_none_or(|scope| {
                    scope.editable_documents.contains(id)
                        || folder.is_some_and(|folder| scope.editable_folders.contains(&folder))
                })
        }));
    }
    Ok(scope.is_none_or(|scope| {
        write
            .folder_id
            .as_ref()
            .is_some_and(|id| scope.editable_folders.contains(id))
    }))
}

pub(crate) fn add_manual_tags(
    conn: &Connection,
    id: &str,
    names: &[String],
    now: &str,
) -> StoreResult<()> {
    add_tags(conn, id, names, now, "manual")
}

pub(crate) fn add_tags(
    conn: &Connection,
    id: &str,
    names: &[String],
    now: &str,
    source: &str,
) -> StoreResult<()> {
    const PALETTE: [&str; 6] = [
        "#2563eb", "#059669", "#d97706", "#7c3aed", "#dc2626", "#0891b2",
    ];
    for name in names {
        let lower = name.trim().to_lowercase();
        let name = lower.strip_prefix('#').unwrap_or(&lower);
        let normalized: String = name
            .split_whitespace()
            .collect::<Vec<_>>()
            .join("-")
            .chars()
            .take(40)
            .collect();
        let Some(first) = normalized.encode_utf16().next() else {
            continue;
        };
        let color = PALETTE[usize::from(first) % PALETTE.len()];
        let tag = format!("tag_{}", hex::encode(rand::random::<[u8; 6]>()));
        conn.execute(
            "INSERT OR IGNORE INTO tags(id,name,color,created_at,auto_suggested) VALUES (?1,?2,?3,?4,?5)",
            params![tag, normalized, color, now, source == "auto"],
        )?;
        conn.execute(
            "INSERT OR IGNORE INTO document_tags(document_id,tag_id,source) SELECT ?1,id,?3 FROM tags WHERE name=?2",
            params![id, normalized, source],
        )?;
    }
    Ok(())
}

pub(crate) fn reindex_document(conn: &Connection, id: &str) -> StoreResult<()> {
    conn.execute("DELETE FROM documents_fts WHERE document_id=?1", [id])?;
    conn.execute(
        "INSERT INTO documents_fts(document_id,name,doc_type,tags,ocr_text)
         SELECT d.id,d.name,d.doc_type,
           COALESCE((SELECT group_concat(t.name,' ') FROM tags t JOIN document_tags dt ON t.id=dt.tag_id WHERE dt.document_id=d.id),''),
           d.ocr_text
         FROM documents d WHERE d.id=?1 AND d.trashed_at IS NULL",
        [id],
    )?;
    Ok(())
}

pub(crate) fn id_for(prefix: &str) -> String {
    format!("{prefix}_{}", hex::encode(rand::random::<[u8; 8]>()))
}
