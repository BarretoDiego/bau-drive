import {
  CloudOff,
  Download,
  FileText,
  History,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Share2,
  Trash2,
  Upload,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { ArquivotecaClient } from "../lib/api";
import {
  isDocumentCachedOffline,
  pinDocumentOffline,
  readOfflineBlob,
  unpinDocumentOffline,
} from "../lib/offlineCache";
import type { DocumentItem, DocumentVersion } from "../lib/types";
import { SharePanel } from "./SharePanel";

interface DocumentViewerProps {
  client: ArquivotecaClient;
  document: DocumentItem | null;
  onRefresh: () => Promise<void>;
  onOfflineChanged: () => void;
}

const DOC_TYPE_LABELS: Record<string, string> = {
  nota_fiscal: "Nota Fiscal",
  contrato: "Contrato",
  comprovante: "Comprovante",
  documento_pessoal: "Doc. Pessoal",
  outro: "Documento",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function renderSimpleMarkdown(md: string) {
  return md.split("\n").map((line, idx) => {
    if (line.startsWith("# ")) return <h3 key={idx} style={{ margin: "10px 0 6px" }}>{line.slice(2)}</h3>;
    if (line.startsWith("## ")) return <h4 key={idx} style={{ margin: "10px 0 4px" }}>{line.slice(3)}</h4>;
    if (line.startsWith("- ")) return <li key={idx} style={{ marginLeft: 16 }}>{line.slice(2)}</li>;
    if (!line.trim()) return <div key={idx} style={{ height: 8 }} />;
    return <p key={idx} style={{ margin: "4px 0" }}>{line}</p>;
  });
}

export function DocumentViewer({ client, document: doc, onRefresh, onOfflineChanged }: DocumentViewerProps) {
  const [tab, setTab] = useState<"preview" | "ocr" | "versions" | "share">("preview");
  const [versions, setVersions] = useState<DocumentVersion[]>([]);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [previewObjectUrl, setPreviewObjectUrl] = useState<string | null>(null);
  const [cachedOffline, setCachedOffline] = useState(false);
  const [newTag, setNewTag] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setNotice(null);
    if (!doc) {
      setVersions([]);
      setPreviewText(null);
      setPreviewObjectUrl(null);
      return;
    }

    setCachedOffline(isDocumentCachedOffline(doc.id));

    let cancelled = false;
    let objUrl: string | null = null;

    async function load() {
      if (!doc) return;
      try {
        setVersions([]);
        void client.getDocumentDetail(doc.id).then((detail) => {
          if (!cancelled) setVersions(detail.versions);
        }).catch(() => undefined);
        const offlineBlob = await readOfflineBlob(doc.id);
        const isText =
          doc.mimeType.startsWith("text/") ||
          doc.mimeType.includes("json") ||
          doc.name.endsWith(".md") ||
          doc.name.endsWith(".txt");

        if (isText) {
          const blob = offlineBlob ?? (await client.fetchDocumentBlob(doc.id));
          const text = await blob.text();
          if (!cancelled) {
            setPreviewText(text);
            setPreviewObjectUrl(null);
          }
        } else if (doc.mimeType.startsWith("image/") || doc.mimeType === "application/pdf") {
          if (offlineBlob) {
            objUrl = URL.createObjectURL(offlineBlob);
            if (!cancelled) {
              setPreviewObjectUrl(objUrl);
              setPreviewText(null);
            }
          } else if (client.session.mode === "live") {
            // Range streaming direto do homelab sem baixar o arquivo inteiro no disco local
            const url = await client.getStreamUrl(doc.id);
            if (!cancelled) {
              setPreviewObjectUrl(url);
              setPreviewText(null);
            }
          } else {
            const blob = await client.fetchDocumentBlob(doc.id);
            objUrl = URL.createObjectURL(blob);
            if (!cancelled) {
              setPreviewObjectUrl(objUrl);
              setPreviewText(null);
            }
          }
        } else {
          if (!cancelled) {
            setPreviewText(doc.ocrText || "Visualização inline não disponível para este formato.");
            setPreviewObjectUrl(null);
          }
        }
      } catch (err) {
        if (!cancelled) {
          setPreviewText(`Erro ao carregar visualização: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    void load();
    return () => {
      cancelled = true;
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [client, doc]);

  if (!doc) {
    return (
      <aside className="viewer-pane">
        <div className="empty-state" style={{ marginTop: 80 }}>
          <FileText size={34} style={{ opacity: 0.4, marginBottom: 10 }} />
          <div>Selecione um documento para visualizar inline, consultar OCR, versões ou compartilhar.</div>
        </div>
      </aside>
    );
  }

  async function toggleOfflinePin() {
    if (!doc) return;
    if (cachedOffline) {
      await unpinDocumentOffline(doc.id);
      setCachedOffline(false);
      setNotice("Espaço local liberado! O original permanece seguro no homelab.");
    } else {
      const inlineBlob = await client.fetchDocumentBlob(doc.id);
      await pinDocumentOffline({
        documentId: doc.id,
        name: doc.name,
        mimeType: doc.mimeType,
        document: doc,
        inlineBlob,
      });
      setCachedOffline(true);
      setNotice("Documento salvo no cache offline deste aparelho.");
    }
    onOfflineChanged();
    await onRefresh();
  }

  async function handleAddTag() {
    if (!doc || !newTag.trim()) return;
    await client.updateDocument(doc.id, { addTags: [newTag.trim()] });
    setNewTag("");
    await onRefresh();
  }

  async function handleUploadNewVersion(file: File) {
    if (!doc) return;
    await client.uploadFileChunked({
      file,
      folderId: doc.folderId,
      documentId: doc.id,
      changeNote: `Nova versão (${file.name})`,
    });
    setNotice("Nova versão enviada para o homelab e enfileirada para OCR.");
    await onRefresh();
  }

  return (
    <aside className="viewer-pane">
      <div className="viewer-header">
        <div className="row" style={{ alignItems: "flex-start" }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 700, fontSize: 15, wordBreak: "break-word" }}>{doc.name}</div>
            <div className="doc-meta-row" style={{ marginTop: 4 }}>
              <span className="pill pill-accent">{DOC_TYPE_LABELS[doc.docType] ?? doc.docType}</span>
              <span>v{doc.currentVersion}</span>
              <span>{formatBytes(doc.sizeBytes)}</span>
              {doc.detectedDate && <span>{doc.detectedDate}</span>}
            </div>
          </div>
        </div>

        <div className="row" style={{ flexWrap: "wrap" }}>
          <button className="btn btn-sm" onClick={() => void toggleOfflinePin().catch((error: Error) => setNotice(error.message))}>
            {cachedOffline ? <PinOff size={14} color="var(--accent)" /> : <Pin size={14} />}
            {cachedOffline ? "Liberar espaço local" : "Manter offline"}
          </button>

          {client.session.mode === "live" && (
            <button className="btn btn-sm" onClick={() => {
              void client.getStreamUrl(doc.id, true).then((url) => {
                const link = document.createElement("a");
                link.href = url;
                link.rel = "noreferrer";
                link.click();
              }).catch((error: Error) => setNotice(error.message));
            }}>
              <Download size={14} /> Baixar
            </button>
          )}

          {doc.trashedAt ? (
            <button
              className="btn btn-sm btn-primary"
              onClick={async () => {
                await client.restoreDocument(doc.id);
                await onRefresh();
              }}
            >
              <RotateCcw size={14} />
              Restaurar
            </button>
          ) : (
            <button
              className="btn btn-sm btn-danger"
              onClick={async () => {
                await client.trashDocument(doc.id, false);
                await onRefresh();
              }}
            >
              <Trash2 size={14} />
              Lixeira
            </button>
          )}
        </div>

        {notice && (
          <div className="pill pill-ok" style={{ whiteSpace: "normal", padding: "6px 10px" }}>
            {notice}
          </div>
        )}
      </div>

      <div className="viewer-tabs">
        <button className={`viewer-tab ${tab === "preview" ? "active" : ""}`} onClick={() => setTab("preview")}>
          Visualizar
        </button>
        <button className={`viewer-tab ${tab === "ocr" ? "active" : ""}`} onClick={() => setTab("ocr")}>
          OCR &amp; Tags
        </button>
        <button className={`viewer-tab ${tab === "versions" ? "active" : ""}`} onClick={() => setTab("versions")}>
          <History size={12} style={{ marginRight: 4, verticalAlign: -1 }} />
          Versões ({versions.length})
        </button>
        {client.session.role === "owner" && (
          <button className={`viewer-tab ${tab === "share" ? "active" : ""}`} onClick={() => setTab("share")}>
            <Share2 size={12} style={{ marginRight: 4, verticalAlign: -1 }} />
            Compartilhar
          </button>
        )}
      </div>

      <div className="viewer-body">
        {tab === "preview" && (
          <div className="col">
            {cachedOffline && (
              <div className="muted row">
                <CloudOff size={14} color="var(--success)" /> Disponível offline neste aparelho
              </div>
            )}
            {doc.mimeType === "application/pdf" && previewObjectUrl ? (
              <iframe className="preview-frame" title={doc.name} src={previewObjectUrl} referrerPolicy="no-referrer" />
            ) : doc.mimeType.startsWith("image/") && previewObjectUrl ? (
              <img className="preview-image" src={previewObjectUrl} alt={doc.name} />
            ) : doc.name.endsWith(".md") && previewText !== null ? (
              <div className="preview-box" style={{ whiteSpace: "normal" }}>
                {renderSimpleMarkdown(previewText)}
              </div>
            ) : (
              <div className="preview-box">{previewText ?? "Carregando…"}</div>
            )}

            <div className="muted mono" style={{ fontSize: 11 }}>
              SHA-256: {doc.currentSha256.slice(0, 24)}… · Backup: {doc.redundancyStatus || "pendente"}
            </div>
          </div>
        )}

        {tab === "ocr" && (
          <div className="col" style={{ gap: 14 }}>
            <div className="row" style={{ flexWrap: "wrap" }}>
              <span className="pill">Status OCR: {doc.ocrStatus}</span>
              {doc.ocrEngine && <span className="pill">Engine: {doc.ocrEngine}</span>}
              {doc.detectedDate && <span className="pill pill-accent">Data: {doc.detectedDate}</span>}
            </div>

            {doc.extractedEntities.amounts && doc.extractedEntities.amounts.length > 0 && (
              <div>
                <div className="nav-section-title" style={{ marginLeft: 0 }}>Valores detectados</div>
                <div className="row" style={{ flexWrap: "wrap" }}>
                  {doc.extractedEntities.amounts.map((v) => (
                    <span key={v} className="pill pill-ok">{v}</span>
                  ))}
                </div>
              </div>
            )}

            <div>
              <div className="nav-section-title" style={{ marginLeft: 0 }}>Tags</div>
              <div className="tag-cloud" style={{ marginBottom: 8 }}>
                {doc.tags.map((t) => (
                  <span key={t.name} className="tag-chip">
                    #{t.name}
                    {t.source === "auto" && <span style={{ opacity: 0.6, fontSize: 10 }}>auto</span>}
                  </span>
                ))}
              </div>
              <div className="row">
                <input
                  className="input"
                  placeholder="Adicionar tag (ex.: irpf-2026)"
                  value={newTag}
                  onChange={(e) => setNewTag(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void handleAddTag()}
                />
                <button className="btn" onClick={() => void handleAddTag()}>
                  <Plus size={14} />
                </button>
              </div>
            </div>

            <div>
              <div className="nav-section-title" style={{ marginLeft: 0 }}>Texto extraído (indexado em SQLite FTS5)</div>
              <div className="preview-box" style={{ maxHeight: 280 }}>
                {doc.ocrText || "Nenhum texto extraído ainda."}
              </div>
            </div>
          </div>
        )}

        {tab === "versions" && (
          <div className="col" style={{ gap: 12 }}>
            <label className="btn" style={{ justifyContent: "center" }}>
              <Upload size={14} />
              Enviar nova versão (v{doc.currentVersion + 1})
              <input
                type="file"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleUploadNewVersion(f);
                  e.target.value = "";
                }}
              />
            </label>

            {versions.map((v) => (
              <div key={v.id} className="doc-card" style={{ cursor: "default" }}>
                <div className="row">
                  <strong>v{v.versionNumber}</strong>
                  {v.versionNumber === doc.currentVersion && <span className="pill pill-accent">Atual</span>}
                  <span className="muted mono" style={{ marginLeft: "auto" }}>{formatBytes(v.sizeBytes)}</span>
                </div>
                <div className="muted">{v.changeNote}</div>
                <div className="row">
                  <span className="muted mono" style={{ fontSize: 11 }}>{v.sha256.slice(0, 16)}…</span>
                  {v.versionNumber !== doc.currentVersion && (
                    <button
                      className="btn btn-sm"
                      style={{ marginLeft: "auto" }}
                      onClick={async () => {
                        await client.restoreVersion(doc.id, v.versionNumber);
                        await onRefresh();
                      }}
                    >
                      <RotateCcw size={12} /> Restaurar
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {tab === "share" && client.session.role === "owner" &&
          <SharePanel key={doc.id} client={client} targetId={doc.id} targetType="document" />}
      </div>
    </aside>
  );
}
