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

export function readConnectorsFile(home: string = resolveNexonHome()): ConnectorsFile {
  const file = connectorsFile(home);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { version: 1, instances: [] };
  }
  if (!isRecord(raw) || !Array.isArray(raw.instances)) return { version: 1, instances: [] };
  const instances: ConnectorInstance[] = [];
  for (const item of raw.instances) {
    if (!isRecord(item)) continue;
    if (typeof item.id !== "string" || typeof item.connectorId !== "string") continue;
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
    instances.push(instance);
  }
  return { version: 1, instances };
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
  const file = readConnectorsFile(home);
  const index = file.instances.findIndex((item) => item.id === instance.id);
  if (index >= 0) file.instances[index] = instance;
  else file.instances.push(instance);
  writeConnectorsFile(home, file);
}

export function removeConnectorInstance(id: string, home: string = resolveNexonHome()): boolean {
  const file = readConnectorsFile(home);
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
