import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha256";
import { hexToBytes, utf8ToBytes } from "@noble/hashes/utils";

export const PAIRING_TEST_VECTOR = {
  secret: "00112233445566778899aabbccddeeff",
  nonce: "0123456789abcdef",
  expectedCode: "625877",
};

export function computeVerificationCode(secret: string, nonce: string): string {
  const digest = hmac(sha256, hexToBytes(secret), utf8ToBytes(nonce));
  const code = new DataView(digest.buffer).getUint32(0) % 1_000_000;
  return String(code).padStart(6, "0");
}
