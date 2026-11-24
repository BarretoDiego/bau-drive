/** Classify the canonical hostname produced by the URL parser. */
export function requiresFingerprint(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(host);
  if (mapped) {
    const high = parseInt(mapped[1], 16);
    return privateV4(high >> 8, high & 255);
  }
  if (host.includes(":")) {
    const first = parseInt(host.split(":")[0], 16);
    return host === "::1" || (first >= 0xfe80 && first <= 0xfebf) ||
      (first >= 0xfc00 && first <= 0xfdff);
  }
  if (!/^\d+(?:\.\d+){3}$/.test(host)) return false;
  const [a, b] = host.split(".").map(Number);
  return privateV4(a, b);
}

function privateV4(a, b) {
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127);
}

export function parseServerUrl(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      (url.pathname && url.pathname !== "/")) {
    throw new Error("Informe a origem HTTPS do servidor, sem credenciais ou caminho.");
  }
  return url;
}

export function validatePairingRoutes(values, fp) {
  if (!values.length) throw new Error("Pairing payload requires at least one HTTPS URL");
  if (fp !== undefined && !/^[a-f0-9]{64}$/.test(fp)) {
    throw new Error("Invalid TLS fingerprint (fp)");
  }
  for (const value of values) {
    const url = parseServerUrl(value);
    if (requiresFingerprint(url.hostname) && !fp) {
      throw new Error("LAN route requires SHA-256 leaf cert fingerprint (fp)");
    }
  }
}

export function parsePairingUri(uri) {
  const parsed = new URL(uri.trim());
  if (parsed.protocol !== "arquivoteca:" || parsed.hostname !== "pair" || parsed.username ||
      parsed.password || parsed.port || (parsed.pathname && parsed.pathname !== "/") || parsed.hash ||
      parsed.searchParams.get("v") !== "2") {
    throw new Error("Link de pareamento v2 inválido.");
  }
  const name = parsed.searchParams.get("name")?.trim();
  const pair = parsed.searchParams.get("pair")?.trim().toLowerCase();
  const urls = parsed.searchParams.getAll("url");
  const fp = parsed.searchParams.get("fp")?.trim().toLowerCase();
  if (!name || !pair || !/^[a-f0-9]{32}$/.test(pair)) {
    throw new Error("Link de pareamento incompleto.");
  }
  validatePairingRoutes(urls, fp);
  return { scheme: "arquivoteca", version: 2, name, pair, urls, fp };
}
