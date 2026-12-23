/**
 * Manage Nexon release versions across all package manifests and CHANGELOG.md
 * using decimal-carry versions (X.Y.Z, one digit 0-9 per segment) and Keep a Changelog 1.1.0.
 *
 * Usage:
 *   node scripts/bump-version.mjs <patch|minor|major|prepatch|preminor|premajor|prerelease|auto|X.Y.Z[-pre]> [options]
 *   node scripts/bump-version.mjs --check [vX.Y.Z]
 *
 * Options:
 *   --pre <id>       Pre-release identifier for pre* bumps (default: beta)
 *   --date <YYYY-MM-DD> Release date for promoted CHANGELOG entry (default: local today)
 *   --dry-run        Print the planned changes without modifying files
 *   --no-changelog   Skip promoting CHANGELOG.md [Unreleased] entries
 *   --check [tag]    Verify all manifests match, version segments are single digits, and optional tag/CHANGELOG match
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  bumpSemver,
  findChangelogEntry,
  inferBumpFromChangelog,
  parseSemver,
  promoteUnreleasedChangelog,
  versionFromTag,
} from "./semver.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const manifests = ["package.json", "desktop/package.json", "desktop/renderer/package.json"];
const changelogPath = path.join(root, "CHANGELOG.md");

function todayIso() {
  const now = new Date();
  const y = String(now.getFullYear());
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function readManifests() {
  return manifests.map((rel) => {
    const file = path.join(root, rel);
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return { rel, file, parsed };
  });
}

function printUsage() {
  console.error(
    [
      "usage:",
      "  node scripts/bump-version.mjs <patch|minor|major|prepatch|preminor|premajor|prerelease|auto|X.Y.Z[-pre]> [--pre beta] [--date YYYY-MM-DD] [--dry-run] [--no-changelog]",
      "  node scripts/bump-version.mjs --check [vX.Y.Z]",
    ].join("\n"),
  );
}

function parseCli(argv) {
  let target = null;
  let pre;
  let date = todayIso();
  let dryRun = false;
  let noChangelog = false;
  let check = false;
  let checkTag = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--no-changelog") {
      noChangelog = true;
    } else if (arg === "--check") {
      check = true;
      if (argv[i + 1] && !argv[i + 1].startsWith("--")) {
        checkTag = argv[++i];
      }
    } else if (arg === "--pre") {
      pre = argv[++i];
      if (!pre) throw new Error("--pre requires an identifier (e.g. --pre beta)");
    } else if (arg === "--date") {
      date = argv[++i] ?? "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("--date must use YYYY-MM-DD format");
    } else if (arg === "-h" || arg === "--help") {
      printUsage();
      process.exit(0);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!target) {
      target = arg;
    } else {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
  }
  return { target, pre, date, dryRun, noChangelog, check, checkTag };
}

function runCheck(checkTag) {
  const rows = readManifests();
  const baseVersion = rows[0]?.parsed?.version;
  if (typeof baseVersion !== "string" || !parseSemver(baseVersion)) {
    throw new Error(`${rows[0].rel}: version "${baseVersion}" is not valid X.Y.Z with single digit 0-9 segments`);
  }
  for (const row of rows) {
    if (row.parsed.version !== baseVersion) {
      throw new Error(`Version mismatch: ${row.rel} has "${row.parsed.version}", expected "${baseVersion}" (from package.json)`);
    }
  }

  if (checkTag) {
    const tagVersion = versionFromTag(checkTag);
    if (!tagVersion) {
      throw new Error(`Tag "${checkTag}" does not carry a valid X.Y.Z version with single digit 0-9 segments`);
    }
    if (!checkTag.startsWith("v")) {
      throw new Error(`Release tag "${checkTag}" must start with "v" (e.g. v${baseVersion})`);
    }
    if (tagVersion !== baseVersion) {
      throw new Error(`Tag ${checkTag} does not match package.json version v${baseVersion}`);
    }
    if (!existsSync(changelogPath)) {
      throw new Error("CHANGELOG.md is missing");
    }
    const changelog = readFileSync(changelogPath, "utf8");
    const entry = findChangelogEntry(changelog, checkTag);
    if (!entry) {
      throw new Error(`CHANGELOG.md has no entry for ${checkTag} (expected "## [${baseVersion}] - YYYY-MM-DD")`);
    }
    if (entry.yanked) {
      throw new Error(`CHANGELOG.md marks ${entry.rawLabel} as [YANKED]; a yanked version must not be shipped`);
    }
    if (!entry.validDate) {
      throw new Error(`CHANGELOG.md entry [${entry.rawLabel}] must include an ISO date (- YYYY-MM-DD)`);
    }
    if (!entry.zh || !entry.en) {
      throw new Error(`CHANGELOG.md entry [${entry.rawLabel}] must include non-empty "### 中文" and "### English" sections`);
    }
    console.log(`check OK: ${baseVersion} matches ${checkTag}, all ${rows.length} manifests, and CHANGELOG.md`);
    return;
  }

  console.log(`check OK: all ${rows.length} manifests are at ${baseVersion}`);
}

try {
  const args = parseCli(process.argv.slice(2));
  if (args.check) {
    runCheck(args.checkTag);
    process.exit(0);
  }
  if (!args.target) {
    printUsage();
    process.exit(1);
  }

  const rows = readManifests();
  const current = rows[0]?.parsed?.version;
  if (typeof current !== "string" || !parseSemver(current)) {
    throw new Error(`package.json version "${current}" is not valid X.Y.Z with single digit 0-9 segments`);
  }

  let effectiveTarget = args.target;
  let inferredNote = "";
  const changelogExists = existsSync(changelogPath);
  const changelogRaw = changelogExists ? readFileSync(changelogPath, "utf8") : "";

  if (effectiveTarget === "auto") {
    const inferred = inferBumpFromChangelog(changelogRaw);
    if (!inferred) {
      throw new Error("Cannot infer bump for 'auto': CHANGELOG.md has no non-empty ## [Unreleased] entries");
    }
    effectiveTarget = inferred.level;
    inferredNote = ` (inferred "${effectiveTarget}" from CHANGELOG [Unreleased]: ${inferred.reasons.join(", ")})`;
  }

  const nextVersion = bumpSemver(current, effectiveTarget, { pre: args.pre });
  const prefix = args.dryRun ? "[dry-run] " : "";
  console.log(`${prefix}version: ${current} -> ${nextVersion}${inferredNote}`);

  for (const row of rows) {
    if (row.parsed.version === nextVersion) {
      console.log(`${prefix}${row.rel}: already ${nextVersion}`);
      continue;
    }
    if (!args.dryRun) {
      row.parsed.version = nextVersion;
      writeFileSync(row.file, `${JSON.stringify(row.parsed, null, 2)}\n`, "utf8");
    }
    console.log(`${prefix}${row.rel}: ${nextVersion}`);
  }

  if (!args.noChangelog && changelogExists) {
    if (findChangelogEntry(changelogRaw, nextVersion)) {
      console.log(`${prefix}CHANGELOG.md: entry for ${nextVersion} already exists`);
    } else {
      const promoted = promoteUnreleasedChangelog(changelogRaw, nextVersion, args.date);
      if (promoted.updated) {
        if (!args.dryRun) writeFileSync(changelogPath, promoted.content, "utf8");
        console.log(`${prefix}CHANGELOG.md: ${promoted.reason}`);
      } else {
        console.log(`${prefix}CHANGELOG.md: ${promoted.reason} (fill "## [${nextVersion}] - ${args.date}" before tagging v${nextVersion})`);
      }
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
