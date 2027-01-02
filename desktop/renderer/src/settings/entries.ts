/**
 * What the settings search can find: every labelled setting of every page, with the page it is on
 * and a few words a person may type that its label does not contain.
 *
 * The list is checked against the pages themselves (`tests/settings-entries.test.ts`): a label a
 * page gains must be added here, and a key may not be listed for a page that does not show it. So
 * the search cannot quietly stop covering a setting.
 *
 * Data plus one lookup function on purpose: it imports nothing at runtime but the strings, so a
 * plain Node test can read it and ask the same question the palette asks.
 */

import type { SettingsStringKey } from "./strings";
import { SETTINGS_STRINGS } from "./strings";
import type { SettingsTranslate } from "./use-settings-strings";
import type { SettingsPageId } from "./index";

export interface SettingsEntry {
  page: SettingsPageId;
  /** The page file that shows this label; the test keeps the list and the file in step. */
  file: string;
  key: SettingsStringKey;
  /** Words a person may type that the label, in either language, does not contain. */
  keywords?: string[];
  /** The card the setting sits on, when its own label says too little alone ("Name", "Command"). */
  within?: SettingsStringKey;
  /** The page's inner tab the setting is shown on, when the page has tabs. */
  tab?: string;
}

/** The entries of one page file: each a label key, the words a person may type for it, and the card it sits on. */
function page(id: SettingsPageId, file: string, rows: Array<[SettingsStringKey, string[]?, SettingsStringKey?, string?]>): SettingsEntry[] {
  return rows.map(([key, keywords, within, tab]) => ({
    page: id, file, key,
    ...(keywords ? { keywords } : {}),
    ...(within ? { within } : {}),
    ...(tab ? { tab } : {}),
  }));
}

/** The pages in the order the sidebar shows them; a search result follows it. */
export const SETTINGS_PAGE_ORDER: readonly SettingsPageId[] = [
  "general", "work-mode", "appearance", "notifications", "shortcuts", "terminal", "updates",
  "models", "subagents", "team",
  "personalization", "memory",
  "browser", "computer", "remote", "code-index",
  "connectors", "tools", "skills", "plugins", "mcp", "hooks", "web", "permissions",
  "usage", "sessions", "import", "advanced",
];

/** The title of each page, for a search that names a page rather than one of its settings. */
export const SETTINGS_PAGE_TITLE: Record<SettingsPageId, SettingsStringKey> = {
  general: "pageGeneral",
  "work-mode": "pageWorkMode",
  appearance: "pageAppearance",
  shortcuts: "pageShortcuts",
  terminal: "pageTerminal",
  updates: "pageUpdates",
  notifications: "pageNotifications",
  models: "pageModels",
  subagents: "pageSubagents",
  team: "pageTeam",
  personalization: "pagePersonalization",
  memory: "pageMemory",
  browser: "pageBrowser",
  computer: "pageComputer",
  remote: "pageRemote",
  "code-index": "pageCodeIndex",
  connectors: "pageConnectors",
  mcp: "pageMcp",
  tools: "pageTools",
  skills: "pageSkills",
  hooks: "pageHooks",
  permissions: "pagePermissions",
  web: "pageWeb",
  plugins: "pagePlugins",
  usage: "pageUsage",
  sessions: "pageSessions",
  import: "pageImport",
  advanced: "pageAdvanced",
};

export const SETTINGS_ENTRIES: readonly SettingsEntry[] = [
  ...page("work-mode", "work-mode.tsx", [
    ["workModeCurrent", ["work mode", "office", "code", "工作模式", "办公", "编程"]],
    ["workModeSwitchTo", ["work mode", "office", "code", "switch", "工作模式", "切换", "办公", "编程"]],
    ["workModeGuideTitle", ["guide", "onboarding", "first run", "引导", "首次", "重新查看"]],
    ["workModeGuideOpen", ["guide", "onboarding", "引导", "查看"]],
  ]),
  ...page("connectors", "connectors.tsx", [
    ["connectorsEmpty", ["connectors", "connect", "连接器", "连接"]],
    ["connectorSectionCollab", ["connectors", "collaboration", "连接器", "协作"]],
    ["connectorSectionMail", ["connectors", "mail", "gmail", "outlook", "连接器", "邮箱"]],
    ["connectorAddCustom", ["connectors", "custom", "mcp", "连接器", "自定义"]],
    ["customConnectorDelete", ["connectors", "custom", "delete", "连接器", "删除"]],
    ["connectorUninstall", ["connectors", "uninstall", "cli", "连接器", "卸载"]],
    ["connectorCustom", ["connectors", "mcp", "连接器", "自定义"]],
  ]),
  ...page("general", "general.tsx", [
    ["cardConversation", ["chat", "对话"]],
    ["defaultMode", ["permission", "mode", "default", "new conversation", "权限", "模式", "默认"]],
    ["defaultModeHint", ["permission", "mode", "default", "new conversation", "权限", "模式", "默认"]],
    ["progressUpdates", ["progress", "live", "进度"]],
    ["nextQuestion", ["question", "suggest", "follow-up", "追问"]],
    ["promptPrediction", ["prediction", "predict", "ghost", "tab", "composer", "提示词预测", "补全"]],
    ["autoCompact", ["compact", "context", "summar", "压缩", "上下文"]],
    ["autoCompactThreshold", ["compact", "threshold", "percent", "ratio", "80", "85", "90", "95", "压缩比", "阈值"]],
    ["compactModel", ["compact", "model", "summary", "压缩", "模型"]],
    ["compactModelHint", ["compact", "model", "summary", "压缩", "模型"]],
    ["compactModelFollow", ["compact", "model", "follow", "压缩", "模型", "跟随"]],
    ["tokenBudget", ["budget", "tokens", "limit", "cost", "预算", "上限"]],
    ["modelMaxRetries", ["retry", "retries", "network", "reconnect", "429", "500", "重试", "次数"]],
    ["modelRetryBudget", ["retry", "budget", "timeout", "duration", "minutes", "重试", "时间", "超时"]],
    ["showThinking", ["thinking", "reasoning", "thought", "思考", "推理"]],
    ["runningSend", ["steer", "queue", "interrupt", "while running", "运行"]],
    ["cardLanguage", ["locale", "语言"]],
    ["language", ["locale", "english", "中文", "语言"]],
    ["cardFiles", ["files", "open", "editor", "文件", "打开"]],
    ["fileOpener", ["open", "editor", "default", "app", "vscode", "cursor", "windsurf", "zed", "explorer", "custom", "默认", "应用", "打开", "编辑器", "文件夹", "自定义"]],
    ["fileOpenerCustom", ["open", "editor", "custom", "app", "应用", "自定义"]],
    ["fileOpenerCustomApp", ["open", "editor", "custom", "app", "应用", "自定义"]],
    ["fileOpenerCustomNone", ["open", "editor", "custom", "app", "应用", "自定义"]],
    ["fileOpenerCustomChange", ["open", "editor", "custom", "app", "应用", "自定义"]],
    ["fileOpenerCustomReset", ["open", "editor", "custom", "app", "system", "应用", "自定义", "默认"]],
    ["cardWindow", ["window", "tray", "close", "窗口", "托盘", "关闭"]],
    ["closeAction", ["close", "tray", "minimize", "quit", "ask", "关闭", "托盘", "退出", "询问"]],
  ]),
  ...page("updates", "general.tsx", [
    ["cardUpdates", ["upgrade", "version", "更新"]],
    ["updateCurrentVersion", ["version", "current", "版本"]],
    ["updateChannel", ["stable", "beta", "release", "更新"]],
    ["updateSource", ["source", "mirror", "github", "源", "加速"]],
    ["updateStatus", ["status", "download", "状态", "下载"]],
    ["checkUpdates", ["version", "upgrade", "更新", "检查"]],
    ["updateLastChecked", ["checked", "time", "检查", "时间"]],
  ]),
  ...page("notifications", "notifications.tsx", [
    ["cardAttention", ["attention", "notice", "提醒", "通知"]],
    ["notify", ["notification", "toast", "flash", "通知"]],
    ["notifyTasks", ["task", "background", "后台", "任务"]],
    ["notifySound", ["sound", "chime", "audio", "声音", "提示音"]],
  ]),
  ...page("advanced", "general.tsx", [
    ["cardDeveloper", ["developer", "devtools", "debug", "开发者", "调试"]],
    ["developerMode", ["developer", "devtools", "f12", "ctrl+shift+i", "开发者", "调试"]],
    ["openDevtools", ["devtools", "console", "inspector", "开发者工具", "控制台"]],
  ]),
  ...page("personalization", "personalization.tsx", [
    ["cardPersonalization", ["personalization", "global", "instructions", "agents", "个性化", "全局", "说明"]],
  ]),
  ...page("appearance", "general.tsx", [
    ["cardTheme", ["color", "dark", "light", "主题"]],
    ["theme", ["dark", "light", "system", "color", "深色", "浅色", "主题"]],
    ["fontSize", ["font", "scale", "zoom", "text", "字体", "大小"]],
    ["cardPalette", ["palette", "theme", "color", "配色", "主题"]],
    ["cardConversationLayout", ["layout", "conversation", "spacing", "排版", "布局"]],
    ["messageWidth", ["width", "layout", "conversation", "宽度", "排版"]],
    ["messageLineHeight", ["line height", "spacing", "reading", "行距", "行高"]],
    ["cardCode", ["code", "monospace", "代码"]],
    ["codeFont", ["font", "monospace", "代码", "字体"]],
    ["codeFontSize", ["font", "size", "代码", "字号"]],
    ["terminalFont", ["terminal", "font", "monospace", "终端", "字体"]],
    ["cardMotionLayout", ["motion", "density", "layout", "动效", "密度"]],
    ["reduceMotion", ["motion", "animation", "reduce", "减少动效", "动画"]],
    ["density", ["density", "compact", "spacing", "密度", "紧凑"]],
  ]),
  ...page("shortcuts", "general.tsx", [
    ["cardShortcuts", ["keybinding", "hotkey", "快捷键", "键盘"]],
  ]),
  ...page("terminal", "terminal.tsx", [
    ["cardTerminalShell", ["bash", "powershell", "cmd", "zsh", "fish", "shell", "终端"]],
    ["terminalShell", ["bash", "powershell", "cmd", "zsh", "fish", "shell", "终端"]],
    ["cardTerminalPrompt", ["prompt", "提示符"]],
    ["terminalPrompt", ["prompt", "color", "提示符"]],
  ]),
  ...page("models", "models.tsx", [
    ["modelsTabDefault", ["default", "model", "new conversation", "默认", "模型"], undefined, "default"],
    ["modelsTabDefaultHint", ["default", "model", "new conversation", "默认", "模型"], undefined, "default"],
    ["cardNewConversations", ["default", "model", "new conversation", "默认", "模型"], undefined, "default"],
    ["defaultProvider", ["default", "provider", "供应商", "默认"], undefined, "default"],
    ["defaultProviderHint", ["default", "provider", "供应商", "默认"], undefined, "default"],
    ["defaultModel", ["default", "model", "新会话", "默认模型"], undefined, "default"],
    ["defaultModelHint", ["default", "model", "新会话", "默认模型"], undefined, "default"],
    ["effortLabel", ["reasoning", "thinking", "推理"], undefined, "default"],
    ["cardAttachments", ["attachment", "media", "image", "limit", "附件", "媒体", "图片", "上限"], undefined, "default"],
    ["mediaImageMaxBytes", ["image", "size", "bytes", "limit", "图片", "字节", "上限"], undefined, "default"],
    ["mediaImagesPerRequest", ["images", "request", "limit", "图片", "请求", "上限"], undefined, "default"],
    ["mediaRequestBodyBytes", ["body", "request", "limit", "bytes", "请求体", "上限"], undefined, "default"],
    ["cardReview", ["review", "reviewer", "复核", "审查"], undefined, "review"],
    ["modelsTabProviders", ["provider", "tab", "供应商", "模型"], undefined, "providers"],
    ["modelsTabReview", ["review", "reviewer", "tab", "复核模型"], undefined, "review"],
    ["reviewOn", ["review", "status", "已开启"], "cardReview", "review"],
    ["reviewOff", ["review", "status", "未开启"], "cardReview", "review"],
    ["reviewProvider", ["provider", "供应商", "服务商"], "cardReview", "review"],
    ["reviewModel", ["model", "reviewer", "模型", "复核"], "cardReview", "review"],
    ["reviewEvery", ["steps", "interval", "frequency", "步数", "间隔", "频率"], "cardReview", "review"],
    ["reviewEffort", ["reasoning", "effort", "think", "推理", "强度", "思考"], "cardReview", "review"],
    ["reviewImages", ["screenshot", "image", "vision", "截图", "图片", "读图"], "cardReview", "review"],
    ["reviewTimeout", ["timeout", "wait", "limit", "超时", "等待", "上限"], "cardReview", "review"],
    ["reviewFinalWait", ["advisor", "delivery", "wait", "顾问", "交付", "等待"], "cardReview", "review"],
    ["reviewStrategy", ["review", "mode", "strategy", "proactive", "advisor", "复核", "模式", "策略", "顾问"], "cardReview", "review"],
    ["reviewAutoApprove", ["approval", "auto", "guardian", "审批", "自动", "复核"], "cardReview", "review"],
  ]),
  ...page("models", "providers.tsx", [
    ["cardProviders", ["api", "key", "provider", "模型", "服务商"], undefined, "providers"],
    ["providersPickAll", ["select", "选择"], undefined, "providers"],
    ["providersTransfer", ["import", "export", "导入", "导出"], undefined, "providers"],
    ["providersImport", ["import", "provider", "导入", "服务商"], undefined, "providers"],
  ]),
  ...page("subagents", "subagents.tsx", [
    ["cardSubagentCollaboration", ["collaboration", "multi-agent", "dispatch", "mode", "budget", "协作", "多智能体", "派发", "预算"]],
    ["subagentDispatchMode", ["collaboration", "dispatch", "mode", "auto", "on request", "off", "派发", "模式", "智能协作"]],
    ["subagentBudgetRequests", ["budget", "requests", "limit", "预算", "请求"]],
    ["subagentBudgetTokens", ["budget", "tokens", "limit", "预算", "Token"]],
    ["cardSubagentInstalled", ["sub-agent", "subagent", "子智能体", "installed", "已安装"]],
    ["cardSubagentProblems", ["sub-agent", "subagent", "problem", "broken", "子智能体", "问题", "未生效"]],
    ["subagentProvider", ["provider", "服务商"]],
    ["subagentModel", ["model", "模型"]],
    ["cardSubagentDefaults", ["subagent", "defaults", "子智能体", "默认"]],
    ["subagentCustomModel", ["custom", "model", "自定义", "模型"]],
    ["effortLabel", ["reasoning", "thinking", "推理"]],
    ["subagentName", ["name", "名称"]],
    ["subagentDescription", ["description", "描述"]],
    ["subagentTools", ["tools", "工具"]],
    ["subagentToolsOther", ["tools", "mcp", "工具"]],
    ["subagentInstructions", ["instructions", "prompt", "system", "指令"]],
    ["subagentInheritInstructions", ["inherit", "instructions", "agents", "project", "继承", "说明"], "cardSubagentInstalled"],
    ["subagentRemove", ["delete", "uninstall", "删除"]],
  ]),
  ...page("team", "team.tsx", [
    ["cardTeamUsage", ["team", "usage", "guide", "help", "团队", "使用说明"]],
    ["cardTeamDefaults", ["team", "default", "worker", "limit", "permission", "团队", "默认"]],
    ["cardTeamTemplates", ["team", "template", "saved", "member", "团队", "模板"]],
    ["cardTeamBuiltinTemplates", ["team", "builtin", "template", "preset", "团队", "内置", "模板"]],
    ["teamUsageRow", ["team", "usage", "guide", "help", "使用说明"]],
    ["teamDefaultMode", ["team", "worker", "mode", "permission", "默认", "权限"]],
    ["teamSoftLimit", ["team", "worker", "soft", "limit", "软上限"]],
    ["teamHardLimit", ["team", "worker", "hard", "limit", "硬上限"]],
    ["teamIdleRelease", ["team", "worker", "idle", "release", "空闲", "释放"]],
    ["teamTemplateName", ["team", "template", "name", "模板", "名称"]],
    ["teamTemplateCommand", ["team", "template", "command", "alias", "模板", "别名", "调用"]],
    ["teamTemplateDescription", ["team", "template", "description", "模板", "说明"]],
    ["teamTemplateDelete", ["team", "template", "delete", "remove", "模板", "删除"]],
    ["teamTemplateImport", ["team", "template", "import", "模板", "导入"]],
  ]),
  ...page("memory", "memory.tsx", [
    ["cardMemory", ["memory", "remember", "记忆"]],
    ["workingLedger", ["ledger", "working", "state", "history", "账本", "工作状态"]],
    ["cardLedger", ["ledger", "working", "state", "history", "账本", "工作状态"]],
    ["memoryScope", ["scope", "global", "project", "folder", "范围"]],
    ["memoryName", ["name", "名称"]],
    ["memoryType", ["kind", "type", "类型"]],
    ["memoryDescription", ["summary", "摘要"]],
    ["memoryBody", ["text", "内容"]],
    ["memoryAdd", ["new", "add", "添加"]],
  ]),
  ...page("mcp", "tools.tsx", [
    ["cardMcp", ["mcp", "server", "服务器"]],
    ["mcpName", ["mcp", "server", "name", "名称"], "cardMcp"],
    ["mcpConfig", ["mcp", "server", "json", "config", "配置"], "cardMcp"],
    ["mcpType", ["mcp", "server", "stdio", "http", "transport", "类型"], "cardMcp"],
    ["mcpCommand", ["mcp", "server", "command", "命令"], "cardMcp"],
    ["mcpArgs", ["mcp", "server", "arguments", "参数"], "cardMcp"],
    ["mcpEnv", ["mcp", "server", "environment", "variable", "环境变量"], "cardMcp"],
    ["mcpCwd", ["mcp", "server", "directory", "folder", "working", "目录"], "cardMcp"],
    ["mcpUrl", ["mcp", "server", "url", "address", "http", "地址"], "cardMcp"],
    ["mcpHeaders", ["mcp", "server", "header", "auth", "请求头"], "cardMcp"],
    ["mcpImport", ["mcp", "server", "import", "导入"], "cardMcp"],
    ["mcpDelete", ["mcp", "server", "remove", "delete", "删除"], "cardMcp"],
  ]),
  ...page("tools", "tools.tsx", [
    ["cardTools", ["tool", "disable", "enable", "工具"]],
    ["cardApprovalGrants", ["approval", "allow", "always", "grant", "审批", "允许", "授权"]],
    ["cardToolRuntime", ["tool", "load", "window", "output", "工具", "加载", "输出"]],
    ["toolSurface", ["surface", "code", "route", "ptc", "工具", "调用", "方式"]],
    ["toolSurfaceHint", ["surface", "code", "route", "ptc", "工具", "调用", "方式"]],
    ["toolSurfaceStandard", ["surface", "standard", "direct", "工具", "标准"]],
    ["toolSurfaceCodeOnly", ["surface", "code", "program", "工具", "程序"]],
    ["toolWindowFreeze", ["freeze", "window", "cache", "tool", "冻结", "窗口", "缓存"]],
    ["toolWindowFreezeHint", ["freeze", "window", "cache", "tool", "冻结", "窗口", "缓存"]],
    ["toolResultFold", ["fold", "tool", "context", "artifact", "折叠", "工具", "上下文"]],
    ["toolResultFoldHint", ["fold", "tool", "context", "artifact", "折叠", "工具", "上下文"]],
    ["toolInlineLimit", ["inline", "limit", "bytes", "output", "内联", "上限", "字节"]],
    ["toolInlineLimitHint", ["inline", "limit", "bytes", "output", "内联", "上限", "字节"]],
    ["toolInlineLimitAuto", ["inline", "limit", "default", "内联", "上限", "默认"]],
    ["toolWindowCurrent", ["window", "tool", "current", "窗口", "工具", "当前"]],
    ["nativeSearch", ["enhanced", "native", "search", "grep", "find", "增强", "原生", "搜索"]],
    ["nativeSearchHint", ["enhanced", "native", "search", "grep", "find", "增强", "原生", "搜索"]],
  ]),
  ...page("skills", "tools.tsx", [
    ["cardSkills", ["skill", "技能"]],
  ]),
  ...page("hooks", "tools.tsx", [
    ["cardHooks", ["hook", "钩子"]],
    ["hooksMine", ["hook", "user", "mine"]],
    ["hooksImport", ["import", "导入"], "hooksMine"],
    ["hooksJson", ["json", "edit"], "hooksMine"],
    ["hooksEvent", ["event", "事件"], "hooksMine"],
    ["hookMatcher", ["matcher", "tool", "匹配"], "hooksMine"],
    ["hooksCommand", ["command", "命令"], "hooksMine"],
    ["hooksTimeout", ["timeout", "超时"], "hooksMine"],
    ["hooksOthers", ["project", "plugin", "folder", "项目", "插件"]],
  ]),
  ...page("permissions", "tools.tsx", [
    ["cardRules", ["permission", "rule", "allow", "deny", "权限", "规则"]],
    ["cardGuardrails", ["guard", "safety", "护栏", "安全"]],
    ["loopGuard", ["repeat", "loop", "重复", "循环"]],
    ["readBeforeWrite", ["read", "write", "overwrite", "读", "写", "覆盖"]],
  ]),
  ...page("code-index", "code-index.tsx", [
    ["cardCodeIndex", ["index", "symbol", "code", "search", "索引", "符号", "代码"]],
    ["codeIndexEnabled", ["index", "enable", "code", "索引", "启用"], "cardCodeIndex"],
    ["codeIndexStatus", ["state", "status", "project", "状态", "项目"], "cardCodeIndex"],
    ["cardCodeIndexRules", ["rules", "limit", "files", "规则", "上限"], "cardCodeIndex"],
    ["codeIndexAutoIndex", ["auto", "background", "自动", "后台"], "cardCodeIndexRules"],
    ["codeIndexMinFiles", ["minimum", "files", "最少", "文件数"], "cardCodeIndexRules"],
    ["codeIndexMaxFiles", ["limit", "files", "上限", "文件数"], "cardCodeIndexRules"],
    ["cardCodeIndexStore", ["store", "disk", "cleanup", "存储", "清理"]],
    ["codeIndexStoreLocation", ["store", "path", "folder", "位置", "路径"], "cardCodeIndexStore"],
    ["codeIndexIdleDays", ["idle", "days", "cleanup", "闲置", "天"], "cardCodeIndexStore"],
    ["codeIndexTotalMB", ["size", "limit", "mb", "大小", "上限"], "cardCodeIndexStore"],
    ["codeIndexRemove", ["remove", "delete", "index", "删除", "移除"], "cardCodeIndexStore"],
  ]),
  ...page("remote", "remote.tsx", [
    ["cardSsh", ["ssh", "remote", "host", "connection", "连接", "主机"]],
    ["sshHint", ["ssh", "remote", "connection", "连接"], "cardSsh"],
    ["sshAlias", ["ssh", "host", "alias", "主机", "别名"], "cardSsh"],
    ["sshHostLabel", ["ssh", "host", "address", "主机", "地址"], "cardSsh"],
    ["sshPort", ["ssh", "port", "端口"], "cardSsh"],
    ["sshUser", ["ssh", "user", "username", "用户名"], "cardSsh"],
    ["sshAuthHint", ["ssh", "auth", "key", "password", "认证", "密钥"], "cardSsh"],
    ["sshKeyPath", ["ssh", "private", "key", "identity", "私钥", "密钥"], "cardSsh"],
    ["sshAuth", ["ssh", "auth", "method", "认证", "方式"], "cardSsh"],
    ["sshServerName", ["ssh", "name", "server", "名称", "服务器"], "cardSsh"],
    ["sshTest", ["ssh", "test", "connect", "测试", "连接"], "cardSsh"],
    ["sshEdit", ["ssh", "edit", "编辑"], "cardSsh"],
    ["sshAuthKey", ["ssh", "key", "密钥"], "cardSsh"],
    ["sshAuthPassword", ["ssh", "password", "密码"], "cardSsh"],
    ["sshPassword", ["ssh", "password", "密码"], "cardSsh"],
    ["sshPickKey", ["ssh", "file", "choose", "选择文件"], "cardSsh"],
    ["sshFolderLabel", ["ssh", "folder", "path", "文件夹", "路径"], "cardSsh"],
    ["sshAdd", ["ssh", "save", "add", "connection", "保存", "连接"], "cardSsh"],
    ["sshRemove", ["ssh", "remove", "drop", "移除"], "cardSsh"],
    ["sshVerified", ["ssh", "verified", "confirmed", "已确认"], "cardSsh"],
    ["sshUnverified", ["ssh", "unconfirmed", "尚未确认"], "cardSsh"],
    ["sshGroup", ["ssh", "group", "分组"], "cardSsh"],
    ["sshTags", ["ssh", "tag", "tags", "标签"], "cardSsh"],
    ["sshNote", ["ssh", "note", "remark", "备注"], "cardSsh"],
    ["sshShell", ["ssh", "shell", "主机", "命令"], "cardSsh"],
  ]),
  ...page("computer", "computer.tsx", [
    ["cardComputer", ["computer", "desktop", "control", "电脑", "桌面"]],
    ["computerEnabled", ["computer", "desktop", "allow", "enable", "允许", "电脑控制"], "cardComputer"],
    ["computerEnabledHint", ["computer", "desktop", "mouse", "keyboard", "takeover", "前台", "键鼠", "接管"], "cardComputer"],
    ["computerPlatform", ["computer", "platform", "windows", "平台"], "cardComputer"],
    ["cardComputerGrants", ["computer", "desktop", "app", "session", "grant", "allow", "应用", "会话", "授权"], "cardComputer"],
    ["computerGrantsNone", ["computer", "desktop", "app", "session", "grant", "应用", "会话", "授权"], "cardComputerGrants"],
  ]),
  ...page("browser", "browser.tsx", [
    ["cardBrowser", ["browser", "web", "page", "浏览器", "网页"]],
    ["browserEnabled", ["browser", "web", "allow", "enable", "允许", "浏览器"], "cardBrowser"],
    ["browserEnabledHint", ["browser", "login", "登录态"], "cardBrowser"],
    ["browserBackend", ["browser", "default", "target", "默认", "浏览器"], "cardBrowser"],
    ["browserBackendHint", ["browser", "default", "target", "默认", "浏览器"], "cardBrowser"],
    ["browserClearData", ["browser", "clear", "cache", "data", "清除", "缓存"], "cardBrowser"],
    ["extensionTitle", ["extension", "chrome", "edge", "扩展", "浏览器"]],
    ["extensionChrome", ["chrome", "extension", "扩展"], "extensionTitle"],
    ["extensionEdge", ["edge", "extension", "扩展"], "extensionTitle"],
  ]),
  ...page("usage", "usage.tsx", [
    ["usageCardHeatmap", ["usage", "heatmap", "activity", "统计", "热力图", "活跃"]],
    ["usageCardTrend", ["usage", "trend", "daily", "tokens", "趋势", "消耗"]],
    ["usageCardModels", ["usage", "model", "tokens", "模型", "分布"]],
    ["usageCardSessions", ["usage", "session", "tokens", "会话", "消耗"]],
  ]),
  ...page("sessions", "tools.tsx", [
    ["cardSideQuestions", ["side", "question", "branch", "旁路", "提问"]],
    ["sideQuestions", ["side", "question", "branch", "旁路", "提问"], "cardSideQuestions"],
    ["sideQuestionsHint", ["side", "question", "branch", "旁路", "提问"], "cardSideQuestions"],
    ["cardArchived", ["archive", "conversation", "归档", "会话"]],
    ["cardTrash", ["trash", "delete", "purge", "回收站", "删除"]],
    ["trashAutoClean", ["trash", "auto", "clean", "回收站", "自动清理"]],
    ["trashRetentionDays", ["trash", "days", "retention", "回收站", "保留天数"]],
    ["trashRetentionDaysHint", ["trash", "days", "retention", "回收站", "保留天数"], "cardTrash"],
    ["trashEmptyAll", ["trash", "empty", "purge", "清空", "回收站"], "cardTrash"],
    ["archivedDelete", ["archive", "delete", "remove", "归档", "删除"], "cardArchived"],
    ["cardWorkspaces", ["workspace", "folder", "工作区"]],
    ["cardSessionDirs", ["session", "worktree", "extra directories", "add-dir", "目录", "工作树"]],
    ["worktreeBranch", ["worktree", "branch", "git", "工作树", "分支"], "cardSessionDirs"],
    ["extraDirsAdd", ["extra", "directory", "add-dir", "folder", "目录", "文件夹"], "cardSessionDirs"],
  ]),
  ...page("import", "tools.tsx", [
    ["cardImportAgents", ["import", "agents", "mcp", "skills", "导入", "迁移"]],
  ]),
  ...page("advanced", "tools.tsx", [
    ["cardAdvanced", ["advanced", "path", "高级", "路径"]],
    ["dataFolder", ["data", "folder", "数据"]],
    ["configPath", ["config", "path", "配置"]],
    ["sessionsPath", ["sessions", "path", "history", "会话"]],
  ]),
  ...page("web", "extensions.tsx", [
    ["cardWebSearch", ["web", "search", "搜索", "联网"]],
    ["cardBuiltin", ["built-in", "builtin", "内置"]],
    ["webSearchEnabled", ["web", "search", "搜索", "联网"]],
    ["webSearchSource", ["web", "search", "answers", "搜索"]],
    ["networkTitle", ["network", "allowlist", "proxy", "firewall", "网络", "白名单"]],
    ["webSearchQuotaEndpoint", ["endpoint", "url", "search", "端点"]],
    ["webSearchQuota", ["quota", "free", "search", "额度"]],
    ["webSearchTest", ["test", "search", "测试"]],
  ]),
  ...page("plugins", "extensions.tsx", [
    ["close", ["close", "关闭"]],
    ["marketplaceFilterReset", ["marketplace", "filter", "reset", "市场", "筛选", "重置"]],
    ["pluginsUninstall", ["plugin", "remove", "uninstall", "卸载"]],
    ["marketplaceRefresh", ["marketplace", "catalogue", "refresh", "市场", "刷新"]],
    ["marketplaceSearch", ["marketplace", "plugin", "search", "市场", "搜索"]],
    ["cardPlugins", ["plugin", "插件"]],
  ]),
];

/** One setting as the command palette lists it: a row under its page, found by its words. */
export interface SettingsCommand extends SettingsEntry {
  /** The label in the language the window shows. */
  label: string;
  /** The page's name; the palette groups its rows by it. */
  group: string;
  /** What the palette matches beside the label: the English label and the words kept for it. */
  keywords: string[];
}

/**
 * Every setting as a command, for the palette that searches them. The English label travels as a
 * keyword, so a setting is found by either language whatever the window is showing.
 */
export function settingsCommands(t: SettingsTranslate): SettingsCommand[] {
  return SETTINGS_ENTRIES.map((entry) => ({
    ...entry,
    // A row whose own name says too little ("Name", "Command") is shown with the card it is on.
    label: entry.within ? `${t(entry.within)} · ${t(entry.key)}` : t(entry.key),
    group: t(SETTINGS_PAGE_TITLE[entry.page]),
    keywords: [SETTINGS_STRINGS.en[entry.key], ...(entry.keywords ?? [])],
  }));
}
