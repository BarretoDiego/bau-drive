import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { ArquivotecaDb } from "./db.js";
import type { StoredDevice } from "./pairing.js";

export type ShareTargetType = "document" | "folder";
export type ShareKind = "tailscale_friend" | "temp_link";
export type SharePermission = "read" | "edit";

export interface ShareRecord {
  id: string;
  targetType: ShareTargetType;
  targetId: string;
  kind: ShareKind;
  permission: SharePermission;
  friendLabel: string | null;
  friendDeviceId: string | null;
  hasPassword: boolean;
  expiresAt: string | null;
  maxDownloads: number | null;
  downloadCount: number;
  revokedAt: string | null;
  createdByDevice: string | null;
  createdAt: string;
}

function hashPassword(password: string, saltHex: string): string {
  return scryptSync(password, saltHex, 32).toString("hex");
}

function verifyPassword(password: string, saltHex: string, expectedHashHex: string): boolean {
  const actual = hashPassword(password, saltHex);
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expectedHashHex, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export class SharingService {
  constructor(private readonly database: ArquivotecaDb) {}

  createShare(input: {
    targetType: ShareTargetType;
    targetId: string;
    kind: ShareKind;
    permission?: SharePermission;
    friendLabel?: string;
    friendDeviceId?: string;
    password?: string;
    expiresInHours?: number | null;
    maxDownloads?: number | null;
    createdByDevice?: string | null;
  }): { share: ShareRecord; shareToken?: string; publicPath?: string } {
    const id = `shr_${randomBytes(10).toString("hex")}`;
    const permission: SharePermission = input.permission === "edit" ? "edit" : "read";
    const now = new Date();
    const expiresAt =
      input.expiresInHours && input.expiresInHours > 0
        ? new Date(now.getTime() + input.expiresInHours * 3600 * 1000).toISOString()
        : null;

    let passwordSalt: string | null = null;
    let passwordHash: string | null = null;
    if (input.password && input.password.trim().length > 0) {
      passwordSalt = randomBytes(16).toString("hex");
      passwordHash = hashPassword(input.password, passwordSalt);
    }

    const shareToken = input.kind === "temp_link" ? randomBytes(16).toString("hex") : undefined;

    this.database.db
      .prepare(
        `INSERT INTO shares (
           id, target_type, target_id, kind, permission, friend_label, friend_device_id,
           token_hash, password_salt, password_hash, expires_at, max_downloads, download_count,
           revoked_at, created_by_device, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
      )
      .run(
        id,
        input.targetType,
        input.targetId,
        input.kind,
        permission,
        input.friendLabel?.trim() || null,
        input.friendDeviceId?.trim() || null,
        shareToken ?? null,
        passwordSalt,
        passwordHash,
        expiresAt,
        input.maxDownloads ?? null,
        input.createdByDevice ?? null,
        now.toISOString(),
      );

    return {
      share: this.getShare(id)!,
      shareToken,
      publicPath: input.kind === "temp_link" ? `/v1/public/share/${id}` : undefined,
    };
  }

  getShare(shareId: string): ShareRecord | null {
    const row = this.database.db.prepare(`SELECT * FROM shares WHERE id = ?`).get(shareId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return this.mapRow(row);
  }

  listShares(targetId?: string): ShareRecord[] {
    const rows = targetId
      ? (this.database.db
          .prepare(`SELECT * FROM shares WHERE target_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`)
          .all(targetId) as Array<Record<string, unknown>>)
      : (this.database.db
          .prepare(`SELECT * FROM shares WHERE revoked_at IS NULL ORDER BY created_at DESC`)
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapRow(r));
  }

  revokeShare(shareId: string): boolean {
    const now = new Date().toISOString();
    const res = this.database.db
      .prepare(`UPDATE shares SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
      .run(now, shareId);
    return res.changes > 0;
  }

  /**
   * Valida acesso a um link temporário (expiração, revogação, limite de downloads e senha opcional).
   */
  validateTempLinkAccess(
    shareId: string,
    password?: string,
    incrementDownload = false,
  ):
    | { ok: true; share: ShareRecord }
    | { ok: false; status: number; error: string; passwordRequired?: boolean } {
    const row = this.database.db.prepare(`SELECT * FROM shares WHERE id = ? AND kind = 'temp_link'`).get(shareId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return { ok: false, status: 404, error: "share_not_found" };
    if (row.revoked_at) return { ok: false, status: 410, error: "share_revoked" };

    if (row.expires_at && Date.now() > Date.parse(String(row.expires_at))) {
      return { ok: false, status: 410, error: "share_expired" };
    }

    const maxDl = row.max_downloads !== null && row.max_downloads !== undefined ? Number(row.max_downloads) : null;
    const dlCount = Number(row.download_count ?? 0);
    if (maxDl !== null && dlCount >= maxDl) {
      return { ok: false, status: 410, error: "download_limit_reached" };
    }

    const salt = row.password_salt ? String(row.password_salt) : null;
    const hash = row.password_hash ? String(row.password_hash) : null;
    if (salt && hash) {
      if (!password) {
        return { ok: false, status: 401, error: "password_required", passwordRequired: true };
      }
      if (!verifyPassword(password, salt, hash)) {
        return { ok: false, status: 403, error: "invalid_password", passwordRequired: true };
      }
    }

    return { ok: true, share: this.getShare(shareId)! };
  }

  recordTempLinkDownload(shareId: string): void {
    this.database.db.prepare(`UPDATE shares SET download_count = download_count + 1 WHERE id = ?`).run(shareId);
  }

  getFolderTreeIds(folderId: string): string[] {
    const rows = this.database.db.prepare(
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM folders WHERE id = ? AND trashed_at IS NULL
         UNION
         SELECT f.id FROM folders f JOIN tree ON f.parent_id = tree.id WHERE f.trashed_at IS NULL
       ) SELECT id FROM tree`,
    ).all(folderId) as Array<{ id: string }>;
    return rows.map(({ id }) => id);
  }

  /**
   * Calcula quais documentos/pastas um dispositivo com perfil `friend` pode visualizar ou editar.
   */
  getFriendScope(device: StoredDevice): {
    allowedDocumentIds: Set<string>;
    allowedFolderIds: Set<string>;
    editableDocumentIds: Set<string>;
    editableFolderIds: Set<string>;
  } {
    const allowedDocumentIds = new Set<string>();
    const allowedFolderIds = new Set<string>();
    const editableDocumentIds = new Set<string>();
    const editableFolderIds = new Set<string>();

    const rows = this.database.db
      .prepare(
        `SELECT target_type, target_id, permission, friend_device_id, friend_label, expires_at
         FROM shares
         WHERE kind = 'tailscale_friend' AND revoked_at IS NULL`,
      )
      .all() as Array<{
      target_type: string;
      target_id: string;
      permission: string;
      friend_device_id: string | null;
      friend_label: string | null;
      expires_at: string | null;
    }>;

    const now = Date.now();
    for (const r of rows) {
      if (r.expires_at && now > Date.parse(r.expires_at)) continue;
      const matchesDevice = r.friend_device_id && r.friend_device_id === device.id;
      const matchesLabel =
        r.friend_label &&
        device.friendLabel &&
        r.friend_label.toLowerCase() === device.friendLabel.toLowerCase();
      const isBroadcastFriendShare = !r.friend_device_id && !r.friend_label;

      if (!matchesDevice && !matchesLabel && !isBroadcastFriendShare) continue;

      if (r.target_type === "document") {
        allowedDocumentIds.add(r.target_id);
        if (r.permission === "edit") editableDocumentIds.add(r.target_id);
      } else if (r.target_type === "folder") {
        for (const id of this.getFolderTreeIds(r.target_id)) {
          allowedFolderIds.add(id);
          if (r.permission === "edit") editableFolderIds.add(id);
        }
      }
    }

    return { allowedDocumentIds, allowedFolderIds, editableDocumentIds, editableFolderIds };
  }

  canDeviceReadDocument(device: StoredDevice, documentId: string, folderId: string | null): boolean {
    if (device.role === "owner") return true;
    const scope = this.getFriendScope(device);
    return scope.allowedDocumentIds.has(documentId) || (folderId !== null && scope.allowedFolderIds.has(folderId));
  }

  canDeviceEditDocument(device: StoredDevice, documentId: string, folderId: string | null): boolean {
    if (device.role === "owner") return true;
    const scope = this.getFriendScope(device);
    return scope.editableDocumentIds.has(documentId) || (folderId !== null && scope.editableFolderIds.has(folderId));
  }

  canDeviceEditFolder(device: StoredDevice, folderId: string | null): boolean {
    if (device.role === "owner") return true;
    if (!folderId) return false;
    const scope = this.getFriendScope(device);
    return scope.editableFolderIds.has(folderId);
  }

  private mapRow(row: Record<string, unknown>): ShareRecord {
    return {
      id: String(row.id),
      targetType: String(row.target_type) as ShareTargetType,
      targetId: String(row.target_id),
      kind: String(row.kind) as ShareKind,
      permission: String(row.permission) as SharePermission,
      friendLabel: (row.friend_label as string | null) ?? null,
      friendDeviceId: (row.friend_device_id as string | null) ?? null,
      hasPassword: Boolean(row.password_hash),
      expiresAt: (row.expires_at as string | null) ?? null,
      maxDownloads: row.max_downloads !== null && row.max_downloads !== undefined ? Number(row.max_downloads) : null,
      downloadCount: Number(row.download_count ?? 0),
      revokedAt: (row.revoked_at as string | null) ?? null,
      createdByDevice: (row.created_by_device as string | null) ?? null,
      createdAt: String(row.created_at),
    };
  }
}
