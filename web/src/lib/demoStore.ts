import type { DocumentItem, DocumentVersion, FolderItem, SearchHit, ShareItem, StorageStats } from "./types";

const DEMO_FOLDERS: FolderItem[] = [
  { id: "demo_fld_nf", parentId: null, name: "Notas Fiscais", path: "/Notas Fiscais", documentCount: 1 },
  { id: "demo_fld_ct", parentId: null, name: "Contratos", path: "/Contratos", documentCount: 1 },
  { id: "demo_fld_cp", parentId: null, name: "Comprovantes", path: "/Comprovantes", documentCount: 1 },
  { id: "demo_fld_mn", parentId: null, name: "Manuais & Notas", path: "/Manuais & Notas", documentCount: 1 },
];

const DEMO_CONTENTS: Record<string, string> = {
  demo_doc_nf: [
    "DANFE - DOCUMENTO AUXILIAR DA NOTA FISCAL ELETRÔNICA (NF-e)",
    "Emitente: Horizonte Informática Ltda — CNPJ: 12.345.678/0001-90",
    "Data de Emissão: 18/08/2026",
    "Item: Monitor IPS 27 polegadas 4K USB-C (Garantia 36 meses)",
    "Valor Total da Nota Fiscal: R$ 2.890,00",
    "ICMS destacado conforme legislação vigente. CFOP 5102.",
  ].join("\n"),
  demo_doc_ct: [
    "# Contrato de Locação Residencial (Aditivo v2)",
    "",
    "**Cláusula 1 — Partes**: Locador e Locatário firmam o presente contrato com vigência de 30 meses a partir de 01/03/2026.",
    "",
    "**Cláusula 2 — Valor do Aluguel**: R$ 3.400,00 mensais, com inclusão de vaga de garagem coberta.",
    "",
    "**Cláusula 3 — Rescisão**: Aviso prévio de 30 dias após o 12º mês. Assinado com duas testemunhas.",
  ].join("\n"),
  demo_doc_pix: [
    "COMPROVANTE DE PAGAMENTO PIX",
    "Data do pagamento: 12/11/2026",
    "Favorecido: Companhia de Energia Elétrica",
    "Valor pago: R$ 284,75",
    "Autenticação bancária: E99999999202611121430001234",
    "Descrição: Fatura mensal de energia elétrica residência.",
  ].join("\n"),
  demo_doc_guide: [
    "# Arquivoteca — Modo Demonstração",
    "",
    "Explore a nuvem privada de arquivos e documentos com OCR sem precisar de um homelab configurado.",
    "",
    "## O que você pode testar agora",
    "- **Busca Full-Text Instantânea**: busque por `garantia`, `aluguel`, `PIX` ou `CNPJ`.",
    "- **Cache Offline sob Demanda**: clique em **Manter offline** ou **Liberar espaço local** em qualquer documento.",
    "- **Versionamento**: abra o contrato para ver o histórico de versões (`v1` e `v2`).",
    "- **Upload local**: arraste qualquer `.txt`, `.md`, `.pdf` ou imagem para ver a classificação automática.",
  ].join("\n"),
};

const INITIAL_DOCS: DocumentItem[] = [
  {
    id: "demo_doc_nf",
    folderId: "demo_fld_nf",
    name: "NF-e_Monitor_4K_2026.txt",
    mimeType: "text/plain; charset=utf-8",
    sizeBytes: DEMO_CONTENTS.demo_doc_nf.length,
    currentVersion: 1,
    currentSha256: "8d3e4a9b10c5f2e8a7d6c5b4a39281706f5e4d3c2b1a0987654321fedcba9876",
    docType: "nota_fiscal",
    detectedDate: "2026-08-18",
    extractedEntities: { dates: ["2026-08-18"], amounts: ["R$ 2.890,00"], cnpj: ["12.345.678/0001-90"] },
    ocrStatus: "done",
    ocrEngine: "native-text",
    ocrError: null,
    ocrText: DEMO_CONTENTS.demo_doc_nf,
    summary: "DANFE - Nota Fiscal Eletrônica — Monitor IPS 27\" 4K USB-C (Garantia 36 meses) — R$ 2.890,00.",
    offlinePinned: false,
    createdAt: "2026-08-18T14:20:00.000Z",
    updatedAt: "2026-08-18T14:20:00.000Z",
    trashedAt: null,
    tags: [
      { name: "nota-fiscal", color: "#d97706", source: "auto" },
      { name: "2026", color: "#2563eb", source: "auto" },
      { name: "garantia", color: "#059669", source: "auto" },
    ],
    redundancyStatus: "synced",
  },
  {
    id: "demo_doc_ct",
    folderId: "demo_fld_ct",
    name: "Contrato_Locacao_Apartamento.md",
    mimeType: "text/markdown; charset=utf-8",
    sizeBytes: DEMO_CONTENTS.demo_doc_ct.length,
    currentVersion: 2,
    currentSha256: "2b4c6d8e0f1a3b5c7d9e1f3a5b7c9d1e3f5a7b9c1d3e5f7a9b1c3d5e7f9a1b3c",
    docType: "contrato",
    detectedDate: "2026-03-01",
    extractedEntities: { dates: ["2026-03-01"], amounts: ["R$ 3.400,00"] },
    ocrStatus: "done",
    ocrEngine: "native-text",
    ocrError: null,
    ocrText: DEMO_CONTENTS.demo_doc_ct,
    summary: "Contrato de Locação Residencial — Aditivo v2 com vaga de garagem coberta (R$ 3.400,00/mês).",
    offlinePinned: false,
    createdAt: "2026-03-01T10:00:00.000Z",
    updatedAt: "2026-09-10T16:15:00.000Z",
    trashedAt: null,
    tags: [
      { name: "contrato", color: "#7c3aed", source: "auto" },
      { name: "imovel", color: "#0891b2", source: "auto" },
      { name: "2026", color: "#2563eb", source: "auto" },
    ],
    redundancyStatus: "synced",
  },
  {
    id: "demo_doc_pix",
    folderId: "demo_fld_cp",
    name: "Comprovante_PIX_Energia_Nov2026.txt",
    mimeType: "text/plain; charset=utf-8",
    sizeBytes: DEMO_CONTENTS.demo_doc_pix.length,
    currentVersion: 1,
    currentSha256: "9f8e7d6c5b4a39281706f5e4d3c2b1a0f9e8d7c6b5a4938271605f4e3d2c1b0a",
    docType: "comprovante",
    detectedDate: "2026-11-12",
    extractedEntities: { dates: ["2026-11-12"], amounts: ["R$ 284,75"] },
    ocrStatus: "done",
    ocrEngine: "native-text",
    ocrError: null,
    ocrText: DEMO_CONTENTS.demo_doc_pix,
    summary: "Comprovante de Pagamento PIX — Companhia de Energia Elétrica — R$ 284,75.",
    offlinePinned: false,
    createdAt: "2026-11-12T17:30:00.000Z",
    updatedAt: "2026-11-12T17:30:00.000Z",
    trashedAt: null,
    tags: [
      { name: "comprovante", color: "#059669", source: "auto" },
      { name: "pix", color: "#0891b2", source: "auto" },
      { name: "contas", color: "#d97706", source: "auto" },
    ],
    redundancyStatus: "synced",
  },
  {
    id: "demo_doc_guide",
    folderId: "demo_fld_mn",
    name: "Guia_Arquivoteca_Homelab.md",
    mimeType: "text/markdown; charset=utf-8",
    sizeBytes: DEMO_CONTENTS.demo_doc_guide.length,
    currentVersion: 1,
    currentSha256: "4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d",
    docType: "outro",
    detectedDate: "2026-11-24",
    extractedEntities: {},
    ocrStatus: "done",
    ocrEngine: "native-text",
    ocrError: null,
    ocrText: DEMO_CONTENTS.demo_doc_guide,
    summary: "Guia rápido do Arquivoteca — Deduplicação SHA-256, FTS5, Cache Offline e Pareamento v2.",
    offlinePinned: false,
    createdAt: "2026-11-24T09:00:00.000Z",
    updatedAt: "2026-11-24T09:00:00.000Z",
    trashedAt: null,
    tags: [
      { name: "guia", color: "#2563eb", source: "manual" },
      { name: "homelab", color: "#059669", source: "manual" },
    ],
    redundancyStatus: "synced",
  },
];

export class DemoStore {
  folders: FolderItem[] = DEMO_FOLDERS.map((f) => ({ ...f }));
  documents: DocumentItem[] = INITIAL_DOCS.map((d) => ({ ...d, tags: [...d.tags] }));
  contents = new Map<string, Blob>(
    Object.entries(DEMO_CONTENTS).map(([id, txt]) => [id, new Blob([txt], { type: "text/plain; charset=utf-8" })]),
  );
  shares: ShareItem[] = [
    {
      id: "demo_shr_1",
      targetType: "folder",
      targetId: "demo_fld_mn",
      kind: "tailscale_friend",
      permission: "read",
      friendLabel: "Amigos Tailscale",
      friendDeviceId: null,
      hasPassword: false,
      expiresAt: null,
      maxDownloads: null,
      downloadCount: 0,
      createdAt: "2026-11-24T09:00:00.000Z",
    },
  ];

  listVersions(docId: string): DocumentVersion[] {
    const doc = this.documents.find((d) => d.id === docId);
    if (!doc) return [];
    const list: DocumentVersion[] = [];
    for (let v = doc.currentVersion; v >= 1; v--) {
      list.push({
        id: `${doc.id}_v${v}`,
        documentId: doc.id,
        versionNumber: v,
        sha256: doc.currentSha256,
        sizeBytes: doc.sizeBytes,
        mimeType: doc.mimeType,
        changeNote: v === 1 ? "Upload inicial" : `Aditivo / revisão v${v}`,
        createdAt: doc.updatedAt,
      });
    }
    return list;
  }

  search(query: string, docType?: string, tag?: string): SearchHit[] {
    const norm = (s: string) =>
      s
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();
    const q = norm(query.trim());

    return this.documents
      .filter((d) => !d.trashedAt)
      .filter((d) => !docType || d.docType === docType)
      .filter((d) => !tag || d.tags.some((t) => t.name === tag))
      .filter((d) => {
        if (!q) return true;
        const hay = norm(`${d.name} ${d.ocrText} ${d.tags.map((t) => t.name).join(" ")}`);
        return q.split(/\s+/).every((tok) => hay.includes(tok));
      })
      .map((d) => {
        let snippet = d.summary;
        if (q) {
          const idx = norm(d.ocrText).indexOf(q.split(/\s+/)[0]);
          if (idx >= 0) {
            const start = Math.max(0, idx - 40);
            const end = Math.min(d.ocrText.length, idx + 100);
            const slice = d.ocrText.slice(start, end);
            const term = query.trim().split(/\s+/)[0];
            snippet = slice.replace(new RegExp(`(${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "ig"), "<mark>$1</mark>");
          }
        }
        return { document: d, snippet, rank: 0 };
      });
  }

  getStats(): StorageStats {
    const active = this.documents.filter((d) => !d.trashedAt);
    const trashed = this.documents.filter((d) => Boolean(d.trashedAt));
    const logical = this.documents.reduce((acc, d) => acc + d.sizeBytes * d.currentVersion, 0);
    const physical = this.documents.reduce((acc, d) => acc + d.sizeBytes, 0);
    return {
      documentsCount: active.length,
      trashedCount: trashed.length,
      versionsCount: this.documents.reduce((acc, d) => acc + d.currentVersion, 0),
      uniqueBlobsCount: this.documents.length,
      logicalBytes: logical,
      physicalBytes: physical,
      savedByDedupBytes: Math.max(0, logical - physical),
    };
  }
}

export const demoStore = new DemoStore();
