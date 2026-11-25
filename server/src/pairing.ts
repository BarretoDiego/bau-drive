import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseServerUrl, requiresFingerprint, validatePairingRoutes, type PairingQrPayload } from "../../shared/routes.mjs";
export { parsePairingUri } from "../../shared/routes.mjs";

/**
 * Protocolo de Pareamento v2 da Suite (Padrão Dita) — Arquivoteca.
 *
 * Vetor de teste obrigatório:
 *   secret = "00112233445566778899aabbccddeeff"
 *   nonce  = "0123456789abcdef"
 *   code   = "625877"
 */
export const PAIRING_TEST_VECTOR = {
  secret: "00112233445566778899aabbccddeeff",
  nonce: "0123456789abcdef",
  expectedCode: "625877",
} as const;

export const SECRET_HEX_RE = /^[0-9a-f]{32}$/i;
export const NONCE_HEX_RE = /^[0-9a-f]{16}$/i;
export const DEVICE_TOKEN_HEX_RE = /^[0-9a-f]{64}$/i;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export type DeviceRole = "owner" | "friend";

export interface StoredDevice {
  id: string;
  name: string;
  platform: string;
  role: DeviceRole;
  tokenHash: string;
  friendLabel?: string;
  createdAt: string;
  lastSeenAt: string;
}

export interface PairSession {
  secret: string;
  name: string;
  urls: string[];
  fp?: string;
  uri: string;
  createdAt: number;
  expiresAt: number;
  used: boolean;
  claimCount: number;
}

export interface PairClaim {
  requestId: string;
  secret: string;
  device: string;
  platform: string;
  nonce: string;
  code: string;
  status: "pending" | "approved" | "denied" | "expired";
  createdAt: number;
  expiresAt: number;
  approvedAt?: number;
  deliveryExpiresAt?: number;
  issuedToken?: string;
  deviceId?: string;
  role?: DeviceRole;
  friendLabel?: string;
}

export function generatePairSecret(): string {
  return randomBytes(16).toString("hex");
}

export function generateNonce(): string {
  return randomBytes(8).toString("hex");
}

export function generateDeviceToken(): string {
  return randomBytes(32).toString("hex");
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function computeVerificationCode(secretHex: string, nonce: string): string {
  if (!SECRET_HEX_RE.test(secretHex)) {
    throw new Error("Invalid pair secret: expected 32 hex chars");
  }
  const key = Buffer.from(secretHex, "hex");
  const digest = createHmac("sha256", key).update(nonce, "utf8").digest();
  const num = digest.readUInt32BE(0) % 1_000_000;
  return String(num).padStart(6, "0");
}

export function formatVerificationCode(code: string): string {
  return /^\d{6}$/.test(code) ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

export function constantTimeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function isLanRoute(rawUrl: string): boolean {
  return requiresFingerprint(parseServerUrl(rawUrl).hostname);
}

export function buildPairingUri(payload: PairingQrPayload): string {
  if (!payload.name.trim()) throw new Error("Pairing payload requires server name");
  if (!SECRET_HEX_RE.test(payload.pair)) throw new Error("Pairing payload requires 32-hex secret");
  const fp = payload.fp?.trim().toLowerCase();
  validatePairingRoutes(payload.urls, fp);

  const params = new URLSearchParams();
  params.set("v", "2");
  params.set("name", payload.name.trim());
  params.set("pair", payload.pair.toLowerCase());
  for (const url of payload.urls) {
    params.append("url", url);
  }
  if (fp) {
    params.set("fp", fp);
  }
  return `${payload.scheme.toLowerCase()}://pair?${params.toString()}`;
}

/** Extrai IP do cliente respeitando o último salto de X-Forwarded-For (atrás do tailscale serve). */
export function resolveClientIp(remoteAddress: string | undefined, xForwardedFor: string | string[] | undefined): string {
  const rawXff = Array.isArray(xForwardedFor) ? xForwardedFor[xForwardedFor.length - 1] : xForwardedFor;
  if (rawXff && rawXff.trim()) {
    const hops = rawXff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (hops.length > 0) {
      return hops[hops.length - 1];
    }
  }
  return remoteAddress || "127.0.0.1";
}

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const clean = remoteAddress.replace(/^::ffff:/, "");
  return clean === "127.0.0.1" || clean === "::1" || clean === "localhost";
}

class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();

  allow(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
    const cutoff = now - windowMs;
    const hits = (this.buckets.get(key) ?? []).filter((ts) => ts > cutoff);
    if (hits.length >= limit) {
      this.buckets.set(key, hits);
      return false;
    }
    hits.push(now);
    this.buckets.set(key, hits);
    return true;
  }
}

export class PairingManager {
  private readonly devicesFilePath: string;
  private readonly sessions = new Map<string, PairSession>();
  private readonly claims = new Map<string, PairClaim>();
  private readonly devices = new Map<string, StoredDevice>();
  private readonly claimLimiter = new SlidingWindowRateLimiter();
  private readonly pollLimiter = new SlidingWindowRateLimiter();

  private readonly sessionTtlMs = 10 * 60 * 1000; // 10 min
  private readonly claimTtlMs = 120 * 1000; // 120s
  private readonly deliveryTtlMs = 60 * 1000; // 60s re-delivery buffer
  private readonly maxClaimsPerSecret = 5;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.devicesFilePath = path.join(dataDir, "devices.json");
    this.loadDevices();
  }

  private loadDevices(): void {
    if (!fs.existsSync(this.devicesFilePath)) return;
    try {
      const raw = fs.readFileSync(this.devicesFilePath, "utf8");
      const parsed = JSON.parse(raw) as { devices?: StoredDevice[] };
      for (const dev of parsed.devices ?? []) {
        if (dev && dev.id && dev.tokenHash) {
          this.devices.set(dev.id, dev);
        }
      }
    } catch {
      // Corrupt or empty file starts fresh
    }
  }

  private saveDevicesAtomic(): void {
    const payload = JSON.stringify(
      {
        version: 2,
        updatedAt: new Date().toISOString(),
        devices: Array.from(this.devices.values()),
      },
      null,
      2,
    );
    const tmpPath = `${this.devicesFilePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, this.devicesFilePath);
    try {
      fs.chmodSync(this.devicesFilePath, 0o600);
    } catch {
      // Ignore on filesystems that don't support chmod
    }
  }

  private cleanup(now = Date.now()): void {
    for (const [secret, session] of this.sessions) {
      if (now > session.expiresAt + 60_000) {
        this.sessions.delete(secret);
      }
    }
    for (const [reqId, claim] of this.claims) {
      if (claim.status === "pending" && now > claim.expiresAt) {
        claim.status = "expired";
      }
      if (claim.issuedToken && claim.deliveryExpiresAt && now > claim.deliveryExpiresAt) {
        claim.issuedToken = undefined;
      }
      if (now > claim.expiresAt + 5 * 60_000) {
        this.claims.delete(reqId);
      }
    }
  }

  startSession(opts: { name: string; urls: string[]; fp?: string }): PairSession {
    this.cleanup();
    const secret = generatePairSecret();
    const now = Date.now();
    const urls = opts.urls;
    const uri = buildPairingUri({
      scheme: "arquivoteca",
      version: 2,
      name: opts.name,
      pair: secret,
      urls,
      fp: opts.fp,
    });
    const session: PairSession = {
      secret,
      name: opts.name,
      urls,
      fp: opts.fp,
      uri,
      createdAt: now,
      expiresAt: now + this.sessionTtlMs,
      used: false,
      claimCount: 0,
    };
    this.sessions.set(secret, session);
    return session;
  }

  submitClaim(input: {
    secret: unknown;
    device: unknown;
    platform: unknown;
    nonce: unknown;
    clientIp: string;
  }):
    | { ok: true; requestId: string; code: string; expiresInSec: number }
    | { ok: false; status: number; error: string } {
    this.cleanup();
    if (!this.claimLimiter.allow(input.clientIp, 10, 60_000)) {
      return { ok: false, status: 429, error: "rate_limited" };
    }
    const secret = typeof input.secret === "string" ? input.secret.trim().toLowerCase() : "";
    const nonce = typeof input.nonce === "string" ? input.nonce.trim().toLowerCase() : "";
    const device = typeof input.device === "string" ? input.device.trim() : "";

    if (!secret || !SECRET_HEX_RE.test(secret)) {
      return { ok: false, status: 400, error: "invalid_secret" };
    }
    if (!nonce || !NONCE_HEX_RE.test(nonce)) {
      return { ok: false, status: 400, error: "invalid_nonce" };
    }
    if (!device || device.length > 80) {
      return { ok: false, status: 400, error: "invalid_device" };
    }
    if (typeof input.platform !== "string") {
      return { ok: false, status: 400, error: "invalid_platform" };
    }
    const platform = (input.platform.trim() || "unknown").slice(0, 32);

    const session = this.sessions.get(secret);
    if (!session) {
      return { ok: false, status: 404, error: "secret_not_found" };
    }
    if (session.used) {
      return { ok: false, status: 410, error: "secret_used" };
    }
    const now = Date.now();
    if (now > session.expiresAt) {
      return { ok: false, status: 410, error: "secret_expired" };
    }
    if (session.claimCount >= this.maxClaimsPerSecret) {
      return { ok: false, status: 429, error: "too_many_claims" };
    }

    session.claimCount += 1;
    const requestId = randomBytes(16).toString("hex");
    const code = computeVerificationCode(secret, nonce);
    const claim: PairClaim = {
      requestId,
      secret,
      device,
      platform,
      nonce,
      code,
      status: "pending",
      createdAt: now,
      expiresAt: now + this.claimTtlMs,
    };
    this.claims.set(requestId, claim);
    return {
      ok: true,
      requestId,
      code,
      expiresInSec: Math.round(this.claimTtlMs / 1000),
    };
  }

  pollClaim(
    requestId: string,
    secretHeader: string | undefined,
    clientIp: string,
  ):
    | {
        ok: true;
        payload:
          | { status: "pending" | "denied" | "expired" }
          | {
              status: "approved";
              token: string;
              deviceId: string;
              role: DeviceRole;
              user: { role: DeviceRole; label: string };
            };
      }
    | { ok: false; status: number; error: string } {
    this.cleanup();
    if (!this.pollLimiter.allow(clientIp, 90, 60_000)) {
      return { ok: false, status: 429, error: "rate_limited" };
    }
    const claim = this.claims.get(requestId);
    if (!claim) {
      return { ok: false, status: 404, error: "claim_not_found" };
    }
    const providedSecret = secretHeader?.trim().toLowerCase() ?? "";
    if (!providedSecret || !constantTimeEquals(claim.secret, providedSecret)) {
      return { ok: false, status: 403, error: "invalid_pair_secret" };
    }

    if (claim.status === "pending" || claim.status === "denied" || claim.status === "expired") {
      return { ok: true, payload: { status: claim.status } };
    }

    if (!claim.issuedToken || !claim.deviceId || !claim.role) {
      return { ok: true, payload: { status: "expired" } };
    }

    return {
      ok: true,
      payload: {
        status: "approved",
        token: claim.issuedToken,
        deviceId: claim.deviceId,
        role: claim.role,
        user: {
          role: claim.role,
          label: claim.friendLabel || claim.device,
        },
      },
    };
  }

  ackClaim(
    requestId: string,
    secretHeader: string | undefined,
  ): { ok: true } | { ok: false; status: number; error: string } {
    this.cleanup();
    const claim = this.claims.get(requestId);
    if (!claim) {
      return { ok: false, status: 404, error: "claim_not_found" };
    }
    const providedSecret = secretHeader?.trim().toLowerCase() ?? "";
    if (!providedSecret || !constantTimeEquals(claim.secret, providedSecret)) {
      return { ok: false, status: 403, error: "invalid_pair_secret" };
    }
    claim.issuedToken = undefined;
    claim.deliveryExpiresAt = undefined;
    return { ok: true };
  }

  listPendingClaims(): Array<{
    requestId: string;
    device: string;
    platform: string;
    code: string;
    formattedCode: string;
    expiresInSec: number;
    createdAt: string;
  }> {
    this.cleanup();
    const now = Date.now();
    const list: Array<{
      requestId: string;
      device: string;
      platform: string;
      code: string;
      formattedCode: string;
      expiresInSec: number;
      createdAt: string;
    }> = [];
    for (const claim of this.claims.values()) {
      if (claim.status === "pending") {
        list.push({
          requestId: claim.requestId,
          device: claim.device,
          platform: claim.platform,
          code: claim.code,
          formattedCode: formatVerificationCode(claim.code),
          expiresInSec: Math.max(0, Math.ceil((claim.expiresAt - now) / 1000)),
          createdAt: new Date(claim.createdAt).toISOString(),
        });
      }
    }
    return list;
  }

  approveClaim(
    requestId: string,
    role: DeviceRole = "owner",
    friendLabel?: string,
  ): { ok: true; device: StoredDevice } | { ok: false; status: number; error: string } {
    this.cleanup();
    const claim = this.claims.get(requestId);
    if (!claim) {
      return { ok: false, status: 404, error: "claim_not_found" };
    }
    if (claim.status !== "pending") {
      return { ok: false, status: 409, error: `claim_already_${claim.status}` };
    }
    const session = this.sessions.get(claim.secret);
    if (!session || session.used) {
      return { ok: false, status: 410, error: "secret_used" };
    }

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const token = generateDeviceToken();
    const deviceId = `dev_${randomBytes(8).toString("hex")}`;
    const stored: StoredDevice = {
      id: deviceId,
      name: claim.device,
      platform: claim.platform,
      role,
      tokenHash: sha256Hex(token),
      ...(friendLabel?.trim() ? { friendLabel: friendLabel.trim() } : {}),
      createdAt: nowIso,
      lastSeenAt: nowIso,
    };

    this.devices.set(deviceId, stored);
    this.saveDevicesAtomic();

    // Mark session used and deny any other pending claims for the same secret
    session.used = true;
    for (const other of this.claims.values()) {
      if (other.secret === claim.secret && other.requestId !== claim.requestId && other.status === "pending") {
        other.status = "denied";
      }
    }

    claim.status = "approved";
    claim.approvedAt = now;
    claim.deliveryExpiresAt = now + this.deliveryTtlMs;
    claim.issuedToken = token;
    claim.deviceId = deviceId;
    claim.role = role;
    claim.friendLabel = stored.friendLabel;

    return { ok: true, device: stored };
  }

  denyClaim(requestId: string): { ok: true } | { ok: false; status: number; error: string } {
    this.cleanup();
    const claim = this.claims.get(requestId);
    if (!claim) {
      return { ok: false, status: 404, error: "claim_not_found" };
    }
    if (claim.status !== "pending") {
      return { ok: false, status: 409, error: `claim_already_${claim.status}` };
    }
    claim.status = "denied";
    return { ok: true };
  }

  /** Helper para provisionar um dispositivo diretamente (usado em modo demo / bootstrap local). */
  issueDirectDevice(name: string, platform: string, role: DeviceRole = "owner", friendLabel?: string): {
    device: StoredDevice;
    token: string;
  } {
    const token = generateDeviceToken();
    const nowIso = new Date().toISOString();
    const device: StoredDevice = {
      id: `dev_${randomBytes(8).toString("hex")}`,
      name,
      platform,
      role,
      tokenHash: sha256Hex(token),
      ...(friendLabel?.trim() ? { friendLabel: friendLabel.trim() } : {}),
      createdAt: nowIso,
      lastSeenAt: nowIso,
    };
    this.devices.set(device.id, device);
    this.saveDevicesAtomic();
    return { device, token };
  }

  authenticateBearer(authHeader: string | undefined): StoredDevice | null {
    if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
    const token = authHeader.slice(7).trim();
    if (!token) return null;
    const hash = sha256Hex(token);
    for (const dev of this.devices.values()) {
      if (constantTimeEquals(dev.tokenHash, hash)) {
        dev.lastSeenAt = new Date().toISOString();
        return dev;
      }
    }
    return null;
  }

  getDevice(id: string): StoredDevice | null {
    return this.devices.get(id) ?? null;
  }

  listDevices(): Array<Omit<StoredDevice, "tokenHash">> {
    return Array.from(this.devices.values()).map(({ tokenHash: _ignored, ...rest }) => rest);
  }

  revokeDevice(deviceId: string): boolean {
    const existed = this.devices.delete(deviceId);
    if (existed) {
      this.saveDevicesAtomic();
    }
    return existed;
  }

  getDevicesFilePath(): string {
    return this.devicesFilePath;
  }
}
