import path from "node:path";

export type RedundancyAdapterKind = "dry_run" | "rclone";

export interface ServerConfig {
  host: string;
  port: number;
  dataDir: string;
  serverName: string;
  publicUrls: string[];
  lanTlsFingerprint?: string;
  demoMode: boolean;
  ocrEnabled: boolean;
  ocrLang: string;
  ocrConcurrency: number;
  redundancyEnabled: boolean;
  redundancyAdapter: RedundancyAdapterKind;
  redundancyDryRun: boolean;
  redundancyRemote: string;
  redundancyEncrypted: boolean;
  webDistDir?: string;
  version: string;
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value === "") return defaultValue;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function parseNumber(value: string | undefined, defaultValue: number): number {
  if (!value) return defaultValue;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : defaultValue;
}

export function loadConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const dataDir = path.resolve(overrides.dataDir ?? process.env.ARQUIVOTECA_DATA_DIR ?? "./data");
  const rawPublicUrls = process.env.ARQUIVOTECA_PUBLIC_URLS ?? "";
  const publicUrls =
    overrides.publicUrls ??
    rawPublicUrls
      .split(",")
      .map((u) => u.trim())
      .filter((u) => u.length > 0);

  const adapterRaw = (overrides.redundancyAdapter ?? process.env.ARQUIVOTECA_REDUNDANCY_ADAPTER ?? "dry_run").toLowerCase();
  const redundancyAdapter: RedundancyAdapterKind = adapterRaw === "rclone" ? "rclone" : "dry_run";

  return {
    host: overrides.host ?? process.env.ARQUIVOTECA_HOST ?? "127.0.0.1",
    port: overrides.port ?? parseNumber(process.env.ARQUIVOTECA_PORT, 4520),
    dataDir,
    serverName: overrides.serverName ?? process.env.ARQUIVOTECA_SERVER_NAME ?? "Arquivoteca Homelab",
    publicUrls,
    lanTlsFingerprint:
      overrides.lanTlsFingerprint ??
      (process.env.ARQUIVOTECA_LAN_TLS_FP?.trim().toLowerCase() || undefined),
    demoMode: overrides.demoMode ?? parseBool(process.env.ARQUIVOTECA_DEMO_MODE, false),
    ocrEnabled: overrides.ocrEnabled ?? parseBool(process.env.ARQUIVOTECA_OCR_ENABLED, true),
    ocrLang: overrides.ocrLang ?? process.env.ARQUIVOTECA_OCR_LANG ?? "por+eng",
    ocrConcurrency: overrides.ocrConcurrency ?? parseNumber(process.env.ARQUIVOTECA_OCR_CONCURRENCY, 2),
    redundancyEnabled: overrides.redundancyEnabled ?? parseBool(process.env.ARQUIVOTECA_REDUNDANCY_ENABLED, false),
    redundancyAdapter,
    redundancyDryRun: overrides.redundancyDryRun ?? parseBool(process.env.ARQUIVOTECA_REDUNDANCY_DRY_RUN, true),
    redundancyRemote: overrides.redundancyRemote ?? process.env.ARQUIVOTECA_REDUNDANCY_REMOTE ?? "gdrive-crypt:Arquivoteca",
    redundancyEncrypted: overrides.redundancyEncrypted ?? parseBool(process.env.ARQUIVOTECA_REDUNDANCY_ENCRYPTED, true),
    webDistDir: overrides.webDistDir ?? process.env.ARQUIVOTECA_WEB_DIST_DIR,
    version: "0.1.0",
  };
}
