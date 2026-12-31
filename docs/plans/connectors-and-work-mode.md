# 连接器、办公能力与工作模式

- Status: draft
- Plan date: 2026-12-30
- Risk: high

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why

让 Nexon 用户可以连接外部应用（协作办公、邮箱）并在办公与编程两种工作方式之间切换：宿主管理精选连接器（远程 MCP + OAuth、厂商 CLI + 技能、内置邮件适配器三类载体），提供 PPT/PDF/Word/Excel 等办公文档能力，并新增全局「办公 / 编程」工作模式与首次启动引导。成功标准：在真实桌面窗口与干净用户目录中，用户从连接器页完成授权并让模型真实读写外部内容；办公模式下完成中文 PPT/PDF 交付；模式切换与权限设置互不干扰。

## Scope

- Must-have:
  - MCP 客户端迁移到 `@modelcontextprotocol/client@2.6.0`（新协议 + 旧握手兼容），生产只保留一套客户端 SDK。
  - MCP OAuth：临时 loopback 回调、DCR/PKCE、token 刷新串行锁、授权绑定实例/端点/客户端身份、断开立即阻断调用。
  - 宿主管理连接器：内置精选目录 + 用户连接实例（`~/.nexon/connectors.json`），与 `mcp.json`/插件/技能页单一写入方；侧栏「连接器 +」与独立设置页。
  - 工作模式 `work_mode: "office" | "code"`：独立设置页 + 侧栏切换 + 一屏可跳过的首次启动引导（默认编程），驱动空状态、提示词后缀与默认推荐技能，不剥夺编程能力、不改权限设置。
  - 办公文档：1 个共享文档处理模块 + 4 个独立技能（PPTX/PDF/DOCX/XLSX），纯 JS 库，桌面与 web 同路径；中文与文件可打开可编辑为验收项。
  - 首期连接器：Notion、Linear、腾讯文档（远程 OAuth MCP）；飞书（`lark-cli` CLI + 技能）；QQ 邮箱、Foxmail、163（内置邮件适配器 IMAP/SMTP）。
  - 其他办公能力：设计/交互视图复用现有内置技能与 `render_widget`；GitHub 用自有纯 `gh` CLI 技能包替换版权未闭环的外部包；Nexon 使用指南内置技能；技能创建器内置技能。
- Out of scope:
  - 无公开接口的生活服务（京东下单、生活缴费、腾讯出行、航班管家、猫眼）：不做假连接器，最多复用现有快捷指令做网页入口。
  - 绑专有云/专有宿主协议的服务（云端站点托管、云端搜图代理、专有 MCP App 开发、专有面板/私有生成程序）不搬。
  - 二期能力：企业微信/钉钉/腾讯会议/Gmail/Outlook/Word/Excel 完整编辑/Home Assistant/快递100/Obsidian/Zotero/Typst/Jupyter/GitLab/阿里云/CloudBase/Android/iOS 模拟器/代码安全防护/自选股行情/微信读书/LibTV；第三方插件贡献连接器。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 把连接器定义写进 `mcp.json` 作为唯一配置源 | 项目级同名配置可覆盖用户配置、技能可自动启用已停用服务器，会凭据错配与停用失效；受管实例独立身份、独立文件、运行时转换。 |
| 复制内置连接器到 `~/.nexon/plugins/` | 两份版本漂移、升级覆盖、卸载后重新出现。 |
| 复用现有本地 Web 服务做 OAuth 回调 | 端口随机、Cookie `SameSite=Strict`，外部浏览器无会话；复用现有供应商 OAuth 的临时 loopback 设施。 |
| 生产同时保留 v1 + v2 两套 MCP SDK | 包体积与连接/超时/认证逻辑翻倍；v1 仅转开发依赖用于旧协议测试服务端。 |
| 所有 MCP 服务器默认 `versionNegotiation: auto` | SDK 对 stdio 自动协商会额外启动探测进程，存量服务器可能重复初始化；存量 stdio 保持旧握手，新增/远程用 auto。 |
| 邮箱走内置 stdio MCP 插件 | 多子进程、协议与运行时定位；内置邮件适配器统一权限/脱敏/发送确认。 |
| 首期用 Electron `printToPDF` 做唯一 PDF 引擎 | `nexon web` 与 CLI 无 Electron 壳；用 Node 文档库走同一路径，printToPDF 后续作 HTML 排版增强。 |
| 首用 `npm install` 安装办公依赖 | 网络/镜像/杀软/权限影响首用成功率；依赖构建时锁版本随应用分发。 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 阶段 0：MCP 客户端迁 `@modelcontextprotocol/client@2.6.0`，适配模块隔离 SDK；存量 stdio 旧握手、远程/新增 auto；HTTP 失败分类后再决定是否降级 SSE；`npm run build:core` 与既有 MCP 测试通过 | [~] |
| W2 | P0 | 连接器数据模型：内置目录（`src/connectors/catalog.ts`，纯数据）+ 用户实例（`~/.nexon/connectors.json`）+ 凭据引用（`credentials.json` 专用命名空间）+ 运行状态（内存）；受管实例不得被用户/插件/项目配置覆盖，`nexon-config` 与后端写路由拒绝绕过 | [~] |
| W3 | P0 | MCP OAuth：`OAuthClientProvider` 实现（loopback 回调、DCR/PKCE、串行刷新锁、state/PKCE 一次性校验、授权绑定实例/端点/客户端、断开立即阻断、取消后拒绝迟到结果）；`/api/connectors/*` 授权/状态/断开/测试路由 | [~] |
| W4 | P0 | 连接器 UI：侧栏「连接器 +」入口、独立设置页目录与连接卡片（分类、图标本地 SVG、连接状态机：未连接/已连接/需重连/需登录/依赖缺失/错误）、自定义 MCP 添加入口沿用现有 MCP 页不重复 | [~] |
| W5 | P0 | 首批远程连接器：Notion、Linear、腾讯文档（含 on-demand 工具目录与 `tool_search` 联动、大型工具目录不撑爆上下文）；真实窗口端到端验收 | [ ] |
| W6 | P0 | 工作模式：`work_mode` 设置（schema/session/server allowed/设置页/entries/strings）、模式切换入口落在设置 → 工作模式（按用户确认原型，侧栏不加切换器）、提示词后缀（统一后缀组装入口，切换下一轮生效，运行中保持原行为）、不覆盖 `code_only`；新增提示词后缀测试 | [~] |
| W7 | P0 | 工作模式引导：启动动画后铺满整屏（title bar 下全屏），左品牌/说明/两步进度，右办公/编程两张卡各 3 个示例任务与连接器标签，底部状态 + 稍后设置（保留当前模式）+ 荧光笔主按钮；按 `work_mode_onboarding_version` 对照 `ONBOARDING_REVISION` 每个引导批次全员展示一次并持久化；设置 → 工作模式可再次打开（重放不改模式） | [~] |
| W4b | P1 | 连接器页 UI 重做：按用户确认原型实现协作与文档 / 邮箱分组双列卡片、本地品牌 SVG 图标、状态徽标、内联邮箱表单与错误、右上角「+ 添加自定义连接器」；自定义连接器在同一页内增改删（不进 MCP 管理器），本地命令保存前二次确认、密钥值脱敏存储；真窗口验证通过 | [~] |
| W8 | P0 | 办公文档底座：共享文档处理模块（大小/页数/解压限制的格式适配器，公共 `read` 识别 pdf/docx/xlsx/pptx）+ 4 个独立技能（PPTX/PDF/DOCX/XLSX）+ 纯 JS 依赖随应用分发；PDF 生成/文本提取、PPTX 生成、DOCX 生成/提取、XLSX 读写；中文与可编辑性验收 | [~] |
| W9 | P0 | 飞书连接器：`lark-cli` 按需安装到 Nexon 管理目录（不默认全局安装）、授权链接白名单提取、status 检查、退出登录、技能吸收（dry-run/写操作确认/退出码+JSON 校验），技能改名避免 `cli`/`setup` 撞名。Windows 上通过 npm 的 CLI 脚本 + node 启动安装；真实安装 `@larksuite/cli` 1.0.102 已验证 | [~] |
| W10 | P0 | 邮箱适配器：IMAP/SMTP 预设（QQ/Foxmail/163 含 IMAP ID）、搜索/列出/阅读/下载附件/生成待发送内容；发送需可信确认并绑定最终内容，结果未知不自动重发；外部内容防注入；凭据存 `credentials.json` | [~] |
| W11 | P1 | 扩展技能包：自有 GitHub 纯 `gh` 技能包（1 主技能 + references，写操作先摘要确认）、Nexon 使用指南（配置自诊断）、技能创建器；设计/交互视图复用现有技能与 `render_widget` | [~] |
| W12 | P1 | 文档与设置同步：`docs/plugins.md` / `docs/architecture.md` / `docs/development.md` / `docs/plans/README.md` 更新；设置页与 entries/strings 同步测试；`electron-builder.yml` 资源白名单（字体等）核对 | [~] |

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 0 | W1 | 条目全 [x]，对应 Test plan 全 PASS |
| 1 | W2, W3, W4, W5 | 条目全 [x]，对应 Test plan 全 PASS |
| 2 | W6, W7, W8 | 条目全 [x]，对应 Test plan 全 PASS |
| 3 | W9, W10 | 条目全 [x]，对应 Test plan 全 PASS |
| 4 | W11, W12 | 条目全 [x]，对应 Test plan 全 PASS |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| MCP 客户端 SDK 与协议协商 | modified | `src/mcp.ts` |
| 设置 `work_mode` | added | `src/settings-schema.ts`, `src/session.ts`, `src/server.ts` |
| 首次启动引导 | added | `desktop/renderer/src/App.tsx` |
| 连接器目录/实例/路由 | added | `src/connectors/*`, `src/server.ts` |
| 系统提示词后缀 | modified | `src/controller.ts`, `src/prompt.ts` |
| 文档读取与办公技能 | added | `src/tools/read.ts`, `src/builtin-skills.ts` |
| 侧栏导航 | modified | `desktop/renderer/src/sidebar.tsx` |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 存量 v1 测试 MCP 服务器（stdio/HTTP） | `npx tsx --test tests/mcp.test.ts tests/mcp-api.test.ts tests/mcp-disclosure.test.ts` | 连接、分页列工具、调用、取消、关闭全过 | 命令 | PASS |
| 2 (W1) | 新协议服务器现代握手 | v2 测试服务器（本地 Streamable HTTP 响应 `server/discover` + `2026-07-28` 工具接口） | 调用成功 | 命令 | PASS（`tests/mcp-v2.test.ts` 新增用例：`server/discover` 探测成功、无 legacy `initialize` 回退、`listTools` 列出、`callTool` 返回 `hello Nexon`，4/4 通过） |
| 3 (W1) | 存量 stdio 不额外启动探测进程 | 记录子进程启动次数 | 仍为一次 | 命令 | PASS |
| 4 (W1) | 401/授权错误不降级 SSE | mock HTTP 返回 401 | 分类为 auth 错误，不触发 SSE 请求 | 命令 | PASS |
| 5 (W2) | 同名项目配置不能覆盖受管连接器 | 写入项目 `.nexon/mcp.json` 同名 | 受管实例仍用自身配置，冲突报告来源 | 命令 | PASS |
| 6 (W2) | `nexon-config` 不能修改受管实例 | 调 MCP 写接口改受管实例 | 后端拒绝 | 命令 | PASS |
| 6b (W2) | MCP 写路由拒绝 `connector:` 命名空间（POST/PATCH/DELETE 均 409） | `tests/connectors.test.ts` 的 "MCP write routes refuse the connector namespace" | 409 | 命令 | PASS |
| 7 (W3) | OAuth 授权绑定与刷新串行 | 并发刷新经 `connectorAuthProvider` 锁串行；端点不匹配拒绝旧授权；断开后迟到 `saveTokens` 不重建 grant | 只刷新一次，绑定与迟到写入拒绝 | 命令 | PASS |
| 8 (W3) | 断开后旧会话调用被阻断 | `tests/connectors.test.ts` 的 "disconnect blocks an already-running managed connector from calling its tools" | 立即拒绝 | 命令 | PASS |
| 9 (W4) | 连接器页面状态机 | 隔离真实后端实例在真窗口渲染各状态 | 未连接/已连接/需重连（需登录）/依赖缺失/错误/已停用 | 真窗口 | PASS（隔离 NEXON_HOME 预置真实实例、凭据与 CLI 状态缓存后启动真实 Electron 窗口：Notion「未连接」、QQ 邮箱「已连接 + demo@qq.com」、企业微信 `needs-reauth`「重新连接」、飞书「未安装 CLI」、钉钉 CLI `error` 与不可达自定义 MCP 连接器均显示「连接错误」并附后端错误详情、Linear「已停用」，六项 `allPass=true`） |
| 10 (W5) | Notion/Linear/腾讯文档真实授权与读写 | 真窗口授权 | 查询本人测试内容成功，重启保持登录 | 真窗口 | pending |
| 11 (W6) | work_mode 设置读写与校验 | POST /api/settings | 只接受 office/code，默认 code | 命令 | PASS |
| 12 (W6) | 模式切换下一轮生效、不覆盖 code_only | 切换后发消息 | 提示词变化且 `code_only` 下办公任务可完成 | 命令 | PASS（office 模式提示词出现 office 注记、code 模式无；`code_only` 端到端实跑：首轮只声明控制工具与 `code`，模型 `tool_search` 加载 `office` 后在 `code` 中调用生成中文 `报告.docx`（9698 字节），任务 status=done） |
| 13 (W7) | 引导可跳过且每批次只展示一次 | 已有模式或历史会话的用户升级启动 | 启动动画后显示一屏、跳过保留当前模式并记录批次、再启不再弹 | 真窗口 | PASS（3.1.0 升级探针：三类隔离用户目录真实 Electron 窗口——已有 office 用户跳过保留 office、重启等待动画结束+`due=false`+持续 8s 不再弹；有会话未选模式用户弹出并保存所选模式、重启同样不再弹；新用户目录弹出） |
| 14 (W8) | 中文 PPTX/PDF 生成与打开 | 生成中文 PPT/PDF 并在本机办公软件打开 | 文件可打开可编辑、中文无乱码、可复制文本 | 命令 + 真窗口 | PASS（后端生成 pptx/pdf/docx/xlsx 中文文件并读回成功；本机 WPS 演示打开 `验证文档.pptx` 截图确认标题与要点中文清晰无乱码、文本框可编辑，WPS PDF 打开 `验证文档.pdf` 截图确认中文无乱码，测试窗口已关闭并清理临时文件） |
| 15 (W8) | 文档读取适配器限制 | 超限文件/损坏包 | 明确错误、不崩溃 | 命令 | PASS（office 模块临时脚本验证） |
| 16 (W9) | 飞书 CLI 授权/状态/退出 | 真实 `lark-cli` | 连接、读测试文档、退出后显示未登录 | 真窗口 | pending |
| 17 (W10) | QQ 邮箱登录/搜索/阅读/待发送 | 受控测试邮箱 | 成功；发送需确认且绑定内容；结果未知不重发 | 真窗口 | pending |
| 18 (W11) | GitHub 技能包 gh 预检与写确认 | 技能文本与写操作路径 | 先摘要确认，不自动执行 | 命令 | PASS |
| 19 (W12) | 设置 entries 与页面同步 | `npx tsx --test tests/settings-entries.test.ts` | 通过 | 命令 | PASS |

## Verification commands

- `npx tsx --test tests/mcp.test.ts tests/mcp-api.test.ts tests/mcp-disclosure.test.ts`
- `npx tsx --test tests/settings-entries.test.ts tests/settings-schema.test.ts tests/settings-strings.test.ts`
- `npm run build:core`
- `npm run build:renderer`
- `npm run lint:rules`
- `npx tsx --test tests/connectors.test.ts tests/work-mode.test.ts tests/office-docs.test.ts tests/mail.test.ts`（实现时新增的定向测试）
- 真窗口端到端：Notion/Linear/腾讯文档授权、飞书 CLI、QQ 邮箱、PPT/PDF 生成、首启引导

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| 本计划的 Test plan 与验收命令 | 实现阶段不得修改判定标准；发现检查有问题停下来报告 |
| `tests/settings-entries.test.ts`、`tests/settings-schema.test.ts` | 既有设置契约检查，不得弱化 |
| `tests/mcp.test.ts`、`tests/mcp-api.test.ts` | 既有 MCP 行为回归面 |

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 企业微信/钉钉/腾讯会议 CLI 连接器与 Atlassian/Airtable 的真实账号联调 | 连接器条目与命令规格已按公开文档实现；真实登录/接口行为需各自账号与版本样本 | 拿到真实账号后补端到端验收矩阵 |
| Gmail 完整交互（elicitation 表单确认） | 需可信界面与 Google 个人 OAuth 客户端向导 | 阶段 4，先做受限读取 |
| Word/Excel 完整编辑、设计模板、Obsidian/Typst/Zotero/Jupyter/GitLab/阿里云/CloudBase/模拟器/安全防护 | 二期 | 阶段 5 后按需 |
| 第三方插件贡献连接器 | 三种载体验证后再开放 | 二期 |
| 无接口生活服务的网页快捷入口 | 复用现有快捷指令体系，不混进连接器 | 后续 |

## 2026-12-30 收工记录（下次接续起点）

- 分支: feat/connectors-and-work-mode（已提交 6 个 commit，最新 e9fd509）。
- 未提交工作区改动（已落代码未 commit）：
  1. connectors.tsx 用普通 Button 替换 ActionButton（去掉假「已完成」提示），邮箱空表单内联报错；strings 新增 connectorMailFieldsRequired（6 语言）。
  2. oauth.ts：connectorAuthProvider 进锁后比对 token 是否已被前一刷新者更新（单飞去重）；startConnectorAuthorization 开始 bumpConnectorGeneration（旧刷新不能覆盖新账号），换 code 纳入 withConnectorRefreshLock，cancel 只 bump 代次不删已有 token。
  3. cli.ts：streamCliAuth 的 keepTimer 与 child/stdio unref，子进程登记到 activeCliAuth 并新增 stopActiveCliAuth 回收，超时也 unref。
- 已验证：tsc --noEmit 与 build:renderer 通过；未重跑定向测试与 build:core。
- 用户已拍板原型图（原型/连接器与引导.html，零意见通过）：① 首启引导在启动动画后全屏铺满（左右布局，左品牌+说明+2 步进度，右办公/编程两张卡各 3 示例+连接器标签，底部状态+稍后设置+荧光笔主按钮）；② 设置里「工作模式」页有当前模式卡+切换+「查看首次引导」按钮；③ 连接器页按协作/邮箱分组双列卡片+品牌图标+状态徽标+邮箱表单与内联错误+「+ 添加自定义连接器」。
- 用户决定收尾休息，UI 落地与真环境验收暂停。

## Rollback

- MCP v2 迁移：保留 v1 作为 devDependency 与适配模块开关，可回退 `src/mcp.ts` 适配层；不迁移用户 `mcp.json` 数据。
- 连接器：`~/.nexon/connectors.json` 与凭据命名空间独立；关闭功能只需停用路由与目录加载，不影响既有 `mcp.json`。
- 工作模式：新增设置字段默认 `code`，移除入口即回到现状。
- 办公依赖：全部纯 JS，可整体移除，不产生用户数据迁移。
- 已知坑：Windows DACL 凭据文件、OAuth 刷新轮换、CLI 全局安装污染、提示词 680 词上限、MCP 工具目录膨胀。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 0（部分） | 2026-12-30 | `npm run build:core` 通过；`npx tsx --import ./tests/fixtures/loopback-port.ts --import ./tests/fixtures/test-isolation.ts --test tests/mcp.test.ts tests/mcp-api.test.ts tests/mcp-disclosure.test.ts tests/mcp-v2.test.ts` → 39/39 PASS；新测试去修复后 T3/T4 按预期失败 | W1 已改待审，未过 Gate |
| 1（部分） | 2026-12-30 | `npx tsx ... --test tests/connectors.test.ts` → 6/6 PASS；`npm run build:core` 通过；T1/T3/T4/T5/T7 PASS，T2/T6/T8 未完成 | W2/W3 内核已落，UI/路由与真实授权待补 |
| 2（部分） | 2026-12-30 | `npx tsx ... --test tests/work-mode.test.ts tests/settings-schema.test.ts tests/settings-entries.test.ts tests/settings-strings.test.ts tests/i18n.test.ts` → 20/20 PASS；`npm run build:renderer` 通过；`npm run lint:rules` PASS | W6/W7 内核与 UI 已落（设置页、工作模式页、首启引导），真实窗口验收待补 |
| 3（部分） | 2026-12-30 | `npx tsx ... --test tests/connectors.test.ts tests/connector-cli.test.ts tests/mail-presets.test.ts` → 38/38 PASS；`npm run build:core` 与 `npm run build:renderer` 通过；`npm run lint:rules` PASS；office 模块临时脚本生成并读回 pdf/docx/xlsx/pptx（中文 PDF 命中 `C:\WINDOWS\Fonts\simhei.ttf`） | W8/W9/W10 后端与连接器路由/UI 已落；真实飞书/QQ 邮箱/真窗口验收待补 |
| 4（部分） | 2026-12-30 | 新增 github / nexon-guide / skill-creator / pptx / docx / xlsx / pdf 七 个内置技能与路由提示，技能预算下限 3,000→4,800（用户同意提升）；`npx tsx ... --test tests/skills.test.ts tests/skill-controller-wiring.test.ts tests/borrowings-3-phase6.test.ts tests/builtin-skills.test.ts tests/skill-catalog-window.test.ts tests/skill-search.test.ts tests/skill-expand.test.ts` → 53/53 PASS；`docs/architecture.md` 更新连接器/办公/工作模式/MCP v2 事实；`npm run build:core`、`npm run lint:rules` 通过 | W11/W12 已落，余下为终审与真窗口验收 |
| 终审返工 | 2026-12-30 | reviewer（REQUEST_CHANGES）、guard（2 P1）、advisor（5 缺口）三方终审后修复：office/mail 进入 `TOOLS_WITH_A_VERDICT` 与只读判定、mail send 恒问且为 allow-once、审批卡显示收件人与主题；OAuth 换代次防迟到写盘并接入实例级刷新锁；用户/插件 `connector:` 同名条目忽略；`callTool` 复查受管连接器授权；CLI 登录改为流式取授权链接且仅 https；连接器列表未连接默认 `enabled:true` 并轮询至终态；邮件附件路径走 `resolvePath` 与凭据拒绝、停用实例不参与、读取加不可信提示；`read` 接入 office；离线新增 6 条测试。`npx tsx ... --test ...`（15 个文件）→ 142/142 PASS，`npm run build:core`/`build:renderer`/`lint:rules` 通过；未做真实窗口/真实 OAuth/真实 CLI/真实邮箱验收，Gate 仍未通过 | 阻塞项均已修并复跑；T2/T10/T12/T13/T14/T16/T17 与真窗口 Gate 待做 |
