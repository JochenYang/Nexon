/**
 * Decimal-carry versions + Keep a Changelog 1.1.0 helpers for Nexon's release pipeline.
 * Follows docs/development.md strictly:
 * - X.Y.Z, each segment one digit 0-9; incrementing past 9 carries left (1.0.9 -> 1.1.0,
 *   1.9.0 -> 2.0.0); 9.9.9 has no next version.
 * - Prerelease suffix follows SemVer 2.0.0 numbering (`-beta.1`, `-beta.2`, …), so its numeric
 *   identifiers may have multiple digits.
 * - Git tags carry the `v` prefix (`vX.Y.Z`), while the version itself does not.
 * - Changelog headings follow `## [X.Y.Z] - YYYY-MM-DD` (while still reading legacy `## [v1.0.0]`).
 */

export const SEMVER_REGEX =
  /^([0-9])\.([0-9])\.([0-9])(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const PRE_ID_REGEX = /^[0-9A-Za-z-]+$/;
const NUMERIC_ID_REGEX = /^(0|[1-9]\d*)$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export const BUMP_KINDS = new Set([
  "major",
  "minor",
  "patch",
  "premajor",
  "preminor",
  "prepatch",
  "prerelease",
]);

/** Parse a decimal-carry version string (must NOT carry a leading `v`). */
export function parseSemver(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  const match = SEMVER_REGEX.exec(trimmed);
  if (!match) return null;
  const pre = match[4] ? match[4].split(".") : [];
  const build = match[5] ? match[5].split(".") : [];
  return {
    raw: trimmed,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre,
    build,
  };
}

/** Validate a Git tag (`vX.Y.Z[-pre][+build]`) and return its version without `v`. */
export function versionFromTag(tag) {
  if (typeof tag !== "string") return null;
  const trimmed = tag.trim();
  const normalized = trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
  return parseSemver(normalized) ? normalized : null;
}

/**
 * Precedence comparison: numeric X.Y.Z first, then SemVer prerelease ordering
 * (build metadata ignored). Returns -1 if a < b, 0 if equal precedence, 1 if a > b.
 */
export function compareSemver(aInput, bInput) {
  const a = typeof aInput === "string" ? parseSemver(aInput) : aInput;
  const b = typeof bInput === "string" ? parseSemver(bInput) : bInput;
  if (!a || !b) {
    throw new Error(`Invalid version comparison: "${aInput}" vs "${bInput}"`);
  }
  for (const field of ["major", "minor", "patch"]) {
    if (a[field] !== b[field]) return a[field] > b[field] ? 1 : -1;
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;

  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i++) {
    const left = a.pre[i];
    const right = b.pre[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const leftNum = NUMERIC_ID_REGEX.test(left);
    const rightNum = NUMERIC_ID_REGEX.test(right);
    if (leftNum && rightNum) {
      const diff = Number(left) - Number(right);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (leftNum) {
      // Numeric identifiers always rank lower than non-numeric identifiers.
      return -1;
    } else if (rightNum) {
      return 1;
    } else if (left !== right) {
      // Compare non-numeric identifiers lexicographically in ASCII sort order.
      return left < right ? -1 : 1;
    }
  }
  return 0;
}

function validatePreId(preId) {
  const value = String(preId ?? "").trim();
  if (!value || !PRE_ID_REGEX.test(value)) {
    throw new Error(`Invalid prerelease identifier "${preId}": must match [0-9A-Za-z-]+`);
  }
  if (/^\d+$/.test(value) && !NUMERIC_ID_REGEX.test(value)) {
    throw new Error(`Invalid numeric prerelease identifier "${preId}": leading zeros are forbidden`);
  }
  return value;
}

function formatSemver(major, minor, patch, pre = []) {
  const core = `${major}.${minor}.${patch}`;
  return pre.length > 0 ? `${core}-${pre.join(".")}` : core;
}

/** Carry a segment over 9 into the one on its left; 9.9.9 cannot advance. */
function carryCore(major, minor, patch) {
  if (patch > 9) { patch = 0; minor += 1; }
  if (minor > 9) { minor = 0; major += 1; }
  if (major > 9) {
    throw new Error("Version space exhausted: each segment of X.Y.Z must be one digit 0-9 (max 9.9.9)");
  }
  return { major, minor, patch };
}

function nextPatchCore(cur) {
  return carryCore(cur.major, cur.minor, cur.patch + 1);
}

function nextMinorCore(cur) {
  return carryCore(cur.major, cur.minor + 1, 0);
}

function nextMajorCore(cur) {
  if (cur.major >= 9) {
    throw new Error("Version space exhausted: each segment of X.Y.Z must be one digit 0-9 (max 9.9.9)");
  }
  return { major: cur.major + 1, minor: 0, patch: 0 };
}

/**
 * Compute the next decimal-carry version from `current` using either:
 * - an explicit X.Y.Z[-prerelease][+build] string (single-digit core segments), or
 * - a bump kind (`major`, `minor`, `patch`, `premajor`, `preminor`, `prepatch`, `prerelease`).
 * A patch bump advances X.Y.Z as decimal digits (1.0.9 -> 1.1.0, 1.9.9 -> 2.0.0); a minor bump
 * advances Y and carries into X (1.9.0 -> 2.0.0); a major bump advances X.
 */
export function bumpSemver(current, target, opts = {}) {
  const cur = parseSemver(current);
  if (!cur) {
    throw new Error(`Current version "${current}" is not valid X.Y.Z with single digit 0-9 segments`);
  }
  const allowSame = Boolean(opts.allowSame);
  const defaultPre = opts.pre !== undefined ? validatePreId(opts.pre) : "beta";

  if (!BUMP_KINDS.has(target)) {
    if (typeof target === "string" && /^v/i.test(target.trim())) {
      throw new Error(`Version "${target}" must not include a "v" prefix (use "v" only for git tags)`);
    }
    const explicit = parseSemver(target);
    if (!explicit) {
      throw new Error(`Invalid target version "${target}": expected X.Y.Z[-prerelease][+build] with single digit 0-9 segments, or one of ${[...BUMP_KINDS].join("|")}`);
    }
    const cmp = compareSemver(explicit, cur);
    if (cmp < 0 || (cmp === 0 && !allowSame)) {
      throw new Error(`Target version ${explicit.raw} must be strictly greater than current ${cur.raw}`);
    }
    return explicit.raw;
  }

  let next;
  if (target === "major") {
    const graduate = cur.minor === 0 && cur.patch === 0 && cur.pre.length > 0;
    const core = graduate ? cur : nextMajorCore(cur);
    next = formatSemver(core.major, 0, 0);
  } else if (target === "minor") {
    const graduate = cur.patch === 0 && cur.pre.length > 0;
    const core = graduate ? cur : nextMinorCore(cur);
    next = formatSemver(core.major, core.minor, 0);
  } else if (target === "patch") {
    const graduate = cur.pre.length > 0;
    const core = graduate ? cur : nextPatchCore(cur);
    next = formatSemver(core.major, core.minor, core.patch);
  } else if (target === "premajor") {
    const core = nextMajorCore(cur);
    next = formatSemver(core.major, core.minor, core.patch, [defaultPre, "1"]);
  } else if (target === "preminor") {
    const core = nextMinorCore(cur);
    next = formatSemver(core.major, core.minor, core.patch, [defaultPre, "1"]);
  } else if (target === "prepatch") {
    const core = nextPatchCore(cur);
    next = formatSemver(core.major, core.minor, core.patch, [defaultPre, "1"]);
  } else {
    // target === "prerelease"
    if (cur.pre.length === 0) {
      const core = nextPatchCore(cur);
      next = formatSemver(core.major, core.minor, core.patch, [defaultPre, "1"]);
    } else if (opts.pre !== undefined && cur.pre[0] !== defaultPre) {
      const switched = formatSemver(cur.major, cur.minor, cur.patch, [defaultPre, "1"]);
      if (compareSemver(switched, cur) > 0) {
        next = switched;
      } else {
        const core = nextPatchCore(cur);
        next = formatSemver(core.major, core.minor, core.patch, [defaultPre, "1"]);
      }
    } else {
      const parts = [...cur.pre];
      let bumped = false;
      for (let i = parts.length - 1; i >= 0; i--) {
        if (NUMERIC_ID_REGEX.test(parts[i])) {
          parts[i] = String(Number(parts[i]) + 1);
          bumped = true;
          break;
        }
      }
      if (!bumped) parts.push("1");
      next = formatSemver(cur.major, cur.minor, cur.patch, parts);
    }
  }

  return next;
}

/**
 * Parse a Keep a Changelog version heading line:
 * Accepts both `## [1.1.0] - 2026-12-20` (canonical) and `## [v1.0.0] - 2026-12-18` (legacy).
 */
export function parseChangelogVersionHeader(line) {
  const m = /^##\s+\[(v?)([^\]\s]+)\](?:\s*-\s*(\d{4}-\d{2}-\d{2}))?(?:\s+(\[YANKED\]))?\s*$/i.exec(line.trim());
  if (!m) return null;
  const label = m[2];
  if (/^unreleased$/i.test(label)) return null;
  const parsed = parseSemver(label);
  if (!parsed) return null;
  return {
    rawLabel: `${m[1]}${label}`,
    hasVPrefix: Boolean(m[1]),
    version: parsed.raw,
    date: m[3] ?? null,
    yanked: Boolean(m[4]),
  };
}

function stripComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, "");
}

/** Extract the raw and non-comment body of `## [Unreleased]`. */
export function extractUnreleasedSection(markdown) {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+\[Unreleased\]\s*$/i.test(line.trim()));
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i]) || /^\[[^\]]+\]:\s+\S+/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const rawLines = lines.slice(start + 1, end);
  const cleaned = stripComments(rawLines.join("\n")).trim();
  return {
    headingIndex: start,
    endIndex: end,
    rawBody: rawLines.join("\n").trim(),
    cleanedBody: cleaned,
  };
}

/**
 * Infer X.Y.Z bump level (`major` / `minor` / `patch`) from `## [Unreleased]` content
 * following the Keep a Changelog groups and the decimal-carry version mapping.
 */
export function inferBumpFromChangelog(markdown) {
  const unreleased = extractUnreleasedSection(markdown);
  if (!unreleased || !unreleased.cleanedBody) return null;
  const text = unreleased.cleanedBody;
  const reasons = [];

  const hasBreakingMarker =
    /(?:^|\n)#{3,4}\s+.*(?:breaking|破坏性|不兼容)/im.test(text) ||
    /^\s*[-*]\s*(?:\*\*|`)?(?:BREAKING(?:\s+CHANGE)?|破坏性变更|不兼容变更)\b/im.test(text);
  const hasRemoved = /(?:^|\n)#{3,4}\s+Removed\b/im.test(text) || /^\s*[-*]\s*Removed\s*:/im.test(text);
  if (hasBreakingMarker) reasons.push("breaking change marker");
  if (hasRemoved) reasons.push("Removed");
  if (hasBreakingMarker || hasRemoved) {
    return { level: "major", reasons };
  }

  const minorGroups = [];
  for (const name of ["Added", "Changed", "Deprecated"]) {
    if (new RegExp(`(?:^|\\n)#{3,4}\\s+${name}\\b`, "im").test(text) || new RegExp(`^\\s*[-*]\\s*${name}\\s*:`, "im").test(text)) {
      minorGroups.push(name);
    }
  }
  if (minorGroups.length > 0) {
    return { level: "minor", reasons: minorGroups };
  }

  const patchGroups = [];
  for (const name of ["Fixed", "Security"]) {
    if (new RegExp(`(?:^|\\n)#{3,4}\\s+${name}\\b`, "im").test(text) || new RegExp(`^\\s*[-*]\\s*${name}\\s*:`, "im").test(text)) {
      patchGroups.push(name);
    }
  }
  if (patchGroups.length > 0) {
    return { level: "patch", reasons: patchGroups };
  }

  return { level: "patch", reasons: ["default fallback (unclassified unreleased entries)"] };
}

/** Locate a version section in `CHANGELOG.md` and return its bilingual subsections. */
export function findChangelogEntry(markdown, versionOrTag) {
  const targetVersion = versionFromTag(versionOrTag);
  if (!targetVersion) return null;
  const lines = markdown.split(/\r?\n/);
  let start = -1;
  let header = null;
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseChangelogVersionHeader(lines[i]);
    if (parsed && parsed.version === targetVersion) {
      start = i;
      header = parsed;
      break;
    }
  }
  if (start === -1 || !header) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i]) || /^\[[^\]]+\]:\s+\S+/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const blockLines = lines.slice(start + 1, end);
  const sliceSub = (title) => {
    const idx = blockLines.findIndex((line) => line.trim() === title);
    if (idx === -1) return null;
    const body = [];
    for (let i = idx + 1; i < blockLines.length; i++) {
      if (/^#{2,3}\s/.test(blockLines[i])) break;
      body.push(blockLines[i]);
    }
    const text = stripComments(body.join("\n")).trim();
    return text === "" ? null : text;
  };

  return {
    ...header,
    validDate: Boolean(header.date && ISO_DATE_REGEX.test(header.date)),
    zh: sliceSub("### 中文"),
    en: sliceSub("### English"),
    body: blockLines.join("\n").trim(),
  };
}

/**
 * Promote `## [Unreleased]` content into `## [<version>] - <date>` and refresh
 * Keep a Changelog reference links at the bottom of `CHANGELOG.md`.
 */
export function promoteUnreleasedChangelog(markdown, version, date, repoUrl = "https://github.com/JochenYang/Nexon") {
  if (!parseSemver(version)) {
    throw new Error(`Invalid version "${version}" for CHANGELOG promotion (expected X.Y.Z with single digit 0-9 segments)`);
  }
  if (!ISO_DATE_REGEX.test(date)) {
    throw new Error(`Invalid ISO date "${date}" (expected YYYY-MM-DD)`);
  }
  if (findChangelogEntry(markdown, version)) {
    throw new Error(`CHANGELOG.md already has an entry for ${version}`);
  }

  const unreleased = extractUnreleasedSection(markdown);
  if (!unreleased || !unreleased.cleanedBody) {
    return { updated: false, content: markdown, reason: "no [Unreleased] entries to promote" };
  }

  const lines = markdown.split(/\r?\n/);
  // Find the first existing version heading after Unreleased so we can build a compare link.
  let previousHeader = null;
  for (let i = unreleased.endIndex; i < lines.length; i++) {
    const parsed = parseChangelogVersionHeader(lines[i]);
    if (parsed) {
      previousHeader = parsed;
      break;
    }
  }

  // Strip footer reference links to re-append cleanly at the bottom.
  const refLineRegex = /^\[([^\]]+)\]:\s+\S+.*$/;
  const bodyLines = lines.slice(0, unreleased.headingIndex);
  const afterUnreleasedLines = [];
  const existingRefs = [];
  for (let i = unreleased.endIndex; i < lines.length; i++) {
    const line = lines[i];
    if (refLineRegex.test(line.trim())) {
      existingRefs.push(line.trim());
    } else {
      afterUnreleasedLines.push(line);
    }
  }

  // Trim trailing blank lines from existing content before emitting reference links.
  while (afterUnreleasedLines.length > 0 && afterUnreleasedLines[afterUnreleasedLines.length - 1].trim() === "") {
    afterUnreleasedLines.pop();
  }

  const nextTag = `v${version}`;
  const prevTag = previousHeader ? `v${previousHeader.version}` : null;
  const newVersionLink = prevTag
    ? `[${version}]: ${repoUrl}/compare/${prevTag}...${nextTag}`
    : `[${version}]: ${repoUrl}/releases/tag/${nextTag}`;
  const unreleasedLink = `[Unreleased]: ${repoUrl}/compare/${nextTag}...HEAD`;

  const keptRefs = existingRefs.filter((line) => !line.startsWith("[Unreleased]:") && !line.startsWith(`[${version}]:`));
  const allRefs = [unreleasedLink, newVersionLink, ...keptRefs];

  const out = [
    ...bodyLines,
    "## [Unreleased]",
    "",
    `## [${version}] - ${date}`,
    "",
    unreleased.cleanedBody,
    "",
    ...afterUnreleasedLines,
    "",
    ...allRefs,
    "",
  ];

  // Collapse runs of more than two blank lines inside the body.
  const normalized = out.join("\n").replace(/\n{3,}/g, "\n\n");
  return { updated: true, content: normalized, reason: `promoted [Unreleased] -> [${version}] - ${date}` };
}
