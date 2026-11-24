export type DocumentType = "nota_fiscal" | "contrato" | "comprovante" | "documento_pessoal" | "outro";

export interface ClassificationResult {
  docType: DocumentType;
  confidence: number;
  detectedDate: string | null;
  suggestedTags: string[];
  entities: {
    dates: string[];
    amounts: string[];
    cnpj: string[];
    cpf: string[];
  };
  summary: string;
}

const MONTH_MAP: Record<string, string> = {
  janeiro: "01",
  fevereiro: "02",
  marco: "03",
  março: "03",
  abril: "04",
  maio: "05",
  junho: "06",
  julho: "07",
  agosto: "08",
  setembro: "09",
  outubro: "10",
  novembro: "11",
  dezembro: "12",
};

function normalizeSearchText(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function extractDates(text: string): string[] {
  const found = new Set<string>();

  // YYYY-MM-DD
  for (const m of text.matchAll(/\b(20\d{2}|19\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g)) {
    found.add(`${m[1]}-${m[2]}-${m[3]}`);
  }

  // DD/MM/YYYY or DD-MM-YYYY
  for (const m of text.matchAll(/\b(0?[1-9]|[12]\d|3[01])[/-](0?[1-9]|1[0-2])[/-](20\d{2}|19\d{2})\b/g)) {
    const dd = m[1].padStart(2, "0");
    const mm = m[2].padStart(2, "0");
    found.add(`${m[3]}-${mm}-${dd}`);
  }

  // "24 de novembro de 2026"
  const ptDateRe =
    /\b(0?[1-9]|[12]\d|3[01])\s+de\s+(janeiro|fevereiro|mar[cç]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\s+de\s+(20\d{2}|19\d{2})\b/gi;
  for (const m of text.matchAll(ptDateRe)) {
    const dd = m[1].padStart(2, "0");
    const mm = MONTH_MAP[m[2].toLowerCase()];
    if (mm) found.add(`${m[3]}-${mm}-${dd}`);
  }

  return Array.from(found).sort();
}

function extractAmounts(text: string): string[] {
  const found = new Set<string>();
  const re = /(?:R\$|USD|\$|EUR)\s?\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{2})/g;
  for (const m of text.matchAll(re)) {
    found.add(m[0].replace(/\s+/g, " ").trim());
  }
  return Array.from(found).slice(0, 8);
}

function extractCnpj(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g)) {
    found.add(m[0]);
  }
  return Array.from(found).slice(0, 5);
}

function extractCpf(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g)) {
    found.add(m[0]);
  }
  return Array.from(found).slice(0, 5);
}

const RULES: Array<{ type: DocumentType; tag: string; keywords: Array<{ word: string; weight: number }> }> = [
  {
    type: "nota_fiscal",
    tag: "nota-fiscal",
    keywords: [
      { word: "nota fiscal", weight: 4 },
      { word: "nf-e", weight: 4 },
      { word: "nfe", weight: 3 },
      { word: "nfs-e", weight: 4 },
      { word: "danfe", weight: 4 },
      { word: "chave de acesso", weight: 3 },
      { word: "icms", weight: 2 },
      { word: "cfop", weight: 2 },
      { word: "invoice", weight: 3 },
      { word: "cnpj", weight: 1 },
    ],
  },
  {
    type: "contrato",
    tag: "contrato",
    keywords: [
      { word: "contrato", weight: 4 },
      { word: "clausula", weight: 3 },
      { word: "contratante", weight: 3 },
      { word: "contratado", weight: 3 },
      { word: "locador", weight: 3 },
      { word: "locatario", weight: 3 },
      { word: "vigencia", weight: 2 },
      { word: "rescisao", weight: 2 },
      { word: "testemunha", weight: 2 },
      { word: "agreement", weight: 3 },
    ],
  },
  {
    type: "comprovante",
    tag: "comprovante",
    keywords: [
      { word: "comprovante", weight: 4 },
      { word: "pix", weight: 3 },
      { word: "recibo", weight: 3 },
      { word: "transferencia", weight: 2 },
      { word: "pagamento", weight: 2 },
      { word: "autenticacao", weight: 2 },
      { word: "boleto", weight: 3 },
      { word: "receipt", weight: 3 },
      { word: "valor pago", weight: 3 },
    ],
  },
  {
    type: "documento_pessoal",
    tag: "documento-pessoal",
    keywords: [
      { word: "carteira nacional de habilitacao", weight: 5 },
      { word: "cnh", weight: 3 },
      { word: "registro geral", weight: 4 },
      { word: "passaporte", weight: 4 },
      { word: "passport", weight: 4 },
      { word: "certidao de nascimento", weight: 4 },
      { word: "certidao de casamento", weight: 4 },
      { word: "titulo de eleitor", weight: 4 },
      { word: "filiacao", weight: 2 },
      { word: "naturalidade", weight: 2 },
    ],
  },
];

export function classifyDocument(fileName: string, extractedText: string): ClassificationResult {
  const combined = `${fileName}\n${extractedText}`;
  const normalized = normalizeSearchText(combined);

  let bestType: DocumentType = "outro";
  let bestScore = 0;

  for (const rule of RULES) {
    let score = 0;
    for (const kw of rule.keywords) {
      if (normalized.includes(kw.word)) {
        score += kw.weight;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestType = rule.type;
    }
  }

  if (bestScore < 2) {
    bestType = "outro";
  }

  const dates = extractDates(combined);
  const amounts = extractAmounts(combined);
  const cnpj = extractCnpj(combined);
  const cpf = extractCpf(combined);
  const detectedDate = dates.length > 0 ? dates[dates.length - 1] : null;

  const suggestedTags = new Set<string>();
  if (bestType !== "outro") {
    const matchedRule = RULES.find((r) => r.type === bestType);
    if (matchedRule) suggestedTags.add(matchedRule.tag);
  }
  if (detectedDate) {
    suggestedTags.add(detectedDate.slice(0, 4));
  }
  if (normalized.includes("pix")) suggestedTags.add("pix");
  if (normalized.includes("aluguel") || normalized.includes("imovel")) suggestedTags.add("imovel");
  if (normalized.includes("garantia")) suggestedTags.add("garantia");
  if (normalized.includes("energia") || normalized.includes("agua") || normalized.includes("internet")) {
    suggestedTags.add("contas");
  }
  if (normalized.includes("imposto") || normalized.includes("irpf") || normalized.includes("receita federal")) {
    suggestedTags.add("impostos");
  }
  if (normalized.includes("saude") || normalized.includes("exame") || normalized.includes("medico")) {
    suggestedTags.add("saude");
  }

  const cleanedSnippet = extractedText.replace(/\s+/g, " ").trim();
  const summary =
    cleanedSnippet.length > 0
      ? cleanedSnippet.slice(0, 220) + (cleanedSnippet.length > 220 ? "…" : "")
      : `Arquivo ${fileName}`;

  return {
    docType: bestType,
    confidence: Math.min(1, bestScore / 10),
    detectedDate,
    suggestedTags: Array.from(suggestedTags),
    entities: { dates, amounts, cnpj, cpf },
    summary,
  };
}
