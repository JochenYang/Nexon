/**
 * Built-in connector catalog.
 *
 * A connector is a host-managed way to reach an external service. The catalog is plain data:
 * it names the execution carrier (remote MCP with OAuth, vendor CLI with a skill, or a built-in
 * mail adapter) and never carries scripts or arbitrary commands. User instances (accounts,
 * credentials, enable state) live in `connectors.json`; this file only says what can be connected.
 */
export type ConnectorCarrier = "mcp-oauth" | "cli" | "mail" | "custom";

export interface ConnectorCatalogEntry {
  /** Stable id; also the credential namespace and the runtime MCP server name. */
  id: string;
  /** Display names by locale; `zh-CN` is always present. */
  name: Record<string, string>;
  /** One-line description by locale. */
  description: Record<string, string>;
  /** Optional setup hint shown by the connectors page (e.g. app passwords, IMAP enablement). */
  hint?: Record<string, string>;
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
    id: "atlassian",
    name: { "zh-CN": "Atlassian（Jira / Confluence）", en: "Atlassian (Jira / Confluence)" },
    description: {
      "zh-CN": "搜索和创建 Jira 工单、读写 Confluence 页面",
      en: "Search and create Jira issues, read and write Confluence pages",
    },
    category: "collaboration",
    carrier: "mcp-oauth",
    url: "https://mcp.atlassian.com/v2/mcp",
    serviceName: "Atlassian",
  },
  {
    id: "airtable",
    name: { "zh-CN": "Airtable", en: "Airtable" },
    description: {
      "zh-CN": "查询、创建和更新 Airtable 多维表格记录",
      en: "Query, create and update Airtable records",
    },
    category: "collaboration",
    carrier: "mcp-oauth",
    url: "https://mcp.airtable.com/mcp",
    serviceName: "Airtable",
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
    id: "wecom",
    name: { "zh-CN": "企业微信", en: "WeCom" },
    description: {
      "zh-CN": "管日程、约会议、查文档与待办",
      en: "Manage schedules, meetings, docs and to-dos",
    },
    category: "collaboration",
    carrier: "cli",
    serviceName: "企业微信",
  },
  {
    id: "dingtalk",
    name: { "zh-CN": "钉钉", en: "DingTalk" },
    description: {
      "zh-CN": "管日程、查文档、跟待办",
      en: "Manage schedules, docs and to-dos",
    },
    category: "collaboration",
    carrier: "cli",
    serviceName: "钉钉",
  },
  {
    id: "tencent-meeting",
    name: { "zh-CN": "腾讯会议", en: "Tencent Meeting" },
    description: {
      "zh-CN": "帮你查会议日程和纪要",
      en: "Look up meeting schedules and notes",
    },
    category: "collaboration",
    carrier: "cli",
    serviceName: "腾讯会议",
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
  {
    id: "gmail",
    name: { "zh-CN": "Gmail", en: "Gmail", ja: "Gmail", ko: "Gmail", fr: "Gmail", es: "Gmail" },
    description: {
      "zh-CN": "搜索、阅读和撰写 Gmail 邮件",
      en: "Search, read and compose Gmail mail",
      ja: "Gmail のメールを検索・閲覧・作成",
      ko: "Gmail 메일 검색, 읽기 및 작성",
      fr: "Rechercher, lire et rédiger des e-mails Gmail",
      es: "Buscar, leer y redactar correo de Gmail",
    },
    hint: {
      "zh-CN": "需在 Google 账号开启两步验证并生成应用专用密码；请在 Gmail 设置中确认已启用 IMAP。",
      en: "Turn on 2-Step Verification and create an app password in your Google account; make sure IMAP is enabled in Gmail settings.",
      ja: "Google アカウントで 2 段階認証を有効にしてアプリ パスワードを作成し、Gmail の設定で IMAP が有効になっていることを確認してください。",
      ko: "Google 계정에서 2단계 인증을 켜고 앱 비밀번호를 만든 뒤, Gmail 설정에서 IMAP이 사용 설정되어 있는지 확인하세요.",
      fr: "Activez la validation en deux étapes et créez un mot de passe d'application dans votre compte Google ; vérifiez qu'IMAP est activé dans les paramètres Gmail.",
      es: "Activa la verificación en dos pasos y crea una contraseña de aplicación en tu cuenta de Google; comprueba que IMAP esté activado en la configuración de Gmail.",
    },
    category: "mail",
    carrier: "mail",
    serviceName: "Gmail",
  },
  {
    id: "outlook",
    name: { "zh-CN": "Outlook", en: "Outlook", ja: "Outlook", ko: "Outlook", fr: "Outlook", es: "Outlook" },
    description: {
      "zh-CN": "搜索、阅读和撰写 Outlook 邮件",
      en: "Search, read and compose Outlook mail",
      ja: "Outlook のメールを検索・閲覧・作成",
      ko: "Outlook 메일 검색, 읽기 및 작성",
      fr: "Rechercher, lire et rédiger des e-mails Outlook",
      es: "Buscar, leer y redactar correo de Outlook",
    },
    hint: {
      "zh-CN": "请使用应用密码或授权码登录；部分组织可能已禁用 IMAP。",
      en: "Use an app password or authorization code; some organizations may disable IMAP.",
      ja: "アプリ パスワードまたは認可コードでログインしてください。組織によっては IMAP が無効になっている場合があります。",
      ko: "앱 비밀번호 또는 인증 코드로 로그인하세요. 일부 조직에서는 IMAP이 비활성화되어 있을 수 있습니다.",
      fr: "Utilisez un mot de passe d'application ou un code d'autorisation ; certaines organisations peuvent désactiver IMAP.",
      es: "Usa una contraseña de aplicación o un código de autorización; algunas organizaciones pueden tener IMAP desactivado.",
    },
    category: "mail",
    carrier: "mail",
    serviceName: "Outlook",
  },
];

export function connectorEntry(id: string): ConnectorCatalogEntry | undefined {
  return CONNECTOR_CATALOG.find((entry) => entry.id === id);
}
