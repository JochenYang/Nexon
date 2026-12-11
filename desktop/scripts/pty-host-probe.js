// Proves the out-of-process terminal host works, without starting Electron.
//
//   node desktop/scripts/pty-host-probe.js
//
// The harness (pty-host-probe-harness.ts) runs under tsx in its own process and drives real shells
// through `src/pty.ts`: streaming, resize, killing the host, the cooldown refork, and a terminal
// on the reforged host. It then exits with a terminal still open so this driver can check that the
// host and the shell it owns go away with their parent.
const { spawn } = require("node:child_process");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = path.join(__dirname, "..", "..");
const harness = path.join(__dirname, "pty-host-probe-harness.ts");
const loader = pathToFileURL(require.resolve("tsx")).href;
const timeoutMs = 120000;
let failures = 0;

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  [${detail}]` : ""}`);
  if (!ok) failures += 1;
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists and belongs to another account.
    return error?.code === "EPERM";
  }
}

async function gone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !alive(pid);
}

function runHarness() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", loader, harness], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
    }, timeoutMs);
    timer.unref();
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      // tsx or node's own failures belong in the console; shell output is not on stderr.
      process.stderr.write(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

function reportOf(stdout) {
  const line = stdout.split(/\r?\n/).filter((row) => row.startsWith("NEXON_PTY_PROBE ")).pop();
  if (!line) return null;
  try {
    return JSON.parse(line.slice("NEXON_PTY_PROBE ".length));
  } catch {
    return null;
  }
}

(async () => {
  console.log("terminal host probe: real shells, no Electron window");
  const run = await runHarness();
  for (const line of run.stdout.split(/\r?\n/)) {
    if (line && !line.startsWith("NEXON_PTY_PROBE ")) console.log(line);
  }
  const report = reportOf(run.stdout);
  check("the harness completed", run.code === 0 && report !== null,
    `exit ${run.code}${run.stderr.trim() ? `, stderr ${run.stderr.trim().slice(-400)}` : ""}`);
  if (!report) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  facts(report.facts);
  check("the harness reported every check as passed", report.ok === true, String(report.failure || ""));

  // The harness left its last terminal open and then exited. Its host is a grandchild of this
  // driver: if the host did not follow its parent, it is still alive now.
  const hostPid = Number(report.facts.hostPidBeforeExit) || 0;
  const shellPid = Number(report.facts.shellPidBeforeExit) || 0;
  if (hostPid) check("the host exits when its parent process exits", await gone(hostPid, 5000), `pid ${hostPid}`);
  else check("the host exits when its parent process exits", false, "the harness reported no host pid");
  if (shellPid) check("the shell does not outlive the host", await gone(shellPid, 5000), `pid ${shellPid}`);
  else check("the shell does not outlive the host", false, "the harness reported no shell pid");

  console.log(failures === 0
    ? "\nterminal host probe: all checks passed"
    : `\nterminal host probe: ${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
  console.error(`terminal host probe crashed: ${error?.stack || error}`);
  process.exit(1);
});

function facts(values) {
  if (!values || typeof values !== "object") return;
  const summary = [
    ["host before kill", values.hostPidBeforeKill],
    ["host after first refork", values.hostPidAfterFirstRefork],
    ["host after second refork", values.hostPidAfterSecondRefork],
    ["first refork", values.firstReforkDelayMs === undefined ? "" : `${values.firstReforkDelayMs} ms`],
    ["second refork", values.secondReforkDelayMs === undefined ? "" : `${values.secondReforkDelayMs} ms`],
    ["streaming gap", values.streamGapMs === undefined ? "" : `${values.streamGapMs} ms`],
    ["resize", values.resizeOutput],
    ["host starts", values.starts],
    ["pongs", values.pongs],
  ].filter(([, value]) => value !== undefined && value !== null && value !== "");
  if (summary.length) console.log(`facts: ${summary.map(([key, value]) => `${key}=${value}`).join(", ")}`);
}
