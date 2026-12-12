import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import path from "node:path";
import { parse } from "yaml";

/**
 * The packaging list names the shell's files one by one, so a file the shell loads that is not
 * named there is left out of the package: the packaged app then fails on its first load, while
 * development (which reads the folder as it is) and every test keep passing. This takes the
 * startup chain the way the release check does, from the one module that walks it, and checks each
 * file against the list.
 */
const root = new URL("../", import.meta.url);
const require = createRequire(import.meta.url);
const { startupChain } = require("../scripts/startup-chain.cjs") as { startupChain: (root: string) => string[] };
const listing = parse(readFileSync(new URL("electron-builder.yml", root), "utf8")) as { files: string[] };
const entries = listing.files.map((entry) => ({ pattern: entry.replace(/^!/, ""), negated: entry.startsWith("!") }));

/** Whether one entry covers a file: a plain name covers itself and, for a folder, what is inside it. */
function covers(entry: { pattern: string; negated: boolean }, file: string): boolean {
  if (entry.pattern === file) return true;
  if (!entry.pattern.includes("*") && file.startsWith(`${entry.pattern.replace(/\/+$/, "")}/`)) return true;
  // A pattern is left to the runtime's own matcher where it has one (Node 22.5 and later).
  const matchesGlob = (path as unknown as { matchesGlob?: (file: string, pattern: string) => boolean }).matchesGlob;
  return typeof matchesGlob === "function" && matchesGlob(file, entry.pattern);
}

const packaged = (file: string) => entries.some((entry) => covers(entry, file)) && !entries.some((entry) => entry.negated && covers(entry, file));

test("packaging: every file the shell loads to come up is in the packaging list", () => {
  const chain = startupChain(fileURLToPath(root));
  // The chain is the real one, so an empty result is not an empty walk: it reaches modules only a
  // require leads to, and the files loaded by path.
  for (const file of ["desktop/main.js", "desktop/app-main.js", "desktop/code-cache.js", "desktop/browser-guard.js", "desktop/preload.js", "desktop/notice.html"]) {
    assert.ok(chain.includes(file), `the startup chain does not reach ${file}`);
  }
  assert.deepEqual(chain.filter((file) => !packaged(file)), []);
});
