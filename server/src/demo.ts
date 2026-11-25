import type { OcrQueueWorker } from "./ocr/queue.js";
import type { RedundancyWorker } from "./redundancy.js";
import type { SharingService } from "./sharing.js";
import type { StorageService } from "./storage.js";

/**
 * Popula um conjunto realista de documentos no modo demonstração (DEMO_MODE=1)
 * para revisão das lojas (App Store / Google Play) e avaliação rápida sem homelab.
 */
export async function seedDemoLibrary(deps: {
  storage: StorageService;
  ocr: OcrQueueWorker;
  sharing: SharingService;
  redundancy: RedundancyWorker;
  waitForOcr: boolean;
}): Promise<void> {
  if (deps.storage.listDocuments().length > 0) return;

  const fiscalFolder = deps.storage.createFolder({ name: "Notas Fiscais" });
  const contratosFolder = deps.storage.createFolder({ name: "Contratos" });
  const finanFolder = deps.storage.createFolder({ name: "Comprovantes" });
  const projetosFolder = deps.storage.createFolder({ name: "Manuais & Notas" });

  const demoFiles: Array<{
    name: string;
    folderId: string;
    mimeType: string;
    content: string;
    tags: string[];
    versions?: Array<{ content: string; note: string }>;
  }> = [
    {
      name: "NF-e_Monitor_4K_2026.txt",
      folderId: fiscalFolder.id,
      mimeType: "text/plain; charset=utf-8",
      content: [
        "DANFE - DOCUMENTO AUXILIAR DA NOTA FISCAL ELETRÔNICA (NF-e)",
        "Emitente: Horizonte Informática Ltda — CNPJ: 12.345.678/0001-90",
        "Data de Emissão: 18/08/2026",
        "Item: Monitor IPS 27 polegadas 4K USB-C (Garantia 36 meses)",
        "Valor Total da Nota Fiscal: R$ 2.890,00",
        "ICMS destacado conforme legislação vigente. CFOP 5102.",
      ].join("\n"),
      tags: ["equipamentos", "garantia"],
    },
    {
      name: "Contrato_Locacao_Apartamento.md",
      folderId: contratosFolder.id,
      mimeType: "text/markdown; charset=utf-8",
      content: [
        "# Contrato de Locação Residencial",
        "",
        "**Cláusula 1 — Partes**: Locador e Locatário firmam o presente contrato com vigência de 30 meses a partir de 01/03/2026.",
        "",
        "**Cláusula 2 — Valor do Aluguel**: R$ 3.400,00 mensais, reajustados anualmente pelo IPCA.",
        "",
        "**Cláusula 3 — Rescisão**: Aviso prévio de 30 dias. Assinado com duas testemunhas.",
      ].join("\n"),
      tags: ["imovel", "vigente"],
      versions: [
        {
          content: [
            "# Contrato de Locação Residencial (Aditivo v2)",
            "",
            "**Cláusula 1 — Partes**: Locador e Locatário firmam o presente contrato com vigência de 30 meses a partir de 01/03/2026.",
            "",
            "**Cláusula 2 — Valor do Aluguel**: R$ 3.400,00 mensais, com inclusão de vaga de garagem coberta.",
            "",
            "**Cláusula 3 — Rescisão**: Aviso prévio de 30 dias após o 12º mês. Assinado com duas testemunhas.",
          ].join("\n"),
          note: "Aditivo com vaga de garagem",
        },
      ],
    },
    {
      name: "Comprovante_PIX_Energia_Nov2026.txt",
      folderId: finanFolder.id,
      mimeType: "text/plain; charset=utf-8",
      content: [
        "COMPROVANTE DE PAGAMENTO PIX",
        "Data do pagamento: 12/11/2026",
        "Favorecido: Companhia de Energia Elétrica",
        "Valor pago: R$ 284,75",
        "Autenticação bancária: E99999999202611121430001234",
        "Descrição: Fatura mensal de energia elétrica residência.",
      ].join("\n"),
      tags: ["contas"],
    },
    {
      name: "Guia_Arquivoteca_Homelab.md",
      folderId: projetosFolder.id,
      mimeType: "text/markdown; charset=utf-8",
      content: [
        "# Arquivoteca — Nuvem Privada com OCR",
        "",
        "Bem-vindo ao modo de demonstração do **Arquivoteca**!",
        "",
        "- **Deduplicação SHA-256**: arquivos idênticos ocupam espaço uma única vez no homelab.",
        "- **Busca Full-Text FTS5**: pesquise por *garantia*, *aluguel*, *PIX* ou *CNPJ* na barra acima.",
        "- **Cache Offline sob Demanda**: marque documentos importantes como *Manter offline* ou libere espaço local a qualquer momento.",
        "- **Zero Telemetria**: 100% open source sob GNU AGPL-3.0-or-later.",
      ].join("\n"),
      tags: ["guia", "homelab"],
    },
  ];

  for (const item of demoFiles) {
    const blob = deps.storage.putBlobBuffer(Buffer.from(item.content, "utf8"), item.mimeType);
    const saved = deps.storage.saveDocumentFromBlob({
      blob,
      fileName: item.name,
      mimeType: item.mimeType,
      folderId: item.folderId,
      manualTags: item.tags,
      changeNote: "Documento de demonstração",
    });
    deps.ocr.enqueue(saved.document.id, saved.version.versionNumber, saved.version.sha256, saved.version.mimeType);
    deps.redundancy.enqueueBlob(saved.version.sha256, saved.document.id);

    if (item.versions) {
      for (const ver of item.versions) {
        const vBlob = deps.storage.putBlobBuffer(Buffer.from(ver.content, "utf8"), item.mimeType);
        const vSaved = deps.storage.saveDocumentFromBlob({
          blob: vBlob,
          fileName: item.name,
          mimeType: item.mimeType,
          folderId: item.folderId,
          documentId: saved.document.id,
          changeNote: ver.note,
        });
        deps.ocr.enqueue(vSaved.document.id, vSaved.version.versionNumber, vSaved.version.sha256, vSaved.version.mimeType);
        deps.redundancy.enqueueBlob(vSaved.version.sha256, vSaved.document.id);
      }
    }
  }

  deps.sharing.createShare({
    targetType: "folder",
    targetId: projetosFolder.id,
    kind: "tailscale_friend",
    permission: "read",
    friendLabel: "Amigos Tailscale",
  });

  if (deps.waitForOcr) await deps.ocr.drain(10_000);
}
