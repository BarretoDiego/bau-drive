export interface PairingQrPayload {
  scheme: string;
  version: 2;
  name: string;
  pair: string;
  urls: string[];
  fp?: string;
}
export function requiresFingerprint(hostname: string): boolean;
export function parseServerUrl(value: string): URL;
export function validatePairingRoutes(values: readonly string[], fp?: string): void;
export function parsePairingUri(uri: string): PairingQrPayload;
