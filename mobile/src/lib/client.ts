import { fromByteArray, toByteArray } from "base64-js";
import * as Crypto from "expo-crypto";
import * as FileSystem from "expo-file-system";
import { requireOptionalNativeModule } from "expo-modules-core";
import * as SecureStore from "expo-secure-store";
import { utf8ToBytes, bytesToHex } from "@noble/hashes/utils";
import { Platform } from "react-native";
import { parsePairingUri, parseServerUrl, requiresFingerprint } from "../../../shared/routes.mjs";
import { computeVerificationCode } from "./pairing";

export interface Session {
  baseUrl: string;
  name: string;
  token: string;
  deviceId: string;
  role: "owner" | "friend";
  fp?: string;
}

export interface DocumentItem {
  id: string;
  folderId: string | null;
  name: string;
  mimeType: string;
  sizeBytes: number;
  currentVersion: number;
  ocrText: string;
  ocrStatus: string;
  summary: string;
}

export interface Folder {
  id: string;
  name: string;
  path: string;
}

export interface LocalFile {
  uri: string;
  name: string;
  size: number;
  mimeType: string;
}

const SESSION_KEY = "arquivoteca.session.v2";
const native = requireOptionalNativeModule<{
  request(url: string, method: string, headers: Record<string, string>, body: string | null, fp: string,
    destination: string | null): Promise<{ status: number; body: string }>;
  renderLocalPdf(uri: string, page: number): Promise<string>;
}>("ArquivotecaTls");

export async function loadSession(): Promise<Session | null> {
  const stored = await SecureStore.getItemAsync(SESSION_KEY);
  return stored ? JSON.parse(stored) as Session : null;
}

export function forgetSession() {
  return SecureStore.deleteItemAsync(SESSION_KEY);
}

export async function previewOfflinePdf(uri: string, page: number) {
  if (!native) throw new Error("Abra o PDF offline em uma build do Arquivoteca.");
  return { image: `data:image/png;base64,${await native.renderLocalPdf(uri, page)}` };
}

interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  json?: unknown;
}

function decodeText(bytes: Uint8Array): string {
  const encoded = Array.from(bytes, (byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
  try {
    return decodeURIComponent(encoded);
  } catch {
    // A range preview may end in the middle of the last UTF-8 character.
    for (let count = 1; count <= 3 && count <= bytes.length; count++) {
      try { return decodeURIComponent(encoded.slice(0, -count * 3)); } catch { /* Try one more byte. */ }
    }
    return Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
  }
}

async function request(route: { baseUrl: string; fp?: string }, path: string, options: RequestOptions = {}) {
  const body = options.json === undefined ? null : JSON.stringify(options.json);
  const headers = {
    ...(body === null ? {} : { "Content-Type": "application/json" }),
    ...options.headers,
  };
  const url = route.baseUrl + path;
  if (native) {
    const result = await native.request(url, options.method ?? "GET", headers,
      body === null ? null : fromByteArray(utf8ToBytes(body)), route.fp ?? "", null);
    return {
      status: result.status,
      base64: async () => result.body,
      text: async () => decodeText(toByteArray(result.body)),
    };
  }

  if (route.fp) throw new Error("Use uma build do Arquivoteca para verificar o certificado LAN.");
  const res = await fetch(url, { method: options.method, headers, body, redirect: "error" });
  return {
    status: res.status,
    base64: async () => fromByteArray(new Uint8Array(await res.arrayBuffer())),
    text: () => res.text(),
  };
}

async function json<T>(route: { baseUrl: string; fp?: string }, path: string, options?: RequestOptions): Promise<T> {
  const response = await request(route, path, options);
  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};
  if (response.status < 200 || response.status >= 300) {
    throw new Error(payload.message ?? payload.error ?? `HTTP ${response.status}`);
  }
  return payload as T;
}

function routeFor(address: string, fp?: string) {
  const url = parseServerUrl(address);
  const pin = requiresFingerprint(url.hostname) ? fp?.trim().toLowerCase() : undefined;
  if (requiresFingerprint(url.hostname) && !/^[a-f0-9]{64}$/.test(pin ?? "")) {
    throw new Error("A rota LAN exige o fp SHA-256 do certificado.");
  }
  return { baseUrl: url.origin, fp: pin };
}

export async function connectManually(address: string, token: string, fp?: string): Promise<Session> {
  const route = routeFor(address, fp);
  const info = await json<Pick<Session, "name" | "deviceId" | "role"> & { app: string }>(
    route, "/v1/pair", { headers: { Authorization: `Bearer ${token}` } },
  );
  if (info.app !== "arquivoteca") throw new Error("O servidor não é um Arquivoteca.");
  const session = { ...route, ...info, token };
  await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session));
  return session;
}

export async function pairDevice(uri: string, device: string, onCode: (code: string) => void): Promise<Session> {
  const payload = parsePairingUri(uri);
  const nonce = bytesToHex(await Crypto.getRandomBytesAsync(8));
  const code = computeVerificationCode(payload.pair, nonce);
  const routes = payload.urls.map((address) => routeFor(address, payload.fp));
  let failure: unknown;
  for (const route of routes) {
    let claim: { requestId: string; code: string; expiresInSec: number };
    try {
      claim = await json(route, "/v1/pair/claim", {
        method: "POST",
        json: { secret: payload.pair, device, platform: Platform.OS, nonce },
      });
    } catch (error) {
      failure = error;
      continue;
    }
    if (claim.code !== code || !/^[a-f0-9]{32}$/.test(claim.requestId)) {
      throw new Error("O código do servidor diverge do código calculado neste aparelho.");
    }

    onCode(`${code.slice(0, 3)} ${code.slice(3)}`);
    const headers = { "X-Pair-Secret": payload.pair };
    const path = `/v1/pair/claim/${claim.requestId}`;
    const deadline = Date.now() + Math.min(claim.expiresInSec, 120) * 1000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const state = await json<Partial<Session> & { status: string }>(route, path, { headers })
        .catch(() => null);
      if (!state || state.status === "pending") continue;
      if (state.status === "denied") throw new Error("O servidor recusou a solicitação.");
      if (state.status === "expired") break;
      if (state.status === "approved" && state.token && /^[a-f0-9]{64}$/.test(state.token) && state.deviceId &&
          (state.role === "owner" || state.role === "friend")) {
        const session = { ...route, name: payload.name, token: state.token, deviceId: state.deviceId, role: state.role };
        await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session));
        await json(route, `${path}/ack`, { method: "POST", headers }).catch(() => {});
        return session;
      }
    }
    throw new Error("O pedido de pareamento expirou. Gere outro convite.");
  }
  throw failure instanceof Error ? failure : new Error("Nenhuma rota do convite está disponível.");
}

export class Client {
  constructor(readonly session: Session) {}

  private headers(extra?: Record<string, string>) {
    return { Authorization: `Bearer ${this.session.token}`, ...extra };
  }

  private json<T>(path: string, options?: RequestOptions) {
    return json<T>(this.session, path, { ...options, headers: this.headers(options?.headers) });
  }

  async folders() {
    return (await this.json<{ folders: Folder[] }>("/v1/folders")).folders;
  }

  async documents(folderId: string | null, query: string) {
    if (query) {
      const result = await this.json<{ results: { document: DocumentItem }[] }>(
        `/v1/search?q=${encodeURIComponent(query)}`,
      );
      return result.results.map((item) => item.document).filter((doc) => !folderId || doc.folderId === folderId);
    }
    const queryString = folderId ? `?folderId=${encodeURIComponent(folderId)}` : "";
    return (await this.json<{ documents: DocumentItem[] }>(`/v1/documents${queryString}`)).documents;
  }

  async upload(file: LocalFile, folderId: string | null, onProgress: (percent: number) => void, resumeId?: string) {
    type Upload = { id: string; chunkSize: number; receivedBytes: number };
    const { session } = resumeId
      ? await this.json<{ session: Upload }>(`/v1/uploads/${resumeId}`)
      : await this.json<{ session: Upload }>("/v1/uploads", {
        method: "POST",
        json: { fileName: file.name, totalSize: file.size, mimeType: file.mimeType, folderId },
      });
    try {
      for (let offset = session.receivedBytes; offset < file.size;) {
        const length = Math.min(256 * 1024, session.chunkSize, file.size - offset);
        const chunkBase64 = await FileSystem.readAsStringAsync(file.uri, {
          encoding: FileSystem.EncodingType.Base64, position: offset, length,
        });
        const result = await this.json<{ receivedBytes: number }>(`/v1/uploads/${session.id}`, {
          method: "PATCH",
          headers: { "Upload-Offset": String(offset) },
          json: { chunkBase64 },
        });
        if (result.receivedBytes !== offset + length) throw new Error("O servidor retornou um offset inesperado.");
        offset = result.receivedBytes;
        onProgress(Math.floor((offset / file.size) * 99));
      }
      const result = await this.json<{ document: DocumentItem }>(`/v1/uploads/${session.id}/complete`, {
        method: "POST",
      });
      onProgress(100);
      return result.document;
    } catch (error) {
      throw new InterruptedUpload(session.id, error);
    }
  }

  async preview(doc: DocumentItem, page: number) {
    const isPdf = doc.mimeType === "application/pdf";
    const isImage = doc.mimeType.startsWith("image/");
    const isText = doc.mimeType.startsWith("text/") || /\.(md|txt|json)$/i.test(doc.name);
    if (!isPdf && !isImage && !isText) return { text: doc.ocrText || doc.summary };
    const path = `/v1/documents/${doc.id}`;
    const response = await request(this.session, isPdf ? `${path}/preview/${page}` : `${path}/content`, {
      headers: this.headers(isText && doc.sizeBytes > 128 * 1024 ? { Range: "bytes=0-131071" } : undefined),
    });
    if (response.status >= 300) throw new Error(response.status === 404 && isPdf
      ? "Página indisponível." : `Visualização indisponível (HTTP ${response.status}).`);
    if (isPdf || isImage) {
      return { image: `data:${isPdf ? "image/png" : doc.mimeType};base64,${await response.base64()}` };
    }
    return { text: await response.text() };
  }

  async keepOffline(doc: DocumentItem, destination: string) {
    const path = `/v1/documents/${doc.id}/versions/${doc.currentVersion}/content`;
    const url = this.session.baseUrl + path;
    const headers = this.headers();
    if (!native && this.session.fp) throw new Error("Use uma build do Arquivoteca para verificar o certificado LAN.");
    const response = native
      ? await native.request(url, "GET", headers, null, this.session.fp ?? "", destination)
      : await FileSystem.downloadAsync(url, destination, { headers });
    if (response.status !== 200) {
      await FileSystem.deleteAsync(destination, { idempotent: true });
      throw new Error(`Falha ao salvar offline (HTTP ${response.status}).`);
    }
  }
}

export class InterruptedUpload extends Error {
  constructor(readonly sessionId: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : "Envio interrompido.");
  }
}
