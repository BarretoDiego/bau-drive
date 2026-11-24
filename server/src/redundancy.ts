import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { promisify } from "node:util";
import type { RedundancyAdapterKind } from "./config.js";
import type { ArquivotecaDb } from "./db.js";
import type { StorageService } from "./storage.js";

const execFileAsync = promisify(execFile);

export interface RedundancyConfigState {
  enabled: boolean;
  adapter: RedundancyAdapterKind;
  dryRun: boolean;
  remote: string;
  encrypted: boolean;
}

export interface RedundancyStatusReport {
  config: RedundancyConfigState;
  counts: {
    queued: number;
    syncing: number;
    synced: number;
    failed: number;
  };
  jobs: Array<{
    id: string;
    sha256: string;
    documentId: string | null;
    adapter: string;
    remotePath: string;
    encrypted: boolean;
    dryRun: boolean;
    status: string;
    attempts: number;
    lastError: string | null;
    syncedAt: string | null;
    updatedAt: string;
  }>;
}

export interface RedundancyAdapter {
  readonly kind: RedundancyAdapterKind;
  syncBlob(input: {
    localPath: string;
    sha256: string;
    remote: string;
    remotePath: string;
    encrypted: boolean;
    dryRun: boolean;
  }): Promise<{ ok: true; info: string } | { ok: false; error: string }>;
}

class DryRunRedundancyAdapter implements RedundancyAdapter {
  readonly kind = "dry_run" as const;

  async syncBlob(input: {
    localPath: string;
    sha256: string;
    remote: string;
    remotePath: string;
    encrypted: boolean;
    dryRun: boolean;
  }): Promise<{ ok: true; info: string } | { ok: false; error: string }> {
    if (!fs.existsSync(input.localPath)) {
      return { ok: false, error: "local_blob_missing" };
    }
    return {
      ok: true,
      info: `dry-run: verified ${input.sha256.slice(0, 12)} -> ${input.remote}/${input.remotePath} (encrypted=${input.encrypted})`,
    };
  }
}

class RcloneRedundancyAdapter implements RedundancyAdapter {
  readonly kind = "rclone" as const;

  async syncBlob(input: {
    localPath: string;
    sha256: string;
    remote: string;
    remotePath: string;
    encrypted: boolean;
    dryRun: boolean;
  }): Promise<{ ok: true; info: string } | { ok: false; error: string }> {
    if (!fs.existsSync(input.localPath)) {
      return { ok: false, error: "local_blob_missing" };
    }
    const remoteName = /^([a-zA-Z0-9_ -]+):/.exec(input.remote)?.[1];
    if (!remoteName) return { ok: false, error: "rclone_remote_required" };
    const target = `${input.remote.replace(/\/$/, "")}/${input.remotePath}`;
    const args = ["copyto", input.localPath, target, "--no-traverse", "--transfers", "1"];
    if (input.dryRun) {
      args.push("--dry-run");
    }
    try {
      if (input.encrypted) {
        const { stdout } = await execFileAsync("rclone", ["listremotes", "--long"], { timeout: 5000 });
        const isCrypt = stdout.split(/\r?\n/).some((line) => {
          const [name, backend] = line.split(/:\s+/, 2);
          return name === remoteName && backend?.trim() === "crypt";
        });
        if (!isCrypt) return { ok: false, error: "rclone_crypt_remote_required" };
      }
      await execFileAsync("rclone", args, { timeout: 60_000 });
      return { ok: true, info: `rclone synced to ${target}` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg.slice(0, 300) };
    }
  }
}

/**
 * Worker assíncrono e plugável de redundância em nuvem externa (Google Drive / S3 / B2 via rclone crypt ou dry-run).
 * Nunca bloqueia uploads, leitura ou busca local no homelab.
 */
export class RedundancyWorker {
  private readonly adapters: Record<RedundancyAdapterKind, RedundancyAdapter> = {
    dry_run: new DryRunRedundancyAdapter(),
    rclone: new RcloneRedundancyAdapter(),
  };

  private active = false;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  private drainResolvers: Array<() => void> = [];
  private state: RedundancyConfigState;

  constructor(
    private readonly database: ArquivotecaDb,
    private readonly storage: StorageService,
    initialConfig: RedundancyConfigState,
  ) {
    this.state = { ...initialConfig };
  }

  start(): void {
    this.stopped = false;
    this.timer = setInterval(() => this.pump(), 4000);
    this.timer.unref();
    if (this.state.enabled) {
      this.pump();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  updateConfig(patch: Partial<RedundancyConfigState>): RedundancyConfigState {
    this.state = { ...this.state, ...patch };
    if (this.state.enabled && !this.stopped) {
      this.enqueueMissingBlobs();
      this.pump();
    }
    return { ...this.state };
  }

  getConfig(): RedundancyConfigState {
    return { ...this.state };
  }

  enqueueBlob(sha256: string, documentId?: string | null): string {
    const remotePath = `blobs/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}${this.state.encrypted ? ".enc" : ""}`;
    const existing = this.database.db
      .prepare(`SELECT id FROM redundancy_jobs WHERE sha256 = ? AND adapter = ? AND remote_path = ?`)
      .get(sha256, this.state.adapter, remotePath) as { id: string } | undefined;

    if (existing) {
      if (this.state.enabled && !this.stopped) {
        queueMicrotask(() => this.pump());
      }
      return existing.id;
    }

    const id = `red_${randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();
    this.database.db
      .prepare(
        `INSERT INTO redundancy_jobs (
           id, sha256, document_id, adapter, remote_path, encrypted, dry_run, status, attempts, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?)`,
      )
      .run(
        id,
        sha256,
        documentId ?? null,
        this.state.adapter,
        remotePath,
        this.state.encrypted ? 1 : 0,
        this.state.dryRun ? 1 : 0,
        now,
        now,
      );

    if (this.state.enabled && !this.stopped) {
      queueMicrotask(() => this.pump());
    }
    return id;
  }

  enqueueMissingBlobs(): number {
    const rows = this.database.db
      .prepare(
        `SELECT b.sha256,
                (SELECT d.id FROM documents d WHERE d.current_sha256 = b.sha256 LIMIT 1) as doc_id
         FROM blobs b`,
      )
      .all() as Array<{ sha256: string; doc_id: string | null }>;

    let queued = 0;
    for (const r of rows) {
      const before = this.database.db
        .prepare(`SELECT COUNT(*) as cnt FROM redundancy_jobs WHERE sha256 = ? AND adapter = ?`)
        .get(r.sha256, this.state.adapter) as { cnt: number };
      if (Number(before.cnt) === 0) {
        this.enqueueBlob(r.sha256, r.doc_id);
        queued += 1;
      }
    }
    return queued;
  }

  pump(): void {
    if (!this.state.enabled || this.stopped || this.active) {
      this.checkDrained();
      return;
    }

    const next = this.database.db
      .prepare(
        `SELECT id, sha256, adapter, remote_path, encrypted, dry_run, attempts
         FROM redundancy_jobs
         WHERE status = 'queued'
         ORDER BY created_at ASC
         LIMIT 1`,
      )
      .get() as
      | {
          id: string;
          sha256: string;
          adapter: RedundancyAdapterKind;
          remote_path: string;
          encrypted: number;
          dry_run: number;
          attempts: number;
        }
      | undefined;

    if (!next) {
      this.checkDrained();
      return;
    }

    this.active = true;
    const now = new Date().toISOString();
    this.database.db
      .prepare(`UPDATE redundancy_jobs SET status = 'syncing', attempts = attempts + 1, updated_at = ? WHERE id = ?`)
      .run(now, next.id);

    void this.runJob(next).finally(() => {
      this.active = false;
      this.pump();
      this.checkDrained();
    });
  }

  private async runJob(job: {
    id: string;
    sha256: string;
    adapter: RedundancyAdapterKind;
    remote_path: string;
    encrypted: number;
    dry_run: number;
    attempts: number;
  }): Promise<void> {
    const adapter = this.adapters[job.adapter] ?? this.adapters.dry_run;
    const localPath = this.storage.getBlobAbsolutePath(job.sha256);
    const result = await adapter.syncBlob({
      localPath,
      sha256: job.sha256,
      remote: this.state.remote,
      remotePath: job.remote_path,
      encrypted: Boolean(job.encrypted),
      dryRun: Boolean(job.dry_run),
    });

    const now = new Date().toISOString();
    if (result.ok) {
      this.database.db
        .prepare(
          `UPDATE redundancy_jobs
           SET status = 'synced', last_error = NULL, synced_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(now, now, job.id);
    } else {
      const nextStatus = job.attempts + 1 < 3 ? "queued" : "failed";
      this.database.db
        .prepare(`UPDATE redundancy_jobs SET status = ?, last_error = ?, updated_at = ? WHERE id = ?`)
        .run(nextStatus, result.error, now, job.id);
    }
  }

  private hasPendingWork(): boolean {
    if (!this.state.enabled) return false;
    const row = this.database.db
      .prepare(`SELECT COUNT(*) as cnt FROM redundancy_jobs WHERE status IN ('queued', 'syncing')`)
      .get() as { cnt: number };
    return Number(row.cnt) > 0 || this.active;
  }

  private checkDrained(): void {
    if (!this.hasPendingWork() && this.drainResolvers.length > 0) {
      const resolvers = this.drainResolvers.splice(0, this.drainResolvers.length);
      for (const resolve of resolvers) resolve();
    }
  }

  async drain(timeoutMs = 15_000): Promise<void> {
    this.pump();
    if (!this.hasPendingWork()) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Redundancy worker drain timed out")), timeoutMs);
      this.drainResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  getStatus(): RedundancyStatusReport {
    const rows = this.database.db
      .prepare(`SELECT status, COUNT(*) as cnt FROM redundancy_jobs GROUP BY status`)
      .all() as Array<{ status: string; cnt: number }>;

    const counts = { queued: 0, syncing: 0, synced: 0, failed: 0 };
    for (const r of rows) {
      if (r.status in counts) {
        counts[r.status as keyof typeof counts] = Number(r.cnt);
      }
    }

    const jobs = this.database.db
      .prepare(
        `SELECT id, sha256, document_id, adapter, remote_path, encrypted, dry_run, status, attempts, last_error, synced_at, updated_at
         FROM redundancy_jobs ORDER BY updated_at DESC LIMIT 50`,
      )
      .all() as Array<Record<string, unknown>>;

    return {
      config: { ...this.state },
      counts,
      jobs: jobs.map((j) => ({
        id: String(j.id),
        sha256: String(j.sha256),
        documentId: (j.document_id as string | null) ?? null,
        adapter: String(j.adapter),
        remotePath: String(j.remote_path),
        encrypted: Boolean(j.encrypted),
        dryRun: Boolean(j.dry_run),
        status: String(j.status),
        attempts: Number(j.attempts),
        lastError: (j.last_error as string | null) ?? null,
        syncedAt: (j.synced_at as string | null) ?? null,
        updatedAt: String(j.updated_at),
      })),
    };
  }
}
