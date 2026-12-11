// A V8 code cache for the shell's first module.
//
// Electron loads `desktop/main.js` as plain CommonJS, so without a cache every start parses and compiles
// the whole shell before the first window exists. `main.js` compiles `desktop/app-main.js` through
// `vm.Script` with cached data instead, and this module owns reading, validating and refreshing that data.
//
// The cache is keyed by the module's own source and by the runtime (V8, Node, Electron, architecture), so
// after a file change or an app update the cache name itself changes and old data is not a candidate.
//
// The cache directory is trusted like the application's own files, not as a data store: an attacker who
// can write into it can replace the application's code just as easily. It is therefore kept private to
// the user and a shared location is refused; if either check fails the cache is not used. On POSIX the
// directory and file are 0700/0600 and must be owned by this user; on Windows the ACL cannot be read
// from Node, so the directory must instead sit under this user's own LocalAppData, which keeps other
// local users out. A network path is refused on both, and so is a relative path. Within that boundary the header carries a digest of the code
// data, so a swapped, truncated or otherwise damaged file is compiled from source instead of being run.
// That digest detects damage and payload swaps that keep a valid header; it is not authentication and
// does not stop a writer who recomputes every field, which is why the directory boundary is the one that
// matters. A missing, unreadable or unparsable cache is always a plain compile, never a start failure.
//
// The renderer is deliberately not precompiled. The page is not a file the shell reads: the local service
// serves `desktop/renderer/dist` over http on a port and token chosen at every start, marks every response
// `Cache-Control: no-store`, and injects a boot script into `index.html` before sending it. A V8 code cache
// is keyed by the exact source and URL, so a bundle re-keyed on every launch could never hit, and building
// one would require changing the service (outside this shell) to serve stable asset URLs and cache headers.
// Chromium's own code cache for http responses is switched off by `no-store` as well.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const vm = require("node:vm");

const MAGIC = Buffer.from("NEXON-V8-CACHE\n", "utf8");
const FORMAT = 2;
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
// One cache file per source and runtime; pruning keeps the directory bounded when the source changes
// repeatedly between starts (a development checkout). The cache is disposable, so the newest few win.
const MAX_CACHE_FILES = 4;
const POSIX = process.platform !== "win32";

function runtime() {
  return {
    v8: process.versions.v8 ?? "",
    node: process.versions.node ?? "",
    electron: process.versions.electron ?? "",
    arch: process.arch,
  };
}

const versionTag = () => {
  const { v8, node, electron, arch } = runtime();
  return `${electron}|${v8}|${node}|${arch}`;
};

// The key covers the source and the runtime, so a cache written for another V8 build, architecture or
// version of the file is a different name, never a candidate.
function fingerprint(source) {
  return crypto.createHash("sha256").update(source).update("\0").update(versionTag()).digest("hex");
}

function cacheFile(cacheDir, source) {
  return path.join(cacheDir, `main-${fingerprint(source).slice(0, 32)}.v8cache`);
}

const digestOf = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

// A network or otherwise shared location is refused outright: the cache is executable-equivalent data.
function pathProblem(directory) {
  if (!path.isAbsolute(directory)) return "relative";
  // UNC (\server\share, \\?\...) and protocol-style //host/share paths have no local, private owner.
  if (/^[\\/]{2}/.test(directory)) return "network";
  return "";
}

// The user's own LocalAppData, the one directory whose ACL Node cannot read but Windows already keeps
// private. Node has no portable way to ask whether a directory is a share, so containment is the check.
function localAppDataRoot() {
  if (process.platform !== "win32") return null;
  return path.resolve(String(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")));
}

// Resolves short names and junctions to the real path of the nearest existing ancestor, so a directory
// that does not exist yet can still be compared.
function canonicalPath(directory) {
  const resolved = path.resolve(directory);
  try { return fs.realpathSync.native(resolved); } catch {
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(canonicalPath(parent), path.basename(resolved));
  }
}

function insideRoot(directory, root) {
  const compare = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
  const target = compare(canonicalPath(directory));
  const base = compare(canonicalPath(root));
  return target === base || target.startsWith(base + path.sep);
}

// Creates and checks the directory: owned by this user and closed to everyone else. On Windows the ACL
// cannot be read from Node, so the directory has to live under LocalAppData instead of being inspected;
// on POSIX it is chmodded and its owner checked. Either way a directory we cannot vouch for means no cache.
function privateDirectory(directory) {
  const problem = pathProblem(directory);
  if (problem) return { ok: false, reason: problem };
  const root = localAppDataRoot();
  if (root && !insideRoot(directory, root)) return { ok: false, reason: "outside-local-app-data" };
  try {
    fs.mkdirSync(directory, { recursive: true, mode: DIRECTORY_MODE });
    const entry = fs.lstatSync(directory);
    if (!entry.isDirectory() || entry.isSymbolicLink()) return { ok: false, reason: "not-private" };
    if (POSIX) {
      fs.chmodSync(directory, DIRECTORY_MODE);
      const stat = fs.statSync(directory);
      if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return { ok: false, reason: "not-private" };
      if ((stat.mode & 0o077) !== 0) return { ok: false, reason: "not-private" };
    }
    return { ok: true, reason: "" };
  } catch {
    return { ok: false, reason: "unwritable" };
  }
}

function readCachedData(file, source) {
  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch {
    return { data: null, reason: "empty" };
  }
  if (POSIX) {
    try {
      const entry = fs.lstatSync(file);
      const stat = fs.statSync(file);
      if (!entry.isFile() || entry.isSymbolicLink() || (stat.mode & 0o077) !== 0
        || (typeof process.getuid === "function" && stat.uid !== process.getuid())) {
        return { data: null, reason: "permissions" };
      }
    } catch {
      return { data: null, reason: "permissions" };
    }
  }
  const head = MAGIC.length;
  if (buffer.length <= head + 4 || !buffer.subarray(0, head).equals(MAGIC)) return { data: null, reason: "corrupt" };
  const headerLength = buffer.readUInt32BE(head);
  const start = head + 4;
  if (headerLength === 0 || start + headerLength > buffer.length) return { data: null, reason: "corrupt" };
  let header;
  try {
    header = JSON.parse(buffer.subarray(start, start + headerLength).toString("utf8"));
  } catch {
    return { data: null, reason: "corrupt" };
  }
  if (!header || header.format !== FORMAT) return { data: null, reason: "format" };
  const current = runtime();
  if (header.v8 !== current.v8 || header.node !== current.node || header.electron !== current.electron
    || header.arch !== current.arch) {
    return { data: null, reason: "version" };
  }
  if (header.source !== fingerprint(source)) return { data: null, reason: "stale" };
  const data = buffer.subarray(start + headerLength);
  if (data.length === 0 || data.length !== header.bytes) return { data: null, reason: "corrupt" };
  // V8 itself only checks that the code data fits the source; the digest is what notices a swapped payload.
  if (typeof header.digest !== "string" || header.digest !== digestOf(data)) return { data: null, reason: "digest" };
  return { data, reason: "" };
}

function prune(directory, keep) {
  const pattern = /^main-[0-9a-f]{32}\.v8cache$/;
  let names;
  try { names = fs.readdirSync(directory).filter((name) => pattern.test(name) && name !== keep); } catch { return; }
  if (names.length < MAX_CACHE_FILES) return;
  const entries = names.map((name) => {
    try { return { name, time: fs.statSync(path.join(directory, name)).mtimeMs }; } catch { return null; }
  }).filter(Boolean).sort((a, b) => b.time - a.time);
  for (const old of entries.slice(MAX_CACHE_FILES - 1)) {
    try { fs.unlinkSync(path.join(directory, old.name)); } catch { /* someone else pruned it */ }
  }
}

function writeCachedData(file, source, cachedData) {
  const header = Buffer.from(JSON.stringify({
    format: FORMAT, source: fingerprint(source), bytes: cachedData.length, digest: digestOf(cachedData), ...runtime(),
  }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length, 0);
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIRECTORY_MODE });
  try {
    // "wx" refuses a path that already exists, so a planted file or link cannot be written through.
    fs.writeFileSync(temporary, Buffer.concat([MAGIC, length, header, cachedData]), { mode: FILE_MODE, flag: "wx" });
    if (POSIX) fs.chmodSync(temporary, FILE_MODE);
    fs.renameSync(temporary, file);
    if (POSIX) fs.chmodSync(file, FILE_MODE);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* nothing to clean */ }
    throw error;
  }
  prune(path.dirname(file), path.basename(file));
}

// Compiles `entry` (the file is read here, so the caller and the cache always see the same bytes) and
// returns the ready-to-run script plus how the cache was used:
//   hit         - compiled from cache, after every check passed
//   miss        - compiled from source; `reason` says why (empty / corrupt / digest / stale / version ...)
//   unavailable - compiled from source; the directory is missing, unsafe, private to someone else or
//                 cannot be written, so nothing was read or stored
//   disabled    - the switch is off, nothing was read or written
function prepare(entry, { cacheDir = null, enabled = true } = {}) {
  const source = fs.readFileSync(entry, "utf8");
  // Run the module inside a CommonJS-shaped function, the same shape `vm.Script` caches below.
  const wrapped = `(function (exports, require, module, __filename, __dirname) {${source}\n})`;
  const compile = (cachedData) => new vm.Script(wrapped, { filename: entry, ...(cachedData ? { cachedData } : {}) });
  if (!enabled) return { script: compile(null), status: "disabled", reason: "switch", cacheFile: "" };
  if (!cacheDir) return { script: compile(null), status: "unavailable", reason: "no-directory", cacheFile: "" };
  const directory = privateDirectory(cacheDir);
  if (!directory.ok) return { script: compile(null), status: "unavailable", reason: directory.reason, cacheFile: "" };

  const file = cacheFile(cacheDir, source);
  const cached = readCachedData(file, source);
  let reason = cached.reason;
  if (cached.data) {
    let script = null;
    try { script = compile(cached.data); } catch { script = null; }
    if (script && !script.cachedDataRejected) return { script, status: "hit", reason: "", cacheFile: file };
    reason = script ? "rejected" : "compile-failed";
  }
  const script = compile(null);
  let written = true;
  try { writeCachedData(file, source, script.createCachedData()); } catch { written = false; }
  return { script, status: written ? "miss" : "unavailable", reason, cacheFile: file };
}

module.exports = { prepare, cacheFile, fingerprint };
