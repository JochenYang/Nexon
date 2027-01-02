/**
 * Turn enabled connector instances into the runtime MCP server configs the registry starts.
 *
 * `mcp-oauth` connectors and custom connectors (user-defined URL or command) become MCP servers;
 * CLI and mail carriers are run by their own executors. The generated config never contains a
 * stored secret in connectors.json: the OAuth provider reads the grant from the credential store
 * at connect time, and a custom connector's header/env values are read from the credential store
 * here.
 */
import type { McpServerConfig } from "../mcp.js";
import { connectorEntry } from "./catalog.js";
import { readConnectorGrant } from "./oauth.js";
import { connectorCredentialRef, listConnectorInstances } from "./store.js";
import { getStoredSecret } from "../providers/store.js";

function customSecret(home: string, instanceId: string): { headers?: Record<string, string>; env?: Record<string, string> } {
  const raw = getStoredSecret(home, connectorCredentialRef(instanceId));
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

/** Merge stored secret values over the key-only spec, falling back to legacy inline values. */
function withSecrets(keys: Record<string, string> | undefined, secret: Record<string, string> | undefined): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(keys ?? {})) {
    const resolved = secret?.[key] ?? value;
    if (resolved !== "") out[key] = resolved;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Runtime server name for a connector instance: namespaced so it cannot collide with user entries. */
export function connectorServerName(instanceId: string): string {
  return `connector:${instanceId}`;
}

export function readManagedConnectorConfigs(home: string): McpServerConfig[] {
  const configs: McpServerConfig[] = [];
  for (const instance of listConnectorInstances(home)) {
    if (instance.custom) {
      // Custom connectors are managed on the connectors page only; they never appear in mcp.json
      // or in the MCP manager, and use the connector: namespace so user entries cannot shadow them.
      if (!instance.enabled) continue;
      const custom = instance.custom;
      const secret = customSecret(home, instance.id);
      const headers = withSecrets(custom.headers, secret.headers);
      const env = withSecrets(custom.env, secret.env);
      configs.push({
        name: connectorServerName(instance.id),
        type: custom.transport,
        ...(custom.transport === "http"
          ? { url: custom.url, ...(headers ? { headers } : {}) }
          : {
              command: custom.command,
              ...(custom.args ? { args: custom.args } : {}),
              ...(env ? { env } : {}),
              ...(custom.cwd ? { cwd: custom.cwd } : {}),
            }),
        enabled: true,
        scope: "user",
        sourceKind: "connector",
        source: `connector:custom:${instance.id}`,
        managedConnectorId: instance.id,
      });
      continue;
    }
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
      sourceKind: "connector",
      source: `connector:${instance.connectorId}`,
      managedConnectorId: instance.id,
      ...(grant?.tokens === undefined
        ? { blocked: "尚未完成授权：请在连接器页面完成连接" }
        : {}),
    });
  }
  return configs;
}
