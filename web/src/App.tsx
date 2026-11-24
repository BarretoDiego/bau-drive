import {
  FileText,
  Folder,
  FolderArchive,
  FolderPlus,
  HardDrive,
  LogOut,
  Pin,
  Search,
  Settings,
  Trash2,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AdminDrawer } from "./components/AdminDrawer";
import { DocumentViewer } from "./components/DocumentViewer";
import { PairingScreen } from "./components/PairingScreen";
import { SharePanel } from "./components/SharePanel";
import { ArquivotecaClient, clearSession, loadSavedSession, saveSession } from "./lib/api";
import { clearAllOfflineCache, getOfflineTotalBytes, isDocumentCachedOffline, listOfflineEntries } from "./lib/offlineCache";
import type { ConnectionSession, DocumentItem, FolderItem, SearchHit, StorageStats } from "./lib/types";

type NavFilter =
  | { kind: "all" }
  | { kind: "folder"; folderId: string; name: string }
  | { kind: "docType"; docType: string; label: string }
  | { kind: "tag"; tag: string }
  | { kind: "offline" }
  | { kind: "trash" };

const DOC_TYPES = [
  { id: "nota_fiscal", label: "Notas Fiscais" },
  { id: "contrato", label: "Contratos" },
  { id: "comprovante", label: "Comprovantes" },
  { id: "documento_pessoal", label: "Docs. Pessoais" },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function App() {
  const [session, setSession] = useState<ConnectionSession | null>(() => loadSavedSession());
  const client = useMemo(() => (session ? new ArquivotecaClient(session) : null), [session]);

  const [folders, setFolders] = useState<FolderItem[]>([]);
  const [tags, setTags] = useState<Array<{ name: string; color: string; count: number }>>([]);
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [searchHits, setSearchHits] = useState<SearchHit[] | null>(null);
  const [stats, setStats] = useState<StorageStats | null>(null);
  const [offlineBytes, setOfflineBytes] = useState(() => getOfflineTotalBytes());
  const [offlineCount, setOfflineCount] = useState(() => listOfflineEntries().length);

  const [nav, setNav] = useState<NavFilter>({ kind: "all" });
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [newFolderName, setNewFolderName] = useState("");
  const [showNewFolder, setShowNewFolder] = useState(false);
  const [showAdmin, setShowAdmin] = useState(false);
  const [sharingFolder, setSharingFolder] = useState<FolderItem | null>(null);
  const [actionError, setActionError] = useState("");

  const refreshOfflineStats = useCallback(() => {
    setOfflineBytes(getOfflineTotalBytes());
    setOfflineCount(listOfflineEntries().length);
  }, []);

  const refreshData = useCallback(async () => {
    if (!client) return;
    if (nav.kind === "offline") {
      setSearchHits(null);
      const normalized = query.trim().toLowerCase();
      setDocuments(listOfflineEntries().flatMap(({ document }) =>
        document && (!normalized || `${document.name} ${document.ocrText}`.toLowerCase().includes(normalized)) ? [document] : [],
      ));
      return;
    }
    const [fld, tg, st] = await Promise.all([
      client.listFolders(),
      client.listTags(),
      client.getStats().then((s) => s.storage).catch(() => null),
    ]);
    setFolders(fld);
    setTags(tg);
    if (st) setStats(st);

    if (query.trim()) {
      const hits = await client.search(
        query.trim(),
        nav.kind === "docType" ? nav.docType : undefined,
        nav.kind === "tag" ? nav.tag : undefined,
      );
      setSearchHits(hits);
      setDocuments(hits.map((h) => h.document));
      return;
    }

    setSearchHits(null);
    const docs = await client.listDocuments({
      folderId: nav.kind === "folder" ? nav.folderId : undefined,
      docType: nav.kind === "docType" ? nav.docType : undefined,
      tag: nav.kind === "tag" ? nav.tag : undefined,
      trashed: nav.kind === "trash",
    });
    setDocuments(docs);
  }, [client, nav, query]);

  useEffect(() => {
    void refreshData().catch(() => {
      setDocuments([]);
      setSearchHits(null);
    });
  }, [refreshData]);

  if (!session || !client) {
    return (
      <PairingScreen
        onConnected={(next) => {
          saveSession(next);
          setSession(next);
        }}
      />
    );
  }

  const selectedDoc = documents.find((d) => d.id === selectedId) ?? documents[0] ?? null;

  async function handleFiles(files: FileList | File[]) {
    if (!client) return;
    setActionError("");
    try {
      const list = Array.from(files);
      const targetFolderId = nav.kind === "folder" ? nav.folderId : null;
      for (const file of list) {
        setUploadProgress(`Enviando ${file.name}…`);
        const res = await client.uploadFileChunked({
          file,
          folderId: targetFolderId,
          onProgress: (pct, label) => setUploadProgress(`${file.name}: ${pct}% — ${label}`),
        });
        setSelectedId(res.document.id);
      }
      await refreshData();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setUploadProgress(null);
    }
  }

  async function handleCreateFolder() {
    if (!client || !newFolderName.trim()) return;
    await client.createFolder(newFolderName.trim(), nav.kind === "folder" ? nav.folderId : null);
    setNewFolderName("");
    setShowNewFolder(false);
    await refreshData();
  }

  const viewTitle =
    query.trim()
      ? `Busca FTS5: “${query.trim()}”`
      : nav.kind === "all"
        ? "Todos os Documentos"
        : nav.kind === "folder"
          ? nav.name
          : nav.kind === "docType"
            ? nav.label
            : nav.kind === "tag"
              ? `Tag #${nav.tag}`
              : nav.kind === "offline"
                ? "Mantidos Offline neste Aparelho"
                : "Lixeira Segura";

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <FolderArchive size={22} color="var(--accent)" />
          <span>Arquivoteca</span>
          <span className="brand-badge">{session.mode === "demo" ? "DEMO" : session.role.toUpperCase()}</span>
        </div>

        <div className="search-box">
          <Search size={16} color="var(--text-muted)" />
          <input
            placeholder="Busca instantânea dentro de PDFs, recibos, notas fiscais e contratos (FTS5)…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button className="btn btn-sm" style={{ border: "none" }} onClick={() => setQuery("")}>
              Limpar
            </button>
          )}
        </div>

        <div className="topbar-actions">
          <label className="btn btn-primary">
            <Upload size={15} />
            Enviar
            <input
              type="file"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files?.length) void handleFiles(e.target.files);
                e.target.value = "";
              }}
            />
          </label>
          <button className="btn" onClick={() => setShowAdmin(true)} title="Homelab, Pareamento v2 e Redundância">
            <Settings size={15} />
          </button>
          <button
            className="btn"
            title="Desconectar"
            onClick={() => {
              clearSession();
              void clearAllOfflineCache().then(refreshOfflineStats);
              setSession(null);
              setDocuments([]);
              setSelectedId(null);
              setNav({ kind: "all" });
              setQuery("");
            }}
          >
            <LogOut size={15} />
          </button>
        </div>
      </header>

      <aside className="sidebar">
        <div>
          <div className="nav-section-title">Biblioteca</div>
          <button
            className={`nav-item ${nav.kind === "all" ? "active" : ""}`}
            onClick={() => setNav({ kind: "all" })}
          >
            <FileText size={16} /> Todos os arquivos
            {stats && <span className="nav-count">{stats.documentsCount}</span>}
          </button>
          <button
            className={`nav-item ${nav.kind === "offline" ? "active" : ""}`}
            onClick={() => setNav({ kind: "offline" })}
          >
            <Pin size={16} /> Offline local
            <span className="nav-count">{offlineCount}</span>
          </button>
          <button
            className={`nav-item ${nav.kind === "trash" ? "active" : ""}`}
            onClick={() => setNav({ kind: "trash" })}
          >
            <Trash2 size={16} /> Lixeira
            {stats && <span className="nav-count">{stats.trashedCount}</span>}
          </button>
        </div>

        <div>
          <div className="nav-section-title">
            <span>Pastas</span>
            <button
              className="btn btn-sm"
              style={{ border: "none", padding: 2 }}
              onClick={() => setShowNewFolder((v) => !v)}
              title="Nova pasta"
            >
              <FolderPlus size={14} />
            </button>
          </div>
          {showNewFolder && (
            <div className="row" style={{ marginBottom: 8 }}>
              <input
                className="input"
                placeholder="Nome da pasta"
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void handleCreateFolder()}
              />
              <button className="btn btn-sm btn-primary" onClick={() => void handleCreateFolder()}>
                OK
              </button>
            </div>
          )}
          {folders.map((f) => (
            <button
              key={f.id}
              className={`nav-item ${nav.kind === "folder" && nav.folderId === f.id ? "active" : ""}`}
              onClick={() => setNav({ kind: "folder", folderId: f.id, name: f.name })}
            >
              <Folder size={15} /> {f.path}
              <span className="nav-count">{f.documentCount}</span>
            </button>
          ))}
        </div>

        <div>
          <div className="nav-section-title">Classificação OCR</div>
          {DOC_TYPES.map((dt) => (
            <button
              key={dt.id}
              className={`nav-item ${nav.kind === "docType" && nav.docType === dt.id ? "active" : ""}`}
              onClick={() => setNav({ kind: "docType", docType: dt.id, label: dt.label })}
            >
              <FileText size={14} /> {dt.label}
            </button>
          ))}
        </div>

        {tags.length > 0 && (
          <div>
            <div className="nav-section-title">Tags</div>
            <div className="tag-cloud">
              {tags.map((t) => (
                <button
                  key={t.name}
                  className={`tag-chip ${nav.kind === "tag" && nav.tag === t.name ? "active" : ""}`}
                  onClick={() => setNav({ kind: "tag", tag: t.name })}
                >
                  #{t.name} <span style={{ opacity: 0.6 }}>{t.count}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="storage-card">
          <div className="row" style={{ fontWeight: 600 }}>
            <HardDrive size={14} color="var(--accent)" /> {session.serverName}
          </div>
          {stats && (
            <>
              <div className="muted">
                Homelab: <strong className="mono">{formatBytes(stats.physicalBytes)}</strong> ({stats.uniqueBlobsCount} blobs)
              </div>
              {stats.savedByDedupBytes > 0 && (
                <div style={{ color: "var(--success)", fontSize: 11.5 }}>
                  Economizado por dedup SHA-256: {formatBytes(stats.savedByDedupBytes)}
                </div>
              )}
            </>
          )}
          <div className="muted">
            Cache local: <strong className="mono">{formatBytes(offlineBytes)}</strong> ({offlineCount} itens)
          </div>
          {offlineCount > 0 && (
            <button
              className="btn btn-sm"
              onClick={async () => {
                await clearAllOfflineCache();
                refreshOfflineStats();
              }}
            >
              Liberar todo espaço local
            </button>
          )}
        </div>
      </aside>

      <main
        className="main-pane"
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (e.dataTransfer.files?.length) void handleFiles(e.dataTransfer.files);
        }}
      >
        <div className="main-header">
          <h2>{viewTitle}</h2>
          <span className="muted">{documents.length} item(ns)</span>
          {nav.kind === "folder" && session.role === "owner" && (
            <button className="btn btn-sm" onClick={() => setSharingFolder(folders.find((folder) => folder.id === nav.folderId) ?? null)}>
              Compartilhar pasta
            </button>
          )}
        </div>

        {actionError && <p role="alert">{actionError}</p>}
        <div className={`dropzone ${dragging ? "dragging" : ""}`}>
          <span>
            {uploadProgress ?? "Arraste PDFs, imagens, notas fiscais ou contratos aqui — upload resumível + dedup SHA-256 + OCR automático"}
          </span>
        </div>

        <div className="doc-list">
          {documents.length === 0 ? (
            <div className="empty-state">Nenhum documento encontrado neste filtro.</div>
          ) : (
            documents.map((doc) => {
              const hit = searchHits?.find((h) => h.document.id === doc.id);
              const isCached = isDocumentCachedOffline(doc.id);
              return (
                <div
                  key={doc.id}
                  className={`doc-card ${selectedDoc?.id === doc.id ? "selected" : ""}`}
                  onClick={() => setSelectedId(doc.id)}
                >
                  <div className="doc-card-top">
                    <FileText size={16} color="var(--accent)" />
                    <div className="doc-title">{doc.name}</div>
                    {isCached && <span className="pill pill-ok">Offline</span>}
                    <span className="pill">v{doc.currentVersion}</span>
                  </div>

                  {hit?.snippet ? (
                    <div
                      className="doc-snippet"
                      dangerouslySetInnerHTML={{
                        __html: hit.snippet.replace(/<(?!\/?mark>)/gi, "&lt;"),
                      }}
                    />
                  ) : (
                    <div className="doc-snippet">{doc.summary}</div>
                  )}

                  <div className="doc-meta-row">
                    <span>{formatBytes(doc.sizeBytes)}</span>
                    {doc.detectedDate && <span>{doc.detectedDate}</span>}
                    <span>OCR: {doc.ocrStatus}</span>
                    {doc.tags.slice(0, 3).map((t) => (
                      <span key={t.name} className="pill">#{t.name}</span>
                    ))}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </main>

      {sharingFolder && <div className="modal-backdrop" onClick={() => setSharingFolder(null)}>
        <div className="modal-card" role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()}>
          <div className="row"><h2>{sharingFolder.path}</h2>
            <button className="btn" onClick={() => setSharingFolder(null)}>Fechar</button>
          </div>
          <SharePanel client={client} targetId={sharingFolder.id} targetType="folder" />
        </div>
      </div>}
      <DocumentViewer
        client={client}
        document={selectedDoc}
        onRefresh={refreshData}
        onOfflineChanged={refreshOfflineStats}
      />

      {showAdmin && <AdminDrawer client={client} onClose={() => setShowAdmin(false)} />}
    </div>
  );
}
