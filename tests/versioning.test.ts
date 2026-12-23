import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  bumpSemver,
  compareSemver,
  findChangelogEntry,
  inferBumpFromChangelog,
  parseChangelogVersionHeader,
  parseSemver,
  promoteUnreleasedChangelog,
  versionFromTag,
} from "../scripts/semver.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test("versioning: single-digit X.Y.Z parsing rejects multi-digit segments and v prefix", () => {
  assert.ok(parseSemver("1.0.0"));
  assert.ok(parseSemver("9.9.9-beta.1+build.42"));
  assert.ok(parseSemver("1.0.0-x.7.z.92"));
  assert.equal(parseSemver("v1.0.0"), null, "v prefix is for tags, not the version");
  assert.equal(parseSemver("1.10.0"), null, "each segment must be one digit 0-9");
  assert.equal(parseSemver("1.0.10"), null, "patch must be one digit 0-9");
  assert.equal(parseSemver("10.0.0"), null, "major must be one digit 0-9");
  assert.equal(parseSemver("01.0.0"), null, "leading zero in major forbidden");
  assert.equal(parseSemver("1.02.0"), null, "leading zero in minor forbidden");
  assert.equal(parseSemver("1.0.03"), null, "leading zero in patch forbidden");
  assert.equal(parseSemver("1.0.0-01"), null, "leading zero in numeric prerelease forbidden");
  assert.equal(parseSemver("1.0"), null, "missing patch forbidden");

  assert.equal(versionFromTag("v1.1.0-beta.1"), "1.1.0-beta.1");
  assert.equal(versionFromTag("v1.10.0"), null, "multi-digit segments are not valid");
  assert.equal(versionFromTag("v01.1.0"), null);
});

test("versioning: precedence orders single-digit versions and prereleases", () => {
  const ordered = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
    "1.8.9",
    "1.9.0",
    "1.9.1",
    "1.9.9",
    "2.0.0",
    "2.1.0",
    "2.1.1",
    "9.9.9",
  ];
  for (let i = 0; i < ordered.length - 1; i++) {
    assert.equal(
      compareSemver(ordered[i], ordered[i + 1]),
      -1,
      `expected ${ordered[i]} < ${ordered[i + 1]}`,
    );
    assert.equal(compareSemver(ordered[i + 1], ordered[i]), 1);
  }
  assert.equal(compareSemver("1.0.0-beta+exp.1", "1.0.0-beta+exp.2"), 0, "build metadata ignored");
});

test("versioning: decimal-carry bumps roll 9 to 0 and carry left", () => {
  assert.equal(bumpSemver("1.0.0", "patch"), "1.0.1");
  assert.equal(bumpSemver("1.0.9", "patch"), "1.1.0");
  assert.equal(bumpSemver("1.8.9", "patch"), "1.9.0");
  assert.equal(bumpSemver("1.9.9", "patch"), "2.0.0");
  assert.equal(bumpSemver("1.2.9", "minor"), "1.3.0");
  assert.equal(bumpSemver("1.9.0", "minor"), "2.0.0");
  assert.equal(bumpSemver("1.9.9", "minor"), "2.0.0");
  assert.equal(bumpSemver("1.2.9", "major"), "2.0.0");
  assert.equal(bumpSemver("2.0.0", "major"), "3.0.0");
  assert.throws(() => bumpSemver("9.9.9", "patch"), /Version space exhausted/);
  assert.throws(() => bumpSemver("9.0.0", "major"), /Version space exhausted/);

  assert.equal(bumpSemver("1.9.0", "preminor", { pre: "beta" }), "2.0.0-beta.1");
  assert.equal(bumpSemver("1.0.0", "preminor", { pre: "beta" }), "1.1.0-beta.1");
  assert.equal(bumpSemver("1.0.9", "prepatch", { pre: "beta" }), "1.1.0-beta.1");
  assert.equal(bumpSemver("1.1.0-beta.1", "prerelease", { pre: "beta" }), "1.1.0-beta.2");
  assert.equal(bumpSemver("1.1.0-beta.2", "minor"), "1.1.0");
  assert.equal(bumpSemver("1.1.0-alpha.2", "prerelease", { pre: "beta" }), "1.1.0-beta.1");
  assert.equal(bumpSemver("1.1.0-beta.2", "prerelease", { pre: "alpha" }), "1.1.1-alpha.1");

  assert.equal(bumpSemver("1.0.0", "1.2.3-rc.1"), "1.2.3-rc.1");
  assert.throws(() => bumpSemver("1.2.0", "1.1.9"), /strictly greater/);
  assert.throws(() => bumpSemver("1.2.0", "1.10.0"), /Invalid target version/);
  assert.throws(() => bumpSemver("1.2.0", "v1.3.0"), /must not include a "v" prefix/);
});

test("changelog: infers bump level and promotes [Unreleased] to Keep a Changelog section", () => {
  const mkDoc = (body) => [
    "# Changelog",
    "",
    "## [Unreleased]",
    "",
    body,
    "",
    "## [v1.0.0] - 2026-12-18",
    "",
    "### 中文",
    "",
    "- 初始版本。",
    "",
    "### English",
    "",
    "- Initial release.",
    "",
    "[Unreleased]: https://github.com/JochenYang/Nexon/compare/v1.0.0...HEAD",
    "[v1.0.0]: https://github.com/JochenYang/Nexon/releases/tag/v1.0.0",
    "",
  ].join("\n");

  const fixedDoc = mkDoc("### 中文\n\n#### Fixed\n- 修复滚动。\n\n### English\n\n#### Fixed\n- Fix scrolling.");
  assert.equal(inferBumpFromChangelog(fixedDoc)?.level, "patch");

  const addedDoc = mkDoc("### 中文\n\n#### Added\n- 新增命令行。\n\n### English\n\n#### Added\n- Add CLI.");
  assert.equal(inferBumpFromChangelog(addedDoc)?.level, "minor");

  const breakingDoc = mkDoc("### 中文\n\n#### Removed\n- 移除旧接口。\n\n### English\n\n#### Removed\n- Remove legacy endpoint.");
  assert.equal(inferBumpFromChangelog(breakingDoc)?.level, "major");

  const promoted = promoteUnreleasedChangelog(addedDoc, "1.1.0", "2026-12-20");
  assert.equal(promoted.updated, true);
  assert.match(promoted.content, /## \[1\.1\.0\] - 2026-12-20/);
  assert.match(promoted.content, /\[Unreleased\]: https:\/\/github\.com\/JochenYang\/Nexon\/compare\/v1\.1\.0\.\.\.HEAD/);
  assert.match(promoted.content, /\[1\.1\.0\]: https:\/\/github\.com\/JochenYang\/Nexon\/compare\/v1\.0\.0\.\.\.v1\.1\.0/);

  const foundNew = findChangelogEntry(promoted.content, "v1.1.0");
  assert.ok(foundNew);
  assert.equal(foundNew.validDate, true);
  assert.match(foundNew.zh ?? "", /新增命令行/);
  assert.match(foundNew.en ?? "", /Add CLI/);

  const foundLegacy = findChangelogEntry(promoted.content, "v1.0.0");
  assert.ok(foundLegacy);
  assert.equal(foundLegacy.hasVPrefix, true);
  assert.equal(foundLegacy.version, "1.0.0");

  const yanked = parseChangelogVersionHeader("## [1.0.1] - 2026-12-19 [YANKED]");
  assert.ok(yanked?.yanked);
  assert.throws(() => promoteUnreleasedChangelog(addedDoc, "1.10.0", "2026-12-20"), /Invalid version/);
});

test("release scripts: version:check passes against current repo manifests and tag", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version: string };
  const tag = `v${pkg.version}`;
  const out = execFileSync(process.execPath, [path.join(root, "scripts", "bump-version.mjs"), "--check", tag], {
    cwd: root,
    encoding: "utf8",
  });
  assert.ok(out.includes(`check OK: ${pkg.version} matches ${tag}`), out);
});
