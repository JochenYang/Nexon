/**
 * Copies the computer-use desktop helper next to the built kernel, where
 * `defaultHelperPath` looks for it. Run as part of build:core, after tsc.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const from = path.join(root, "src", "computer-helper.mjs");
const to = path.join(root, "dist", "computer-helper.mjs");
fs.mkdirSync(path.dirname(to), { recursive: true });
fs.copyFileSync(from, to);
