import { loadConfig } from "./config.js";
import { createArquivotecaServer } from "./app.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const runtime = await createArquivotecaServer(config);

  await runtime.app.listen({ host: config.host, port: config.port });
  console.log(
    `[arquivoteca] Hub ativo em http://${config.host}:${config.port} (dataDir=${config.dataDir}, demoMode=${config.demoMode}, ocr=${config.ocrEnabled}, redundancy=${config.redundancyEnabled ? config.redundancyAdapter : "off"})`,
  );

  const shutdown = async (signal: string) => {
    console.log(`[arquivoteca] Encerrando (${signal})...`);
    await runtime.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[arquivoteca] Falha fatal ao iniciar:", err);
  process.exit(1);
});
