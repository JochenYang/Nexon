/**
 * A plain-language description of one approval request: what the call does, what it acts on,
 * and which effects the person is being asked to allow. The controller puts it on the live
 * `approval_request` event; the page renders the closed values through its own translations.
 *
 * This module is pure on purpose. It never reads the disk, never touches settings and never
 * formats a credential: the controller runs the result through the same redaction as the
 * command and description before the card is drawn.
 */

import crypto from "node:crypto";
import path from "node:path";
import { rememberableReason, type Verdict } from "./policy.js";

export type ApprovalAction =
  | "read"
  | "write"
  | "edit"
  | "execute"
  | "network"
  | "desktop"
  | "mcp"
  | "schedule"
  | "team"
  | "settings"
  | "other";

export type ApprovalCapability =
  | "read-only"
  | "writes-files"
  | "runs-commands"
  | "network"
  | "controls-app"
  | "changes-team"
  | "writes-schedule"
  | "changes-settings"
  | "external-tool";

export interface ApprovalTargetLabel {
  kind: "path" | "url" | "app" | "name" | "command";
  label: string;
}

export interface ApprovalDescription {
  action: ApprovalAction;
  target: ApprovalTargetLabel;
  capabilities: ApprovalCapability[];
  /** A short English sentence for logs and non-page surfaces; the page translates `action`. */
  summary: string;
  /** Whether the card may offer a session-scoped grant. */
  allowSession: boolean;
  /** Whether the card may offer a standing grant that survives a restart. */
  allowAlways: boolean;
  /** Stable identity of the operation without its file contents or replacement text. */
  grantKey: string;
}

export interface ApprovalDescriptionInput {
  tool?: { name: string; args: unknown } | null;
  command?: string;
  cwd?: string;
  app?: { name: string; path: string } | null;
  reason?: string | null;
}

const READ_TOOLS = new Set([
  "read", "grep", "find", "session_search", "memory", "ssh_read",
  "space_list", "space_get", "space_context_read", "list_workers", "read_lead",
]);
const TEAM_TOOLS = new Set([
  "start_team", "create_workers", "interrupt_worker", "team_control",
  "task_create", "task_send", "task_stop", "task_cancel", "task_take_over", "task_summary",
  "space_create", "space_update", "space_context_write",
  "send_to_lead", "send_to_worker", "claim_reports",
]);
const UI_ONLY_TOOLS = new Set(["ask", "render_widget", "present_plan", "update_steps", "plugin"]);
const NETWORK_TOOLS = new Set(["fetch", "websearch"]);

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function clipped(value: string, max: number): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) out[key] = stableValue(source[key]);
    return out;
  }
  return value;
}

function stableJson(value: unknown): string {
  try {
    return JSON.stringify(stableValue(value)) ?? String(value);
  } catch {
    return String(value);
  }
}

function normalizedCommand(command: string): string {
  return String(command ?? "").replace(/\s+/g, " ").trim();
}

function digest(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/**
 * The identity of a tool call for a remembered grant. The whole argument object is hashed,
 * so a grant covers exactly the operation and payload it was given for — a write to the same
 * path with new text, another remote host, another program or another schedule is a different
 * key and asks again. The digest keeps command text, paths and credentials out of the grants
 * file. A changed file on disk is caught separately by the content fingerprint.
 */
function identityOf(name: string, args: Record<string, unknown>, cwd: string | undefined, app: ApprovalDescriptionInput["app"]): string {
  if (name === "computer" && app?.path) return `app:${path.resolve(app.path)}`;
  const pathValue = text(args.path) || text(args.file_path);
  const normalized: Record<string, unknown> = { ...args };
  if (pathValue) normalized.path = path.resolve(cwd ?? process.cwd(), pathValue);
  return digest(stableJson(normalized));
}

export function approvalGrantKey(command: string, tool: ApprovalDescriptionInput["tool"], cwd: string | undefined, app?: ApprovalDescriptionInput["app"]): string {
  if (tool && tool.name !== "bash") {
    return `tool:${tool.name}:${identityOf(tool.name, asRecord(tool.args), cwd, app)}`;
  }
  return `bash:${digest(normalizedCommand(command))}`;
}

function targetFor(toolName: string | null, args: Record<string, unknown>, command: string, app: ApprovalDescriptionInput["app"]): ApprovalTargetLabel {
  if (toolName === "mail" && text(args.subject)) {
    const to = Array.isArray(args.to) ? args.to.filter((value): value is string => typeof value === "string").join(", ") : "";
    return { kind: "name", label: clipped(`to ${to || "(no recipient)"} — ${text(args.subject)}`, 200) };
  }
  const pathValue = text(args.path) || text(args.file_path);
  if (pathValue) return { kind: "path", label: clipped(pathValue, 200) };
  const url = text(args.url);
  if (url) return { kind: "url", label: clipped(url, 200) };
  if (app) return { kind: "app", label: clipped(`${app.name} — ${app.path}`, 240) };
  const query = text(args.query);
  if (query) return { kind: "name", label: clipped(query, 120) };
  const name = text(args.name) || text(args.id);
  if (name) return { kind: "name", label: clipped(name, 120) };
  if (toolName && toolName !== "bash") return { kind: "name", label: toolName };
  return { kind: "command", label: clipped(command, 160) };
}

export function describeApproval(input: ApprovalDescriptionInput): ApprovalDescription {
  const tool = input.tool ?? null;
  const name = tool?.name ?? null;
  const args = asRecord(tool?.args);
  const command = input.command ?? "";
  const target = targetFor(name, args, command, input.app);
  const reason = (input.reason ?? "") as NonNullable<Verdict["reason"]> | "";
  const grantKey = approvalGrantKey(command, tool, input.cwd, input.app);

  let action: ApprovalAction = "other";
  let capabilities: ApprovalCapability[] = [];
  let summary = "Use a tool";

  if (name && READ_TOOLS.has(name)) {
    action = "read";
    capabilities = ["read-only"];
    summary = "Read information";
  } else if (name === "write") {
    action = "write";
    capabilities = ["writes-files"];
    summary = "Write a file";
  } else if (name === "edit") {
    action = "edit";
    capabilities = ["writes-files"];
    summary = "Edit a file";
  } else if (name && NETWORK_TOOLS.has(name)) {
    action = "network";
    capabilities = ["network"];
    summary = name === "fetch" ? "Fetch a web page" : "Search the web";
  } else if (name === "browser") {
    action = text(args.url) ? "network" : "desktop";
    capabilities = text(args.url) ? ["network"] : ["controls-app"];
    summary = "Use the browser";
  } else if (name === "computer") {
    action = "desktop";
    capabilities = ["controls-app"];
    summary = "Control a desktop app";
  } else if (name === "schedule") {
    action = "schedule";
    capabilities = ["writes-schedule"];
    summary = "Run or change a scheduled task";
  } else if (name && TEAM_TOOLS.has(name)) {
    action = "team";
    capabilities = ["changes-team"];
    summary = "Change a team or task";
  } else if (name === "nexon_config") {
    action = "settings";
    capabilities = ["changes-settings"];
    summary = "Change Nexon settings";
  } else if (name && UI_ONLY_TOOLS.has(name)) {
    action = "other";
    capabilities = ["read-only"];
    summary = "Show a prompt";
  } else if (name === "ssh_exec" || name === "code" || name === "bash" || name === null || name === "bash") {
    action = "execute";
    capabilities = ["runs-commands"];
    summary = "Run a command";
  } else if (name === "ssh_write") {
    action = "write";
    capabilities = ["writes-files"];
    summary = "Write a file on a remote host";
  } else if (name === "ssh_read") {
    action = "read";
    capabilities = ["read-only"];
    summary = "Read a file on a remote host";
  } else if (name === "office") {
    const create = text(args.action) === "create";
    action = create ? "write" : "read";
    capabilities = [create ? "writes-files" : "read-only"];
    summary = create ? "Create an office document" : "Read an office document";
  } else if (name === "mail") {
    const send = text(args.action) === "send";
    action = send ? "network" : "read";
    capabilities = [send ? "network" : "read-only"];
    summary = send ? "Send an email" : "Read mail";
  } else if (name) {
    action = "mcp";
    capabilities = ["external-tool"];
    summary = `Call ${name}`;
  } else {
    action = "execute";
    capabilities = ["runs-commands"];
    summary = "Run a command";
  }

  // A network call, a broad read, a terminal refusal and a plan-mode refusal are never stood in
  // for by a rememberable grant. Operations whose target or content cannot be checked by a
  // local fingerprint — remote commands, a program run through `code`, a scheduled task, a
  // desktop batch, settings and team changes — are allow-once only. The controller still
  // remembers `allow-once` for the reasons `rememberableReason` names.
  const rememberable = reason !== "" && rememberableReason(reason);
  const blockedByScope = name === "browser" || name === "nexon_config" || name === "plugin"
    || name === "mail"
    || name === "computer" || name === "code" || name === "schedule"
    || name === "ssh_exec" || name === "ssh_write" || name === "ssh_read"
    || (name !== null && TEAM_TOOLS.has(name));
  const allowSession = rememberable && !blockedByScope;
  const allowAlways = allowSession;

  return { action, target, capabilities, summary, allowSession, allowAlways, grantKey };
}
