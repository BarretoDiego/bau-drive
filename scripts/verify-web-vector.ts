import { computeVerificationCodeWeb, PAIRING_TEST_VECTOR } from "../web/src/lib/pairing";

void (async () => {
  const { secret, nonce, expectedCode } = PAIRING_TEST_VECTOR;
  const code = await computeVerificationCodeWeb(secret, nonce);
  if (code !== expectedCode) throw new Error(`Vetor web divergente: ${code}`);
  console.log(`Web Pairing v2 vector OK: ${code}`);
})();
