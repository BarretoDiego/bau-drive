use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

use crate::db::{StorageError, StoreResult, iso_now};

#[derive(Debug, Clone)]
pub(crate) struct Blob {
    pub(crate) digest: String,
    pub(crate) size: u64,
    pub(crate) path: PathBuf,
    pub(crate) deduplicated: bool,
}

pub(crate) fn blob_path(directory: &Path, digest: &str) -> StoreResult<PathBuf> {
    if digest.len() != 64 || !digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(StorageError::InvalidDigest);
    }
    Ok(directory
        .join(&digest[..2])
        .join(&digest[2..4])
        .join(digest))
}

pub(crate) struct StagedBlob {
    file: NamedTempFile,
    digest: String,
    length: u64,
}

pub(crate) fn stage_blob(
    directory: &Path,
    source: impl Read,
    expected: Option<&str>,
) -> StoreResult<StagedBlob> {
    fs::create_dir_all(directory)?;
    let mut file = NamedTempFile::new_in(directory)?;
    let mut stream = HashingReader {
        data: source,
        hasher: Sha256::new(),
    };
    let length = io::copy(&mut stream, &mut file)?;
    let digest = hex::encode(stream.hasher.finalize());
    if expected.is_some_and(|expected| expected != digest) {
        return Err(StorageError::DigestMismatch);
    }
    Ok(StagedBlob {
        file,
        digest,
        length,
    })
}

pub(crate) fn publish_blob(
    conn: &Connection,
    directory: &Path,
    mut staged: StagedBlob,
    mime: &str,
) -> StoreResult<Blob> {
    let digest = staged.digest;
    if let Some(mut found) = find_blob(conn, &digest)?
        && found.path.is_file()
    {
        found.deduplicated = true;
        return Ok(found);
    }

    let path = blob_path(directory, &digest)?;
    if !path.is_file() {
        let parent = path.parent().ok_or(StorageError::InvalidDigest)?;
        fs::create_dir_all(parent)?;
        staged.file.flush()?;
        staged.file.as_file().sync_data()?;
        staged
            .file
            .persist_noclobber(&path)
            .map_err(|error| error.error)?;
    }
    conn.execute(
        "INSERT INTO blobs(sha256,size_bytes,mime_type,storage_path,created_at)
         VALUES (?1,?2,?3,?4,?5)
         ON CONFLICT(sha256) DO UPDATE SET size_bytes=excluded.size_bytes,
            mime_type=excluded.mime_type,storage_path=excluded.storage_path,
            created_at=excluded.created_at",
        params![
            digest,
            staged.length,
            mime,
            path.to_string_lossy(),
            iso_now()
        ],
    )?;
    Ok(Blob {
        digest,
        size: staged.length,
        path,
        deduplicated: false,
    })
}

pub(crate) fn find_blob(conn: &Connection, digest: &str) -> StoreResult<Option<Blob>> {
    let result = conn
        .query_row(
            "SELECT sha256,size_bytes,storage_path FROM blobs WHERE sha256=?1",
            [digest],
            |row| {
                Ok(Blob {
                    digest: row.get(0)?,
                    size: row.get(1)?,
                    path: PathBuf::from(row.get::<_, String>(2)?),
                    deduplicated: false,
                })
            },
        )
        .optional()?;
    Ok(result)
}

struct HashingReader<R> {
    data: R,
    hasher: Sha256,
}

impl<R: Read> Read for HashingReader<R> {
    fn read(&mut self, dest: &mut [u8]) -> io::Result<usize> {
        let amount = self.data.read(dest)?;
        self.hasher.update(&dest[..amount]);
        Ok(amount)
    }
}
