import { randomBytes } from "node:crypto";
import type { ArquivotecaDb } from "../db.js";
import type { StorageService } from "../storage.js";
import { classifyDocument } from "./classifier.js";
import { extractDocumentText } from "./extractor.js";

export interface OcrQueueStatus {
  enabled: boolean;
  lang: string;
  queued: number;
  processing: number;
  done: number;
  failed: number;
  recentJobs: Array<{
    id: string;
    documentId: string;
    versionNumber: number;
    status: string;
    engine: string | null;
    error: string | null;
    updatedAt: string;
  }>;
}

export class OcrQueueWorker {
  private activeCount = 0;
  private stopped = false;
  private drainResolvers: Array<() => void> = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly database: ArquivotecaDb,
    private readonly storage: StorageService,
    private readonly options: { enabled: boolean; lang: string; concurrency: number },
  ) {}

  start(): void {
    this.stopped = false;
    this.pump();
    this.timer = setInterval(() => this.pump(), 2000);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  enqueue(documentId: string, versionNumber: number, sha256: string, mimeType: string): string {
    const id = `ocr_${randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();
    this.database.db
      .prepare(
        `INSERT INTO ocr_jobs (id, document_id, version_number, sha256, mime_type, status, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'queued', 0, ?, ?)`,
      )
      .run(id, documentId, versionNumber, sha256, mimeType, now, now);

    if (this.options.enabled && !this.stopped) {
      queueMicrotask(() => this.pump());
    }
    return id;
  }

  pump(): void {
    if (!this.options.enabled || this.stopped) return;
    while (this.activeCount < this.options.concurrency) {
      const next = this.database.db
        .prepare(
          `SELECT id, document_id, version_number, sha256, mime_type, attempts
           FROM ocr_jobs
           WHERE status = 'queued'
           ORDER BY created_at ASC
           LIMIT 1`,
        )
        .get() as
        | {
            id: string;
            document_id: string;
            version_number: number;
            sha256: string;
            mime_type: string;
            attempts: number;
          }
        | undefined;

      if (!next) break;

      const now = new Date().toISOString();
      const updated = this.database.db
        .prepare(
          `UPDATE ocr_jobs SET status = 'processing', attempts = attempts + 1, updated_at = ?
           WHERE id = ? AND status = 'queued'`,
        )
        .run(now, next.id);

      if (updated.changes === 0) continue;

      this.activeCount += 1;
      void this.processJob(next).finally(() => {
        this.activeCount -= 1;
        this.pump();
        this.checkDrained();
      });
    }
    this.checkDrained();
  }

  private async processJob(job: {
    id: string;
    document_id: string;
    version_number: number;
    sha256: string;
    mime_type: string;
    attempts: number;
  }): Promise<void> {
    const now = () => new Date().toISOString();
    try {
      const doc = this.storage.getDocument(job.document_id);
      if (!doc) {
        this.database.db
          .prepare(`UPDATE ocr_jobs SET status = 'done', engine = 'skipped-deleted', updated_at = ? WHERE id = ?`)
          .run(now(), job.id);
        return;
      }

      const blobPath = this.storage.getBlobAbsolutePath(job.sha256);
      const extraction = await extractDocumentText({
        filePath: blobPath,
        fileName: doc.name,
        mimeType: job.mime_type,
        ocrLang: this.options.lang,
      });

      const classification = classifyDocument(doc.name, extraction.text);

      this.database.db
        .prepare(
          `UPDATE documents
           SET doc_type = ?, detected_date = ?, extracted_entities_json = ?,
               ocr_status = 'done', ocr_engine = ?, ocr_error = ?, ocr_text = ?, summary = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          classification.docType,
          classification.detectedDate,
          JSON.stringify(classification.entities),
          extraction.engine,
          extraction.warning ?? null,
          extraction.text,
          classification.summary,
          now(),
          job.document_id,
        );

      if (classification.suggestedTags.length > 0) {
        this.storage.addTagsToDocument(job.document_id, classification.suggestedTags, "auto");
      } else {
        this.database.reindexDocumentFts(job.document_id);
      }

      this.database.db
        .prepare(`UPDATE ocr_jobs SET status = 'done', engine = ?, error = ?, updated_at = ? WHERE id = ?`)
        .run(extraction.engine, extraction.warning ?? null, now(), job.id);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const nextStatus = job.attempts + 1 < 3 ? "queued" : "failed";
      this.database.db
        .prepare(`UPDATE ocr_jobs SET status = ?, error = ?, updated_at = ? WHERE id = ?`)
        .run(nextStatus, message, now(), job.id);
      this.database.db
        .prepare(`UPDATE documents SET ocr_status = ?, ocr_error = ?, updated_at = ? WHERE id = ?`)
        .run(nextStatus === "failed" ? "failed" : "queued", message, now(), job.document_id);
    }
  }

  private hasPendingWork(): boolean {
    const row = this.database.db
      .prepare(`SELECT COUNT(*) as cnt FROM ocr_jobs WHERE status IN ('queued', 'processing')`)
      .get() as { cnt: number };
    return Number(row.cnt) > 0 || this.activeCount > 0;
  }

  private checkDrained(): void {
    if (!this.hasPendingWork() && this.drainResolvers.length > 0) {
      const resolvers = this.drainResolvers.splice(0, this.drainResolvers.length);
      for (const resolve of resolvers) resolve();
    }
  }

  /** Aguarda todos os jobs OCR pendentes concluírem (útil em testes e scripts de importação). */
  async drain(timeoutMs = 15_000): Promise<void> {
    this.pump();
    if (!this.hasPendingWork()) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("OCR queue drain timed out"));
      }, timeoutMs);
      this.drainResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  getStatus(): OcrQueueStatus {
    const counts = this.database.db
      .prepare(`SELECT status, COUNT(*) as cnt FROM ocr_jobs GROUP BY status`)
      .all() as Array<{ status: string; cnt: number }>;

    const byStatus: Record<string, number> = {};
    for (const c of counts) byStatus[c.status] = Number(c.cnt);

    const recent = this.database.db
      .prepare(
        `SELECT id, document_id, version_number, status, engine, error, updated_at
         FROM ocr_jobs ORDER BY updated_at DESC LIMIT 20`,
      )
      .all() as Array<Record<string, unknown>>;

    return {
      enabled: this.options.enabled,
      lang: this.options.lang,
      queued: byStatus.queued ?? 0,
      processing: byStatus.processing ?? 0,
      done: byStatus.done ?? 0,
      failed: byStatus.failed ?? 0,
      recentJobs: recent.map((r) => ({
        id: String(r.id),
        documentId: String(r.document_id),
        versionNumber: Number(r.version_number),
        status: String(r.status),
        engine: (r.engine as string | null) ?? null,
        error: (r.error as string | null) ?? null,
        updatedAt: String(r.updated_at),
      })),
    };
  }
}
