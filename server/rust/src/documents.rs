use std::path::PathBuf;

use rusqlite::{Connection, OptionalExtension, Row, params, params_from_iter};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{auth::FriendScope, db::StoreResult};

const SELECT_DOCUMENTS: &str = "SELECT d.*,
    COALESCE((SELECT r.status FROM redundancy_jobs r WHERE r.sha256=d.current_sha256
     ORDER BY r.updated_at DESC LIMIT 1),'pending') AS redundancy_status FROM documents d";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Document {
    pub(crate) id: String,
    pub(crate) folder_id: Option<String>,
    pub(crate) name: String,
    pub(crate) mime_type: String,
    pub(crate) size_bytes: u64,
    pub(crate) current_version: u64,
    pub(crate) current_sha256: String,
    pub(crate) doc_type: String,
    pub(crate) detected_date: Option<String>,
    extracted_entities: Value,
    ocr_status: String,
    ocr_engine: Option<String>,
    ocr_error: Option<String>,
    ocr_text: String,
    pub(crate) summary: String,
    offline_pinned: bool,
    created_by_device: Option<String>,
    created_at: String,
    updated_at: String,
    pub(crate) trashed_at: Option<String>,
    pub(crate) tags: Vec<DocumentTag>,
    redundancy_status: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct DocumentTag {
    name: String,
    color: String,
    source: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Version {
    id: String,
    document_id: String,
    version_number: u64,
    pub(crate) sha256: String,
    pub(crate) size_bytes: u64,
    pub(crate) mime_type: String,
    change_note: String,
    created_by_device: Option<String>,
    created_at: String,
}

#[derive(Debug)]
pub(crate) struct VersionBlob {
    pub(crate) digest: String,
    pub(crate) size: u64,
    pub(crate) mime: String,
    pub(crate) file_name: String,
    pub(crate) path: PathBuf,
}

fn document_row(row: &Row<'_>) -> rusqlite::Result<Document> {
    let entities: String = row.get("extracted_entities_json")?;
    Ok(Document {
        id: row.get("id")?,
        folder_id: row.get("folder_id")?,
        name: row.get("name")?,
        mime_type: row.get("mime_type")?,
        size_bytes: row.get("size_bytes")?,
        current_version: row.get("current_version")?,
        current_sha256: row.get("current_sha256")?,
        doc_type: row.get("doc_type")?,
        detected_date: row.get("detected_date")?,
        extracted_entities: serde_json::from_str(&entities).unwrap_or_else(|_| json!({})),
        ocr_status: row.get("ocr_status")?,
        ocr_engine: row.get("ocr_engine")?,
        ocr_error: row.get("ocr_error")?,
        ocr_text: row.get("ocr_text")?,
        summary: row.get("summary")?,
        offline_pinned: row.get("offline_pinned")?,
        created_by_device: row.get("created_by_device")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        trashed_at: row.get("trashed_at")?,
        tags: vec![],
        redundancy_status: row.get("redundancy_status")?,
    })
}

fn load_tags(db: &Connection, document: &mut Document) -> StoreResult<()> {
    let mut stmt = db.prepare_cached(
        "SELECT t.name,t.color,dt.source FROM document_tags dt JOIN tags t ON t.id=dt.tag_id
         WHERE dt.document_id=?1 ORDER BY t.name ASC",
    )?;
    document.tags = stmt
        .query_map([&document.id], |row| {
            Ok(DocumentTag {
                name: row.get(0)?,
                color: row.get(1)?,
                source: row.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(())
}

pub(crate) fn document(db: &Connection, id: &str) -> StoreResult<Option<Document>> {
    let sql = format!("{SELECT_DOCUMENTS} WHERE d.id=?1");
    let mut row = db
        .prepare_cached(&sql)?
        .query_row([id], document_row)
        .optional()?;
    if let Some(ref mut doc) = row {
        load_tags(db, doc)?;
    }
    Ok(row)
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DocumentFilter {
    folder_id: Option<String>,
    pub(crate) doc_type: Option<String>,
    pub(crate) tag: Option<String>,
    trashed: Option<String>,
}

impl DocumentFilter {
    pub(crate) fn trashed(&self) -> bool {
        self.trashed
            .as_deref()
            .is_some_and(|state| matches!(state, "1" | "true"))
    }
}

pub(crate) fn list_documents(
    db: &Connection,
    filter: &DocumentFilter,
    scope: Option<&FriendScope>,
) -> StoreResult<Vec<Document>> {
    if filter.trashed() && scope.is_some() {
        return Ok(vec![]);
    }
    let mut where_parts = vec![if filter.trashed() {
        "d.trashed_at IS NOT NULL"
    } else {
        "d.trashed_at IS NULL"
    }];
    let mut args = vec![];
    match filter.folder_id.as_deref() {
        Some("root") => where_parts.push("d.folder_id IS NULL"),
        Some(id) if !id.is_empty() => {
            where_parts.push("d.folder_id=?");
            args.push(id.to_owned());
        }
        _ => {}
    }
    if let Some(doc_type) = filter.doc_type.as_deref().filter(|v| !v.is_empty()) {
        where_parts.push("d.doc_type=?");
        args.push(doc_type.to_owned());
    }
    if let Some(tag) = filter.tag.as_deref().filter(|v| !v.is_empty()) {
        where_parts.push(
            "EXISTS (SELECT 1 FROM document_tags dt JOIN tags t ON t.id=dt.tag_id
                          WHERE dt.document_id=d.id AND t.name=?)",
        );
        args.push(tag.strip_prefix('#').unwrap_or(tag).to_lowercase());
    }
    let sql = format!(
        "{SELECT_DOCUMENTS} WHERE {} ORDER BY d.updated_at DESC",
        where_parts.join(" AND ")
    );
    let mut stmt = db.prepare_cached(&sql)?;
    let rows = stmt.query_map(params_from_iter(args), document_row)?;
    let mut docs = vec![];
    for row in rows {
        let mut doc = row?;
        if scope.is_none_or(|access| access.can_read(&doc.id, doc.folder_id.as_deref())) {
            load_tags(db, &mut doc)?;
            docs.push(doc);
        }
    }
    Ok(docs)
}

const VERSION_FIELDS: &str = "SELECT id,document_id,version_number,sha256,size_bytes,mime_type,change_note,created_by_device,created_at
    FROM document_versions WHERE document_id=?1";

fn version_row(row: &Row<'_>) -> rusqlite::Result<Version> {
    Ok(Version {
        id: row.get(0)?,
        document_id: row.get(1)?,
        version_number: row.get(2)?,
        sha256: row.get(3)?,
        size_bytes: row.get(4)?,
        mime_type: row.get(5)?,
        change_note: row.get(6)?,
        created_by_device: row.get(7)?,
        created_at: row.get(8)?,
    })
}

pub(crate) fn versions(db: &Connection, id: &str) -> StoreResult<Vec<Version>> {
    let mut stmt = db.prepare_cached(&format!("{VERSION_FIELDS} ORDER BY version_number DESC"))?;
    Ok(stmt
        .query_map([id], version_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}

pub(crate) fn version(db: &Connection, id: &str, ver: u64) -> StoreResult<Option<Version>> {
    let mut stmt = db.prepare_cached(&format!("{VERSION_FIELDS} AND version_number=?2"))?;
    Ok(stmt.query_row(params![id, ver], version_row).optional()?)
}

pub(crate) fn version_blob(
    db: &Connection,
    id: &str,
    version: Option<u64>,
) -> StoreResult<Option<VersionBlob>> {
    let result = db
        .prepare_cached(
            "SELECT v.sha256,v.size_bytes,v.mime_type,d.name,b.storage_path
             FROM documents d JOIN document_versions v ON v.document_id=d.id
             JOIN blobs b ON b.sha256=v.sha256
             WHERE d.id=?1 AND v.version_number=COALESCE(?2,d.current_version)",
        )?
        .query_row(params![id, version], |row| {
            Ok(VersionBlob {
                digest: row.get(0)?,
                size: row.get(1)?,
                mime: row.get(2)?,
                file_name: row.get(3)?,
                path: PathBuf::from(row.get::<_, String>(4)?),
            })
        })
        .optional()?;
    Ok(result.filter(|blob| blob.path.is_file()))
}
