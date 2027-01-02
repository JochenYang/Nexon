/**
 * Connector operations shared by the HTTP routes and the tests: list the catalog with each
 * instance's state, start an OAuth connection, disconnect, and toggle enable.
 *
 * The state machine is derived, never stored: a connector is connected when a grant for its
 * instance exists, needs re-authorization when the grant is missing or rejected, and reports a
 * missing CLI dependency for CLI carriers.
 */
import fs from "node:fs";
import path from "node:path";
import { connectorEntry, CONNECTOR_CATALOG, type ConnectorCatalogEntry } from "./catalog.js";
import {
  deleteConnectorGrant,
  readConnectorGrant,
  revokeConnectorGrant,
  startConnectorAuthorization,
} from "./oauth.js";
import {
  connectorCredentialRef,
  getConnectorInstance,
  listConnectorInstances,
  readConnectorsFile,
  removeConnectorInstance,
  upsertConnectorInstance,
  type ConnectorInstance,
  type CustomConnectorSpec,
} from "./store.js";
import {
  argsHaveMaskedSecret,
  maskedArgs,
  maskedUrl,
  mergeMaskedArgs,
  mergeUrlSecrets,
  originOf,
  urlHasMaskedSecret,
  type McpRegistry,
} from "../mcp.js";
import { connectorServerName } from "./runtime.js";
import {
  LARK_AUTH_HOSTS,
  LARK_CLI_SPEC,
  LARK_CONFIG_INIT_ARGS,
  WECOM_CLI_SPEC,
  WECOM_AUTH_HOSTS,
  DINGTALK_CLI_SPEC,
  DINGTALK_AUTH_HOSTS,
  TMEET_CLI_SPEC,
  TMEET_AUTH_HOSTS,
  checkCliStatus,
  cliInstallCommand,
  ensureCliInstalled,
  larkNeedsConfig,
  logoutCli,
  probeCli,
  startCliAuth,
  stopActiveCliAuth,
  resolveCliExecutable,
  type CliAuthState,
  type CliExec,
} from "./cli.js";
import { uninstallManagedCli } from "./cli-install.js";
import { resolveNexonHome } from "../profile.js";
import { disabledTools } from "../session.js";
import { testConnection, type MailPresetId } from "../mail/index.js";
import { deleteStoredSecret, getStoredSecret, putStoredSecret } from "../providers/store.js";

export type ConnectorState =
  | "connected"
  | "starting"
  | "needs-auth"
  | "needs-reauth"
  | "disabled"
  | "dependency-missing"
  | "error";

/** Placeholder shown instead of a stored custom connector header or env value. */
export const CUSTOM_SECRET_MASK = "••••••";

export type ConnectorDiagnosticKind =
  | "needs-auth"
  | "reauth"
  | "dependency-missing"
  | "config"
  | "network"
  | "auth"
  | "service"
  | "not-ready";

export type ConnectorRecoveryAction =
  | "connect"
  | "reauth"
  | "retry"
  | "check-dependency"
  | "edit-config"
  | "reload";

export interface ConnectorDiagnostic {
  kind: ConnectorDiagnosticKind;
  action?: ConnectorRecoveryAction;
  message?: string;
  retryable?: boolean;
}

export interface ConnectorToolDetail {
  name: string;
  qualified: string;
  description: string;
  disabled: boolean;
  policy: boolean;
}

export interface ConnectorRow {
  id: string;
  connectorId: string;
  name: Record<string, string>;
  description: Record<string, string>;
  category: ConnectorCatalogEntry["category"];
  carrier: ConnectorCatalogEntry["carrier"];
  state: ConnectorState;
  enabled: boolean;
  /** True when a saved instance exists for this catalog entry (custom connectors are always true). */
  configured?: boolean;
  label?: string;
  /** Server name in the MCP registry for mcp-oauth carriers. */
  serverName?: string;
  /** Setup hint from the catalog entry (app passwords, IMAP enablement). */
  hint?: Record<string, string>;
  error?: string;
  /** Structured reason the connector cannot be used and the recovery action the page should offer. */
  diagnostic?: ConnectorDiagnostic;
  tools?: number;
  /** Per-tool details for a connected MCP-backed connector (disabled state from settings). */
  toolDetails?: ConnectorToolDetail[];
  /** Definition of a custom connector (editable on the connectors page). */
  custom?: CustomConnectorSpec;
  /** CLI login in progress: the URL the page should open next and which step it is. */
  authorizationUrl?: string;
  authStep?: "config" | "login";
  /** True when Nexon has a managed CLI package installed under <home>/tools/<program>. */
  cliInstalled?: boolean;
}

function isAuthFailureText(message: string | undefined): boolean {
  return typeof message === "string" && /invalid_grant|unauthorized|forbidden|\b401\b|\b403\b|oauth|invalid_token|needs.?auth|reauth|授权/i.test(message);
}

function isNetworkFailureText(message: string | undefined): boolean {
  return typeof message === "string" && /timeout|timed out|network|econnrefused|econnreset|econnaborted|enotfound|etimedout|eai_again|ehostunreach|fetch failed|socket|dns/i.test(message);
}

function isConfigFailureText(message: string | undefined): boolean {
  return typeof message === "string" && /配置|config|缺少|未设置|未启用|missing|required|必填/i.test(message);
}

/** Turn a failed server error string into the page's state + recovery action. */
function classifyFailure(message: string | undefined): { state: ConnectorState; diagnostic: ConnectorDiagnostic } {
  const text = typeof message === "string" && message.length > 0 ? message : undefined;
  const withMessage = text !== undefined ? { message: text } : {};
  if (isNetworkFailureText(text)) {
    return { state: "error", diagnostic: { kind: "network", action: "retry", retryable: true, ...withMessage } };
  }
  if (isAuthFailureText(text)) {
    return { state: "needs-reauth", diagnostic: { kind: "reauth", action: "reauth", ...withMessage } };
  }
  if (isConfigFailureText(text)) {
    return { state: "error", diagnostic: { kind: "config", action: "edit-config", ...withMessage } };
  }
  return { state: "error", diagnostic: { kind: "service", action: "retry", ...withMessage } };
}

function toolDetailsOf(
  status: { toolDetails?: Array<{ name: string; qualified: string; description: string }> },
  off: Set<string>,
): ConnectorToolDetail[] {
  return (status.toolDetails ?? []).map((tool) => ({
    name: tool.name,
    qualified: tool.qualified,
    description: tool.description,
    disabled: off.has(tool.qualified),
    // MCP tools go through the permission gate, so every one of them has a policy selector.
    policy: true,
  }));
}

function catalogNames(entry: ConnectorCatalogEntry): Record<string, string> {
  return entry.name;
}

export function listConnectorRows(home: string, registry?: McpRegistry | null): ConnectorRow[] {
  const instances = listConnectorInstances(home);
  // An older file stored custom header/env values inline: move them to the credential store once,
  // leaving only key names behind.
  for (const instance of instances) {
    if (!instance.custom) continue;
    const headers = instance.custom.headers;
    const env = instance.custom.env;
    const hasInline = (map: Record<string, string> | undefined): boolean =>
      map !== undefined && Object.values(map).some((value) => value !== "");
    if (!hasInline(headers) && !hasInline(env)) continue;
    const existing = readCustomSecret(home, instance.id);
    const values = (map: Record<string, string> | undefined, stored: Record<string, string> | undefined): Record<string, string> | undefined => {
      if (!map) return stored;
      const out: Record<string, string> = { ...(stored ?? {}) };
      for (const [key, value] of Object.entries(map)) {
        if (value !== "") out[key] = value;
      }
      return Object.keys(out).length > 0 ? out : undefined;
    };
    const merged = { headers: values(headers, existing.headers), env: values(env, existing.env) };
    const publicSpec = { ...instance.custom };
    if (headers) publicSpec.headers = Object.fromEntries(Object.keys(headers).map((key) => [key, ""]));
    if (env) publicSpec.env = Object.fromEntries(Object.keys(env).map((key) => [key, ""]));
    instance.custom = publicSpec;
    writeCustomSecret(home, instance.id, {
      ...(merged.headers ? { headers: merged.headers } : {}),
      ...(merged.env ? { env: merged.env } : {}),
    });
    upsertConnectorInstance(home, instance);
  }
  const byConnector = new Map<string, ConnectorInstance>();
  for (const instance of instances) {
    if (!byConnector.has(instance.connectorId)) byConnector.set(instance.connectorId, instance);
  }
  const rows: ConnectorRow[] = [];
  const off = new Set(disabledTools(home));
  for (const entry of CONNECTOR_CATALOG) {
    const instance = byConnector.get(entry.id);
    const row: ConnectorRow = {
      id: instance?.id ?? entry.id,
      connectorId: entry.id,
      name: catalogNames(entry),
      description: entry.description,
      category: entry.category,
      carrier: entry.carrier,
      state: "needs-auth",
      // A catalog entry that was never connected is available to connect: `enabled` only turns
      // false once the person explicitly disables an instance.
      enabled: instance?.enabled ?? true,
    };
    if (instance) row.configured = true;
    if (entry.hint) row.hint = { ...entry.hint };
    if (instance?.label) row.label = instance.label;
    if (entry.carrier === "mcp-oauth") {
      const serverName = connectorServerName(instance?.id ?? entry.id);
      row.serverName = serverName;
      const grant = instance ? readConnectorGrant(home, instance.id) : null;
      const status = registry?.status().find((item) => item.name === serverName);
      if (instance && !instance.enabled) {
        row.state = "disabled";
      } else if (!instance || !grant?.tokens) {
        row.state = "needs-auth";
        if (instance) row.diagnostic = { kind: "needs-auth", action: "connect" };
      } else if (status?.state === "ready") {
        row.state = "connected";
        row.tools = status.tools;
        row.toolDetails = toolDetailsOf(status, off);
      } else if (status?.state === "failed") {
        const classified = classifyFailure(status.error);
        row.state = classified.state;
        row.diagnostic = classified.diagnostic;
        if (status.error !== undefined) row.error = status.error;
      } else {
        // The grant exists but the server is not ready yet: never show it as connected.
        row.state = "starting";
        row.diagnostic = { kind: "not-ready", action: "retry" };
      }
    } else if (entry.carrier === "cli") {
      // A CLI connector is connected when the vendor CLI reports a signed-in account.
      const spec = cliSpecOf(entry.id);
      if (spec) row.cliInstalled = resolveCliExecutable(spec, home).managed;
      if (instance && !instance.enabled) row.state = "disabled";
      else row.state = cliStateOf(home, entry.id);
      const flow = cliAuthFlows.get(cliFlowKey(home, entry.id));
      if (flow) {
        row.authorizationUrl = flow.url;
        row.authStep = flow.step;
        if (flow.error) {
          row.state = "error";
          row.error = flow.error;
        }
      }
      if (row.state === "dependency-missing") {
        row.diagnostic = { kind: "dependency-missing", action: "check-dependency" };
      } else if (row.state === "error") {
        const message = row.error;
        row.diagnostic = isNetworkFailureText(message)
          ? { kind: "network", action: "retry", retryable: true, ...(message ? { message } : {}) }
          : { kind: "service", action: "retry", ...(message ? { message } : {}) };
      } else if (row.state === "needs-reauth" && row.configured) {
        row.diagnostic = { kind: "reauth", action: "reauth" };
      } else if (row.state === "needs-auth" && row.configured) {
        row.diagnostic = { kind: "needs-auth", action: "connect" };
      }
    } else if (entry.carrier === "mail") {
      if (instance && !instance.enabled) row.state = "disabled";
      else if (!instance) row.state = "needs-auth";
      else {
        const hasSecret = instance.credentialRef !== undefined && getStoredSecret(home, instance.credentialRef) !== null;
        if (hasSecret && instance.config?.address) {
          row.state = "connected";
        } else {
          row.state = "needs-auth";
          row.diagnostic = { kind: "needs-auth", action: "connect" };
        }
      }
    }
    rows.push(row);
  }
  // Custom connectors defined on this page: each is its own row, never part of the catalog.
  for (const instance of instances) {
    if (!instance.custom) continue;
    const serverName = connectorServerName(instance.id);
    const status = registry?.status().find((item) => item.name === serverName);
    const descriptionFallback = instance.custom.description
      ?? (instance.custom.transport === "http"
        ? maskedUrl(instance.custom.url ?? "")
        : instance.custom.command ?? "");
    const row: ConnectorRow = {
      id: instance.id,
      connectorId: instance.id,
      name: { "zh-CN": instance.custom.name, en: instance.custom.name },
      description: { "zh-CN": descriptionFallback, en: descriptionFallback },
      category: "developer",
      carrier: "custom",
      state: "starting",
      enabled: instance.enabled,
      configured: true,
      serverName,
      custom: maskCustomSpec(instance.custom),
    };
    if (!instance.enabled) {
      row.state = "disabled";
    } else if (status?.state === "ready") {
      row.state = "connected";
      row.tools = status.tools;
      row.toolDetails = toolDetailsOf(status, off);
    } else if (status?.state === "failed") {
      const classified = classifyFailure(status.error);
      row.state = classified.state;
      row.diagnostic = classified.diagnostic;
      if (status.error !== undefined) row.error = status.error;
    } else {
      row.state = "starting";
      row.diagnostic = { kind: "not-ready", action: "retry" };
    }
    rows.push(row);
  }
  return rows;
}

function cleanStringMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const name = key.trim();
    if (!name || typeof value !== "string") continue;
    out[name] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Validate a custom connector form the same way the store parses it. */
export function validateCustomConnector(input: unknown): { ok: true; spec: CustomConnectorSpec } | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "自定义连接器配置必须是对象。" };
  const raw = input as Record<string, unknown>;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 60) return { ok: false, error: "名称不能为空，且不超过 60 个字符。" };
  const transport = raw.transport === "stdio" ? "stdio" : raw.transport === "http" ? "http" : null;
  if (!transport) return { ok: false, error: "类型必须是远程 URL（http）或本地命令（stdio）。" };
  const spec: CustomConnectorSpec = { name, transport };
  if (typeof raw.description === "string" && raw.description.trim() !== "") {
    const desc = raw.description.trim();
    if (desc.length > 200) return { ok: false, error: "说明不超过 200 个字符。" };
    spec.description = desc;
  }
  if (transport === "http") {
    const url = typeof raw.url === "string" ? raw.url.trim() : "";
    if (!url) return { ok: false, error: "远程连接器需要填写 URL。" };
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, error: "URL 不是合法地址。" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, error: "URL 必须以 http:// 或 https:// 开头。" };
    spec.url = url;
    const headers = cleanStringMap(raw.headers);
    if (headers) spec.headers = headers;
  } else {
    const command = typeof raw.command === "string" ? raw.command.trim() : "";
    if (!command) return { ok: false, error: "本地连接器需要填写命令。" };
    if (command.length > 500) return { ok: false, error: "命令过长。" };
    spec.command = command;
    if (Array.isArray(raw.args)) {
      const args = raw.args.filter((value): value is string => typeof value === "string");
      if (args.some((arg) => arg.length > 1000) || args.length > 100) return { ok: false, error: "参数过多或过长。" };
      if (args.length > 0) spec.args = args;
    }
    const env = cleanStringMap(raw.env);
    if (env) spec.env = env;
    if (typeof raw.cwd === "string" && raw.cwd.trim() !== "") spec.cwd = raw.cwd.trim();
  }
  return { ok: true, spec };
}

function newCustomConnectorId(home: string): string {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const id = `custom-${Math.random().toString(16).slice(2, 10)}`;
    if (!listConnectorInstances(home).some((item) => item.id === id)) return id;
  }
  return `custom-${Date.now().toString(16)}`;
}

/** Mask stored header/env/args values and URL credentials so the page never receives them. */
function maskCustomSpec(spec: CustomConnectorSpec): CustomConnectorSpec {
  const mask = (map: Record<string, string> | undefined): Record<string, string> | undefined => {
    if (!map) return undefined;
    const out: Record<string, string> = {};
    for (const key of Object.keys(map)) out[key] = CUSTOM_SECRET_MASK;
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const copy: CustomConnectorSpec = { ...spec };
  const headers = mask(spec.headers);
  if (headers) copy.headers = headers; else delete copy.headers;
  const env = mask(spec.env);
  if (env) copy.env = env; else delete copy.env;
  if (spec.url !== undefined) copy.url = maskedUrl(spec.url);
  if (spec.args !== undefined) copy.args = maskedArgs(spec.args);
  return copy;
}

/** Custom connector headers/env live in the credential store; connectors.json keeps only key names. */
function readCustomSecret(home: string, id: string): { headers?: Record<string, string>; env?: Record<string, string> } {
  const raw = getStoredSecret(home, connectorCredentialRef(id));
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const row = parsed as Record<string, unknown>;
    const pick = (value: unknown): Record<string, string> | undefined => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
      const out: Record<string, string> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (typeof entry === "string" && entry !== "") out[key] = entry;
      }
      return Object.keys(out).length > 0 ? out : undefined;
    };
    const headers = pick(row.headers);
    const env = pick(row.env);
    return { ...(headers ? { headers } : {}), ...(env ? { env } : {}) };
  } catch {
    return {};
  }
}

/**
 * Split a validated spec into the public part (keys only) and the secret values. Blank or masked
 * values keep the previously stored secret for that key; a removed key drops it.
 */
function splitCustomSecrets(
  spec: CustomConnectorSpec,
  previous: { headers?: Record<string, string>; env?: Record<string, string> },
): { publicSpec: CustomConnectorSpec; secret: { headers?: Record<string, string>; env?: Record<string, string> } } {
  const publicSpec: CustomConnectorSpec = { ...spec };
  const resolve = (
    input: Record<string, string> | undefined,
    stored: Record<string, string> | undefined,
  ): { publicKeys: Record<string, string> | undefined; values: Record<string, string> | undefined } => {
    if (!input) return { publicKeys: undefined, values: undefined };
    const publicKeys: Record<string, string> = {};
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(input)) {
      publicKeys[key] = "";
      if (value === "" || value === CUSTOM_SECRET_MASK) {
        if (stored && stored[key]) values[key] = stored[key];
      } else {
        values[key] = value;
      }
    }
    return {
      publicKeys: Object.keys(publicKeys).length > 0 ? publicKeys : undefined,
      values: Object.keys(values).length > 0 ? values : undefined,
    };
  };
  const headers = resolve(spec.headers, previous.headers);
  const env = resolve(spec.env, previous.env);
  if (headers.publicKeys) publicSpec.headers = headers.publicKeys; else delete publicSpec.headers;
  if (env.publicKeys) publicSpec.env = env.publicKeys; else delete publicSpec.env;
  return {
    publicSpec,
    secret: {
      ...(headers.values ? { headers: headers.values } : {}),
      ...(env.values ? { env: env.values } : {}),
    },
  };
}

function writeCustomSecret(home: string, id: string, secret: { headers?: Record<string, string>; env?: Record<string, string> }): void {
  const ref = connectorCredentialRef(id);
  if (!secret.headers && !secret.env) {
    deleteStoredSecret(home, ref);
    return;
  }
  putStoredSecret(home, ref, JSON.stringify(secret));
}

export function addCustomConnector(home: string, input: unknown): { ok: true; instance: ConnectorInstance } | { ok: false; error: string } {
  const validated = validateCustomConnector(input);
  if (!validated.ok) return validated;
  const id = newCustomConnectorId(home);
  const { publicSpec, secret } = splitCustomSecrets(validated.spec, {});
  const instance: ConnectorInstance = {
    id,
    connectorId: id,
    enabled: true,
    custom: publicSpec,
    createdAt: Date.now(),
  };
  writeCustomSecret(home, id, secret);
  upsertConnectorInstance(home, instance);
  return { ok: true, instance };
}

/** Stable JSON ordering for comparing two specs read from disk and memory. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sameCustomTarget(left: CustomConnectorSpec, right: CustomConnectorSpec): boolean {
  if (left.transport !== right.transport) return false;
  if (left.transport === "http") {
    try {
      return new URL(left.url ?? "").toString() === new URL(right.url ?? "").toString();
    } catch {
      return left.url === right.url;
    }
  }
  return left.command === right.command
    && JSON.stringify(left.args ?? []) === JSON.stringify(right.args ?? [])
    && (left.cwd ?? "") === (right.cwd ?? "");
}

/** True when any submitted secret value is blank or the mask placeholder. */
function hasUnfilledSecret(spec: CustomConnectorSpec): boolean {
  const unfilled = (map: Record<string, string> | undefined): boolean =>
    map !== undefined && Object.values(map).some((value) => value === "" || value === CUSTOM_SECRET_MASK);
  return unfilled(spec.headers) || unfilled(spec.env);
}

export function updateCustomConnector(home: string, id: string, input: unknown): { ok: true; instance: ConnectorInstance } | { ok: false; error: string } {
  const existing = getConnectorInstance(id, home);
  if (!existing || !existing.custom) return { ok: false, error: "没有这个自定义连接器。" };
  const validated = validateCustomConnector(input);
  if (!validated.ok) return validated;
  // The page receives URL credentials and credential-shaped args masked. Restore those masked
  // slots from the stored target only while the target itself did not change; otherwise require
  // the person to re-enter them so old credentials are never carried to another host/command.
  const incoming = validated.spec;
  if (incoming.transport === "http" && incoming.url !== undefined && urlHasMaskedSecret(incoming.url)) {
    const storedUrl = existing.custom.transport === "http" ? existing.custom.url : undefined;
    if (storedUrl === undefined || originOf(storedUrl) !== originOf(incoming.url)) {
      return { ok: false, error: "连接目标已变化，请重新填写 URL 中的凭据。" };
    }
    incoming.url = mergeUrlSecrets(storedUrl, incoming.url);
    if (urlHasMaskedSecret(incoming.url)) {
      return { ok: false, error: "URL 中的凭据未填写完整，请重新填写。" };
    }
  }
  if (incoming.transport === "stdio" && incoming.args !== undefined && argsHaveMaskedSecret(incoming.args)) {
    if (
      existing.custom.transport !== "stdio"
      || existing.custom.command !== incoming.command
      || (existing.custom.cwd ?? "") !== (incoming.cwd ?? "")
    ) {
      return { ok: false, error: "连接目标已变化，请重新填写参数中的凭据。" };
    }
    incoming.args = mergeMaskedArgs(existing.custom.args ?? [], incoming.args);
    if (argsHaveMaskedSecret(incoming.args)) {
      return { ok: false, error: "参数中的凭据未填写完整，请重新填写。" };
    }
  }
  // Stored values belong to the old target: a URL, command or working folder change must be
  // followed by re-entering the headers/env instead of silently carrying them to the new target.
  const sameTarget = sameCustomTarget(existing.custom, incoming);
  if (!sameTarget && hasUnfilledSecret(incoming)) {
    return { ok: false, error: "连接目标已变化，请重新填写请求头或环境变量的值。" };
  }
  const previousSecret = readCustomSecret(home, id);
  const previousPublicSpec = existing.custom;
  const { publicSpec, secret } = splitCustomSecrets(incoming, sameTarget ? previousSecret : {});
  existing.custom = publicSpec;
  writeCustomSecret(home, id, secret);
  try {
    upsertConnectorInstance(home, existing);
  } catch (err) {
    // The write may have replaced the file and then failed while tightening permissions. Leave
    // the new secret only when the complete new public spec really reached disk; restore the old
    // one only when the old spec is confirmed on disk; otherwise clear the credential so no
    // target can keep using a secret that may belong to another target.
    const original = err instanceof Error ? err.message : String(err);
    let persisted: ConnectorInstance | undefined;
    let readbackFailed = false;
    try {
      persisted = readConnectorsFile(home, true).instances.find((item) => item.id === id);
    } catch {
      readbackFailed = true;
    }
    if (!readbackFailed && persisted?.custom && canonicalJson(persisted.custom) === canonicalJson(publicSpec)) {
      return { ok: true, instance: persisted };
    }
    if (!readbackFailed && persisted?.custom && canonicalJson(persisted.custom) === canonicalJson(previousPublicSpec)) {
      try {
        writeCustomSecret(home, id, previousSecret);
      } catch (restoreErr) {
        const restore = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
        return { ok: false, error: `${original}；恢复旧凭据失败：${restore}` };
      }
      return { ok: false, error: original };
    }
    const reason = readbackFailed
      ? "无法确认连接器配置是否已写入"
      : "连接器配置当前状态不明";
    try {
      deleteStoredSecret(home, connectorCredentialRef(id));
    } catch (clearErr) {
      const clear = clearErr instanceof Error ? clearErr.message : String(clearErr);
      return { ok: false, error: `${original}；${reason}，且清除凭据失败：${clear}，请手动检查连接器配置与凭据` };
    }
    return { ok: false, error: `${original}；${reason}，已清除该连接器的凭据，请检查后重新填写` };
  }
  return { ok: true, instance: existing };
}

export function removeCustomConnector(home: string, id: string): boolean {
  const existing = getConnectorInstance(id, home);
  if (!existing || !existing.custom) return false;
  revokeConnectorGrant(home, id);
  deleteStoredSecret(home, connectorCredentialRef(id));
  return removeConnectorInstance(id, home);
}

/** Last CLI status check result, cached per home+connector so listing stays synchronous. */
const cliStateCache = new Map<string, { state: ConnectorState; at: number }>();
const CLI_STATE_TTL_MS = 15_000;
/** In-flight checks per home+connector so repeated GETs do not spawn parallel CLI probes. */
const cliRefreshing = new Map<string, Promise<CliAuthState>>();
/** Last known CLI states persisted per home so the first page open after a restart is instant. */
const cliDiskCache = new Map<string, Record<string, { state: ConnectorState; at: number }>>();

function cliStateFile(home: string): string {
  return path.join(home, "connector-cli-state.json");
}

function diskCliStates(home: string): Record<string, { state: ConnectorState; at: number }> {
  const cached = cliDiskCache.get(home);
  if (cached) return cached;
  let states: Record<string, { state: ConnectorState; at: number }> = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(cliStateFile(home), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const raw = (parsed as { states?: unknown }).states;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
          const row = entry as Record<string, unknown>;
          if (typeof row.state === "string") states[id] = { state: row.state as ConnectorState, at: typeof row.at === "number" ? row.at : 0 };
        }
      }
    }
  } catch {
    states = {};
  }
  cliDiskCache.set(home, states);
  return states;
}

function rememberCliState(home: string, connectorId: string, state: ConnectorState): void {
  const entry = { state, at: Date.now() };
  cliStateCache.set(`${home}\u0000${connectorId}`, entry);
  const states = diskCliStates(home);
  states[connectorId] = entry;
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(cliStateFile(home), JSON.stringify({ version: 1, states }), "utf8");
  } catch {
    // A write failure only costs the next start one probe; the in-memory state still stands.
  }
}

/** CLI login steps in progress (link to open now, error when a step failed). */
interface CliAuthFlow {
  url: string;
  step: "config" | "login";
  error?: string;
}
const cliAuthFlows = new Map<string, CliAuthFlow>();

function cliFlowKey(home: string, connectorId: string): string {
  return `${home}\u0000${connectorId}`;
}

function setCliFlow(home: string | undefined, connectorId: string, flow: CliAuthFlow): void {
  if (!home) return;
  cliAuthFlows.set(cliFlowKey(home, connectorId), flow);
}

function setCliFlowError(home: string | undefined, connectorId: string, url: string, step: "config" | "login", error: string): void {
  setCliFlow(home, connectorId, { url, step, error });
}

function clearCliFlow(home: string, connectorId: string): void {
  cliAuthFlows.delete(cliFlowKey(home, connectorId));
}

function cliStateOf(home: string, connectorId: string): ConnectorState {
  const key = `${home}\u0000${connectorId}`;
  const cached = cliStateCache.get(key);
  if (cached) return cached.state;
  const persisted = diskCliStates(home)[connectorId];
  if (persisted) {
    cliStateCache.set(key, persisted);
    return persisted.state;
  }
  // Keep the last known state when the TTL expired: a stale answer beats flickering to needs-auth
  // while the background refresh is on its way.
  return "needs-auth";
}

/** Refresh the CLI status for one connector (async) and update the row cache. */
export async function refreshCliState(
  home: string,
  connectorId: string,
  exec?: CliExec,
): Promise<CliAuthState> {
  const key = `${home}\u0000${connectorId}`;
  const cached = cliStateCache.get(key);
  if (exec === undefined && cached && Date.now() - cached.at < CLI_STATE_TTL_MS) {
    return cached.state === "connected" ? "connected" : "signed-out";
  }
  const inFlight = cliRefreshing.get(key);
  if (inFlight) return await inFlight;
  const run = (async (): Promise<CliAuthState> => {
    const spec = cliSpecOf(connectorId);
    if (!spec) return "unconfigured";
    const probe = await probeCli(spec, {
      ...(exec ? { exec } : {}),
      home,
    });
    if (!probe.ok || !probe.installed) {
      rememberCliState(home, connectorId, "dependency-missing");
      return "unconfigured";
    }
    if (probe.meetsMin === false) {
      rememberCliState(home, connectorId, "dependency-missing");
      return "unconfigured";
    }
    const status = await checkCliStatus(spec, {
      ...(exec ? { exec } : {}),
      home,
      ...(probe.executable ? { executable: probe.executable } : {}),
    });
    const mapped: ConnectorState =
      status.state === "connected" ? "connected"
        : status.state === "signed-out" || status.state === "unconfigured" ? "needs-auth"
          : status.state === "error" ? "error" : "needs-reauth";
    rememberCliState(home, connectorId, mapped);
    return status.state;
  })();
  cliRefreshing.set(key, run);
  try {
    return await run;
  } finally {
    cliRefreshing.delete(key);
  }
}

function cliSpecOf(connectorId: string) {
  if (connectorId === "feishu") return LARK_CLI_SPEC;
  if (connectorId === "wecom") return WECOM_CLI_SPEC;
  if (connectorId === "dingtalk") return DINGTALK_CLI_SPEC;
  if (connectorId === "tencent-meeting") return TMEET_CLI_SPEC;
  return undefined;
}

export function connectorCliProgram(connectorId: string): string | undefined {
  return cliSpecOf(connectorId)?.program;
}

function cliHostsOf(connectorId: string): string[] {
  if (connectorId === "feishu") return LARK_AUTH_HOSTS;
  if (connectorId === "wecom") return WECOM_AUTH_HOSTS;
  if (connectorId === "dingtalk") return DINGTALK_AUTH_HOSTS;
  if (connectorId === "tencent-meeting") return TMEET_AUTH_HOSTS;
  return [];
}

export function setConnectorEnabled(
  home: string,
  connectorId: string,
  enabled: boolean,
): ConnectorRow | undefined {
  const existing = listConnectorInstances(home).find(
    (item) => item.connectorId === connectorId || item.id === connectorId,
  );
  const entry = connectorEntry(connectorId);
  // Custom connectors are addressed by their instance id; catalog entries by their catalog id.
  if (!entry && !existing?.custom) return undefined;
  const instance: ConnectorInstance = existing ?? {
    id: connectorId,
    connectorId,
    enabled,
    createdAt: Date.now(),
  };
  instance.enabled = enabled;
  upsertConnectorInstance(home, instance);
  return listConnectorRows(home).find((row) => row.id === instance.id);
}

export async function disconnectConnector(home: string, connectorId: string, exec?: CliExec): Promise<{ ok: boolean; error?: string }> {
  const instance = getConnectorInstance(connectorId, home)
    ?? listConnectorInstances(home).find((item) => item.connectorId === connectorId);
  const entry = connectorEntry(instance?.connectorId ?? connectorId);
  if (!instance && !entry) return { ok: false, error: "没有这个连接器实例。" };
  if (instance?.custom) {
    // Removing a custom connector's access is switching it off; the definition stays for editing.
    instance.enabled = false;
    upsertConnectorInstance(home, instance);
    revokeConnectorGrant(home, instance.id);
    return { ok: true };
  }
  if (entry?.carrier === "cli") {
    const spec = cliSpecOf(entry.id);
    if (spec) clearCliFlow(home, entry.id);
    if (spec) {
      // Disconnect signs this account out only; the managed CLI package stays installed until
      // the connector is explicitly removed/uninstalled.
      const result = await logoutCli(spec, { ...(exec ? { exec } : {}), home });
      if (result.ok) {
        rememberCliState(home, entry.id, "needs-auth");
      } else if (result.unsupported) {
        // No logout command at all: disconnect only switches the connector off in Nexon.
        const target: ConnectorInstance = instance ?? {
          id: entry.id,
          connectorId: entry.id,
          enabled: false,
          createdAt: Date.now(),
        };
        target.enabled = false;
        upsertConnectorInstance(home, target);
      } else {
        return { ok: false, error: result.error ?? "退出登录失败" };
      }
    }
  } else if (entry?.carrier === "mail") {
    if (!instance) return { ok: false, error: "没有这个连接器实例。" };
    deleteStoredSecret(home, connectorCredentialRef(instance.id));
    if (instance.credentialRef) deleteStoredSecret(home, instance.credentialRef);
  } else {
    if (!instance) return { ok: false, error: "没有这个连接器实例。" };
    // Bumps the generation so any in-flight refresh or authorization write becomes a no-op.
    revokeConnectorGrant(home, instance.id);
  }
  return { ok: true };
}

/**
 * Remove a CLI connector completely: stop any pending login, sign out when the CLI supports it,
 * delete the managed tools directory and drop the instance.
 */
export async function uninstallCliConnector(
  home: string,
  connectorId: string,
  exec?: CliExec,
): Promise<{ ok: boolean; error?: string; removed: boolean }> {
  const spec = cliSpecOf(connectorId);
  if (!spec) return { ok: false, error: `连接器 "${connectorId}" 不是 CLI 连接器。`, removed: false };
  clearCliFlow(home, connectorId);
  stopActiveCliAuth(spec.program);
  if (spec.logoutArgs && spec.logoutArgs.length > 0) {
    const loggedOut = await logoutCli(spec, { ...(exec ? { exec } : {}), home });
    if (!loggedOut.ok) {
      // A signed-out account has nothing to log out from; other failures stop the removal.
      const stillSignedIn = await checkCliStatus(spec, {
        ...(exec ? { exec } : {}),
        home,
      });
      if (stillSignedIn.state === "connected") {
        return { ok: false, error: loggedOut.error ?? "退出登录失败，未卸载。", removed: false };
      }
    }
  }
  const removed = uninstallManagedCli(spec, home);
  if (removed.error) return { ok: false, error: `卸载 ${spec.program} 失败：${removed.error}`, removed: false };
  const instance = getConnectorInstance(connectorId, home)
    ?? listConnectorInstances(home).find((item) => item.connectorId === connectorId);
  if (instance) removeConnectorInstance(instance.id, home);
  rememberCliState(home, connectorId, removed.removed ? "dependency-missing" : "needs-auth");
  return { ok: true, removed: removed.removed };
}

/** Connect a mail connector: store the address and authorization code, then test the login. */
export async function connectMailConnector(
  home: string,
  connectorId: string,
  input: { address?: string; secret?: string },
): Promise<{ ok: true; address: string } | { ok: false; error: string }> {
  const entry = connectorEntry(connectorId);
  if (!entry || entry.carrier !== "mail") return { ok: false, error: `连接器 "${connectorId}" 不是邮箱。` };
  const preset = mailPresetOf(connectorId);
  if (!preset) return { ok: false, error: `连接器 "${connectorId}" 没有邮箱预设。` };
  const address = typeof input.address === "string" ? input.address.trim() : "";
  const secret = typeof input.secret === "string" ? input.secret.trim() : "";
  if (!address || !secret) return { ok: false, error: "需要填写邮箱地址和授权码。" };
  const tested = await testConnection({ preset, address, secret });
  if (!tested.ok) return { ok: false, error: tested.error };
  const existing = listConnectorInstances(home).find((item) => item.connectorId === connectorId);
  const instance: ConnectorInstance = existing ?? {
    id: connectorId,
    connectorId,
    enabled: true,
    createdAt: Date.now(),
  };
  instance.enabled = true;
  instance.label = address;
  instance.config = { ...(instance.config ?? {}), address };
  instance.credentialRef = connectorCredentialRef(instance.id);
  // Write the secret first: if it is refused (e.g. too long), no enabled instance is left behind
  // without a working credential.
  putStoredSecret(home, instance.credentialRef, secret);
  upsertConnectorInstance(home, instance);
  return { ok: true, address };
}

export function mailPresetOf(connectorId: string): MailPresetId | undefined {
  if (connectorId === "qq-mail") return "qq";
  if (connectorId === "foxmail") return "foxmail";
  if (connectorId === "mail-163") return "163";
  if (connectorId === "gmail") return "gmail";
  if (connectorId === "outlook") return "outlook";
  return undefined;
}

/**
 * Runtime MCP server name backing a connector on the connectors page (mcp-oauth or custom), or
 * undefined for carriers that are not MCP servers (CLI and mail).
 */
export function connectorServerNameFor(home: string, connectorId: string): string | undefined {
  const instance = listConnectorInstances(home).find(
    (item) => item.connectorId === connectorId || item.id === connectorId,
  );
  if (instance?.custom) return connectorServerName(instance.id);
  const entry = connectorEntry(instance?.connectorId ?? connectorId);
  if (entry?.carrier !== "mcp-oauth") return undefined;
  return connectorServerName(instance?.id ?? connectorId);
}

function tryResolveNexonHome(): string | undefined {
  try {
    return resolveNexonHome();
  } catch {
    // An invalid NEXON_PROFILE must not break connector setup; the probe still falls back to PATH.
    return undefined;
  }
}

/**
 * Start a CLI connector's sign-in and return the authorization link for the page to open.
 * When the CLI is missing (or too old) it is installed on demand into Nexon's managed tools
 * directory instead of asking the person to install it globally.
 */
export async function connectCliConnector(
  connectorId: string,
  exec?: CliExec,
  home?: string,
): Promise<{ ok: true; authorizationUrl: string } | { ok: false; error: string }> {
  const spec = cliSpecOf(connectorId);
  if (!spec) return { ok: false, error: `连接器 "${connectorId}" 不是 CLI 连接器。` };
  // An injected exec without an explicit home keeps the legacy PATH-only path (tests stay
  // isolated from the machine's Nexon home).
  const effectiveHome = home ?? (exec === undefined ? tryResolveNexonHome() : undefined);
  const probe = await probeCli(spec, {
    ...(exec ? { exec } : {}),
    ...(effectiveHome ? { home: effectiveHome } : {}),
  });
  let executable = probe.executable;
  const ready = probe.ok && probe.installed && probe.meetsMin !== false;
  if (!ready) {
    if (!effectiveHome) {
      return { ok: false, error: probe.error ?? `未找到 ${spec.program}，请先安装 ${spec.packageName}。` };
    }
    const ensured = await ensureCliInstalled(spec, {
      home: effectiveHome,
      ...(exec ? { exec } : {}),
    });
    if (!ensured.ok || !ensured.installed) {
      return {
        ok: false,
        error: `无法使用 ${spec.program}：${ensured.error ?? probe.error ?? "未安装"}。可手动安装：${cliInstallCommand(spec, effectiveHome)}`,
      };
    }
    executable = ensured.executable ?? executable;
  }
  const recordInstance = (): void => {
    // Record the connector instance so disabling it in Nexon can be told apart from the vendor
    // account itself and a later disconnect has a row to act on.
    if (!effectiveHome) return;
    const existing = listConnectorInstances(effectiveHome).find((item) => item.connectorId === connectorId);
    const instance: ConnectorInstance = existing ?? {
      id: connectorId,
      connectorId,
      enabled: true,
      createdAt: Date.now(),
    };
    instance.enabled = true;
    upsertConnectorInstance(effectiveHome, instance);
  };
  const common = {
    allowedHosts: cliHostsOf(connectorId),
    ...(exec ? { exec } : {}),
    ...(effectiveHome ? { home: effectiveHome } : {}),
    ...(executable ? { executable } : {}),
  };
  const watchCompletion = (url: string, step: "config" | "login", done: Promise<{ code: number | null }> | undefined): void => {
    if (!done || !effectiveHome) return;
    void (async () => {
      const outcome = await done;
      // The vendor CLI's status is the authority: some CLIs exit non-zero after a successful
      // browser round trip, so a connected status wins over the exit code.
      const state = await refreshCliState(effectiveHome, connectorId);
      if (state === "connected") {
        clearCliFlow(effectiveHome, connectorId);
        return;
      }
      if (outcome.code !== 0) {
        const label = step === "config" ? "应用配置" : "登录";
        setCliFlowError(effectiveHome, connectorId, url, step, `${spec.program} ${label}未完成（退出码 ${outcome.code ?? "无"}）`);
      }
    })();
  };
  if (connectorId === "feishu") {
    const needsConfig = await larkNeedsConfig({
      ...(exec ? { exec } : {}),
      ...(effectiveHome ? { home: effectiveHome } : {}),
      ...(executable ? { executable } : {}),
    });
    if (needsConfig) {
      // lark-cli needs its app created in the browser (`config init --new`) before `auth login`;
      // the two steps run in sequence and the page opens each link as it is produced.
      const init = await startCliAuth(spec, { ...common, args: LARK_CONFIG_INIT_ARGS, keepAliveMs: 10 * 60_000 });
      if (!init.ok) return { ok: false, error: init.error };
      setCliFlow(effectiveHome, connectorId, { url: init.authorizationUrl, step: "config" });
      recordInstance();
      if (init.done) {
        void (async () => {
          const first = await init.done!;
          const stillNeedsConfig = await larkNeedsConfig({
            ...(exec ? { exec } : {}),
            ...(effectiveHome ? { home: effectiveHome } : {}),
            ...(executable ? { executable } : {}),
          });
          if (stillNeedsConfig) {
            const reason = first.code === 0 ? "" : `（退出码 ${first.code ?? "无"}）`;
            setCliFlowError(effectiveHome, connectorId, init.authorizationUrl, "config", `飞书应用配置未完成${reason}，请重新连接。`);
            return;
          }
          const login = await startCliAuth(spec, common);
          if (!login.ok) {
            setCliFlowError(effectiveHome, connectorId, init.authorizationUrl, "config", login.error);
            return;
          }
          setCliFlow(effectiveHome, connectorId, { url: login.authorizationUrl, step: "login" });
          watchCompletion(login.authorizationUrl, "login", login.done);
        })();
      }
      return { ok: true, authorizationUrl: init.authorizationUrl };
    }
  }
  const auth = await startCliAuth(spec, common);
  if (!auth.ok) return { ok: false, error: auth.error };
  setCliFlow(effectiveHome, connectorId, { url: auth.authorizationUrl, step: "login" });
  watchCompletion(auth.authorizationUrl, "login", auth.done);
  recordInstance();
  return { ok: true, authorizationUrl: auth.authorizationUrl };
}

export async function connectConnector(
  home: string,
  connectorId: string,
  openUrl?: (url: string) => void,
  onAuthorized?: () => void,
): Promise<{ state: "waiting"; authorizationUrl: string; cancel: () => void }> {
  const entry = connectorEntry(connectorId);
  if (!entry) throw new Error(`未知的连接器: ${connectorId}`);
  if (entry.carrier !== "mcp-oauth" || !entry.url) {
    throw new Error(`连接器 "${entry.serviceName}" 不是远程 OAuth 连接器`);
  }
  const existing = listConnectorInstances(home).find((item) => item.connectorId === connectorId);
  const instance: ConnectorInstance = existing ?? {
    id: connectorId,
    connectorId,
    enabled: true,
    createdAt: Date.now(),
  };
  instance.enabled = true;
  instance.credentialRef = connectorCredentialRef(instance.id);
  upsertConnectorInstance(home, instance);
  return startConnectorAuthorization({
    home,
    instanceId: instance.id,
    connectorId: entry.id,
    endpoint: entry.url,
    clientId: entry.clientId,
    scope: entry.scopes,
    openUrl,
    ...(onAuthorized ? { onAuthorized } : {}),
  });
}

export function removeConnector(home: string, connectorId: string): boolean {
  const instance = listConnectorInstances(home).find((item) => item.connectorId === connectorId);
  if (!instance) return false;
  revokeConnectorGrant(home, instance.id);
  return removeConnectorInstance(instance.id, home);
}
