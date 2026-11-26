import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { createArquivotecaServer } from "../server/src/app.ts";
import { loadConfig } from "../server/src/config.ts";
import { PairingManager, computeVerificationCode } from "../server/src/pairing.ts";
import { parsePairingUri } from "../shared/routes.mjs";

function buildMinimalPdfWithText(text) {
  const escaped = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const contentStream = `BT /F1 12 Tf 40 700 Td (${escaped}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 900 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(contentStream, "latin1")} >>\nstream\n${contentStream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = Buffer.byteLength(pdf, "latin1");
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const xref = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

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
  const env = { ...process.env, ARQUIVOTECA_OCR_ENABLED: "false", ARQUIVOTECA_DEMO_MODE: "false", ARQUIVOTECA_REDUNDANCY_ENABLED: "false", ARQUIVOTECA_REDUNDANCY_ADAPTER: "dry_run", ARQUIVOTECA_DATA_DIR: directory, ARQUIVOTECA_HOST: "127.0.0.1", ARQUIVOTECA_PORT: String(port) };
  if (process.env.BAU_TEST_RCLONE === "1") {
    env.RCLONE_CONFIG = join(directory, "rclone.conf");
    const password = execFileSync("rclone", ["obscure", "fixture-password"], { env, encoding: "utf8" }).trim();
    writeFileSync(env.RCLONE_CONFIG, [
      "[fixture_local]", "type = local", "", "[fixture_crypt]", "type = crypt",
      "remote = fixture_local:" + join(directory, "encrypted"), "password = " + password, "",
    ].join("\n"), { mode: 0o600 });
  }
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

  if (existsSync("web/dist/index.html")) {
    const html = readFileSync("web/dist/index.html", "utf8");
    assert.equal(await (await fetch(address + "/")).text(), html);
    assert.equal(await (await fetch(address + "/deep-link")).text(), html);
    for (const [, asset] of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) {
      const served = await fetch(address + asset);
      assert.equal(served.status, 200);
      assert.ok(!served.headers.get("content-type").includes("text/html"));
      assert.deepEqual(Buffer.from(await served.arrayBuffer()), readFileSync("web/dist" + asset));
    }
    for (const missing of ["/v1/missing", "/.well-known/missing"]) {
      const response = await fetch(address + missing);
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { error: "not_found" });
    }
  }

  const reads = [
    ["/.well-known/suite-service.json", {}, "json"],
    ["/v1/documents", headers, "json"],
    ["/v1/stats", headers, "json"],
    ["/v1/ocr/status", headers, "json"],
    ["/v1/redundancy/status", headers, "json"],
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

  const encoded = { ...headers, "content-type": "application/json" };
  const uploadPadded = await fetch(address + "/v1/documents/upload", {
    method: "POST", headers: encoded,
    body: JSON.stringify({ fileName: "URL-safe.bin", contentBase64: "_w==" }),
  });
  assert.equal(uploadPadded.status, 201);
  const directId = (await uploadPadded.json()).document.id;
  assert.deepEqual(Buffer.from(await (await fetch(address + "/v1/documents/" + directId + "/content", { headers })).arrayBuffer()), Buffer.from([0xff]));

  const resumedPadded = await fetch(address + "/v1/uploads", {
    method: "POST", headers: encoded,
    body: JSON.stringify({ fileName: "URL-safe retomado.bin", totalSize: 1 }),
  });
  assert.equal(resumedPadded.status, 201);
  const resumedPaddedPath = address + "/v1/uploads/" + (await resumedPadded.json()).session.id;
  const paddedChunk = await fetch(resumedPaddedPath, {
    method: "PATCH", headers: { ...encoded, "upload-offset": "0" },
    body: JSON.stringify({ chunkBase64: "_w==" }),
  });
  assert.equal(paddedChunk.status, 200);
  const completedPadded = await fetch(resumedPaddedPath + "/complete", { method: "POST", headers });
  assert.equal(completedPadded.status, 201);
  const resumedId = (await completedPadded.json()).document.id;
  assert.deepEqual(Buffer.from(await (await fetch(address + "/v1/documents/" + resumedId + "/content", { headers })).arrayBuffer()), Buffer.from([0xff]));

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

  const start = (urls, fp) => fetch(address + "/v1/admin/pair/start", {
    method: "POST", headers: encoded, body: JSON.stringify({ name: "Baú Fixture", urls, fp }),
  });
  assert.equal((await start(["https://100.64.0.20:8520"])).status, 400);
  const started = await start(["https://bau.mesh.example.test:8520"]);
  assert.equal(started.status, 200);
  const invite = await started.json();
  assert.deepEqual(parsePairingUri(invite.uri).urls, ["https://bau.mesh.example.test:8520"]);
  const png = Buffer.from(invite.qrDataUrl.split(",")[1], "base64");
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  assert.equal(png.readUInt32BE(16), 280);
  const nonce = "0123456789abcdef";
  const claimResponse = await fetch(address + "/v1/pair/claim", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret: invite.secret, nonce, device: "Fixture Rust", platform: "android" }),
  });
  assert.equal(claimResponse.status, 202);
  const claim = await claimResponse.json();
  assert.equal(claim.code, computeVerificationCode(invite.secret, nonce));
  const pendingRequests = await (await fetch(address + "/v1/admin/pair/requests", { headers })).json();
  assert.equal(pendingRequests.requests[0].requestId, claim.requestId);
  const approved = await fetch(address + "/v1/admin/pair/approve", {
    method: "POST", headers: encoded,
    body: JSON.stringify({ requestId: claim.requestId, role: "friend", friendLabel: "Fixture" }),
  });
  assert.equal(approved.status, 200);
  const claimUrl = address + "/v1/pair/claim/" + claim.requestId;
  const claimHeaders = { "x-pair-secret": invite.secret };
  const delivery = await fetch(claimUrl, { headers: claimHeaders });
  assert.equal(delivery.headers.get("cache-control"), "no-store");
  const received = await delivery.json();
  assert.equal(received.status, "approved");
  assert.equal(received.role, "friend");
  assert.ok(!readFileSync(join(directory, "devices.json"), "utf8").includes(received.token));
  const pairedByRust = new PairingManager(directory).authenticateBearer("Bearer " + received.token);
  assert.equal(pairedByRust.id, received.deviceId);
  await fetch(claimUrl + "/ack", { method: "POST", headers: claimHeaders });
  assert.deepEqual(await (await fetch(claimUrl, { headers: claimHeaders })).json(), { status: "expired" });
  const revoke = await fetch(address + "/v1/admin/devices/" + received.deviceId, { method: "DELETE", headers });
  assert.equal(revoke.status, 200);
  assert.equal((await fetch(address + "/v1/pair", {
    headers: { authorization: "Bearer " + received.token },
  })).status, 401);

  const legacyPdf = await legacy.app.inject({
    method: "POST", url: "/v1/documents/upload", headers,
    payload: { fileName: "Preview.pdf", mimeType: "application/pdf",
      contentBase64: buildMinimalPdfWithText("Nota fiscal de teste orchid").toString("base64") },
  });
  assert.equal(legacyPdf.statusCode, 201, legacyPdf.body);
  const pdfUrl = "/v1/documents/" + legacyPdf.json().document.id + "/preview/";
  for (const page of ["1", "2", "0", "1?version=7"]) {
    const legacyPreview = await legacy.app.inject({ method: "GET", url: pdfUrl + page, headers });
    const rustPreview = await fetch(address + pdfUrl + page, { headers });
    assert.equal(rustPreview.status, legacyPreview.statusCode, page);
    assert.deepEqual(Buffer.from(await rustPreview.arrayBuffer()), legacyPreview.rawPayload, page);
  }

  const rendered = await fetch(address + pdfUrl + "1", { headers });
  const raster = await legacy.app.inject({
    method: "POST", url: "/v1/documents/upload", headers,
    payload: { fileName: "Digitalização.png", mimeType: "image/png",
      contentBase64: Buffer.from(await rendered.arrayBuffer()).toString("base64") },
  });
  assert.equal(raster.statusCode, 201, raster.body);

  const sharePayload = {
    targetType: "document", targetId: document.id, kind: "temp_link",
    password: "fixture-password", maxDownloads: 1,
  };
  const oldShare = await legacy.app.inject({
    method: "POST", url: "/v1/shares", headers, payload: sharePayload,
  });
  assert.equal(oldShare.statusCode, 201, oldShare.body);
  const publicPath = oldShare.json().publicPath;
  const protectedUrl = address + publicPath;
  const passwordHeaders = { "x-share-password": sharePayload.password };
  const oldPublic = await legacy.app.inject({ method: "GET", url: publicPath, headers: passwordHeaders });
  assert.deepEqual(await (await fetch(protectedUrl, { headers: passwordHeaders })).json(), oldPublic.json());
  assert.equal((await fetch(protectedUrl)).status, 401);
  assert.equal((await fetch(protectedUrl, { headers: { "x-share-password": "wrong" } })).status, 403);
  const downloadUrl = protectedUrl + "/content";
  assert.equal((await fetch(downloadUrl, { method: "HEAD", headers: passwordHeaders })).status, 200);
  assert.equal((await fetch(downloadUrl, { headers: { ...passwordHeaders, range: "bytes=999-" } })).status, 416);
  const ranged = () => fetch(downloadUrl, { headers: { ...passwordHeaders, range: "bytes=0-2" } });
  const publicResults = await Promise.all([ranged(), ranged()]);
  assert.deepEqual(publicResults.map((res) => res.status).sort(), [206, 410]);
  assert.equal(await publicResults.find((res) => res.status === 206).text(), "doc");

  const rustShare = await fetch(address + "/v1/shares", {
    method: "POST", headers: encoded, body: JSON.stringify(sharePayload),
  });
  assert.equal(rustShare.status, 201);
  const createdShare = await rustShare.json();
  const openedInNode = await legacy.app.inject({
    method: "GET", url: createdShare.publicPath, headers: passwordHeaders,
  });
  assert.equal(openedInNode.statusCode, 200, openedInNode.body);
  assert.equal((await fetch(address + "/v1/shares/" + createdShare.share.id, { method: "DELETE", headers })).status, 200);
  assert.equal((await fetch(address + createdShare.publicPath, { headers: passwordHeaders })).status, 410);

  for (const restricted of ["/v1/stats", "/v1/redundancy/status", "/v1/ocr/status"]) {
    assert.equal((await fetch(address + restricted, { headers: friendHeaders })).status, 403);
  }
  const redundancyPatch = await fetch(address + "/v1/redundancy/config", {
    method: "PATCH", headers: encoded, body: JSON.stringify({ enabled: true, adapter: "dry_run" }),
  });
  assert.equal(redundancyPatch.status, 200);
  assert.equal((await redundancyPatch.json()).config.enabled, true);
  const sync = await fetch(address + "/v1/redundancy/sync-now", { method: "POST", headers });
  assert.equal((await sync.json()).newlyQueued, 0);
  let redundancyReport;
  for (let i = 0; i < 100; i++) {
    redundancyReport = await (await fetch(address + "/v1/redundancy/status", { headers })).json();
    if (redundancyReport.counts.queued === 0 && redundancyReport.counts.syncing === 0) break;
    await setTimeout(25);
  }
  assert.equal(redundancyReport.counts.queued, 0);
  assert.equal(redundancyReport.counts.syncing, 0);
  assert.equal(redundancyReport.counts.failed, 0);
  assert.ok(redundancyReport.counts.synced >= 3);
  const legacyRedundancy = await legacy.app.inject({ method: "GET", url: "/v1/redundancy/status", headers });
  assert.deepEqual(legacyRedundancy.json().counts, redundancyReport.counts);

  if (process.env.BAU_TEST_RCLONE === "1") {
    const configureCrypt = await fetch(address + "/v1/redundancy/config", {
      method: "PATCH", headers: encoded,
      body: JSON.stringify({ adapter: "rclone", remote: "fixture_crypt:", dryRun: false, encrypted: true }),
    });
    assert.equal(configureCrypt.status, 200);
    let copies;
    for (let index = 0; index < 200; index++) {
      copies = (await (await fetch(address + "/v1/redundancy/status", { headers })).json())
        .jobs.filter((job) => job.adapter === "rclone");
      if (copies.length && copies.every((job) => ["synced", "failed"].includes(job.status))) break;
      await setTimeout(50);
    }
    assert.ok(copies?.length > 0);
    assert.ok(copies.every((job) => job.status === "synced"), JSON.stringify(copies));
    const copy = copies.find((job) => job.sha256 === seeded.json().version.sha256);
    assert.ok(copy);
    assert.equal(execFileSync("rclone", ["cat", "fixture_crypt:/" + copy.remotePath], { env, encoding: "utf8" }), "documento legado");
    assert.ok(!existsSync(join(directory, "encrypted", copy.remotePath)));
  }

  const stopped = once(service, "exit");
  service.kill("SIGTERM");
  await stopped;
  service = spawn(new URL("../server/rust/target/release/baud", import.meta.url).pathname, [], {
    env: { ...env, ARQUIVOTECA_OCR_ENABLED: "true", ARQUIVOTECA_OCR_LANG: "eng" },
    stdio: "inherit",
  });
  let queue;
  for (let i = 0; i < 160; i++) {
    try {
      const response = await fetch(address + "/v1/ocr/status", { headers });
      if (response.ok) queue = await response.json();
      if (queue?.queued === 0 && queue?.processing === 0) break;
    } catch {}
    await setTimeout(100);
  }
  assert.ok(queue?.done > 0);
  assert.equal(queue.queued, 0);
  assert.equal(queue.processing, 0);
  assert.equal(queue.failed, 0);
  const pdf = legacyPdf.json().document;
  assert.ok(queue.recentJobs.some((job) => job.documentId === pdf.id && job.engine === "pdftotext"));
  const classified = await legacy.app.inject({ method: "GET", url: "/v1/documents/" + pdf.id, headers });
  assert.equal(classified.json().document.docType, "nota_fiscal");
  assert.ok(classified.json().document.tags.some((tag) => tag.name === "nota-fiscal"));
  const indexed = await fetch(address + "/v1/search?q=fiscal", { headers });
  assert.ok((await indexed.json()).results.some((entry) => entry.id === pdf.id || entry.document?.id === pdf.id));

  const rasterId = raster.json().document.id;
  const rasterSearch = await fetch(address + "/v1/search?q=orchid", { headers });
  const rasterResult = (await rasterSearch.json()).results.find((entry) => entry.document?.id === rasterId);
  assert.ok(rasterResult);
  assert.match(rasterResult.document.ocrEngine, /^tesseract/);

  const ticketResponse = await fetch(address + path + "/stream-ticket", { method: "POST", headers });
  assert.equal(ticketResponse.status, 200);
  const ticket = await ticketResponse.json();
  const link = address + ticket.path + "?ticket=" + ticket.ticket;
  assert.equal((await fetch(link)).status, 200);
  assert.equal(legacy.pairing.revokeDevice(owner.device.id), true);
  assert.equal((await fetch(link)).status, 401);
  const demoDisabled = await fetch(address + "/v1/demo/session", { method: "POST" });
  assert.equal(demoDisabled.status, 404);
  assert.deepEqual(await demoDisabled.json(), { error: "demo_mode_disabled" });
  const stoppedForDemo = once(service, "exit");
  service.kill("SIGTERM");
  await stoppedForDemo;
  service = spawn(new URL("../server/rust/target/release/baud", import.meta.url).pathname, [], {
    env: { ...env, ARQUIVOTECA_DEMO_MODE: "true", ARQUIVOTECA_OCR_ENABLED: "true", ARQUIVOTECA_DATA_DIR: join(directory, "demo") },
    stdio: "inherit",
  });
  let demo;
  for (let i = 0; i < 100; i++) {
    try {
      const response = await fetch(address + "/v1/demo/session", { method: "POST" });
      if (response.ok) { demo = await response.json(); break; }
    } catch {}
    assert.equal(service.exitCode, null);
    await setTimeout(50);
  }
  assert.ok(demo?.token);
  assert.equal(demo.role, "owner");
  assert.equal(demo.demoMode, true);
  const demoHeaders = { authorization: "Bearer " + demo.token };
  const demoStats = await (await fetch(address + "/v1/stats", { headers: demoHeaders })).json();
  assert.equal(demoStats.storage.documentsCount, 4);
  assert.equal(demoStats.storage.versionsCount, 5);
  assert.equal(demoStats.ocr.done, 5);
  const demoSearch = await (await fetch(address + "/v1/search?q=locacao", { headers: demoHeaders })).json();
  assert.ok(demoSearch.results.some((entry) => entry.document.docType === "contrato"));
  const demoShares = await (await fetch(address + "/v1/shares", { headers: demoHeaders })).json();
  assert.equal(demoShares.shares[0].friendLabel, "Amigos Tailscale");

  console.log(`Baú matched ${reads.length} HTTP reads on Node-created data. Node read the Rust version and Rust resumed a Node upload without duplicating a version and verified bidirectional pairing compatibility.`);
} finally {
  if (service && service.exitCode === null && service.signalCode === null) {
    const finished = once(service, "exit");
    service.kill("SIGTERM");
    await finished;
  }
  await legacy.close();
  rmSync(directory, { recursive: true, force: true });
}
