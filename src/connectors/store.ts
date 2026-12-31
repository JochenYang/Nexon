/**
 * Connector user instances.
 *
 * `connectors.json` holds what the person connected: which catalog entry, an optional account
 * label, whether it is switched on, and where its secret lives. It never holds plugin code,
 * scripts or arbitrary commands, and it is never merged into `mcp.json`: a managed connector's
 * identity and authorization binding stay separate from user/plugin/project MCP entries so a
 * same-named project file cannot swap the account under it.
 */
import fs from "node:fs";
import path from "node:path";

import { resolveNexonHome } from "../profile.js";
import { atomicWriteJson, restrictFileToCurrentUser } from "../providers/store.js";

/** A user-defined connector: a remote URL or a local command, managed on the connectors page. */
export interface CustomConnectorSpec {
  name: string;
  description?: string;
  transport: "http" | "stdio";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface ConnectorInstance {
  /** Instance id; stable across restarts, also the runtime MCP server name. */
  id: string;
  /** Catalog entry this instance was created from. */
  connectorId: string;
  /** Optional human label for the account, e.g. an email address. */
  label?: string;
  enabled: boolean;
  /** Non-secret configuration such as a mail address or host override. */
  config?: Record<string, string>;
  /** Credential store key, never the secret itself. */
  credentialRef?: string;
  /** Set for a custom connector defined on the connectors page. */
  custom?: CustomConnectorSpec;
  createdAt: number;
}

export interface ConnectorsFile {
  version: 1;
  instances: ConnectorInstance[];
}

const FILE_MODE = 0o600;

export function connectorsFile(home: string = resolveNexonHome()): string {
  return path.join(home, "connectors.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readConnectorsFile(home: string = resolveNexonHome(), strict = false): ConnectorsFile {
  const file = connectorsFile(home);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    // A missing file is an empty store; any other read error must not be treated as "no data" by a
    // writer that would then overwrite the person's file.
    if (!strict || (err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, instances: [] };
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    if (strict) throw new Error(`connectors.json 无法解析：${err instanceof Error ? err.message : String(err)}`);
    return { version: 1, instances: [] };
  }
  if (!isRecord(raw) || !Array.isArray(raw.instances)) {
    if (strict) throw new Error("connectors.json 格式不正确：instances 必须是数组");
    return { version: 1, instances: [] };
  }
  const instances: ConnectorInstance[] = [];
  for (const item of raw.instances) {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.connectorId !== "string") {
      if (strict) throw new Error("connectors.json 中存在无效的连接器记录");
      continue;
    }
    const instance: ConnectorInstance = {
      id: item.id,
      connectorId: item.connectorId,
      enabled: item.enabled !== false,
      createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
    };
    if (typeof item.label === "string" && item.label !== "") instance.label = item.label;
    if (isRecord(item.config)) {
      const config: Record<string, string> = {};
      for (const [key, value] of Object.entries(item.config)) {
        if (typeof value === "string") config[key] = value;
      }
      if (Object.keys(config).length > 0) instance.config = config;
    }
    if (typeof item.credentialRef === "string" && item.credentialRef !== "") {
      instance.credentialRef = item.credentialRef;
    }
    if (isRecord(item.custom)) {
      const custom = parseCustomSpec(item.custom);
      if (custom) instance.custom = custom;
      else if (strict) throw new Error(`connectors.json 中连接器 ${item.id} 的 custom 配置无效`);
    } else if (item.custom !== undefined && strict) {
      throw new Error(`connectors.json 中连接器 ${item.id} 的 custom 配置无效`);
    }
    instances.push(instance);
  }
  return { version: 1, instances };
}

function stringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseCustomSpec(raw: Record<string, unknown>): CustomConnectorSpec | null {
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) return null;
  const transport = raw.transport === "stdio" ? "stdio" : raw.transport === "http" ? "http" : null;
  if (!transport) return null;
  const spec: CustomConnectorSpec = { name, transport };
  if (typeof raw.description === "string" && raw.description.trim() !== "") {
    spec.description = raw.description.trim();
  }
  if (transport === "http") {
    if (typeof raw.url !== "string" || raw.url.trim() === "") return null;
    spec.url = raw.url.trim();
    const headers = stringMap(raw.headers);
    if (headers) spec.headers = headers;
  } else {
    const command = typeof raw.command === "string" ? raw.command.trim() : "";
    if (!command) return null;
    spec.command = command;
    if (Array.isArray(raw.args)) {
      const args = raw.args.filter((value): value is string => typeof value === "string");
      if (args.length > 0) spec.args = args;
    }
    const env = stringMap(raw.env);
    if (env) spec.env = env;
    if (typeof raw.cwd === "string" && raw.cwd.trim() !== "") spec.cwd = raw.cwd.trim();
  }
  return spec;
}

export function writeConnectorsFile(home: string, file: ConnectorsFile): void {
  const target = connectorsFile(home);
  atomicWriteJson(target, file, FILE_MODE, { privateDirectory: false });
  restrictFileToCurrentUser(target, FILE_MODE);
}

export function listConnectorInstances(home: string = resolveNexonHome()): ConnectorInstance[] {
  return readConnectorsFile(home).instances;
}

export function getConnectorInstance(
  id: string,
  home: string = resolveNexonHome(),
): ConnectorInstance | undefined {
  return listConnectorInstances(home).find((instance) => instance.id === id);
}

export function upsertConnectorInstance(home: string, instance: ConnectorInstance): void {
  const file = readConnectorsFile(home, true);
  const index = file.instances.findIndex((item) => item.id === instance.id);
  if (index >= 0) file.instances[index] = instance;
  else file.instances.push(instance);
  writeConnectorsFile(home, file);
}

export function removeConnectorInstance(id: string, home: string = resolveNexonHome()): boolean {
  const file = readConnectorsFile(home, true);
  const next = file.instances.filter((item) => item.id !== id);
  if (next.length === file.instances.length) return false;
  file.instances = next;
  writeConnectorsFile(home, file);
  return true;
}

/** Namespace for connector secrets in `credentials.json`; keeps them apart from provider keys. */
export function connectorCredentialRef(instanceId: string): string {
  return `connector:${instanceId}`;
}
