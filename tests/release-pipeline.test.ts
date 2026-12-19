import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

/**
 * Release-chain invariants that have broken a release before. Each assertion names the failure it
 * prevents, so a future change to the workflow or builder config trips a test instead of a release.
 */
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const { matchesExeProductVersion } = require("../scripts/release-check.cjs") as {
  matchesExeProductVersion: (exeVersion: string, pkgVersion: string) => boolean;
};

const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const yaml = (file: string) => parse(read(file)) as Record<string, any>;
const stepsText = (job: any): string =>
  (job.steps as Array<{ run?: string; name?: string }>).map((step) => `${step.name ?? ""}\n${step.run ?? ""}`).join("\n");

test("release-check: exe ProductVersion formats match package.json", () => {
  // electron-builder writes Windows ProductVersion as 4 parts (1.0.1.0) and drops prerelease
  // suffixes (1.1.0-beta.1 -> 1.1.0.0); the v1.0.1 release failed because only 1.0.1 passed.
  assert.equal(matchesExeProductVersion("1.0.1.0", "1.0.1"), true);
  assert.equal(matchesExeProductVersion("1.0.1", "1.0.1"), true);
  assert.equal(matchesExeProductVersion("1.1.0.0", "1.1.0-beta.1"), true);
  assert.equal(matchesExeProductVersion("10.0.1.0", "10.0.1"), true);
  assert.equal(matchesExeProductVersion("1.0.2.0", "1.0.1"), false);
  assert.equal(matchesExeProductVersion("1.0.1.0", "1.0.10"), false);
  assert.equal(matchesExeProductVersion("1.0.1.0", "1.0"), false);
  assert.equal(matchesExeProductVersion("", "1.0.1"), false);
  assert.equal(matchesExeProductVersion("1.0.1.0", ""), false);
});

test("release pipeline: workflow keeps the fixes that unblocked earlier releases", () => {
  const workflow = yaml(".github/workflows/release.yml");
  const jobs = workflow.jobs as Record<string, any>;

  assert.match(stepsText(jobs.prepare), /bump-version\.mjs --check/, "prepare must verify tag, manifests and CHANGELOG");
  assert.match(stepsText(jobs.prepare), /gen-release-notes\.mjs/, "prepare must generate the bilingual release notes");
  assert.match(stepsText(jobs.windows), /scripts\/release-check\.cjs/, "Windows must run the package check");
  assert.match(stepsText(jobs.linux), /npm run rebuild:electron/, "Linux must rebuild node-pty for Electron's ABI");
  assert.equal(jobs.macos["runs-on"], "macos-15-intel", "macOS must use the Intel runner to avoid the arm64 queue");
  assert.equal(jobs.checksums.env.GH_REPO, "${{ github.repository }}", "checksums has no checkout and needs GH_REPO");
  assert.deepEqual(jobs.checksums.needs, ["windows", "macos", "linux"]);
  assert.match(stepsText(jobs.checksums), /gh release upload .*SHA256SUMS/, "checksums must upload one combined SHA256SUMS");
  for (const name of ["windows", "macos", "linux"]) {
    assert.match(stepsText(jobs[name]), /gh release upload/, `${name} must upload its assets to the draft`);
  }
});

test("release pipeline: the mirror workflow uploads through the ModelScope SDK script", () => {
  const workflow = yaml(".github/workflows/publish-mirror.yml");
  const mirror = (workflow.jobs as Record<string, any>).mirror;
  const script = stepsText(mirror);
  assert.match(script, /\.github\/scripts\/mirror_release\.py/, "mirror must call the SDK script");
  assert.doesNotMatch(script, /modelscope upload/, "the modelscope CLI has no upload subcommand");
  assert.ok(workflow.on?.release?.types?.includes("published"), "mirror must hook release: published");

  const python = read(".github/scripts/mirror_release.py");
  assert.match(python, /HubApi\.upload_file|api\.upload_file/, "mirror must upload files with HubApi.upload_file");
  assert.ok(
    python.indexOf("upload(api, args.repo, assets") < python.indexOf("upload(api, args.repo, feeds"),
    "assets must be uploaded before the feed yml",
  );
});

test("release pipeline: electron-builder config keeps maintainer and mirror feed", () => {
  const config = yaml("electron-builder.yml");
  assert.ok(String(config.linux.maintainer ?? "").length > 0, "deb target needs a maintainer");
  assert.equal(config.publish.provider, "generic");
  assert.equal(config.publish.url, "https://modelscope.cn/models/jochenYang/Nexon/resolve/master");
  assert.match(String(config.artifactName), /\$\{productName\}-\$\{version\}-\$\{os\}-\$\{arch\}/);
});

test("update feed: ModelScope first with GitHub fallback and downgrades refused", () => {
  const flow = read("desktop/update-flow.js");
  const main = read("desktop/app-main.js");
  assert.match(flow, /MIRROR_UPDATE_BASE = "https:\/\/modelscope\.cn\/models\/jochenYang\/Nexon\/resolve\/master"/);
  assert.match(flow, /DEFAULT_UPDATE_BASES = \[MIRROR_UPDATE_BASE, GITHUB_UPDATE_BASE\]/);
  assert.match(main, /feedCandidates\(override\)/);
  assert.match(main, /updater\.channel = channel;\s*updater\.allowDowngrade = false;/, "setting the channel must not leave downgrades allowed");
  assert.match(main, /result\?\.isUpdateAvailable && version/, "the check must use isUpdateAvailable, not just a feed version");
  assert.match(main, /for \(const base of feed\.bases\)/, "checks must fall back across feed bases");
  assert.match(main, /function checkForUpdate\(\) \{\s*if \(!updater\)/, "dev builds must guard checkForUpdate without throwing");
  assert.match(main, /app\.isQuitting = true;\s*updater\.quitAndInstall\(\)/, "install-update must bypass close confirmation and tray hiding");
});

test("service version comes from package.json, not a hardcoded string", () => {
  const server = read("src/server.ts");
  assert.doesNotMatch(server, /export const VERSION = "[0-9]/, "VERSION must not be hardcoded");
  assert.match(server, /function readPackageVersion\(\)/);
  assert.match(server, /export const VERSION = readPackageVersion\(\)/);
});
