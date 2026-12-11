// Repeatable checks for the shell's V8 code cache (see `desktop/code-cache.js`).
//
//   node desktop/scripts/cache-probe.js            compile-level checks, a few seconds
//   node desktop/scripts/cache-probe.js --launch   also starts the app twice and reads its cache log
//
// Compile-level checks work on copies in a temporary directory, so they never touch the real cache and
// need no display. The launch check reuses the desktop smoke run (it starts the local service too).
// On Windows the temporary directory must be under this user's LocalAppData, because that is where the
// product accepts a cache directory at all; a machine whose TEMP points somewhere else would otherwise
// fail every check for a reason that says nothing about the code.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const codeCache = require("../code-cache");

const temporaryRoot = process.platform === "win32"
  ? path.join(String(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")))
  : os.tmpdir();
const root = fs.mkdtempSync(path.join(temporaryRoot, "nexon-code-cache-probe-"));
const cacheDir = path.join(root, "cache");
let failures = 0;

function check(label, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  [${detail}]` : ""}`);
  if (!ok) failures += 1;
}

if (process.platform === "win32") {
  const compare = (value) => path.resolve(value).toLowerCase();
  const local = compare(temporaryRoot);
  const probe = compare(root);
  check("the probe cache sits under this user's LocalAppData",
    probe.startsWith(local + path.sep), temporaryRoot);
}

function runScript(script, filename) {
  const module = { exports: {} };
  script.runInThisContext({ filename, displayErrors: true })(
    module.exports, Module.createRequire(filename), module, filename, path.dirname(filename));
  return module.exports;
}

// Where the cached code data starts, after the magic, the header length and the header itself.
function payloadOffset(buffer) {
  const head = Buffer.from("NEXON-V8-CACHE\n", "utf8").length;
  return head + 4 + buffer.readUInt32BE(head);
}

function headerOf(buffer) {
  const head = Buffer.from("NEXON-V8-CACHE\n", "utf8").length;
  const start = head + 4;
  return JSON.parse(buffer.subarray(start, start + buffer.readUInt32BE(head)).toString("utf8"));
}

// The real shell source: the cache must hit, then miss exactly when the bytes change.
const shellEntry = path.join(root, "shell.js");
fs.writeFileSync(shellEntry, fs.readFileSync(path.join(__dirname, "..", "app-main.js"), "utf8"));

const first = codeCache.prepare(shellEntry, { cacheDir });
check("first compile of the shell is a miss", first.status === "miss", `${first.status}/${first.reason}`);
check("the miss writes a cache file", Boolean(first.cacheFile) && fs.existsSync(first.cacheFile), first.cacheFile);
const header = headerOf(fs.readFileSync(first.cacheFile));
check("the cache key records the architecture", header.arch === process.arch, header.arch);
check("the cache header carries a data digest", typeof header.digest === "string" && header.digest.length === 64);
if (process.platform !== "win32") {
  const directoryMode = fs.statSync(cacheDir).mode & 0o777;
  const fileMode = fs.statSync(first.cacheFile).mode & 0o777;
  check("the cache directory is private to the user", directoryMode === 0o700, directoryMode.toString(8));
  check("the cache file is private to the user", fileMode === 0o600, fileMode.toString(8));
}

const second = codeCache.prepare(shellEntry, { cacheDir });
check("second compile of the same shell hits", second.status === "hit", `${second.status}/${second.reason}`);
check("the hit reuses the same cache file", second.cacheFile === first.cacheFile);

fs.appendFileSync(shellEntry, "\n// probe: one changed byte makes the old cache ineligible\n");
const changed = codeCache.prepare(shellEntry, { cacheDir });
check("a changed shell source is a miss", changed.status === "miss", `${changed.status}/${changed.reason}`);
check("the changed source gets a new cache file", changed.cacheFile !== first.cacheFile);
check("the changed source then hits", codeCache.prepare(shellEntry, { cacheDir }).status === "hit");

// A damaged cache must not stop the start: it is a miss and is written again.
fs.writeFileSync(changed.cacheFile, Buffer.from("not a code cache"));
const corrupt = codeCache.prepare(shellEntry, { cacheDir });
check("a corrupt cache is a miss, not an error", corrupt.status === "miss", `${corrupt.status}/${corrupt.reason}`);
check("the corrupt cache was reported as corrupt", corrupt.reason === "corrupt", corrupt.reason);
check("after rewriting, the same source hits again", codeCache.prepare(shellEntry, { cacheDir }).status === "hit");

// A cache the caller cannot place (no directory) degrades to a plain compile.
const noDirectory = codeCache.prepare(shellEntry, { cacheDir: "" });
check("no cache directory compiles without a cache", noDirectory.status === "unavailable", noDirectory.status);

// A network location is refused: cache code data is executable-equivalent.
const shared = codeCache.prepare(shellEntry, { cacheDir: "\\\\server\\share\\nexon-cache" });
check("a network cache directory is refused", shared.status === "unavailable",
  `${shared.status}/${shared.reason}`);
check("the refusal names the network path", ["network", "relative"].includes(shared.reason), shared.reason);

if (process.platform === "win32") {
  // Node cannot read a Windows ACL, so the check that replaces it is containment in the user's own
  // LocalAppData: a local share or a mapped network drive is refused even though it looks absolute.
  const localShare = codeCache.prepare(shellEntry, {
    cacheDir: path.join(String(process.env.ProgramData || "C:\\ProgramData"), "nexon-cache"),
  });
  check("a shared directory outside LocalAppData is refused", localShare.status === "unavailable",
    `${localShare.status}/${localShare.reason}`);
  check("the refusal names LocalAppData", localShare.reason === "outside-local-app-data", localShare.reason);
  const mappedDrive = codeCache.prepare(shellEntry, { cacheDir: "Z:\\nexon-cache" });
  check("a mapped network drive is refused", mappedDrive.status === "unavailable",
    `${mappedDrive.status}/${mappedDrive.reason}`);
  check("the mapped drive is outside LocalAppData", mappedDrive.reason === "outside-local-app-data",
    mappedDrive.reason);
}

// The switch turns everything off.
const disabled = codeCache.prepare(shellEntry, { cacheDir, enabled: false });
check("the switch disables the cache", disabled.status === "disabled", disabled.status);

// The compiled script really runs with the cached bytes.
const fixture = path.join(root, "fixture.js");
fs.writeFileSync(fixture, "module.exports = { answer: 40 + 2 };\n");
const fixtureMiss = codeCache.prepare(fixture, { cacheDir });
const fixtureHit = codeCache.prepare(fixture, { cacheDir });
check("a fixture compiles first", fixtureMiss.status === "miss", fixtureMiss.status);
check("the fixture hits from cache", fixtureHit.status === "hit", fixtureHit.status);
check("the cached fixture still runs", runScript(fixtureHit.script, fixture).answer === 42);

// A cache with a genuine header but swapped code data must not be used: V8 accepts the payload by length,
// the header digest is what notices the swap, and the start falls back to compiling the real source.
const original = fs.readFileSync(fixtureHit.cacheFile);
const begin = payloadOffset(original);
const attacker = Buffer.alloc(original.length - begin, 0x41);
check("the forged payload has the original length", attacker.length === original.length - begin);
fs.writeFileSync(fixtureHit.cacheFile, Buffer.concat([original.subarray(0, begin), attacker]));
const swapped = codeCache.prepare(fixture, { cacheDir });
check("a swapped same-length payload is not used", swapped.status !== "hit", `${swapped.status}/${swapped.reason}`);
check("the swap is reported by the digest", swapped.reason === "digest", swapped.reason);
check("the script under a swapped cache comes from the source", runScript(swapped.script, fixture).answer === 42);
check("the swapped cache is replaced", codeCache.prepare(fixture, { cacheDir }).status === "hit");

// An older cache format (a header field the next version no longer writes) is refused too.
const outdated = Buffer.from(fs.readFileSync(fixtureHit.cacheFile));
const marker = Buffer.from('"format":2');
const at = outdated.indexOf(marker);
outdated[at + marker.length - 1] = 0x31;
fs.writeFileSync(fixtureHit.cacheFile, outdated);
const previous = codeCache.prepare(fixture, { cacheDir });
check("an old cache format is not used", previous.status !== "hit", `${previous.status}/${previous.reason}`);
check("the old format is named as the reason", previous.reason === "format", previous.reason);
check("the old format is rewritten", codeCache.prepare(fixture, { cacheDir }).status === "hit");

// Repeated source changes must not grow the directory without bound.
for (let index = 0; index < 6; index += 1) {
  const extra = path.join(root, `fixture-${index}.js`);
  fs.writeFileSync(extra, `module.exports = { index: ${index} };\n`);
  codeCache.prepare(extra, { cacheDir });
}
const kept = fs.readdirSync(cacheDir).filter((name) => /^main-[0-9a-f]{32}\.v8cache$/.test(name)).length;
check("repeated source changes keep the cache bounded", kept <= 4, `${kept} files`);

if (process.argv.includes("--launch")) {
  const electron = require("electron");
  const launch = () => new Promise((resolve) => {
    const child = spawn(electron, [path.join(__dirname, "..")], {
      env: {
        ...process.env,
        NEXON_DESKTOP_SMOKE: "1",
        NEXON_CODE_CACHE_LOG: "1",
        NEXON_CODE_CACHE_DIR: path.join(root, "electron-cache"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.stdout.on("data", (chunk) => { out += chunk; });
    const timer = setTimeout(() => child.kill(), 180000);
    child.on("exit", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
  (async () => {
    const one = await launch();
    check("first app start exits cleanly", one.code === 0, `exit ${one.code}`);
    check("first app start reports a cache miss", /code cache: miss/.test(one.err),
      (one.err.match(/code cache: \w+/g) || []).join(", "));
    const two = await launch();
    check("second app start exits cleanly", two.code === 0, `exit ${two.code}`);
    check("second app start reports a cache hit", /code cache: hit/.test(two.err),
      (two.err.match(/code cache: \w+/g) || []).join(", "));
    if (failures) {
      console.error("--- launch stderr (first) ---\n" + one.err.slice(-2000));
      console.error("--- launch stderr (second) ---\n" + two.err.slice(-2000));
    }
    finish();
  })();
} else {
  finish();
}

function finish() {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* a temp directory */ }
  console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
}
