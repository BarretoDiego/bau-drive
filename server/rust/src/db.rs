use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use chrono::{SecondsFormat, Utc};
use rusqlite::{Connection, OpenFlags};

pub(crate) const DB_FILE: &str = "arquivoteca.sqlite";
const SCHEMA: &str = include_str!("schema.sql");

#[derive(Debug, thiserror::Error)]
pub(crate) enum StorageError {
    #[error("SQLite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("filesystem: {0}")]
    Filesystem(#[from] std::io::Error),
    #[error("storage worker: {0}")]
    Worker(#[from] tokio::task::JoinError),
    #[error("state lock poisoned")]
    LockPoisoned,
    #[error("SHA-256 does not match upload")]
    DigestMismatch,
    #[error("invalid SHA-256")]
    InvalidDigest,
    #[error("inconsistent storage after a successful write")]
    Inconsistent,
}

pub(crate) type StoreResult<T> = Result<T, StorageError>;

#[derive(Clone)]
pub(crate) struct Database {
    writer: Arc<Mutex<Connection>>,
    readers: Arc<Mutex<Vec<Connection>>>,
    reader_slots: Arc<tokio::sync::Semaphore>,
    path: PathBuf,
}

impl Database {
    pub(crate) fn open(directory: &Path) -> StoreResult<Self> {
        fs::create_dir_all(directory)?;
        let path = directory.join(DB_FILE);
        let writer = Connection::open(&path)?;
        writer.execute_batch(SCHEMA)?;

        let reader_count = 4;
        Ok(Self {
            writer: Arc::new(Mutex::new(writer)),
            readers: Arc::new(Mutex::new(Vec::with_capacity(reader_count))),
            reader_slots: Arc::new(tokio::sync::Semaphore::new(reader_count)),
            path,
        })
    }

    pub(crate) fn write_sync<T>(
        &self,
        operation: impl FnOnce(&mut Connection) -> StoreResult<T>,
    ) -> StoreResult<T> {
        let mut connection = self.writer.lock().map_err(|_| StorageError::LockPoisoned)?;
        operation(&mut connection)
    }

    pub(crate) async fn read<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&Connection) -> StoreResult<T> + Send + 'static,
    ) -> StoreResult<T> {
        let db = self.clone();
        let permit = self
            .reader_slots
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| StorageError::LockPoisoned)?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let pooled = db
                .readers
                .lock()
                .map_err(|_| StorageError::LockPoisoned)?
                .pop();
            let reader = match pooled {
                Some(reader) => reader,
                None => {
                    let conn =
                        Connection::open_with_flags(&db.path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
                    conn.busy_timeout(Duration::from_secs(5))?;
                    conn
                }
            };

            let result = operation(&reader);
            db.readers
                .lock()
                .map_err(|_| StorageError::LockPoisoned)?
                .push(reader);
            result
        })
        .await?
    }
}

pub(crate) fn iso_now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}
