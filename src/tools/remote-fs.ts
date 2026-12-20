/**
 * The file tools, on the far side of an SSH connection.
 *
 * A session pointed at an SSH host runs its bash there; its files belong there too. These are
 * the same five tools with the same shapes, but every path is POSIX and relative to the
 * connection's folder, and every operation goes over SFTP (reads/writes) or a remote command
 * (search), through the same bounded transport as bash.
 *
 * Boundaries are the local tools' own, carried over: paths stay inside the connection's folder
 * (`..` that escapes is refused), credential files are refused, sizes are capped, and a search
 * never follows the remote side out of its folder. A destination that is only an ssh-config
 * alias cannot be opened by SFTP (ssh2 does not read ssh_config), so it is resolved through
 * `ssh -G` first; an alias that resolves to nothing is refused with that said.
 */

import fs from "node:fs";
import path from "node:path";
import { posixQuote, runSshCommand, type SshTransportOptions } from "../ssh-transport.js";
import { describeSshAlias } from "../ssh-config.js";
import { sanitizeText } from "../trace.js";

export interface RemoteFileTarget {
  alias: string;
  remoteCwd: string;
  port?: number;
  identityFile?: string;
  password?: string;
  shell?: import("../ssh-transport.js").SshShell;
}

export interface RemoteFileOutcome {
  ok: boolean;
  text: string;
  parts?: Array<{ type: "image_url"; image_url: { url: string; detail?: "auto" } }>;
}

const MAX_READ_BYTES = 256 * 1024;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_EDIT_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
};
const CREDENTIAL_NAME = /(^|\/)\.?env(\..*)?$|credentials|secrets?\.(json|ya?ml|toml)$|\.(pem|key|p12|pfx)$|^id_(rsa|ed25519|ecdsa|dsa)(\..*)?$/i;

/** Resolves a tool path inside the connection's folder; null when it escapes or is absolute outside. */
export function remotePathWithin(remoteCwd: string, asked: string): string | null {
  const clean = String(asked ?? "").trim();
  if (!clean || clean.includes("\0")) return null;
  const joined = clean.startsWith("/") ? clean : `${remoteCwd.replace(/\/+$/, "")}/${clean}`;
  const parts: string[] = [];
  for (const part of joined.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  const resolved = `/${parts.join("/")}`;
  const root = `/${remoteCwd.split("/").filter(Boolean).join("/")}`;
  if (resolved !== root && !resolved.startsWith(`${root}/`)) return null;
  return resolved;
}

function relativeTo(remoteCwd: string, absolute: string): string {
  const root = `/${remoteCwd.split("/").filter(Boolean).join("/")}`;
  return absolute === root ? "." : absolute.slice(root.length + 1);
}

interface SftpSession {
  close: () => void;
  readFile: (remote: string) => Promise<Buffer>;
  writeFile: (remote: string, data: Buffer) => Promise<void>;
  mkdirp: (remoteDir: string) => Promise<void>;
}

/** Opens one SFTP session for a destination; the caller closes it. */
async function openSftp(target: RemoteFileTarget): Promise<SftpSession> {
  const { Client } = await import("ssh2");
  const at = target.alias.lastIndexOf("@");
  let host = target.alias;
  let username: string | undefined;
  let port = target.port ?? 22;
  if (at >= 0) {
    username = target.alias.slice(0, at);
    host = target.alias.slice(at + 1);
  } else {
    const described = await describeSshAlias(target.alias).catch(() => null);
    if (!described) throw new Error(`"${target.alias}" could not be resolved through ssh -G; remote files need a literal user@host destination`);
    host = described.host;
    username = described.user ?? undefined;
    if (!target.port) port = described.port || 22;
  }
  const client = new Client();
  await new Promise<void>((resolve, reject) => {
    client.once("ready", resolve);
    client.once("error", reject);
    client.connect({
      host,
      port,
      username,
      ...(target.password ? { password: target.password } : {}),
      ...(target.identityFile ? { privateKey: fs.readFileSync(target.identityFile) } : {}),
      readyTimeout: 15_000,
    });
  });
  type Sftp = Parameters<Parameters<typeof client.sftp>[0]>[1];
  const sftp = await new Promise<NonNullable<Sftp>>((resolve, reject) => {
    client.sftp((error, session) => (error ? reject(error) : resolve(session)));
  });
  const call = <T,>(run: (callback: (error: Error | null | undefined, value: T) => void) => void): Promise<T> =>
    new Promise((resolve, reject) => run((error, value) => (error ? reject(error) : resolve(value))));
  return {
    close: () => { try { client.end(); } catch { /* already closed */ } },
    readFile: (remote) => new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      sftp.createReadStream(remote)
        .on("data", (chunk: Buffer) => chunks.push(chunk))
        .on("error", reject)
        .on("end", () => resolve(Buffer.concat(chunks)));
    }),
    writeFile: (remote, data) => new Promise<void>((resolve, reject) => {
      const stream = sftp.createWriteStream(remote);
      stream.on("error", reject);
      stream.on("close", () => resolve());
      stream.end(data);
    }),
    mkdirp: async (remoteDir) => {
      const parts = remoteDir.split("/").filter(Boolean);
      let current = "";
      for (const part of parts) {
        current += `/${part}`;
        try { await call<void>((cb) => sftp.mkdir(current, cb)); } catch { /* exists */ }
      }
    },
  };
}

function transportOptions(target: RemoteFileTarget): SshTransportOptions {
  return {
    ...(target.port ? { port: target.port } : {}),
    ...(target.identityFile ? { identityFile: target.identityFile } : {}),
    ...(target.password ? { password: target.password } : {}),
    ...(target.shell ? { shell: target.shell } : {}),
  };
}

function argRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
}

function refused(text: string): RemoteFileOutcome {
  return { ok: false, text };
}

export async function runRemoteRead(target: RemoteFileTarget, args: unknown): Promise<RemoteFileOutcome> {
  const row = argRecord(args);
  const asked = typeof row.path === "string" ? row.path : "";
  const remote = remotePathWithin(target.remoteCwd, asked);
  if (!remote) return refused(`[read] refused: ${asked} is outside the connection's folder (${target.remoteCwd}).`);
  const rel = relativeTo(target.remoteCwd, remote);
  if (CREDENTIAL_NAME.test(rel)) return refused(`[read] refused: ${rel} looks like a credential file.`);
  let session: SftpSession | null = null;
  try {
    session = await openSftp(target);
    const data = await session.readFile(remote);
    const mime = IMAGE_MIMES[path.posix.extname(remote).toLowerCase()];
    if (mime && data.length <= MAX_IMAGE_BYTES) {
      return {
        ok: true,
        text: `[read] ${rel} (image, ${mime}, ${data.length} bytes)`,
        parts: [{ type: "image_url", image_url: { url: `data:${mime};base64,${data.toString("base64")}` } }],
      };
    }
    if (data.includes(0)) return refused(`[read] ${rel} is binary (${data.length} bytes) and is not shown as text.`);
    let text = data.toString("utf8");
    const offset = typeof row.offset === "number" && row.offset > 0 ? Math.floor(row.offset) : 1;
    const limit = typeof row.limit === "number" && row.limit > 0 ? Math.min(Math.floor(row.limit), 2000) : 400;
    const lines = text.split("\n");
    const slice = lines.slice(offset - 1, offset - 1 + limit).join("\n");
    let body = slice;
    if (Buffer.byteLength(body, "utf8") > MAX_READ_BYTES) body = Buffer.from(body, "utf8").subarray(0, MAX_READ_BYTES).toString("utf8");
    const more = offset - 1 + limit < lines.length;
    return { ok: true, text: `[read] ${rel}${more ? ` (next_offset ${offset + limit})` : ""}\n${sanitizeText(body)}` };
  } catch (error) {
    return refused(`[read] could not read ${rel} on ${target.alias}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    session?.close();
  }
}

export async function runRemoteWrite(target: RemoteFileTarget, args: unknown): Promise<RemoteFileOutcome> {
  const row = argRecord(args);
  const asked = typeof row.path === "string" ? row.path : "";
  const content = typeof row.content === "string" ? row.content : null;
  if (content === null) return refused("[write] content is required.");
  if (Buffer.byteLength(content, "utf8") > MAX_WRITE_BYTES) return refused(`[write] content is over ${MAX_WRITE_BYTES / (1024 * 1024)} MB; not written.`);
  const remote = remotePathWithin(target.remoteCwd, asked);
  if (!remote) return refused(`[write] refused: ${asked} is outside the connection's folder (${target.remoteCwd}).`);
  const rel = relativeTo(target.remoteCwd, remote);
  if (CREDENTIAL_NAME.test(rel)) return refused(`[write] refused: ${rel} looks like a credential file.`);
  let session: SftpSession | null = null;
  try {
    session = await openSftp(target);
    await session.mkdirp(path.posix.dirname(remote));
    await session.writeFile(remote, Buffer.from(content, "utf8"));
    return { ok: true, text: `[write] ${rel}: wrote ${Buffer.byteLength(content, "utf8")} bytes.` };
  } catch (error) {
    return refused(`[write] could not write ${rel} on ${target.alias}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    session?.close();
  }
}

export async function runRemoteEdit(target: RemoteFileTarget, args: unknown): Promise<RemoteFileOutcome> {
  const row = argRecord(args);
  const asked = typeof row.path === "string" ? row.path : "";
  const edits = Array.isArray(row.edits) ? row.edits : null;
  if (!edits || edits.length === 0) return refused("[edit] edits is required.");
  const remote = remotePathWithin(target.remoteCwd, asked);
  if (!remote) return refused(`[edit] refused: ${asked} is outside the connection's folder (${target.remoteCwd}).`);
  const rel = relativeTo(target.remoteCwd, remote);
  if (CREDENTIAL_NAME.test(rel)) return refused(`[edit] refused: ${rel} looks like a credential file.`);
  let session: SftpSession | null = null;
  try {
    session = await openSftp(target);
    const data = await session.readFile(remote);
    if (data.length > MAX_EDIT_BYTES) return refused(`[edit] ${rel} is over ${MAX_EDIT_BYTES / (1024 * 1024)} MB; not edited.`);
    let text = data.toString("utf8");
    for (const edit of edits) {
      const e = edit && typeof edit === "object" ? edit as Record<string, unknown> : {};
      const oldText = typeof e.oldText === "string" ? e.oldText : "";
      const newText = typeof e.newText === "string" ? e.newText : "";
      if (!oldText) return refused("[edit] each edit needs oldText.");
      const count = text.split(oldText).length - 1;
      if (count !== 1) return refused(`[edit] ${rel}: oldText occurs ${count} times; exactly once is required.`);
      // Slice rather than String.replace: a replacement string treats `$&`, `$1` and `$'` as
      // patterns, which would silently change the text being written.
      const at = text.indexOf(oldText);
      text = text.slice(0, at) + newText + text.slice(at + oldText.length);
    }
    await session.writeFile(remote, Buffer.from(text, "utf8"));
    return { ok: true, text: `[edit] ${rel}: ${edits.length} replacement(s), ${Buffer.byteLength(text, "utf8")} bytes.` };
  } catch (error) {
    return refused(`[edit] could not edit ${rel} on ${target.alias}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    session?.close();
  }
}

export async function runRemoteGrep(target: RemoteFileTarget, args: unknown): Promise<RemoteFileOutcome> {
  const row = argRecord(args);
  const pattern = typeof row.pattern === "string" ? row.pattern : "";
  if (!pattern) return refused("[grep] pattern is required.");
  const asked = typeof row.path === "string" && row.path.trim() ? row.path : ".";
  const remote = remotePathWithin(target.remoteCwd, asked);
  if (!remote) return refused(`[grep] refused: ${asked} is outside the connection's folder (${target.remoteCwd}).`);
  const rel = relativeTo(target.remoteCwd, remote);
  const literal = row.literal === true;
  const grepArgs = ["-rn", literal ? "-F" : "-E", "-e", pattern];
  if (typeof row.glob === "string" && row.glob.trim()) grepArgs.push("--include", row.glob.trim());
  grepArgs.push("--", remote);
  const outcome = await runSshCommand(target.alias, target.remoteCwd, `grep ${grepArgs.map((a) => posixQuote(a)).join(" ")}`, transportOptions(target));
  if (outcome.outcome !== "completed") return refused(`[grep] could not search on ${target.alias}: ${outcome.detail ?? outcome.outcome}.`);
  const lines = outcome.stdout.split(/\r?\n/).filter(Boolean).slice(0, 100);
  // Remote paths come back absolute; the local tool's shape is relative.
  const shown = lines.map((line) => {
    const first = line.indexOf(":");
    return first > 0 && line.startsWith("/") ? `${relativeTo(target.remoteCwd, line.slice(0, line.indexOf(":", first + 1)))}${line.slice(line.indexOf(":", first + 1))}` : line;
  });
  return { ok: true, text: shown.length ? shown.join("\n") : `[grep] no matches in ${rel || "."} on ${target.alias}.` };
}

export async function runRemoteFind(target: RemoteFileTarget, args: unknown): Promise<RemoteFileOutcome> {
  const row = argRecord(args);
  const pattern = typeof row.pattern === "string" && row.pattern.trim() ? row.pattern.trim() : "**/*";
  const asked = typeof row.path === "string" && row.path.trim() ? row.path : ".";
  const remote = remotePathWithin(target.remoteCwd, asked);
  if (!remote) return refused(`[find] refused: ${asked} is outside the connection's folder (${target.remoteCwd}).`);
  const namePattern = pattern.replace(/^\*\*\//, "");
  const outcome = await runSshCommand(target.alias, target.remoteCwd, `find ${posixQuote(remote)} -type f -name ${posixQuote(namePattern)}`, transportOptions(target));
  if (outcome.outcome !== "completed") return refused(`[find] could not list on ${target.alias}: ${outcome.detail ?? outcome.outcome}.`);
  const files = outcome.stdout.split(/\r?\n/).filter((line) => line.startsWith("/"))
    .map((line) => relativeTo(target.remoteCwd, line.trim()))
    .filter((line) => !CREDENTIAL_NAME.test(line))
    .sort()
    .slice(0, 200);
  return { ok: true, text: files.length ? files.join("\n") : `[find] no files match ${pattern} on ${target.alias}.` };
}
