import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface ArquivotecaDb {
  db: DatabaseSync;
  dbPath: string;
  close(): void;
  reindexDocumentFts(documentId: string): void;
  removeDocumentFts(documentId: string): void;
}

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS blobs (
  sha256 TEXT PRIMARY KEY,
  size_bytes INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  ref_count INTEGER NOT NULL DEFAULT 0,
  storage_path TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS folders (
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  owner_device_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  trashed_at TEXT
);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  current_version INTEGER NOT NULL DEFAULT 1,
  current_sha256 TEXT NOT NULL REFERENCES blobs(sha256),
  doc_type TEXT NOT NULL DEFAULT 'outro',
  detected_date TEXT,
  extracted_entities_json TEXT NOT NULL DEFAULT '{}',
  ocr_status TEXT NOT NULL DEFAULT 'queued',
  ocr_engine TEXT,
  ocr_error TEXT,
  ocr_text TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  offline_pinned INTEGER NOT NULL DEFAULT 0,
  created_by_device TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  trashed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_documents_folder ON documents(folder_id);
CREATE INDEX IF NOT EXISTS idx_documents_trashed ON documents(trashed_at);
CREATE INDEX IF NOT EXISTS idx_documents_doc_type ON documents(doc_type);
CREATE INDEX IF NOT EXISTS idx_documents_sha256 ON documents(current_sha256);

CREATE TABLE IF NOT EXISTS document_versions (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL,
  sha256 TEXT NOT NULL REFERENCES blobs(sha256),
  size_bytes INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  change_note TEXT NOT NULL DEFAULT '',
  created_by_device TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(document_id, version_number)
);

CREATE INDEX IF NOT EXISTS idx_doc_versions_doc ON document_versions(document_id, version_number DESC);

CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  color TEXT NOT NULL DEFAULT '#64748b',
  auto_suggested INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS document_tags (
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'manual',
  PRIMARY KEY (document_id, tag_id)
);

CREATE TABLE IF NOT EXISTS upload_sessions (
  id TEXT PRIMARY KEY,
  folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
  document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  total_size INTEGER NOT NULL,
  expected_sha256 TEXT,
  chunk_size INTEGER NOT NULL DEFAULT 1048576,
  received_bytes INTEGER NOT NULL DEFAULT 0,
  change_note TEXT NOT NULL DEFAULT '',
  created_by_device TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  temp_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK(target_type IN ('document', 'folder')),
  target_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('tailscale_friend', 'temp_link')),
  permission TEXT NOT NULL CHECK(permission IN ('read', 'edit')),
  friend_label TEXT,
  friend_device_id TEXT,
  token_hash TEXT,
  password_salt TEXT,
  password_hash TEXT,
  expires_at TEXT,
  max_downloads INTEGER,
  download_count INTEGER NOT NULL DEFAULT 0,
  revoked_at TEXT,
  created_by_device TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_shares_target ON shares(target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_shares_friend ON shares(friend_device_id);

CREATE TABLE IF NOT EXISTS ocr_jobs (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  engine TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ocr_jobs_status ON ocr_jobs(status, created_at);

CREATE TABLE IF NOT EXISTS redundancy_jobs (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL REFERENCES blobs(sha256) ON DELETE CASCADE,
  document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
  adapter TEXT NOT NULL,
  remote_path TEXT NOT NULL,
  encrypted INTEGER NOT NULL DEFAULT 1,
  dry_run INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  synced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(sha256, adapter, remote_path)
);

CREATE INDEX IF NOT EXISTS idx_redundancy_status ON redundancy_jobs(status, created_at);

CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
  document_id UNINDEXED,
  name,
  doc_type,
  tags,
  ocr_text,
  tokenize='unicode61 remove_diacritics 2'
);
`;

export function openDatabase(dataDir: string): ArquivotecaDb {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "arquivoteca.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA_SQL);

  // Recover jobs interrupted by unexpected shutdown
  const now = new Date().toISOString();
  db.prepare(`UPDATE ocr_jobs SET status = 'queued', updated_at = ? WHERE status = 'processing'`).run(now);
  db.prepare(`UPDATE redundancy_jobs SET status = 'queued', updated_at = ? WHERE status = 'syncing'`).run(now);

  function removeDocumentFts(documentId: string): void {
    db.prepare(`DELETE FROM documents_fts WHERE document_id = ?`).run(documentId);
  }

  function reindexDocumentFts(documentId: string): void {
    removeDocumentFts(documentId);
    const doc = db
      .prepare(
        `SELECT id, name, doc_type, ocr_text, trashed_at
         FROM documents WHERE id = ?`,
      )
      .get(documentId) as
      | { id: string; name: string; doc_type: string; ocr_text: string; trashed_at: string | null }
      | undefined;

    if (!doc || doc.trashed_at) {
      return;
    }

    const tagRows = db
      .prepare(
        `SELECT t.name FROM tags t
         JOIN document_tags dt ON dt.tag_id = t.id
         WHERE dt.document_id = ?`,
      )
      .all(documentId) as Array<{ name: string }>;

    const tagsText = tagRows.map((r) => r.name).join(" ");
    db.prepare(
      `INSERT INTO documents_fts (document_id, name, doc_type, tags, ocr_text)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(doc.id, doc.name, doc.doc_type, tagsText, doc.ocr_text);
  }

  return {
    db,
    dbPath,
    close() {
      db.close();
    },
    reindexDocumentFts,
    removeDocumentFts,
  };
}

/**
 * Sanitiza termos de busca livres para FTS5 (prefix search por palavra, sem quebrar sintaxe com aspas/operadores).
 */
export function buildSafeFtsQuery(rawQuery: string): string | null {
  const cleaned = rawQuery
    .trim()
    .replace(/["'`*():^~\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return null;

  const tokens = cleaned
    .split(" ")
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .slice(0, 12);

  if (tokens.length === 0) return null;

  return tokens.map((token) => `"${token.replace(/"/g, "")}"*`).join(" AND ");
}
