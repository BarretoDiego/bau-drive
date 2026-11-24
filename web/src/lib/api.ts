import { demoStore } from "./demoStore";
import type {
  ConnectionSession,
  DocumentItem,
  DocumentVersion,
  FolderItem,
  OcrStatusReport,
  RedundancyReport,
  SearchHit,
  ShareItem,
  StorageStats,
} from "./types";

const SESSION_KEY = "arquivoteca_session_v2";

export function loadSavedSession(): ConnectionSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? (JSON.parse(raw) as ConnectionSession) : null;
  } catch {
    return null;
  }
}

export function saveSession(session: ConnectionSession): void {
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

export function clearSession(): void {
  localStorage.removeItem(SESSION_KEY);
}

async function computeFileSha256(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export class ArquivotecaClient {
  private readonly pendingUploads = new Map<string, string>();

  constructor(public readonly session: ConnectionSession) {}

  private url(path: string): string {
    const base = this.session.baseUrl.replace(/\/$/, "");
    return `${base}${path}`;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.session.token}`,
      ...extra,
    };
  }

  private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(this.url(path), {
      ...init,
      redirect: "error",
      headers: {
        ...this.headers(),
        ...(init?.headers as Record<string, string> | undefined),
      },
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      throw new Error(errBody.message || errBody.error || `HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }

  async getStreamUrl(documentId: string, download = false): Promise<string> {
    const { path, ticket } = await this.requestJson<{ path: string; ticket: string }>(
      `/v1/documents/${documentId}/stream-ticket`, { method: "POST" },
    );
    const params = new URLSearchParams({ ticket });
    if (download) params.set("download", "1");
    return this.url(`${path}?${params}`);
  }

  async listFolders(): Promise<FolderItem[]> {
    if (this.session.mode === "demo") return [...demoStore.folders];
    const data = await this.requestJson<{ folders: FolderItem[] }>("/v1/folders");
    return data.folders;
  }

  async createFolder(name: string, parentId?: string | null): Promise<FolderItem> {
    if (this.session.mode === "demo") {
      const folder: FolderItem = {
        id: `demo_fld_${Date.now()}`,
        parentId: parentId ?? null,
        name,
        path: `/${name}`,
        documentCount: 0,
      };
      demoStore.folders.push(folder);
      return folder;
    }
    const data = await this.requestJson<{ folder: FolderItem }>("/v1/folders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, parentId: parentId ?? null }),
    });
    return data.folder;
  }

  async listDocuments(params: {
    folderId?: string | null;
    docType?: string;
    tag?: string;
    trashed?: boolean;
  }): Promise<DocumentItem[]> {
    if (this.session.mode === "demo") {
      return demoStore.documents.filter((d) => {
        if (Boolean(d.trashedAt) !== Boolean(params.trashed)) return false;
        if (params.folderId && d.folderId !== params.folderId) return false;
        if (params.docType && d.docType !== params.docType) return false;
        if (params.tag && !d.tags.some((t) => t.name === params.tag)) return false;
        return true;
      });
    }
    const qs = new URLSearchParams();
    if (params.folderId) qs.set("folderId", params.folderId);
    if (params.docType) qs.set("docType", params.docType);
    if (params.tag) qs.set("tag", params.tag);
    if (params.trashed) qs.set("trashed", "1");
    const data = await this.requestJson<{ documents: DocumentItem[] }>(`/v1/documents?${qs.toString()}`);
    return data.documents;
  }

  async search(query: string, docType?: string, tag?: string): Promise<SearchHit[]> {
    if (this.session.mode === "demo") {
      return demoStore.search(query, docType, tag);
    }
    const qs = new URLSearchParams({ q: query });
    if (docType) qs.set("docType", docType);
    if (tag) qs.set("tag", tag);
    const data = await this.requestJson<{ results: SearchHit[] }>(`/v1/search?${qs.toString()}`);
    return data.results;
  }

  async getDocumentDetail(documentId: string): Promise<{ document: DocumentItem; versions: DocumentVersion[] }> {
    if (this.session.mode === "demo") {
      const doc = demoStore.documents.find((d) => d.id === documentId);
      if (!doc) throw new Error("Documento não encontrado");
      return { document: doc, versions: demoStore.listVersions(documentId) };
    }
    return this.requestJson<{ document: DocumentItem; versions: DocumentVersion[] }>(`/v1/documents/${documentId}`);
  }

  async fetchDocumentBlob(documentId: string, versionNumber?: number): Promise<Blob> {
    if (this.session.mode === "demo") {
      return demoStore.contents.get(documentId) ?? new Blob(["Conteúdo indisponível"], { type: "text/plain" });
    }
    const endpoint = versionNumber
      ? `/v1/documents/${documentId}/versions/${versionNumber}/content`
      : `/v1/documents/${documentId}/content`;
    const res = await fetch(this.url(endpoint), { headers: this.headers() });
    if (!res.ok) throw new Error(`Falha ao carregar documento (${res.status})`);
    return res.blob();
  }

  /**
   * Upload resumível em chunks com deduplicação instantânea SHA-256.
   */
  async uploadFileChunked(input: {
    file: File;
    folderId?: string | null;
    documentId?: string | null;
    changeNote?: string;
    onProgress?: (pct: number, statusLabel: string) => void;
  }): Promise<{ document: DocumentItem; deduplicated: boolean; isNewVersion: boolean }> {
    const sha256 = await computeFileSha256(input.file);
    if (this.session.mode === "demo") {
      input.onProgress?.(60, "Processando OCR local…");
      const text = input.file.type.startsWith("text/") || input.file.name.endsWith(".md") ? await input.file.text() : "";
      const existing = input.documentId
        ? demoStore.documents.find((d) => d.id === input.documentId)
        : undefined;
      const now = new Date().toISOString();
      if (existing) {
        existing.currentVersion += 1;
        existing.sizeBytes = input.file.size;
        existing.currentSha256 = sha256;
        existing.updatedAt = now;
        if (text) existing.ocrText = text;
        demoStore.contents.set(existing.id, input.file);
        input.onProgress?.(100, "Nova versão salva");
        return { document: { ...existing }, deduplicated: false, isNewVersion: true };
      }
      const doc: DocumentItem = {
        id: `demo_doc_${Date.now()}`,
        folderId: input.folderId ?? null,
        name: input.file.name,
        mimeType: input.file.type || "application/octet-stream",
        sizeBytes: input.file.size,
        currentVersion: 1,
        currentSha256: sha256,
        docType: text.toLowerCase().includes("nota fiscal") ? "nota_fiscal" : "outro",
        detectedDate: now.slice(0, 10),
        extractedEntities: {},
        ocrStatus: "done",
        ocrEngine: "demo-client",
        ocrError: null,
        ocrText: text,
        summary: text ? text.slice(0, 160) : `Arquivo ${input.file.name}`,
        offlinePinned: false,
        createdAt: now,
        updatedAt: now,
        trashedAt: null,
        tags: [{ name: "upload", color: "#2563eb", source: "auto" }],
        redundancyStatus: "synced",
      };
      demoStore.documents.unshift(doc);
      demoStore.contents.set(doc.id, input.file);
      input.onProgress?.(100, "Concluído");
      return { document: doc, deduplicated: false, isNewVersion: false };
    }

    input.onProgress?.(5, "Verificando deduplicação SHA-256…");
    type Upload = {
      id: string; chunkSize: number; instantDedupAvailable: boolean; receivedBytes: number; status: string;
    };
    const key = JSON.stringify([sha256, input.file.name, input.folderId ?? null, input.documentId ?? null]);
    const pendingId = this.pendingUploads.get(key);
    const existing = pendingId
      ? await this.requestJson<{ session: Upload }>(`/v1/uploads/${pendingId}`).catch(() => null)
      : null;
    const { session } = existing?.session.status === "open" ? existing : await this.requestJson<{
      session: Upload;
    }>("/v1/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fileName: input.file.name,
        mimeType: input.file.type || "application/octet-stream",
        totalSize: input.file.size,
        expectedSha256: sha256,
        folderId: input.folderId ?? null,
        documentId: input.documentId ?? null,
        changeNote: input.changeNote,
      }),
    });

    this.pendingUploads.set(key, session.id);
    if (session.instantDedupAvailable && session.receivedBytes === 0) {
      input.onProgress?.(90, "Deduplicação instantânea SHA-256!");
    } else {
      const chunkSize = Math.max(256 * 1024, session.chunkSize || 1024 * 1024);
      let offset = session.receivedBytes;
      while (offset < input.file.size) {
        const end = Math.min(offset + chunkSize, input.file.size);
        const slice = await input.file.slice(offset, end).arrayBuffer();
        const res = await fetch(this.url(`/v1/uploads/${session.id}`), {
          method: "PATCH",
          headers: this.headers({
            "Content-Type": "application/octet-stream",
            "Upload-Offset": String(offset),
          }),
          body: slice,
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) throw new Error(`Erro ao enviar chunk no offset ${offset}`);
        offset = end;
        const pct = Math.min(95, Math.round((offset / Math.max(1, input.file.size)) * 90) + 5);
        input.onProgress?.(pct, `Enviando ${(offset / 1024).toFixed(0)} KB…`);
      }
    }

    const done = await this.requestJson<{
      document: DocumentItem;
      deduplicated: boolean;
      isNewVersion: boolean;
    }>(`/v1/uploads/${session.id}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    this.pendingUploads.delete(key);
    input.onProgress?.(100, done.deduplicated ? "Deduplicado no homelab!" : "Enviado para fila OCR");
    return done;
  }

  async updateDocument(
    documentId: string,
    patch: { name?: string; addTags?: string[]; removeTags?: string[]; offlinePinned?: boolean },
  ): Promise<DocumentItem> {
    if (this.session.mode === "demo") {
      const doc = demoStore.documents.find((d) => d.id === documentId);
      if (!doc) throw new Error("Documento não encontrado");
      if (patch.name) doc.name = patch.name;
      if (typeof patch.offlinePinned === "boolean") doc.offlinePinned = patch.offlinePinned;
      if (patch.addTags) {
        for (const t of patch.addTags) {
          if (!doc.tags.some((x) => x.name === t)) doc.tags.push({ name: t, color: "#2563eb", source: "manual" });
        }
      }
      if (patch.removeTags) {
        doc.tags = doc.tags.filter((x) => !patch.removeTags!.includes(x.name));
      }
      return { ...doc };
    }
    const data = await this.requestJson<{ document: DocumentItem }>(`/v1/documents/${documentId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    return data.document;
  }

  async trashDocument(documentId: string, permanent = false): Promise<void> {
    if (this.session.mode === "demo") {
      if (permanent) {
        demoStore.documents = demoStore.documents.filter((d) => d.id !== documentId);
      } else {
        const doc = demoStore.documents.find((d) => d.id === documentId);
        if (doc) doc.trashedAt = new Date().toISOString();
      }
      return;
    }
    await this.requestJson(`/v1/documents/${documentId}${permanent ? "?permanent=1" : ""}`, { method: "DELETE" });
  }

  async restoreDocument(documentId: string): Promise<DocumentItem> {
    if (this.session.mode === "demo") {
      const doc = demoStore.documents.find((d) => d.id === documentId)!;
      doc.trashedAt = null;
      return { ...doc };
    }
    const data = await this.requestJson<{ document: DocumentItem }>(`/v1/documents/${documentId}/restore`, {
      method: "POST",
    });
    return data.document;
  }

  async restoreVersion(documentId: string, versionNumber: number): Promise<DocumentItem> {
    if (this.session.mode === "demo") {
      const doc = demoStore.documents.find((d) => d.id === documentId)!;
      doc.currentVersion += 1;
      return { ...doc };
    }
    const data = await this.requestJson<{ document: DocumentItem }>(
      `/v1/documents/${documentId}/versions/${versionNumber}/restore`,
      { method: "POST" },
    );
    return data.document;
  }

  async listShares(targetId?: string): Promise<ShareItem[]> {
    if (this.session.mode === "demo") {
      return targetId ? demoStore.shares.filter((s) => s.targetId === targetId) : [...demoStore.shares];
    }
    const qs = targetId ? `?targetId=${encodeURIComponent(targetId)}` : "";
    const data = await this.requestJson<{ shares: ShareItem[] }>(`/v1/shares${qs}`);
    return data.shares;
  }

  async createShare(payload: {
    targetType: "document" | "folder";
    targetId: string;
    kind: "tailscale_friend" | "temp_link";
    permission?: "read" | "edit";
    friendLabel?: string;
    friendDeviceId?: string;
    password?: string;
    expiresInHours?: number;
    maxDownloads?: number | null;
  }): Promise<{ share: ShareItem; publicPath?: string }> {
    if (this.session.mode === "demo") {
      const share: ShareItem = {
        id: `demo_shr_${Date.now()}`,
        targetType: payload.targetType,
        targetId: payload.targetId,
        kind: payload.kind,
        permission: payload.permission ?? "read",
        friendLabel: payload.friendLabel ?? null,
        friendDeviceId: payload.friendDeviceId ?? null,
        hasPassword: Boolean(payload.password),
        expiresAt: payload.expiresInHours ? new Date(Date.now() + payload.expiresInHours * 3600_000).toISOString() : null,
        maxDownloads: payload.maxDownloads ?? null,
        downloadCount: 0,
        createdAt: new Date().toISOString(),
      };
      demoStore.shares.unshift(share);
      return { share, publicPath: payload.kind === "temp_link" ? `/v1/public/share/${share.id}` : undefined };
    }
    return this.requestJson<{ share: ShareItem; publicPath?: string }>("/v1/shares", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  async revokeShare(shareId: string): Promise<void> {
    if (this.session.mode === "demo") {
      demoStore.shares = demoStore.shares.filter((s) => s.id !== shareId);
      return;
    }
    await this.requestJson(`/v1/shares/${shareId}`, { method: "DELETE" });
  }

  async getStats(): Promise<{ storage: StorageStats; ocr: OcrStatusReport; redundancy: RedundancyReport }> {
    if (this.session.mode === "demo") {
      const storage = demoStore.getStats();
      return {
        storage,
        ocr: { enabled: true, lang: "por+eng", queued: 0, processing: 0, done: storage.documentsCount, failed: 0, recentJobs: [] },
        redundancy: {
          config: { enabled: true, adapter: "dry_run", dryRun: true, remote: "gdrive-crypt:Arquivoteca", encrypted: true },
          counts: { queued: 0, syncing: 0, synced: storage.uniqueBlobsCount, failed: 0 },
          jobs: [],
        },
      };
    }
    return this.requestJson<{ storage: StorageStats; ocr: OcrStatusReport; redundancy: RedundancyReport }>("/v1/stats");
  }

  async listTags(): Promise<Array<{ name: string; color: string; count: number }>> {
    if (this.session.mode === "demo") {
      const counts = new Map<string, { name: string; color: string; count: number }>();
      for (const doc of demoStore.documents) {
        if (doc.trashedAt) continue;
        for (const t of doc.tags) {
          const cur = counts.get(t.name) ?? { name: t.name, color: t.color, count: 0 };
          cur.count += 1;
          counts.set(t.name, cur);
        }
      }
      return Array.from(counts.values());
    }
    const data = await this.requestJson<{ tags: Array<{ name: string; color: string; count: number }> }>("/v1/tags");
    return data.tags;
  }

  // ---- Admin endpoints ----

  async startPairingSession(): Promise<{ secret: string; uri: string; qrDataUrl: string; expiresAt: string }> {
    return this.requestJson("/v1/admin/pair/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
  }

  async listPendingPairRequests(): Promise<
    Array<{ requestId: string; device: string; platform: string; code: string; formattedCode: string; expiresInSec: number }>
  > {
    const data = await this.requestJson<{
      requests: Array<{
        requestId: string;
        device: string;
        platform: string;
        code: string;
        formattedCode: string;
        expiresInSec: number;
      }>;
    }>("/v1/admin/pair/requests");
    return data.requests;
  }

  async approvePairRequest(requestId: string, role: "owner" | "friend", friendLabel?: string): Promise<void> {
    await this.requestJson("/v1/admin/pair/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId, role, friendLabel }),
    });
  }

  async denyPairRequest(requestId: string): Promise<void> {
    await this.requestJson("/v1/admin/pair/deny", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId }),
    });
  }

  async listDevices(): Promise<Array<{ id: string; name: string; platform: string; role: string; createdAt: string }>> {
    const data = await this.requestJson<{
      devices: Array<{ id: string; name: string; platform: string; role: string; createdAt: string }>;
    }>("/v1/admin/devices");
    return data.devices;
  }

  async revokeDevice(deviceId: string): Promise<void> {
    await this.requestJson(`/v1/admin/devices/${deviceId}`, { method: "DELETE" });
  }

  async updateRedundancyConfig(patch: Partial<RedundancyReport["config"]>): Promise<void> {
    await this.requestJson("/v1/redundancy/config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
  }

  async triggerRedundancySync(): Promise<void> {
    await this.requestJson("/v1/redundancy/sync-now", { method: "POST" });
  }
}
