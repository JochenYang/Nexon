import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { SETTINGS_LOCALES, SETTINGS_STRINGS } from "../desktop/renderer/src/settings/strings.js";

/** UI-side checks for connector diagnostics, per-server tool management and settings strings. */

function source(relative: string): string {
  return fs.readFileSync(path.join(process.cwd(), relative), "utf8");
}

test("connectors page shows needs-attention rows first and expands per-connector tools", () => {
  const page = source("desktop/renderer/src/settings/pages/connectors.tsx");
  assert.match(page, /data-testid="connector-attention"/, "configured problem rows have a needs-attention section");
  assert.match(page, /row\.configured === true && row\.diagnostic !== undefined/, "only configured rows enter the attention group");
  assert.match(page, /\["error", "needs-reauth", "dependency-missing"\]\.includes\(row\.state\)/, "plain unconnected rows stay out of needs-attention");
  assert.doesNotMatch(page, /"dependency-missing", "needs-auth"\]/, "needs-auth is not treated as a fault");
  assert.match(page, /data-testid=\{`connector-tools-toggle-\$\{row\.connectorId\}`\}/, "each connector's tools expand");
  assert.match(page, /data-testid=\{`connector-tools-\$\{row\.connectorId\}`\}/, "the expanded tool list exists");
  assert.match(page, /row\.hint\?\.\[locale\]/, "mail cards use the connector-specific hint");
  assert.match(page, /const offTools = new Set/, "tool toggles start from the complete saved disabled list");
  assert.match(page, /api\.refreshConnector/, "recovery uses the connector refresh/retry action");
  assert.match(page, /toolsPolicyAuto/, "expanded tools reuse the existing policy selector");
});

test("tools page retries one MCP server, labels sources and preserves hidden disabled tools", () => {
  const page = source("desktop/renderer/src/settings/pages/tools.tsx");
  assert.match(page, /data-testid=\{`mcp-retry-\$\{server\.name\}`\}/, "failed MCP rows offer a single-server retry");
  assert.match(page, /api\.retryMcpServer\(server\.name\)/, "retry calls the single-server route");
  assert.match(page, /sourceKind \?\? server\.scope/, "server rows show where the entry came from");
  assert.match(page, /data-testid=\{`tools-server-\$\{serverName\}`\}/, "MCP tools are grouped by server");
  assert.match(page, /const off = new Set\(disabledNames\)/, "tool toggles keep hidden/offline disabled entries");
});

test("renderer API carries connector diagnostics and MCP retry", () => {
  const api = source("desktop/renderer/src/api.ts");
  assert.match(api, /diagnostic\?: \{/, "ConnectorRow carries a structured diagnostic");
  assert.match(api, /toolDetails\?: ConnectorToolDetail\[\]/, "ConnectorRow carries per-connector tools");
  assert.match(api, /retryMcpServer: \(name: string\)/, "MCP single-server retry exists");
  assert.match(api, /refreshConnector: \(connectorId: string\)/, "connector refresh exists");
  assert.match(api, /sourceKind\?: "user" \| "project" \| "plugin" \| "connector"/, "MCP server rows carry a source kind");
});

test("new connector and MCP UI keys exist in every settings language", () => {
  const keys = ["connectorNeedsAttention", "mcpRetry", "sourcePlugin", "sourceConnector"] as const;
  for (const locale of SETTINGS_LOCALES) {
    const table = SETTINGS_STRINGS[locale] as Record<string, string>;
    for (const key of keys) {
      assert.equal(typeof table[key], "string", `${locale}.${key}`);
      assert.ok(table[key]!.trim().length > 0, `${locale}.${key} is not empty`);
    }
  }
});

test("Gmail and Outlook use bundled brand marks instead of the fallback letter tile", () => {
  const icons = source("desktop/renderer/src/settings/pages/connector-icons.tsx");
  assert.match(icons, /connector-icons\/gmail\.svg/, "Gmail asset is imported");
  assert.match(icons, /connector-icons\/outlook\.svg/, "Outlook asset is imported");
  assert.match(icons, /\bgmail:\s*\{/, "Gmail is mapped to a brand mark");
  assert.match(icons, /\boutlook:\s*\{/, "Outlook is mapped to a brand mark");
  assert.ok(fs.existsSync(path.join(process.cwd(), "desktop/renderer/src/assets/connector-icons/gmail.svg")));
  assert.ok(fs.existsSync(path.join(process.cwd(), "desktop/renderer/src/assets/connector-icons/outlook.svg")));
});
