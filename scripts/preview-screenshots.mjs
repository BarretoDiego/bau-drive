import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createArquivotecaServer } from "../server/dist/app.js";
import { loadConfig } from "../server/dist/config.js";

const scratch = mkdtempSync(path.join(tmpdir(), "arquivoteca-capturas-"));
let hub;
try {
  const font = process.env.ARQUIVOTECA_FIXTURE_FONT ?? [
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  ].find(existsSync);
  if (!font) throw new Error("Defina ARQUIVOTECA_FIXTURE_FONT com o caminho de uma fonte TrueType.");
  const receipt = path.join(scratch, "Recibo de oficina.png");
  execFileSync("magick", [
    "-size", "980x560", "xc:#f7f4ed",
    "-fill", "#183b33", "-font", font, "-pointsize", "44",
    "-annotate", "+55+110", "RECIBO DE MANUTENCAO",
    "-fill", "#203832", "-pointsize", "32",
    "-annotate", "+55+205", "Oficina demonstrativa",
    "-annotate", "+55+270", "Revisao do equipamento: hemerocallis",
    "-annotate", "+55+335", "Data: 19/08/2026   Valor: R$ 125,00",
    "-annotate", "+55+440", "AMOSTRA SEM VALIDADE",
    receipt,
  ]);

  const webDistDir = path.resolve("web/dist");
  if (!existsSync(path.join(webDistDir, "index.html"))) throw new Error("Execute npm run build e npm run build:legacy antes de abrir o Hub de capturas.");
  const config = loadConfig({
    host: "127.0.0.1", dataDir: path.join(scratch, "data"), webDistDir, publicUrls: [],
    serverName: "Biblioteca de exemplo", demoMode: false, ocrEnabled: true, ocrLang: "eng",
    redundancyEnabled: true, redundancyAdapter: "dry_run", redundancyDryRun: true,
    redundancyRemote: "fixture:docs", redundancyEncrypted: true, lanTlsFingerprint: "",
  });
  hub = await createArquivotecaServer(config);
  hub.app.addHook("onRequest", async (request) => {
    if (request.method === "PATCH" && request.url.startsWith("/v1/uploads/")) await delay(2500);
  });
  const sections = ["Contratos", "Manuais", "Recibos"];
  const folders = Object.fromEntries(sections.map((name) => [name, hub.storage.createFolder({ name })]));
  const samples = [
    {
      name: "Contrato de manutenção.md", section: "Contratos", tag: "manutenção",
      previous: "# Contrato de manutenção\n\nRevisão de rotina a cada noventa dias.\n",
      text: "# Contrato de manutenção\n\n## Cláusula 1 · Escopo\n\nRevisão preventiva do equipamento de oficina a cada noventa dias.\n\n## Cláusula 2 · Entrega\n\n- Inspecionar as peças de desgaste\n- Registrar ajustes e testes\n- Entregar o relatório de vistoria\n\n*Amostra para demonstração.*\n",
    },
    {
      name: "Guia de inventário.md", section: "Manuais", tag: "inventário",
      text: "# Guia de inventário\n\nOrganize os itens por categoria e anote data e estado de conservação.\n",
    },
    {
      name: "Comprovante de materiais.txt", section: "Recibos", tag: "materiais",
      text: "Comprovante de compra de materiais. Valor R$ 80,00, em 20/08/2026. Amostra sem valor fiscal.",
    },
    {
      name: "Lista de vistoria.md", section: "Manuais", tag: "vistoria",
      text: "# Lista de vistoria\n\n- Medir desgaste\n- Inspecionar cabos\n- Revisar a ficha técnica\n",
    },
  ];
  for (const sample of samples.reverse()) {
    const mimeType = sample.name.endsWith(".md") ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8";
    for (const text of [sample.previous, sample.text]) {
      if (!text) continue;
      const blob = hub.storage.putBlobBuffer(Buffer.from(text), mimeType);
      const { document, version } = hub.storage.saveDocumentFromBlob({
        blob, fileName: sample.name, mimeType, folderId: folders[sample.section].id, manualTags: [sample.tag],
      });
      hub.ocr.enqueue(document.id, version.versionNumber, version.sha256, version.mimeType);
      hub.redundancy.enqueueBlob(version.sha256, document.id);
    }
  }
  await hub.ocr.drain(15000);
  await hub.redundancy.drain(15000);

  // Enable the real demo sign-in after populating this isolated library.
  config.demoMode = true;
  const address = await hub.app.listen({ host: "127.0.0.1", port: 0 });
  console.log(JSON.stringify({ address, port: hub.app.server.address().port, receipt }));

  const close = async () => {
    if (!hub) return;
    const running = hub;
    hub = undefined;
    await running.close();
    rmSync(scratch, { recursive: true, force: true });
  };
  process.on("SIGINT", () => void close());
  process.on("SIGTERM", () => void close());
} catch (error) {
  await hub?.close();
  rmSync(scratch, { recursive: true, force: true });
  throw error;
}
