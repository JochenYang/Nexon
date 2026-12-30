/**
 * Turn enabled connector instances into the runtime MCP server configs the registry starts.
 *
 * Only `mcp-oauth` connectors become MCP servers; CLI and mail carriers are run by their own
 * executors. The generated config never contains a secret: the OAuth provider reads the grant
 * from the credential store at connect time.
 */
import type { McpServerConfig } from "../mcp.js";
import { connectorEntry } from "./catalog.js";
import { readConnectorGrant } from "./oauth.js";
import { listConnectorInstances } from "./store.js";

/** Runtime server name for a connector instance: namespaced so it cannot collide with user entries. */
export function connectorServerName(instanceId: string): string {
  return `connector:${instanceId}`;
}

export function readManagedConnectorConfigs(home: string): McpServerConfig[] {
  const configs: McpServerConfig[] = [];
  for (const instance of listConnectorInstances(home)) {
    const entry = connectorEntry(instance.connectorId);
    if (!entry || entry.carrier !== "mcp-oauth" || !entry.url) continue;
    if (!instance.enabled) continue;
    const grant = readConnectorGrant(home, instance.id);
    configs.push({
      name: connectorServerName(instance.id),
      type: "http",
      url: entry.url,
      enabled: grant?.tokens !== undefined,
      scope: "user",
      source: `connector:${instance.connectorId}`,
      managedConnectorId: instance.id,
      ...(grant?.tokens === undefined
        ? { blocked: "尚未完成授权：请在连接器页面完成连接" }
        : {}),
    });
  }
  return configs;
}
