/**
 * Built-in connector catalog.
 *
 * A connector is a host-managed way to reach an external service. The catalog is plain data:
 * it names the execution carrier (remote MCP with OAuth, vendor CLI with a skill, or a built-in
 * mail adapter) and never carries scripts or arbitrary commands. User instances (accounts,
 * credentials, enable state) live in `connectors.json`; this file only says what can be connected.
 */
export type ConnectorCarrier = "mcp-oauth" | "cli" | "mail";

export interface ConnectorCatalogEntry {
  /** Stable id; also the credential namespace and the runtime MCP server name. */
  id: string;
  /** Display names by locale; `zh-CN` is always present. */
  name: Record<string, string>;
  /** One-line description by locale. */
  description: Record<string, string>;
  category: "collaboration" | "mail" | "developer";
  carrier: ConnectorCarrier;
  /** Remote MCP endpoint for `mcp-oauth`. */
  url?: string;
  /** OAuth scopes requested for `mcp-oauth`. */
  scopes?: string;
  /** Pre-registered public client id when the service does not support dynamic registration. */
  clientId?: string;
  /** Human name of the external service shown in the authorization prompt. */
  serviceName: string;
}

export const CONNECTOR_CATALOG: readonly ConnectorCatalogEntry[] = [
  {
    id: "notion",
    name: { "zh-CN": "Notion", en: "Notion" },
    description: {
      "zh-CN": "搜索和读写工作区页面与数据库",
      en: "Search and edit workspace pages and databases",
    },
    category: "collaboration",
    carrier: "mcp-oauth",
    url: "https://mcp.notion.com/mcp",
    serviceName: "Notion",
  },
  {
    id: "linear",
    name: { "zh-CN": "Linear", en: "Linear" },
    description: {
      "zh-CN": "查找、创建和更新 issue 与项目",
      en: "Find, create and update issues and projects",
    },
    category: "developer",
    carrier: "mcp-oauth",
    url: "https://mcp.linear.app/mcp",
    serviceName: "Linear",
  },
  {
    id: "tencent-docs",
    name: { "zh-CN": "腾讯文档", en: "Tencent Docs" },
    description: {
      "zh-CN": "搜索、读取和创建在线文档与表格",
      en: "Search, read and create online docs and sheets",
    },
    category: "collaboration",
    carrier: "mcp-oauth",
    url: "https://docs.qq.com/openapi/mcp",
    scopes: "docs:read docs:write docs:manage",
    serviceName: "腾讯文档",
  },
  {
    id: "feishu",
    name: { "zh-CN": "飞书", en: "Feishu" },
    description: {
      "zh-CN": "搜消息、写文档、管日历和多维表格",
      en: "Search messages, write docs, manage calendars and bases",
    },
    category: "collaboration",
    carrier: "cli",
    serviceName: "飞书",
  },
  {
    id: "qq-mail",
    name: { "zh-CN": "QQ 邮箱", en: "QQ Mail" },
    description: {
      "zh-CN": "搜索、阅读和撰写邮件",
      en: "Search, read and compose mail",
    },
    category: "mail",
    carrier: "mail",
    serviceName: "QQ 邮箱",
  },
  {
    id: "foxmail",
    name: { "zh-CN": "Foxmail", en: "Foxmail" },
    description: {
      "zh-CN": "搜索、阅读和撰写邮件",
      en: "Search, read and compose mail",
    },
    category: "mail",
    carrier: "mail",
    serviceName: "Foxmail",
  },
  {
    id: "mail-163",
    name: { "zh-CN": "163 邮箱", en: "163 Mail" },
    description: {
      "zh-CN": "搜索、阅读和撰写邮件",
      en: "Search, read and compose mail",
    },
    category: "mail",
    carrier: "mail",
    serviceName: "163 邮箱",
  },
];

export function connectorEntry(id: string): ConnectorCatalogEntry | undefined {
  return CONNECTOR_CATALOG.find((entry) => entry.id === id);
}
