import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function renderPdfPage(file: string, page: number): Promise<Buffer> {
  const { stdout } = await run(
    "pdftoppm",
    ["-f", String(page), "-l", String(page), "-scale-to", "1440", "-singlefile", "-png", file],
    { encoding: "buffer", maxBuffer: 12 * 1024 * 1024, timeout: 15_000 },
  );
  return stdout;
}
