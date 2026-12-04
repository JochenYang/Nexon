import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startServer, VERSION } from "./server.js";
import { nexonHome } from "./session.js";

const webFile = (home: string) => path.join(home, "web.json");

interface WebRecord {
  url: string;
  pid: number;
  started: number;
}

function readWeb(home: string): WebRecord | null {
  try {
    const raw = JSON.parse(fs.readFileSync(webFile(home), "utf8"));
    return raw && typeof raw.url === "string" ? (raw as WebRecord) : null;
  } catch {
    return null;
  }
}

/** Whether a server recorded in web.json still answers, and whether it is busy. */
async function alive(record: WebRecord): Promise<{ ok: boolean; busy: boolean }> {
  try {
    const url = new URL(record.url);
    const reply = await fetch(`${url.origin}/api/ping`, {
      headers: { Authorization: `Bearer ${url.searchParams.get("token")}` },
      signal: AbortSignal.timeout(3000),
    });
    if (!reply.ok) return { ok: false, busy: false };
    const data = (await reply.json()) as { busy?: boolean };
    return { ok: true, busy: Boolean(data.busy) };
  } catch {
    return { ok: false, busy: false };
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

async function ensureBackground(): Promise<{ url: string; stale: boolean }> {
  const home = nexonHome();
  const existing = readWeb(home);
  if (existing) {
    const state = await alive(existing);
    if (state.ok) return { url: existing.url, stale: false };
  }
  const run = entry();
  const child = spawn(run.command, run.args, {
    detached: true, stdio: "ignore", windowsHide: true, cwd: process.cwd(),
    env: { ...process.env, NEXON_HOME: home },
  });
  child.unref();
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const record = readWeb(home);
    if (record && (!existing || record.started > existing.started)) {
      const state = await alive(record);
      if (state.ok) return { url: record.url, stale: false };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("The local service did not start in 45 seconds.");
}

function writeWeb(home: string, url: string): void {
  fs.mkdirSync(home, { recursive: true });
  const record: WebRecord = { url, pid: process.pid, started: Date.now() };
  const file = webFile(home);
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(record) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

/** `nexon web`: the page in a browser, or the background service the desktop app asks for. */
export async function runWeb(args: string[]): Promise<void> {
  const flag = (name: string) => args.includes(name);
  const value = (name: string) => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  if (flag("--background")) {
    const service = await ensureBackground();
    process.stdout.write(JSON.stringify(service) + "\n");
    return;
  }
  const port = Number(value("--port") || 0) || 0;
  const running = await startServer({ port });
  writeWeb(nexonHome(), running.url);
  const record = { url: running.url, version: VERSION };
  if (flag("--daemon") || flag("--json")) {
    process.stdout.write(JSON.stringify(record) + "\n");
  } else {
    process.stdout.write(`Nexon ${VERSION} is at ${running.url}\n`
      + "It answers this machine only, and only someone with this address. Ctrl-C stops it.\n");
    if (!flag("--no-open")) {
      const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
      try {
        spawn(opener, [running.url], { stdio: "ignore", detached: true, windowsHide: true }).unref();
      } catch {
        // No opener: the address is printed above.
      }
    }
  }

  // The background service ends by itself once nothing has asked for it for ten minutes.
  const idle = setInterval(() => {
    if (Date.now() - running.hub.lastActive < 10 * 60_000 || running.hub.busy()) return;
    clearInterval(idle);
    running.hub.close();
    running.http.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  }, 30_000);
  idle.unref();

  const stop = () => {
    running.hub.close();
    running.http.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
