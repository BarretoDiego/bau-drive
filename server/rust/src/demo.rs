use std::time::Duration;

use axum::{Router, extract::State, routing::post};
use chrono::Utc;
use rusqlite::{TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    blobs::{publish_blob, stage_blob},
    db::{StorageError, StoreResult, iso_now},
    document_write::{DocumentWrite, id_for, save_version},
    http::{ApiError, ApiJson, ApiResult, App},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DemoFile {
    name: String,
    folder_id: String,
    mime_type: String,
    content: String,
    tags: Vec<String>,
    #[serde(default)]
    versions: Vec<DemoVersion>,
}

#[derive(Deserialize)]
struct DemoVersion {
    content: String,
    note: String,
}

pub(crate) fn enabled() -> bool {
    ["ARQUIVOTECA_DEMO_MODE", "DEMO_MODE"]
        .into_iter()
        .filter_map(|name| std::env::var(name).ok())
        .find(|value| !value.is_empty())
        .is_some_and(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
}

pub(crate) fn route() -> Router<App> {
    Router::new().route("/v1/demo/session", post(session))
}

async fn session(State(app): State<App>) -> ApiResult<ApiJson<Value>> {
    if !app.demo_enabled {
        return Err(ApiError::not_found("demo_mode_disabled"));
    }
    let name = app.pairing_config.name.clone();
    let (device, token) = tokio::task::spawn_blocking(move || {
        app.pairing
            .lock()
            .map_err(|_| StorageError::LockPoisoned)?
            .issue_device(
                "Demo Reviewer",
                "web",
                "owner",
                None,
                Utc::now().timestamp_millis(),
            )
    })
    .await
    .map_err(ApiError::internal)??;
    Ok(ApiJson(json!({
        "token": token, "deviceId": device.id, "role": device.role, "serverName": name,
        "demoMode": true,
    })))
}

pub(crate) fn seed(app: &App) -> StoreResult<bool> {
    let files: Vec<DemoFile> = serde_json::from_str(include_str!("demo-files.json"))
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    let root = app.directory.join("blobs");
    let config = app.redundancy.config()?;
    app.db.write_sync(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM documents WHERE trashed_at IS NULL)", [], |row| row.get(0),
        )?;
        if exists {
            return Ok(false);
        }
        let mut manual_folder = None;
        let now = iso_now();
        for file in files {
            let folder_path = format!("/{}", file.folder_id);
            tx.execute(
                "INSERT INTO folders(id,name,path,created_at,updated_at) VALUES(?1,?2,?3,?4,?4)
                 ON CONFLICT(path) DO NOTHING",
                params![id_for("fld"),file.folder_id,folder_path,now],
            )?;
            let folder_id: String = tx.query_row("SELECT id FROM folders WHERE path=?1", [folder_path], |row| row.get(0))?;
            if file.folder_id == "Manuais & Notas" {
                manual_folder = Some(folder_id.clone());
            }
            let mut document_id = None;
            let versions = std::iter::once(DemoVersion {
                content: file.content, note: "Documento de demonstração".to_owned(),
            }).chain(file.versions);
            for (index, version) in versions.enumerate() {
                let staged = stage_blob(&root, version.content.as_bytes(), None)?;
                let blob = publish_blob(&tx, &root, staged, &file.mime_type)?;
                let saved = save_version(&tx, None, DocumentWrite {
                    file_name: file.name.clone(), mime: file.mime_type.clone(),
                    folder_id: Some(folder_id.clone()), document_id,
                    change_note: Some(version.note),
                    tags: if index == 0 { file.tags.clone() } else { Vec::new() },
                }, blob, Some(&config))?;
                document_id = Some(saved.document.id);
            }
        }
        if let Some(folder) = manual_folder {
            tx.execute(
                "INSERT INTO shares(id,target_type,target_id,kind,permission,friend_label,created_at)
                 VALUES(?1,'folder',?2,'tailscale_friend','read','Amigos Tailscale',?3)",
                params![id_for("shr"),folder,now],
            )?;
        }
        tx.commit()?;
        Ok(true)
    })
}

pub(crate) async fn wait_for_ocr(app: &App) -> StoreResult<()> {
    if !app.ocr.enabled() {
        return Ok(());
    }
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let busy: bool = app
                .db
                .read(|conn| {
                    Ok(conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM ocr_jobs WHERE status IN ('queued','processing'))", [],
                |row| row.get(0),
            )?)
                })
                .await?;
            if !busy {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "OCR queue drain timed out"))?
}
