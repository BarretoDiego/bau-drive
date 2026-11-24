import assert from "node:assert/strict";
import { meshOrigin } from "../src/discovery.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createArquivotecaServer } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import {
  PAIRING_TEST_VECTOR,
  buildPairingUri,
  computeVerificationCode,
  formatVerificationCode,
  parsePairingUri,
  sha256Hex,
} from "../src/pairing.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Pairing v2 (Dita Standard)", () => {
  it("matches official suite test vector 625877", () => {
    const code = computeVerificationCode(PAIRING_TEST_VECTOR.secret, PAIRING_TEST_VECTOR.nonce);
    assert.equal(code, "625877");
    assert.equal(formatVerificationCode(code), "625 877");
  });

  it("enforces TLS policy on pairing URIs", () => {
    const tailscaleUri = buildPairingUri({
      scheme: "arquivoteca",
      version: 2,
      name: "HomeLab",
      pair: PAIRING_TEST_VECTOR.secret,
      urls: ["https://homelab.example.ts.net:8520"],
    });
    const parsed = parsePairingUri(tailscaleUri);
    assert.equal(parsed.scheme, "arquivoteca");
    assert.equal(parsed.version, 2);
    assert.equal(parsed.pair, PAIRING_TEST_VECTOR.secret);
    assert.deepEqual(parsed.urls, ["https://homelab.example.ts.net:8520"]);

    // LAN route without fp must fail
    assert.throws(() =>
      buildPairingUri({
        scheme: "arquivoteca",
        version: 2,
        name: "HomeLab",
        pair: PAIRING_TEST_VECTOR.secret,
        urls: ["https://192.168.1.50:8520"],
      }),
    );

    // LAN route with valid 64-hex fp must succeed
    const fp = "a".repeat(64);
    const lanUri = buildPairingUri({
      scheme: "arquivoteca",
      version: 2,
      name: "HomeLab",
      pair: PAIRING_TEST_VECTOR.secret,
      urls: ["https://homelab.example.ts.net:8520", "https://192.168.1.50:8520"],
      fp,
    });
    assert.equal(parsePairingUri(lanUri).fp, fp);
  });

  it("discovers the configured MagicDNS suffix and applies TLS policy without domain assumptions", () => {
    for (const suffix of ["mesh.example.org", "example.ts.net"]) {
      const url = `https://lab.${suffix}:8520`;
      assert.equal(meshOrigin(JSON.stringify({
        BackendState: "Running", CurrentTailnet: { MagicDNSSuffix: suffix }, Self: { HostName: "LAB" },
      })), url);
      const uri = buildPairingUri({ scheme: "arquivoteca", version: 2, name: "Lab",
        pair: PAIRING_TEST_VECTOR.secret, urls: [url] });
      assert.deepEqual(parsePairingUri(uri).urls, [url]);
    }
    assert.equal(meshOrigin(JSON.stringify({ BackendState: "Stopped" })), undefined);
    for (const url of ["https://100.64.1.2", "https://[::ffff:c0a8:101]", "https://hub.local"]) {
      assert.throws(() => buildPairingUri({ scheme: "arquivoteca", version: 2, name: "Lab",
        pair: PAIRING_TEST_VECTOR.secret, urls: [url] }), /fingerprint/);
    }
    assert.throws(() => parsePairingUri(
      `arquivoteca://pair?v=2&name=Lab&pair=${PAIRING_TEST_VECTOR.secret}&url=http://lab.example.org`,
    ), /HTTPS/);
  });

  it("completes full claim -> approve -> poll -> ack -> Bearer -> revoke flow and stores only SHA-256 hashes", async () => {
    const dataDir = tempDir("arquivoteca-pair-");
    const runtime = await createArquivotecaServer(
      loadConfig({ dataDir, publicUrls: ["https://homelab.example.ts.net:8520"] }),
    );
    try {
      // 1. Start pairing session on local admin endpoint
      const startRes = await runtime.app.inject({
        method: "POST",
        url: "/v1/admin/pair/start",
        payload: { name: "Homelab Test" },
      });
      assert.equal(startRes.statusCode, 200);
      const startBody = startRes.json() as { secret: string; uri: string; qrDataUrl: string };
      assert.match(startBody.secret, /^[0-9a-f]{32}$/);
      assert.ok(startBody.uri.startsWith("arquivoteca://pair?"));
      assert.ok(startBody.qrDataUrl.startsWith("data:image/png;base64,"));

      // 2. Client submits claim with nonce and verifies code locally
      const nonce = "0123456789abcdef";
      const expectedCode = computeVerificationCode(startBody.secret, nonce);
      const claimRes = await runtime.app.inject({
        method: "POST",
        url: "/v1/pair/claim",
        payload: { secret: startBody.secret, device: "Galaxy S24+", platform: "android", nonce },
      });
      assert.equal(claimRes.statusCode, 202);
      const claimBody = claimRes.json() as { requestId: string; code: string; expiresInSec: number };
      assert.equal(claimBody.code, expectedCode);
      assert.equal(claimBody.expiresInSec, 120);

      // 3. Pending poll before approval
      const pendingRes = await runtime.app.inject({
        method: "GET",
        url: `/v1/pair/claim/${claimBody.requestId}`,
        headers: { "x-pair-secret": startBody.secret },
      });
      assert.equal(pendingRes.statusCode, 200);
      assert.equal(pendingRes.json().status, "pending");

      // 4. Approve on server
      const approveRes = await runtime.app.inject({
        method: "POST",
        url: "/v1/admin/pair/approve",
        payload: { requestId: claimBody.requestId, role: "owner" },
      });
      assert.equal(approveRes.statusCode, 200);

      // 5. Reusing secret after approval returns 410 secret_used
      const reuseRes = await runtime.app.inject({
        method: "POST",
        url: "/v1/pair/claim",
        payload: { secret: startBody.secret, device: "Attacker", platform: "linux", nonce: "fedcba9876543210" },
      });
      assert.equal(reuseRes.statusCode, 410);
      assert.equal(reuseRes.json().error, "secret_used");

      // 6. Poll delivers token (and redelivers before ack)
      const poll1 = await runtime.app.inject({
        method: "GET",
        url: `/v1/pair/claim/${claimBody.requestId}`,
        headers: { "x-pair-secret": startBody.secret },
      });
      assert.equal(poll1.statusCode, 200);
      const approved = poll1.json() as { status: string; token: string; deviceId: string; role: string };
      assert.equal(approved.status, "approved");
      assert.match(approved.token, /^[0-9a-f]{64}$/);
      assert.equal(approved.role, "owner");

      // Redelivery works before ack
      const poll2 = await runtime.app.inject({
        method: "GET",
        url: `/v1/pair/claim/${claimBody.requestId}`,
        headers: { "x-pair-secret": startBody.secret },
      });
      assert.equal(poll2.json().token, approved.token);

      // 7. Ack wipes in-memory token copy
      const ackRes = await runtime.app.inject({
        method: "POST",
        url: `/v1/pair/claim/${claimBody.requestId}/ack`,
        headers: { "x-pair-secret": startBody.secret },
      });
      assert.equal(ackRes.statusCode, 200);

      const pollAfterAck = await runtime.app.inject({
        method: "GET",
        url: `/v1/pair/claim/${claimBody.requestId}`,
        headers: { "x-pair-secret": startBody.secret },
      });
      assert.equal(pollAfterAck.json().status, "expired");
      assert.equal(pollAfterAck.json().token, undefined);

      // 8. Check devices.json contains only SHA-256 hash and mode 0600
      const devicesPath = runtime.pairing.getDevicesFilePath();
      const rawDevicesFile = fs.readFileSync(devicesPath, "utf8");
      assert.ok(!rawDevicesFile.includes(approved.token), "Plain token must never be written to disk");
      assert.ok(rawDevicesFile.includes(sha256Hex(approved.token)), "SHA-256 hash of token must be stored");
      const mode = fs.statSync(devicesPath).mode & 0o777;
      assert.equal(mode, 0o600);

      // 9. Bearer authentication works
      const pairCheck = await runtime.app.inject({
        method: "GET",
        url: "/v1/pair",
        headers: { authorization: `Bearer ${approved.token}` },
      });
      assert.equal(pairCheck.statusCode, 200);
      assert.equal(pairCheck.json().deviceId, approved.deviceId);
      assert.equal(pairCheck.json().app, "arquivoteca");

      // 10. Revoking device immediately invalidates token
      const revokeRes = await runtime.app.inject({
        method: "DELETE",
        url: `/v1/admin/devices/${approved.deviceId}`,
      });
      assert.equal(revokeRes.statusCode, 200);

      const afterRevoke = await runtime.app.inject({
        method: "GET",
        url: "/v1/pair",
        headers: { authorization: `Bearer ${approved.token}` },
      });
      assert.equal(afterRevoke.statusCode, 401);
    } finally {
      await runtime.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("enforces max 5 claims per secret (429 too_many_claims)", async () => {
    const dataDir = tempDir("arquivoteca-limit-");
    const runtime = await createArquivotecaServer(loadConfig({ dataDir, publicUrls: ["https://homelab.mesh.example.org:8520"] }));
    try {
      const startRes = await runtime.app.inject({ method: "POST", url: "/v1/admin/pair/start", payload: {} });
      const { secret } = startRes.json() as { secret: string };

      for (let i = 0; i < 5; i++) {
        const res = await runtime.app.inject({
          method: "POST",
          url: "/v1/pair/claim",
          payload: { secret, device: `Device ${i}`, platform: "ios", nonce: `000000000000000${i}` },
        });
        assert.equal(res.statusCode, 202);
      }

      const sixth = await runtime.app.inject({
        method: "POST",
        url: "/v1/pair/claim",
        payload: { secret, device: "Device 6", platform: "ios", nonce: "0000000000000009" },
      });
      assert.equal(sixth.statusCode, 429);
      assert.equal(sixth.json().error, "too_many_claims");
    } finally {
      await runtime.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
