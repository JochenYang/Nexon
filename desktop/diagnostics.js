// Crash diagnostics: what the shell leaves on disk when a process dies.
//
// A crash record is a directory under the app's user data. It holds a sanitized JSON record, the last
// frame captured from a visible window, and copies of the crashpad minidumps that belong to the crash.
// Text is redacted before it is written: tokens, cookies, keys and user names in paths never reach the
// record. Minidumps are binary and cannot be made fully opaque by reading them, so the copies have the
// known secrets and the usual ASCII token/path prefixes overwritten; the raw crashpad dump is deleted
// once its scrubbed copy is in the record.
//
// Exporting is a local operation: this module only reads and writes files. It has no network code, and
// the shell starts Electron's crash reporter with `uploadToServer: false`.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const SCHEMA = 1;
const PRODUCT = "Nexon";
const REDACTED = "[redacted]";
const MAX_STRING = 16 * 1024;
const MAX_DETAILS_DEPTH = 6;
const MAX_DETAILS_KEYS = 100;
const MAX_DETAILS_ITEMS = 100;
// Crash records are disposable. These limits bound what a long-running app can leave behind: one record
// per crash, at most ten records, and a total budget for the records directory.
const MAX_RECORDS = 10;
const MAX_RECORD_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const MAX_RECORD_JSON_BYTES = 2 * 1024 * 1024;
const MAX_MINIDUMP_BYTES = 32 * 1024 * 1024;
const MAX_MINIDUMPS_PER_RECORD = 5;
// The raw crashpad directory is a short-lived staging area: its dumps are copied into a record and
// deleted. A dump that cannot be copied yet is kept for a later attempt, but the directory stays bounded.
const MAX_RAW_DUMPS = 20;
const MAX_RAW_DUMP_BYTES = 64 * 1024 * 1024;
const MAX_DUMP_DEPTH = 4;
const MAX_EXPORT_FILES = 500;
const MAX_EXPORT_BYTES = 256 * 1024 * 1024;
/** The longest text entry the final scan rewrites; longer text is cut with a marker, never decoded whole. */
const MAX_EXPORT_TEXT = 4 * 1024 * 1024;
/** Extensions known to be UTF-8 text; anything else is left as bytes so a binary is not mangled. */
const EXPORT_TEXT_FILE = /\.(?:json|md|txt)$/i;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

const SECRET_KEY = /(?:token|key|secret|password|passwd|credential|cookie|authorization|auth|session_?id|apikey|signature)s?$/i;

function toDate(value) {
  const date = value instanceof Date ? value : new Date(value === undefined ? Date.now() : value);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

// A readable, filesystem-safe name for a directory or record field. Hostile input cannot leave the
// diagnostics root: every character outside the allowed set becomes a dash.
function safeName(value, fallback = "crash") {
  const text = String(value ?? "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "").slice(0, 48);
  return text || fallback;
}

const RESERVED_WINDOWS_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
function safeFileName(value) {
  let name = path.basename(String(value ?? "")).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
  if (!name || name === "." || name === "..") name = "dump.dmp";
  if (RESERVED_WINDOWS_NAMES.test(name)) name = `dump-${name}`;
  return name;
}

function directoryBytes(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(absolute);
      else if (entry.isFile()) {
        try { total += fs.statSync(absolute).size; } catch { /* a file that vanished does not count */ }
      }
    }
  }
  return total;
}

function writeFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
  const temp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(temp, data, { mode: FILE_MODE });
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

// The text rules. Order matters: a private key is removed whole before any inner line can match
// another rule, headers are removed as headers, and only then are key/value pairs and paths touched.
// Every rule is idempotent, so sanitizing an already-sanitized record changes nothing.
function sanitize(input, options = {}) {
  let text = typeof input === "string" ? input : String(input ?? "");
  if (!text) return text;
  const extraSecrets = (options.extraSecrets || []).map(String).filter((secret) => secret.length >= 6);
  const maxLength = options.maxLength === Infinity ? Infinity
    : (Number.isFinite(options.maxLength) ? Number(options.maxLength) : MAX_STRING);

  text = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[redacted private key]");
  text = text.replace(/\b(?:sk|rk)-[A-Za-z0-9_-]{16,}\b/g, "sk-***");
  text = text.replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, "sk_***");
  text = text.replace(/\bglpat-[A-Za-z0-9_-]{20,}\b/g, "glpat-***");
  text = text.replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, "AIza***");
  text = text.replace(/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g, "SG.***");
  text = text.replace(/\bnpm_[A-Za-z0-9]{30,}\b/g, "npm_***");
  text = text.replace(/\bxapp-[A-Za-z0-9-]{10,}\b/g, "xapp-***");
  text = text.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "gh*-***");
  text = text.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "github_pat_***");
  text = text.replace(/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, "xox-***");
  text = text.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "AKIA-***");
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "***JWT***");
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer ***");
  text = text.replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1***:***@");
  text = text.replace(/([?&;](?:token|access_token|refresh_token|id_token|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|secret|password|passwd|auth|authorization|session(?:id|_id)?|cookie|x-amz-signature|x-amz-credential|x-amz-security-token|key|code)=)([^&#\s"']+)/gi,
    "$1***");
  text = text.replace(/^(\s*(?:authorization|proxy-authorization)\s*:\s*)(.+)$/gim, "$1***");
  text = text.replace(/^(\s*(?:cookie|set-cookie)\s*:\s*)(.+)$/gim, "$1***");
  // Key/value pairs in JSON, query strings and log lines. Quoted values are removed whole so a value
  // with spaces does not leak its tail; the quotes are kept, the value is not.
  const KEY_VALUE = "token|access_token|refresh_token|id_token|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|secret|password|passwd|auth|authorization|session[_-]?id|sessionid|cookie|x-amz-signature|x-amz-credential|x-amz-security-token";
  text = text.replace(new RegExp(`(["']?\\b(?:${KEY_VALUE})\\b["']?\\s*[:=]\\s*)(["'])([^"'\\r\\n]*)\\2`, "gi"),
    "$1$2***$2");
  text = text.replace(new RegExp(`(["']?\\b(?:${KEY_VALUE})\\b["']?\\s*[:=]\\s*)(["']?)([^"'\\s,;&}]+)`, "gi"),
    "$1$2***");

  // Paths. The exact home directory first (it covers the current user even when the name has spaces),
  // then the usual user-directory shapes for any other account that appears in a log line.
  const home = options.home || os.homedir();
  if (home) {
    const variants = new Set([home, home.replace(/\\/g, "/"), home.replace(/\//g, "\\")]);
    for (const variant of variants) {
      if (variant) text = text.split(variant).join("~");
    }
  }
  text = text.replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\r\n"']+/gi, "$1<user>");
  text = text.replace(/(\/home\/)[^/\r\n"']+/g, "$1<user>");
  text = text.replace(/(\/Users\/)[^/\r\n"']+/g, "$1<user>");
  text = text.replace(/(\\\\[^\\\s"']+\\Users\\)[^\\\r\n"']+/gi, "$1<user>");

  for (const secret of extraSecrets) text = text.split(secret).join("***");
  if (maxLength !== Infinity && text.length > maxLength) text = `${text.slice(0, maxLength)}…[truncated]`;
  return text;
}

// Values from Electron events are plain data. A key that names a secret is dropped whole, and every
// string is passed through the text rules. Depth and item limits keep a hostile object bounded.
function sanitizeValue(value, options = {}, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    // Bound the regex work before the rules run; the result is capped again after them.
    return sanitize(value.length > MAX_STRING * 4 ? value.slice(0, MAX_STRING * 4) : value, options);
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return String(value);
  if (depth >= MAX_DETAILS_DEPTH) return "[truncated]";
  if (Array.isArray(value)) {
    return value.slice(0, MAX_DETAILS_ITEMS).map((item) => sanitizeValue(item, options, depth + 1, seen));
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    const out = {};
    let count = 0;
    for (const [key, item] of Object.entries(value)) {
      if (count >= MAX_DETAILS_KEYS) { out.truncated = true; break; }
      count += 1;
      // Never let a data key replace the object's prototype.
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      out[key] = SECRET_KEY.test(key) ? REDACTED : sanitizeValue(item, options, depth + 1, seen);
    }
    seen.delete(value);
    return out;
  }
  return sanitize(String(value), options);
}

function defaultSecrets() {
  const home = os.homedir();
  const user = path.basename(home);
  const secrets = [home, home.replace(/\\/g, "\\\\"), home.replace(/\\/g, "/")];
  if (process.platform === "win32") secrets.push(`C:\\Users\\${user}`, `C:/Users/${user}`);
  secrets.push(`/home/${user}`, `/Users/${user}`);
  return secrets.filter((secret) => typeof secret === "string" && secret.length >= 4);
}

// Binary scrubbing. Exact known secrets are replaced first; then the ASCII prefixes that carry a
// secret or a user name in a minidump are followed and their value is overwritten. This is best effort:
// a minidump is memory and cannot be made provably opaque, which is why it is only ever written locally
// and why the export dialog says so.
const BINARY_PREFIXES = [
  { prefix: "token=", path: false }, { prefix: "Token=", path: false }, { prefix: "TOKEN=", path: false },
  { prefix: "token: ", path: false }, { prefix: "Token: ", path: false }, { prefix: "TOKEN: ", path: false },
  { prefix: "access_token=", path: false }, { prefix: "refresh_token=", path: false },
  { prefix: "api_key=", path: false }, { prefix: "apikey=", path: false }, { prefix: "password=", path: false },
  { prefix: "access_key=", path: false }, { prefix: "secret_key=", path: false },
  { prefix: "client_secret=", path: false }, { prefix: "secret=", path: false },
  { prefix: "auth=", path: false }, { prefix: "session_id=", path: false },
  { prefix: "apiKey=", path: false }, { prefix: "accessToken=", path: false },
  { prefix: "refreshToken=", path: false },
  { prefix: "private_key=", path: false }, { prefix: "aws_secret_access_key=", path: false },
  { prefix: "sk_live_", path: false }, { prefix: "sk_test_", path: false },
  { prefix: "rk_live_", path: false }, { prefix: "rk_test_", path: false },
  { prefix: "glpat-", path: false }, { prefix: "AIza", path: false }, { prefix: "SG.", path: false },
  { prefix: "npm_", path: false }, { prefix: "xapp-", path: false },
  { prefix: "X-Amz-Signature=", path: false }, { prefix: "X-Amz-Credential=", path: false },
  { prefix: "X-Amz-Security-Token=", path: false },
  { prefix: "x-amz-signature=", path: false }, { prefix: "x-amz-credential=", path: false },
  { prefix: "x-amz-security-token=", path: false },
  { prefix: "key=", path: false }, { prefix: "code=", path: false },
  { prefix: "Authorization: Bearer ", path: false }, { prefix: "authorization: bearer ", path: false },
  { prefix: "Cookie: ", path: false }, { prefix: "Set-Cookie: ", path: false },
  { prefix: "C:\\Users\\", path: true }, { prefix: "C:/Users/", path: true },
  { prefix: "/home/", path: true }, { prefix: "/Users/", path: true },
];
function scrubBuffer(buffer, secrets = []) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return buffer;
  const out = Buffer.from(buffer);
  const patterns = new Set(defaultSecrets());
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length < 4) continue;
    patterns.add(secret);
    if (secret.includes("\\")) patterns.add(secret.replace(/\\/g, "\\\\"));
    if (secret.includes("/")) patterns.add(secret.replace(/\//g, "\\"));
  }
  for (const pattern of patterns) {
    const bytes = Buffer.from(pattern, "utf8");
    if (bytes.length < 4) continue;
    let at = out.indexOf(bytes);
    while (at >= 0) {
      out.fill(0x2a, at, at + bytes.length);
      at = out.indexOf(bytes, at + bytes.length);
    }
  }
  for (const rule of BINARY_PREFIXES) {
    const prefix = Buffer.from(rule.prefix, "utf8");
    let at = out.indexOf(prefix);
    while (at >= 0) {
      let end = at + prefix.length;
      let count = 0;
      while (end < out.length && count < 256) {
        const byte = out[end];
        if (byte < 0x20 || byte > 0x7e || byte === 0x22 || byte === 0x27 || byte === 0x26
          || byte === 0x3b || byte === 0x3d) break;
        if (rule.path && (byte === 0x5c || byte === 0x2f) && count > 0) break;
        end += 1;
        count += 1;
      }
      if (count > 0) out.fill(0x2a, at + prefix.length, end);
      at = out.indexOf(prefix, end);
    }
  }
  return out;
}

// The last frame is kept in memory for the crash handler and on disk for a crash that takes the main
// process with it. Identical frames do not rewrite the file, so a still window costs almost nothing.
let frame = null;
function rememberFrame(png, at, file) {
  if (!Buffer.isBuffer(png) || !png.length || png.length > MAX_SCREENSHOT_BYTES) return false;
  const digest = crypto.createHash("sha256").update(png).digest("hex");
  if (frame && frame.digest === digest) {
    frame.at = toDate(at);
    return true;
  }
  frame = { png, at: toDate(at), digest };
  if (file) {
    try { writeFile(file, png); } catch { /* the in-memory frame still serves this run */ }
  }
  return true;
}
function lastFrame() {
  return frame ? { png: frame.png, at: frame.at } : null;
}
function readFrame(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_SCREENSHOT_BYTES) return null;
    return { png: fs.readFileSync(file), at: stat.mtime };
  } catch {
    return null;
  }
}
function clearFrame(file) {
  frame = null;
  if (!file) return;
  try { fs.rmSync(file, { force: true }); } catch { /* a frame that cannot be removed is ignored */ }
}

// Electron's crash reporter is started before the app is ready. `uploadToServer: false` is the whole
// outbound policy: reports are collected under crashDumps and never sent by Nexon. The
// `ignoreSystemCrashHandler` option is also set, but Electron documents that Windows ignores it; the
// OS's own crash-reporting path, if any, follows that machine's settings.
function startCrashReporter(crashReporter, options = {}) {
  try {
    crashReporter.start({
      productName: options.productName || PRODUCT,
      uploadToServer: false,
      ignoreSystemCrashHandler: true,
      compress: false,
      globalExtra: { nexonVersion: String(options.version || "") },
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

function listDumpFiles(crashDumps) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > MAX_DUMP_DEPTH) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(absolute, depth + 1); continue; }
      if (!entry.isFile() || !/\.dmp(?:\.gz)?$/i.test(entry.name)) continue;
      try {
        const stat = fs.statSync(absolute);
        out.push({ name: entry.name, file: absolute, size: stat.size, mtime: stat.mtimeMs });
      } catch { /* a dump that vanished is simply not there */ }
    }
  };
  walk(crashDumps, 0);
  return out;
}

function stamp(date) {
  return toDate(date).toISOString().replace(/[:.]/g, "-");
}

function uniqueDir(root, base) {
  let candidate = path.join(root, base);
  for (let suffix = 2; fs.existsSync(candidate) && suffix < 100; suffix += 1) {
    candidate = path.join(root, `${base}-${suffix}`);
  }
  return candidate;
}

function listRecords(root) {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^crash-[0-9A-Za-z-]+$/.test(entry.name))
      .map((entry) => path.join(root, entry.name))
      .sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
  } catch {
    return [];
  }
}

function readRecord(dir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, "crash.json"), "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

function writeRecord(dir, record, secrets) {
  let text = sanitize(JSON.stringify(record, null, 2), { extraSecrets: secrets });
  if (Buffer.byteLength(text) > MAX_RECORD_JSON_BYTES) {
    const trimmed = {
      schema: SCHEMA, id: record.id, createdAt: record.createdAt, kind: record.kind, truncated: true,
      notes: ["the record exceeded its size limit; details were dropped"],
    };
    text = JSON.stringify(trimmed, null, 2);
  }
  writeFile(path.join(dir, "crash.json"), Buffer.from(`${text}\n`, "utf8"));
}

// A raw dump that cannot be copied (too large, already known, or over the record budget) is removed:
// keeping it would leave unscrubbed memory on disk and make every startup import it again. The record
// keeps the name and the reason in `minidumpsSkipped`, so the loss is visible.
function discardDump(file) {
  try { fs.rmSync(file, { force: true }); } catch { /* a dump that cannot be removed is pruned later */ }
}

// Copy the crashpad dumps that belong to this crash into the record, scrub them, and remove the raw
// dump afterwards. `since` keeps dumps from earlier runs out of a fresh record; the startup import
// uses 0 because every dump it sees belongs to a previous run.
function attachMinidumps(recordDir, options = {}) {
  const record = readRecord(recordDir);
  if (!record) throw new Error("crash record is missing");
  const crashDumps = options.crashDumps ? path.resolve(options.crashDumps) : "";
  if (!crashDumps) return record.minidumps || [];
  const since = Number(options.since) || 0;
  const now = toDate(options.now).getTime();
  const secrets = [...defaultSecrets(), ...(options.secrets || [])];
  const skip = options.skip instanceof Set ? options.skip : new Set();
  const existing = new Set((record.minidumps || []).map((item) => item.file));
  const skipped = Array.isArray(record.minidumpsSkipped) ? record.minidumpsSkipped : [];
  let used = directoryBytes(recordDir);
  const dumps = listDumpFiles(crashDumps)
    .filter((dump) => dump.mtime >= since - 10_000 && dump.mtime <= now + 60_000)
    .sort((a, b) => b.mtime - a.mtime);

  for (const dump of dumps) {
    const name = safeFileName(dump.name);
    if (skip.has(name) || existing.has(name)) {
      discardDump(dump.file);
      continue;
    }
    if ((record.minidumps || []).length >= MAX_MINIDUMPS_PER_RECORD) break;
    if (dump.size > MAX_MINIDUMP_BYTES) {
      skipped.push({ file: name, bytes: dump.size, reason: "too-large" });
      discardDump(dump.file);
      continue;
    }
    if (used + dump.size > MAX_RECORD_BYTES) {
      skipped.push({ file: name, bytes: dump.size, reason: "record-size-limit" });
      discardDump(dump.file);
      continue;
    }
    // crashpad may still be finishing the file when the event arrives. A copy is only made from a file
    // whose size is stable; the retry after the event gets the complete one.
    let before;
    try { before = fs.statSync(dump.file); } catch { continue; }
    const data = scrubBuffer(fs.readFileSync(dump.file), secrets);
    let after;
    try { after = fs.statSync(dump.file); } catch { continue; }
    if (before.size !== after.size || after.size !== data.length) continue;
    writeFile(path.join(recordDir, name), data);
    record.minidumps = record.minidumps || [];
    record.minidumps.push({ file: name, bytes: data.length, modifiedAt: new Date(dump.mtime).toISOString() });
    existing.add(name);
    used += data.length;
    // The raw dump is the copy that may still hold anything the scrubber did not recognize.
    discardDump(dump.file);
  }
  if (skipped.length) record.minidumpsSkipped = skipped.slice(0, 20);
  if ((record.minidumps || []).length || record.minidumpsSkipped) writeRecord(recordDir, record, secrets);
  return record.minidumps || [];
}

function recordCrash(options = {}) {
  if (!options.root) throw new Error("a crash record needs a root directory");
  const root = path.resolve(String(options.root));
  fs.mkdirSync(root, { recursive: true, mode: DIR_MODE });
  const at = toDate(options.now);
  const kind = safeName(options.kind || "crash");
  const dir = uniqueDir(root, `crash-${stamp(at)}-${kind}`);
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const secrets = [...defaultSecrets(), ...(options.secrets || [])];
  const notes = [];

  let screenshot = null;
  let png = Buffer.isBuffer(options.screenshot?.png) ? options.screenshot.png : null;
  let capturedAt = options.screenshot?.at ? toDate(options.screenshot.at) : null;
  if (!png && options.frameFile) {
    const stored = readFrame(options.frameFile);
    if (stored) { png = stored.png; capturedAt = stored.at; }
  }
  if (png && png.length) {
    if (png.length > MAX_SCREENSHOT_BYTES) {
      notes.push("screenshot skipped: larger than the per-file limit");
    } else {
      writeFile(path.join(dir, "screenshot.png"), png);
      screenshot = {
        file: "screenshot.png", bytes: png.length,
        capturedAt: capturedAt ? capturedAt.toISOString() : null,
        note: "the last frame captured from the app window; pixels are not redacted",
      };
    }
  } else {
    notes.push("no screenshot: no visible window frame was available (a hidden or minimized window clears the frame)");
  }

  const record = {
    schema: SCHEMA,
    id: path.basename(dir),
    createdAt: at.toISOString(),
    kind,
    ...(options.window ? { window: safeName(options.window) } : {}),
    ...(options.reason !== undefined ? { reason: String(options.reason).slice(0, 100) } : {}),
    ...(Number.isFinite(options.exitCode) ? { exitCode: Number(options.exitCode) } : {}),
    details: sanitizeValue(options.details ?? {}, { extraSecrets: secrets }),
    app: sanitizeValue(options.app ?? {}, { extraSecrets: secrets }),
    screenshot,
    minidumps: [],
    notes,
  };
  writeRecord(dir, record, secrets);
  if (options.crashDumps) {
    try {
      attachMinidumps(dir, {
        crashDumps: options.crashDumps, since: options.since, secrets,
        now: options.now, skip: options.skipDumps,
      });
    } catch (error) {
      record.notes.push(`minidump collection failed: ${sanitize(error?.message ?? error, { extraSecrets: secrets })}`);
      writeRecord(dir, record, secrets);
    }
  }
  return { dir, record: readRecord(dir) };
}

// Startup import: a hard main-process crash leaves a crashpad dump but no record. The next launch turns
// those dumps into one record, with the last frame that was on disk. Dumps already copied are skipped.
function importOrphanDumps(options = {}) {
  const root = path.resolve(String(options.root || ""));
  const crashDumps = path.resolve(String(options.crashDumps || ""));
  if (!options.root || !options.crashDumps) return [];
  const known = new Set();
  for (const dir of listRecords(root)) {
    const record = readRecord(dir);
    for (const dump of record?.minidumps || []) known.add(dump.file);
    // A dump that was too large or over the record budget was already reported and discarded; if a
    // stale copy survived an older version, do not turn it into a second previous-run record.
    for (const dump of record?.minidumpsSkipped || []) known.add(dump.file);
  }
  const fresh = [];
  for (const dump of listDumpFiles(crashDumps)) {
    if (known.has(safeFileName(dump.name))) {
      discardDump(dump.file);
      continue;
    }
    fresh.push(dump);
  }
  if (!fresh.length) return [];
  const stored = options.frameFile ? readFrame(options.frameFile) : null;
  const result = recordCrash({
    root,
    kind: "previous-run",
    reason: "crash dump left by a previous run",
    details: {
      note: "The previous process ended without writing a record; its crash dump was imported at startup.",
      dumps: fresh.map((dump) => safeFileName(dump.name)),
    },
    app: options.app,
    screenshot: stored,
    crashDumps,
    since: 0,
    secrets: options.secrets,
    now: options.now,
    skipDumps: known,
  });
  return result.record?.minidumps || [];
}

function prune(root, options = {}) {
  const maxRecords = Number.isFinite(options.maxRecords) ? options.maxRecords : MAX_RECORDS;
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_TOTAL_BYTES;
  const records = listRecords(root).map((dir) => ({
    dir, name: path.basename(dir), bytes: directoryBytes(dir),
  })).sort((a, b) => a.name.localeCompare(b.name));
  let total = records.reduce((sum, record) => sum + record.bytes, 0);
  let remaining = records.length;
  const removed = [];
  for (const record of records) {
    if (remaining <= maxRecords && total <= maxBytes) break;
    try {
      fs.rmSync(record.dir, { recursive: true, force: true });
      removed.push(record.name);
      remaining -= 1;
      total -= record.bytes;
    } catch { /* a record that cannot be removed stays for the next attempt */ }
  }
  return removed;
}

function pruneDumps(crashDumps, options = {}) {
  const maxFiles = Number.isFinite(options.maxFiles) ? options.maxFiles : MAX_RAW_DUMPS;
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_RAW_DUMP_BYTES;
  const dumps = listDumpFiles(crashDumps).sort((a, b) => a.mtime - b.mtime);
  let total = dumps.reduce((sum, dump) => sum + dump.size, 0);
  let remaining = dumps.length;
  const removed = [];
  const kept = [];
  // A single dump over the per-file limit can never be copied into a record, so it is removed even
  // when the count and total budgets are not exceeded.
  for (const dump of dumps) {
    if (dump.size <= MAX_MINIDUMP_BYTES) { kept.push(dump); continue; }
    try {
      fs.rmSync(dump.file, { force: true });
      removed.push(dump.name);
      remaining -= 1;
      total -= dump.size;
    } catch { /* a dump that cannot be removed stays for the next attempt */ }
  }
  for (const dump of kept) {
    if (remaining <= maxFiles && total <= maxBytes) break;
    try {
      fs.rmSync(dump.file, { force: true });
      removed.push(dump.name);
      remaining -= 1;
      total -= dump.size;
    } catch { /* a dump that cannot be removed stays for the next attempt */ }
  }
  return removed;
}

function safeRelative(value) {
  if (!value || value.startsWith("/") || /^[A-Za-z]:/.test(value) || value.includes("\\")) return false;
  return value.split("/").every((part) => part && part !== ".." && part !== ".");
}

// Everything the archive may contain: regular files under the records root, never a symlink and never a
// path that could escape the archive. The raw crashpad staging directory is deliberately not under this
// root, so an unscrubbed dump cannot reach the archive by accident.
function listExportFiles(source) {
  const out = [];
  const stack = [{ dir: source, prefix: "" }];
  let visited = 0;
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(current.dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      visited += 1;
      if (visited > MAX_EXPORT_FILES * 4) break;
      if (entry.isSymbolicLink()) continue;
      const relative = current.prefix ? `${current.prefix}/${entry.name}` : entry.name;
      if (!safeRelative(relative)) continue;
      const absolute = path.join(current.dir, entry.name);
      if (entry.isDirectory()) stack.push({ dir: absolute, prefix: relative });
      else if (entry.isFile()) {
        out.push({ absolute, relative });
        if (out.length >= MAX_EXPORT_FILES) return out.sort((a, b) => a.relative.localeCompare(b.relative));
      }
    }
  }
  return out.sort((a, b) => a.relative.localeCompare(b.relative));
}

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xEDB88320 ^ (value >>> 1) : value >>> 1;
  CRC_TABLE[index] = value >>> 0;
}
function crc32(buffer) {
  let value = 0xFFFFFFFF;
  for (let index = 0; index < buffer.length; index += 1) {
    value = CRC_TABLE[(value ^ buffer[index]) & 0xFF] ^ (value >>> 8);
  }
  return (value ^ 0xFFFFFFFF) >>> 0;
}
function dosDateTime(value) {
  const date = toDate(value);
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}
async function writeAll(fd, buffer) {
  let written = 0;
  while (written < buffer.length) {
    const result = await fd.write(buffer, written, buffer.length - written);
    if (!result.bytesWritten) throw new Error("the archive write made no progress");
    written += result.bytesWritten;
  }
}

// A stored (uncompressed) ZIP. The contents are already-compressed screenshots and a few small text
// files, so compression would only add a format dependency; the archive is for local inspection.
async function writeZip(fd, entries) {
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    if (!name.length || name.length > 0xFFFF) throw new Error("an archive entry name is too long");
    if (entry.data.length > 0xFFFFFFFF) throw new Error("an archive entry is too large");
    const checksum = crc32(entry.data);
    const when = dosDateTime(entry.mtime);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6); // UTF-8 names
    header.writeUInt16LE(0, 8); // stored
    header.writeUInt16LE(when.time, 10);
    header.writeUInt16LE(when.date, 12);
    header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(entry.data.length, 18);
    header.writeUInt32LE(entry.data.length, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28);
    await writeAll(fd, header);
    await writeAll(fd, name);
    await writeAll(fd, entry.data);
    central.push({ name, checksum, size: entry.data.length, offset, time: when.time, date: when.date });
    offset += header.length + name.length + entry.data.length;
  }
  const directoryStart = offset;
  for (const item of central) {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(item.time, 12);
    header.writeUInt16LE(item.date, 14);
    header.writeUInt32LE(item.checksum, 16);
    header.writeUInt32LE(item.size, 20);
    header.writeUInt32LE(item.size, 24);
    header.writeUInt16LE(item.name.length, 28);
    header.writeUInt16LE(0, 30);
    header.writeUInt16LE(0, 32);
    header.writeUInt16LE(0, 34);
    header.writeUInt16LE(0, 36);
    header.writeUInt32LE((0o600 << 16) >>> 0, 38);
    header.writeUInt32LE(item.offset, 42);
    await writeAll(fd, header);
    await writeAll(fd, item.name);
    offset += header.length + item.name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(offset - directoryStart, 12);
  end.writeUInt32LE(directoryStart, 16);
  end.writeUInt16LE(0, 20);
  await writeAll(fd, end);
}

async function exportBundle(options = {}) {
  if (!options.source || !options.destination) throw new Error("an export needs a source and a destination");
  const source = path.resolve(options.source);
  const destination = path.resolve(options.destination);
  const at = toDate(options.now);
  const includeBinary = options.includeBinary !== false;
  const secrets = Array.isArray(options.secrets) ? options.secrets : [];
  const entries = [];
  let total = 0;
  for (const file of listExportFiles(source)) {
    if (!includeBinary && /\.(?:png|dmp|dmp\.gz)$/i.test(file.relative)) continue;
    // The listing is a moment old; do not follow a path that became a link or a directory since.
    let stat;
    try { stat = await fs.promises.lstat(file.absolute); } catch { continue; }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    if (stat.size > MAX_EXPORT_BYTES || total + stat.size > MAX_EXPORT_BYTES) break;
    let data = await fs.promises.readFile(file.absolute);
    // Last pass before anything reaches the archive. Dump copies keep their binary scrub; only the
    // known text extensions are decoded and rewritten, so a binary entry is not turned into U+FFFD
    // replacements. Text work is capped: a huge log is cut with a marker instead of scanned whole.
    if (/\.dmp(?:\.gz)?$/i.test(file.relative)) {
      data = scrubBuffer(data, secrets);
    } else if (EXPORT_TEXT_FILE.test(file.relative)) {
      const text = data.toString("utf8");
      const clean = sanitize(text, { extraSecrets: secrets, maxLength: MAX_EXPORT_TEXT });
      if (clean !== text) data = Buffer.from(clean, "utf8");
    }
    if (total + data.length > MAX_EXPORT_BYTES) break;
    entries.push({ name: file.relative, data, mtime: stat.mtime });
    total += data.length;
  }
  const manifest = {
    schema: SCHEMA,
    product: PRODUCT,
    createdAt: at.toISOString(),
    binaryIncluded: includeBinary,
    files: entries.map((entry) => ({
      path: entry.name,
      bytes: entry.data.length,
      sha256: crypto.createHash("sha256").update(entry.data).digest("hex"),
    })),
    note: "Written locally; Nexon never uploads this archive. Minidumps are scrubbed copies, not raw "
      + "crashpad memory. A final pass replaces known secrets in text entries and dump copies. "
      + "Screenshots are pixels and are not redacted.",
  };
  const manifestText = sanitize(JSON.stringify(manifest, null, 2), { extraSecrets: secrets, maxLength: Infinity });
  entries.push({ name: "manifest.json", data: Buffer.from(`${manifestText}\n`, "utf8"), mtime: at });

  await fs.promises.mkdir(path.dirname(destination), { recursive: true });
  const temp = `${destination}.tmp-${process.pid}-${Date.now()}`;
  try {
    const fd = await fs.promises.open(temp, "w", FILE_MODE);
    try { await writeZip(fd, entries); } finally { await fd.close(); }
    await fs.promises.rename(temp, destination);
  } catch (error) {
    try { await fs.promises.rm(temp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
  const stat = await fs.promises.stat(destination);
  return { file: destination, bytes: stat.size, entries: entries.length };
}

module.exports = {
  sanitize,
  sanitizeValue,
  scrubBuffer,
  rememberFrame,
  lastFrame,
  readFrame,
  clearFrame,
  startCrashReporter,
  recordCrash,
  attachMinidumps,
  importOrphanDumps,
  listRecords,
  readRecord,
  prune,
  pruneDumps,
  exportBundle,
};
