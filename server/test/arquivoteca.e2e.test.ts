import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createArquivotecaServer } from "../src/app.js";
import { loadConfig } from "../src/config.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Constrói um PDF mínimo válido contendo texto embutido pesquisável. */
function buildMinimalPdfWithText(text: string): Buffer {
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

describe("Arquivoteca E2E (Storage, Dedup, Versioning, Range, OCR/FTS5, Sharing, Redundancy)", () => {
  it("exposes healthz and suite discovery manifest without secrets", async () => {
    const dataDir = tempDir("arquivoteca-disc-");
    const runtime = await createArquivotecaServer(loadConfig({ dataDir }));
    try {
      const health = await runtime.app.inject({ method: "GET", url: "/healthz" });
      assert.equal(health.statusCode, 200);
      assert.equal(health.json().ok, true);
      assert.equal(health.json().app, "arquivoteca");

      const manifestRes = await runtime.app.inject({ method: "GET", url: "/.well-known/suite-service.json" });
      assert.equal(manifestRes.statusCode, 200);
      const manifest = manifestRes.json();
      assert.equal(manifest.suite, "barreto-suite");
      assert.equal(manifest.schemaVersion, 1);
      assert.equal(manifest.app, "arquivoteca");
      assert.equal(manifest.pairing.version, 2);
      assert.equal(manifest.pairing.scheme, "arquivoteca://pair");
      assert.equal(manifest.pairing.claimPath, "/v1/pair/claim");
      assert.equal(manifest.license, "AGPL-3.0-or-later");
    } finally {
      await runtime.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("handles resumable chunked upload, SHA-256 deduplication, versioning, trash/restore and HTTP Range streaming", async () => {
    const dataDir = tempDir("arquivoteca-storage-");
    const runtime = await createArquivotecaServer(loadConfig({ dataDir }));
    try {
      const { token } = runtime.pairing.issueDirectDevice("MacBook Owner", "macos", "owner");
      const auth = { authorization: `Bearer ${token}` };

      // Create folder
      const folderRes = await runtime.app.inject({
        method: "POST",
        url: "/v1/folders",
        headers: auth,
        payload: { name: "Contratos 2026" },
      });
      assert.equal(folderRes.statusCode, 201);
      const folderId = folderRes.json().folder.id as string;

      // 1. Resumable chunked upload (2 chunks)
      const contentV1 = Buffer.from(
        "CONTRATO DE PRESTACAO DE SERVICOS\nClausula 1: Contratante e Contratado acordam vigencia de 12 meses a partir de 15/06/2026.\nValor: R$ 4.500,00.",
        "utf8",
      );
      const shaV1 = createHash("sha256").update(contentV1).digest("hex");

      const initRes = await runtime.app.inject({
        method: "POST",
        url: "/v1/uploads",
        headers: auth,
        payload: {
          fileName: "contrato_servicos.txt",
          mimeType: "text/plain; charset=utf-8",
          totalSize: contentV1.byteLength,
          expectedSha256: shaV1,
          folderId,
          changeNote: "Minuta inicial",
        },
      });
      assert.equal(initRes.statusCode, 201);
      const uploadId = initRes.json().session.id as string;

      const splitAt = Math.floor(contentV1.byteLength / 2);
      const p1 = await runtime.app.inject({
        method: "PATCH",
        url: `/v1/uploads/${uploadId}`,
        headers: { ...auth, "content-type": "application/octet-stream", "upload-offset": "0" },
        payload: contentV1.subarray(0, splitAt),
      });
      assert.equal(p1.statusCode, 200);
      assert.equal(p1.json().receivedBytes, splitAt);

      // Query session status to resume
      const statusRes = await runtime.app.inject({ method: "GET", url: `/v1/uploads/${uploadId}`, headers: auth });
      assert.equal(statusRes.json().session.receivedBytes, splitAt);

      const p2 = await runtime.app.inject({
        method: "PATCH",
        url: `/v1/uploads/${uploadId}`,
        headers: { ...auth, "content-type": "application/octet-stream", "upload-offset": String(splitAt) },
        payload: contentV1.subarray(splitAt),
      });
      assert.equal(p2.statusCode, 200);
      assert.equal(p2.json().remainingBytes, 0);

      const completeRes = await runtime.app.inject({
        method: "POST",
        url: `/v1/uploads/${uploadId}/complete`,
        headers: auth,
        payload: { tags: ["juridico"] },
      });
      assert.equal(completeRes.statusCode, 201);
      const docV1 = completeRes.json().document;
      assert.equal(completeRes.json().deduplicated, false);
      assert.equal(docV1.currentVersion, 1);

      // 2. Instant deduplication via SHA-256 on identical copy in another name
      const dedupInit = await runtime.app.inject({
        method: "POST",
        url: "/v1/uploads",
        headers: auth,
        payload: {
          fileName: "contrato_copia_identica.txt",
          mimeType: "text/plain; charset=utf-8",
          totalSize: contentV1.byteLength,
          expectedSha256: shaV1,
          folderId,
        },
      });
      assert.equal(dedupInit.json().session.instantDedupAvailable, true);
      const dedupComplete = await runtime.app.inject({
        method: "POST",
        url: `/v1/uploads/${dedupInit.json().session.id}/complete`,
        headers: auth,
        payload: {},
      });
      assert.equal(dedupComplete.statusCode, 201);
      assert.equal(dedupComplete.json().deduplicated, true);

      const statsAfterDedup = await runtime.app.inject({ method: "GET", url: "/v1/stats", headers: auth });
      assert.equal(statsAfterDedup.json().storage.uniqueBlobsCount, 1);
      assert.equal(statsAfterDedup.json().storage.savedByDedupBytes, contentV1.byteLength);

      // 3. Versioning: upload v2, then restore v1 as v3
      const contentV2 = "CONTRATO DE PRESTACAO DE SERVICOS (REVISADO V2)\nClausula 1: vigencia de 24 meses.";
      const v2Res = await runtime.app.inject({
        method: "POST",
        url: "/v1/documents/upload",
        headers: auth,
        payload: {
          fileName: "contrato_servicos.txt",
          documentId: docV1.id,
          contentText: contentV2,
          changeNote: "Revisão jurídica",
        },
      });
      assert.equal(v2Res.statusCode, 201);
      assert.equal(v2Res.json().isNewVersion, true);
      assert.equal(v2Res.json().document.currentVersion, 2);

      const restoreV1 = await runtime.app.inject({
        method: "POST",
        url: `/v1/documents/${docV1.id}/versions/1/restore`,
        headers: auth,
      });
      assert.equal(restoreV1.statusCode, 200);
      assert.equal(restoreV1.json().document.currentVersion, 3);
      assert.equal(restoreV1.json().document.currentSha256, shaV1);

      // 4. Range streaming (HTTP 206 Partial Content)
      const rangeRes = await runtime.app.inject({
        method: "GET",
        url: `/v1/documents/${docV1.id}/content`,
        headers: { ...auth, range: "bytes=0-15" },
      });
      assert.equal(rangeRes.statusCode, 206);
      assert.equal(rangeRes.headers["accept-ranges"], "bytes");
      assert.equal(rangeRes.headers["content-range"], `bytes 0-15/${contentV1.byteLength}`);
      assert.equal(rangeRes.body, contentV1.subarray(0, 16).toString("utf8"));

      // Invalid range returns 416
      const badRange = await runtime.app.inject({
        method: "GET",
        url: `/v1/documents/${docV1.id}/content`,
        headers: { ...auth, range: "bytes=99999-100000" },
      });
      assert.equal(badRange.statusCode, 416);

      // 5. OCR + FTS5 + Trash/Restore
      await runtime.ocr.drain(10_000);
      const docChecked = await runtime.app.inject({ method: "GET", url: `/v1/documents/${docV1.id}`, headers: auth });
      assert.equal(docChecked.json().document.docType, "contrato");
      assert.equal(docChecked.json().document.detectedDate, "2026-06-15");

      // Soft delete hides from FTS5 search
      await runtime.app.inject({ method: "DELETE", url: `/v1/documents/${docV1.id}`, headers: auth });
      const searchTrashed = await runtime.app.inject({ method: "GET", url: "/v1/search?q=vigencia", headers: auth });
      assert.ok(!searchTrashed.json().results.some((r: { document: { id: string } }) => r.document.id === docV1.id));

      // Restore brings it back to FTS5 search
      await runtime.app.inject({ method: "POST", url: `/v1/documents/${docV1.id}/restore`, headers: auth });
      const searchRestored = await runtime.app.inject({ method: "GET", url: "/v1/search?q=vigencia", headers: auth });
      assert.ok(searchRestored.json().results.some((r: { document: { id: string } }) => r.document.id === docV1.id));
    } finally {
      await runtime.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("renders PDF pages, OCRs raster uploads and restricts resumable uploads and stream tickets", async (context) => {
    const dataDir = tempDir("arquivoteca-raster-");
    const runtime = await createArquivotecaServer(loadConfig({ dataDir, ocrLang: "eng" }));
    try {
      const owner = runtime.pairing.issueDirectDevice("Owner", "web", "owner");
      const friend = runtime.pairing.issueDirectDevice("Friend", "android", "friend");
      const headers = { authorization: `Bearer ${owner.token}` };
      const friendHeaders = { authorization: `Bearer ${friend.token}` };
      const file = buildMinimalPdfWithText("DOCUMENTER ORCHID ARCHIVE");
      const upload = await runtime.app.inject({ method: "POST", url: "/v1/documents/upload", headers,
        payload: { fileName: "Relatório.pdf", mimeType: "application/pdf", contentBase64: file.toString("base64") } });
      assert.equal(upload.statusCode, 201);
      const id = upload.json().document.id;
      const grant = await runtime.app.inject({ method: "POST", url: `/v1/documents/${id}/stream-ticket`, headers });
      assert.equal(grant.statusCode, 200);
      const { path: source, ticket } = grant.json();
      const stream = await runtime.app.inject({ url: `${source}?ticket=${ticket}`, headers: { range: "bytes=0-5" } });
      assert.equal(stream.statusCode, 206);
      assert.equal(stream.body, "%PDF-1");
      assert.match(String(stream.headers["content-disposition"]), /Relat%C3%B3rio.pdf/);
      assert.equal((await runtime.app.inject({ url: `${source}?token=${owner.token}` })).statusCode, 401);
      assert.equal((await runtime.app.inject({ url: `/v1/stats?ticket=${ticket}` })).statusCode, 401);
      assert.equal((await runtime.app.inject({ url: "/v1/stats", headers: friendHeaders })).statusCode, 403);
      const started = await runtime.app.inject({ method: "POST", url: "/v1/uploads", headers,
        payload: { fileName: "sample.txt", totalSize: 3 } });
      assert.equal(started.statusCode, 201);
      const uploadId = started.json().session.id;
      assert.equal((await runtime.app.inject({ url: `/v1/uploads/${uploadId}`, headers: friendHeaders })).statusCode, 404);
      assert.equal((await runtime.app.inject({ method: "POST", url: `/v1/uploads/${uploadId}/complete`,
        headers: friendHeaders })).statusCode, 404);

      await context.test("renders via Poppler and indexes actual Tesseract output", {
        skip: ["pdftoppm", "tesseract"].some((bin) => spawnSync(bin, ["--version"]).error?.code === "ENOENT"),
      }, async () => {
        const rendered = await runtime.app.inject({ url: `/v1/documents/${id}/preview/1`, headers });
        assert.equal(rendered.statusCode, 200, rendered.statusCode === 200 ? undefined : rendered.body);
        assert.equal(rendered.headers["content-type"], "image/png");
        assert.equal(rendered.rawPayload.subarray(1, 4).toString(), "PNG");
        const raster = await runtime.app.inject({ method: "POST", url: "/v1/documents/upload", headers,
          payload: { fileName: "Digitalização.png", mimeType: "image/png", contentBase64: rendered.rawPayload.toString("base64") } });
        assert.equal(raster.statusCode, 201);
        await runtime.ocr.drain(15_000);
        const items = await runtime.app.inject({ url: "/v1/search?q=orchid", headers });
        const match = items.json().results.find((item: { document: { id: string } }) => item.document.id === raster.json().document.id);
        assert.ok(match, "Raster text should be searchable");
        assert.match(match.document.ocrEngine, /^tesseract/);
      });
    } finally {
      await runtime.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("extracts PDF text, classifies documents, indexes FTS5 diacritic-insensitive search, enforces friend isolation, temp links, and runs redundancy worker", async () => {
    const dataDir = tempDir("arquivoteca-full-");
    const runtime = await createArquivotecaServer(
      loadConfig({
        dataDir,
        redundancyEnabled: true,
        redundancyAdapter: "dry_run",
        redundancyDryRun: true,
        redundancyRemote: "gdrive-crypt:Arquivoteca",
      }),
    );
    try {
      const owner = runtime.pairing.issueDirectDevice("Owner Mac", "macos", "owner");
      const friend = runtime.pairing.issueDirectDevice("Amigo Android", "android", "friend", "Ana");
      const ownerAuth = { authorization: `Bearer ${owner.token}` };
      const friendAuth = { authorization: `Bearer ${friend.token}` };

      const privateFolder = (
        await runtime.app.inject({ method: "POST", url: "/v1/folders", headers: ownerAuth, payload: { name: "Privado" } })
      ).json().folder;
      const sharedFolder = (
        await runtime.app.inject({ method: "POST", url: "/v1/folders", headers: ownerAuth, payload: { name: "Projeto Compartilhado" } })
      ).json().folder;

      const nestedFolderResponse = await runtime.app.inject({ method: "POST", url: "/v1/folders",
        headers: ownerAuth, payload: { name: "Recibos", parentId: sharedFolder.id } });
      assert.equal(nestedFolderResponse.statusCode, 201);
      const nestedFolderId = nestedFolderResponse.json().folder.id;

      // Upload PDF Nota Fiscal into private folder
      const pdfBytes = buildMinimalPdfWithText(
        "DANFE Nota Fiscal Eletronica CNPJ 12.345.678/0001-90 Emissao 20/09/2026 Valor R$ 1.250,00 Garantia Notebook",
      );
      const nfRes = await runtime.app.inject({
        method: "POST",
        url: "/v1/documents/upload",
        headers: ownerAuth,
        payload: {
          fileName: "NF_Notebook_2026.pdf",
          mimeType: "application/pdf",
          contentBase64: pdfBytes.toString("base64"),
          folderId: privateFolder.id,
        },
      });
      assert.equal(nfRes.statusCode, 201);
      const nfDocId = nfRes.json().document.id as string;

      // Upload Comprovante PIX into shared folder
      const pixRes = await runtime.app.inject({
        method: "POST",
        url: "/v1/documents/upload",
        headers: ownerAuth,
        payload: {
          fileName: "Comprovante_PIX_Churrasco.txt",
          mimeType: "text/plain; charset=utf-8",
          contentText: "Comprovante de pagamento PIX em 22/11/2026 no valor de R$ 180,00 para churrasco dos amigos.",
          folderId: nestedFolderId,
        },
      });
      assert.equal(pixRes.statusCode, 201);
      const pixDocId = pixRes.json().document.id as string;

      // Wait for OCR and Redundancy workers
      await runtime.ocr.drain(15_000);
      await runtime.redundancy.drain(15_000);

      // Verify PDF OCR + automatic classification + suggested tags
      const nfFull = (await runtime.app.inject({ method: "GET", url: `/v1/documents/${nfDocId}`, headers: ownerAuth })).json().document;
      assert.equal(nfFull.ocrStatus, "done");
      assert.equal(nfFull.docType, "nota_fiscal");
      assert.equal(nfFull.detectedDate, "2026-09-20");
      assert.ok(nfFull.tags.some((t: { name: string }) => t.name === "nota-fiscal"));
      assert.ok(nfFull.tags.some((t: { name: string }) => t.name === "2026"));

      // Verify FTS5 search finds PDF content with snippet highlight
      const ftsRes = await runtime.app.inject({
        method: "GET",
        url: "/v1/search?q=Notebook",
        headers: ownerAuth,
      });
      assert.equal(ftsRes.statusCode, 200);
      assert.equal(ftsRes.json().results.length, 1);
      assert.equal(ftsRes.json().results[0].document.id, nfDocId);
      assert.ok(ftsRes.json().results[0].snippet.includes("<mark>"));

      // Share sharedFolder with friend (read-only)
      const shareFriendRes = await runtime.app.inject({
        method: "POST",
        url: "/v1/shares",
        headers: ownerAuth,
        payload: {
          targetType: "folder",
          targetId: sharedFolder.id,
          kind: "tailscale_friend",
          permission: "read",
          friendDeviceId: friend.device.id,
        },
      });
      assert.equal(shareFriendRes.statusCode, 201);

      // Friend sees ONLY shared document, NEVER private NF-e (neither in list nor in FTS5 search!)
      const friendDocs = (await runtime.app.inject({ method: "GET", url: "/v1/documents", headers: friendAuth })).json().documents;
      assert.equal(friendDocs.length, 1);
      assert.equal(friendDocs[0].id, pixDocId);

      const friendSearchPrivate = await runtime.app.inject({
        method: "GET",
        url: "/v1/search?q=Notebook",
        headers: friendAuth,
      });
      assert.equal(friendSearchPrivate.json().results.length, 0);

      const friendDirectPrivate = await runtime.app.inject({
        method: "GET",
        url: `/v1/documents/${nfDocId}/content`,
        headers: friendAuth,
      });
      assert.equal(friendDirectPrivate.statusCode, 403);

      const patchPix = (payload: { name?: string; folderId?: string }) => runtime.app.inject({
        method: "PATCH", url: `/v1/documents/${pixDocId}`, headers: friendAuth, payload,
      });
      assert.equal((await patchPix({ name: "Novo nome" })).statusCode, 403);
      assert.equal((await runtime.app.inject({ method: "POST", url: "/v1/shares", headers: ownerAuth, payload: {
        targetType: "document", targetId: pixDocId, kind: "tailscale_friend", permission: "edit",
        friendDeviceId: friend.device.id,
      } })).statusCode, 201);
      assert.equal((await patchPix({ name: "Comprovante atualizado" })).statusCode, 200);
      assert.equal((await patchPix({ folderId: privateFolder.id })).statusCode, 403);
      const folderLink = await runtime.app.inject({ method: "POST", url: "/v1/shares", headers: ownerAuth,
        payload: { targetType: "folder", targetId: sharedFolder.id, kind: "temp_link", expiresInHours: 1 } });
      assert.equal(folderLink.statusCode, 201);
      const folderContent = await runtime.app.inject({ url: `/v1/public/share/${folderLink.json().share.id}` });
      assert.equal(folderContent.statusCode, 200);
      assert.deepEqual(folderContent.json().documents.map((doc: { id: string }) => doc.id), [pixDocId]);

      // Temporary password-protected link with maxDownloads=1
      const tempLinkRes = await runtime.app.inject({
        method: "POST",
        url: "/v1/shares",
        headers: ownerAuth,
        payload: {
          targetType: "document",
          targetId: nfDocId,
          kind: "temp_link",
          password: "segredo-arquivoteca",
          expiresInHours: 24,
          maxDownloads: 1,
        },
      });
      assert.equal(tempLinkRes.statusCode, 201);
      const shareId = tempLinkRes.json().share.id as string;

      // Without password -> 401
      const noPw = await runtime.app.inject({ method: "GET", url: `/v1/public/share/${shareId}` });
      assert.equal(noPw.statusCode, 401);
      assert.equal(noPw.json().passwordRequired, true);

      // Wrong password -> 403
      const badPw = await runtime.app.inject({
        method: "GET",
        url: `/v1/public/share/${shareId}`,
        headers: { "x-share-password": "errada" },
      });
      assert.equal(badPw.statusCode, 403);

      // Correct password -> metadata 200 and first download 200
      const okMeta = await runtime.app.inject({
        method: "GET",
        url: `/v1/public/share/${shareId}`,
        headers: { "x-share-password": "segredo-arquivoteca" },
      });
      assert.equal(okMeta.statusCode, 200);
      assert.equal(okMeta.json().document.name, "NF_Notebook_2026.pdf");

      const firstDl = await runtime.app.inject({
        method: "GET",
        url: `/v1/public/share/${shareId}/content`,
        headers: { "x-share-password": "segredo-arquivoteca" },
      });
      assert.equal(firstDl.statusCode, 200);

      // Second download exceeds maxDownloads -> 410
      const secondDl = await runtime.app.inject({
        method: "GET",
        url: `/v1/public/share/${shareId}/content`,
        headers: { "x-share-password": "segredo-arquivoteca" },
      });
      assert.equal(secondDl.statusCode, 410);
      assert.equal(secondDl.json().error, "download_limit_reached");

      // Verify Redundancy Worker synced both blobs in dry_run encrypted mode
      const redStatus = (await runtime.app.inject({ method: "GET", url: "/v1/redundancy/status", headers: ownerAuth })).json();
      assert.equal(redStatus.counts.synced, 2);
      assert.equal(redStatus.counts.failed, 0);
      assert.ok(redStatus.jobs.every((j: { encrypted: boolean; dryRun: boolean }) => j.encrypted && j.dryRun));
    } finally {
      await runtime.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
