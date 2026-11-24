export interface DocTag {
  name: string;
  color: string;
  source: string;
}

export interface DocumentItem {
  id: string;
  folderId: string | null;
  name: string;
  mimeType: string;
  sizeBytes: number;
  currentVersion: number;
  currentSha256: string;
  docType: string;
  detectedDate: string | null;
  extractedEntities: {
    dates?: string[];
    amounts?: string[];
    cnpj?: string[];
    cpf?: string[];
  };
  ocrStatus: string;
  ocrEngine: string | null;
  ocrError: string | null;
  ocrText: string;
  summary: string;
  offlinePinned: boolean;
  createdAt: string;
  updatedAt: string;
  trashedAt: string | null;
  tags: DocTag[];
  redundancyStatus?: string;
}

export interface DocumentVersion {
  id: string;
  documentId: string;
  versionNumber: number;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  changeNote: string;
  createdAt: string;
}

export interface FolderItem {
  id: string;
  parentId: string | null;
  name: string;
  path: string;
  documentCount: number;
}

export interface SearchHit {
  document: DocumentItem;
  snippet: string;
  rank: number;
}

export interface ShareItem {
  id: string;
  targetType: "document" | "folder";
  targetId: string;
  kind: "tailscale_friend" | "temp_link";
  permission: "read" | "edit";
  friendLabel: string | null;
  friendDeviceId: string | null;
  hasPassword: boolean;
  expiresAt: string | null;
  maxDownloads: number | null;
  downloadCount: number;
  createdAt: string;
}

export interface StorageStats {
  documentsCount: number;
  trashedCount: number;
  versionsCount: number;
  uniqueBlobsCount: number;
  logicalBytes: number;
  physicalBytes: number;
  savedByDedupBytes: number;
}

export interface RedundancyReport {
  config: {
    enabled: boolean;
    adapter: "dry_run" | "rclone";
    dryRun: boolean;
    remote: string;
    encrypted: boolean;
  };
  counts: { queued: number; syncing: number; synced: number; failed: number };
  jobs: Array<{
    id: string;
    sha256: string;
    documentId: string | null;
    adapter: string;
    remotePath: string;
    encrypted: boolean;
    dryRun: boolean;
    status: string;
    lastError: string | null;
    syncedAt: string | null;
    updatedAt: string;
  }>;
}

export interface OcrStatusReport {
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

export interface ConnectionSession {
  mode: "live" | "demo";
  baseUrl: string;
  token: string;
  serverName: string;
  role: "owner" | "friend";
  deviceId: string;
}
