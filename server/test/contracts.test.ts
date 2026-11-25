import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createArquivotecaServer } from "../src/app.js";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { PairingManager } from "../src/pairing.js";

const remote = { host: "drive.mesh.example.org", "x-forwarded-for": "192.0.2.10" };

async function setup(t: TestContext, overrides: Partial<ServerConfig> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "arquivoteca-contracts-"));
  let runtime: Awaited<ReturnType<typeof createArquivotecaServer>> | undefined;
  t.after(async () => {
    try {
      await runtime?.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
  runtime = await createArquivotecaServer(loadConfig({
    dataDir, demoMode: false, ocrEnabled: false, redundancyEnabled: false,
    publicUrls: ["https://drive.mesh.example.org:8520"],
    ...overrides,
  }));
  return runtime;
}

test("HTTP pairing rejects non-string claim fields without an internal error", async (t) => {
  const { app } = await setup(t);
  const valid = { secret: "a".repeat(32), nonce: "0123456789abcdef", device: "Tablet", platform: "web" };
  const invalidFields = [
    ["secret", 42], ["nonce", []], ["device", {}], ["platform", true],
  ] as const;
  for (const [field, value] of invalidFields) {
    const response = await app.inject({
      method: "POST", url: "/v1/pair/claim", headers: remote,
      payload: { ...valid, [field]: value },
    });
    assert.equal(response.statusCode, 400, field);
    assert.equal(response.json().error, `invalid_${field}`);
  }
});

test("expired pairing requests cannot approve a device and stale QR secrets cannot start new requests", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "arquivoteca-pairing-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let clock = Date.UTC(2026, 0, 1);
  t.mock.method(Date, "now", () => clock);
  const pairing = new PairingManager(dataDir);
  const session = pairing.startSession({ name: "Drive", urls: ["https://drive.mesh.example.org:8520"] });
  const submit = (secret: string) => pairing.submitClaim({
    secret, device: "Tablet", platform: "web", nonce: "0123456789abcdef", clientIp: "192.0.2.10",
  });
  const request = submit(session.secret);
  assert.ok(request.ok);
  clock += 120_001;
  assert.deepEqual(pairing.pollClaim(request.requestId, session.secret, "192.0.2.10"), {
    ok: true, payload: { status: "expired" },
  });
  assert.equal(pairing.approveClaim(request.requestId, "owner").ok, false);
  assert.deepEqual(pairing.listDevices(), []);
  clock += 480_000;
  assert.deepEqual(submit(session.secret), { ok: false, status: 410, error: "secret_expired" });
});

test("demo sessions are disabled on regular installations and protected routes require a device", async (t) => {
  const { app, pairing } = await setup(t);
  const demo = await app.inject({ method: "POST", url: "/v1/demo/session", headers: remote });
  assert.equal(demo.statusCode, 404);
  assert.equal(demo.json().error, "demo_mode_disabled");
  assert.deepEqual(pairing.listDevices(), []);
  assert.equal((await app.inject({ url: "/v1/documents", headers: remote })).statusCode, 401);
  assert.equal((await app.inject({ url: "/v1/admin/devices", headers: remote })).statusCode, 403);
});

test("demo mode serves seeded files over HTTP and issues unique revocable sessions", async (t) => {
  const previous = process.env.ARQUIVOTECA_DEMO_MODE;
  process.env.ARQUIVOTECA_DEMO_MODE = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.ARQUIVOTECA_DEMO_MODE;
    else process.env.ARQUIVOTECA_DEMO_MODE = previous;
  });
  const { app } = await setup(t, { demoMode: loadConfig().demoMode });
  const sessions = await Promise.all([1, 2].map(() => app.inject({
    method: "POST", url: "/v1/demo/session", headers: remote,
  })));
  assert.deepEqual(sessions.map(({ statusCode }) => statusCode), [200, 200]);
  const [first, second] = sessions.map((response) => response.json());
  assert.notEqual(first.token, second.token);
  assert.ok(first.demoMode && second.demoMode);
  const auth = { ...remote, authorization: `Bearer ${first.token}` };
  const response = await app.inject({ url: "/v1/documents", headers: auth });
  assert.equal(response.statusCode, 200);
  assert.ok(response.json().documents.length > 1);

  const revoked = await app.inject({
    method: "DELETE", url: `/v1/admin/devices/${second.deviceId}`, headers: auth,
  });
  assert.equal(revoked.statusCode, 200);
  const blocked = await app.inject({
    url: "/v1/documents", headers: { ...remote, authorization: `Bearer ${second.token}` },
  });
  assert.equal(blocked.statusCode, 401);
  assert.equal((await app.inject({ url: "/v1/documents", headers: auth })).statusCode, 200);
});

test("invalid resumable upload chunks preserve the offset and allow a correct retry", async (t) => {
  const { app, pairing } = await setup(t);
  const first = pairing.issueDirectDevice("Tablet", "web");
  const second = pairing.issueDirectDevice("Phone", "web");
  const auth = { ...remote, authorization: `Bearer ${first.token}` };
  const content = Buffer.from("example");
  const started = await app.inject({
    method: "POST", url: "/v1/uploads", headers: auth,
    payload: { fileName: "example.txt", totalSize: content.length, expectedSha256: createHash("sha256").update(content).digest("hex") },
  });
  assert.equal(started.statusCode, 201);
  const url = `/v1/uploads/${started.json().session.id}`;
  const other = { ...remote, authorization: `Bearer ${second.token}` };
  assert.equal((await app.inject({ url, headers: other })).statusCode, 404);
  const incomplete = await app.inject({ method: "POST", url: `${url}/complete`, headers: auth });
  assert.equal(incomplete.statusCode, 400);
  assert.match(incomplete.json().error, /^incomplete_upload:/);

  const patch = (offset: string, payload: Buffer) => app.inject({
    method: "PATCH", url, payload,
    headers: { ...auth, "content-type": "application/octet-stream", "upload-offset": offset },
  });
  assert.equal((await patch("-1", content)).statusCode, 400);
  assert.equal((await patch("1", content.subarray(1))).statusCode, 409);
  assert.equal((await patch("0", Buffer.concat([content, Buffer.from("!")]))).statusCode, 413);
  const resumable = await app.inject({ url, headers: auth });
  assert.equal(resumable.statusCode, 200);
  assert.equal(resumable.json().session.receivedBytes, 0);
  assert.equal(resumable.json().session.tempPath, undefined);
  const uploaded = await patch("0", content);
  assert.equal(uploaded.statusCode, 200);
  assert.equal(uploaded.headers["upload-offset"], String(content.length));
  assert.equal((await app.inject({ method: "POST", url: `${url}/complete`, headers: auth })).statusCode, 201);
});

test("manifest fields stay public and the advertised health endpoint answers without a token", async (t) => {
  const { app, pairing } = await setup(t);
  const { token } = pairing.issueDirectDevice("Tablet", "web");
  const response = await app.inject({ url: "/.well-known/suite-service.json", headers: remote });
  assert.equal(response.statusCode, 200);
  const manifest = response.json();
  assert.deepEqual(Object.keys(manifest).sort(), [
    "app", "capabilities", "displayName", "healthPath", "license", "links", "minClientVersion", "pairing",
    "schemaVersion", "suite", "version",
  ]);
  assert.ok(manifest.displayName && manifest.version && manifest.capabilities.includes("ocr-pipeline"));
  assert.ok(!response.body.includes(token));
  assert.equal(manifest.healthPath, "/healthz");
  const health = await app.inject({ url: manifest.healthPath, headers: remote });
  assert.equal(health.statusCode, 200);
  assert.equal(health.json().ok, true);
});

test("the pairing QR uses current Headscale DNS when public URLs are omitted", async (t) => {
  const bin = mkdtempSync(join(tmpdir(), "arquivoteca-mesh-"));
  const previous = process.env.PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
    rmSync(bin, { recursive: true, force: true });
  });
  process.env.PATH = bin;
  const fakeTailscale = join(bin, "tailscale");
  const status = JSON.stringify({
    BackendState: "Running",
    CurrentTailnet: { MagicDNSSuffix: "mesh.example.org" },
    Self: { HostName: "drive" },
  });
  writeFileSync(fakeTailscale, `#!/bin/sh
[ "$#" -eq 2 ] && [ "$1" = status ] && [ "$2" = --json ] || exit 2
printf '%s' '${status}'
`, { mode: 0o755 });

  const { app } = await setup(t, { publicUrls: [] });
  const pair = () => app.inject({ method: "POST", url: "/v1/admin/pair/start", headers: { host: "localhost" } });
  const session = await pair();
  assert.equal(session.statusCode, 200);
  const { uri, secret, qrDataUrl } = session.json();
  assert.match(qrDataUrl, /^data:image\/png;base64,/);
  const params = new URL(uri).searchParams;
  assert.deepEqual(params.getAll("url"), ["https://drive.mesh.example.org:8520"]);
  assert.equal(params.get("pair"), secret);

  writeFileSync(fakeTailscale, "#!/bin/sh\nexit 1\n");
  assert.equal((await pair()).statusCode, 400);
});
