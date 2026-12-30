import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
const listing = parse(readFileSync(new URL("electron-builder.yml", root), "utf8")) as {
  files: string[];
  extraResources?: Array<{ from?: string; to?: string; filter?: string[] }>;
  win?: { extraResources?: Array<{ from?: string; to?: string; filter?: string[] }> };
  mac?: { extraResources?: Array<{ from?: string; to?: string; filter?: string[] }> };
  linux?: { extraResources?: Array<{ from?: string; to?: string; filter?: string[] }> };
};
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

test("packaging: the native search binary for every shipped target is mapped and pinned", () => {
  const expected: Array<[string, string | undefined, string | undefined]> = [
    ["win32-x64", listing.win?.extraResources?.[0]?.from, listing.win?.extraResources?.[0]?.to],
    ["darwin-${arch}", listing.mac?.extraResources?.[0]?.from, listing.mac?.extraResources?.[0]?.to],
    ["linux-x64", listing.linux?.extraResources?.[0]?.from, listing.linux?.extraResources?.[0]?.to],
  ];
  for (const [target, from, to] of expected) {
    assert.equal(from, `resources/native-search/${target}`, `the ${target} engine is mapped from its own folder`);
    assert.equal(to, "native-search", "the engine lands in resources/native-search");
  }
  const licenses = listing.extraResources ?? [];
  assert.ok(
    licenses.some((entry) => entry.from === "resources/native-search"
      && entry.to === "native-search"
      && (entry.filter ?? []).includes("LICENSE-MIT")
      && (entry.filter ?? []).includes("UNLICENSE")),
    "the licence texts are copied alongside the engine",
  );
  const manifest = JSON.parse(readFileSync(new URL("resources/native-search/manifest.json", root), "utf8")) as {
    targets: Record<string, { file: string; binSha256: string; archiveSha256: string }>;
  };
  for (const [key, target] of Object.entries(manifest.targets)) {
    const binary = new URL(`resources/native-search/${key}/${target.file}`, root);
    const bytes = readFileSync(binary);
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      target.binSha256,
      `${key}/${target.file} matches the pinned checksum`,
    );
    assert.match(target.archiveSha256, /^[a-f0-9]{64}$/);
  }
});

test("packaging: the code-index engine resources are shipped unpacked beside the app", () => {
  const resources = listing.extraResources ?? [];
  assert.ok(
    resources.some((entry) => entry.from === "resources/code-index" && entry.to === "code-index"),
    "the code-index engine (modules, languages, grammars) is copied to resources/code-index",
  );
  for (const required of [
    "resources/code-index/src/index/indexer.mjs",
    "resources/code-index/src/tools.mjs",
    "resources/code-index/src/store/schema.sql",
    "resources/code-index/grammars/runtime/web-tree-sitter.mjs",
    "resources/code-index/grammars/wasm/tree-sitter-typescript.wasm",
    "resources/code-index/languages/typescript.mjs",
  ]) {
    assert.ok(readFileSync(new URL(`../${required}`, import.meta.url)).length > 0, `${required} is present in the source tree`);
  }
});
