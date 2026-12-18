// Set the release version in every package manifest at once.
// Usage: node scripts/bump-version.mjs 1.0.1
//
// `package.json` is the single source of truth: the service reads its `version` (src/server.ts),
// electron-builder names the artifacts and update feed from it, and the release workflow refuses a
// tag that does not match it. The desktop and renderer manifests are kept in step so a grep for the
// old version finds nothing left behind.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const manifests = ["package.json", "desktop/package.json", "desktop/renderer/package.json"];
const version = process.argv[2];

if (!version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error("usage: node scripts/bump-version.mjs <major.minor.patch[-prerelease]>");
  process.exit(1);
}

for (const manifest of manifests) {
  const file = path.join(root, manifest);
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  if (parsed.version === version) {
    console.log(`${manifest}: already ${version}`);
    continue;
  }
  parsed.version = version;
  writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  console.log(`${manifest}: ${version}`);
}
