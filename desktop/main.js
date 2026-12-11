// Entry point Electron loads. The shell itself lives in `app-main.js` and is compiled through a V8 code
// cache: Electron loads plain CommonJS without one, so every start would parse and compile the whole shell
// before the first window exists. `code-cache.js` validates the cache against the file and the runtime and
// falls back to a normal compile whenever it cannot be used.
//
// NEXON_CODE_CACHE=0 turns the cache off (the default is on). NEXON_CODE_CACHE_DIR moves the directory;
// on Windows it must stay under this user's %LOCALAPPDATA%, and any other location disables the cache
// instead of being used. The cache is never written to user data. NEXON_CODE_CACHE_LOG=1 reports the
// outcome on stderr for a probe or a startup measurement.
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const codeCache = require("./code-cache");

// The per-user cache root. Electron's own `cache` path on Windows is the roaming AppData root itself,
// which is shared by every application and is where user data lives; this picks the local cache
// directory instead, so the file lands where a cache belongs and never inside the app's user data.
// The product name is a literal, so a development checkout and a packaged app share one directory
// instead of deriving it from whichever package.json is nearest.
function cacheDirectory() {
  const chosen = String(process.env.NEXON_CODE_CACHE_DIR || "").trim();
  if (chosen) return chosen;
  const home = os.homedir();
  const root = process.platform === "win32"
    ? String(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"))
    : process.platform === "darwin"
      ? path.join(home, "Library", "Caches")
      : String(process.env.XDG_CACHE_HOME || path.join(home, ".cache"));
  return path.join(root, "Nexon", "v8-code-cache");
}

const entry = path.join(__dirname, "app-main.js");
const enabled = !/^(0|off|false|no)$/i.test(String(process.env.NEXON_CODE_CACHE || "").trim());
const prepared = codeCache.prepare(entry, { cacheDir: cacheDirectory(), enabled });
if (String(process.env.NEXON_CODE_CACHE_LOG || "") === "1") {
  console.error(`[nexon:desktop] code cache: ${prepared.status}${prepared.reason ? ` (${prepared.reason})` : ""}`
    + `${prepared.cacheFile ? ` -> ${prepared.cacheFile}` : ""}`);
}

// The shell runs with the same globals it had as the Electron entry file, and with a `require` resolved
// from its own directory so its relative and lazy requires keep pointing at `desktop/`.
const shell = { exports: {}, filename: entry, loaded: false };
const run = prepared.script.runInThisContext({ filename: entry, displayErrors: true });
run.call(shell.exports, shell.exports, Module.createRequire(entry), shell, entry, __dirname);
shell.loaded = true;
