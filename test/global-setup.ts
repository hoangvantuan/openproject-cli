import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// Some tests spawn the built CLI (`dist/bin.js`, `dist/io/node-io.js`).
// `npm test` builds first through `pretest`; a plain `npx vitest run` does
// not, so it would fail on a missing `dist/` or pass on a stale one.
// Build here only when `dist/bin.js` is missing or older than `src/`.

function newestMtime(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const mtime = entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs;
    newest = Math.max(newest, mtime);
  }
  return newest;
}

function builtMtime(): number | undefined {
  try {
    return statSync("dist/bin.js").mtimeMs;
  } catch {
    return undefined;
  }
}

export default function setup(): void {
  const built = builtMtime();
  if (built === undefined || built < newestMtime("src")) {
    execFileSync("npm", ["run", "-s", "build"], { stdio: "inherit" });
  }
}
