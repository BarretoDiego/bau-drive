import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";
import { createArquivotecaServer } from "../server/dist/app.js";
import { loadConfig } from "../server/dist/config.js";

const dataDir = mkdtempSync(join(tmpdir(), "baud-benchmark-"));
const blob = Buffer.alloc(8 * 1024 * 1024, 0x5a);
const legacy = await createArquivotecaServer(loadConfig({
  dataDir, ocrEnabled: false, redundancyEnabled: false,
}));
const owner = legacy.pairing.issueDirectDevice("Benchmark owner", "web", "owner");
const headers = { authorization: "Bearer " + owner.token };
const drafts = Array.from({ length: 150 }, (_, index) => ({
  fileName: `Contrato ${index}.txt`, contentText: `Fixture ${index}`, tags: ["contrato"],
}));
let documentId;
try {
  for (const contents of [...drafts, {
    fileName: "stream.bin", contentBase64: blob.toString("base64"), mimeType: "application/octet-stream",
  }]) {
    const reply = await legacy.app.inject({
      method: "POST", url: "/v1/documents/upload", headers, payload: contents,
    });
    assert.equal(reply.statusCode, 201, reply.body.slice(0, 200));
    documentId = reply.json().document.id;
  }
} finally {
  await legacy.close();
}

const workloads = [
  ["health", "/healthz", {}, 100, 8],
  ["list", "/v1/documents", headers, 80, 8],
  ["search", "/v1/search?q=contrato&limit=30", headers, 80, 8],
  ["range", `/v1/documents/${documentId}/content`, { ...headers, range: "bytes=0-1048575" }, 64, 8],
];
const reference = new Map();
const runners = {
  Node: [process.execPath, ["server/dist/index.js"]],
  Rust: ["server/rust/target/release/baud", []],
};

try {
  for (const labels of [["Node", "Rust"], ["Rust", "Node"], ["Node", "Rust"]]) {
    for (const label of labels) {
      const [file, args] = runners[label];
      const socket = createServer();
      socket.listen(0, "127.0.0.1");
      await once(socket, "listening");
      const port = socket.address().port;
      await new Promise((resolve) => socket.close(resolve));
      const address = `http://127.0.0.1:${port}`;
      const child = spawn(file, args, {
        stdio: "ignore",
        env: { ...process.env, ARQUIVOTECA_DATA_DIR: dataDir, ARQUIVOTECA_HOST: "127.0.0.1",
          ARQUIVOTECA_PORT: String(port), ARQUIVOTECA_DEMO_MODE: "false", ARQUIVOTECA_OCR_ENABLED: "false",
          ARQUIVOTECA_REDUNDANCY_ENABLED: "false",
        },
      });
      try {
        let ready = false;
        for (let index = 0; index < 100; index++) {
          try {
            await request(address + "/healthz", {});
            ready = true;
            break;
          } catch {}
          assert.equal(child.exitCode, null);
          await setTimeout(25);
        }
        assert.ok(ready);
        const idleRssKiB = rss(child.pid);
        const rows = [];
        for (const [operation, path, requestHeaders, count, concurrency] of workloads) {
          const url = address + path;
          if (operation === "list" || operation === "search") {
            const response = await fetch(url, { headers: requestHeaders });
            assert.equal(response.status, 200);
            const payload = await response.json();
            const ids = (operation === "list" ? payload.documents : payload.results.map(({ document }) => document))
              .map(({ id }) => id).sort();
            assert.equal(ids.length, operation === "list" ? drafts.length + 1 : 30);
            if (reference.has(operation)) {
              assert.deepEqual(ids, reference.get(operation), operation);
            } else {
              reference.set(operation, ids);
            }
          }
          await Promise.all(Array.from({ length: concurrency }, () => request(url, requestHeaders)));
          const started = performance.now();
          const durations = (await Promise.all(Array.from({ length: concurrency }, async (_, lane) => {
            const result = [];
            for (let index = lane; index < count; index += concurrency) {
              result.push(await request(url, requestHeaders));
            }
            return result;
          }))).flat().sort((a, b) => a - b);
          const elapsed = performance.now() - started;
          rows.push({ operation, rps: Math.round(count * 1000 / elapsed), p95Ms: +durations[Math.ceil(count * 0.95) - 1].toFixed(2) });
        }
        console.log(JSON.stringify({ label, idleRssKiB, endRssKiB: rss(child.pid), rows }));
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          const stopped = once(child, "exit");
          child.kill("SIGTERM");
          await stopped;
        }
      }
    }
  }
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}

async function request(url, headers) {
  const start = performance.now();
  const response = await fetch(url, { headers });
  assert.equal(response.status, headers.range ? 206 : 200);
  const body = await response.arrayBuffer();
  if (headers.range) assert.equal(body.byteLength, 1024 * 1024);
  return performance.now() - start;
}

function rss(pid) {
  return Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim());
}
