// A temp folder that is gone when the process ends: normally, on an error, or stopped by a signal (not by SIGKILL).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dirs: string[] = [];

export function tmpDir(prefix: string): string {
  if (!dirs.length) {
    process.on("exit", () => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
    for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) process.once(sig, () => process.exit(code));
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
