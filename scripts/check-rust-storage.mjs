import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { createArquivotecaServer } from "../server/src/app.ts";
import { loadConfig } from "../server/src/config.ts";

const directory = mkdtempSync(join(tmpdir(), "baud-parity-"));
const legacy = await createArquivotecaServer(loadConfig({
  dataDir: directory, ocrEnabled: false, redundancyEnabled: false,
}));
let service;
try {
  const owner = legacy.pairing.issueDirectDevice("Fixture owner", "macos", "owner");
  const friend = legacy.pairing.issueDirectDevice("Fixture friend", "android", "friend");
  const headers = { authorization: "Bearer " + owner.token };
  const friendHeaders = { authorization: "Bearer " + friend.token };
  const seeded = await legacy.app.inject({
    method: "POST",
    url: "/v1/documents/upload",
    headers,
    payload: { fileName: "Ação.txt", contentText: "documento legado", tags: ["pesquisa"] },
  });
  assert.equal(seeded.statusCode, 201, seeded.body);
  const { document } = seeded.json();
  const path = "/v1/documents/" + document.id;

  const network = createServer();
  network.listen(0, "127.0.0.1");
  await once(network, "listening");
  const port = network.address().port;
  await new Promise((resolve) => network.close(resolve));
  const address = `http://127.0.0.1:${port}`;
  const env = { ...process.env, ARQUIVOTECA_DATA_DIR: directory, ARQUIVOTECA_HOST: "127.0.0.1", ARQUIVOTECA_PORT: String(port) };
  service = spawn(new URL("../server/rust/target/release/baud", import.meta.url).pathname, [], {
    env, stdio: "inherit",
  });
  let ready = false;
  for (let i = 0; i < 160; i++) {
    try { ready = (await fetch(address + "/healthz")).ok; } catch {}
    if (ready) break;
    assert.equal(service.exitCode, null);
    await setTimeout(30);
  }
  assert.ok(ready, "Rust listener failed to become ready");

  const reads = [
    ["/.well-known/suite-service.json", {}, "json"],
    ["/v1/documents", headers, "json"],
    [path, headers, "json"],
    [path, friendHeaders, "json"],
    [path + "/versions", headers, "json"],
    ["/v1/folders", headers, "json"],
    ["/v1/tags", headers, "json"],
    ["/v1/search?q=acao", headers, "json"],
    ["/v1/search?q=acao", friendHeaders, "json"],
    [path + "/content", {}, "json"],
    [path + "/content", headers, "body"],
    [path + "/content?download=1", headers, "body"],
    [path + "/versions/1/content", { ...headers, range: "bytes=2-5" }, "body"],
    [path + "/versions/1/content", { ...headers, range: "bytes=-6" }, "body"],
    [path + "/versions/1/content", { ...headers, range: "bytes=90-91" }, "json"],
  ];
  for (const [path, headers, type] of reads) {
    const old = await legacy.app.inject({ method: "GET", url: path, headers });
    const migrated = await fetch(address + path, { headers });
    assert.equal(migrated.status, old.statusCode, path);
    for (const header of ["content-type", "content-range", "content-disposition", "etag", "cache-control", "referrer-policy"]) {
      assert.equal(migrated.headers.get(header), old.headers[header] ?? null, path + " " + header);
    }
    if (type === "json") {
      assert.deepEqual(await migrated.json(), old.json(), path);
    } else {
      assert.deepEqual(Buffer.from(await migrated.arrayBuffer()), old.rawPayload, path);
    }
  }

  const uploaded = await fetch(address + "/v1/documents/upload", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ fileName: "Ação.txt", contentText: "documento legado", documentId: document.id }),
  });
  const saved = await uploaded.json();
  assert.equal(uploaded.status, 201, JSON.stringify(saved));
  assert.equal(saved.deduplicated, true);
  assert.equal(saved.isNewVersion, true);
  assert.equal(saved.version.versionNumber, 2);
  const fromLegacy = await legacy.app.inject({ method: "GET", url: path, headers });
  assert.deepEqual(fromLegacy.json().versions[0], saved.version);

  const pending = await legacy.app.inject({
    method: "POST", url: "/v1/uploads", headers,
    payload: { fileName: "Retomada.txt", totalSize: 9, changeNote: "Sesão anterior" },
  });
  assert.equal(pending.statusCode, 201, pending.body);
  const uploadPath = "/v1/uploads/" + pending.json().session.id;
  const parcial = await legacy.app.inject({
    method: "PATCH", url: uploadPath,
    headers: { ...headers, "content-type": "application/octet-stream", "upload-offset": "0" },
    payload: Buffer.from("abcd"),
  });
  assert.equal(parcial.statusCode, 200, parcial.body);
  const nodeSession = await legacy.app.inject({ method: "GET", url: uploadPath, headers });
  const rustSession = await fetch(address + uploadPath, { headers });
  assert.deepEqual(await rustSession.json(), nodeSession.json());

  const chunk = (offset, body) => fetch(address + uploadPath, {
    method: "PATCH",
    headers: { ...headers, "content-type": "application/octet-stream", "upload-offset": String(offset) },
    body,
  });
  const invalid = await chunk(0, "efghi");
  assert.equal(invalid.status, 409);
  assert.deepEqual(await invalid.json(), { error: "offset_mismatch: expected 4, got 0" });
  const resumed = await chunk(4, "efghi");
  assert.equal(resumed.status, 200);
  assert.equal(resumed.headers.get("upload-offset"), "9");

  const complete = () => fetch(address + uploadPath + "/complete", { method: "POST", headers });
  const outcomes = await Promise.all([complete(), complete()]);
  assert.deepEqual(outcomes.map((res) => res.status).sort(), [201, 409]);
  const completed = await outcomes.find((res) => res.status === 201).json();
  const rebuilt = await legacy.app.inject({
    method: "GET", url: "/v1/documents/" + completed.document.id + "/content", headers,
  });
  assert.equal(rebuilt.body, "abcdefghi");
  assert.equal(completed.version.changeNote, "Sesão anterior");

  const folder = await fetch(address + "/v1/folders", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ name: "Leitura / ciência" }),
  });
  assert.equal(folder.status, 201);
  const folderId = (await folder.json()).folder.id;
  const moved = await fetch(address + path, {
    method: "PATCH",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ name: "Ação revisada.txt", folderId, addTags: ["auditoria"], offlinePinned: true }),
  });
  assert.equal(moved.status, 200);
  assert.equal((await moved.json()).document.folderId, folderId);
  const query = "/v1/search?q=acao+auditoria";
  const oldSearch = await legacy.app.inject({ method: "GET", url: query, headers });
  assert.deepEqual(await (await fetch(address + query, { headers })).json(), oldSearch.json());
  const restored = await fetch(address + path + "/versions/1/restore", { method: "POST", headers });
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).version.versionNumber, 3);
  assert.equal((await fetch(address + path, { method: "DELETE", headers })).status, 200);
  assert.deepEqual((await (await fetch(address + query, { headers })).json()).results, []);
  assert.equal((await fetch(address + path + "/restore", { method: "POST", headers })).status, 200);
  assert.equal((await (await fetch(address + query, { headers })).json()).results.length, 1);

  const ticketResponse = await fetch(address + path + "/stream-ticket", { method: "POST", headers });
  assert.equal(ticketResponse.status, 200);
  const ticket = await ticketResponse.json();
  const link = address + ticket.path + "?ticket=" + ticket.ticket;
  assert.equal((await fetch(link)).status, 200);
  assert.equal(legacy.pairing.revokeDevice(owner.device.id), true);
  assert.equal((await fetch(link)).status, 401);
  console.log(`Baú matched ${reads.length} HTTP reads on Node-created data. Node read the Rust version and Rust resumed a Node upload without duplicating a version and honored device revocation.`);
} finally {
  if (service && service.exitCode === null && service.signalCode === null) {
    const finished = once(service, "exit");
    service.kill("SIGTERM");
    await finished;
  }
  await legacy.close();
  rmSync(directory, { recursive: true, force: true });
}
