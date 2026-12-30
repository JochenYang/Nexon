/**
 * Copies the computer-use desktop helper next to the built kernel, where
 * `defaultHelperPath` looks for it. Run as part of build:core, after tsc.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const name of ["computer-helper.mjs", "computer-helper-linux.mjs", "computer-keys.mjs", "computer-uia.cs", "file-open-helper.mjs", "file-open-helper.cs", "file-open-darwin.mjs"]) {
  const from = path.join(root, "src", name);
  const to = path.join(root, "dist", name);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}
