import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ArquivotecaDb } from "./db.js";

export interface StoredBlob {
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  storagePath: string;
  deduplicated: boolean;
}

export interface DocumentRecord {
  id: string;
  folderId: string | null;
  name: string;
  mimeType: string;
  sizeBytes: number;
  currentVersion: number;
  currentSha256: string;
  docType: string;
  detectedDate: string | null;
  extractedEntities: Record<string, unknown>;
  ocrStatus: string;
  ocrEngine: string | null;
  ocrError: string | null;
  ocrText: string;
  summary: string;
  offlinePinned: boolean;
  createdByDevice: string | null;
  createdAt: string;
  updatedAt: string;
  trashedAt: string | null;
  tags: Array<{ name: string; color: string; source: string }>;
  redundancyStatus?: string;
}

export interface DocumentVersionRecord {
  id: string;
  documentId: string;
  versionNumber: number;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  changeNote: string;
  createdByDevice: string | null;
  createdAt: string;
}

export interface FolderRecord {
  id: string;
  parentId: string | null;
  name: string;
  path: string;
  createdAt: string;
  updatedAt: string;
  trashedAt: string | null;
  documentCount: number;
}

export interface UploadSessionRecord {
  id: string;
  folderId: string | null;
  documentId: string | null;
  fileName: string;
  mimeType: string;
  totalSize: number;
  expectedSha256: string | null;
  chunkSize: number;
  receivedBytes: number;
  status: string;
  createdAt: string;
  expiresAt: string;
  instantDedupAvailable: boolean;
}

export interface ByteRange {
  start: number;
  end: number;
  length: number;
}

export function parseHttpRange(rangeHeader: string | undefined, totalSize: number): ByteRange | "invalid" | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return "invalid";
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return "invalid";

  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalSize - 1;
  }

  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || end < start) {
    return "invalid";
  }
  end = Math.min(end, totalSize - 1);
  return { start, end, length: end - start + 1 };
}

export function guessMimeType(fileName: string, provided?: string): string {
  if (provided && provided !== "application/octet-stream") return provided;
  const ext = path.extname(fileName).toLowerCase();
  const map: Record<string, string> = {
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".tiff": "image/tiff",
    ".tif": "image/tiff",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".markdown": "text/markdown; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
  };
  return map[ext] ?? provided ?? "application/octet-stream";
}

export class StorageService {
  readonly blobsDir: string;
  readonly uploadsDir: string;

  constructor(
    private readonly dataDir: string,
    private readonly database: ArquivotecaDb,
  ) {
    this.blobsDir = path.join(dataDir, "blobs");
    this.uploadsDir = path.join(dataDir, "uploads");
    fs.mkdirSync(this.blobsDir, { recursive: true });
    fs.mkdirSync(this.uploadsDir, { recursive: true });
  }

  getBlobAbsolutePath(sha256: string): string {
    return path.join(this.blobsDir, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  }

  hasBlob(sha256: string): boolean {
    const row = this.database.db.prepare(`SELECT sha256, storage_path FROM blobs WHERE sha256 = ?`).get(sha256) as
      | { sha256: string; storage_path: string }
      | undefined;
    return Boolean(row && fs.existsSync(row.storage_path));
  }

  /**
   * Armazena um buffer por conteúdo (SHA-256) com deduplicação automática.
   * Não incrementa ref_count ainda — ref_count é gerenciado ao criar versão.
   */
  putBlobBuffer(buffer: Buffer, mimeType: string): StoredBlob {
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    return this.storeBlobFromSource(sha256, buffer.byteLength, mimeType, (destPath) => {
      const tmp = `${destPath}.tmp.${randomBytes(6).toString("hex")}`;
      fs.writeFileSync(tmp, buffer);
      fs.renameSync(tmp, destPath);
    });
  }

  putBlobFromFile(filePath: string, mimeType: string, expectedSha?: string): StoredBlob | null {
    const fd = fs.openSync(filePath, "r");
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let size = 0;
    try {
      let read: number;
      while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
        hash.update(buffer.subarray(0, read));
        size += read;
      }
    } finally {
      fs.closeSync(fd);
    }
    const sha256 = hash.digest("hex");
    if (expectedSha && sha256 !== expectedSha) return null;
    return this.storeBlobFromSource(sha256, size, mimeType, (destPath) => {
      fs.copyFileSync(filePath, `${destPath}.tmp`);
      fs.renameSync(`${destPath}.tmp`, destPath);
    });
  }

  private storeBlobFromSource(
    sha256: string,
    sizeBytes: number,
    mimeType: string,
    writeFn: (destPath: string) => void,
  ): StoredBlob {
    const existing = this.database.db
      .prepare(`SELECT sha256, size_bytes, mime_type, storage_path FROM blobs WHERE sha256 = ?`)
      .get(sha256) as
      | { sha256: string; size_bytes: number; mime_type: string; storage_path: string }
      | undefined;

    const absPath = this.getBlobAbsolutePath(sha256);
    if (existing && fs.existsSync(existing.storage_path)) {
      return {
        sha256,
        sizeBytes: existing.size_bytes,
        mimeType: existing.mime_type,
        storagePath: existing.storage_path,
        deduplicated: true,
      };
    }

    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    if (!fs.existsSync(absPath)) {
      writeFn(absPath);
    }

    const now = new Date().toISOString();
    this.database.db
      .prepare(
        `INSERT OR REPLACE INTO blobs (sha256, size_bytes, mime_type, ref_count, storage_path, created_at)
         VALUES (?, ?, ?, COALESCE((SELECT ref_count FROM blobs WHERE sha256 = ?), 0), ?, ?)`,
      )
      .run(sha256, sizeBytes, mimeType, sha256, absPath, now);

    return {
      sha256,
      sizeBytes,
      mimeType,
      storagePath: absPath,
      deduplicated: false,
    };
  }

  incrementBlobRef(sha256: string): void {
    this.database.db.prepare(`UPDATE blobs SET ref_count = ref_count + 1 WHERE sha256 = ?`).run(sha256);
  }

  decrementBlobRefAndGc(sha256: string): void {
    this.database.db.prepare(`UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE sha256 = ?`).run(sha256);
    const row = this.database.db
      .prepare(`SELECT ref_count, storage_path FROM blobs WHERE sha256 = ?`)
      .get(sha256) as { ref_count: number; storage_path: string } | undefined;
    if (row && row.ref_count <= 0) {
      this.database.db.prepare(`DELETE FROM blobs WHERE sha256 = ?`).run(sha256);
      try {
        if (fs.existsSync(row.storage_path)) {
          fs.unlinkSync(row.storage_path);
        }
      } catch {
        // Ignore filesystem race
      }
    }
  }

  // ---- Folders ----

  createFolder(input: { name: string; parentId?: string | null; ownerDeviceId?: string | null }): FolderRecord {
    const cleanName = input.name.trim().replace(/[/\\]+/g, "-");
    if (!cleanName) throw new Error("Nome da pasta não pode ser vazio");

    let parentPath = "";
    if (input.parentId) {
      const parent = this.database.db
        .prepare(`SELECT id, path FROM folders WHERE id = ? AND trashed_at IS NULL`)
        .get(input.parentId) as { id: string; path: string } | undefined;
      if (!parent) throw new Error("Pasta pai não encontrada");
      parentPath = parent.path;
    }

    const fullPath = parentPath ? `${parentPath}/${cleanName}` : `/${cleanName}`;
    const existing = this.database.db
      .prepare(`SELECT id FROM folders WHERE path = ?`)
      .get(fullPath) as { id: string } | undefined;
    if (existing) {
      return this.getFolder(existing.id)!;
    }

    const id = `fld_${randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();
    this.database.db
      .prepare(
        `INSERT INTO folders (id, parent_id, name, path, owner_device_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.parentId ?? null, cleanName, fullPath, input.ownerDeviceId ?? null, now, now);

    return this.getFolder(id)!;
  }

  getFolder(id: string): FolderRecord | null {
    const row = this.database.db
      .prepare(
        `SELECT f.id, f.parent_id, f.name, f.path, f.created_at, f.updated_at, f.trashed_at,
                (SELECT COUNT(*) FROM documents d WHERE d.folder_id = f.id AND d.trashed_at IS NULL) as doc_count
         FROM folders f WHERE f.id = ?`,
      )
      .get(id) as
      | {
          id: string;
          parent_id: string | null;
          name: string;
          path: string;
          created_at: string;
          updated_at: string;
          trashed_at: string | null;
          doc_count: number;
        }
      | undefined;

    if (!row) return null;
    return {
      id: row.id,
      parentId: row.parent_id,
      name: row.name,
      path: row.path,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      trashedAt: row.trashed_at,
      documentCount: row.doc_count,
    };
  }

  listFolders(includeTrashed = false): FolderRecord[] {
    const sql = includeTrashed
      ? `SELECT f.id, f.parent_id, f.name, f.path, f.created_at, f.updated_at, f.trashed_at,
                (SELECT COUNT(*) FROM documents d WHERE d.folder_id = f.id AND d.trashed_at IS NULL) as doc_count
         FROM folders f ORDER BY f.path ASC`
      : `SELECT f.id, f.parent_id, f.name, f.path, f.created_at, f.updated_at, f.trashed_at,
                (SELECT COUNT(*) FROM documents d WHERE d.folder_id = f.id AND d.trashed_at IS NULL) as doc_count
         FROM folders f WHERE f.trashed_at IS NULL ORDER BY f.path ASC`;

    const rows = this.database.db.prepare(sql).all() as Array<{
      id: string;
      parent_id: string | null;
      name: string;
      path: string;
      created_at: string;
      updated_at: string;
      trashed_at: string | null;
      doc_count: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      parentId: row.parent_id,
      name: row.name,
      path: row.path,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      trashedAt: row.trashed_at,
      documentCount: row.doc_count,
    }));
  }

  // ---- Documents & Versioning ----

  saveDocumentFromBlob(input: {
    blob: StoredBlob;
    fileName: string;
    mimeType?: string;
    folderId?: string | null;
    documentId?: string | null;
    changeNote?: string;
    createdByDevice?: string | null;
    manualTags?: string[];
  }): { document: DocumentRecord; version: DocumentVersionRecord; deduplicated: boolean; isNewVersion: boolean } {
    const fileName = input.fileName.trim();
    if (!fileName) throw new Error("Nome do arquivo é obrigatório");
    const mimeType = guessMimeType(fileName, input.mimeType ?? input.blob.mimeType);
    const now = new Date().toISOString();

    // Find existing document by explicit documentId OR same folder + name (active)
    let existingDoc:
      | { id: string; current_version: number; folder_id: string | null }
      | undefined;

    if (input.documentId) {
      existingDoc = this.database.db
        .prepare(`SELECT id, current_version, folder_id FROM documents WHERE id = ?`)
        .get(input.documentId) as { id: string; current_version: number; folder_id: string | null } | undefined;
    } else {
      existingDoc = this.database.db
        .prepare(
          `SELECT id, current_version, folder_id FROM documents
           WHERE name = ? AND COALESCE(folder_id, '') = COALESCE(?, '') AND trashed_at IS NULL`,
        )
        .get(fileName, input.folderId ?? null) as
        | { id: string; current_version: number; folder_id: string | null }
        | undefined;
    }

    let docId: string;
    let versionNumber: number;
    let isNewVersion = false;

    if (existingDoc) {
      docId = existingDoc.id;
      versionNumber = existingDoc.current_version + 1;
      isNewVersion = true;
      this.database.db
        .prepare(
          `UPDATE documents
           SET mime_type = ?, size_bytes = ?, current_version = ?, current_sha256 = ?,
               ocr_status = 'queued', ocr_error = NULL, updated_at = ?, trashed_at = NULL
           WHERE id = ?`,
        )
        .run(mimeType, input.blob.sizeBytes, versionNumber, input.blob.sha256, now, docId);
    } else {
      docId = `doc_${randomBytes(8).toString("hex")}`;
      versionNumber = 1;
      this.database.db
        .prepare(
          `INSERT INTO documents (
             id, folder_id, name, mime_type, size_bytes, current_version, current_sha256,
             doc_type, ocr_status, ocr_text, summary, offline_pinned, created_by_device, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 1, ?, 'outro', 'queued', '', '', 0, ?, ?, ?)`,
        )
        .run(
          docId,
          input.folderId ?? null,
          fileName,
          mimeType,
          input.blob.sizeBytes,
          input.blob.sha256,
          input.createdByDevice ?? null,
          now,
          now,
        );
    }

    const versionId = `ver_${randomBytes(8).toString("hex")}`;
    this.database.db
      .prepare(
        `INSERT INTO document_versions (
           id, document_id, version_number, sha256, size_bytes, mime_type, change_note, created_by_device, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        versionId,
        docId,
        versionNumber,
        input.blob.sha256,
        input.blob.sizeBytes,
        mimeType,
        input.changeNote ?? (isNewVersion ? `Versão ${versionNumber}` : "Upload inicial"),
        input.createdByDevice ?? null,
        now,
      );

    this.incrementBlobRef(input.blob.sha256);

    if (input.manualTags?.length) {
      this.addTagsToDocument(docId, input.manualTags, "manual");
    }

    this.database.reindexDocumentFts(docId);

    return {
      document: this.getDocument(docId)!,
      version: {
        id: versionId,
        documentId: docId,
        versionNumber,
        sha256: input.blob.sha256,
        sizeBytes: input.blob.sizeBytes,
        mimeType,
        changeNote: input.changeNote ?? (isNewVersion ? `Versão ${versionNumber}` : "Upload inicial"),
        createdByDevice: input.createdByDevice ?? null,
        createdAt: now,
      },
      deduplicated: input.blob.deduplicated,
      isNewVersion,
    };
  }

  restoreVersion(documentId: string, versionNumber: number, deviceId?: string | null): {
    document: DocumentRecord;
    version: DocumentVersionRecord;
  } {
    const target = this.database.db
      .prepare(
        `SELECT sha256, size_bytes, mime_type FROM document_versions
         WHERE document_id = ? AND version_number = ?`,
      )
      .get(documentId, versionNumber) as { sha256: string; size_bytes: number; mime_type: string } | undefined;

    if (!target) throw new Error(`Versão ${versionNumber} não encontrada`);

    const doc = this.getDocument(documentId);
    if (!doc) throw new Error("Documento não encontrado");

    const blobPath = this.getBlobAbsolutePath(target.sha256);
    const saved = this.saveDocumentFromBlob({
      blob: {
        sha256: target.sha256,
        sizeBytes: target.size_bytes,
        mimeType: target.mime_type,
        storagePath: blobPath,
        deduplicated: true,
      },
      fileName: doc.name,
      mimeType: target.mime_type,
      folderId: doc.folderId,
      documentId,
      changeNote: `Restaurado da versão v${versionNumber}`,
      createdByDevice: deviceId ?? null,
    });
    return { document: saved.document, version: saved.version };
  }

  addTagsToDocument(documentId: string, tagNames: string[], source: "manual" | "auto"): void {
    const now = new Date().toISOString();
    const palette = ["#2563eb", "#059669", "#d97706", "#7c3aed", "#dc2626", "#0891b2"];
    for (const raw of tagNames) {
      const normalized = raw.trim().toLowerCase().replace(/^#/, "").replace(/\s+/g, "-").slice(0, 40);
      if (!normalized) continue;
      let tag = this.database.db.prepare(`SELECT id FROM tags WHERE name = ?`).get(normalized) as
        | { id: string }
        | undefined;
      if (!tag) {
        const id = `tag_${randomBytes(6).toString("hex")}`;
        const color = palette[normalized.charCodeAt(0) % palette.length];
        this.database.db
          .prepare(`INSERT INTO tags (id, name, color, auto_suggested, created_at) VALUES (?, ?, ?, ?, ?)`)
          .run(id, normalized, color, source === "auto" ? 1 : 0, now);
        tag = { id };
      }
      this.database.db
        .prepare(`INSERT OR IGNORE INTO document_tags (document_id, tag_id, source) VALUES (?, ?, ?)`)
        .run(documentId, tag.id, source);
    }
    this.database.reindexDocumentFts(documentId);
  }

  removeTagFromDocument(documentId: string, tagName: string): void {
    const normalized = tagName.trim().toLowerCase().replace(/^#/, "");
    this.database.db
      .prepare(
        `DELETE FROM document_tags
         WHERE document_id = ? AND tag_id IN (SELECT id FROM tags WHERE name = ?)`,
      )
      .run(documentId, normalized);
    this.database.reindexDocumentFts(documentId);
  }

  getDocument(documentId: string): DocumentRecord | null {
    const row = this.database.db
      .prepare(
        `SELECT d.*,
                (SELECT r.status FROM redundancy_jobs r WHERE r.sha256 = d.current_sha256 ORDER BY r.updated_at DESC LIMIT 1) as redundancy_status
         FROM documents d WHERE d.id = ?`,
      )
      .get(documentId) as Record<string, unknown> | undefined;

    if (!row) return null;
    return this.hydrateDocumentRow(row);
  }

  private hydrateDocumentRow(row: Record<string, unknown>): DocumentRecord {
    const id = String(row.id);
    const tagRows = this.database.db
      .prepare(
        `SELECT t.name, t.color, dt.source FROM tags t
         JOIN document_tags dt ON dt.tag_id = t.id
         WHERE dt.document_id = ?
         ORDER BY t.name ASC`,
      )
      .all(id) as Array<{ name: string; color: string; source: string }>;

    let entities: Record<string, unknown> = {};
    try {
      entities = JSON.parse(String(row.extracted_entities_json || "{}")) as Record<string, unknown>;
    } catch {
      entities = {};
    }

    return {
      id,
      folderId: (row.folder_id as string | null) ?? null,
      name: String(row.name),
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      currentVersion: Number(row.current_version),
      currentSha256: String(row.current_sha256),
      docType: String(row.doc_type),
      detectedDate: (row.detected_date as string | null) ?? null,
      extractedEntities: entities,
      ocrStatus: String(row.ocr_status),
      ocrEngine: (row.ocr_engine as string | null) ?? null,
      ocrError: (row.ocr_error as string | null) ?? null,
      ocrText: String(row.ocr_text ?? ""),
      summary: String(row.summary ?? ""),
      offlinePinned: Boolean(row.offline_pinned),
      createdByDevice: (row.created_by_device as string | null) ?? null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      trashedAt: (row.trashed_at as string | null) ?? null,
      tags: tagRows,
      redundancyStatus: (row.redundancy_status as string | null) ?? "pending",
    };
  }

  listDocuments(filters: {
    folderId?: string | null;
    docType?: string;
    tag?: string;
    trashed?: boolean;
    allowedDocumentIds?: Set<string>;
    allowedFolderIds?: Set<string>;
  } = {}): DocumentRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number | null> = [];

    if (filters.trashed) {
      clauses.push(`d.trashed_at IS NOT NULL`);
    } else {
      clauses.push(`d.trashed_at IS NULL`);
    }

    if (filters.folderId !== undefined) {
      if (filters.folderId === null || filters.folderId === "root") {
        clauses.push(`d.folder_id IS NULL`);
      } else {
        clauses.push(`d.folder_id = ?`);
        params.push(filters.folderId);
      }
    }

    if (filters.docType) {
      clauses.push(`d.doc_type = ?`);
      params.push(filters.docType);
    }

    if (filters.tag) {
      clauses.push(
        `EXISTS (SELECT 1 FROM document_tags dt JOIN tags t ON t.id = dt.tag_id WHERE dt.document_id = d.id AND t.name = ?)`,
      );
      params.push(filters.tag.toLowerCase().replace(/^#/, ""));
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.database.db
      .prepare(
        `SELECT d.*,
                (SELECT r.status FROM redundancy_jobs r WHERE r.sha256 = d.current_sha256 ORDER BY r.updated_at DESC LIMIT 1) as redundancy_status
         FROM documents d ${where}
         ORDER BY d.updated_at DESC`,
      )
      .all(...params) as Array<Record<string, unknown>>;

    let docs = rows.map((r) => this.hydrateDocumentRow(r));
    if (filters.allowedDocumentIds || filters.allowedFolderIds) {
      docs = docs.filter(
        (d) =>
          filters.allowedDocumentIds?.has(d.id) ||
          (d.folderId !== null && filters.allowedFolderIds?.has(d.folderId)),
      );
    }
    return docs;
  }

  listVersions(documentId: string): DocumentVersionRecord[] {
    const rows = this.database.db
      .prepare(
        `SELECT id, document_id, version_number, sha256, size_bytes, mime_type, change_note, created_by_device, created_at
         FROM document_versions
         WHERE document_id = ?
         ORDER BY version_number DESC`,
      )
      .all(documentId) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      documentId: String(r.document_id),
      versionNumber: Number(r.version_number),
      sha256: String(r.sha256),
      sizeBytes: Number(r.size_bytes),
      mimeType: String(r.mime_type),
      changeNote: String(r.change_note),
      createdByDevice: (r.created_by_device as string | null) ?? null,
      createdAt: String(r.created_at),
    }));
  }

  getVersionBlob(documentId: string, versionNumber?: number): {
    sha256: string;
    sizeBytes: number;
    mimeType: string;
    fileName: string;
    storagePath: string;
  } | null {
    const doc = this.database.db
      .prepare(`SELECT name, current_version FROM documents WHERE id = ?`)
      .get(documentId) as { name: string; current_version: number } | undefined;
    if (!doc) return null;

    const verNum = versionNumber ?? doc.current_version;
    const ver = this.database.db
      .prepare(
        `SELECT dv.sha256, dv.size_bytes, dv.mime_type, b.storage_path
         FROM document_versions dv
         JOIN blobs b ON b.sha256 = dv.sha256
         WHERE dv.document_id = ? AND dv.version_number = ?`,
      )
      .get(documentId, verNum) as
      | { sha256: string; size_bytes: number; mime_type: string; storage_path: string }
      | undefined;

    if (!ver || !fs.existsSync(ver.storage_path)) return null;
    return {
      sha256: ver.sha256,
      sizeBytes: ver.size_bytes,
      mimeType: ver.mime_type,
      fileName: doc.name,
      storagePath: ver.storage_path,
    };
  }

  trashDocument(documentId: string): DocumentRecord | null {
    const now = new Date().toISOString();
    const res = this.database.db
      .prepare(`UPDATE documents SET trashed_at = ?, updated_at = ? WHERE id = ? AND trashed_at IS NULL`)
      .run(now, now, documentId);
    if (res.changes === 0) return this.getDocument(documentId);
    this.database.removeDocumentFts(documentId);
    return this.getDocument(documentId);
  }

  restoreDocument(documentId: string): DocumentRecord | null {
    const now = new Date().toISOString();
    this.database.db
      .prepare(`UPDATE documents SET trashed_at = NULL, updated_at = ? WHERE id = ?`)
      .run(now, documentId);
    this.database.reindexDocumentFts(documentId);
    return this.getDocument(documentId);
  }

  purgeDocument(documentId: string): boolean {
    const versions = this.database.db
      .prepare(`SELECT sha256 FROM document_versions WHERE document_id = ?`)
      .all(documentId) as Array<{ sha256: string }>;

    const res = this.database.db.prepare(`DELETE FROM documents WHERE id = ?`).run(documentId);
    if (res.changes === 0) return false;
    this.database.removeDocumentFts(documentId);

    for (const v of versions) {
      this.decrementBlobRefAndGc(v.sha256);
    }
    return true;
  }

  setOfflinePinned(documentId: string, pinned: boolean): DocumentRecord | null {
    const now = new Date().toISOString();
    this.database.db
      .prepare(`UPDATE documents SET offline_pinned = ?, updated_at = ? WHERE id = ?`)
      .run(pinned ? 1 : 0, now, documentId);
    return this.getDocument(documentId);
  }

  // ---- Resumable Chunked Uploads ----

  createUploadSession(input: {
    fileName: string;
    mimeType?: string;
    totalSize: number;
    expectedSha256?: string | null;
    folderId?: string | null;
    documentId?: string | null;
    changeNote?: string;
    createdByDevice?: string | null;
  }): UploadSessionRecord {
    const id = `upl_${randomBytes(10).toString("hex")}`;
    const mimeType = guessMimeType(input.fileName, input.mimeType);
    const now = new Date();
    const expires = new Date(now.getTime() + 6 * 60 * 60 * 1000);
    const tempPath = path.join(this.uploadsDir, `${id}.part`);
    fs.writeFileSync(tempPath, Buffer.alloc(0));

    const expectedSha = input.expectedSha256?.trim().toLowerCase() || null;
    const instantDedupAvailable = Boolean(expectedSha && this.hasBlob(expectedSha));

    this.database.db
      .prepare(
        `INSERT INTO upload_sessions (
           id, folder_id, document_id, file_name, mime_type, total_size, expected_sha256,
           chunk_size, received_bytes, change_note, created_by_device, status, temp_path, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'open', ?, ?, ?)`,
      )
      .run(
        id,
        input.folderId ?? null,
        input.documentId ?? null,
        input.fileName.trim(),
        mimeType,
        input.totalSize,
        expectedSha,
        1024 * 1024,
        input.changeNote ?? "",
        input.createdByDevice ?? null,
        tempPath,
        now.toISOString(),
        expires.toISOString(),
      );

    return {
      id,
      folderId: input.folderId ?? null,
      documentId: input.documentId ?? null,
      fileName: input.fileName.trim(),
      mimeType,
      totalSize: input.totalSize,
      expectedSha256: expectedSha,
      chunkSize: 1024 * 1024,
      receivedBytes: 0,
      status: "open",
      createdAt: now.toISOString(),
      expiresAt: expires.toISOString(),
      instantDedupAvailable,
    };
  }

  getUploadSession(uploadId: string): (UploadSessionRecord & { tempPath: string; changeNote: string; createdByDevice: string | null }) | null {
    const row = this.database.db
      .prepare(`SELECT * FROM upload_sessions WHERE id = ?`)
      .get(uploadId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const expectedSha = (row.expected_sha256 as string | null) ?? null;
    return {
      id: String(row.id),
      folderId: (row.folder_id as string | null) ?? null,
      documentId: (row.document_id as string | null) ?? null,
      fileName: String(row.file_name),
      mimeType: String(row.mime_type),
      totalSize: Number(row.total_size),
      expectedSha256: expectedSha,
      chunkSize: Number(row.chunk_size),
      receivedBytes: Number(row.received_bytes),
      status: String(row.status),
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
      tempPath: String(row.temp_path),
      changeNote: String(row.change_note ?? ""),
      createdByDevice: (row.created_by_device as string | null) ?? null,
      instantDedupAvailable: Boolean(expectedSha && this.hasBlob(expectedSha)),
    };
  }

  appendUploadChunk(
    uploadId: string,
    offset: number,
    chunk: Buffer,
  ): { ok: true; receivedBytes: number; remainingBytes: number } | { ok: false; status: number; error: string } {
    const session = this.getUploadSession(uploadId);
    if (!session) return { ok: false, status: 404, error: "upload_session_not_found" };
    if (session.status !== "open") return { ok: false, status: 409, error: `upload_session_${session.status}` };
    if (offset !== session.receivedBytes) {
      return {
        ok: false,
        status: 409,
        error: `offset_mismatch: expected ${session.receivedBytes}, got ${offset}`,
      };
    }
    if (offset + chunk.byteLength > session.totalSize) {
      return { ok: false, status: 413, error: "chunk_exceeds_total_size" };
    }

    const fd = fs.openSync(session.tempPath, "r+");
    try {
      if (fs.fstatSync(fd).size < offset) return { ok: false, status: 409, error: "upload_data_missing" };
      fs.ftruncateSync(fd, offset);
      let written = 0;
      while (written < chunk.length) {
        written += fs.writeSync(fd, chunk, written, chunk.length - written, offset + written);
      }
    } finally {
      fs.closeSync(fd);
    }
    const newReceived = session.receivedBytes + chunk.byteLength;
    this.database.db
      .prepare(`UPDATE upload_sessions SET received_bytes = ? WHERE id = ?`)
      .run(newReceived, uploadId);

    return {
      ok: true,
      receivedBytes: newReceived,
      remainingBytes: Math.max(0, session.totalSize - newReceived),
    };
  }

  completeUploadSession(
    uploadId: string,
    manualTags?: string[],
  ):
    | {
        ok: true;
        document: DocumentRecord;
        version: DocumentVersionRecord;
        deduplicated: boolean;
        isNewVersion: boolean;
      }
    | { ok: false; status: number; error: string } {
    const session = this.getUploadSession(uploadId);
    if (!session) return { ok: false, status: 404, error: "upload_session_not_found" };
    if (session.status !== "open") return { ok: false, status: 409, error: `upload_session_${session.status}` };

    let blob: StoredBlob;
    if (session.receivedBytes === 0 && session.expectedSha256 && this.hasBlob(session.expectedSha256)) {
      // Instant deduplication: blob already stored in homelab!
      const row = this.database.db
        .prepare(`SELECT sha256, size_bytes, mime_type, storage_path FROM blobs WHERE sha256 = ?`)
        .get(session.expectedSha256) as { sha256: string; size_bytes: number; mime_type: string; storage_path: string };
      if (row.size_bytes !== session.totalSize) return { ok: false, status: 422, error: "size_mismatch" };
      blob = {
        sha256: row.sha256,
        sizeBytes: row.size_bytes,
        mimeType: session.mimeType || row.mime_type,
        storagePath: row.storage_path,
        deduplicated: true,
      };
    } else {
      if (session.receivedBytes !== session.totalSize) {
        return {
          ok: false,
          status: 400,
          error: `incomplete_upload: received ${session.receivedBytes}/${session.totalSize} bytes`,
        };
      }
      const stored = this.putBlobFromFile(session.tempPath, session.mimeType, session.expectedSha256 ?? undefined);
      if (!stored) return { ok: false, status: 422, error: "sha256_mismatch" };
      blob = stored;
    }

    this.database.db.exec("BEGIN");
    let saved: ReturnType<StorageService["saveDocumentFromBlob"]>;
    try {
      saved = this.saveDocumentFromBlob({
        blob,
        fileName: session.fileName,
        mimeType: session.mimeType,
        folderId: session.folderId,
        documentId: session.documentId,
        changeNote: session.changeNote || undefined,
        createdByDevice: session.createdByDevice,
        manualTags,
      });
      this.database.db.prepare(`UPDATE upload_sessions SET status = 'completed' WHERE id = ?`).run(uploadId);
      this.database.db.exec("COMMIT");
    } catch (error) {
      this.database.db.exec("ROLLBACK");
      throw error;
    }
    try {
      fs.rmSync(session.tempPath, { force: true });
    } catch {
      // The committed upload remains readable even if temporary file cleanup failed.
    }

    return { ok: true, ...saved };
  }

  getStorageStats(): {
    documentsCount: number;
    trashedCount: number;
    versionsCount: number;
    uniqueBlobsCount: number;
    logicalBytes: number;
    physicalBytes: number;
    savedByDedupBytes: number;
  } {
    const docStats = this.database.db
      .prepare(
        `SELECT
           SUM(CASE WHEN trashed_at IS NULL THEN 1 ELSE 0 END) as active_docs,
           SUM(CASE WHEN trashed_at IS NOT NULL THEN 1 ELSE 0 END) as trashed_docs
         FROM documents`,
      )
      .get() as { active_docs: number | null; trashed_docs: number | null };

    const verStats = this.database.db
      .prepare(`SELECT COUNT(*) as cnt, COALESCE(SUM(size_bytes), 0) as total_logical FROM document_versions`)
      .get() as { cnt: number; total_logical: number };

    const blobStats = this.database.db
      .prepare(`SELECT COUNT(*) as cnt, COALESCE(SUM(size_bytes), 0) as total_physical FROM blobs`)
      .get() as { cnt: number; total_physical: number };

    const logical = Number(verStats.total_logical ?? 0);
    const physical = Number(blobStats.total_physical ?? 0);
    return {
      documentsCount: Number(docStats.active_docs ?? 0),
      trashedCount: Number(docStats.trashed_docs ?? 0),
      versionsCount: Number(verStats.cnt ?? 0),
      uniqueBlobsCount: Number(blobStats.cnt ?? 0),
      logicalBytes: logical,
      physicalBytes: physical,
      savedByDedupBytes: Math.max(0, logical - physical),
    };
  }

  listTags(): Array<{ id: string; name: string; color: string; autoSuggested: boolean; count: number }> {
    const rows = this.database.db
      .prepare(
        `SELECT t.id, t.name, t.color, t.auto_suggested,
                COUNT(DISTINCT CASE WHEN d.trashed_at IS NULL THEN dt.document_id END) as cnt
         FROM tags t
         LEFT JOIN document_tags dt ON dt.tag_id = t.id
         LEFT JOIN documents d ON d.id = dt.document_id
         GROUP BY t.id
         HAVING cnt > 0
         ORDER BY cnt DESC, t.name ASC`,
      )
      .all() as Array<{ id: string; name: string; color: string; auto_suggested: number; cnt: number }>;

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      color: r.color,
      autoSuggested: Boolean(r.auto_suggested),
      count: Number(r.cnt),
    }));
  }
}
