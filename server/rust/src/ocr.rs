use std::{env, path::PathBuf, time::Duration};

use axum::{
    Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::get,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

use crate::{
    blobs, classifier,
    db::{Database, StoreResult, iso_now},
    document_write::{add_tags, reindex_document},
    http::{ApiError, ApiJson, ApiResult, App, require_device},
    ocr_extract,
};

#[derive(Clone)]
pub(crate) struct Settings {
    enabled: bool,
    lang: String,
    concurrency: usize,
}

impl Settings {
    pub(crate) fn enabled(&self) -> bool {
        self.enabled
    }

    pub(crate) fn from_environment() -> Self {
        Self {
            enabled: env::var("ARQUIVOTECA_OCR_ENABLED")
                .ok()
                .is_none_or(|value| {
                    matches!(value.to_lowercase().as_str(), "1" | "true" | "yes" | "on")
                }),
            lang: env::var("ARQUIVOTECA_OCR_LANG").unwrap_or_else(|_| "por+eng".to_owned()),
            concurrency: env::var("ARQUIVOTECA_OCR_CONCURRENCY")
                .ok()
                .and_then(|value| value.parse().ok())
                .filter(|count| *count > 0)
                .unwrap_or(2),
        }
    }
}

pub(crate) fn routes() -> Router<App> {
    Router::new().route("/v1/ocr/status", get(status_endpoint))
}

async fn status_endpoint(State(app): State<App>, headers: HeaderMap) -> ApiResult<ApiJson<Value>> {
    if !require_device(&app, &headers).await?.is_owner() {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "owner_required"));
    }
    Ok(ApiJson(
        app.db.read(move |conn| status(conn, &app.ocr)).await?,
    ))
}

pub(crate) fn status(conn: &Connection, settings: &Settings) -> StoreResult<Value> {
    let mut report = json!({
        "enabled": settings.enabled, "lang": settings.lang,
        "queued": 0, "processing": 0, "done": 0, "failed": 0,
    });
    let mut counts = conn.prepare_cached("SELECT status,COUNT(*) FROM ocr_jobs GROUP BY status")?;
    for row in counts.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
    })? {
        let (state, count) = row?;
        if let Some(total) = report.get_mut(state) {
            *total = json!(count);
        }
    }
    let mut recent = conn.prepare_cached(
        "SELECT id,document_id,version_number,status,engine,error,updated_at FROM ocr_jobs ORDER BY updated_at DESC LIMIT 20"
    )?;
    report["recentJobs"] =
        json!(recent.query_map([], |row| Ok(json!({
        "id":row.get::<_, String>(0)?, "documentId":row.get::<_, String>(1)?,
        "versionNumber":row.get::<_, i64>(2)?, "status":row.get::<_, String>(3)?,
        "engine":row.get::<_, Option<String>>(4)?, "error":row.get::<_, Option<String>>(5)?,
        "updatedAt":row.get::<_, String>(6)?,
    })))?.collect::<rusqlite::Result<Vec<_>>>()?);
    Ok(report)
}

struct Job {
    id: String,
    document: String,
    version: i64,
    digest: String,
    mime: String,
    attempts: i64,
    name: Option<String>,
}

fn claim(db: &Database) -> StoreResult<Option<Job>> {
    db.write_sync(|conn| {
        let transaction = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let job = transaction.query_row(
            "SELECT j.id,j.document_id,j.version_number,j.sha256,j.mime_type,j.attempts,d.name
             FROM ocr_jobs j LEFT JOIN documents d ON d.id=j.document_id
             WHERE j.status='queued' ORDER BY j.created_at,j.rowid LIMIT 1",
            [],
            |row| Ok(Job {
                id: row.get(0)?, document: row.get(1)?, version: row.get(2)?,
                digest: row.get(3)?, mime: row.get(4)?, attempts: row.get(5)?, name: row.get(6)?,
            }),
        ).optional()?;
        if let Some(job) = &job {
            transaction.execute(
                "UPDATE ocr_jobs SET status='processing',attempts=attempts+1,updated_at=?1 WHERE id=?2",
                params![iso_now(),job.id],
            )?;
        }
        transaction.commit()?;
        Ok(job)
    })
}

pub(crate) fn start(db: Database, directory: PathBuf, settings: Settings) -> StoreResult<()> {
    if !settings.enabled {
        return Ok(());
    }
    db.write_sync(|conn| {
        conn.execute(
            "UPDATE ocr_jobs SET status='queued' WHERE status='processing'",
            [],
        )?;
        Ok(())
    })?;
    for _ in 0..settings.concurrency {
        let db = db.clone();
        let root = directory.clone();
        let language = settings.lang.clone();
        tokio::spawn(async move {
            loop {
                let result = worker_tick(&db, &root, &language).await;
                match result {
                    Ok(true) => continue,
                    Ok(false) => {}
                    Err(error) => eprintln!("Baú OCR: {error}"),
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        });
    }
    Ok(())
}

async fn worker_tick(db: &Database, root: &std::path::Path, language: &str) -> StoreResult<bool> {
    let queue = db.clone();
    let Some(job) = tokio::task::spawn_blocking(move || claim(&queue)).await?? else {
        return Ok(false);
    };
    let output = match &job.name {
        Some(name) => match blobs::blob_path(root, &job.digest) {
            Ok(path) => ocr_extract::extract(&path, name, &job.mime, language)
                .await
                .map(Some)
                .map_err(|error| error.to_string()),
            Err(error) => Err(error.to_string()),
        },
        None => Ok(None),
    };
    let db = db.clone();
    tokio::task::spawn_blocking(move || finish(&db, job, output)).await??;
    Ok(true)
}

fn finish(
    db: &Database,
    job: Job,
    result: Result<Option<ocr_extract::Extraction>, String>,
) -> StoreResult<()> {
    let classification = match &result {
        Ok(Some(output)) => job
            .name
            .as_deref()
            .map(|name| classifier::classify(name, &output.text)),
        _ => None,
    };
    db.write_sync(|conn| {
        let transaction = conn.transaction()?;
        let now = iso_now();
        match result {
            Ok(Some(output)) => {
                let classified = classification.ok_or(crate::db::StorageError::Inconsistent)?;
                let changed = transaction.execute(
                    "UPDATE documents SET doc_type=?1,detected_date=?2,extracted_entities_json=?3,
                     ocr_status='done',ocr_engine=?4,ocr_error=?5,ocr_text=?6,summary=?7,updated_at=?8
                     WHERE id=?9 AND current_version=?10",
                    params![classified.kind,classified.date,classified.entities.to_string(),output.engine,
                        output.warning,output.text,classified.summary,now,job.document,job.version],
                )?;
                if changed > 0 {
                    add_tags(&transaction, &job.document, &classified.tags, &now, "auto")?;
                    reindex_document(&transaction, &job.document)?;
                }
                transaction.execute(
                    "UPDATE ocr_jobs SET status='done',engine=?1,error=?2,updated_at=?3 WHERE id=?4",
                    params![output.engine,output.warning,now,job.id],
                )?;
            }
            Ok(None) => {
                transaction.execute(
                    "UPDATE ocr_jobs SET status='done',engine='skipped-deleted',updated_at=?1 WHERE id=?2",
                    params![now,job.id],
                )?;
            }
            Err(error) => {
                let state = if job.attempts + 1 < 3 { "queued" } else { "failed" };
                transaction.execute(
                    "UPDATE ocr_jobs SET status=?1,error=?2,updated_at=?3 WHERE id=?4",
                    params![state,error,now,job.id],
                )?;
                transaction.execute(
                    "UPDATE documents SET ocr_status=?1,ocr_error=?2,updated_at=?3 WHERE id=?4 AND current_version=?5",
                    params![state,error,now,job.document,job.version],
                )?;
            }
        }
        transaction.commit()?;
        Ok(())
    })
}
