/**
 * Connector operations shared by the HTTP routes and the tests: list the catalog with each
 * instance's state, start an OAuth connection, disconnect, and toggle enable.
 *
 * The state machine is derived, never stored: a connector is connected when a grant for its
 * instance exists, needs re-authorization when the grant is missing or rejected, and reports a
 * missing CLI dependency for CLI carriers.
 */
import { connectorEntry, CONNECTOR_CATALOG, type ConnectorCatalogEntry } from "./catalog.js";
import {
  deleteConnectorGrant,
  readConnectorGrant,
  startConnectorAuthorization,
  type ConnectorOAuthProvider,
} from "./oauth.js";
import {
  connectorCredentialRef,
  getConnectorInstance,
  listConnectorInstances,
  removeConnectorInstance,
  upsertConnectorInstance,
  type ConnectorInstance,
} from "./store.js";
import type { McpRegistry } from "../mcp.js";
import { connectorServerName } from "./runtime.js";

export type ConnectorState =
  | "connected"
  | "needs-auth"
  | "needs-reauth"
  | "disabled"
  | "dependency-missing"
  | "error";

export interface ConnectorRow {
  id: string;
  connectorId: string;
  name: Record<string, string>;
  description: Record<string, string>;
  category: ConnectorCatalogEntry["category"];
  carrier: ConnectorCatalogEntry["carrier"];
  state: ConnectorState;
  enabled: boolean;
  label?: string;
  /** Server name in the MCP registry for mcp-oauth carriers. */
  serverName?: string;
  error?: string;
  tools?: number;
}

function catalogNames(entry: ConnectorCatalogEntry): Record<string, string> {
  return entry.name;
}

export function listConnectorRows(home: string, registry?: McpRegistry | null): ConnectorRow[] {
  const instances = listConnectorInstances(home);
  const byConnector = new Map<string, ConnectorInstance>();
  for (const instance of instances) {
    if (!byConnector.has(instance.connectorId)) byConnector.set(instance.connectorId, instance);
  }
  const rows: ConnectorRow[] = [];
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
      enabled: instance?.enabled ?? false,
    };
    if (instance?.label) row.label = instance.label;
    if (entry.carrier === "mcp-oauth") {
      const serverName = connectorServerName(instance?.id ?? entry.id);
      row.serverName = serverName;
      const grant = instance ? readConnectorGrant(home, instance.id) : null;
      const status = registry?.status().find((item) => item.name === serverName);
      if (!instance || !instance.enabled) {
        row.state = "disabled";
      } else if (!grant?.tokens) {
        row.state = "needs-auth";
      } else if (status?.state === "ready") {
        row.state = "connected";
        row.tools = status.tools;
      } else if (status?.state === "failed") {
        row.state = "error";
        row.error = status.error;
      } else {
        row.state = "connected";
      }
    } else if (entry.carrier === "cli" || entry.carrier === "mail") {
      row.state = instance?.enabled ? "needs-auth" : "disabled";
    }
    rows.push(row);
  }
  return rows;
}

export function setConnectorEnabled(
  home: string,
  connectorId: string,
  enabled: boolean,
): ConnectorRow | undefined {
  const entry = connectorEntry(connectorId);
  if (!entry) return undefined;
  const existing = listConnectorInstances(home).find((item) => item.connectorId === connectorId);
  const instance: ConnectorInstance = existing ?? {
    id: connectorId,
    connectorId,
    enabled,
    createdAt: Date.now(),
  };
  instance.enabled = enabled;
  upsertConnectorInstance(home, instance);
  return listConnectorRows(home).find((row) => row.connectorId === connectorId);
}

export function disconnectConnector(home: string, connectorId: string): boolean {
  const instance = getConnectorInstance(connectorId, home)
    ?? listConnectorInstances(home).find((item) => item.connectorId === connectorId);
  if (!instance) return false;
  deleteConnectorGrant(home, instance.id);
  return true;
}

export async function connectConnector(
  home: string,
  connectorId: string,
  openUrl?: (url: string) => void,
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
  });
}

export function removeConnector(home: string, connectorId: string): boolean {
  const instance = listConnectorInstances(home).find((item) => item.connectorId === connectorId);
  if (!instance) return false;
  deleteConnectorGrant(home, instance.id);
  return removeConnectorInstance(instance.id, home);
}
