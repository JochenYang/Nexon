import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

/** Where Nexon keeps sessions and settings: `NEXON_HOME`, normally `~/.nexon`. */
export function nexonHome(): string {
  return process.env.NEXON_HOME || path.join(os.homedir(), ".nexon");
}

export interface SessionRecord {
  id: string;
  title: string;
  cwd: string;
  /** The project this session is listed under, or null for "No project". */
  project: string | null;
  /** Milliseconds since the epoch. */
  created: number;
  updated: number;
  /** How many messages the person sent. */
  asked: number;
  /** Model calls so far. */
  turns: number;
  pinned: boolean;
  archived: boolean;
  model?: string;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/**
 * Sessions on disk: one folder each under `<home>/sessions/<id>/`, with an
 * `info.json` beside the transcript and the log. The same folder is what the
 * terminal's `--session` uses, so a session started here continues there.
 */
export class SessionStore {
  readonly home: string;
  readonly sessionsDir: string;

  constructor(home = nexonHome()) {
    this.home = home;
    this.sessionsDir = path.join(home, "sessions");
  }

  dir(id: string): string {
    if (!ID.test(id)) throw new Error("Invalid session id.");
    return path.join(this.sessionsDir, id);
  }

  private infoPath(id: string): string {
    return path.join(this.dir(id), "info.json");
  }

  create(cwd: string, project: string | null = cwd): SessionRecord {
    const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const now = Date.now();
    const record: SessionRecord = {
      id, title: "", cwd, project, created: now, updated: now, asked: 0, turns: 0,
      pinned: false, archived: false,
    };
    const dir = this.dir(id);
    fs.mkdirSync(path.join(dir, "log", "outputs"), { recursive: true });
    fs.writeFileSync(this.infoPath(id), JSON.stringify(record, null, 1) + "\n", "utf8");
    return record;
  }

  get(id: string): SessionRecord | null {
    if (!ID.test(id)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(this.infoPath(id), "utf8"));
      return raw && typeof raw === "object" ? (raw as SessionRecord) : null;
    } catch {
      return null;
    }
  }

  /** Every session, newest first. A folder without a readable info.json is skipped. */
  list(): SessionRecord[] {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.sessionsDir);
    } catch {
      return [];
    }
    const rows: SessionRecord[] = [];
    for (const name of names) {
      const row = this.get(name);
      if (row && row.id === name) rows.push(row);
    }
    return rows.sort((a, b) => b.updated - a.updated);
  }

  patch(id: string, changes: Partial<SessionRecord>): SessionRecord | null {
    const current = this.get(id);
    if (!current) return null;
    const next: SessionRecord = { ...current, ...changes, id: current.id, updated: Date.now() };
    const tmp = this.infoPath(id) + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(next, null, 1) + "\n", "utf8");
    fs.renameSync(tmp, this.infoPath(id));
    return next;
  }

  /** Move a session to `<home>/trash/`; its files are kept, nothing is erased. */
  remove(id: string): boolean {
    if (!this.get(id)) return false;
    const trash = path.join(this.home, "trash");
    fs.mkdirSync(trash, { recursive: true });
    const target = path.join(trash, `${id}-${Date.now().toString(36)}`);
    fs.renameSync(this.dir(id), target);
    return true;
  }
}

/** The settings the page shows. Kept in `<home>/settings.json`; unknown keys are ignored. */
export interface Settings {
  notify?: string | null;
  web_theme?: string | null;
  show_thinking?: string | null;
  progress_updates?: boolean | null;
  next_question?: boolean | null;
  model?: string | null;
  api_base?: string | null;
  api_key_env?: string | null;
}

const SETTINGS_KEYS = new Set([
  "notify", "web_theme", "show_thinking", "progress_updates", "next_question",
  "model", "api_base", "api_key_env",
]);

export function settingsPath(home = nexonHome()): string {
  return path.join(home, "settings.json");
}

export function loadSettings(home = nexonHome()): Settings {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath(home), "utf8"));
    const out: Settings = {};
    for (const [k, v] of Object.entries(raw ?? {})) {
      if (SETTINGS_KEYS.has(k)) (out as Record<string, unknown>)[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveSettings(changes: Record<string, unknown>, home = nexonHome()): Settings {
  const current = loadSettings(home);
  const next: Record<string, unknown> = { ...current };
  for (const [k, v] of Object.entries(changes)) {
    if (!SETTINGS_KEYS.has(k)) continue;
    if (v === null || v === undefined) delete next[k];
    else next[k] = v;
  }
  fs.mkdirSync(home, { recursive: true });
  const file = settingsPath(home);
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(next, null, 1) + "\n", "utf8");
  fs.renameSync(tmp, file);
  return next as Settings;
}
