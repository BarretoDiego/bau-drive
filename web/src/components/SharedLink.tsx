import { useEffect, useState, type FormEvent } from "react";

interface Entry { id: string; name: string }
interface Scope {
  document?: Entry;
  folder?: Entry;
  documents?: Entry[];
}

export function SharedLink({ id }: { id: string }) {
  const path = `/v1/public/share/${encodeURIComponent(id)}`;
  const [scope, setScope] = useState<Scope | null>(null);
  const [password, setPassword] = useState("");
  const [authorizedPassword, setAuthorizedPassword] = useState("");
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  async function load(value: string) {
    setError("");
    try {
      const response = await fetch(path, {
        headers: value ? { "X-Share-Password": value } : undefined,
        cache: "no-store",
      });
      if (response.status === 401 || response.status === 403) {
        setLocked(true);
        if (value) setError("Senha incorreta.");
        return;
      }
      if (!response.ok) throw new Error("Este link expirou, foi revogado ou não está disponível.");
      setScope(await response.json() as Scope);
      setAuthorizedPassword(value);
      setLocked(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(""); }, [path]);

  async function download(entry: Entry) {
    setError("");
    const url = `${path}/content?download=1${scope?.folder ? `&documentId=${encodeURIComponent(entry.id)}` : ""}`;
    if (!authorizedPassword) {
      const link = document.createElement("a");
      link.href = url;
      link.click();
      return;
    }
    try {
      const response = await fetch(url, { headers: { "X-Share-Password": authorizedPassword }, cache: "no-store" });
      if (!response.ok) throw new Error("O arquivo não está mais disponível neste link.");
      const objectUrl = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = entry.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void load(password);
  }

  return <main className="pairing-shell">
    <div className="pairing-card">
      <h1>{scope?.folder?.name ?? scope?.document?.name ?? "Compartilhamento Arquivoteca"}</h1>
      {loading && <p>Carregando…</p>}
      {error && <p role="alert">{error}</p>}
      {locked && <form className="col" onSubmit={submit}>
        <input className="input" autoComplete="current-password" aria-label="Senha do link"
          type="password" value={password} onChange={(event) => setPassword(event.target.value)} required />
        <button className="btn btn-primary" type="submit">Abrir compartilhamento</button>
      </form>}
      {(scope?.documents ?? (scope?.document ? [scope.document] : [])).map((entry) =>
        <button key={entry.id} className="btn" onClick={() => void download(entry)}>Baixar {entry.name}</button>,
      )}
      {scope?.folder && !scope.documents?.length && <p>Esta pasta está vazia.</p>}
    </div>
  </main>;
}
