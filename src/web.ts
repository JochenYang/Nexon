import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BUILD_ID, startServer, VERSION } from "./server.js";
import { nexonHome, withFileLock } from "./session.js";
import {
  assertFileRestricted,
  atomicWriteJson,
  fileRestrictedWithin,
} from "./providers/store.js";

const webFile = (home: string) => path.join(home, "web.json");

export interface WebRecord {
  url: string;
  pid: number;
  started: number;
  /** Random per-start identity; distinguishes a reused PID from the daemon that wrote the record. */
  startToken?: string;
}

/** A fresh identity for one daemon instance. */
export function newStartToken(): string {
  return crypto.randomBytes(16).toString("hex");
}

/** Whether a record names the same daemon instance as `identity`. Old records without a token are matched by pid. */
export function isSameDaemonInstance(
  record: WebRecord | null | undefined,
  identity: { pid: number; startToken?: string },
): boolean {
  if (!record) return false;
  if (Number(record.pid) !== identity.pid) return false;
  if (typeof record.startToken === "string" && record.startToken !== "") {
    return identity.startToken === record.startToken;
  }
  return true;
}

export interface WebRead {
  record: WebRecord | null;
  /** Why an existing record was not reused (its permissions could not be verified). */
  warning: string | null;
}

/** The record as stored. Its permissions are checked separately, once it is worth using. */
function storedRecord(home: string): WebRecord | null {
  let text: string;
  try {
    text = fs.readFileSync(webFile(home), "utf8");
  } catch {
    return null;
  }
  try {
    const raw: unknown = JSON.parse(text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const row = raw as Record<string, unknown>;
    if (typeof row.url !== "string") return null;
    const record: WebRecord = {
      url: row.url,
      pid: typeof row.pid === "number" && Number.isFinite(row.pid) ? row.pid : 0,
      started: typeof row.started === "number" && Number.isFinite(row.started) ? row.started : 0,
    };
    // Records written before startToken existed remain valid and are identified by pid alone.
    if (typeof row.startToken === "string" && row.startToken !== "") record.startToken = row.startToken;
    return record;
  } catch {
    return null;
  }
}

/** The record once its permissions are proven, or the reason it must not be used. */
function verifiedRecord(home: string, record: WebRecord | null): WebRead {
  if (!record) return { record: null, warning: null };
  const file = webFile(home);
  // The address carries the token, so a record whose permissions cannot be proven is not reused.
  try {
    assertFileRestricted(file);
  } catch (err) {
    return {
      record: null,
      warning: `nexon web: not reusing ${file}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { record, warning: null };
}

/** Read `web.json`, refusing a record whose permissions cannot be proven. Exported for tests. */
export function readWebRecord(home: string): WebRead {
  return verifiedRecord(home, storedRecord(home));
}

/** Whether a server recorded in web.json still answers, and what build/busy state it reports. */
async function alive(record: WebRecord): Promise<{ ok: boolean; busy: boolean; build: string; startToken?: string }> {
  try {
    const url = new URL(record.url);
    const reply = await fetch(`${url.origin}/api/ping`, {
      headers: { Authorization: `Bearer ${url.searchParams.get("token")}` },
      signal: AbortSignal.timeout(3000),
    });
    if (!reply.ok) return { ok: false, busy: false, build: "" };
    const data = (await reply.json()) as { busy?: boolean; build?: unknown; startToken?: unknown };
    return {
      ok: true,
      busy: Boolean(data.busy),
      build: typeof data.build === "string" ? data.build : "",
      ...(typeof data.startToken === "string" && data.startToken !== "" ? { startToken: data.startToken } : {}),
    };
  } catch {
    return { ok: false, busy: false, build: "" };
  }
}

/** Ask an outdated idle daemon to close so a fresh build can take over its port record. */
async function retireDaemon(record: WebRecord): Promise<void> {
  try {
    const url = new URL(record.url);
    await fetch(`${url.origin}/api/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    // Already unreachable; the probe below confirms whether it exited.
  }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (!(await listening(record))) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // Still answering after the polite request: end the recorded process so the fresh daemon does
  // not run beside an old one that never let go of its port. The ping carries the instance's
  // startToken: a record whose PID was reused or edited must never signal an unrelated process.
  if (await listening(record)) {
    const identity = await alive(record);
    const sameInstance = identity.ok && (record.startToken
      ? identity.startToken === record.startToken
      : identity.startToken === undefined);
    if (sameInstance) {
      try { process.kill(record.pid, "SIGTERM"); } catch { /* already gone */ }
    }
  }
}

/** The script that runs this CLI: dist/cli.js when built, src/cli.ts under tsx. */
function entry(): { command: string; args: string[] } {
  if (process.env.NEXON_CLI) return { command: process.execPath, args: [process.env.NEXON_CLI, "web", "--daemon"] };
  const here = path.dirname(fileURLToPath(import.meta.url));
  const compiled = path.join(here, "cli.js");
  if (fs.existsSync(compiled)) return { command: process.execPath, args: [compiled, "web", "--daemon"] };
  return { command: process.execPath, args: ["--import", "tsx", path.join(here, "cli.ts"), "web", "--daemon"] };
}

interface Background {
  url: string;
  stale: boolean;
  /** Whether this call spawned the daemon, so the caller may stop it later. */
  started: boolean;
  /** The daemon process this call started, or the one recorded in web.json: the only process the caller may stop. */
  pid: number;
  /** The recorded instance identity; absent for records written before startToken existed. */
  startToken?: string;
}

/**
 * How long the handshake waits for the permission inspection of a record left by an earlier run.
 * Past it the record is not reused and a fresh daemon is started instead: slower, but it always
 * starts. PowerShell takes about a second on an idle machine and several on a busy one; a budget
 * that a loaded machine can miss turns one healthy service into two, and the abandoned one keeps
 * running. Eight seconds still leaves the desktop's own 45-second start-up bound untouched.
 */
const INSPECT_BUDGET_MS = 8_000;

/**
 * Whether a service of this kind answers at the record's origin. The probe carries no token: the
 * token is only sent once the record's permissions are proven, so a record somebody rewrote cannot
 * use this handshake to collect it.
 */
async function listening(record: WebRecord): Promise<boolean> {
  try {
    const url = new URL(record.url);
    const reply = await fetch(`${url.origin}/api/ping`, { signal: AbortSignal.timeout(3000) });
    // Without a sign-in the service refuses (its one answer to a request that carries no token);
    // anything else is not this service.
    return reply.status === 403;
  } catch {
    return false;
  }
}

/**
 * A record left by an earlier run, once it is known to be served and its permissions are proven, or
 * the reason it must not be used. The inspection starts PowerShell, which takes about a second on
 * an idle machine and far longer on a loaded one; it runs only for a service that already answered,
 * and the wait for it is bounded. An earlier version ran it synchronously on every 200 ms poll, and
 * a loaded machine turned every desktop start into a 45-second timeout.
 */
async function reusable(home: string, record: WebRecord | null): Promise<WebRead & { stale?: boolean }> {
  if (!record || !(await listening(record))) return { record: null, warning: null };
  const file = webFile(home);
  // The address carries the token, so a record left behind is reused only once its permissions are proven.
  if (!(await fileRestrictedWithin(file, INSPECT_BUDGET_MS))) {
    return {
      record: null,
      warning: `nexon web: not reusing ${file}: its permissions could not be verified within `
        + `${INSPECT_BUDGET_MS / 1000} seconds; starting a new service instead.`,
    };
  }
  const status = await alive(record);
  if (!status.ok) return { record: null, warning: null };
  // An idle daemon from an older build is retired cleanly so newly built routes are served at once.
  if (status.build !== BUILD_ID) {
    if (!status.busy) {
      await retireDaemon(record);
      return { record: null, warning: null };
    }
    return { record, warning: null, stale: true };
  }
  return { record, warning: null };
}

async function existingBackground(home: string): Promise<Background | null> {
  const running = await reusable(home, storedRecord(home));
  if (running.warning) process.stderr.write(running.warning + "\n");
  if (!running.record) return null;
  return {
    url: running.record.url,
    stale: running.stale === true,
    started: false,
    pid: Number(running.record.pid) || 0,
    ...(running.record.startToken === undefined ? {} : { startToken: running.record.startToken }),
  };
}

async function ensureBackground(): Promise<Background> {
  const home = nexonHome();
  const reused = await existingBackground(home);
  if (reused) return reused;
  const run = entry();
  // The daemon's stdout carries its address to this process alone, over a pipe no other account can
  // write to: the address is taken from there, never from `web.json`, which anyone who can write the
  // home folder could replace during this handshake. Its stderr is piped through as well: an ACL
  // failure on `web.json` is printed there, and swallowing it would turn a clear error into a
  // 45-second timeout.
  const childEnv: NodeJS.ProcessEnv = { ...process.env, NEXON_HOME: home };
  // `home` already names the active profile folder; letting the child see NEXON_PROFILE too would
  // make it apply the profile a second time and write under `<home>/profiles/<name>`.
  delete childEnv.NEXON_PROFILE;
  const child = spawn(run.command, run.args, {
    detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, cwd: process.cwd(),
    env: childEnv,
  });
  const daemonPid = child.pid ?? 0;
  let announced = "";
  let announcedToken = "";
  let out = "";
  const readAnnouncement = (chunk: Buffer) => {
    out = (out + chunk.toString()).slice(0, 4_096);
    // The address is the first JSON line; anything the runtime printed before it is skipped.
    const line = out.split("\n").find((candidate) => candidate.trim().startsWith("{"));
    if (line === undefined) return;
    try {
      const parsed = JSON.parse(line) as { url?: unknown; startToken?: unknown };
      if (typeof parsed.url === "string") announced = parsed.url;
      if (typeof parsed.startToken === "string" && parsed.startToken !== "") announcedToken = parsed.startToken;
    } catch {
      // Not the address yet.
    }
  };
  child.stdout?.on("data", readAnnouncement);
  // The daemon goes on living after this process; the pipe is let go once it has served its purpose.
  const release = () => {
    child.stdout?.removeListener("data", readAnnouncement);
    child.stdout?.destroy();
  };
  let tail = "";
  let exitCode: number | null = null;
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    tail = (tail + text).slice(-4_000);
    process.stderr.write(text);
  });
  child.on("exit", (code) => { exitCode = code ?? -1; });
  // A spawn failure must not crash the caller; the timeout below reports it.
  child.on("error", (err) => {
    tail = `${tail}\n${err.message}`.slice(-4_000);
    exitCode = exitCode ?? -1;
  });
  child.unref();
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (announced !== "" && (await alive({ url: announced, pid: daemonPid, started: 0 })).ok) {
      release();
      return {
        url: announced,
        stale: false,
        started: true,
        pid: daemonPid,
        ...(announcedToken === "" ? {} : { startToken: announcedToken }),
      };
    }
    // A daemon that has exited cannot announce anything any more; waiting out the deadline would only
    // bury the reason it printed behind a timeout.
    if (exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  release();
  // Nothing will use a daemon that never answered, and it is this call's own child.
  if (exitCode === null) child.kill();
  const detail = tail.trim() === "" ? "" : `\n${tail.trim()}`;
  throw new Error(
    `The local service did not start in 45 seconds.`
    + (exitCode === null ? " The daemon is still running but did not answer." : ` The daemon exited with code ${exitCode}.`)
    + detail,
  );
}

/**
 * Removes the record when it still belongs to this daemon. A file another process wrote is left
 * alone: stopping this process must never delete the address of a service that is still running.
 */
export function removeWebRecord(home: string, pid: number = process.pid, startToken?: string): void {
  try {
    const file = webFile(home);
    if (!fs.existsSync(file)) return;
    withFileLock(file, () => {
      const record = storedRecord(home);
      if (record && !isSameDaemonInstance(record, { pid, startToken })) return;
      fs.unlinkSync(file);
    });
  } catch {
    // Already gone, or written by somebody else.
  }
}

/** Write `web.json` with its ACL applied before the token is written. Exported for tests. */
export function writeWebRecord(home: string, url: string, startToken: string = newStartToken()): WebRecord {
  const record: WebRecord = { url, pid: process.pid, started: Date.now(), startToken };
  const file = webFile(home);
  // The address carries the token: the temp file is created EMPTY, its ACL is tightened, and only
  // then is the token written, so plaintext never exists under an inherited ACL. On POSIX the mode
  // is applied by `open`. A file that cannot be protected is never renamed into place.
  try {
    // Only the file carries the secret. Tightening the home directory's ACL here would propagate
    // through every session file and stall startup for seconds on a large home; the temp file is
    // restricted before the token is written and renamed into place instead.
    withFileLock(file, () => {
      atomicWriteJson(file, record, 0o600, { secureWindows: true });
    });
  } catch (err) {
    throw new Error(
      `cannot protect ${file}, which carries the local service token: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return record;
}

/**
 * The desktop reads the daemon's one line and goes away, which closes its end of the pipes. A
 * later write to them must not take this process down; any other write error is still fatal.
 */
function surviveClosedPipe(stream: NodeJS.WriteStream): void {
  stream.on("error", (err) => {
    if ((err as NodeJS.ErrnoException).code !== "EPIPE") throw err;
  });
}

/** `nexon web`: the page in a browser, or the background service the desktop app asks for. */
export async function runWeb(args: string[]): Promise<void> {
  const flag = (name: string) => args.includes(name);
  const value = (name: string) => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  if (flag("--background")) {
    if (flag("--exit-with-parent")) {
      // The desktop starts this process with a pipe on stdin and keeps its end open. When the
      // window is killed that pipe closes, and this process exits without leaving an orphan.
      surviveClosedPipe(process.stdout);
      surviveClosedPipe(process.stderr);
      const home = nexonHome();
      let service: Background | null;
      try {
        service = await existingBackground(home);
      } catch (err) {
        console.error(`nexon web: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
        return;
      }
      if (service) {
        // Another service answered; this handshake process has no reason to stay alive.
        await new Promise<void>((resolve) => process.stdout.write(JSON.stringify(service) + "\n", () => resolve()));
        process.exit(process.exitCode ?? 0);
      }
      let running: Awaited<ReturnType<typeof startServer>> | null = null;
      const startToken = newStartToken();
      try {
        running = await startServer({ port: 0, startToken });
        writeWebRecord(home, running.url, startToken);
      } catch (err) {
        if (running) {
          running.hub.close();
          running.http.close();
        }
        console.error(`nexon web: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
        return;
      }
      const started: Background = {
        url: running.url,
        stale: false,
        started: true,
        pid: process.pid,
        startToken,
      };
      await new Promise<void>((resolve) => process.stdout.write(JSON.stringify(started) + "\n", () => resolve()));
      keepServing(running, home, { watchParent: true, startToken });
      return;
    }
    let service: Background;
    try {
      service = await ensureBackground();
    } catch (err) {
      // The daemon's own stderr was already forwarded; this line says what failed.
      console.error(`nexon web: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }
    // The caller exits as soon as this returns, and a pipe write on Windows is asynchronous: wait
    // for the address to be out of the process before handing control back. A caller that already
    // closed its end gets no address; it must not get a crash either.
    surviveClosedPipe(process.stdout);
    await new Promise<void>((resolve) => process.stdout.write(JSON.stringify(service) + "\n", () => resolve()));
    return;
  }
  const port = Number(value("--port") || 0) || 0;
  const home = nexonHome();
  const startToken = newStartToken();
  let running: Awaited<ReturnType<typeof startServer>> | null = null;
  try {
    running = await startServer({ port, startToken });
    writeWebRecord(home, running.url, startToken);
  } catch (err) {
    if (running) {
      running.hub.close();
      running.http.close();
    }
    console.error(`nexon web: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }
  if (!running) return;
  const record = { url: running.url, version: VERSION, startToken };
  if (flag("--daemon") || flag("--json")) {
    process.stdout.write(JSON.stringify(record) + "\n");
    if (flag("--daemon")) {
      // The caller reads this one line and goes away (see `surviveClosedPipe`); anything the
      // service may later report on stderr goes to the same closed pipe.
      surviveClosedPipe(process.stdout);
      surviveClosedPipe(process.stderr);
    }
  } else {
    process.stdout.write(`Nexon ${VERSION} is at ${running.url}\n`
      + "It answers this machine only, and only someone with this address. Ctrl-C stops it.\n");
    if (!flag("--no-open")) {
      const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
      try {
        spawn(opener, [running.url], { stdio: "ignore", detached: true, windowsHide: false }).unref();
      } catch {
        // No opener: the address is printed above.
      }
    }
  }

  keepServing(running, home, { watchParent: flag("--exit-with-parent"), startToken });
}

/**
 * Runs a server started in this process until it is stopped: /api/shutdown, a signal, the idle
 * limit, or — with `watchParent` — the closing of the stdin pipe the desktop started it with.
 */
function keepServing(
  running: Awaited<ReturnType<typeof startServer>>,
  home: string,
  opts: { watchParent?: boolean; startToken?: string } = {},
): void {
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(idle);
    removeWebRecord(home, process.pid, opts.startToken);
    // Close the hub first (background tasks, terminals, the computer helper and MCP children), then
    // the listener. The old path exited on the HTTP callback before MCP transports finished
    // closing, which could leave their child processes behind.
    const closing = Promise.resolve(running.hub.close()).catch(() => undefined);
    try {
      running.http.close(() => {});
      running.http.closeAllConnections?.();
    } catch { /* already closed */ }
    // A hard deadline: a child that refuses to close must not keep the app open.
    const deadline = setTimeout(() => process.exit(0), 2000);
    deadline.unref();
    void closing.then(() => process.exit(0));
  };
  // The desktop asks the service to close through /api/shutdown; the process must exit too, or
  // the stdin pipe would keep it alive after its record is gone.
  const shutdown = running.hub.onShutdown;
  running.hub.onShutdown = () => {
    shutdown?.();
    stop();
  };
  // The background service ends by itself once nothing has asked for it for ten minutes.
  const idle = setInterval(() => {
    if (Date.now() - running.hub.lastActive < 10 * 60_000 || running.hub.busy()) return;
    stop();
  }, 30_000);
  idle.unref();
  if (opts.watchParent) {
    // stdin is the pipe the parent (the desktop shell) holds open. Its closing is the parent gone.
    try {
      process.stdin.resume();
      process.stdin.on("end", stop);
      process.stdin.on("close", stop);
      process.stdin.on("error", stop);
    } catch {
      stop();
    }
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
