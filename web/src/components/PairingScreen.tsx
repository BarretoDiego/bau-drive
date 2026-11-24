import { ChevronDown, ChevronRight, FolderArchive, QrCode, ShieldCheck, Sparkles } from "lucide-react";
import { useMemo, useState } from "react";
import { parseServerUrl, requiresFingerprint } from "../../../shared/routes.mjs";
import { ArquivotecaClient } from "../lib/api";
import { AdminDrawer } from "./AdminDrawer";
import {
  computeVerificationCodeWeb,
  formatVerificationCode,
  generateNonceHex,
  parsePairingUri,
} from "../lib/pairing";
import type { ConnectionSession } from "../lib/types";

interface PairingScreenProps {
  onConnected: (session: ConnectionSession) => void;
}

export function PairingScreen({ onConnected }: PairingScreenProps) {
  const [pairUri, setPairUri] = useState("");
  const [deviceName, setDeviceName] = useState("Navegador Web");
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingCode, setPendingCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Seção "Avançado" recolhida por padrão (regra obrigatória da Suite)
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [manualUrl, setManualUrl] = useState(window.location.origin);
  const [manualToken, setManualToken] = useState("");
  const [localAdminOpen, setLocalAdminOpen] = useState(false);
  const isLocal = window.location.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
  const localAdmin = useMemo(() => new ArquivotecaClient({
    mode: "live", baseUrl: window.location.origin, token: "", role: "owner",
    deviceId: "", serverName: "Arquivoteca",
  }), []);

  async function readQr(file: File) {
    setErrorMsg(null);
    try {
      const { default: jsQR } = await import("jsqr");
      const bitmap = await createImageBitmap(file, { resizeWidth: 960, resizeQuality: "high" });
      try {
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Não foi possível abrir a imagem.");
        context.drawImage(bitmap, 0, 0);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
        const qr = jsQR(pixels.data, pixels.width, pixels.height);
        if (!qr) throw new Error("Nenhum QR Code legível na imagem.");
        parsePairingUri(qr.data);
        setPairUri(qr.data);
      } finally {
        bitmap.close();
      }
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : String(error));
    }
  }

  async function handlePairWithUri() {
    setErrorMsg(null);
    setStatusMsg(null);
    setPendingCode(null);
    setBusy(true);
    try {
      const parsed = parsePairingUri(pairUri);
      const nonce = generateNonceHex();
      const localCode = await computeVerificationCodeWeb(parsed.pair, nonce);

      let activeUrl = "";
      let claimBody: { requestId: string; code: string; expiresInSec: number } | null = null;
      let lastErr: Error | null = null;

      for (const candidateUrl of parsed.urls) {
        try {
          const url = parseServerUrl(candidateUrl);
          if (requiresFingerprint(url.hostname)) {
            throw new Error("Use o app mobile para validar o fingerprint LAN ou abra uma rota HTTPS de domínio.");
          }
          const res = await fetch(`${url.origin}/v1/pair/claim`, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(8000),
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              secret: parsed.pair,
              device: deviceName.trim() || "Navegador Web",
              platform: "web",
              nonce,
            }),
          });
          if (!res.ok) {
            const err = (await res.json().catch(() => ({}))) as { error?: string };
            throw new Error(err.error || `HTTP ${res.status}`);
          }
          claimBody = (await res.json()) as { requestId: string; code: string; expiresInSec: number };
          activeUrl = url.origin;
          break;
        } catch (e) {
          lastErr = e instanceof Error ? e : new Error(String(e));
        }
      }

      if (!claimBody) {
        throw lastErr || new Error("Não foi possível alcançar nenhuma URL do servidor.");
      }

      if (claimBody.code !== localCode || !/^[a-f0-9]{32}$/.test(claimBody.requestId)) {
        throw new Error(
          `Divergência criptográfica no código de confirmação (local ${localCode} vs servidor ${claimBody.code}). Conexão abortada.`,
        );
      }

      setPendingCode(formatVerificationCode(localCode));
      setStatusMsg(`Confirme o código no servidor "${parsed.name}" para concluir o pareamento…`);

      const deadline = Date.now() + Math.min(claimBody.expiresInSec, 120) * 1000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1500));
        const pollRes = await fetch(`${activeUrl}/v1/pair/claim/${claimBody.requestId}`, {
          headers: { "X-Pair-Secret": parsed.pair },
          redirect: "error",
          signal: AbortSignal.timeout(8000),
        }).catch(() => null);
        if (!pollRes?.ok) continue;
        const poll = (await pollRes.json()) as {
          status: "pending" | "approved" | "denied" | "expired";
          token?: string;
          deviceId?: string;
          role?: "owner" | "friend";
        };
        if (poll.status === "denied") throw new Error("Solicitação recusada no servidor.");
        if (poll.status === "expired") throw new Error("Solicitação expirou. Gere um novo QR Code.");
        if (poll.status === "approved" && poll.token && /^[a-f0-9]{64}$/.test(poll.token) &&
            poll.deviceId && (poll.role === "owner" || poll.role === "friend")) {
          onConnected({
            mode: "live",
            baseUrl: activeUrl,
            token: poll.token,
            serverName: parsed.name,
            role: poll.role,
            deviceId: poll.deviceId,
          });
          void fetch(`${activeUrl}/v1/pair/claim/${claimBody.requestId}/ack`, {
            method: "POST",
            redirect: "error",
            headers: { "X-Pair-Secret": parsed.pair },
          }).catch(() => undefined);
          return;
        }
      }
      throw new Error("Tempo esgotado aguardando aprovação.");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDemoMode() {
    setErrorMsg(null);
    setBusy(true);
    try {
      // Se o servidor local estiver rodando com ARQUIVOTECA_DEMO_MODE=1, usa sessão live de demonstração
      const res = await fetch("/v1/demo/session", { method: "POST" });
      if (res.ok) {
        const data = (await res.json()) as {
          token: string;
          deviceId: string;
          role: "owner" | "friend";
          serverName: string;
        };
        onConnected({
          mode: "live",
          baseUrl: window.location.origin,
          token: data.token,
          serverName: `${data.serverName} (Demo)`,
          role: data.role,
          deviceId: data.deviceId,
        });
        return;
      }
    } catch {
      // Fallback silencioso para demo 100% offline no navegador
    } finally {
      setBusy(false);
    }

    onConnected({
      mode: "demo",
      baseUrl: "",
      token: "demo-offline",
      serverName: "Arquivoteca Demo (Offline)",
      role: "owner",
      deviceId: "demo_browser",
    });
  }

  async function handleManualConnect() {
    setErrorMsg(null);
    setBusy(true);
    try {
      const inputUrl = manualUrl.trim();
      const url = isLocal && inputUrl === window.location.origin
        ? new URL(inputUrl)
        : parseServerUrl(inputUrl);
      if (url.protocol === "https:" && requiresFingerprint(url.hostname)) {
        throw new Error("Use um domínio HTTPS ou valide o fingerprint LAN no app mobile.");
      }
      const base = url.origin;
      const res = await fetch(`${base}/v1/pair`, {
        redirect: "error",
        headers: { Authorization: `Bearer ${manualToken.trim()}` },
      });
      if (!res.ok) throw new Error(`Falha ao validar token (${res.status})`);
      const info = (await res.json()) as { name: string; deviceId: string; role: "owner" | "friend" };
      onConnected({
        mode: "live",
        baseUrl: base,
        token: manualToken.trim(),
        serverName: info.name,
        role: info.role,
        deviceId: info.deviceId,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="pairing-shell">
      <div className="pairing-card">
        <div className="row">
          <FolderArchive size={28} color="var(--accent)" />
          <div>
            <h1 style={{ margin: 0, fontSize: 22 }}>Arquivoteca</h1>
            <div className="muted">Nuvem privada de documentos com OCR &amp; FTS5 no seu homelab</div>
          </div>
        </div>

        {isLocal && <button className="btn" onClick={() => setLocalAdminOpen(true)}>Administrar pareamento no Homelab</button>}
        {localAdminOpen && <AdminDrawer client={localAdmin} pairingOnly onClose={() => setLocalAdminOpen(false)} />}
        <div className="col">
          <label style={{ fontSize: 13, fontWeight: 600 }}>Pareamento v2 (QR Code / Link de convite)</label>
          <label className="btn">
            <QrCode size={16} /> Ler imagem do QR Code
            <input type="file" accept="image/*" capture="environment" disabled={busy} style={{ display: "none" }}
              onChange={(event) => {
                const image = event.currentTarget.files?.[0];
                if (image) void readQr(image);
                event.currentTarget.value = "";
              }} />
          </label>
          <input
            className="input"
            placeholder="arquivoteca://pair?v=2&name=...&pair=...&url=https://..."
            value={pairUri}
            onChange={(e) => setPairUri(e.target.value)}
            disabled={busy}
          />
          <input
            className="input"
            placeholder="Nome deste aparelho (ex.: MacBook Pro)"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
            disabled={busy}
          />
          <button
            className="btn btn-primary"
            style={{ justifyContent: "center", padding: "10px 14px" }}
            disabled={busy || !pairUri.trim()}
            onClick={() => void handlePairWithUri()}
          >
            <QrCode size={16} />
            {busy ? "Aguardando aprovação…" : "Parear com o Homelab"}
          </button>
        </div>

        {pendingCode && (
          <div className="code-banner">
            <div style={{ fontSize: 12.5, fontWeight: 600 }}>Código de confirmação HMAC-SHA256</div>
            <div className="code-digits">{pendingCode}</div>
            <div className="muted">{statusMsg}</div>
          </div>
        )}

        {errorMsg && (
          <div
            style={{
              padding: "10px 12px",
              borderRadius: 10,
              background: "rgba(239,68,68,0.12)",
              color: "var(--danger)",
              fontSize: 13,
            }}
          >
            {errorMsg}
          </div>
        )}

        <div style={{ borderTop: "1px solid var(--border)", paddingTop: 14 }} className="col">
          <button
            className="btn"
            style={{ justifyContent: "center", padding: "10px 14px" }}
            disabled={busy}
            onClick={() => void handleDemoMode()}
          >
            <Sparkles size={16} color="var(--accent)" />
            Explorar em Modo Demonstração
          </button>
          <div className="muted" style={{ textAlign: "center" }}>
            Teste busca OCR/FTS5, versões e cache offline sem configurar servidor.
          </div>
        </div>

        {/* Seção Avançado recolhida por padrão */}
        <div style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }}>
          <button
            className="btn btn-sm"
            style={{ background: "transparent", border: "none", padding: "4px 0", color: "var(--text-muted)" }}
            onClick={() => setAdvancedOpen((v) => !v)}
            aria-expanded={advancedOpen}
          >
            {advancedOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
            Avançado (URL manual e token)
          </button>

          {advancedOpen && (
            <div className="col" style={{ marginTop: 10 }}>
              <input
                className="input"
                placeholder="URL do servidor (ex.: https://arquivos.example.org)"
                value={manualUrl}
                onChange={(e) => setManualUrl(e.target.value)}
              />
              <input
                className="input mono"
                type="password"
                placeholder="Token Bearer do aparelho (64 hex)"
                value={manualToken}
                onChange={(e) => setManualToken(e.target.value)}
              />
              <button
                className="btn"
                disabled={busy || !manualUrl.trim() || !manualToken.trim()}
                onClick={() => void handleManualConnect()}
              >
                <ShieldCheck size={15} />
                Conectar manualmente
              </button>
            </div>
          )}
        </div>

        <div className="muted" style={{ fontSize: 11.5, textAlign: "center" }}>
          GNU AGPL-3.0-or-later · Tailscale e Headscale
        </div>
      </div>
    </div>
  );
}
