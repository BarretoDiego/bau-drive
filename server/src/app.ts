import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import QRCode from "qrcode";
import type { ServerConfig } from "./config.js";
import { buildSafeFtsQuery, openDatabase, type ArquivotecaDb } from "./db.js";
import { discoverLocalMeshOrigin } from "./discovery.js";
import { seedDemoLibrary } from "./demo.js";
import { renderPdfPage } from "./ocr/preview.js";
import { OcrQueueWorker } from "./ocr/queue.js";
import {
  PairingManager,
  isLoopbackAddress,
  resolveClientIp,
  type DeviceRole,
  type StoredDevice,
} from "./pairing.js";
import { RedundancyWorker } from "./redundancy.js";
import { SharingService } from "./sharing.js";
import { StorageService, guessMimeType, parseHttpRange } from "./storage.js";

export interface ArquivotecaRuntime {
  app: FastifyInstance;
  config: ServerConfig;
  database: ArquivotecaDb;
  pairing: PairingManager;
  storage: StorageService;
  ocr: OcrQueueWorker;
  sharing: SharingService;
  redundancy: RedundancyWorker;
  close(): Promise<void>;
}

const CAPABILITIES = [
  "content-addressed-storage",
  "sha256-dedup",
  "versioning",
  "resumable-chunk-upload",
  "range-streaming",
  "ocr-pipeline",
  "fts5-search",
  "friend-sharing",
  "temp-share-links",
  "cloud-redundancy",
];

function sendRangeStream(
  req: FastifyRequest,
  reply: FastifyReply,
  blob: { storagePath: string; sizeBytes: number; mimeType: string; sha256: string; fileName: string },
  download: boolean,
) {
  const rangeHeader = req.headers.range;
  const parsedRange = parseHttpRange(rangeHeader, blob.sizeBytes);

  if (parsedRange === "invalid") {
    return reply
      .code(416)
      .header("Content-Range", `bytes */${blob.sizeBytes}`)
      .send({ error: "range_not_satisfiable" });
  }

  const mime = blob.mimeType.split(";")[0].trim().toLowerCase();
  const inlineSafe = /^(application\/pdf|text\/(plain|markdown|csv)|image\/(jpeg|png|gif|webp|avif|bmp))$/.test(mime);
  const disposition = download || !inlineSafe ? "attachment" : "inline";
  const encodedName = encodeURIComponent(Buffer.from(blob.fileName, "utf8").toString("utf8"))
    .replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  reply
    .header("Content-Type", blob.mimeType)
    .header("Accept-Ranges", "bytes")
    .header("ETag", `"${blob.sha256}"`)
    .header("Content-Disposition", `${disposition}; filename*=UTF-8''${encodedName}`)
    .header("X-Content-Type-Options", "nosniff")
    .header("Referrer-Policy", "no-referrer")
    .header("Cache-Control", "private, no-store");

  if (parsedRange) {
    reply
      .code(206)
      .header("Content-Range", `bytes ${parsedRange.start}-${parsedRange.end}/${blob.sizeBytes}`)
      .header("Content-Length", String(parsedRange.length));
    return reply.send(fs.createReadStream(blob.storagePath, { start: parsedRange.start, end: parsedRange.end }));
  }

  reply.code(200).header("Content-Length", String(blob.sizeBytes));
  return reply.send(fs.createReadStream(blob.storagePath));
}

export async function createArquivotecaServer(config: ServerConfig): Promise<ArquivotecaRuntime> {
  const database = openDatabase(config.dataDir);
  const pairing = new PairingManager(config.dataDir);
  const storage = new StorageService(config.dataDir, database);
  const ocr = new OcrQueueWorker(database, storage, {
    enabled: config.ocrEnabled,
    lang: config.ocrLang,
    concurrency: config.ocrConcurrency,
  });
  const sharing = new SharingService(database);
  const redundancy = new RedundancyWorker(database, storage, {
    enabled: config.redundancyEnabled,
    adapter: config.redundancyAdapter,
    dryRun: config.redundancyDryRun,
    remote: config.redundancyRemote,
    encrypted: config.redundancyEncrypted,
  });

  ocr.start();
  redundancy.start();

  if (config.demoMode) {
    await seedDemoLibrary({ storage, ocr, sharing, redundancy, waitForOcr: config.ocrEnabled });
  }

  const startedAt = Date.now();
  const app = Fastify({
    logger: false,
    bodyLimit: 64 * 1024 * 1024, // 64 MiB per chunk/upload
  });

  await app.register(cors, {
    origin: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Authorization",
      "Content-Type",
      "X-Pair-Secret",
      "Upload-Offset",
      "X-File-Name",
      "X-Folder-Id",
      "X-Document-Id",
      "X-Change-Note",
      "X-Share-Password",
      "Range",
    ],
    exposedHeaders: ["Content-Range", "Accept-Ranges", "ETag", "Content-Disposition", "Upload-Offset"],
  });

  // Accept raw binary bodies for chunked/direct uploads
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });

  // ---- Auth helpers ----

  function getAuthenticatedDevice(req: FastifyRequest): StoredDevice | null {
    const authHeader = req.headers.authorization;
    if (authHeader) {
      return pairing.authenticateBearer(authHeader);
    }
    return null;
  }

  function requireDevice(req: FastifyRequest, reply: FastifyReply): StoredDevice | null {
    const dev = getAuthenticatedDevice(req);
    if (!dev) {
      reply.code(401).send({ error: "unauthorized", message: "Pareamento v2 necessário (Bearer token)." });
      return null;
    }
    return dev;
  }

  function requireStreamDevice(req: FastifyRequest, reply: FastifyReply): StoredDevice | null {
    if (req.headers.authorization) return requireDevice(req, reply);
    const ticket = (req.query as { ticket?: string }).ticket;
    const grant = ticket ? streamGrants.get(ticket) : undefined;
    const requestedPath = req.url.split("?")[0];
    if (grant && grant.expiresAt > Date.now() && grant.path === requestedPath) {
      const device = pairing.getDevice(grant.deviceId);
      if (device) return device;
    }
    reply.code(401).send({ error: "stream_authorization_required" });
    return null;
  }

  const streamGrants = new Map<string, { deviceId: string; path: string; expiresAt: number }>();

  function requireAdminOrLoopback(req: FastifyRequest, reply: FastifyReply): boolean {
    const dev = pairing.authenticateBearer(req.headers.authorization);
    if (dev?.role === "owner") return true;
    const xff = req.headers["x-forwarded-for"];
    const origin = req.headers.origin;
    const host = req.headers.host ?? "";
    const localHost = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host);
    const localOrigin = !origin || origin === `http://${host}`;
    if (!xff && localHost && localOrigin && req.headers["sec-fetch-site"] !== "cross-site" && isLoopbackAddress(req.ip)) {
      return true;
    }
    reply.code(403).send({
      error: "admin_required",
      message: "Rotas administrativas exigem acesso local (127.0.0.1) ou dispositivo com perfil owner.",
    });
    return false;
  }

  function canWriteUpload(device: StoredDevice, documentId: string | null, folderId: string | null): boolean {
    if (folderId && !storage.getFolder(folderId)) return false;
    if (!documentId) return sharing.canDeviceEditFolder(device, folderId);
    const document = storage.getDocument(documentId);
    return Boolean(document && !document.trashedAt &&
      sharing.canDeviceEditDocument(device, document.id, document.folderId));
  }

  function requireUpload(id: string, device: StoredDevice, reply: FastifyReply) {
    const session = storage.getUploadSession(id);
    if (!session || session.createdByDevice !== device.id) {
      reply.code(404).send({ error: "upload_session_not_found" });
      return null;
    }
    if (!canWriteUpload(device, session.documentId, session.folderId)) {
      reply.code(403).send({ error: "upload_scope_revoked" });
      return null;
    }
    if (Date.parse(session.expiresAt) < Date.now()) {
      reply.code(410).send({ error: "upload_session_expired" });
      return null;
    }
    return session;
  }

  // ---- Discovery & Health ----

  app.get("/healthz", async () => ({
    ok: true,
    app: "arquivoteca",
    displayName: "Arquivoteca",
    version: config.version,
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
  }));

  app.get("/.well-known/suite-service.json", async () => {
    return {
      suite: "barreto-suite",
      schemaVersion: 1,
      app: "arquivoteca",
      displayName: "Arquivoteca",
      version: config.version,
      pairing: {
        version: 2,
        scheme: "arquivoteca://pair",
        claimPath: "/v1/pair/claim",
      },
      capabilities: CAPABILITIES,
      healthPath: "/healthz",
      license: "AGPL-3.0-or-later",
      minClientVersion: "0.1.0",
      links: {
        repository: "https://github.com/BarretoDiego/arquivoteca",
      },
    };
  });

  // ---- Demo Session (only when ARQUIVOTECA_DEMO_MODE=1) ----

  app.post("/v1/demo/session", async (_req, reply) => {
    if (!config.demoMode) {
      return reply.code(404).send({ error: "demo_mode_disabled" });
    }
    const { device, token } = pairing.issueDirectDevice("Demo Reviewer", "web", "owner");
    return {
      token,
      deviceId: device.id,
      role: device.role,
      serverName: config.serverName,
      demoMode: true,
    };
  });

  // ---- Pairing v2 (Dita Standard) ----

  app.post("/v1/pair/claim", async (req, reply) => {
    const body = (req.body ?? {}) as {
      secret?: string;
      device?: string;
      platform?: string;
      nonce?: string;
    };
    const clientIp = resolveClientIp(req.ip, req.headers["x-forwarded-for"]);
    const result = pairing.submitClaim({
      secret: body.secret ?? "",
      device: body.device ?? "",
      platform: body.platform ?? "unknown",
      nonce: body.nonce ?? "",
      clientIp,
    });
    if (!result.ok) {
      return reply.code(result.status).send({ error: result.error });
    }
    return reply.code(202).send({
      requestId: result.requestId,
      code: result.code,
      expiresInSec: result.expiresInSec,
    });
  });

  app.get<{ Params: { requestId: string } }>("/v1/pair/claim/:requestId", async (req, reply) => {
    const clientIp = resolveClientIp(req.ip, req.headers["x-forwarded-for"]);
    const secretHeader = req.headers["x-pair-secret"] as string | undefined;
    const result = pairing.pollClaim(req.params.requestId, secretHeader, clientIp);
    if (!result.ok) {
      return reply.code(result.status).send({ error: result.error });
    }
    reply.header("Cache-Control", "no-store");
    return result.payload;
  });

  app.post<{ Params: { requestId: string } }>("/v1/pair/claim/:requestId/ack", async (req, reply) => {
    const secretHeader = req.headers["x-pair-secret"] as string | undefined;
    const result = pairing.ackClaim(req.params.requestId, secretHeader);
    if (!result.ok) {
      return reply.code(result.status).send({ error: result.error });
    }
    return { ok: true };
  });

  app.get("/v1/pair", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    return {
      name: config.serverName,
      app: "arquivoteca",
      version: config.version,
      deviceId: dev.id,
      deviceName: dev.name,
      role: dev.role,
      capabilities: CAPABILITIES,
    };
  });

  // ---- Admin Pairing & Devices (loopback or owner Bearer) ----

  app.post("/v1/admin/pair/start", async (req, reply) => {
    if (!requireAdminOrLoopback(req, reply)) return;
    const body = (req.body ?? {}) as { name?: string; urls?: string[]; fp?: string };
    let urls = body.urls?.length ? body.urls : config.publicUrls;
    if (!urls.length) {
      const meshUrl = await discoverLocalMeshOrigin();
      if (meshUrl) urls = [meshUrl];
    }
    if (!urls.length) {
      return reply.code(400).send({ error: "Configure ARQUIVOTECA_PUBLIC_URLS ou habilite MagicDNS antes de gerar o convite." });
    }
    const fp = body.fp ?? config.lanTlsFingerprint;
    try {
      const session = pairing.startSession({
        name: body.name?.trim() || config.serverName,
        urls,
        fp,
      });
      const qrDataUrl = await QRCode.toDataURL(session.uri, { margin: 1, width: 280 });
      return {
        secret: session.secret,
        uri: session.uri,
        qrDataUrl,
        expiresAt: new Date(session.expiresAt).toISOString(),
      };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/v1/admin/pair/requests", async (req, reply) => {
    if (!requireAdminOrLoopback(req, reply)) return;
    return { requests: pairing.listPendingClaims() };
  });

  app.post("/v1/admin/pair/approve", async (req, reply) => {
    if (!requireAdminOrLoopback(req, reply)) return;
    const body = (req.body ?? {}) as { requestId?: string; role?: DeviceRole; friendLabel?: string };
    if (!body.requestId) return reply.code(400).send({ error: "requestId_required" });
    const role: DeviceRole = body.role === "friend" ? "friend" : "owner";
    const result = pairing.approveClaim(body.requestId, role, body.friendLabel);
    if (!result.ok) {
      return reply.code(result.status).send({ error: result.error });
    }
    return {
      ok: true,
      device: {
        id: result.device.id,
        name: result.device.name,
        platform: result.device.platform,
        role: result.device.role,
        friendLabel: result.device.friendLabel,
      },
    };
  });

  app.post("/v1/admin/pair/deny", async (req, reply) => {
    if (!requireAdminOrLoopback(req, reply)) return;
    const body = (req.body ?? {}) as { requestId?: string };
    if (!body.requestId) return reply.code(400).send({ error: "requestId_required" });
    const result = pairing.denyClaim(body.requestId);
    if (!result.ok) {
      return reply.code(result.status).send({ error: result.error });
    }
    return { ok: true };
  });

  app.get("/v1/admin/devices", async (req, reply) => {
    if (!requireAdminOrLoopback(req, reply)) return;
    return { devices: pairing.listDevices() };
  });

  app.delete<{ Params: { id: string } }>("/v1/admin/devices/:id", async (req, reply) => {
    if (!requireAdminOrLoopback(req, reply)) return;
    const removed = pairing.revokeDevice(req.params.id);
    if (!removed) return reply.code(404).send({ error: "device_not_found" });
    return { ok: true };
  });

  // ---- Folders ----

  app.get("/v1/folders", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    let folders = storage.listFolders(false);
    if (dev.role === "friend") {
      const scope = sharing.getFriendScope(dev);
      folders = folders.filter((f) => scope.allowedFolderIds.has(f.id));
    }
    return { folders };
  });

  app.post("/v1/folders", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    const body = (req.body ?? {}) as { name?: string; parentId?: string | null };
    if (!body.name?.trim()) return reply.code(400).send({ error: "folder_name_required" });
    if (dev.role === "friend" && !sharing.canDeviceEditFolder(dev, body.parentId ?? null)) {
      return reply.code(403).send({ error: "forbidden_for_friend" });
    }
    try {
      const folder = storage.createFolder({
        name: body.name,
        parentId: body.parentId ?? null,
        ownerDeviceId: dev.id,
      });
      return reply.code(201).send({ folder });
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- Documents ----

  app.get("/v1/documents", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    const q = req.query as {
      folderId?: string;
      docType?: string;
      tag?: string;
      trashed?: string;
    };
    const trashed = q.trashed === "1" || q.trashed === "true";
    if (trashed && dev.role === "friend") {
      return { documents: [] };
    }

    const scope = dev.role === "friend" ? sharing.getFriendScope(dev) : null;
    const documents = storage.listDocuments({
      folderId: q.folderId !== undefined ? (q.folderId === "" ? undefined : q.folderId) : undefined,
      docType: q.docType || undefined,
      tag: q.tag || undefined,
      trashed,
      allowedDocumentIds: scope?.allowedDocumentIds,
      allowedFolderIds: scope?.allowedFolderIds,
    });
    return { documents };
  });

  app.get<{ Params: { id: string } }>("/v1/documents/:id", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    const doc = storage.getDocument(req.params.id);
    if (!doc || (doc.trashedAt && dev.role !== "owner")) return reply.code(404).send({ error: "document_not_found" });
    if (!sharing.canDeviceReadDocument(dev, doc.id, doc.folderId)) {
      return reply.code(403).send({ error: "forbidden" });
    }
    const versions = storage.listVersions(doc.id);
    return { document: doc, versions };
  });

  /**
   * Upload direto (single-shot) — aceita JSON `{ fileName, mimeType, contentBase64, folderId?, documentId?, tags?, changeNote? }`
   * ou binary `application/octet-stream` com headers `X-File-Name`, `X-Folder-Id`, `X-Document-Id`.
   */
  app.post("/v1/documents/upload", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;

    let fileName: string;
    let mimeType: string | undefined;
    let folderId: string | null = null;
    let documentId: string | null = null;
    let changeNote: string | undefined;
    let manualTags: string[] | undefined;
    let buffer: Buffer;

    if (Buffer.isBuffer(req.body)) {
      fileName = String(req.headers["x-file-name"] ?? "").trim();
      mimeType = String(req.headers["content-type"] ?? "application/octet-stream");
      folderId = req.headers["x-folder-id"] ? String(req.headers["x-folder-id"]) : null;
      documentId = req.headers["x-document-id"] ? String(req.headers["x-document-id"]) : null;
      changeNote = req.headers["x-change-note"] ? String(req.headers["x-change-note"]) : undefined;
      buffer = req.body;
    } else {
      const body = (req.body ?? {}) as {
        fileName?: string;
        mimeType?: string;
        contentBase64?: string;
        contentText?: string;
        folderId?: string | null;
        documentId?: string | null;
        changeNote?: string;
        tags?: string[];
      };
      fileName = body.fileName?.trim() ?? "";
      mimeType = body.mimeType;
      folderId = body.folderId ?? null;
      documentId = body.documentId ?? null;
      changeNote = body.changeNote;
      manualTags = body.tags;
      if (body.contentBase64 !== undefined) {
        buffer = Buffer.from(body.contentBase64, "base64");
      } else if (body.contentText !== undefined) {
        buffer = Buffer.from(body.contentText, "utf8");
      } else {
        return reply.code(400).send({ error: "content_required" });
      }
    }

    if (!fileName) return reply.code(400).send({ error: "fileName_required" });

    if (!canWriteUpload(dev, documentId, folderId)) {
      return reply.code(403).send({ error: "forbidden_write" });
    }

    const resolvedMime = guessMimeType(fileName, mimeType);
    const blob = storage.putBlobBuffer(buffer, resolvedMime);
    const saved = storage.saveDocumentFromBlob({
      blob,
      fileName,
      mimeType: resolvedMime,
      folderId,
      documentId,
      changeNote,
      createdByDevice: dev.id,
      manualTags,
    });

    const ocrJobId = ocr.enqueue(
      saved.document.id,
      saved.version.versionNumber,
      saved.version.sha256,
      saved.version.mimeType,
    );
    const redundancyJobId = redundancy.enqueueBlob(saved.version.sha256, saved.document.id);

    return reply.code(201).send({
      document: saved.document,
      version: saved.version,
      deduplicated: saved.deduplicated,
      isNewVersion: saved.isNewVersion,
      ocrJobId,
      redundancyJobId,
    });
  });

  // ---- Resumable Chunked Uploads ----

  app.post("/v1/uploads", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    const body = (req.body ?? {}) as {
      fileName?: string;
      mimeType?: string;
      totalSize?: number;
      expectedSha256?: string;
      folderId?: string | null;
      documentId?: string | null;
      changeNote?: string;
    };
    if (!body.fileName?.trim() || typeof body.totalSize !== "number" || !Number.isSafeInteger(body.totalSize) || body.totalSize < 0) {
      return reply.code(400).send({ error: "invalid_upload_session_params" });
    }
    if (!canWriteUpload(dev, body.documentId ?? null, body.folderId ?? null)) {
      return reply.code(403).send({ error: "forbidden_write" });
    }

    const session = storage.createUploadSession({
      fileName: body.fileName,
      mimeType: body.mimeType,
      totalSize: body.totalSize,
      expectedSha256: dev.role === "owner" ? body.expectedSha256 : undefined,
      folderId: body.folderId ?? null,
      documentId: body.documentId ?? null,
      changeNote: body.changeNote,
      createdByDevice: dev.id,
    });
    return reply.code(201).send({ session });
  });

  app.get<{ Params: { id: string } }>("/v1/uploads/:id", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    const session = requireUpload(req.params.id, dev, reply);
    if (!session) return;
    const { tempPath: _hidden, ...publicSession } = session;
    return { session: publicSession };
  });

  app.patch<{ Params: { id: string } }>("/v1/uploads/:id", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    if (!requireUpload(req.params.id, dev, reply)) return;
    const rawOffset = req.headers["upload-offset"];
    const offset = rawOffset !== undefined ? Number(rawOffset) : 0;
    if (!Number.isInteger(offset) || offset < 0) {
      return reply.code(400).send({ error: "invalid_upload_offset" });
    }
    let chunk: Buffer;
    if (Buffer.isBuffer(req.body)) {
      chunk = req.body;
    } else if (typeof req.body === "string") {
      chunk = Buffer.from(req.body, "utf8");
    } else if (req.body && typeof req.body === "object" && "chunkBase64" in req.body) {
      chunk = Buffer.from(String((req.body as { chunkBase64: string }).chunkBase64), "base64");
    } else {
      return reply.code(400).send({ error: "chunk_body_required" });
    }

    const result = storage.appendUploadChunk(req.params.id, offset, chunk);
    if (!result.ok) {
      return reply.code(result.status).send({ error: result.error });
    }
    reply.header("Upload-Offset", String(result.receivedBytes));
    return result;
  });

  app.post<{ Params: { id: string } }>("/v1/uploads/:id/complete", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    if (!requireUpload(req.params.id, dev, reply)) return;
    const body = (req.body ?? {}) as { tags?: string[] };
    const result = storage.completeUploadSession(req.params.id, body.tags);
    if (!result.ok) {
      return reply.code(result.status).send({ error: result.error });
    }
    const ocrJobId = ocr.enqueue(
      result.document.id,
      result.version.versionNumber,
      result.version.sha256,
      result.version.mimeType,
    );
    const redundancyJobId = redundancy.enqueueBlob(result.version.sha256, result.document.id);
    return reply.code(201).send({
      document: result.document,
      version: result.version,
      deduplicated: result.deduplicated,
      isNewVersion: result.isNewVersion,
      ocrJobId,
      redundancyJobId,
    });
  });

  // ---- Document metadata, tags, offline pin, trash & restore ----

  app.patch<{ Params: { id: string } }>("/v1/documents/:id", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    const doc = storage.getDocument(req.params.id);
    if (!doc) return reply.code(404).send({ error: "document_not_found" });
    if (!sharing.canDeviceEditDocument(dev, doc.id, doc.folderId)) {
      return reply.code(403).send({ error: "forbidden" });
    }

    const body = (req.body ?? {}) as {
      name?: string;
      folderId?: string | null;
      addTags?: string[];
      removeTags?: string[];
      offlinePinned?: boolean;
      docType?: string;
    };
    if (body.folderId !== undefined && body.folderId !== doc.folderId &&
        (!sharing.canDeviceEditFolder(dev, body.folderId) || (body.folderId && !storage.getFolder(body.folderId)))) {
      return reply.code(403).send({ error: "forbidden_destination" });
    }
    const now = new Date().toISOString();

    if (body.name && body.name.trim()) {
      database.db
        .prepare(`UPDATE documents SET name = ?, updated_at = ? WHERE id = ?`)
        .run(body.name.trim(), now, doc.id);
    }
    if (body.folderId !== undefined) {
      database.db
        .prepare(`UPDATE documents SET folder_id = ?, updated_at = ? WHERE id = ?`)
        .run(body.folderId, now, doc.id);
    }
    if (body.docType) {
      database.db
        .prepare(`UPDATE documents SET doc_type = ?, updated_at = ? WHERE id = ?`)
        .run(body.docType, now, doc.id);
    }
    if (typeof body.offlinePinned === "boolean") {
      storage.setOfflinePinned(doc.id, body.offlinePinned);
    }
    if (body.addTags?.length) {
      storage.addTagsToDocument(doc.id, body.addTags, "manual");
    }
    if (body.removeTags?.length) {
      for (const t of body.removeTags) storage.removeTagFromDocument(doc.id, t);
    }
    database.reindexDocumentFts(doc.id);
    return { document: storage.getDocument(doc.id) };
  });

  app.delete<{ Params: { id: string } }>("/v1/documents/:id", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    const doc = storage.getDocument(req.params.id);
    if (!doc) return reply.code(404).send({ error: "document_not_found" });
    if (dev.role !== "owner") {
      return reply.code(403).send({ error: "owner_required" });
    }
    const permanent = (req.query as { permanent?: string }).permanent === "1";
    if (permanent) {
      storage.purgeDocument(doc.id);
      return { ok: true, purged: true };
    }
    const trashed = storage.trashDocument(doc.id);
    return { ok: true, document: trashed };
  });

  app.post<{ Params: { id: string } }>("/v1/documents/:id/restore", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    if (dev.role !== "owner") return reply.code(403).send({ error: "owner_required" });
    const restored = storage.restoreDocument(req.params.id);
    if (!restored) return reply.code(404).send({ error: "document_not_found" });
    return { document: restored };
  });

  // ---- Range Streaming & Versions ----
  app.post<{ Params: { id: string }; Body: { version?: number } }>("/v1/documents/:id/stream-ticket", async (req, reply) => {
    const device = requireDevice(req, reply);
    if (!device) return;
    const doc = storage.getDocument(req.params.id);
    if (!doc || (doc.trashedAt && device.role !== "owner")) return reply.code(404).send({ error: "document_not_found" });
    if (!sharing.canDeviceReadDocument(device, doc.id, doc.folderId)) return reply.code(403).send({ error: "forbidden" });
    const version = req.body?.version;
    if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) {
      return reply.code(400).send({ error: "invalid_version" });
    }
    const path = `/v1/documents/${doc.id}${version === undefined ? "" : `/versions/${version}`}/content`;
    const now = Date.now();
    for (const [id, grant] of streamGrants) {
      if (grant.expiresAt <= now) streamGrants.delete(id);
    }
    if (streamGrants.size >= 4096) return reply.code(503).send({ error: "stream_ticket_capacity" });
    const ticket = randomBytes(24).toString("hex");
    streamGrants.set(ticket, { deviceId: device.id, path, expiresAt: now + 60 * 60 * 1000 });
    return reply.header("Cache-Control", "no-store").send({ path, ticket });
  });


  app.get<{ Params: { id: string } }>("/v1/documents/:id/content", async (req, reply) => {
    const dev = requireStreamDevice(req, reply);
    if (!dev) return;
    const doc = storage.getDocument(req.params.id);
    if (!doc || (doc.trashedAt && dev.role !== "owner")) return reply.code(404).send({ error: "document_not_found" });
    if (!sharing.canDeviceReadDocument(dev, doc.id, doc.folderId)) {
      return reply.code(403).send({ error: "forbidden" });
    }
    const blob = storage.getVersionBlob(doc.id);
    if (!blob) return reply.code(404).send({ error: "blob_not_found" });
    const download = (req.query as { download?: string }).download === "1";
    return sendRangeStream(req, reply, blob, download);
  });

  let activePdfPreviews = 0;
  app.get<{ Params: { id: string; page: string }; Querystring: { version?: string } }>(
    "/v1/documents/:id/preview/:page", async (req, reply) => {
      const device = requireDevice(req, reply);
      if (!device) return;
      const doc = storage.getDocument(req.params.id);
      if (!doc || (doc.trashedAt && device.role !== "owner")) {
        return reply.code(404).send({ error: "document_not_found" });
      }
      if (!sharing.canDeviceReadDocument(device, doc.id, doc.folderId)) {
        return reply.code(403).send({ error: "forbidden" });
      }
      const page = Number(req.params.page);
      const version = req.query.version === undefined ? undefined : Number(req.query.version);
      if (!Number.isSafeInteger(page) || page < 1 || (version !== undefined &&
          (!Number.isSafeInteger(version) || version < 1))) return reply.code(400).send({ error: "invalid_page" });
      const blob = storage.getVersionBlob(doc.id, version);
      if (blob?.mimeType !== "application/pdf") return reply.code(404).send({ error: "pdf_not_found" });
      if (activePdfPreviews >= 2) return reply.code(503).send({ error: "preview_busy" });
      activePdfPreviews++;
      try {
        const png = await renderPdfPage(blob.storagePath, page);
        if (!png.length) return reply.code(404).send({ error: "page_not_found" });
        return reply.type("image/png").header("Cache-Control", "private, no-store").send(png);
      } catch (error) {
        const failure = error as { code?: number | string; stderr?: Buffer };
        if (failure.code === "ENOENT") return reply.code(503).send({ error: "pdf_renderer_unavailable" });
        if (failure.stderr?.toString().includes("Wrong page range")) {
          return reply.code(404).send({ error: "page_not_found" });
        }
        return reply.code(422).send({ error: "preview_unavailable" });
      } finally {
        activePdfPreviews--;
      }
    },
  );

  app.get<{ Params: { id: string } }>("/v1/documents/:id/versions", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    const doc = storage.getDocument(req.params.id);
    if (!doc || (doc.trashedAt && dev.role !== "owner")) return reply.code(404).send({ error: "document_not_found" });
    if (!sharing.canDeviceReadDocument(dev, doc.id, doc.folderId)) {
      return reply.code(403).send({ error: "forbidden" });
    }
    return { versions: storage.listVersions(doc.id) };
  });

  app.get<{ Params: { id: string; ver: string } }>("/v1/documents/:id/versions/:ver/content", async (req, reply) => {
    const dev = requireStreamDevice(req, reply);
    if (!dev) return;
    const doc = storage.getDocument(req.params.id);
    if (!doc || (doc.trashedAt && dev.role !== "owner")) return reply.code(404).send({ error: "document_not_found" });
    if (!sharing.canDeviceReadDocument(dev, doc.id, doc.folderId)) {
      return reply.code(403).send({ error: "forbidden" });
    }
    const verNum = Number(req.params.ver);
    const blob = storage.getVersionBlob(doc.id, verNum);
    if (!blob) return reply.code(404).send({ error: "version_not_found" });
    const download = (req.query as { download?: string }).download === "1";
    return sendRangeStream(req, reply, blob, download);
  });

  app.post<{ Params: { id: string; ver: string } }>("/v1/documents/:id/versions/:ver/restore", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    const doc = storage.getDocument(req.params.id);
    if (!doc) return reply.code(404).send({ error: "document_not_found" });
    if (!sharing.canDeviceEditDocument(dev, doc.id, doc.folderId)) {
      return reply.code(403).send({ error: "forbidden" });
    }
    try {
      const restored = storage.restoreVersion(doc.id, Number(req.params.ver), dev.id);
      const ocrJobId = ocr.enqueue(
        restored.document.id,
        restored.version.versionNumber,
        restored.version.sha256,
        restored.version.mimeType,
      );
      return { ...restored, ocrJobId };
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { id: string } }>("/v1/documents/:id/ocr/reprocess", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    const doc = storage.getDocument(req.params.id);
    if (!doc) return reply.code(404).send({ error: "document_not_found" });
    if (!sharing.canDeviceEditDocument(dev, doc.id, doc.folderId)) {
      return reply.code(403).send({ error: "forbidden" });
    }
    const ocrJobId = ocr.enqueue(doc.id, doc.currentVersion, doc.currentSha256, doc.mimeType);
    return { ok: true, ocrJobId };
  });

  // ---- Full-Text Search (SQLite FTS5) ----

  app.get("/v1/search", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    const q = req.query as { q?: string; docType?: string; tag?: string; limit?: string };
    const safeFts = buildSafeFtsQuery(q.q ?? "");
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 30));

    if (!safeFts) {
      const scope = dev.role === "friend" ? sharing.getFriendScope(dev) : null;
      const docs = storage.listDocuments({
        docType: q.docType || undefined,
        tag: q.tag || undefined,
        allowedDocumentIds: scope?.allowedDocumentIds,
        allowedFolderIds: scope?.allowedFolderIds,
      });
      return {
        query: q.q ?? "",
        results: docs.slice(0, limit).map((document) => ({
          document,
          snippet: document.summary,
          rank: 0,
        })),
      };
    }

    const scope = dev.role === "friend" ? sharing.getFriendScope(dev) : null;
    const tag = q.tag?.toLowerCase().replace(/^#/, "") || null;
    const rows = database.db
      .prepare(
        `SELECT f.document_id,
                snippet(documents_fts, 4, '<mark>', '</mark>', '…', 20) as content_snippet,
                snippet(documents_fts, 1, '<mark>', '</mark>', '…', 10) as title_snippet,
                bm25(documents_fts) as score
         FROM documents_fts f
         JOIN documents d ON d.id = f.document_id
         WHERE documents_fts MATCH ? AND d.trashed_at IS NULL
           AND (? IS NULL OR d.doc_type = ?)
           AND (? IS NULL OR EXISTS (
             SELECT 1 FROM document_tags dt JOIN tags t ON t.id = dt.tag_id
             WHERE dt.document_id = d.id AND t.name = ?
           ))
           AND (? = 1 OR d.id IN (SELECT value FROM json_each(?))
                OR d.folder_id IN (SELECT value FROM json_each(?)))
         ORDER BY score ASC
         LIMIT ?`,
      )
      .all(safeFts, q.docType ?? null, q.docType ?? null, tag, tag, scope ? 0 : 1,
        JSON.stringify([...(scope?.allowedDocumentIds ?? [])]),
        JSON.stringify([...(scope?.allowedFolderIds ?? [])]), Math.floor(limit)) as Array<{
      document_id: string;
      content_snippet: string;
      title_snippet: string;
      score: number;
    }>;

    const results = rows.flatMap((row) => {
      const document = storage.getDocument(row.document_id);
      return document ? [{
        document,
        snippet: (row.content_snippet.includes("<mark>") ? row.content_snippet : row.title_snippet) ||
          row.content_snippet || document.summary,
        rank: Number(row.score),
      }] : [];
    });

    return { query: q.q ?? "", results };
  });

  // ---- Tags, Stats & OCR Status ----

  app.get("/v1/tags", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    if (dev.role === "owner") return { tags: storage.listTags() };
    const scope = sharing.getFriendScope(dev);
    const documents = storage.listDocuments({
      allowedDocumentIds: scope.allowedDocumentIds, allowedFolderIds: scope.allowedFolderIds,
    });
    const tags = new Map<string, { name: string; color: string; count: number }>();
    for (const document of documents) {
      for (const tag of document.tags) {
        const entry = tags.get(tag.name);
        if (entry) entry.count++;
        else tags.set(tag.name, { name: tag.name, color: tag.color, count: 1 });
      }
    }
    return { tags: [...tags.values()] };
  });

  app.get("/v1/stats", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    if (dev.role !== "owner") return reply.code(403).send({ error: "owner_required" });
    return {
      storage: storage.getStorageStats(),
      ocr: ocr.getStatus(),
      redundancy: redundancy.getStatus(),
    };
  });

  app.get("/v1/ocr/status", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    if (dev.role !== "owner") return reply.code(403).send({ error: "owner_required" });
    return ocr.getStatus();
  });

  // ---- Sharing (Tailscale Friends + Temporary Password-Protected Links) ----

  app.get("/v1/shares", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    if (dev.role !== "owner") return reply.code(403).send({ error: "owner_required" });
    const targetId = (req.query as { targetId?: string }).targetId;
    return { shares: sharing.listShares(targetId) };
  });

  app.post("/v1/shares", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    if (dev.role !== "owner") return reply.code(403).send({ error: "owner_required" });

    const body = (req.body ?? {}) as {
      targetType?: "document" | "folder";
      targetId?: string;
      kind?: "tailscale_friend" | "temp_link";
      permission?: "read" | "edit";
      friendLabel?: string;
      friendDeviceId?: string;
      password?: string;
      expiresInHours?: number | null;
      maxDownloads?: number | null;
    };

    if (!body.targetType || !body.targetId || !body.kind) {
      return reply.code(400).send({ error: "targetType_targetId_kind_required" });
    }
    if (body.targetType === "document" && !storage.getDocument(body.targetId)) {
      return reply.code(404).send({ error: "document_not_found" });
    }
    if (body.targetType === "folder" && !storage.getFolder(body.targetId)) {
      return reply.code(404).send({ error: "folder_not_found" });
    }

    const created = sharing.createShare({
      targetType: body.targetType,
      targetId: body.targetId,
      kind: body.kind,
      permission: body.permission ?? "read",
      friendLabel: body.friendLabel,
      friendDeviceId: body.friendDeviceId,
      password: body.password,
      expiresInHours: body.expiresInHours ?? (body.kind === "temp_link" ? 72 : null),
      maxDownloads: body.maxDownloads ?? null,
      createdByDevice: dev.id,
    });
    return reply.code(201).send(created);
  });

  app.delete<{ Params: { id: string } }>("/v1/shares/:id", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    if (dev.role !== "owner") return reply.code(403).send({ error: "owner_required" });
    const ok = sharing.revokeShare(req.params.id);
    if (!ok) return reply.code(404).send({ error: "share_not_found" });
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>("/v1/public/share/:id", async (req, reply) => {
    const password = (req.headers["x-share-password"] as string | undefined) ?? (req.query as { password?: string }).password;
    const check = sharing.validateTempLinkAccess(req.params.id, password);
    if (!check.ok) {
      return reply.code(check.status).send({
        error: check.error,
        passwordRequired: check.passwordRequired ?? false,
      });
    }
    const share = check.share;
    if (share.targetType === "document") {
      const doc = storage.getDocument(share.targetId);
      if (!doc || doc.trashedAt) return reply.code(404).send({ error: "document_not_found" });
      return {
        share,
        document: {
          id: doc.id,
          name: doc.name,
          mimeType: doc.mimeType,
          sizeBytes: doc.sizeBytes,
          docType: doc.docType,
          detectedDate: doc.detectedDate,
          summary: doc.summary,
          tags: doc.tags,
        },
        contentPath: `/v1/public/share/${share.id}/content`,
      };
    }

    const folder = storage.getFolder(share.targetId);
    if (!folder) return reply.code(404).send({ error: "folder_not_found" });
    const documents = storage.listDocuments({
      allowedFolderIds: new Set(sharing.getFolderTreeIds(folder.id)),
    }).map((doc) => ({
      id: doc.id,
      name: doc.name,
      mimeType: doc.mimeType,
      sizeBytes: doc.sizeBytes,
      docType: doc.docType,
    }));
    return { share, folder, documents };
  });

  app.get<{ Params: { id: string } }>("/v1/public/share/:id/content", async (req, reply) => {
    const q = req.query as { password?: string; documentId?: string; download?: string };
    const password = (req.headers["x-share-password"] as string | undefined) ?? q.password;
    const check = sharing.validateTempLinkAccess(req.params.id, password);
    if (!check.ok) {
      return reply.code(check.status).send({
        error: check.error,
        passwordRequired: check.passwordRequired ?? false,
      });
    }
    const share = check.share;
    let docId = share.targetId;
    if (share.targetType === "folder") {
      if (!q.documentId) return reply.code(400).send({ error: "documentId_required_for_folder_share" });
      const doc = storage.getDocument(q.documentId);
      if (!doc?.folderId || !sharing.getFolderTreeIds(share.targetId).includes(doc.folderId)) {
        return reply.code(404).send({ error: "document_not_in_folder" });
      }
      docId = doc.id;
    }
    const document = storage.getDocument(docId);
    if (!document || document.trashedAt) return reply.code(404).send({ error: "document_not_found" });
    const blob = storage.getVersionBlob(docId);
    if (!blob) return reply.code(404).send({ error: "blob_not_found" });
    if (req.method !== "HEAD" && parseHttpRange(req.headers.range, blob.sizeBytes) !== "invalid") {
      sharing.recordTempLinkDownload(req.params.id);
    }
    return sendRangeStream(req, reply, blob, q.download === "1");
  });

  // ---- Cloud Redundancy Worker ----

  app.get("/v1/redundancy/status", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    if (dev.role !== "owner") return reply.code(403).send({ error: "owner_required" });
    return redundancy.getStatus();
  });

  app.patch("/v1/redundancy/config", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    if (dev.role !== "owner") return reply.code(403).send({ error: "owner_required" });
    const body = (req.body ?? {}) as {
      enabled?: boolean;
      adapter?: "dry_run" | "rclone";
      dryRun?: boolean;
      remote?: string;
      encrypted?: boolean;
    };
    const updated = redundancy.updateConfig(body);
    return { config: updated };
  });

  app.post("/v1/redundancy/sync-now", async (req, reply) => {
    const dev = requireDevice(req, reply);
    if (!dev) return;
    if (dev.role !== "owner") return reply.code(403).send({ error: "owner_required" });
    const newlyQueued = redundancy.enqueueMissingBlobs();
    redundancy.pump();
    return { ok: true, newlyQueued, status: redundancy.getStatus() };
  });

  // ---- Static Web PWA (when built) ----

  const webDist =
    config.webDistDir && fs.existsSync(config.webDistDir)
      ? config.webDistDir
      : [
          path.resolve(process.cwd(), "web/dist"),
          path.resolve(process.cwd(), "../web/dist"),
        ].find((p) => fs.existsSync(path.join(p, "index.html")));

  if (webDist) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: "/",
      wildcard: false,
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/v1/") || req.url.startsWith("/.well-known/")) {
        return reply.code(404).send({ error: "not_found" });
      }
      return reply.sendFile("index.html");
    });
  }

  return {
    app,
    config,
    database,
    pairing,
    storage,
    ocr,
    sharing,
    redundancy,
    async close() {
      ocr.stop();
      redundancy.stop();
      await app.close();
      database.close();
    },
  };
}
