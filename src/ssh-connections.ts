/**
 * The SSH connections the person has confirmed, kept once for the whole app — not per session.
 *
 * A connection answers three questions for every session that uses it: which host (the alias in
 * the person's own ssh configuration), which folder commands start in, and whether the first
 * connection from this app has been confirmed. Sessions point at a connection by id; dropping
 * the reference is all a session has to do to come back to this computer.
 *
 * The file lives in the app's home beside settings: `<home>/ssh-connections.json`, written
 * atomically. A file that cannot be read lists no connections rather than refusing them: an
 * unconfirmed host simply asks again on its next first use.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteJson } from "./session.js";
import { isRemoteCwd, isSshDestination, isSshShell, isWindowsRemoteCwd, type SshShell } from "./ssh-transport.js";

export interface SshConnection {
  /** Stable id the sessions reference; never reissued to a different host. */
  id: string;
  /**
   * What follows `ssh`'s options: an alias from the person's ssh configuration, or a literal
   * destination (`host` or `user@host`) typed into the form.
   */
  alias: string;
  /** The name the person gave this server; the pickers show it instead of the bare destination. */
  name?: string;
  /** Port for a literal destination; absent (or 22) uses ssh's own choice. */
  port?: number;
  /** Private key file to offer for this connection; absent uses ssh's own configuration/agent. */
  privateKeyPath?: string;
  /** How this connection authenticates: a key (default, via ssh/agent) or a stored password. */
  auth?: "key" | "password";
  /** Credential entry id holding this connection's password; never the password itself. */
  passwordCredentialId?: string;
  /**
   * Incremented whenever the stored password changes. It is not a secret: it lets a test result
   * for the old credential be told apart from one for the new one.
   */
  credentialVersion?: number;
  /** Credential entry id holding the private key's passphrase, when it has one. */
  passphraseCredentialId?: string;
  /** Absolute folder on that host commands start in. */
  remoteCwd: string;
  /**
   * The shell commands run in on that host. Absent means POSIX and is stored that way, so an
   * unsaid field never changes an existing connection's behaviour; only cmd/PowerShell are kept.
   */
  shell?: SshShell;
  /** The group heading this connection sits under in the settings list. */
  group?: string;
  /** Free-form labels for searching and grouping, e.g. prod, staging. */
  tags?: string[];
  /** A short note for the person: what this host is for. Never shown to the model. */
  note?: string;
  /** The last connection test, kept on the record so it survives closing the page. */
  lastTest?: SshTestResult;
  /** True once a first connection to this host was confirmed from this app. */
  verified: boolean;
  createdAt: number;
}

export interface SshTestResult {
  at: number;
  status: string;
  detail?: string;
}

/**
 * What a connection test depends on: where the connection points and how it authenticates. A
 * test result belongs to one of these; changing any of them makes the saved result stale.
 */
export function sshConnectionTargetKey(connection: Pick<SshConnection, "alias" | "remoteCwd" | "port" | "privateKeyPath" | "auth" | "shell" | "credentialVersion">): string {
  return JSON.stringify([
    connection.alias,
    connection.remoteCwd,
    connection.port ?? 22,
    connection.privateKeyPath ?? "",
    connection.auth ?? "key",
    connection.shell ?? "posix",
    connection.credentialVersion ?? 0,
  ]);
}

function cleanLabel(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

function cleanTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => cleanLabel(entry, 32))
    .filter((entry): entry is string => Boolean(entry));
  return rows.length > 0 ? [...new Set(rows)].slice(0, 10) : undefined;
}

export { isSshDestination } from "./ssh-transport.js";
export type { SshShell } from "./ssh-transport.js";

const FILE = "ssh-connections.json";
const MAX_CONNECTIONS = 50;

export function sshConnectionsPath(home: string): string {
  return path.join(home, FILE);
}

function isConnection(value: unknown): value is SshConnection {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === "string" && row.id.length > 0
    && typeof row.verified === "boolean"
    && typeof row.alias === "string" && isSshDestination(row.alias)
    && (row.port === undefined || (typeof row.port === "number" && row.port >= 1 && row.port <= 65535))
    && (row.privateKeyPath === undefined || (typeof row.privateKeyPath === "string" && row.privateKeyPath.length > 0 && row.privateKeyPath.length <= 500 && !/[\u0000-\u001f\u007f]/.test(row.privateKeyPath)))
    && (row.credentialVersion === undefined || (typeof row.credentialVersion === "number" && Number.isInteger(row.credentialVersion) && row.credentialVersion >= 0))
    && (row.shell === undefined || isSshShell(row.shell))
    && (row.group === undefined || (typeof row.group === "string" && row.group.length <= 120))
    && (row.note === undefined || (typeof row.note === "string" && row.note.length <= 500))
    && (row.tags === undefined || (Array.isArray(row.tags) && row.tags.every((tag) => typeof tag === "string" && tag.length <= 32) && row.tags.length <= 10))
    && (row.lastTest === undefined || (Boolean(row.lastTest) && typeof row.lastTest === "object"
      && typeof (row.lastTest as Record<string, unknown>).at === "number"
      && typeof (row.lastTest as Record<string, unknown>).status === "string"
      && ((row.lastTest as Record<string, unknown>).detail === undefined || typeof (row.lastTest as Record<string, unknown>).detail === "string")))
    && typeof row.remoteCwd === "string" && (isRemoteCwd(row.remoteCwd) || isWindowsRemoteCwd(row.remoteCwd))
    && typeof row.createdAt === "number";
}

/** Every saved connection, newest first; an unreadable file lists none. */
export function listSshConnections(home: string): SshConnection[] {
  try {
    const raw = JSON.parse(fs.readFileSync(sshConnectionsPath(home), "utf8")) as { connections?: unknown };
    if (!raw || !Array.isArray(raw.connections)) return [];
    return raw.connections.filter(isConnection).slice(0, MAX_CONNECTIONS);
  } catch {
    return [];
  }
}

function saveConnections(home: string, connections: SshConnection[]): void {
  atomicWriteJson(sshConnectionsPath(home), { connections });
}

/** The connection with this id, or null. */
export function getSshConnection(home: string, id: string): SshConnection | null {
  return listSshConnections(home).find((row) => row.id === id) ?? null;
}

/**
 * The connection for one (alias, folder) pair, created unverified when there is none. Reusing
 * the same pair keeps its verified state; a new folder on a known host is a new connection
 * and asks again.
 */
export function ensureSshConnection(
  home: string, alias: string, remoteCwd: string, port?: number, privateKeyPath?: string,
  auth?: "key" | "password", passwordCredentialId?: string, name?: string, shell?: SshShell,
): SshConnection | null {
  const cleanShell = isSshShell(shell) ? shell : undefined;
  if (shell !== undefined && cleanShell === undefined) return null;
  const placeable = cleanShell === "cmd" || cleanShell === "powershell"
    ? isWindowsRemoteCwd(remoteCwd)
    : isRemoteCwd(remoteCwd);
  if (!isSshDestination(alias) || !placeable) return null;
  const cleanPort = port !== undefined && Number.isInteger(port) && port >= 1 && port <= 65535 && port !== 22 ? port : undefined;
  const cleanKey = privateKeyPath && privateKeyPath.length <= 500 && !/[\u0000-\u001f\u007f]/.test(privateKeyPath) ? privateKeyPath : undefined;
  if (privateKeyPath !== undefined && cleanKey === undefined) return null;
  const cleanAuth = auth === "password" ? "password" : undefined;
  const connections = listSshConnections(home);
  const existing = connections.find((row) =>
    row.alias === alias && row.remoteCwd === remoteCwd && row.port === cleanPort && row.privateKeyPath === cleanKey
    && (row.shell ?? "posix") === (cleanShell ?? "posix")
    && (row.auth ?? "key") === (cleanAuth ?? "key"));
  if (existing) return existing;
  // A random id, not a slug of the fields: two different folders can slug to the same text,
  // and a removed-then-recreated connection must never silently take over the old one's
  // sessions (they are supposed to fall back to this computer).
  const createdId = crypto.randomUUID();
  const cleanName = name && name.trim() ? name.trim().slice(0, 80) : undefined;
  const created: SshConnection = {
    id: createdId,
    alias,
    ...(cleanName ? { name: cleanName } : {}),
    ...(cleanPort ? { port: cleanPort } : {}),
    ...(cleanKey ? { privateKeyPath: cleanKey } : {}),
    ...(cleanAuth ? { auth: cleanAuth, passwordCredentialId: passwordCredentialId ?? createdId } : {}),
    ...(cleanShell && cleanShell !== "posix" ? { shell: cleanShell } : {}),
    remoteCwd,
    verified: false,
    createdAt: Date.now(),
  };
  saveConnections(home, [created, ...connections].slice(0, MAX_CONNECTIONS));
  return created;
}

/** Marks a connection's first use confirmed. False when there is no such connection. */
export function verifySshConnection(home: string, id: string): boolean {
  const connections = listSshConnections(home);
  const at = connections.findIndex((row) => row.id === id);
  if (at < 0) return false;
  connections[at] = { ...connections[at]!, verified: true };
  saveConnections(home, connections);
  return true;
}

export interface SshConnectionPatch {
  name?: string;
  alias?: string;
  remoteCwd?: string;
  port?: number;
  privateKeyPath?: string;
  auth?: "key" | "password";
  shell?: SshShell;
  group?: string;
  tags?: string[];
  note?: string;
}

/**
 * Edits one connection in place. The id (and therefore every session pointing at it) stays the
 * same; changing where it points (destination, folder or auth) makes it unverified again, since
 * the confirmation was for the old host. Null when there is no such connection or the patch is
 * not placeable.
 */
export function updateSshConnection(home: string, id: string, patch: SshConnectionPatch): SshConnection | null {
  const connections = listSshConnections(home);
  const at = connections.findIndex((row) => row.id === id);
  if (at < 0) return null;
  const current = connections[at]!;
  const alias = patch.alias !== undefined ? patch.alias : current.alias;
  const remoteCwd = patch.remoteCwd !== undefined ? patch.remoteCwd : current.remoteCwd;
  const nextShell = patch.shell !== undefined
    ? (isSshShell(patch.shell) ? patch.shell : null)
    : (current.shell ?? "posix");
  if (nextShell === null) return null;
  const placeable = nextShell === "cmd" || nextShell === "powershell"
    ? isWindowsRemoteCwd(remoteCwd)
    : isRemoteCwd(remoteCwd);
  if (!isSshDestination(alias) || !placeable) return null;
  const cleanPort = patch.port !== undefined
    ? (Number.isInteger(patch.port) && patch.port >= 1 && patch.port <= 65535 && patch.port !== 22 ? patch.port : undefined)
    : current.port;
  const cleanKey = patch.privateKeyPath !== undefined
    ? (patch.privateKeyPath && patch.privateKeyPath.length <= 500 && !/[\u0000-\u001f\u007f]/.test(patch.privateKeyPath) ? patch.privateKeyPath : undefined)
    : current.privateKeyPath;
  if (patch.privateKeyPath !== undefined && patch.privateKeyPath !== "" && cleanKey === undefined) return null;
  const cleanName = patch.name !== undefined ? cleanLabel(patch.name, 80) : current.name;
  const cleanGroup = patch.group !== undefined ? cleanLabel(patch.group, 120) : current.group;
  const cleanNote = patch.note !== undefined ? cleanLabel(patch.note, 500) : current.note;
  const cleanPatchTags = patch.tags !== undefined ? cleanTags(patch.tags) : current.tags;
  const nextAuth = patch.auth ?? current.auth;
  const passwordCredentialId = nextAuth === "password"
    ? (current.passwordCredentialId ?? current.id)
    : undefined;
  const repointed = alias !== current.alias || remoteCwd !== current.remoteCwd
    || cleanPort !== current.port || cleanKey !== current.privateKeyPath || nextAuth !== current.auth
    || nextShell !== (current.shell ?? "posix");
  const updated: SshConnection = {
    ...current,
    alias,
    remoteCwd,
    ...(cleanName ? { name: cleanName } : {}),
    ...(cleanPort ? { port: cleanPort } : {}),
    ...(cleanKey ? { privateKeyPath: cleanKey } : {}),
    ...(nextAuth ? { auth: nextAuth } : {}),
    ...(passwordCredentialId ? { passwordCredentialId } : {}),
    ...(nextShell !== "posix" ? { shell: nextShell } : {}),
    ...(cleanGroup ? { group: cleanGroup } : {}),
    ...(cleanPatchTags ? { tags: cleanPatchTags } : {}),
    ...(cleanNote ? { note: cleanNote } : {}),
    verified: repointed ? false : current.verified,
  };
  // A cleared optional field is removed, not left as an empty value.
  if (patch.port !== undefined && cleanPort === undefined) delete updated.port;
  if (patch.privateKeyPath !== undefined && cleanKey === undefined) delete updated.privateKeyPath;
  if (patch.name !== undefined && cleanName === undefined) delete updated.name;
  if (patch.group !== undefined && cleanGroup === undefined) delete updated.group;
  if (patch.tags !== undefined && cleanPatchTags === undefined) delete updated.tags;
  if (patch.note !== undefined && cleanNote === undefined) delete updated.note;
  if (nextAuth !== "password") delete updated.passwordCredentialId;
  if (nextShell === "posix") delete updated.shell;
  // A result for the old host says nothing about the new one: it goes with the repoint.
  if (repointed) delete updated.lastTest;
  connections[at] = updated;
  saveConnections(home, connections);
  return updated;
}

/**
 * Records that a connection's stored password was replaced. The credential version moves on so a
 * test made with the old password is stale (cleared here, and refused by `recordSshTest` if late).
 */
export function noteSshCredentialChanged(home: string, id: string): SshConnection | null {
  const connections = listSshConnections(home);
  const at = connections.findIndex((row) => row.id === id);
  if (at < 0) return null;
  const current = connections[at]!;
  const updated: SshConnection = {
    ...current,
    credentialVersion: (current.credentialVersion ?? 0) + 1,
  };
  delete updated.lastTest;
  connections[at] = updated;
  saveConnections(home, connections);
  return updated;
}

/**
 * Saves the outcome of one connection test on the connection record. When `expectedTarget` is
 * given (the key captured before the test began), a connection that was repointed or removed
 * meanwhile is left alone: a result for the old host never lands on the new one.
 */
export function recordSshTest(home: string, id: string, status: string, detail?: string, expectedTarget?: string): SshConnection | null {
  const connections = listSshConnections(home);
  const at = connections.findIndex((row) => row.id === id);
  if (at < 0) return null;
  if (expectedTarget !== undefined && sshConnectionTargetKey(connections[at]!) !== expectedTarget) return null;
  const cleanStatus = typeof status === "string" && status ? status.slice(0, 40) : "failed";
  const cleanDetail = typeof detail === "string" && detail ? detail.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300) : undefined;
  const updated: SshConnection = {
    ...connections[at]!,
    lastTest: { at: Date.now(), status: cleanStatus, ...(cleanDetail ? { detail: cleanDetail } : {}) },
  };
  connections[at] = updated;
  saveConnections(home, connections);
  return updated;
}

/** Drops a connection. Sessions pointing at it fall back to this computer when next read. */
export function removeSshConnection(home: string, id: string): boolean {
  const connections = listSshConnections(home);
  const next = connections.filter((row) => row.id !== id);
  if (next.length === connections.length) return false;
  saveConnections(home, next);
  return true;
}
