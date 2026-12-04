import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SessionStore, loadSettings, saveSettings, nexonHome } from "./session.js";
import { SessionController, workingChanges, gitRoot } from "./controller.js";
import { Terminal } from "./terminal.js";
import { loadConfig } from "./config.js";
import type { Provider } from "./provider.js";

export const VERSION = "0.2.0";
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".woff2": "font/woff2",
};

/** Where the page's files are: `desktop/web/` in this checkout, or `NEXON_WEB_DIR`. */
export function defaultWebDir(): string {
  if (process.env.NEXON_WEB_DIR) return process.env.NEXON_WEB_DIR;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "desktop", "web"),   // dist/ -> project root
    path.resolve(here, "..", "..", "desktop", "web"),
    path.resolve(process.cwd(), "desktop", "web"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.html"))) return dir;
  }
  return candidates[0];
}

export interface ServerOptions {
  cwd?: string;
  port?: number;
  store?: SessionStore;
  provider?: Provider;
  webDir?: string;
}

interface SessionRow {
  id: string;
  title: string;
  updated: number;
  asked: number;
  project: string;
  branch: string;
  calls: number;
  busy: boolean;
  pinned: boolean;
  archived: boolean;
}

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10_000, windowsHide: true });
  return r.status === 0 ? String(r.stdout ?? "") : "";
}

function projectsFile(home: string): string {
  return path.join(home, "projects.json");
}

function readProjects(home: string): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(projectsFile(home), "utf8"));
    return Array.isArray(raw) ? raw.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

function writeProjects(home: string, rows: string[]): void {
  const file = projectsFile(home);
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(rows, null, 1) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

/** The page's saved drafts and preferences, one JSON file under the home folder. */
function stateFile(home: string): string {
  return path.join(home, "workbench-state.json");
}

function readUiState(home: string): Record<string, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(home), "utf8"));
    return raw && typeof raw === "object" ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeUiState(home: string, value: Record<string, string>): void {
  const file = stateFile(home);
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value), "utf8");
  fs.renameSync(tmp, file);
}

export class WebHub {
  readonly store: SessionStore;
  readonly token = crypto.randomBytes(24).toString("hex");
  readonly started = Date.now();
  readonly build = "nexon-" + VERSION;
  readonly webDir: string;
  private controllers = new Map<string, SessionController>();
  readonly terminals = new Map<string, Terminal>();
  private provider?: Provider;
  readonly cwd: string;
  lastActive = Date.now();

  constructor(opts: ServerOptions = {}) {
    this.store = opts.store ?? new SessionStore();
    this.provider = opts.provider;
    this.webDir = opts.webDir ?? defaultWebDir();
    this.cwd = opts.cwd ?? process.cwd();
  }

  busy(): boolean {
    return [...this.controllers.values()].some((c) => c.busy);
  }

  /** The controller of a session, made on first use. Null when there is no such session. */
  controller(id: string): SessionController | null {
    if (!this.store.get(id)) return null;
    let c = this.controllers.get(id);
    if (!c) {
      const record = this.store.get(id)!;
      c = new SessionController({ id, cwd: record.cwd, store: this.store, provider: this.provider });
      this.controllers.set(id, c);
    }
    return c;
  }

  row(record: ReturnType<SessionStore["get"]> & object): SessionRow {
    const c = this.controllers.get(record.id);
    return {
      id: record.id,
      title: record.title || "",
      updated: Math.floor(record.updated / 1000),
      asked: record.asked,
      project: record.project ? path.basename(record.project) : "No project",
      branch: "",
      calls: record.turns,
      busy: Boolean(c && c.busy),
      pinned: Boolean(record.pinned),
      archived: Boolean(record.archived),
    };
  }

  private projectRows(cwd: string | null): { path: string | null; name: string; missing: boolean; sessions: SessionRow[]; count: number; archived: number } {
    const all = this.store.list();
    const inProject = all.filter((s) => (cwd === null ? s.project === null : s.project === cwd));
    const loose = inProject.filter((s) => !s.archived).sort((a, b) => Number(b.pinned) - Number(a.pinned));
    const archived = inProject.filter((s) => s.archived).length;
    return {
      path: cwd,
      name: cwd === null ? "No project" : path.basename(cwd),
      missing: cwd !== null && !fs.existsSync(cwd),
      sessions: loose.map((s) => this.row(s)),
      count: loose.length,
      archived,
    };
  }

  overview(cwd: string | null): Record<string, unknown> {
    const settings = loadSettings();
    const cfg = { ...loadConfig(), workdir: cwd ?? this.cwd };
    const projects = readProjects(this.store.home)
      .map((p) => this.projectRows(p))
      .filter((p) => p.count || p.archived || fs.existsSync(p.path ?? ""));
    const noProject = this.projectRows(null);
    const pinned = this.store.list()
      .filter((s) => s.pinned && !s.archived)
      .map((s) => this.row(s));
    return {
      version: VERSION,
      message_modes: ["steer", "queue"],
      cwd,
      no_project: { path: null, name: "No project", missing: false, sessions: noProject.sessions, count: noProject.count, archived: noProject.archived },
      home: os.homedir(),
      sessions: cwd === null ? noProject.sessions : this.projectRows(cwd).sessions,
      model: cfg.model,
      reasoning_effort: "",
      models_scope: "config",
      projects,
      projects_total: projects.length,
      pinned,
      trust: true,
      project: cwd,
      efforts: [],
      theme: settings.web_theme || "dark",
      show_thinking: settings.show_thinking || "full",
      ready: true,
      git: Boolean(cwd && gitRoot(cwd)),
    };
  }

  settings(): Record<string, unknown> {
    const s = loadSettings();
    const cfg = loadConfig();
    return {
      credentials: [],
      signin: { url: null, error: null, done: false, code: null, service: null },
      provider: "openai-chat",
      model: cfg.model,
      current: "config",
      gateway: false,
      api_base: cfg.apiBase,
      connection_name: null,
      connection_credential: null,
      values: {
        notify: s.notify ?? "system",
        web_theme: s.web_theme ?? "dark",
        show_thinking: s.show_thinking ?? "full",
        progress_updates: s.progress_updates ?? true,
        next_question: s.next_question ?? false,
      },
      mcp: [],
      skills: [],
      instructions: null,
      home: this.store.home,
      version: VERSION,
      paths: {
        config: path.join(this.store.home, "settings.json"),
        sessions: this.store.sessionsDir,
      },
    };
  }

  create(cwd: string | null): { id: string } {
    let workdir = cwd ?? "";
    if (cwd === null) {
      workdir = path.join(this.store.home, "workspaces", `${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`);
      fs.mkdirSync(workdir, { recursive: true });
    }
    const record = this.store.create(workdir, cwd);
    return { id: record.id };
  }

  close(): void {
    for (const c of this.controllers.values()) c.close();
    for (const t of this.terminals.values()) t.close();
  }
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

function text(res: http.ServerResponse, status: number, body: string, type = "text/plain; charset=utf-8", headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", ...headers });
  res.end(body);
}

function cookieToken(req: http.IncomingMessage): string | null {
  const raw = req.headers.cookie ?? "";
  for (const part of raw.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === "nexon") return decodeURIComponent(rest.join("="));
  }
  return null;
}

function bodyOf(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 4_000_000) {
        reject(new Error("The request body is too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return reject(new Error("The request body must be a JSON object."));
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error("The request body is not JSON."));
      }
    });
    req.on("error", reject);
  });
}

export interface RunningServer {
  http: http.Server;
  hub: WebHub;
  url: string;
}

/** Start the local page and its API on 127.0.0.1. */
export async function startServer(opts: ServerOptions = {}): Promise<RunningServer> {
  const hub = new WebHub(opts);
  const server = http.createServer((req, res) => {
    void handle(req, res, hub).catch((err) => {
      if (res.headersSent) return res.end();
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    });
  });
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { http: server, hub, url: `http://127.0.0.1:${port}/?token=${hub.token}` };
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, hub: WebHub): Promise<void> {
  hub.lastActive = Date.now();
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const parts = url.pathname.split("/").filter(Boolean);

  // The address the page opened with: keep the token in a cookie, drop it from the bar.
  if (req.method === "GET" && url.pathname === "/" && url.searchParams.get("token")) {
    const given = url.searchParams.get("token") ?? "";
    if (given !== hub.token) return text(res, 403, "This link is not valid for the running server.\n");
    return text(res, 303, "", "text/plain; charset=utf-8", {
      Location: "/", "Set-Cookie": `nexon=${hub.token}; HttpOnly; SameSite=Strict; Path=/`,
    });
  }

  const token = cookieToken(req) ?? (req.headers.authorization?.replace(/^Bearer /, "") ?? null);
  if (token !== hub.token) {
    return text(res, 403, "Open Nexon with the address `nexon web` printed; this one carries no sign-in.\n");
  }

  if (req.method === "GET" && parts.length === 0) return staticFile(res, hub.webDir, "/index.html");
  if (req.method === "GET" && !["api"].includes(parts[0] ?? "")) return staticFile(res, hub.webDir, url.pathname);

  if (req.method === "GET") return get(req, res, hub, url, parts);
  if (req.method === "POST") return post(req, res, hub, url, parts);
  json(res, 405, { error: "Method not allowed." });
}

function staticFile(res: http.ServerResponse, webDir: string, pathname: string): void {
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const file = path.resolve(webDir, relative);
  if (!file.startsWith(path.resolve(webDir))) return text(res, 403, "Forbidden");
  let body: Buffer;
  try {
    body = fs.readFileSync(file);
  } catch {
    return text(res, 404, "Not found.");
  }
  const kind = MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
  text(res, 200, body.toString("utf8"), kind, {
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data: blob: https://www.google.com https://*.gstatic.com; "
      + "frame-src 'self' blob: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'",
  });
}

function sse(req: http.IncomingMessage, res: http.ServerResponse, controller: SessionController): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
  });
  res.write(`data: ${JSON.stringify({ type: "hello", state: controller.state(), resumed: false, seq: 0 })}\n\n`);
  const unsubscribe = controller.subscribe((ev) => {
    res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
  });
  const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  const close = () => {
    clearInterval(ping);
    unsubscribe();
  };
  req.on("close", close);
  req.on("error", close);
}

async function get(req: http.IncomingMessage, res: http.ServerResponse, hub: WebHub, url: URL, parts: string[]): Promise<void> {
  const q = url.searchParams;
  const session = (id: string) => {
    const c = hub.controller(id);
    if (!c) throw Object.assign(new Error("No such session."), { status: 404 });
    return c;
  };

  if (parts.join("/") === "api/workbench/bootstrap.js") {
    const values = JSON.stringify(readUiState(hub.store.home)).replace(/</g, "\\u003c");
    return text(res, 200, `window.freehandSavedState=${values};`, "text/javascript; charset=utf-8");
  }
  if (parts.join("/") === "api/ping") {
    return json(res, 200, { build: hub.build, version: VERSION, busy: hub.busy(), pid: process.pid });
  }
  if (parts.join("/") === "api/state") {
    const cwd = q.get("no_project") === "1" ? null : q.get("cwd");
    return json(res, 200, hub.overview(cwd));
  }
  if (parts.join("/") === "api/settings") return json(res, 200, hub.settings());
  if (parts.join("/") === "api/models") {
    const cfg = loadConfig();
    return json(res, 200, { models: [cfg.model], current: cfg.model, models_scope: "config" });
  }
  if (parts.join("/") === "api/commands") return json(res, 200, { commands: [] });
  if (parts.join("/") === "api/files") {
    const cwd = q.get("cwd") ?? hub.cwd;
    const needle = (q.get("q") ?? "").toLowerCase();
    return json(res, 200, { files: listFiles(cwd, needle) });
  }
  if (parts.join("/") === "api/search") return json(res, 200, { hits: [], projects: [] });
  if (parts.join("/") === "api/archived") {
    const project = q.get("no_project") === "1" ? null : q.get("path");
    return json(res, 200, {
      hits: hub.store.list().filter((s) => s.archived && s.project === project).map((s) => hub.row(s)),
    });
  }

  if (parts[0] === "api" && parts[1] === "sessions" && parts.length === 3) {
    const c = session(parts[2]);
    return json(res, 200, { state: c.state(), history: c.history() });
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "events" && parts.length === 4) {
    return sse(req, res, session(parts[2]));
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "changes" && parts.length === 4) {
    return json(res, 200, session(parts[2]).changes());
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "context" && parts.length === 4) {
    return json(res, 200, session(parts[2]).context());
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "models" && parts.length === 4) {
    const c = session(parts[2]);
    return json(res, 200, { models: [c.agent.cfg.model], current: c.agent.cfg.model, models_scope: "config" });
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "export" && parts.length === 4) {
    const c = session(parts[2]);
    if (q.get("format") === "md") return exportMarkdown(res, c);
    return exportHtml(res, c);
  }

  if (parts[0] === "api" && parts[1] === "workbench" && parts.length === 3) {
    return workbenchGet(res, hub, parts[2], q);
  }
  json(res, 404, { error: "Not found." });
}

async function post(req: http.IncomingMessage, res: http.ServerResponse, hub: WebHub, url: URL, parts: string[]): Promise<void> {
  const data = await bodyOf(req);
  const q = url.searchParams;
  const session = (id: string) => {
    const c = hub.controller(id);
    if (!c) throw Object.assign(new Error("No such session."), { status: 404 });
    return c;
  };

  if (parts.join("/") === "api/sessions") {
    const cwd = data.no_project === true ? null : typeof data.cwd === "string" ? data.cwd : null;
    return json(res, 200, hub.create(cwd));
  }
  if (parts.join("/") === "api/projects") {
    const rows = readProjects(hub.store.home);
    const chosen = String(data.path ?? "");
    if (data.remove === true) return json(res, 200, { path: chosen, removed: !rows.includes(chosen) ? false : (writeProjects(hub.store.home, rows.filter((p) => p !== chosen)), true) });
    if (chosen && !rows.includes(chosen)) rows.push(chosen);
    writeProjects(hub.store.home, rows);
    return json(res, 200, { path: chosen });
  }
  if (parts.join("/") === "api/trust") return json(res, 200, { ok: true });
  if (parts.join("/") === "api/settings") {
    const key = String(data.key ?? "");
    const value = data.value ?? null;
    const allowed = new Set(["notify", "web_theme", "show_thinking", "progress_updates", "next_question", "model", "api_base", "api_key_env"]);
    if (!allowed.has(key)) return json(res, 400, { error: `${key} cannot be set here.` });
    saveSettings({ [key]: value }, hub.store.home);
    return json(res, 200, hub.settings());
  }
  if (parts.join("/") === "api/shutdown") {
    json(res, 200, { ok: true });
    setTimeout(() => hub.close(), 50);
    return;
  }

  if (parts[0] === "api" && parts[1] === "sessions" && parts.length === 4) {
    const c = session(parts[2]);
    const action = parts[3];
    if (action === "message") {
      const mode = data.mode === "queue" ? "queue" : "steer";
      return json(res, 200, c.send(String(data.text ?? ""), mode));
    }
    if (action === "interrupt") {
      c.interrupt();
      return json(res, 200, { ok: true });
    }
    if (action === "unqueue") return json(res, 200, c.unqueue(String(data.text ?? ""), String(data.queue_id ?? "")));
    if (action === "shell") return json(res, 200, await c.shell(String(data.command ?? ""), data.share !== false));
    if (action === "title") {
      const title = String(data.title ?? "").replace(/\s+/g, " ").slice(0, 200);
      hub.store.patch(parts[2], { title });
      return json(res, 200, { state: c.state() });
    }
    if (action === "flag") {
      const name = String(data.name ?? "");
      if (!["pinned", "archived"].includes(name)) return json(res, 400, { error: "A session is pinned or archived." });
      const patch: Record<string, unknown> = { [name]: data.on === true };
      if (name === "archived" && data.on === true) patch.pinned = false;
      hub.store.patch(parts[2], patch);
      return json(res, 200, { state: c.state() });
    }
    if (action === "config") return json(res, 200, c.configure(String(data.key ?? ""), data.value));
    if (action === "delete") {
      c.close();
      hub.store.remove(parts[2]);
      return json(res, 200, { ok: true });
    }
  }

  if (parts[0] === "api" && parts[1] === "workbench" && parts.length === 3) {
    return workbenchPost(res, hub, parts[2], data, q);
  }
  json(res, 404, { error: "Not found." });
}

function listFiles(cwd: string, needle: string, limit = 200): string[] {
  const out: string[] = [];
  const root = path.resolve(cwd);
  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || out.length >= limit) return;
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of names) {
      if (out.length >= limit) return;
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name.startsWith(".nexon")) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (needle && !rel.toLowerCase().includes(needle)) {
        if (entry.isDirectory()) walk(full, depth + 1);
        continue;
      }
      if (entry.isDirectory()) walk(full, depth + 1);
      else out.push(rel);
    }
  };
  walk(root, 0);
  return out.sort();
}

function exportMarkdown(res: http.ServerResponse, c: SessionController): void {
  const lines: string[] = [`# ${c.state().title || "Nexon session"}\n`];
  for (const ev of c.history()) {
    if (ev.type === "user") lines.push(`## You\n\n${ev.text ?? ""}\n`);
    else if (ev.type === "assistant") lines.push(`${ev.text ?? ""}\n`);
    else if (ev.type === "tool") lines.push("```text\n" + String(ev.output ?? "").slice(0, 4000) + "\n```\n");
  }
  text(res, 200, lines.join("\n"), "text/markdown; charset=utf-8", { "Content-Disposition": "attachment; filename=\"nexon-session.md\"" });
}

function exportHtml(res: http.ServerResponse, c: SessionController): void {
  const esc = (s: unknown) => String(s ?? "").replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[ch] ?? ch));
  const body = c.history().map((ev) => {
    if (ev.type === "user") return `<h2>You</h2><p>${esc(ev.text)}</p>`;
    if (ev.type === "assistant") return `<p>${esc(ev.text)}</p>`;
    if (ev.type === "tool") return `<pre>${esc(String(ev.output ?? "").slice(0, 4000))}</pre>`;
    return "";
  }).join("\n");
  const html = `<!doctype html><meta charset="utf-8"><title>${esc(c.state().title || "Nexon session")}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 20px}pre{background:#f4f4f5;padding:12px;overflow:auto}</style>
<h1>${esc(c.state().title || "Nexon session")}</h1>${body}`;
  text(res, 200, html, "text/html; charset=utf-8", { "Content-Disposition": "attachment; filename=\"nexon-session.html\"" });
}

async function workbenchGet(res: http.ServerResponse, hub: WebHub, action: string, q: URLSearchParams): Promise<void> {
  const cwd = q.get("cwd") ?? hub.cwd;
  const sid = q.get("session") ?? "";
  if (action === "state") return json(res, 200, readUiState(hub.store.home));
  if (action === "health") {
    let diskFree = 0;
    try {
      const stat = fs.statfsSync(hub.store.home);
      diskFree = stat.bavail * stat.bsize;
    } catch {
      // A folder that cannot be measured reports no free space.
    }
    return json(res, 200, {
      version: VERSION, pid: process.pid, started: hub.started, busy: hub.busy(), build: hub.build,
      home: hub.store.home, git: Boolean(gitRoot(cwd)), disk_free: diskFree,
      ui_bytes: 0, terminals: hub.terminals.size, config_ok: true, config_error: null,
    });
  }
  if (action === "files") {
    const base = q.get("root") === "session" && sid && hub.store.get(sid) ? hub.store.dir(sid) : cwd;
    const folder = path.resolve(base, q.get("path") || ".");
    if (!folder.startsWith(path.resolve(base))) return json(res, 400, { error: "Select a directory." });
    return json(res, 200, listFolder(base, folder));
  }
  if (action === "git") return json(res, 200, gitStatus(cwd));
  if (action === "git-summary") {
    const s = gitStatus(cwd);
    return json(res, 200, {
      repo: Boolean(s.root), branch: s.branch, remote: s.remotes[0]?.split("\t")[0] ?? "origin",
      upstream: s.upstream, ahead: s.ahead, behind: s.behind, changed: s.files.map((f) => f.path),
      changes: s.files.length, quick: { action: "" }, pr: null, main: "", default: "main", gh: false,
    });  }
  if (action === "terminals") {
    const id = q.get("id");
    const after = Number(q.get("after") ?? 0);
    if (id) {
      const term = hub.terminals.get(id);
      if (!term) return json(res, 404, { error: "No such terminal in this session." });
      return json(res, 200, { items: [term.read(after)] });
    }
    const items = [...hub.terminals.values()].filter((t) => !sid || t.owner === sid).map((t) => t.read(0));
    return json(res, 200, { items });
  }
  if (action === "tasks") return json(res, 200, { items: [] });
  if (action === "connections") return json(res, 200, { connections: [] });
  if (action === "model-metadata") return json(res, 200, {});
  if (action === "advanced") return json(res, 200, {});
  if (action === "skills") return json(res, 200, { skills: [] });
  if (action === "scripts") return json(res, 200, { items: [] });
  if (action === "trash") return json(res, 200, { items: [] });
  if (action === "workspaces") return json(res, 200, { items: [], free: 0 });
  if (action === "usage") return json(res, 200, { rows: [] });
  json(res, 404, { error: "Not found." });
}

function listFolder(base: string, folder: string): Record<string, unknown> {
  const rows: Record<string, unknown>[] = [];
  let cut = false;
  try {
    const entries = fs.readdirSync(folder, { withFileTypes: true });
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (rows.length >= 2000) { cut = true; break; }
      if (entry.name === ".git") continue;
      const full = path.join(folder, entry.name);
      let stat: fs.Stats;
      try { stat = fs.statSync(full); } catch { continue; }
      rows.push({
        name: entry.name, path: full, directory: entry.isDirectory(),
        bytes: stat.size, modified: stat.mtimeMs, symlink: entry.isSymbolicLink(),
      });
    }
  } catch {
    // an unreadable folder is an empty one
  }
  return { root: base, folder, items: rows, cut };
}

interface GitStatus {
  root: string;
  branch: string;
  branches: string[];
  files: { index: string; worktree: string; path: string; from: string }[];
  log: string;
  upstream: string;
  ahead: number;
  behind: number;
  worktrees: string[];
  remotes: string[];
  stashes: string[];
}

function gitStatus(cwd: string): GitStatus {
  const root = gitRoot(cwd);
  if (!root) return { root: "", branch: "", branches: [], files: [], log: "", upstream: "", ahead: 0, behind: 0, worktrees: [], remotes: [], stashes: [] };
  const status = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]);
  const fields = status.split("\0");
  const files: { index: string; worktree: string; path: string; from: string }[] = [];
  while (fields.length) {
    const row = fields.shift()!;
    if (!row) continue;
    if (row[0] === "R" || row[1] === "R" || row[0] === "C" || row[1] === "C") fields.shift();
    files.push({ index: row[0], worktree: row[1], path: row.slice(3), from: "" });
  }
  const branch = git(root, ["branch", "--show-current"]).trim();
  const branches = git(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split("\n").filter(Boolean);
  const log = git(root, ["log", "-30", "--format=%h%x09%an%x09%ar%x09%s"]);
  let upstream = "", ahead = 0, behind = 0;
  const up = git(root, ["rev-parse", "--abbrev-ref", "@{upstream}"]).trim();
  if (up) {
    upstream = up;
    const counts = git(root, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]).trim().split(/\s+/);
    ahead = Number(counts[0] ?? 0) || 0;
    behind = Number(counts[1] ?? 0) || 0;
  }
  return {
    root, branch, branches, files, log, upstream, ahead, behind,
    worktrees: [], remotes: git(root, ["remote"]).split("\n").filter(Boolean),
    stashes: git(root, ["stash", "list"]).split("\n").filter(Boolean),
  };
}

async function workbenchPost(res: http.ServerResponse, hub: WebHub, action: string, data: Record<string, unknown>, q: URLSearchParams): Promise<void> {
  const cwd = q.get("cwd") ?? hub.cwd;
  const sid = String(data.session ?? q.get("session") ?? "");
  if (action === "state") {
    const changes = data.changes;
    if (changes && typeof changes === "object") {
      const current = readUiState(hub.store.home);
      for (const [key, value] of Object.entries(changes as Record<string, unknown>)) {
        if (value === null) delete current[key];
        else current[key] = typeof value === "string" ? value : JSON.stringify(value);
      }
      writeUiState(hub.store.home, current);
    }
    return json(res, 200, { ok: true });
  }
  if (action === "terminal") {
    const operation = String(data.action ?? "");
    if (operation === "start") {
      const record = hub.store.get(sid);
      if (!record) return json(res, 404, { error: "No such session." });
      const command = typeof data.command === "string" ? data.command : "";
      const term = new Terminal(record.cwd, sid, String(data.name ?? ""));
      hub.terminals.set(term.id, term);
      if (command) term.write(command.trim() + "\r");
      return json(res, 200, term.read(0));
    }
    const term = hub.terminals.get(String(data.id ?? ""));
    if (!term) return json(res, 404, { error: "No such terminal in this session." });
    if (operation === "input") {
      if (typeof data.text !== "string") return json(res, 400, { error: "Terminal input must be text." });
      term.write(data.text);
    } else if (operation === "resize") term.resize();
    else if (operation === "close") { term.close(); hub.terminals.delete(term.id); }
    else return json(res, 400, { error: "Unknown terminal operation." });
    return json(res, 200, { ok: true });
  }
  if (action === "git") {
    const allowed = new Set(["status", "log", "branch"]);
    const operation = String(data.action ?? "");
    if (!allowed.has(operation)) return json(res, 400, { error: "Git writes are not available in Nexon's panel yet." });
    return json(res, 200, gitStatus(cwd));
  }
  if (action === "open-folder") {
    const target = String(data.path ?? cwd);
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
    spawnSync(opener, [target], { stdio: "ignore", windowsHide: true });
    return json(res, 200, { ok: true });
  }
  if (action === "editor") {
    const editor = String(data.editor ?? "code");
    if (!["code", "cursor", "windsurf", "zed"].includes(editor)) return json(res, 400, { error: "Choose a supported editor." });
    spawnSync(editor, [String(data.path ?? cwd)], { stdio: "ignore", windowsHide: true });
    return json(res, 200, { ok: true });
  }
  json(res, 400, { error: "Not available in Nexon yet." });
}
