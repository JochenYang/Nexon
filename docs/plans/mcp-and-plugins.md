# MCP 管理、工具级禁用与插件扩展

- Status: in progress（界面已写完；内核等第 3 批「设置补齐」落地后派发，两批共用 `src/server.ts`、`src/mcp.ts`、`src/session.ts`）
- Plan date: 2026-12-06
- Risk: high（新增写配置文件的接口；插件安装会运行外部代码；信任边界）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目。`[~]` 表示已改未审，`[x]` 表示已验证并通过审查。

## Goal / Why
用户 2026-12-06 的顺序第 4 项：「客户端框架与 agent runtime 的完整对接与功能适配：MCP、插件扩展接口与扩展等」。

2026-12-06 的审查结论：MCP / Skills / Hooks 在界面上是纯只读展示；`mcp.json` 只能手写，写错一个字段界面显示「未配置」；没有工具级的启用/禁用；插件与扩展接口不存在。

用户 2026-12-06 的两个决定：
- 插件的形态 = **现有扩展点的打包**（MCP 服务器配置、技能、命令、钩子），不引入新的代码执行模型。
- 插件的来源 = **本地文件夹或 git 地址**。

本批同时并入 `docs/plans/runtime-host-hardening.md`（守护进程随外壳退出、`Host`/`Origin` 校验）。

## Scope
- Must-have:
  - W1 MCP 服务器的增删改查（只写用户级 `~/.nexon/mcp.json`；项目级只读展示）
  - W2 单个服务器的启停与重载
  - W3 工具级启用/禁用（内置工具与 MCP 工具）
  - W4 插件：清单、安装（本地目录或 git 地址）、启用/停用/卸载
  - W5 界面：Tools 页管 MCP 服务器与工具级禁用；新增独立的「扩展」设置页管插件
  - W6 插件写作文档：清单字段、每个扩展点怎么写、最小例子、怎样在本地试
  - W7 测试、真实窗口走查、一轮独立审查（reviewer + guard）
- Out of scope: 内置精选插件列表；插件沙箱；项目级配置写入；`websearch` 环境变量界面；`scheduled_mode` 界面；供应商 `keyRef: env:NAME` 的界面入口

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 插件自带工具运行时（清单声明工具、外部命令执行） | 与 MCP stdio 服务器重叠，多一套执行与权限面要维护；用户选了打包现有扩展点 |
| 内置精选插件列表 | 用户选了本地文件夹或 git 地址；列表每加一项都要发版 |
| 界面写项目级 `.nexon/mcp.json` | 写配置文件属于信任边界；项目级保持只读 |
| 先做插件市场再做基础管理 | MCP 的增删改查与错误可见是插件的底座 |

## Decisions
- MCP 写接口只写用户级 `~/.nexon/mcp.json`。`env` 与 `headers` 的值可能带令牌：写入用受限权限（与 `credentials.json` 同级的保护），接口只回掩码，错误信息不回显值。
- 插件安装前显示清单内容并要求确认；装到 `~/.nexon/plugins/<name>/`。停用时它贡献的 MCP 服务器不启动、技能/命令/钩子不加载。
- 项目目录里的插件与项目级 MCP、钩子一样：未信任不加载。
- 工具级禁用是持久化的名字集合；执行处再拒一次（模型即使幻觉出被禁用的名字也跑不了）。
- 扩展能力不设上限：工具由插件里的 MCP 服务器提供（任意程序），技能、命令、钩子是文件；插件只负责打包与安装管理。要让用户自己能写，必须有一份写作文档，所以 W6 是本批的交付物之一。
- 插件管理是独立的设置页「扩展」，不塞进 Tools 页：Tools 页管 MCP 服务器与工具级禁用，扩展页管插件的安装、启停、卸载与它贡献了什么。

## 契约（2026-12-07 定）
界面已按下面的形状写完（`desktop/renderer/src/api.ts`、`settings/pages/tools.tsx`、`settings/pages/extensions.tsx`、`settings/index.tsx`），内核按同一形状实现，形状不再改。

### MCP 服务器（只写用户级 `~/.nexon/mcp.json`）
- `GET /api/sessions/:id/mcp` 的 `servers[]` 每条增加 `enabled: boolean`、`scope: "user" | "project"`、`config?: Record<string, unknown>`。`config` 是该服务器的完整配置，但 `env` 与 `headers` 的**值**一律换成掩码 `"***"`（键保留）。
- `POST /api/mcp/servers` `{ name, config }` → `200 { name }`；`400 { error }`（名字或配置不合法，错误点名是哪个字段，不回显 `env`/`headers` 的值）；`409 { error }`（用户级已有同名）。
- `PATCH /api/mcp/servers/:name` `{ config?, enabled? }` → `200 { name }`；`400`；`404`（没有这个用户级服务器）；`409`（这个名字是项目级的或来自插件：只读）。不改名，要改名就删了再加。
- `DELETE /api/mcp/servers/:name` → `200 { ok: true }`；`404`；`409`（项目级或插件带来的）。
- **掩码回写规则**：`config` 里 `env`/`headers` 的值等于 `"***"` 表示保持已存的值；空串或新值则替换。响应与错误信息里任何情况下都不出现真实值。
- 写入：与 `credentials.json` 同一把文件锁、同一套受限权限、先读整份只改 `mcpServers` 再原子替换（临时文件 + rename）。
- 每次成功写入后自动重载所有打开会话的 MCP；`POST /api/sessions/:id/mcp/reload`（第 3 批 W5）保留给手动重载。

### 工具级禁用
- `settings.json` 的 `disabled_tools: string[]`：内置工具名，或 MCP 工具的 `mcp__<server>__<tool>`。`POST /api/settings` 接受它（每项 ≤ 200 字符、最多 500 项）。
- `GET /api/sessions/:id/mcp` 增加顶层 `builtin: { name; description; disabled }[]`，`tools[]` 每条增加 `disabled?: boolean`。
- 生效两处：给模型的定义列表过滤掉；执行处再拒一次，拒绝结果写明是设置里禁用的。

### 钩子（只写用户级 `~/.nexon/hooks.json`）
用户 2026-12-07 要求钩子和 MCP 一样能在设置里加、改、导入。
- `GET /api/hooks` → `{ hooks: HookRow[]; error?: string }`，不依赖会话。`HookRow = { event: "SessionStart" | "PreToolUse" | "PostToolUse" | "TurnEnd"; matcher?: string; command: string; timeoutMs?: number }`，按文件顺序。文件不存在答空数组；文件损坏答 `error`（带原因）且 `hooks: []`。
- `PUT /api/hooks` `{ hooks: HookRow[] }` → `200 { hooks: HookRow[] }`（写回后的列表）；`400 { error }`：事件名不在四个之内、`command` 为空或超过 2000 字符、`matcher` 不是字符串、`timeoutMs` 不是正数、条目超过 200 条。
- 写入用 `withFileLock` + `atomicWriteJson` + `restrictFileToCurrentUser`，只改 `hooks` 键、保留文件里其它键。项目级 `.nexon/hooks.json` 与插件带来的钩子不被写。

### 装载与重载的既有缺陷（2026-12-07 的设置批发现的，本批一并修）
- 配置读不出来时 `GET /api/sessions/:id/mcp` 的 `servers` / `tools` / `builtin` 必须是空数组，不能把旧列表和新 `error` 一起返回。
- 配置变成零个服务器时重载要清空 registry（现在保留旧列表直到重启）。
- `PATCH` 带的 `config` 没有 `enabled` 键时，保留已存的 `enabled`。

### 插件
- 清单 `plugin.json` 在插件根目录：
  `{ "name", "version", "description"?, "mcpServers"?: { "<名字>": <与 mcp.json 的服务器配置同形> }, "skills"?: ["<相对目录>"], "commands"?: ["<相对目录>"], "hooks"?: ["<相对文件>"] }`
  清单以外的字段忽略；清单里的路径出现 `..` 或绝对路径一律拒绝。
- 用户级插件在 `~/.nexon/plugins/<name>/plugin.json`；项目级插件在 `<cwd>/.nexon/plugins/<name>/plugin.json`（随仓库而来，只读，文件夹未信任时不加载）。
- `GET /api/plugins` → `{ plugins: PluginRow[] }`，不依赖会话。`PluginRow = { name; version; description?; enabled; scope: "user" | "project"; source: string; blocked?: string; contributes: { mcpServers: string[]; skills: string[]; commands: string[]; hooks: string[] } }`。
- `POST /api/plugins/install` `{ source, confirm? }`
  - 不带 `confirm`：把来源取到临时目录、校验清单，答 `200 { manifest, files: string[], installed: false }`；`~/.nexon/plugins/` 下什么都不写。
  - 带 `confirm: true`：装到 `~/.nexon/plugins/<name>/`，答 `200 { name, installed: true }`；`400` 清单或来源不合法；`403` 来源既不是本地目录也不是 `https://` git 地址；`409` 已装同名。
  - 来源：本地目录（复制）或 `https://` git 地址（`git clone --depth 1`，参数数组形式、不经 shell）；其它协议、管道、重定向到非 https 一律拒绝。
- `POST /api/plugins/:name/enable`、`/disable` → `200 { ok: true }`；`404`；`409`（项目级只读）。`DELETE /api/plugins/:name` → `200 { ok: true }`（删掉 `~/.nexon/plugins/<name>/`）；`404`；`409`。
- 启用状态与来源存 `~/.nexon/plugins.json`（`{ "<name>": { enabled, source } }`）。
- 停用的插件不贡献任何东西（服务器不启动、技能/命令/钩子不加载）；未信任项目目录里的插件列出来带 `blocked`，同样不加载。安装、卸载、启停后自动重载打开会话的 MCP。
- 插件带来的服务器按**用户级**对待（继承父环境、`env` 里可写 `$VAR`），在 `/api/mcp/servers` 的写接口里只读（`409`，原因写明来自哪个插件）。
- 名称冲突（沿用现有装载规则，不新造一套）：
  - MCP：排在 `~/.nexon/mcp.json` 之后——同名时用户自己的文件优先；两个插件同名时按插件名字典序先者胜；项目级同名仍覆盖用户级。
  - 技能：插件的技能目录排在 `~/.nexon/skills`、`~/.agents/skills` 之后、项目级之前；同名先到者胜。
  - 命令：排在 `~/.nexon/commands` 之后、项目级之前；同名后者覆盖前者，内置命令被任何文件覆盖。
  - 钩子：全部执行、互不覆盖；顺序为用户 `hooks.json` → 插件（按插件名）→ 项目 `hooks.json`。

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | `GET/POST/PATCH/DELETE /api/mcp/servers`：新增、修改、删除用户级服务器；校验复用现有解析；写入带文件锁与受限权限；`env`/`headers` 只回掩码；写完自动重载。**追加（2026-12-07 用户要求）**：`GET/PUT /api/hooks` 读写用户级 `~/.nexon/hooks.json` | [~] 内核已落地（2026-12-07）：掩码扩到 `args` 与地址里的凭据；`tests/mcp-api.test.ts`、`tests/hooks-api.test.ts` 通过；真实窗口 `tools-page-probe` 29/29（表单 / JSON / 导入、掩码保留已存值、项目级只读 409）；待独立审查 |
| W2 | P0 | `enabled` 的启停；重载沿用第 3 批的接口；状态与失败原因随响应返回 | [~] 已落地；真实窗口里开关写盘、状态与失败原因随列表返回（`tools-page-probe`） |
| W3 | P1 | 工具级禁用：`settings.json` 增加 `disabled_tools`（内置工具名或 `mcp__<server>__<tool>`）；定义列表过滤，执行处再拒一次；界面在 Tools 页 | [~] 内核已落地（`tests/tool-disable.test.ts`）；真实窗口里开关写设置并立即生效（`tools-page-probe`） |
| W4 | P0 | 插件清单 `plugin.json`（`name`、`version`、`description`、`mcpServers`、`skills`、`commands`、`hooks`）；安装来源：本地目录或 git 地址（克隆到临时目录、校验清单、确认后落盘）；启用/停用/卸载；未信任的项目插件不加载 | [~] 磁盘侧 `src/plugins.ts`、路由与四个装载器的合并都已落地；`tests/plugins.test.ts` + `tests/plugins-api.test.ts` 25/25；真实窗口 `extensions-probe` 16/16（预览不落盘、确认后安装、开关、卸载先问、项目级只读、读不到的来源给出原因）。2026-12-07 追加：预览改为按「实际能加载的部分」计数，与安装后的行一致 |
| W5 | P0 | Tools 页：MCP 服务器列表（增删改、启停、状态与原因）、工具级禁用开关；项目级条目只读并标明来源。新增设置页「扩展」：已安装插件列表（启用/停用/卸载、版本、贡献了哪些服务器/技能/命令/钩子）、安装入口（本地文件夹或 git 地址，安装前展示清单并确认）、未信任的项目插件给出原因 | [~] 界面已写并走查（顶部五张小卡片带数量；MCP 与钩子「表单 / JSON / 导入」三种入口；扩展页两步安装）；真实窗口 29/29 与 16/16 |
| W6 | P0 | 写作文档 `docs/plugins.md`：清单字段逐项说明、四个扩展点各自的写法、一个最小插件例子、怎样在本地安装试用、信任与权限说明；README 的扩展一节指向它 | [~] 已写；`extensions-probe` 按文档的清单形状（`skills`/`commands` 是文件夹、`hooks` 是文件）写了一个插件并装上，贡献的技能 / 命令 / 钩子都出现在安装后的行里（走查代替手工） |
| W7 | P1 | 测试与验证：服务端单测（校验、掩码、锁、禁用、插件装载与信任门控）、核心全量测试、渲染层检查、真实窗口走查、一轮独立审查 | [~] 单测、渲染层 `tsc`/`oxlint`/`vite build`、两个真实窗口探针都已过；全量 811 项 805 通过 / 5 跳过 / 1 失败（`web --background` 在满载并行下 ping 超过测试的 3 秒预算，单独跑 2/2）；独立审查未做 |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3 | 核心类型检查与全量测试通过；新测试在改前会失败；guard 审过写接口与掩码 |
| 2 | W4 | 插件装载与信任门控的单测通过；guard 审过安装路径与代码执行面 |
| 3 | W5, W6 | 渲染层 tsc/oxlint/build 通过；真实窗口走查通过；按文档能手工装一个最小插件 |
| 4 | W7 | 一轮独立审查（reviewer + guard）通过 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| MCP 配置只能手写文件 | modified | `src/server.ts`、`src/mcp.ts` |
| 没有工具级禁用 | added | `src/mcp.ts`、`src/tools/index.ts`、`src/session.ts` |
| 插件扩展接口不存在 | added | 新增 `src/plugins.ts`、Tools 页 |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|---------|------|----------|------|
| 1 (W1) | 新增服务器 | 合法与非法配置各一次 | 合法落盘并重载；非法被拒且说明字段 | 单测 | 通过（`tests/mcp-api.test.ts`；真实窗口里非法 JSON 被拒且编辑器保留） |
| 2 (W1) | 掩码 | 配置里 `env` 带令牌 | 响应只有掩码，错误里没有值 | 单测 | 通过（响应里没有原值；把 `***` 存回去保留已存值） |
| 3 (W1) | 只写用户级 | 同时存在项目级同名服务器 | 项目级不被改写，界面标明来源 | 单测 + 走查 | 通过（`DELETE` 项目级同名得到 409；界面里项目级没有编辑与删除） |
| 4 (W3) | 禁用 | 禁用 `websearch` 与一个 MCP 工具 | 定义里没有；模型硬调被拒 | 单测 + 走查 | 通过（`tests/tool-disable.test.ts`；真实窗口里开关写设置并立即生效） |
| 5 (W4) | 安装 | 本地目录与 git 地址各一次 | 清单先展示、确认后落盘；非法清单被拒 | 单测 + 走查 | 通过（git 来源由单测覆盖；本地目录由 `extensions-probe` 覆盖） |
| 6 (W4) | 停用与卸载 | 停用一个插件 | 它的服务器不启动、技能/命令/钩子不加载 | 单测 | 通过（`tests/plugins.test.ts`、`tests/plugins-api.test.ts`） |
| 7 (W4) | 未信任 | 项目目录里的插件 | 不加载，界面给出原因 | 单测 | 通过（单测覆盖；真实窗口覆盖的是已信任文件夹里的项目插件只读） |
| 8 (W6) | 照文档写插件 | 按 `docs/plugins.md` 手工写一个最小插件并安装 | 能装上、能启用、贡献的扩展点出现在界面里 | 走查 | 通过（`extensions-probe` 的插件按文档的清单形状写成，装上后行里显示 1 技能 / 1 命令 / 1 钩子） |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit && npx tsx --test tests/*.test.ts`
- `cd desktop/renderer && npx tsc -b --pretty false && npx oxlint && cd ../.. && npm run build`
- 真实窗口走查（隔离主目录，启动前先说明会在屏幕上看到什么）

## Rollback
W1–W3：去掉新路由与 `disabled_tools` 的读取即可，MCP 回到只读。W4：删掉 `src/plugins.ts` 与装载调用，插件目录留在磁盘上不影响运行。W5：Tools 页回到只读列表。

## 后续：代码扩展（第 5 批，用户 2026-12-06 决定分两步）
用户 2026-12-06 提出「也可以引入代码可执行，这样扩展性才强」，并选定**分两步**：本批不引入进程内代码，代码扩展另立一批。已定的形态：

- 运行在 **worker 线程**里，通过一份**窄接口**与宿主通信：订阅事件、贡献一个由宿主渲染的面板、提供一个工具。插件拿不到宿主的内存，也改不了宿主状态；崩溃或卡死不会带倒应用。
- **逐个显式信任**：安装时展示清单与入口文件，要求确认；未信任的项目插件不加载。
- **审批与追踪留在宿主**：插件不能改写审批卡与事件记录，用户看到的「做了什么」保持可信。
- 没有沙箱：worker 与 Nexon 同账号同权限，能读本账号的文件（含 `credentials.json`），这一点写进文档与安装确认。
- 工具能力仍优先用 MCP 服务器；代码扩展留给 MCP 做不到的事（事件流、界面、循环本身）。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 计划 | 2026-12-06 | 审查的 MCP/插件现状；用户 2026-12-06 的两个决定（打包现有扩展点；本地文件夹或 git 地址） | 待第 3 批完成后开工 |
| 契约与界面 | 2026-12-07 | 契约写入本文件；Tools 页（卡片切换、数量、表单 / JSON / 导入）与扩展页写完，渲染层 `tsc` 0 / `oxlint` 0、字符串测试 5/5；`docs/plugins.md` 与 README 指向写完 | 界面按契约落地，待内核与走查 |
| 用户追加 | 2026-12-07 | 「技能后面显示数量」「MCP 与钩子都能直接添加 / JSON / 导入」「工具页改成卡片式切换」；选择：顶部一排小卡片；导入 = 选 JSON 文件 | 界面已按此改版，钩子写接口（`GET/PUT /api/hooks`）并入 W1 |
| 插件磁盘侧 | 2026-12-07 | `src/plugins.ts` + `tests/plugins.test.ts` 落地；协调者复跑 21/21、`tsc` 0；子智能体自验「去掉路径边界检查」「去掉未信任不遮蔽规则」时对应测试失败 | W4 的磁盘侧完成，路由与装载合并在 W1–W4 内核里 |
| 内核与走查 | 2026-12-07 | 第 4 批内核落地后协调者复跑 `tsc` 0、相关测试通过，并重新构建 `dist`（旧构建里设置接口不认 `show_thinking`，运行中的应用读的是构建产物）；真实窗口 `tools-page-probe` 29/29、`extensions-probe` 16/16 | W1–W6 落地并走查，待独立审查 |
| 走查中发现并修掉 | 2026-12-07 | 预览按清单条目计数、安装后的行按实际加载计数，两者会不一致（`commands` 写了文件时预览说 1、安装后说 0）；改为预览也按「能解析的部分」计数，新测试在改前失败 | 预览与安装后的行一致 |
| 独立审查 | 2026-12-07 | `reviewer` 与 `guard` 并行只读审查（范围：MCP 掩码与合并、插件预览/安装、原生搜索、工具页 / 扩展页 / 步骤行）；协调者逐条在代码里核对成立 | 阻塞项全部修掉，见下一行 |
| 审查修复 | 2026-12-07 | 掩码按「旗标文本 + 第几次出现」还原，目标（type / command / cwd / 地址）变了就拒绝；预览与安装用 sha256 绑定，源变了安装返回 409；安装后默认不启用；状态文件临时文件也收紧 ACL；记录的来源去掉查询串与片段；`listScope` 跳过分期目录；`pluginServerOwner` 只认已启用且未 blocked 的插件；`mcpServerName` 拒绝 `.` 与 `..`；插件装 / 启停 / 卸载后每个已打开会话重读技能与命令；钩子 `timeoutMs` 上界 10 分钟；命令输出在页面累计到 `toolOutputMaxChars` 为止；`tracedProvider` 透传 `searchesItself`。新测试在改前失败：七处守卫一起回退时对应七项失败，`tracedProvider` 单独回退时对应用例失败。`npm test` 819 项、814 过、5 跳过、0 失败；真实窗口 `tools-page-probe` 34/34、`extensions-probe` 22/22 | 本批完成 |

### 审查后留作后续
- `loadSettings` 读失败时吞掉错误，`disabled_tools` 会静默恢复成默认值；本轮不改。
- 停用的插件不再占用它的 MCP 服务器名：之后启用该插件时，用户级同名服务器与插件服务器同名，加载优先级没有专门处理。
- 开发依赖的漏洞审计本轮没有做。
