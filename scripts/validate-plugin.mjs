#!/usr/bin/env node
/**
 * Zero-dependency validator for Nexon plugin manifests and plugin folders.
 *
 * Usage:
 *   node scripts/validate-plugin.mjs <plugin-dir | plugin.json> [--json] [--digest <sha256-tree-v1:...>]
 *
 * Exit codes:
 *   0  valid manifest and folder (warnings do not fail)
 *   1  validation failed (manifest, tree metadata, or digest mismatch)
 *   2  usage or input error (bad arguments, missing path, unreadable target)
 *
 * The rules here mirror validateManifest in src/plugins.ts and the sha256-tree-v1 algorithm in
 * src/plugin-digest.ts. tests/plugin-schema.test.ts checks both against the TypeScript runtime so
 * they cannot drift silently; keep the constants and checks below in sync when one side changes.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const PLUGIN_LIMITS = Object.freeze({
  maxFiles: 5_000,
  maxFileBytes: 5 * 1024 * 1024,
  maxTotalBytes: 50 * 1024 * 1024,
  maxManifestBytes: 1 * 1024 * 1024,
});

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_VERSION_CHARS = 64;
const MAX_DESCRIPTION_CHARS = 500;
const MAX_PATH_ENTRIES = 32;
const MAX_PATH_CHARS = 200;
const MAX_CAPABILITIES = 16;
const MAX_RUNTIME_PERMISSIONS = 16;
const MAX_CAPABILITY_CHARS = 64;
const MAX_INTERFACE_TEXT = 4000;
const MAX_INTERFACE_SHORT = 240;
const MAX_INTERFACE_IMAGE = 1000;
const MAX_INTERFACE_CAPABILITIES = 24;
const MAX_INTERFACE_CAPABILITY_CHARS = 120;
const PLUGIN_CAPABILITIES = ["mcp", "skills", "commands", "hooks", "agents", "runtime"];
const PLUGIN_RUNTIME_PERMISSIONS = ["tools:register", "events:read", "config:read"];
const RUNTIME_SECRET_KEY_RE = /(?:api_?key|secret|token|password|credential|private_?key)/i;
const RUNTIME_CONFIG_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const KNOWN_FIELDS = new Set([
  "name",
  "version",
  "description",
  "interface",
  "capabilities",
  "mcpServers",
  "skills",
  "commands",
  "hooks",
  "agents",
  "runtime",
  "$schema",
]);
const KNOWN_INTERFACE_FIELDS = new Set([
  "displayName",
  "shortDescription",
  "description",
  "category",
  "capabilities",
  "defaultPrompt",
  "composerIcon",
  "logo",
  "brandColor",
  "developerName",
]);

const TREE_DIGEST_PREFIX = "sha256-tree-v1:";
const TREE_DIGEST_DOMAIN = "sha256-tree-v1\n";
const TREE_DIGEST_RE = /^sha256-tree-v1:[0-9a-f]{64}$/;

const USAGE = `Usage: node scripts/validate-plugin.mjs <plugin-dir | plugin.json> [options]

Options:
  --json                 Print one JSON result object to stdout
  --digest <value>       Require the folder digest to equal sha256-tree-v1:<64 lowercase hex>
  --help, -h             Show this help

Exit codes:
  0  valid manifest and folder (warnings do not fail)
  1  validation failed (manifest, tree metadata, or digest mismatch)
  2  usage or input error (bad arguments, missing or unreadable path)

Checks:
  - plugin.json fields, types, bounds and relative-path rules (same rules as the host)
  - folder entries are regular files/folders only (no symlink/junction, within limits)
  - unknown manifest fields are reported as warnings; the host ignores them for compatibility
  - the folder digest uses sha256-tree-v1 (sorted normalized UTF-8 paths, length-prefixed bytes)
`;

class UsageError extends Error {}

function diagnostic(severity, source, fieldPath, message) {
  return { severity, source, path: fieldPath, message };
}

function manifestError(fieldPath, message) {
  return diagnostic("error", "manifest", fieldPath, message);
}

function manifestWarning(fieldPath, message) {
  return diagnostic("warning", "manifest", fieldPath, message);
}

function renderDiagnostic(item) {
  if (item.source === "manifest") {
    const where = item.path === "" ? "plugin.json" : `plugin.json: ${JSON.stringify(item.path)}`;
    return `${item.severity}: ${where} ${item.message}`;
  }
  if (item.source === "tree") {
    return `${item.severity}: tree: ${JSON.stringify(item.path)} ${item.message}`;
  }
  return `${item.severity}: ${item.message}`;
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRelativeInside(value) {
  if (value.includes("\0")) return false;
  if (value.startsWith("/") || value.startsWith("\\")) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  if (path.isAbsolute(value)) return false;
  return !value.split(/[\\/]+/).some((segment) => segment === "..");
}

function validateInterface(raw, diagnostics) {
  if (!isRecord(raw)) {
    diagnostics.push(manifestError("interface", "must be an object"));
    return;
  }
  const texts = [
    ["displayName", MAX_INTERFACE_SHORT],
    ["shortDescription", MAX_INTERFACE_SHORT],
    ["category", MAX_INTERFACE_SHORT],
    ["developerName", MAX_INTERFACE_SHORT],
    ["description", MAX_INTERFACE_TEXT],
    ["defaultPrompt", MAX_INTERFACE_TEXT],
    ["composerIcon", MAX_INTERFACE_IMAGE],
    ["logo", MAX_INTERFACE_IMAGE],
  ];
  for (const [field, max] of texts) {
    if (raw[field] === undefined) continue;
    if (typeof raw[field] !== "string" || raw[field].trim() === "" || raw[field].length > max) {
      diagnostics.push(
        manifestError(`interface.${field}`, `must be a non-empty string of at most ${max} characters`),
      );
    }
  }
  if (raw.brandColor !== undefined) {
    if (typeof raw.brandColor !== "string" || !/^#[0-9a-fA-F]{3,8}$/.test(raw.brandColor)) {
      diagnostics.push(manifestError("interface.brandColor", "must be a hex colour such as #3366ff"));
    }
  }
  if (raw.capabilities !== undefined) {
    if (!Array.isArray(raw.capabilities) || raw.capabilities.length > MAX_INTERFACE_CAPABILITIES) {
      diagnostics.push(
        manifestError(
          "interface.capabilities",
          `must be an array of at most ${MAX_INTERFACE_CAPABILITIES} strings`,
        ),
      );
    } else {
      raw.capabilities.forEach((value, index) => {
        if (
          typeof value !== "string" ||
          value.trim() === "" ||
          value.length > MAX_INTERFACE_CAPABILITY_CHARS
        ) {
          diagnostics.push(
            manifestError(
              `interface.capabilities[${index}]`,
              `must be a non-empty string of at most ${MAX_INTERFACE_CAPABILITY_CHARS} characters`,
            ),
          );
        }
      });
    }
  }
  for (const key of Object.keys(raw)) {
    if (!KNOWN_INTERFACE_FIELDS.has(key)) {
      diagnostics.push(manifestWarning(`interface.${key}`, "unknown field is ignored by this host"));
    }
  }
}

/**
 * Validates a parsed manifest. Returns { diagnostics, manifest } where manifest is the raw object
 * when it was one (for declared-path warnings); does not throw for invalid fields.
 */
function validateManifest(raw) {
  const diagnostics = [];
  if (!isRecord(raw)) {
    diagnostics.push(manifestError("", "must be a JSON object"));
    return { diagnostics, manifest: null };
  }

  if (typeof raw.name !== "string" || !NAME_RE.test(raw.name)) {
    diagnostics.push(manifestError("name", `must match ${String(NAME_RE)}`));
  }
  if (typeof raw.version !== "string" || raw.version.length === 0 || raw.version.length > MAX_VERSION_CHARS) {
    diagnostics.push(
      manifestError(
        "version",
        `must be a non-empty string of at most ${MAX_VERSION_CHARS} characters`,
      ),
    );
  }
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string" || raw.description.length > MAX_DESCRIPTION_CHARS) {
      diagnostics.push(
        manifestError(
          "description",
          `must be a string of at most ${MAX_DESCRIPTION_CHARS} characters`,
        ),
      );
    }
  }
  if (raw.interface !== undefined) validateInterface(raw.interface, diagnostics);

  if (raw.mcpServers !== undefined) {
    if (!isRecord(raw.mcpServers)) {
      diagnostics.push(manifestError("mcpServers", "must be an object"));
    } else {
      for (const [server, config] of Object.entries(raw.mcpServers)) {
        if (!isRecord(config)) {
          diagnostics.push(manifestError(`mcpServers.${server}`, "must be an object"));
        }
      }
    }
  }

  if (raw.capabilities !== undefined) {
    if (!Array.isArray(raw.capabilities)) {
      diagnostics.push(manifestError("capabilities", "must be an array of capability names"));
    } else {
      if (raw.capabilities.length > MAX_CAPABILITIES) {
        diagnostics.push(
          manifestError("capabilities", `must have at most ${MAX_CAPABILITIES} entries`),
        );
      }
      raw.capabilities.forEach((value, index) => {
        const fieldPath = `capabilities[${index}]`;
        if (typeof value !== "string" || value.length === 0 || value.length > MAX_CAPABILITY_CHARS) {
          diagnostics.push(
            manifestError(
              fieldPath,
              `must be a non-empty string of at most ${MAX_CAPABILITY_CHARS} characters`,
            ),
          );
        } else if (!PLUGIN_CAPABILITIES.includes(value)) {
          diagnostics.push(
            manifestWarning(
              fieldPath,
              `capability ${JSON.stringify(value)} is not provided by this host; the plugin is blocked at load time`,
            ),
          );
        }
      });
    }
  }

  for (const field of ["skills", "commands", "hooks", "agents"]) {
    const value = raw[field];
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      diagnostics.push(manifestError(field, "must be an array of relative paths"));
      continue;
    }
    if (value.length > MAX_PATH_ENTRIES) {
      diagnostics.push(manifestError(field, `must have at most ${MAX_PATH_ENTRIES} entries`));
    }
    value.forEach((entry, index) => {
      const fieldPath = `${field}[${index}]`;
      if (typeof entry !== "string") {
        diagnostics.push(manifestError(fieldPath, "must be a string"));
      } else if (entry.length === 0) {
        diagnostics.push(manifestError(fieldPath, "must not be empty"));
      } else if (entry.length > MAX_PATH_CHARS) {
        diagnostics.push(manifestError(fieldPath, `must be at most ${MAX_PATH_CHARS} characters`));
      } else if (!isRelativeInside(entry)) {
        diagnostics.push(
          manifestError(fieldPath, "must be a relative path inside the plugin"),
        );
      }
    });
  }

  if (raw.runtime !== undefined) {
    if (Array.isArray(raw.capabilities) && !raw.capabilities.includes("runtime")) {
      diagnostics.push(manifestError("capabilities", 'must include "runtime" when a runtime entry is declared'));
    }
    const rt = raw.runtime;
    if (!isRecord(rt)) {
      diagnostics.push(manifestError("runtime", "must be an object"));
    } else {
      if (typeof rt.entry !== "string" || rt.entry.length === 0 || rt.entry.length > MAX_PATH_CHARS || !isRelativeInside(rt.entry)) {
        diagnostics.push(manifestError("runtime.entry", "must be a non-empty relative path inside the plugin"));
      }
      if (rt.engine !== undefined && rt.engine !== "node") {
        diagnostics.push(manifestError("runtime.engine", 'must be "node"'));
      }
      if (rt.permissions !== undefined) {
        if (!Array.isArray(rt.permissions) || rt.permissions.length > MAX_RUNTIME_PERMISSIONS) {
          diagnostics.push(manifestError("runtime.permissions", `must be an array of at most ${MAX_RUNTIME_PERMISSIONS} permission names`));
        } else {
          rt.permissions.forEach((value, index) => {
            if (typeof value !== "string" || !PLUGIN_RUNTIME_PERMISSIONS.includes(value)) {
              diagnostics.push(
                manifestError(
                  `runtime.permissions[${index}]`,
                  `must be one of ${PLUGIN_RUNTIME_PERMISSIONS.join(", ")}`,
                ),
              );
            }
          });
        }
      }
      if (rt.config !== undefined) {
        if (!isRecord(rt.config)) {
          diagnostics.push(manifestError("runtime.config", "must be an object"));
        } else {
          const entries = Object.entries(rt.config);
          if (entries.length > 64) {
            diagnostics.push(manifestError("runtime.config", "must have at most 64 entries"));
          }
          for (const [key, value] of entries) {
            if (key.length > 64 || !RUNTIME_CONFIG_KEY_RE.test(key)) {
              diagnostics.push(manifestError(`runtime.config.${key}`, "must match a safe config key name"));
            }
            if (RUNTIME_SECRET_KEY_RE.test(key)) {
              diagnostics.push(manifestError(`runtime.config.${key}`, "must not store secret-shaped keys in manifest config"));
            }
            const ok = (typeof value === "string" && value.length <= 1000)
              || (typeof value === "number" && Number.isFinite(value))
              || typeof value === "boolean";
            if (!ok) {
              diagnostics.push(manifestError(`runtime.config.${key}`, "must be a string, finite number, or boolean"));
            }
          }
        }
      }
      if (rt.timeoutMs !== undefined) {
        if (typeof rt.timeoutMs !== "number" || !Number.isInteger(rt.timeoutMs) || rt.timeoutMs < 100 || rt.timeoutMs > 60_000) {
          diagnostics.push(manifestError("runtime.timeoutMs", "must be an integer between 100 and 60000"));
        }
      }
    }
  }

  for (const key of Object.keys(raw)) {
    if (!KNOWN_FIELDS.has(key)) {
      diagnostics.push(manifestWarning(key, "unknown field is ignored by this host"));
    }
  }
  return { diagnostics, manifest: raw };
}

/* -------------------------------------------------------------------------- */
/* sha256-tree-v1 (mirrors src/plugin-digest.ts)                              */
/* -------------------------------------------------------------------------- */

function normalizeTreePath(raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error("tree entry path must be a non-empty relative path");
  }
  if (raw.includes("\0")) {
    throw new Error(`tree entry path must not contain a NUL character: ${JSON.stringify(raw)}`);
  }
  const slashed = raw.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) {
    throw new Error(`tree entry path must be relative inside the tree: ${JSON.stringify(raw)}`);
  }
  const segments = slashed.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(
        `tree entry path must not contain empty, "." or ".." segments: ${JSON.stringify(raw)}`,
      );
    }
  }
  return segments.join("/").normalize("NFC");
}

function foldPath(rel) {
  return rel.normalize("NFC").toLowerCase().toUpperCase();
}

function digestEntries(entries) {
  const seen = new Map();
  const normalized = [];
  for (const entry of entries) {
    const rel = normalizeTreePath(entry.path);
    const key = foldPath(rel);
    const existing = seen.get(key);
    if (existing !== undefined) {
      throw new Error(
        `tree contains two paths that collide after case/Unicode folding: ${JSON.stringify(existing)} and ${JSON.stringify(rel)}`,
      );
    }
    seen.set(key, rel);
    const content = typeof entry.content === "string"
      ? Buffer.from(entry.content, "utf8")
      : Buffer.from(entry.content);
    normalized.push({ path: rel, content });
  }
  normalized.sort((a, b) => Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8")));
  const hash = createHash("sha256");
  hash.update(TREE_DIGEST_DOMAIN, "utf8");
  for (const item of normalized) {
    const pathBytes = Buffer.from(item.path, "utf8");
    hash.update(`${pathBytes.length}:`, "utf8");
    hash.update(pathBytes);
    hash.update(`\0${item.content.length}:`, "utf8");
    hash.update(item.content);
  }
  return `${TREE_DIGEST_PREFIX}${hash.digest("hex")}`;
}

/* -------------------------------------------------------------------------- */
/* input loading and folder checks                                             */
/* -------------------------------------------------------------------------- */

function readManifestFile(file, relativeLabel, diagnostics) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    const code = err && typeof err === "object" ? err.code : undefined;
    if (code === "ENOENT") {
      diagnostics.push(
        manifestError("", `${relativeLabel} is missing from the plugin folder`),
      );
    } else {
      diagnostics.push(
        manifestError("", `${relativeLabel} cannot be read: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
    return { ok: false, value: null };
  }
  if (!stat.isFile()) {
    diagnostics.push(manifestError("", `${relativeLabel} is not a regular file`));
    return { ok: false, value: null };
  }
  if (stat.size > PLUGIN_LIMITS.maxManifestBytes) {
    diagnostics.push(
      manifestError("", `${relativeLabel} is larger than ${PLUGIN_LIMITS.maxManifestBytes} bytes`),
    );
    return { ok: false, value: null };
  }
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    diagnostics.push(
      manifestError("", `${relativeLabel} cannot be read: ${err instanceof Error ? err.message : String(err)}`),
    );
    return { ok: false, value: null };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    diagnostics.push(
      manifestError("", `${relativeLabel} is invalid JSON: ${err instanceof Error ? err.message : String(err)}`),
    );
    return { ok: false, value: null };
  }
}

function inspectTree(root, diagnostics) {
  const files = [];
  let fileCount = 0;
  let totalBytes = 0;
  let failed = false;

  const fail = (fieldPath, message) => {
    diagnostics.push(diagnostic("error", "tree", fieldPath, message));
    failed = true;
  };

  const walk = (dir, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      fail(rel === "" ? "." : rel, `cannot read folder: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    for (const entry of entries) {
      if (failed) return;
      const absolute = path.join(dir, entry.name);
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      let stat;
      try {
        stat = fs.lstatSync(absolute);
      } catch (err) {
        fail(childRel, `cannot read entry: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      if (stat.isSymbolicLink()) {
        fail(childRel, "tree contains a symbolic link or junction, which is refused");
        return;
      }
      if (stat.isDirectory()) {
        walk(absolute, childRel);
        continue;
      }
      if (!stat.isFile()) {
        fail(childRel, "tree contains an entry that is not a regular file or directory");
        return;
      }
      fileCount += 1;
      if (fileCount > PLUGIN_LIMITS.maxFiles) {
        fail(childRel, `tree has more than ${PLUGIN_LIMITS.maxFiles} files`);
        return;
      }
      if (stat.size > PLUGIN_LIMITS.maxFileBytes) {
        fail(childRel, `file is larger than ${PLUGIN_LIMITS.maxFileBytes} bytes`);
        return;
      }
      totalBytes += stat.size;
      if (totalBytes > PLUGIN_LIMITS.maxTotalBytes) {
        fail(childRel, `tree is larger than ${PLUGIN_LIMITS.maxTotalBytes} bytes in total`);
        return;
      }
      files.push({ path: childRel, absolute });
    }
  };
  walk(root, "");
  if (failed) return { digest: null, files: [] };

  let entries;
  try {
    entries = files.map((file) => ({ path: file.path, content: fs.readFileSync(file.absolute) }));
  } catch (err) {
    diagnostics.push(diagnostic("error", "tree", "", `cannot read tree file: ${err instanceof Error ? err.message : String(err)}`));
    return { digest: null, files: [] };
  }
  try {
    return { digest: digestEntries(entries), files: files.map((file) => file.path) };
  } catch (err) {
    diagnostics.push(
      diagnostic(
        "error",
        "tree",
        "",
        err instanceof Error ? err.message : String(err),
      ),
    );
    return { digest: null, files: [] };
  }
}

function warnMissingTargets(root, manifest, diagnostics) {
  if (!isRecord(manifest)) return;
  const kinds = [
    ["skills", "directory"],
    ["commands", "directory"],
    ["agents", "directory"],
    ["hooks", "file"],
  ];
  for (const [field, kind] of kinds) {
    const list = manifest[field];
    if (!Array.isArray(list)) continue;
    list.forEach((value, index) => {
      if (typeof value !== "string" || value.length === 0 || !isRelativeInside(value)) return;
      const target = path.resolve(root, value);
      let stat;
      try {
        stat = fs.lstatSync(target);
      } catch {
        diagnostics.push(
          manifestWarning(
            `${field}[${index}]`,
            `${JSON.stringify(value)} does not exist in the plugin folder; it contributes nothing at runtime`,
          ),
        );
        return;
      }
      if (stat.isSymbolicLink()) return;
      const actual = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other";
      if (actual !== kind) {
        diagnostics.push(
          manifestWarning(
            `${field}[${index}]`,
            `${JSON.stringify(value)} is a ${actual}; this field expects a ${kind}, so it contributes nothing at runtime`,
          ),
        );
      }
    });
  }
}

function validateDirectory(root) {
  const diagnostics = [];
  const parsed = readManifestFile(path.join(root, "plugin.json"), "plugin.json", diagnostics);
  let manifest = null;
  if (parsed.ok) {
    const checked = validateManifest(parsed.value);
    diagnostics.push(...checked.diagnostics);
    manifest = checked.manifest;
    if (manifest !== null) warnMissingTargets(root, manifest, diagnostics);
  }
  const tree = inspectTree(root, diagnostics);
  return { diagnostics, manifest, digest: tree.digest, kind: "directory" };
}

function validateManifestOnly(file) {
  const diagnostics = [];
  const parsed = readManifestFile(file, path.basename(file), diagnostics);
  let manifest = null;
  if (parsed.ok) {
    const checked = validateManifest(parsed.value);
    diagnostics.push(...checked.diagnostics);
    manifest = checked.manifest;
  }
  return { diagnostics, manifest, digest: null, kind: "manifest" };
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                         */
/* -------------------------------------------------------------------------- */

function parseArgs(argv) {
  let target = null;
  let json = false;
  let digest = null;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--digest") {
      const value = argv[++index];
      if (value === undefined) throw new UsageError("--digest requires a sha256-tree-v1:<hex> value");
      digest = value;
    } else if (arg.startsWith("--digest=")) {
      digest = arg.slice("--digest=".length);
    } else if (arg.startsWith("-")) {
      throw new UsageError(`unknown option: ${arg}`);
    } else if (target === null) {
      target = arg;
    } else {
      throw new UsageError(`expected one path, got an extra argument: ${arg}`);
    }
  }
  if (help) return { help: true, json, target, digest };
  if (target === null) throw new UsageError("missing plugin directory or plugin.json path");
  if (digest !== null && !TREE_DIGEST_RE.test(digest)) {
    throw new UsageError(
      `--digest must be sha256-tree-v1:<64 lowercase hex characters>, got ${JSON.stringify(digest)}`,
    );
  }
  return { help: false, json, target, digest };
}

function exitWithUsage(message, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
  } else {
    process.stderr.write(`validate-plugin: ${message}\n`);
  }
  process.exitCode = 2;
}

function main() {
  const argv = process.argv.slice(2);
  const jsonRequested = argv.includes("--json");
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      exitWithUsage(err.message, jsonRequested);
      return;
    }
    throw err;
  }
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }

  const targetPath = path.resolve(args.target);
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (err) {
    exitWithUsage(
      `cannot read target ${JSON.stringify(args.target)}: ${err instanceof Error ? err.message : String(err)}`,
      args.json,
    );
    return;
  }
  if (stat.isSymbolicLink()) {
    const result = {
      ok: false,
      target: targetPath,
      kind: "unknown",
      diagnostics: [
        diagnostic("error", "tree", "", "target must be a regular file or directory, not a symbolic link or junction"),
      ],
    };
    emit(result, args.json);
    process.exitCode = 1;
    return;
  }
  if (!stat.isFile() && !stat.isDirectory()) {
    exitWithUsage(`target is neither a file nor a directory: ${JSON.stringify(args.target)}`, args.json);
    return;
  }
  if (args.digest !== null && !stat.isDirectory()) {
    exitWithUsage("--digest requires a plugin directory, not a manifest file", args.json);
    return;
  }

  const result = stat.isDirectory() ? validateDirectory(targetPath) : validateManifestOnly(targetPath);
  if (args.digest !== null) {
    if (result.digest === null) {
      result.diagnostics.push(
        diagnostic("error", "digest", "", `expected ${args.digest}, but no tree digest could be computed`),
      );
    } else if (result.digest !== args.digest) {
      result.diagnostics.push(
        diagnostic("error", "digest", "", `expected ${args.digest}, but the directory digest is ${result.digest}`),
      );
    }
  }
  const errors = result.diagnostics.filter((item) => item.severity === "error");
  const output = {
    ok: errors.length === 0,
    target: targetPath,
    kind: result.kind,
    ...(result.digest !== null ? { digest: result.digest } : {}),
    ...(args.digest !== null ? { expectedDigest: args.digest } : {}),
    ...(result.manifest !== null ? { manifest: result.manifest } : {}),
    diagnostics: result.diagnostics,
  };
  emit(output, args.json);
  process.exitCode = errors.length === 0 ? 0 : 1;
}

function emit(result, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  for (const item of result.diagnostics) {
    process.stderr.write(`${renderDiagnostic(item)}\n`);
  }
  if (result.ok) {
    const lines = [`ok: ${result.target} (${result.kind})`];
    if (result.digest !== undefined) lines.push(`digest: ${result.digest}`);
    process.stdout.write(`${lines.join("\n")}\n`);
  }
}

main();
