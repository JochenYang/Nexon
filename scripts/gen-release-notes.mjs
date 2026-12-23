// Generate bilingual (zh/en) release notes for a version from CHANGELOG.md, in the
// <details>/<summary> structure GitHub's renderer supports (JS/CSS tab toggles are stripped
// by sanitization). Writes release-notes.md, then publish with:
//   gh release edit <tag> --repo JochenYang/Nexon --draft=false --notes-file release-notes.md
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findChangelogEntry, versionFromTag } from "./semver.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const changelogPath = path.join(root, "CHANGELOG.md");
const outPath = path.join(process.cwd(), "release-notes.md");

const versionArg = process.argv[2];
if (!versionArg) {
  console.error("usage: node scripts/gen-release-notes.mjs <version>   e.g. v1.0.0 or 1.1.0");
  process.exit(1);
}

const semver = versionFromTag(versionArg);
if (!semver) {
  console.error(`invalid version "${versionArg}": expected X.Y.Z[-prerelease] with single digit 0-9 segments (optional v prefix)`);
  process.exit(1);
}
const tag = `v${semver}`;

const src = await readFile(changelogPath, "utf8");
const entry = findChangelogEntry(src, tag);
if (!entry) {
  console.error(`CHANGELOG.md has no entry for ${semver} or ${tag}`);
  process.exit(1);
}
if (entry.yanked) {
  console.error(`CHANGELOG.md marks [${entry.rawLabel}] as [YANKED]`);
  process.exit(1);
}
if (!entry.validDate) {
  console.error(`entry [${entry.rawLabel}] is missing a valid YYYY-MM-DD release date`);
  process.exit(1);
}
if (!entry.zh) {
  console.error(`entry [${entry.rawLabel}] is missing a non-empty "### 中文" section`);
  process.exit(1);
}
if (!entry.en) {
  console.error(`entry [${entry.rawLabel}] is missing a non-empty "### English" section`);
  process.exit(1);
}

const notes = `## 🚀 Nexon ${tag} 更新说明 / Release Notes

<details open><summary>🇨🇳 中文</summary>

${entry.zh}

</details>

<details><summary>🇬🇧 English</summary>

${entry.en}

</details>

---
安装包见下方 Release 附件（Windows / macOS / Linux），校验文件见 \`SHA256SUMS\`。
Installers for Windows / macOS / Linux and \`SHA256SUMS\` are attached below.
`;

await writeFile(outPath, notes, "utf8");
console.log(`release notes for ${tag} written -> ${outPath}`);
console.log(`publish: gh release edit ${tag} --repo JochenYang/Nexon --draft=false --notes-file ${outPath}`);
