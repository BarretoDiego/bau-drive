import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseServerUrl, requiresFingerprint } from "../../shared/routes.mjs";

const run = promisify(execFile);

export function meshOrigin(status: string): string | undefined {
  const network = JSON.parse(status) as {
    BackendState?: string;
    MagicDNSSuffix?: string;
    CurrentTailnet?: { MagicDNSSuffix?: string };
    Self?: { DNSName?: string; HostName?: string };
  };
  if (network.BackendState !== "Running") return;
  const suffix = (network.MagicDNSSuffix || network.CurrentTailnet?.MagicDNSSuffix)
    ?.toLowerCase().replace(/^\.+|\.+$/g, "");
  const name = (network.Self?.DNSName || (suffix && network.Self?.HostName
    ? `${network.Self.HostName}.${suffix}` : ""))
    .toLowerCase().replace(/\.$/, "");
  if (!suffix || !name.endsWith(`.${suffix}`) ||
      !name.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return;
  const url = parseServerUrl(`https://${name}:8520`);
  if (!requiresFingerprint(url.hostname)) return url.origin;
}

export async function discoverLocalMeshOrigin(): Promise<string | undefined> {
  try {
    const { stdout } = await run("tailscale", ["status", "--json"], { timeout: 1500 });
    return meshOrigin(stdout);
  } catch {
    return undefined;
  }
}
