import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";

const license = readFileSync("LICENSE", "utf8");
if (!license.includes("GNU AFFERO GENERAL PUBLIC LICENSE")) throw new Error("LICENSE AGPL ausente");
const paths = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
  encoding: "utf8",
}).split("\0");
const forbidden = [
  /seu-homelab\.tail[0-9a-z]+\.ts\.net|sua-tailnet\.ts\.net/i,
  /tskey-(?:auth|api|client)-[\w-]{12,}|gh[pousr]_[a-z0-9]{20,}/i,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
];
for (const path of new Set(paths)) {
  if (!path || path === "scripts/check-hygiene.mjs" || !statSync(path, { throwIfNoEntry: false })?.isFile()) continue;
  if (forbidden.some((pattern) => pattern.test(readFileSync(path, "utf8")))) {
    throw new Error(`URL pessoal ou credencial detectada em ${path}`);
  }
}
console.log("Licença e higiene de código verificadas");
