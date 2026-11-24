import { Link2, Users } from "lucide-react";
import { useEffect, useState } from "react";
import type { ArquivotecaClient } from "../lib/api";
import type { ShareItem } from "../lib/types";

export function SharePanel({ client, targetType, targetId }: {
  client: ArquivotecaClient;
  targetType: "document" | "folder";
  targetId: string;
}) {
  const [shares, setShares] = useState<ShareItem[]>([]);
  const [friends, setFriends] = useState<Array<{ id: string; name: string }>>([]);
  const [friend, setFriend] = useState("");
  const [permission, setPermission] = useState<"read" | "edit">("read");
  const [password, setPassword] = useState("");
  const [hours, setHours] = useState(72);
  const [link, setLink] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const devices = client.session.mode === "live" ? client.listDevices() : Promise.resolve([]);
    void Promise.all([client.listShares(targetId), devices]).then(([entries, available]) => {
      if (active) {
        setShares(entries);
        setFriends(available.filter((item) => item.role === "friend"));
      }
    }).catch((err: Error) => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [client, targetId]);

  async function update(action: () => Promise<void>) {
    setError("");
    try {
      await action();
      setShares(await client.listShares(targetId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return <div className="col" style={{ gap: 14 }}>
    {error && <p role="alert">{error}</p>}
    <div className="doc-card">
      <div className="row"><Link2 size={15} /> Link temporário</div>
      <div className="row">
        <input className="input" type="password" placeholder="Senha opcional" value={password}
          onChange={(event) => setPassword(event.target.value)} />
        <select className="input" aria-label="Expiração do link" value={hours} onChange={(event) => setHours(Number(event.target.value))}>
          <option value={24}>24 horas</option>
          <option value={72}>3 dias</option>
          <option value={168}>7 dias</option>
        </select>
      </div>
      <button className="btn btn-sm btn-primary" onClick={() => void update(async () => {
        const result = await client.createShare({
          targetType, targetId, kind: "temp_link", password: password || undefined, expiresInHours: hours,
        });
        setLink(client.session.mode === "demo" ? `Demonstração · ${result.share.id}` :
          new URL(`/share/${result.share.id}`, client.session.baseUrl).toString());
        setPassword("");
      })}>Gerar link temporário</button>
      {link && <input className="input mono" aria-label="Link temporário" readOnly value={link}
        onFocus={(event) => event.target.select()} />}
    </div>
    {client.session.mode === "live" && <div className="doc-card">
      <div className="row"><Users size={15} /> Compartilhar com amigo</div>
      <div className="row">
        <select className="input" aria-label="Aparelho do amigo" value={friend} onChange={(event) => setFriend(event.target.value)}>
          <option value="">{friends.length ? "Selecione um aparelho" : "Nenhum aparelho amigo pareado"}</option>
          {friends.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        <select className="input" aria-label="Permissão" value={permission}
          onChange={(event) => setPermission(event.target.value as "read" | "edit")}>
          <option value="read">Leitura</option>
          <option value="edit">Edição</option>
        </select>
      </div>
      <button className="btn btn-sm" disabled={!friend} onClick={() => void update(async () => {
        await client.createShare({
          targetType, targetId, kind: "tailscale_friend", permission, friendDeviceId: friend,
        });
      })}>Conceder acesso</button>
    </div>}
    {shares.map((item) => <div key={item.id} className="doc-card row">
      <span>{item.kind === "temp_link" ? "Link temporário" :
        friends.find((entry) => entry.id === item.friendDeviceId)?.name ?? item.friendLabel ?? "Aparelho amigo"}</span>
      <span className="pill">{item.permission === "edit" ? "Edição" : "Leitura"}</span>
      {item.hasPassword && <span className="pill">Com senha</span>}
      <button className="btn btn-sm btn-danger" style={{ marginLeft: "auto" }} onClick={() => void update(async () => {
        await client.revokeShare(item.id);
        setLink("");
      })}>Revogar</button>
    </div>)}
  </div>;
}
