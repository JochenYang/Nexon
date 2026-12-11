// The scenario half of `pty-host-probe.js`: it runs through tsx so it can import `src/pty.ts`
// directly. Every terminal here is a real shell on this machine; no Electron window is started.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PtyTerminal, listShells, ptyAvailable, ptyHostStatus } from "../../src/pty.js";

type Check = { name: string; ok: boolean; detail: string };

const checks: Check[] = [];
const facts: Record<string, unknown> = {};

function check(name: string, ok: boolean, detail = ""): boolean {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  [${detail}]` : ""}`);
  return ok;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil<T>(label: string, timeoutMs: number, probe: () => T | null | undefined | false): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value) return value;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** The terminal has printed something; the first prompt differs per shell, so no prompt text is assumed. */
async function waitForOutput(term: PtyTerminal, timeoutMs = 20000): Promise<void> {
  await waitUntil("the shell to print something", timeoutMs, () => term.read(0).output.length > 0);
}

/** Wait for a marker in the output written after `after`; the command echo never contains it. */
async function waitForMarker(term: PtyTerminal, marker: string, after: number, timeoutMs = 20000): Promise<number> {
  await waitUntil(`output ${marker}`, timeoutMs, () => term.read(after).output.includes(marker));
  return Date.now();
}

function shellPid(term: PtyTerminal): number | null {
  return term.pid;
}

async function scenario(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-pty-host-probe-"));
  facts.dir = dir;
  check("node-pty loads and a POSIX shell exists", ptyAvailable() && Boolean(posix), String(posix?.file ?? "none"));
  if (!ptyAvailable() || !posix) throw new Error("this machine cannot run a real pty shell");

  // A login shell: its own profile files load, exactly as the terminal panel would start it.
  const termA = new PtyTerminal(dir, "pty-host-probe", "stream", { shell: posix.id, cols: 80, rows: 24, prompt: false });
  try {
    await waitForOutput(termA);
    check("a real shell prints through the host", true);

    // Resize is a hard requirement of the terminal: the new size must reach the pty, not just xterm.
    const beforeResize = termA.read(0).cursor;
    termA.resize(120, 40);
    termA.write("stty size\r");
    await waitUntil("the resized pty size", 15000,
      () => /(^|\D)40 120(\D|$)/.test(termA.read(beforeResize).output));
    const resized = termA.read(beforeResize).output.match(/(^|\D)(40 120)(\D|$)/);
    facts.resizeOutput = resized?.[2] ?? "";
    check("resize(120, 40) reaches the pty", facts.resizeOutput === "40 120", String(facts.resizeOutput));

    // Streaming: the first half must arrive while the command is still sleeping. If the host
    // buffered the whole command, both markers would arrive together after the sleep.
    const beforeStream = termA.read(0).cursor;
    termA.write("printf 'FIRS''TMARK\\n'; sleep 2; printf 'SECO''NDMARK\\n'\r");
    const firstAt = await waitForMarker(termA, "FIRSTMARK", beforeStream);
    const secondAt = await waitForMarker(termA, "SECONDMARK", beforeStream);
    const gap = secondAt - firstAt;
    facts.streamGapMs = gap;
    check("output streams while the command runs", gap >= 1500, `${gap} ms between the two markers`);

    const statusA = ptyHostStatus();
    facts.hostPidBeforeKill = statusA.pid;
    facts.shellPidBeforeKill = shellPid(termA);
    check("the host is a ready separate process", Boolean(statusA.pid) && statusA.ready,
      `pid ${statusA.pid ?? "-"}, starts ${statusA.starts}`);
    check("the host is not this process", statusA.pid !== process.pid,
      `host ${String(statusA.pid)}, parent ${process.pid}`);
    check("the shell has a pid from the host", Number.isInteger(termA.pid), String(termA.pid));
    check("the shell is not the host", termA.pid !== statusA.pid,
      `shell ${String(termA.pid)}, host ${String(statusA.pid)}`);

    // Kill the host. The shell dies with it, so the terminal must report the loss instead of
    // pretending to be alive; the supervisor then waits out its cooldown before a new host.
    const killedAt = Date.now();
    process.kill(statusA.pid as number, "SIGTERM");
    await waitUntil("the old terminal to report its host died", 10000, () => termA.read(0).exit !== null);
    const afterKill = await waitUntil("the host to be gone", 10000, () => {
      const status = ptyHostStatus();
      return status.pid === null ? status : null;
    });
    check("killing the host ends its terminals", termA.read(0).exit !== null, `exit ${String(termA.read(0).exit)}`);
    check("the watchdog sets a cooldown", afterKill.cooldownUntil > killedAt,
      `${afterKill.cooldownUntil - killedAt} ms`);

    // The refork is automatic after the cooldown, without a new terminal request.
    const firstRefork = await waitUntil("the host to refork", 20000, () => {
      const status = ptyHostStatus();
      return status.pid !== null && status.pid !== statusA.pid && status.ready ? status : null;
    });
    const firstDelay = Date.now() - killedAt;
    facts.firstReforkDelayMs = firstDelay;
    facts.hostPidAfterFirstRefork = firstRefork.pid;
    check("the watchdog reforks after the cooldown", firstDelay >= 800, `${firstDelay} ms`);
    check("the reforged host is a different process", firstRefork.pid !== statusA.pid,
      `${String(statusA.pid)} -> ${String(firstRefork.pid)}`);

    // A new terminal on the reforked host must be usable: a real prompt and a real command.
    const termB = new PtyTerminal(dir, "pty-host-probe", "reforked", { shell: posix.id, prompt: false });
    await waitForOutput(termB);
    const beforeEcho = termB.read(0).cursor;
    termB.write('echo "REF""ORKOK"\r');
    await waitForMarker(termB, "REFORKOK", beforeEcho);
    facts.reforkedOutput = termB.read(0).output.slice(-120);
    check("a terminal is usable after the refork", termB.read(0).output.includes("REFORKOK"));

    // Kill again inside the healthy window: the second cooldown must be longer, so a host that
    // keeps dying cannot be restarted in a tight loop.
    const statusB = ptyHostStatus();
    const killedAgainAt = Date.now();
    process.kill(statusB.pid as number, "SIGTERM");
    await waitUntil("the second terminal to report its host died", 10000, () => termB.read(0).exit !== null);
    await waitUntil("the second host to be gone", 10000, () => ptyHostStatus().pid === null);
    const secondRefork = await waitUntil("the second refork", 25000, () => {
      const status = ptyHostStatus();
      return status.pid !== null && status.pid !== statusB.pid && status.ready ? status : null;
    });
    const secondDelay = Date.now() - killedAgainAt;
    facts.secondReforkDelayMs = secondDelay;
    facts.hostPidAfterSecondRefork = secondRefork.pid;
    check("a second crash waits longer (cooldown grows)", secondDelay >= 1800, `${secondDelay} ms`);

    // A third terminal proves the terminal service is not blank after the second refork. This
    // one is deliberately left open: the driver checks that the host and its shell exit when
    // this harness process ends, which is the no-orphan half of the probe.
    const termC = new PtyTerminal(dir, "pty-host-probe", "final", { shell: posix.id, prompt: false });
    await waitForOutput(termC);
    const beforeThird = termC.read(0).cursor;
    termC.write('echo "THI""RDOK"\r');
    await waitForMarker(termC, "THIRDOK", beforeThird);
    facts.finalOutput = termC.read(0).output.slice(-120);
    facts.hostPidBeforeExit = ptyHostStatus().pid;
    facts.shellPidBeforeExit = termC.pid;
    check("a terminal is usable after the second refork", termC.read(0).output.includes("THIRDOK"));

    // The watchdog ping runs every five seconds; wait for one answer so the check is not a race
    // against whichever refork happened last.
    const pongDeadline = Date.now() + 8000;
    while (Date.now() < pongDeadline && ptyHostStatus().pongs === 0) await sleep(100);
    const finalStatus = ptyHostStatus();
    facts.starts = finalStatus.starts;
    facts.pongs = finalStatus.pongs;
    facts.failures = finalStatus.failures;
    check("the host answered ping/pong", finalStatus.pongs > 0, `${finalStatus.pongs} pong(s)`);
    check("every refork started a new host process", finalStatus.starts >= 3, `${finalStatus.starts} start(s)`);
    check("the last host is still running for the exit check", finalStatus.pid !== null && finalStatus.ready,
      `pid ${String(finalStatus.pid)}`);
  } finally {
    // The last terminal stays open on purpose for the exit check. Everything else is closed so
    // this scenario does not leave shells behind even when an assertion throws.
    try { termA.close(); } catch { /* already gone */ }
  }
}

const posix = listShells().find((shell) => shell.kind === "bash" || shell.kind === "posix") ?? null;

async function main(): Promise<void> {
  let failure = "";
  try {
    await scenario();
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    check("the scenario completes", false, failure);
  }
  const ok = checks.length > 0 && checks.every((entry) => entry.ok) && !failure;
  const report = { ok, failure, checks, facts };
  fs.writeSync(1, `NEXON_PTY_PROBE ${JSON.stringify(report)}\n`);
  process.exit(ok ? 0 : 1);
}

void main();
