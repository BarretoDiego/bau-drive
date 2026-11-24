export const PAIRING_TEST_VECTOR = {
  secret: "00112233445566778899aabbccddeeff",
  nonce: "0123456789abcdef",
  expectedCode: "625877",
} as const;

export { parsePairingUri } from "../../../shared/routes.mjs";

const SECRET_RE = /^[0-9a-f]{32}$/i;

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function generateNonceHex(): string {
  const arr = new Uint8Array(8);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function computeVerificationCodeWeb(secretHex: string, nonce: string): Promise<string> {
  if (!SECRET_RE.test(secretHex)) {
    throw new Error("Segredo de pareamento inválido (esperado 32 chars hex).");
  }
  const keyBytes = hexToBytes(secretHex);
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes.buffer as ArrayBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const msgBytes = new TextEncoder().encode(nonce);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, msgBytes));
  const view = new DataView(sig.buffer);
  const num = view.getUint32(0, false) % 1_000_000;
  return String(num).padStart(6, "0");
}

export function formatVerificationCode(code: string): string {
  return /^\d{6}$/.test(code) ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}
