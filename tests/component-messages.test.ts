import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { DICTIONARIES, LOCALES } from "../desktop/renderer/src/i18n";

/**
 * The shared components carry their words as English defaults and take a translation per
 * namespace from the dictionaries. A namespace a component asks for that no language has stays
 * English on screen — a "Close modal" tooltip in the middle of a Chinese page. This finds every
 * component the app draws without passing words of its own, and holds its namespace to the rule
 * that every language carries every one of its keys.
 */
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "desktop", "renderer", "src");

interface Source {
  /** Path relative to the renderer's `src`, with forward slashes. */
  file: string;
  text: string;
}

function readSources(dir: string, prefix = ""): Source[] {
  const out: Source[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...readSources(path.join(dir, entry.name), rel));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push({ file: rel, text: fs.readFileSync(path.join(dir, entry.name), "utf8") });
  }
  return out;
}

const sources = readSources(ROOT);

/** One shared component: the file, the namespace it asks for, and the English keys of its defaults. */
interface Shared {
  file: string;
  namespace: string;
  keys: string[];
  /** The components the file exports, by function name. */
  components: string[];
}

function sharedComponents(): Shared[] {
  // Every `const name = { … };` object in the tree, by name: a component's English defaults may
  // sit in the component's own file or in a `messages` file beside it.
  const defaults = new Map<string, string[]>();
  for (const source of sources) {
    const lines = source.text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const open = lines[index].match(/^(?:export )?const (\w+)(?:: [^=]+)? = \{$/);
      if (!open) continue;
      const keys: string[] = [];
      for (let at = index + 1; at < lines.length && !/^\};/.test(lines[at]); at += 1) {
        const key = lines[at].match(/^\s+(\w+): /);
        if (key) keys.push(key[1]);
      }
      defaults.set(open[1], keys);
    }
  }
  const rows: Shared[] = [];
  for (const source of sources) {
    for (const call of source.text.matchAll(/useMessages(?:<[^>]*>)?\(\s*"(\w+)",\s*(\w+)/g)) {
      const components = [...source.text.matchAll(/export function (\w+)/g)].map((match) => match[1]);
      rows.push({ file: source.file, namespace: call[1], keys: defaults.get(call[2]) ?? [], components });
    }
  }
  return rows;
}

/** The literal an import statement names a module by, as a path relative to `src`. */
function resolvesTo(from: string, specifier: string): string | null {
  if (specifier.startsWith("@/")) return specifier.slice(2);
  if (specifier.startsWith(".")) return path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier)).replace(/\.js$/, "");
  return null;
}

function importedBy(target: string): Source[] {
  const withoutExt = target.replace(/\.(ts|tsx)$/, "");
  const base = path.posix.basename(withoutExt);
  return sources.filter((source) => {
    if (source.file === target) return false;
    for (const match of source.text.matchAll(/from\s+"([^"]+)"/g)) {
      const resolved = resolvesTo(source.file, match[1]);
      if (resolved === null) continue;
      if (resolved === withoutExt || resolved === `${withoutExt}/index` || resolved === path.posix.dirname(withoutExt) && base === "index") return true;
    }
    return false;
  });
}

test("shared components: a component the app draws without words of its own is translated in every language", () => {
  const shared = sharedComponents();
  assert.ok(shared.length > 20, "the walk found the shared components");
  // A shared component reaches the screen through other shared components too: follow the imports
  // from the files that are not shared, and keep what they lead to.
  const reached = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of shared) {
      if (reached.has(row.file)) continue;
      const importers = importedBy(row.file);
      const fromApp = importers.some((source) => !shared.some((other) => other.file === source.file));
      const fromShared = importers.some((source) => reached.has(source.file));
      if (fromApp || fromShared) {
        reached.add(row.file);
        grew = true;
      }
    }
  }

  const bare: Shared[] = [];
  for (const row of shared) {
    if (!reached.has(row.file)) continue;
    assert.ok(row.keys.length > 0, `${row.file}: the English defaults of "${row.namespace}" were not found`);
    const drawnWithoutWords = sources.some((source) => {
      if (source.file === row.file) return false;
      for (const component of row.components) {
        for (const usage of source.text.matchAll(new RegExp(`<${component}\\b([^<>]*)>`, "gs"))) {
          if (!/\blabels=/.test(usage[1])) return true;
        }
      }
      return false;
    });
    if (drawnWithoutWords) bare.push(row);
  }
  assert.ok(bare.length >= 5, "the walk found components drawn without their own words");
  if (process.env.VERBOSE_SHARED_WORDS) console.log(bare.map((row) => `${row.file}: ${row.namespace} (${row.keys.length})`).join("\n"));

  for (const row of bare) {
    for (const locale of LOCALES) {
      const given = DICTIONARIES[locale][row.namespace];
      assert.ok(given, `${locale} has no "${row.namespace}" words: ${row.file} falls back to English`);
      for (const key of row.keys) {
        const text = String((given as Record<string, string>)[key] ?? "");
        assert.ok(text.trim() !== "", `${locale}.${row.namespace}.${key} is missing or empty (${row.file})`);
        assert.deepEqual(
          [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort(),
          [...String(DICTIONARIES.en[row.namespace]?.[key] ?? "").matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort(),
          `${locale}.${row.namespace}.${key} uses other placeholders than English`,
        );
      }
    }
  }
});
