import { CloudUpload, Info, QrCode, RefreshCw, Shield, Smartphone, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { ArquivotecaClient } from "../lib/api";
import type { OcrStatusReport, RedundancyReport } from "../lib/types";

interface AdminDrawerProps {
  client: ArquivotecaClient;
  onClose: () => void;
  pairingOnly?: boolean;
}

export function AdminDrawer({ client, onClose, pairingOnly = false }: AdminDrawerProps) {
  const [section, setSection] = useState<"pairing" | "redundancy" | "ocr" | "about">("pairing");
  const [qrSession, setQrSession] = useState<{ uri: string; qrDataUrl: string; expiresAt: string } | null>(null);
  const [pending, setPending] = useState<
    Array<{ requestId: string; device: string; platform: string; formattedCode: string; expiresInSec: number }>
  >([]);
  const [devices, setDevices] = useState<Array<{ id: string; name: string; platform: string; role: string; createdAt: string }>>([]);
  const [redundancy, setRedundancy] = useState<RedundancyReport | null>(null);
  const [ocrStatus, setOcrStatus] = useState<OcrStatusReport | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const isLiveOwner = client.session.mode === "live" && client.session.role === "owner";

  async function refreshAll() {
    try {
      if (!pairingOnly) {
        const stats = await client.getStats();
        setRedundancy(stats.redundancy);
        setOcrStatus(stats.ocr);
      }
      if (isLiveOwner) {
        const [reqs, devs] = await Promise.all([client.listPendingPairRequests(), client.listDevices()]);
        setPending(reqs);
        setDevices(devs);
      }
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    void refreshAll();
    if (!isLiveOwner) return;
    const id = setInterval(() => void refreshAll(), 3000);
    return () => clearInterval(id);
  }, [client, isLiveOwner]);

  async function handleGenerateQr() {
    setMsg(null);
    try {
      setQrSession(await client.startPairingSession());
    } catch (error) {
      setMsg(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="row">
          <Shield size={20} color="var(--accent)" />
          <h2 style={{ margin: 0, fontSize: 17 }}>Painel do Homelab — Arquivoteca</h2>
          <button className="btn btn-sm" style={{ marginLeft: "auto" }} onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        {!pairingOnly && (
        <div className="row" style={{ flexWrap: "wrap" }}>
          <button className={`btn btn-sm ${section === "pairing" ? "btn-primary" : ""}`} onClick={() => setSection("pairing")}>
            <QrCode size={14} /> Pareamento v2
          </button>
          <button className={`btn btn-sm ${section === "redundancy" ? "btn-primary" : ""}`} onClick={() => setSection("redundancy")}>
            <CloudUpload size={14} /> Redundância Nuvem
          </button>
          <button className={`btn btn-sm ${section === "ocr" ? "btn-primary" : ""}`} onClick={() => setSection("ocr")}>
            <RefreshCw size={14} /> Fila OCR
          </button>
          <button className={`btn btn-sm ${section === "about" ? "btn-primary" : ""}`} onClick={() => setSection("about")}>
            <Info size={14} /> Sobre &amp; Licenças
          </button>
        </div>
        )}

        {msg && <div className="pill pill-accent" style={{ whiteSpace: "normal", padding: 8 }}>{msg}</div>}

        {section === "pairing" && (
          <div className="col" style={{ gap: 14 }}>
            {!isLiveOwner ? (
              <div className="muted">
                No Modo Demonstração offline o gerenciamento de dispositivos está desabilitado. Conecte-se a um Homelab Hub com perfil <strong>owner</strong> para gerar QR Codes e aprovar aparelhos.
              </div>
            ) : (
              <>
                <div className="row">
                  <button className="btn btn-primary" onClick={() => void handleGenerateQr()}>
                    <QrCode size={15} /> Gerar QR Code de Pareamento v2 (10 min)
                  </button>
                </div>

                {qrSession && (
                  <div className="doc-card" style={{ alignItems: "center", cursor: "default" }}>
                    <img src={qrSession.qrDataUrl} alt="QR Code Pareamento v2" style={{ width: 200, borderRadius: 10 }} />
                    <input className="input mono" readOnly value={qrSession.uri} onFocus={(e) => e.target.select()} />
                    <div className="muted">Uso único · Sem segredos permanentes no QR</div>
                  </div>
                )}

                {pending.length > 0 && (
                  <div className="col">
                    <div className="nav-section-title" style={{ marginLeft: 0 }}>Aguardando aprovação</div>
                    {pending.map((req) => (
                      <div key={req.requestId} className="code-banner" style={{ textAlign: "left" }}>
                        <div style={{ fontWeight: 600 }}>
                          “{req.device}” ({req.platform}) quer conectar — código <span className="mono">{req.formattedCode}</span>
                        </div>
                        <div className="row" style={{ marginTop: 10 }}>
                          <button
                            className="btn btn-danger"
                            autoFocus
                            onClick={async () => {
                              await client.denyPairRequest(req.requestId);
                              await refreshAll();
                            }}
                          >
                            Recusar
                          </button>
                          <button
                            className="btn btn-primary"
                            onClick={async () => {
                              await client.approvePairRequest(req.requestId, "owner");
                              await refreshAll();
                            }}
                          >
                            Aprovar (Dono)
                          </button>
                          <button
                            className="btn"
                            onClick={async () => {
                              await client.approvePairRequest(req.requestId, "friend", req.device);
                              await refreshAll();
                            }}
                          >
                            Aprovar (Amigo)
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="col">
                  <div className="nav-section-title" style={{ marginLeft: 0 }}>Aparelhos pareados ({devices.length})</div>
                  {devices.map((d) => (
                    <div key={d.id} className="doc-card" style={{ cursor: "default" }}>
                      <div className="row">
                        <Smartphone size={15} />
                        <strong>{d.name}</strong>
                        <span className="pill">{d.role}</span>
                        <span className="pill">{d.platform}</span>
                        <button
                          className="btn btn-sm btn-danger"
                          style={{ marginLeft: "auto" }}
                          onClick={async () => {
                            await client.revokeDevice(d.id);
                            await refreshAll();
                          }}
                        >
                          Revogar
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        {section === "redundancy" && redundancy && (
          <div className="col" style={{ gap: 12 }}>
            <div className="muted">
              Worker assíncrono de backup criptografado para nuvem externa (Google Drive / S3 / Backblaze B2 via <code>rclone</code>) — nunca bloqueia o uso local.
            </div>
            <div className="row" style={{ flexWrap: "wrap" }}>
              <span className="pill">Adapter: {redundancy.config.adapter}</span>
              <span className="pill">Dry-run: {redundancy.config.dryRun ? "Sim" : "Não"}</span>
              <span className="pill">Criptografado: {redundancy.config.encrypted ? "Sim" : "Não"}</span>
              <span className="pill pill-ok">Sincronizados: {redundancy.counts.synced}</span>
              <span className="pill">Na fila: {redundancy.counts.queued}</span>
              {redundancy.counts.failed > 0 && <span className="pill">Falhas: {redundancy.counts.failed}</span>}
            </div>
            <div className="muted mono">Destino: {redundancy.config.remote}</div>
            {isLiveOwner && (
              <div className="row">
                <button
                  className="btn btn-primary btn-sm"
                  onClick={async () => {
                    await client.updateRedundancyConfig({ enabled: !redundancy.config.enabled });
                    await refreshAll();
                  }}
                >
                  {redundancy.config.enabled ? "Pausar worker" : "Ativar worker"}
                </button>
                <button
                  className="btn btn-sm"
                  onClick={async () => {
                    await client.triggerRedundancySync();
                    await refreshAll();
                    setMsg("Sincronização redundante enfileirada em segundo plano.");
                  }}
                >
                  <RefreshCw size={13} /> Sincronizar agora
                </button>
              </div>
            )}
          </div>
        )}

        {section === "ocr" && ocrStatus && (
          <div className="col" style={{ gap: 10 }}>
            <div className="row" style={{ flexWrap: "wrap" }}>
              <span className="pill">Idiomas: {ocrStatus.lang}</span>
              <span className="pill pill-ok">Concluídos: {ocrStatus.done}</span>
              <span className="pill">Na fila: {ocrStatus.queued}</span>
              <span className="pill">Processando: {ocrStatus.processing}</span>
              <span className="pill">Falhas: {ocrStatus.failed}</span>
            </div>
            {ocrStatus.recentJobs.slice(0, 8).map((job) => (
              <div key={job.id} className="doc-card" style={{ cursor: "default" }}>
                <div className="row">
                  <span className="mono" style={{ fontSize: 12 }}>{job.documentId} (v{job.versionNumber})</span>
                  <span className="pill">{job.status}</span>
                  {job.engine && <span className="pill">{job.engine}</span>}
                </div>
                {job.error && <div className="muted">{job.error}</div>}
              </div>
            ))}
          </div>
        )}

        {section === "about" && (
          <div className="col" style={{ gap: 10, fontSize: 13.5, lineHeight: 1.55 }}>
            <div>
              <strong>Arquivoteca</strong> — Nuvem privada de arquivos e documentos com OCR, deduplicação SHA-256,
              versionamento e busca full-text FTS5 integrada à Tailscale e ao Homelab.
            </div>
            <div>
              <strong>Licença:</strong> GNU Affero General Public License v3.0 ou posterior (<code>AGPL-3.0-or-later</code>).
              100% gratuito e open source.
            </div>
            <div>Autor: Diego Barreto</div>
            <div className="row">
              <a href="https://github.com/BarretoDiego/arquivoteca" target="_blank" rel="noreferrer">Código-fonte</a>
              <a href="https://github.com/BarretoDiego/arquivoteca/blob/main/LICENSE" target="_blank" rel="noreferrer">Licença AGPL</a>
              <a href="https://github.com/BarretoDiego/arquivoteca/blob/main/THIRD-PARTY-NOTICES.md" target="_blank" rel="noreferrer">Licenças de terceiros</a>
              <a href="https://github.com/BarretoDiego/arquivoteca/blob/main/PRIVACY_POLICY.md" target="_blank" rel="noreferrer">Privacidade</a>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
