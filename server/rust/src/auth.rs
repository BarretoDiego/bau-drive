use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

use axum::http::{HeaderMap, header};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::db::StoreResult;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Device {
    pub(crate) id: String,
    #[serde(default)]
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) platform: String,
    pub(crate) role: String,
    pub(crate) token_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) friend_label: Option<String>,
    #[serde(default)]
    pub(crate) created_at: String,
    #[serde(default)]
    pub(crate) last_seen_at: String,
}

impl Device {
    pub(crate) fn is_owner(&self) -> bool {
        self.role == "owner"
    }
}

#[derive(Deserialize)]
struct DeviceStore {
    devices: Vec<Device>,
}

pub(crate) fn device_file(dir: &Path) -> PathBuf {
    dir.join("devices.json")
}

pub(crate) async fn authenticate(path: &Path, headers: &HeaderMap) -> Option<Device> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let token = value.strip_prefix("Bearer ")?.trim();
    if token.is_empty() {
        return None;
    }

    let hashed = hex::encode(Sha256::digest(token.as_bytes()));
    device_store(path)
        .await?
        .devices
        .into_iter()
        .find(|device| {
            is_valid_device(device)
                && bool::from(device.token_hash.as_bytes().ct_eq(hashed.as_bytes()))
        })
}

pub(crate) async fn read_device(path: &Path, id: &str) -> Option<Device> {
    device_store(path)
        .await?
        .devices
        .into_iter()
        .find(|device| device.id == id && is_valid_device(device))
}

fn is_valid_device(device: &Device) -> bool {
    !device.id.is_empty() && matches!(device.role.as_str(), "owner" | "friend")
}

async fn device_store(path: &Path) -> Option<DeviceStore> {
    let bytes = tokio::fs::read(path).await.ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub(crate) struct FriendScope {
    pub(crate) documents: HashSet<String>,
    pub(crate) folders: HashSet<String>,
    pub(crate) editable_documents: HashSet<String>,
    pub(crate) editable_folders: HashSet<String>,
}

impl FriendScope {
    pub(crate) fn can_read(&self, doc_id: &str, folder_id: Option<&str>) -> bool {
        self.documents.contains(doc_id) || folder_id.is_some_and(|id| self.folders.contains(id))
    }
}

pub(crate) fn friend_scope(db: &Connection, device: &Device) -> StoreResult<Option<FriendScope>> {
    if device.is_owner() {
        return Ok(None);
    }

    let mut output = FriendScope {
        documents: HashSet::new(),
        folders: HashSet::new(),
        editable_documents: HashSet::new(),
        editable_folders: HashSet::new(),
    };
    let mut matches = db.prepare_cached(
        "SELECT target_type,target_id,permission,friend_device_id,friend_label,expires_at
         FROM shares WHERE kind='tailscale_friend' AND revoked_at IS NULL",
    )?;
    let mut rows = matches.query([])?;
    let now = Utc::now();
    let label = device
        .friend_label
        .as_deref()
        .filter(|value| !value.is_empty())
        .map(str::to_lowercase);
    while let Some(row) = rows.next()? {
        let target: String = row.get(0)?;
        let id: String = row.get(1)?;
        let permission: String = row.get(2)?;
        let device_id: Option<String> = row.get(3)?;
        let friend_label: Option<String> = row.get(4)?;
        let expires: Option<String> = row.get(5)?;
        if expires
            .as_deref()
            .and_then(|stamp| DateTime::parse_from_rfc3339(stamp).ok())
            .is_some_and(|expiry| now > expiry)
        {
            continue;
        }

        let assigned_device = device_id.as_deref().filter(|value| !value.is_empty());
        let assigned_label = friend_label
            .as_deref()
            .filter(|value| !value.is_empty())
            .map(str::to_lowercase);
        let broadcast = assigned_device.is_none() && assigned_label.is_none();
        if !broadcast
            && assigned_device != Some(device.id.as_str())
            && (assigned_label.is_none() || assigned_label != label)
        {
            continue;
        }
        let editable = permission == "edit";
        if target == "document" {
            if editable {
                output.editable_documents.insert(id.clone());
            }
            output.documents.insert(id);
        } else if target == "folder" {
            for folder in folder_tree(db, &id)? {
                if editable {
                    output.editable_folders.insert(folder.clone());
                }
                output.folders.insert(folder);
            }
        }
    }
    Ok(Some(output))
}

pub(crate) fn folder_tree(db: &Connection, root: &str) -> StoreResult<HashSet<String>> {
    let mut tree = db.prepare_cached(
        "WITH RECURSIVE tree(id) AS (
           SELECT id FROM folders WHERE id=?1 AND trashed_at IS NULL
           UNION
           SELECT f.id FROM folders f JOIN tree ON f.parent_id=tree.id WHERE f.trashed_at IS NULL
         ) SELECT id FROM tree",
    )?;
    let ids = tree.query_map(params![root], |row| row.get::<_, String>(0))?;
    Ok(ids.collect::<rusqlite::Result<HashSet<_>>>()?)
}
