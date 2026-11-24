import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

const execFileAsync = promisify(execFile);

export interface OcrExtractionResult {
  text: string;
  engine: string;
  warning?: string;
}

const TEXT_MIMES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/html",
  "application/json",
  "application/xml",
  "text/xml",
]);

function baseMime(mimeType: string): string {
  return mimeType.split(";")[0].trim().toLowerCase();
}

/**
 * Parser nativo leve para PDFs simples (extrai literais `(texto)` e streams FlateDecode quando `pdftotext` não está instalado).
 */
export function extractPdfTextNative(buffer: Buffer): string {
  const chunks: string[] = [];

  const extractFromContent = (content: string) => {
    // Match PDF literal strings inside BT...ET text blocks or standalone Tj/TJ operators
    const tjMatches = content.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g);
    for (const m of tjMatches) {
      const unescaped = unescapePdfLiteral(m[1]);
      if (unescaped.trim()) chunks.push(unescaped);
    }

    const tjArrayMatches = content.matchAll(/\[(.*?)\]\s*TJ/gs);
    for (const m of tjArrayMatches) {
      const inner = m[1];
      const parts: string[] = [];
      for (const sm of inner.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g)) {
        parts.push(unescapePdfLiteral(sm[1]));
      }
      if (parts.length) chunks.push(parts.join(""));
    }
  };

  const latin1 = buffer.toString("latin1");
  extractFromContent(latin1);

  // Also try inflating FlateDecode streams
  let idx = 0;
  while (idx < latin1.length) {
    const streamStart = latin1.indexOf("stream", idx);
    if (streamStart === -1) break;
    let dataStart = streamStart + 6;
    if (latin1[dataStart] === "\r" && latin1[dataStart + 1] === "\n") dataStart += 2;
    else if (latin1[dataStart] === "\n") dataStart += 1;

    const streamEnd = latin1.indexOf("endstream", dataStart);
    if (streamEnd === -1) break;
    idx = streamEnd + 9;

    const rawSlice = buffer.subarray(dataStart, streamEnd);
    try {
      const inflated = zlib.inflateSync(rawSlice).toString("latin1");
      extractFromContent(inflated);
    } catch {
      // Not a zlib stream; ignore
    }
  }

  return chunks
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function unescapePdfLiteral(str: string): string {
  return str
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\(/g, "(")
    .replace(/\\\)/g, ")")
    .replace(/\\\\/g, "\\");
}

async function runPdftotext(filePath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("pdftotext", ["-enc", "UTF-8", filePath, "-"], {
      timeout: 20_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

async function runTesseract(filePath: string, lang: string): Promise<string | null> {
  const tryLangs = [lang, "eng"];
  for (const candidate of tryLangs) {
    try {
      const { stdout } = await execFileAsync("tesseract", [filePath, "stdout", "-l", candidate, "--psm", "3"], {
        timeout: 30_000,
        maxBuffer: 10 * 1024 * 1024,
      });
      return stdout.trim();
    } catch {
      // Try fallback language or return null
    }
  }
  return null;
}

export async function extractDocumentText(input: {
  filePath: string;
  fileName: string;
  mimeType: string;
  ocrLang: string;
}): Promise<OcrExtractionResult> {
  const mime = baseMime(input.mimeType);

  // 1. Native text formats
  if (TEXT_MIMES.has(mime) || mime.startsWith("text/")) {
    const raw = fs.readFileSync(input.filePath, "utf8");
    const stripped = mime === "text/html" ? raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : raw;
    return { text: stripped.slice(0, 500_000), engine: "native-text" };
  }

  // 2. PDF documents
  if (mime === "application/pdf" || path.extname(input.fileName).toLowerCase() === ".pdf") {
    const pdfToolText = await runPdftotext(input.filePath);
    if (pdfToolText && pdfToolText.length > 0) {
      return { text: pdfToolText.slice(0, 500_000), engine: "pdftotext" };
    }
    const buf = fs.readFileSync(input.filePath);
    const nativeText = extractPdfTextNative(buf);
    if (nativeText.length > 0) {
      return { text: nativeText.slice(0, 500_000), engine: "native-pdf-parser" };
    }
    return {
      text: "",
      engine: "pdf-no-text-layer",
      warning: "PDF sem camada de texto extraível (ou pdftotext indisponível).",
    };
  }

  // 3. Images via Tesseract (with clean fallback)
  if (mime.startsWith("image/")) {
    const ocrText = await runTesseract(input.filePath, input.ocrLang);
    if (ocrText !== null) {
      return { text: ocrText.slice(0, 500_000), engine: `tesseract(${input.ocrLang})` };
    }
    return {
      text: "",
      engine: "fallback-metadata",
      warning: "Tesseract indisponível no host; documento indexado apenas por metadados.",
    };
  }

  return {
    text: "",
    engine: "metadata-only",
  };
}
