import type { DocumentItem } from "./types";

/**
 * Controle de cache offline sob demanda ("Manter offline" vs "Liberar espaço local")
 * usando Cache Storage API no browser/PWA.
 */

const CACHE_NAME = "arquivoteca-offline-v1";
const META_KEY = "arquivoteca_offline_meta_v1";

export interface OfflineEntryMeta {
  documentId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  pinnedAt: string;
  cacheUrl: string;
  document?: DocumentItem;
}

function readMetaMap(): Record<string, OfflineEntryMeta> {
  try {
    const raw = localStorage.getItem(META_KEY);
    return raw ? (JSON.parse(raw) as Record<string, OfflineEntryMeta>) : {};
  } catch {
    return {};
  }
}

function writeMetaMap(map: Record<string, OfflineEntryMeta>): void {
  try {
    localStorage.setItem(META_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

export function listOfflineEntries(): OfflineEntryMeta[] {
  return Object.values(readMetaMap());
}

export function isDocumentCachedOffline(documentId: string): boolean {
  return Boolean(readMetaMap()[documentId]);
}

export function getOfflineTotalBytes(): number {
  return listOfflineEntries().reduce((acc, item) => acc + item.sizeBytes, 0);
}

export async function pinDocumentOffline(input: {
  documentId: string;
  name: string;
  mimeType: string;
  document: DocumentItem;
  inlineBlob: Blob;
}): Promise<OfflineEntryMeta> {
  if (!("caches" in window)) throw new Error("Cache offline indisponível neste contexto.");
  const cacheUrl = `/offline-document/${encodeURIComponent(input.documentId)}`;
  const blob = input.inlineBlob;
  const cache = await caches.open(CACHE_NAME);
  await cache.put(cacheUrl, new Response(blob, { headers: { "Content-Type": input.mimeType } }));

  const meta: OfflineEntryMeta = {
    documentId: input.documentId,
    name: input.name,
    mimeType: input.mimeType,
    sizeBytes: blob.size,
    pinnedAt: new Date().toISOString(),
    cacheUrl,
    document: input.document,
  };
  const map = readMetaMap();
  map[input.documentId] = meta;
  writeMetaMap(map);
  return meta;
}

export async function unpinDocumentOffline(documentId: string): Promise<void> {
  const map = readMetaMap();
  const existing = map[documentId];
  if (existing && "caches" in window) {
    const cache = await caches.open(CACHE_NAME);
    await cache.delete(existing.cacheUrl);
  }
  delete map[documentId];
  writeMetaMap(map);
}

export async function clearAllOfflineCache(): Promise<void> {
  if ("caches" in window) {
    await caches.delete(CACHE_NAME);
  }
  writeMetaMap({});
}

export async function readOfflineBlob(documentId: string): Promise<Blob | null> {
  const meta = readMetaMap()[documentId];
  if (!meta || !("caches" in window)) return null;
  const cache = await caches.open(CACHE_NAME);
  const res = await cache.match(meta.cacheUrl);
  return res ? res.blob() : null;
}
