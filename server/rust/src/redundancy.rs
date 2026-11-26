use std::{
    env,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::{get, patch, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{io::AsyncReadExt, process::Command, sync::Notify, time::timeout};

use crate::{
    blobs,
    db::{Database, StorageError, StoreResult, iso_now},
    document_write::id_for,
    http::{ApiError, ApiJson, ApiResult, App, require_device},
};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Config {
    enabled: bool,
    adapter: Adapter,
    encrypted: bool,
    dry_run: bool,
    remote: String,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Adapter {
    DryRun,
    Rclone,
}

impl Adapter {
    fn name(self) -> &'static str {
        match self {
            Self::DryRun => "dry_run",
            Self::Rclone => "rclone",
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigPatch {
    enabled: Option<bool>,
    adapter: Option<Adapter>,
    dry_run: Option<bool>,
    remote: Option<String>,
    encrypted: Option<bool>,
}

#[derive(Clone)]
pub(crate) struct Redundancy {
    config: Arc<Mutex<Config>>,
    wake: Arc<Notify>,
}

impl Redundancy {
    pub(crate) fn from_environment() -> Self {
        let adapter = match env::var("ARQUIVOTECA_REDUNDANCY_ADAPTER") {
            Ok(raw) if raw.eq_ignore_ascii_case("rclone") => Adapter::Rclone,
            _ => Adapter::DryRun,
        };
        Self {
            config: Arc::new(Mutex::new(Config {
                enabled: env_flag("ARQUIVOTECA_REDUNDANCY_ENABLED", false),
                adapter,
                encrypted: env_flag("ARQUIVOTECA_REDUNDANCY_ENCRYPTED", true),
                dry_run: env_flag("ARQUIVOTECA_REDUNDANCY_DRY_RUN", true),
                remote: env::var("ARQUIVOTECA_REDUNDANCY_REMOTE")
                    .unwrap_or_else(|_| "gdrive-crypt:Arquivoteca".to_owned()),
            })),
            wake: Arc::new(Notify::new()),
        }
    }

    pub(crate) fn config(&self) -> StoreResult<Config> {
        self.config
            .lock()
            .map(|config| config.clone())
            .map_err(|_| StorageError::LockPoisoned)
    }

    fn update(&self, patch: ConfigPatch) -> StoreResult<Config> {
        let mut config = self.config.lock().map_err(|_| StorageError::LockPoisoned)?;
        config.enabled = patch.enabled.unwrap_or(config.enabled);
        config.adapter = patch.adapter.unwrap_or(config.adapter);
        config.dry_run = patch.dry_run.unwrap_or(config.dry_run);
        config.encrypted = patch.encrypted.unwrap_or(config.encrypted);
        if let Some(remote) = patch.remote {
            config.remote = remote;
        }
        Ok(config.clone())
    }

    pub(crate) fn notify(&self) {
        self.wake.notify_one();
    }

    pub(crate) fn start(&self, db: Database, blobs_dir: PathBuf) -> StoreResult<()> {
        db.write_sync(|conn| {
            conn.execute(
                "UPDATE redundancy_jobs SET status='queued' WHERE status='syncing'",
                [],
            )?;
            Ok(())
        })?;
        let service = self.clone();
        tokio::spawn(async move {
            loop {
                match service.tick(&db, &blobs_dir).await {
                    Ok(true) => continue,
                    Ok(false) => {}
                    Err(error) => eprintln!("Baú redundancy: {error}"),
                }
                tokio::select! {
                    _ = service.wake.notified() => {},
                    _ = tokio::time::sleep(Duration::from_secs(4)) => {},
                }
            }
        });
        Ok(())
    }

    async fn tick(&self, db: &Database, root: &Path) -> StoreResult<bool> {
        let config = self.config()?;
        if !config.enabled {
            return Ok(false);
        }
        let db = db.clone();
        let queue = db.clone();
        let Some(job) = tokio::task::spawn_blocking(move || claim(&queue)).await?? else {
            return Ok(false);
        };
        let outcome = sync(root, &job, &config.remote).await;
        tokio::task::spawn_blocking(move || finish(&db, job, outcome)).await??;
        Ok(true)
    }
}

fn env_flag(name: &str, default: bool) -> bool {
    match env::var(name) {
        Ok(value) if !value.is_empty() => matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        ),
        _ => default,
    }
}

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/v1/stats", get(stats))
        .route("/v1/redundancy/status", get(status_endpoint))
        .route("/v1/redundancy/config", patch(config_endpoint))
        .route("/v1/redundancy/sync-now", post(sync_endpoint))
}

async fn owner(app: &App, headers: &HeaderMap) -> ApiResult<()> {
    if !require_device(app, headers).await?.is_owner() {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "owner_required"));
    }
    Ok(())
}

async fn status_endpoint(State(app): State<App>, headers: HeaderMap) -> ApiResult<ApiJson<Value>> {
    owner(&app, &headers).await?;
    let config = app.redundancy.config()?;
    Ok(ApiJson(
        app.db.read(move |conn| status(conn, &config)).await?,
    ))
}

async fn config_endpoint(
    State(app): State<App>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> ApiResult<ApiJson<Value>> {
    owner(&app, &headers).await?;
    let patch = if body.is_empty() {
        ConfigPatch::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "invalid_input"))?
    };
    let config = app.redundancy.update(patch)?;
    if config.enabled {
        let db = app.db.clone();
        let settings = config.clone();
        tokio::task::spawn_blocking(move || enqueue_missing(&db, &settings))
            .await
            .map_err(ApiError::internal)??;
        app.redundancy.notify();
    }
    Ok(ApiJson(json!({"config": config})))
}

async fn sync_endpoint(State(app): State<App>, headers: HeaderMap) -> ApiResult<ApiJson<Value>> {
    owner(&app, &headers).await?;
    let config = app.redundancy.config()?;
    let settings = config.clone();
    let db = app.db.clone();
    let newly_queued = tokio::task::spawn_blocking(move || enqueue_missing(&db, &settings))
        .await
        .map_err(ApiError::internal)??;
    app.redundancy.notify();
    let report = app.db.read(move |conn| status(conn, &config)).await?;
    Ok(ApiJson(
        json!({"ok": true, "newlyQueued": newly_queued, "status": report}),
    ))
}

async fn stats(State(app): State<App>, headers: HeaderMap) -> ApiResult<ApiJson<Value>> {
    owner(&app, &headers).await?;
    let config = app.redundancy.config()?;
    Ok(ApiJson(app.db.read(move |conn| {
        let (documents, trashed): (i64, i64) = conn.query_row(
            "SELECT COUNT(CASE WHEN trashed_at IS NULL THEN 1 END),COUNT(trashed_at) FROM documents",
            [], |row| Ok((row.get(0)?,row.get(1)?)),
        )?;
        let (versions, logical): (i64, i64) = conn.query_row(
            "SELECT COUNT(*),COALESCE(SUM(size_bytes),0) FROM document_versions",
            [], |row| Ok((row.get(0)?,row.get(1)?)),
        )?;
        let (blobs, physical): (i64, i64) = conn.query_row(
            "SELECT COUNT(*),COALESCE(SUM(size_bytes),0) FROM blobs",
            [], |row| Ok((row.get(0)?,row.get(1)?)),
        )?;
        Ok(json!({
            "storage": {
                "documentsCount": documents, "trashedCount": trashed, "versionsCount": versions,
                "uniqueBlobsCount": blobs, "logicalBytes": logical, "physicalBytes": physical,
                "savedByDedupBytes": logical.saturating_sub(physical).max(0),
            },
            "ocr": crate::ocr::status(conn, &app.ocr)?,
            "redundancy": status(conn, &config)?,
        }))
    }).await?))
}

pub(crate) fn enqueue(
    conn: &Connection,
    document: Option<&str>,
    digest: &str,
    config: &Config,
) -> StoreResult<String> {
    if digest.len() != 64 || !digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(StorageError::InvalidDigest);
    }
    let suffix = if config.encrypted { ".enc" } else { "" };
    let remote = format!("blobs/{}/{}/{digest}{suffix}", &digest[..2], &digest[2..4]);
    let adapter = config.adapter.name();
    conn.execute(
        "INSERT OR IGNORE INTO redundancy_jobs(id,sha256,document_id,adapter,remote_path,encrypted,dry_run,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8)",
        params![id_for("red"),digest,document,adapter,remote,config.encrypted,config.dry_run,iso_now()],
    )?;
    Ok(conn.query_row(
        "SELECT id FROM redundancy_jobs WHERE sha256=?1 AND adapter=?2 AND remote_path=?3",
        params![digest, adapter, remote],
        |row| row.get(0),
    )?)
}

fn enqueue_missing(db: &Database, config: &Config) -> StoreResult<usize> {
    db.write_sync(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let missing = {
            let mut select = tx.prepare_cached(
                "SELECT b.sha256,(SELECT id FROM documents WHERE current_sha256=b.sha256 LIMIT 1)
                 FROM blobs b WHERE NOT EXISTS(
                    SELECT 1 FROM redundancy_jobs j WHERE j.sha256=b.sha256 AND j.adapter=?1
                 )",
            )?;
            select
                .query_map([config.adapter.name()], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (digest, document) in &missing {
            enqueue(&tx, document.as_deref(), digest, config)?;
        }
        tx.commit()?;
        Ok(missing.len())
    })
}

fn status(conn: &Connection, config: &Config) -> StoreResult<Value> {
    let mut report =
        json!({"config": config, "counts": {"queued": 0, "syncing": 0, "synced": 0, "failed": 0}});
    let mut counts =
        conn.prepare_cached("SELECT status,COUNT(*) FROM redundancy_jobs GROUP BY status")?;
    for row in counts.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
    })? {
        let (state, count) = row?;
        if let Some(total) = report["counts"].get_mut(state) {
            *total = json!(count);
        }
    }
    let mut recent = conn.prepare_cached(
        "SELECT id,sha256,document_id,adapter,remote_path,encrypted,dry_run,status,attempts,last_error,synced_at,updated_at
         FROM redundancy_jobs ORDER BY updated_at DESC LIMIT 50",
    )?;
    report["jobs"] =
        json!(recent.query_map([], |row| Ok(json!({
        "id":row.get::<_, String>(0)?, "sha256":row.get::<_, String>(1)?,
        "documentId":row.get::<_, Option<String>>(2)?, "adapter":row.get::<_, String>(3)?,
        "remotePath":row.get::<_, String>(4)?, "encrypted":row.get::<_, bool>(5)?,
        "dryRun":row.get::<_, bool>(6)?, "status":row.get::<_, String>(7)?,
        "attempts":row.get::<_, i64>(8)?, "lastError":row.get::<_, Option<String>>(9)?,
        "syncedAt":row.get::<_, Option<String>>(10)?, "updatedAt":row.get::<_, String>(11)?,
    })))?.collect::<rusqlite::Result<Vec<_>>>()?);
    Ok(report)
}

struct Job {
    id: String,
    digest: String,
    adapter: String,
    path: String,
    encrypted: bool,
    dry_run: bool,
    attempts: i64,
}

fn claim(db: &Database) -> StoreResult<Option<Job>> {
    db.write_sync(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let job = tx.query_row(
            "SELECT id,sha256,adapter,remote_path,encrypted,dry_run,attempts FROM redundancy_jobs
             WHERE status='queued' ORDER BY created_at,rowid LIMIT 1", [],
            |row| Ok(Job {
                id: row.get(0)?, digest: row.get(1)?, adapter: row.get(2)?, path: row.get(3)?,
                encrypted: row.get(4)?, dry_run: row.get(5)?, attempts: row.get(6)?,
            }),
        ).optional()?;
        if let Some(job) = &job {
            tx.execute("UPDATE redundancy_jobs SET status='syncing',attempts=attempts+1,updated_at=?1 WHERE id=?2",
                params![iso_now(),job.id])?;
        }
        tx.commit()?;
        Ok(job)
    })
}

fn finish(db: &Database, job: Job, outcome: Result<(), String>) -> StoreResult<()> {
    db.write_sync(|conn| {
        let now = iso_now();
        match outcome {
            Ok(()) => {
                conn.execute(
                    "UPDATE redundancy_jobs SET status='synced',last_error=NULL,synced_at=?1,updated_at=?1 WHERE id=?2",
                    params![now,job.id],
                )?;
            }
            Err(error) => {
                let state = if job.attempts + 1 < 3 { "queued" } else { "failed" };
                conn.execute(
                    "UPDATE redundancy_jobs SET status=?1,last_error=?2,updated_at=?3 WHERE id=?4",
                    params![state,error,now,job.id],
                )?;
            }
        }
        Ok(())
    })
}

async fn sync(root: &Path, job: &Job, remote: &str) -> Result<(), String> {
    let local = blobs::blob_path(root, &job.digest).map_err(|error| error.to_string())?;
    if !tokio::fs::try_exists(&local).await.unwrap_or_default() {
        return Err("local_blob_missing".to_owned());
    }
    if job.adapter != "rclone" {
        return Ok(());
    }
    let (name, _) = remote
        .split_once(':')
        .filter(|(name, _)| {
            !name.is_empty()
                && name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_ -".contains(&byte))
        })
        .ok_or_else(|| "rclone_remote_required".to_owned())?;
    if job.encrypted {
        let remotes = rclone(Command::new("rclone").args(["listremotes", "--long"]), 5).await?;
        let crypt = remotes.lines().any(|line| {
            line.split_once(':').is_some_and(|(remote_name, backend)| {
                remote_name == name
                    && backend.starts_with(char::is_whitespace)
                    && backend.trim() == "crypt"
            })
        });
        if !crypt {
            return Err("rclone_crypt_remote_required".to_owned());
        }
    }
    let target = format!(
        "{}/{}",
        remote.strip_suffix('/').unwrap_or(remote),
        job.path
    );
    let mut command = Command::new("rclone");
    command
        .arg("copyto")
        .arg(local)
        .arg(target)
        .args(["--no-traverse", "--transfers", "1"]);
    if job.dry_run {
        command.arg("--dry-run");
    }
    rclone(&mut command, 60).await.map(|_| ())
}

async fn rclone(command: &mut Command, seconds: u64) -> Result<String, String> {
    const OUTPUT_LIMIT: u64 = 1024 * 1024;
    let mut child = command
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("rclone: {error}"))?;
    let mut stdout = child
        .stdout
        .take()
        .expect("stdout is piped")
        .take(OUTPUT_LIMIT + 1);
    let mut stderr = child
        .stderr
        .take()
        .expect("stderr is piped")
        .take(OUTPUT_LIMIT + 1);
    let mut output = Vec::new();
    let mut diagnostics = Vec::new();
    let status = timeout(Duration::from_secs(seconds), async {
        tokio::try_join!(
            stdout.read_to_end(&mut output),
            stderr.read_to_end(&mut diagnostics)
        )?;
        drop(stdout);
        drop(stderr);
        child.wait().await
    })
    .await
    .map_err(|_| "rclone_timeout".to_owned())?
    .map_err(|error| error.to_string())?;
    if !status.success() {
        let message = String::from_utf8_lossy(&diagnostics);
        return Err(format!(
            "rclone: {}",
            message.trim().chars().take(290).collect::<String>()
        ));
    }
    if output.len() as u64 > OUTPUT_LIMIT {
        return Err("rclone_output_limit".to_owned());
    }
    Ok(String::from_utf8_lossy(&output).into_owned())
}
