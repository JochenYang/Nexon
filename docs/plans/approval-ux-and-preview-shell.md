# 权限审批体验与预览壳（P0）

- Status: done
- Plan date: 2026-12-25
- Risk: medium

> 状态列是唯一进度源：每个阶段完成后只改对应行的 `[ ] → [x]`，不要用汇总段代替。审批与预览都碰安全边界，实现后必须经 `reviewer` 与 `guard` 独立复核。

## Goal / Why

把两条 P0 做成可交付的完整链路，而不是只加按钮：

1. **审批体验**：审批卡让人一眼看懂「谁在请求什么、对什么对象、会发生什么」；提供一次性、本会话、始终允许、拒绝四种选择；始终允许可撤销、可审计，内容变化后自动失效；权限模式无法生效时明确说明，不静默降级。
2. **预览壳**：文件预览从「能看内容」升级为「能操作预览」；统一头部动作、最近历史、类型清单驱动；HTML 资源隔离与子帧权限继续收紧；所有动作有行为测试。

成功标准：

- 审批卡的标题、对象、影响说明与范围按钮在一个首屏内可读懂；没有密钥或凭据进入卡片。
- 始终允许能在设置页看到并撤销；撤销后下一次调用必须重新询问；重启后始终允许仍有效，会话授权不复活。
- 任何范围授权都不会越过硬拒绝、`terminal` 类拒绝、`plan` 模式、文件夹信任门与审批后复核。
- 预览壳的头部动作、历史、类型切换、HTML 预览的样式/脚本/字体加载在真实窗口里全部可用；越界路径、未信任文件夹、非静态资源仍被拒绝。
- 目标测试、`npm run build:core`、`npm run build:renderer` 与真实桌面窗口复验全部通过。

不改变：

- `tool_policies` 仍是**设置层的工具策略**（`auto / always_ask / always_allow`）；审批授权是**一次动作的授权**，两者分开建模，不互相替代。
- 硬拒绝、`terminal` 类操作、`plan` 模式、文件夹信任、`overlapsHome` 与 SSH 首连确认的现有规则不放宽。
- 预览的签名能力、根目录边界、静态资源白名单与 `sandbox` 底线不放宽；只做补强。

## Scope

- Must-have: A1–A4（审批）与 B1–B5（预览）。
- Out of scope: 首帧占位、Code 工作区、设置页信息架构扩展、多窗口/Quick Entry、MCP/技能/插件等 P1–P2 项。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 把「始终允许」继续塞进 `tool_policies` | 审批是一次动作的授权，带对象、范围、过期与撤销；工具策略是工具级默认。混在一起无法表达对象，也无法在设置页列出和撤回 |
| 授权只放内存 | 重启后静默失效，用户不知道给过什么；设置页没有可撤销入口；也无法审计 |
| 在渲染层拼 HTML 或注入 `<base>` | 渲染层 CSP 会被主页面继承，HTML 预览曾因此丢样式/脚本；文档处理必须在服务端 |
| 预览只用扩展名正则散落在前后端 | 资源类型、沙箱策略与头部动作会再次漂移；应由一份清单驱动 |
| 直接在主线程扫描/重写大 HTML | 会卡住服务；大文件与批量校验应放 worker |
| 为 HTML 重写新增依赖 | 当前约束不新增运行时依赖；先用现有能力集中处理，确需解析器时单独申请 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| A1 | P0 | 审批卡结构化：动作 + 对象 + 影响说明（`describeApproval`） | [x] |
| A2 | P0 | 授权范围、过期与撤销：`approval_grants` 持久化、设置页「已始终允许」列表 | [x] |
| A3 | P0 | 权限模式不可用/降级说明：记录请求模式与实际模式，页面提示原因 | [x] |
| A4 | P0 | 计划审批与工具审批分离：批准计划不生成任何工具授权 | [x] |
| B1 | P0 | 预览壳头部与动作：刷新、浏览器打开、复制路径、下载、全屏、Ask Nexon 预填 | [x] |
| B2 | P0 | 预览历史：同一面板内的前进/后退与最近文件 | [x] |
| B3 | P0 | 预览类型清单：服务端返回 `PreviewDescriptor`，渲染层与资源路由共用 | [x] |
| B4 | P0 | HTML 资源处理收敛：base/CSP/资源判定集中到 `preview-types.ts`（不建 worker，路由上限 200KB） | [x] |
| B5 | P0 | 子帧能力收紧与安全回归：`Permissions-Policy`、`sandbox`、`allow`、POS 头与越界测试 | [x] |

---

## A1 审批卡结构化

- 现状：`ToolApproval` 的默认标题是「允许执行这条命令？ / Allow this command?」，工具行只显示命令或工具名；`approval_request` 带 `description`、`reason`、`preview`，computer 额外带 `app`；`write/edit` 已有前后对比预览。
- 改法：
  - 新增纯函数 `describeApproval({ tool, args, command, cwd, reason, app })`，返回：
    - `action`: `read | write | edit | delete | execute | network | desktop | mcp | schedule | team`
    - `target`: `{ kind: "path" | "url" | "app" | "name" | "command", label }`（不展开敏感内容）
    - `capabilities`: `("read-only" | "writes-files" | "runs-commands" | "network" | "controls-app" | "changes-team" | "writes-schedule")[]`
    - `summary`: 一句可读动作句，例如「读取文件」「写入文件」「执行命令」「访问网络」「操作桌面应用」「调用 MCP 工具」。
  - `approval_request` 增加 `action`、`target`、`capabilities`、`summary`；`approvalForPage` 保持安全投影（不把密钥、完整环境变量、未脱敏命令送进新增字段）。
  - `ApprovalRow` 用 `summary + target` 作标题，命令/参数留在工具行；渲染 `capabilities` 为「影响说明」行（只读、写入文件、执行命令、访问网络、操作应用、变更团队等），沿用中文六语言词条。
  - 保留现有 `preview`（write/edit 前后对比）、`redacted` 计数、`stale` 文案、`app` 名称与路径、`terminal` 拒绝态。
- 测试：
  - 新增 `tests/approval-description.test.ts`：每类工具映射到正确的 action/capabilities；路径目标取绝对路径/工作区相对路径的稳定形式；命令目标不包含脱敏后的密钥片段。
  - `tests/approval-preview.test.ts` 补 `action/target/capabilities` 的投影断言。
- 验收：审批卡第一屏即可回答「做什么、对谁做、有什么影响」；展开详情只是补充，不再是理解题目的前提；无密钥泄漏。

## A2 授权范围、过期与撤销

- 现状：
  - 普通工具审批只有「允许本次 / 拒绝」；允许后由内存 `ApprovalLedger` 按内容指纹记一次会话内复用（`src/policy.ts`）。
  - computer 批处理有 `session_scope` 的「本会话内允许」，按应用指纹保存在会话内存；`computerGrants()` 只在会话内查看/清除。
  - `tool_policies` 中的 `always_allow` 是持久设置，按工具名生效，不带对象与过期。
- 改法：
  - 审批范围统一为四种：
    1. `once`：只允许这一次；
    2. `session`：本会话内有效（上限 24 小时，随会话结束失效）；
    3. `always`：跨会话有效，可在「设置 → 工具 → 已始终允许」查看和撤销；
    4. `deny`：拒绝。
  - 新增持久化存储 `approval_grants`（放在设置文件顶层，或独立的 `grants.json`；二选一在实现前按设置 schema 的原子写/迁移方式定）。字段：
    `id`（随机）、`tool`、`action`、`target`（路径/应用指纹/命令模式）、`scope`（`session | always`）、`createdAt`、`expiresAt`（可空）、`sessionId`（仅 session）、`source`。**禁止**存 API key、环境变量值、命令全文中的凭据。
  - 新增纯函数 `parseApprovalGrants(value)`、`grantMatches(grant, request, cwd)`、`pruneApprovalGrants(grants, now)`；沿用 `approvalKey` / `approvalScope` / `rememberableReason` 的内容指纹规则。
  - 哪些操作不提供 `session/always`：
    - `terminal` 类拒绝、`plan` 模式、硬拒绝；
    - `approvalScope` 返回 `unresolvable` 的目标（shell 展开、UNC、Git Bash 根路径等）；
    - `rememberableReason` 为假的网络请求、广泛读取；
    - 团队变更工具（`start_team` / `create_workers` / `interrupt_worker` / `team_control` / `task_*` / `space_*`）只允许 `once`；
    - `computer` 沿用现有应用指纹策略，统一走 grants，不再单独维护一套内存结构。
  - 判定顺序保持严格：
    `硬拒绝 > 文件夹信任/overlapsHome/SSH 首连 > terminal > plan > 规则 > always_ask 工具策略 > 有效授权 > 工具策略 always_allow > 模式`。
    即：`always_ask` 仍能压过旧的 `always` 授权；授权只回答「需要确认」的 ask，不回答 deny。
  - 审批后复核（`recheckAfterApproval`）通过后才写入授权；授权命中前仍要重新校验内容指纹，内容变化时拒绝复用并标 `stale`。
  - 设置页「已始终允许」卡片：列 `工具 / 动作 / 对象 / 创建时间 / 过期时间`，单条撤销与全部撤销；撤销立即生效，下一次调用重新询问。会话授权单独显示并随会话结束消失。
  - 现有 `tool_policies` 的 `always_allow` 保留，但在工具页加一行说明它是工具级默认；`approval_grants` 与 `tool_policies` 在设置页分开展示。
- 测试：
  - 新增 `tests/approval-grants.test.ts`：解析拒绝非法 scope/未知字段；过期清理；撤销后不再匹配；`session` 不跨会话；`always` 重启后仍匹配；不保存敏感值。
  - 新增 `tests/approval-scope-flow.test.ts`：confirm 模式下 once / session / always / deny 四条路径；内容变化后 stale；`always_ask` 压过 always grant；terminal/plan/unresolvable/团队工具不出现范围按钮；审批后复核失败不落授权。
  - 扩展 `tests/computer-app-auth.test.ts` 与 `tests/approval-reuse.test.ts`，确认统一到 grants 后行为不退化。
- 验收：四种范围可选且语义一致；设置页可查看、可撤销；重启后仅在预期范围内复用；任何硬规则都不被授权覆盖。

## A3 权限模式不可用与降级说明

- 现状：会话模式是 `plan | confirm | autonomous | full`；切换或启动时直接写入；没有「请求了某个模式但实际生效的是另一个」的记录与提示。
- 改法：
  - 会话状态增加 `requested_mode` 与 `effective_mode`（或 `mode_notice`），只在二者不同时写入。
  - 以下情况明确返回原因而不是静默降级：无效模式、文件夹未信任、`overlapsHome`、SSH 首连未确认、团队/子会话的模式上限、管理员/策略限制。
  - 发出稳定事件 `mode_notice`（含 `requested`、`effective`、`reason`）；会话区顶部显示一条可关闭的提示，例如「当前文件夹未信任，已使用确认模式」。
  - 权限选择器在模式不可用时置灰并显示原因；不把不可用模式显示为已选中。
- 测试：新增 `tests/mode-notice.test.ts`：无效模式、未信任文件夹、团队上限各返回正确 requested/effective/reason；合法切换不产生 notice。
- 验收：用户请求的模式无法生效时，界面与会话记录都能看到原因与实际模式；不存在无声切换。

## A4 计划审批与工具审批分离

- 现状：`plan-card` 有批准/修改/关闭，批准后有不可变快照；工具审批走 `ToolApproval`；两者共用「批准」一词。
- 改法：
  - 计划卡批准只表示「同意按这个计划进入下一阶段」，不写入 `approval_grants`、不改变 `tool_policies`、不回答任何待定的工具审批。
  - 批准后的后续工具调用仍按当前权限模式逐次判定；在 confirm 模式下仍会弹工具审批卡。
  - 事件与文案分开：计划卡用「批准计划 / Approve plan」，工具卡用「允许本次 / Allow once」等；会话事件里计划决定带 `plan_decision` 标识，便于回溯。
  - 计划卡批准后已有的不可变快照逻辑保持；不新增授权存储。
- 测试：扩展 `tests/borrowings-3-phase4-c9.test.ts` 或新增 `tests/plan-approval-separation.test.ts`：批准计划后 `approval_grants` 为空；下一次写工具仍触发审批；计划决定不改变工具策略。
- 验收：两种批准在界面、事件与存储三处都不混淆。

---

## B1 预览壳头部与动作

- 现状：`FilePreview` 头部有返回、文件名、Code/Preview 切换、打开方式菜单与下载；HTML/SVG 用 iframe，PDF 用 iframe，图片/媒体/表格/Markdown/代码各自渲染。没有刷新、在浏览器打开、复制路径、全屏、Ask Nexon。
- 改法：
  - 抽出 `PreviewShell`（头部 + 内容 + 状态条），仍放在 `desktop/renderer/src/panels/files-panel.tsx` 的预览分支，不新建面板。
  - 头部动作（顺序固定，图标用 beUI/现有 lucide 图标 + Tooltip）：
    - 返回列表；
    - 文件名 + 类型徽标；
    - Code / 预览切换（仅可预览类型）；
    - 刷新（重新请求 `api.file`，清掉该路径缓存；加载时保留旧内容并显示细进度条，避免闪空）；
    - 在浏览器打开（`openFileWithOpener(cwd, path, "system")`，失败时在头部下方显示 `openFailure`，沿用现有错误位置）；
    - 复制路径；
    - 下载；
    - 全屏/退出全屏（面板内铺满或独立全屏层，不改变会话布局）；
    - Ask Nexon：把 `cwd`、`path`、当前视图与选中文本（若有）作为上下文预填到输入框，**不自动发送**。
  - 头部下方保留现有打开方式菜单与 file opener 记忆；不新增原生控件，不新增原生 title 提示。
  - 长路径截断保留 tooltip；窄面板下动作收进「更多」菜单，不挤掉文件名。
- 测试：
  - 新增 `tests/preview-shell.test.ts`（或扩展现有面板测试）：刷新清缓存、复制路径文本、Ask Nexon 预填参数、全屏切换、打开失败提示保留；无原生控件与 title。
  - 真实窗口复验：宽/窄面板、空文件、加载失败、长路径、深色/浅色主题。
- 验收：不离开预览就能刷新、外部打开、复制路径、下载、全屏、把问题带回输入框；返回列表后状态不丢。

## B2 预览历史

- 现状：预览只能返回列表后重新点文件；没有前进/后退，也没有最近文件。
- 改法：
  - `FilesPanel` 维护每个 `cwd` 的预览历史栈（最多 20 条，内存即可；sessionStorage 可选），记录 `path` 与滚动位置。
  - 头部显示前进/后退（仅在有历史时可用）；返回列表不清空历史；再次点同一文件不重复入栈。
  - 历史项只存路径，不存文件内容；路径失效时提示「文件已不存在」并允许从历史移除。
- 测试：新建 `tests/preview-history.test.ts`：前进/后退、去重、上限裁剪、切换 `cwd` 隔离。
- 验收：连续查看多个文件后可前进/后退，返回列表后仍能回到上次预览。

## B3 预览类型清单

- 现状：扩展名判断散在 `src/server.ts` 的 `PREVIEW_ASSET` / `PREVIEW_DOCUMENT` 与 `files-panel.tsx` 的正则里；服务端与渲染层可能漂移。
- 改法：
  - 新增 `src/preview-types.ts`（服务端单一来源）：
    - `PreviewKind`：`text | markdown | table | json | image | svg | html | pdf | audio | video | binary`
    - 每类：允许扩展名、最大读取字节、是否可切换 code/preview、可用动作（`open-browser` / `download` / `fullscreen` / `ask`）、资源类型（HTML 允许的静态资源）、iframe 策略（`sandbox` / `allow` / `referrerpolicy`）。
    - `PREVIEW_ASSET` 从清单派生，不再单独维护。
  - `GET /api/workbench/file` 的响应增加 `preview: { renderer, actions, sandbox? }`；渲染层按 `preview.renderer` 分支渲染，不直接写正则；旧字段保持兼容。
  - `FilePreview` 的类型徽标、切换按钮、头部动作由 `preview.actions` 决定；未知类型回退到二进制/下载。
- 测试：新增 `tests/preview-types.test.ts`：每类扩展名映射唯一；HTML/ SVG / PDF / Markdown / CSV 的 renderer 与 actions 正确；`PREVIEW_ASSET` 与清单一致；新增扩展名只改一处。
- 验收：前后端对同一文件的类型、可用动作与资源白名单判断完全一致；新增类型不需要改两处。

## B4 HTML 资源处理收敛

- 现状：HTML 预览由服务端 `file-preview` 注入 `<base>` 并生成 CSP；资源路由 `file-dir/<dir>/<exp>.<sig>/<rel>` 已校验能力、目录边界与静态扩展名；`file-preview-assets.test.ts` 已覆盖 CSS/JS/字体与越界。
- 改法（实现口径）：
  - `preview-types.ts` 成为唯一来源：`PREVIEW_ASSET` 资源白名单、`previewDescriptor`（renderer + 头部动作 + frame 属性）、`previewDocumentCsp`、`injectPreviewBase`；`server.ts` 只做路由接线与能力签名。
  - 不新增 HTML parser 或 worker：HTML 路由本来就有 1 MB 上限且文本截断到 200 KB，为一次正则替换起 worker 的开销大于收益；大文件 worker 留作后续真正需要解析时再引入（本轮审查已指出并移除）。
  - 资源判定仍是静态扩展名白名单，新增 `.svg` 归入文本/预览 SVG 分支（可看源码并保持 `sandbox=””`），仍拒绝 html/json/txt/wasm/docx 等；目录段与扩展名校验 fail-closed。
  - 保留 `no-store`、`nosniff`、`Referrer-Policy: no-referrer`、`sandbox; default-src 'none'`；HTML 文档响应加 `Permissions-Policy` 与 `CORP: same-origin`，资源响应 `CORP: cross-origin`（沙箱帧 opaque origin 也能加载，能力签名已在 URL 中）。
- 测试：`tests/file-preview-assets.test.ts` 已覆盖 CSS/JS/字体/越界/未信任/资源类型与安全头；`tests/preview-types.test.ts` 覆盖描述符、CSP、allowlist 与 base 注入。
- 验收：HTML 预览的样式、脚本、字体、图片在真实窗口里生效；任何越界与非静态资源仍被拒绝；主线程不被大 HTML 卡住。

## B5 子帧能力收紧与安全回归

- 现状：HTML iframe 使用 `sandbox="allow-scripts"`，SVG 使用 `sandbox=""`；PDF 直接 iframe；HTML CSP 已有 `default-src 'none'` 与资源白名单；缺少显式的 `Permissions-Policy`/`allow` 约束与统一审计。
- 改法：
  - `file-preview` 响应增加 `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()` 与 `Cross-Origin-Resource-Policy: same-origin`（若与现有 PDF/媒体读取兼容，实施前核对）。
  - HTML iframe 增加 `referrerPolicy="no-referrer"` 与 `allow=""`（或最小特性集），保持 `sandbox="allow-scripts"`，**不得**加 `allow-same-origin`、`allow-popups`、`allow-forms`、`allow-top-navigation`。
  - SVG 保持 `sandbox=""`；PDF 预览核对是否需要 `sandbox`/`referrerPolicy`，若 PDF 查看器需要脚本则只允许最小集并在测试中固定；Markdown 不执行内嵌 HTML（沿用现有清洗）。
  - HTML 内链接点击默认在预览帧内被拦截或保持无导航；不把 `allow-top-navigation` 放开。
- 测试：
  - `tests/file-preview-assets.test.ts` 断言 `Permissions-Policy`、`Cross-Origin-Resource-Policy`、iframe 属性（用源码/组件测试）；
  - 新增/扩展安全回归：`sandbox` 不含 `allow-same-origin/allow-popups/allow-forms/allow-top-navigation`；HTML 页加载外域资源被 CSP 拒绝；SVG 脚本不执行。
- 验收：预览子帧不能读宿主页面、不能弹窗/提交表单/跳转顶层、不能拿摄像头/麦克风/定位；所有头在真实响应中可见。

---

## 验证与验收

实现完成后按代价从低到高执行；子任务只跑定向测试与 `tsc`，全量由主会话执行。

1. `npm run build:core`（改 `src/`）与 `npm run build:renderer`（改渲染层）。
2. 定向测试：
   - 审批：`tests/approval-description.test.ts`、`tests/approval-grants.test.ts`、`tests/approval-scope-flow.test.ts`、`tests/approval-reuse.test.ts`、`tests/approval-fingerprint.test.ts`、`tests/approval-preview.test.ts`、`tests/computer-app-auth.test.ts`、`tests/tool-policy-scope.test.ts`、`tests/mode-notice.test.ts`、`tests/plan-approval-separation.test.ts`。
   - 预览：`tests/preview-types.test.ts`、`tests/preview-history.test.ts`、`tests/preview-shell.test.ts`、`tests/file-preview-assets.test.ts`、`tests/file-routes.test.ts`、`tests/panel-strings.test.ts`。
3. 全量测试：主会话执行 `npm test`，确认无新增失败。
4. 真实窗口复验：
   - confirm 模式下触发写文件/执行命令/网络/桌面应用/MCP 审批；分别点「允许本次 / 本会话内允许 / 始终允许 / 拒绝」；撤销「始终允许」后再触发；重启桌面端确认 always 仍有效、session 不复活；内容变化确认 stale。
   - 计划卡批准后下一次写工具仍弹审批。
   - 预览壳：宽/窄面板、深色/浅色、刷新、复制路径、浏览器打开、下载、全屏、Ask Nexon 预填、历史前进/后退；HTML 预览的 CSS/JS/字体/图片生效。
   - 六语言文案无缺失；空态/加载态/错误态正常。
5. 独立审查：`reviewer`（正确性、边界、可维护性）+ `guard`（授权持久化、密钥泄漏、预览沙箱与路径边界）各一轮，确认无未关闭 finding。

## 实现记录（2026-12-25）

- 已落地：`src/approval-description.ts`（动作/对象/能力与脱敏摘要）、`src/approval-grants.ts`（`approval-grants.json`、文件锁、会话/常驻范围、过期与撤销）、`src/preview-types.ts`（单一预览描述、资源白名单、CSP、base 注入、导航拦截脚本）、`desktop/renderer/src/lib/preview-history.ts`、`ApprovalGrantsCard`（设置 → 工具，含常驻与会话授权查看/撤销）、`ApprovalRow` 范围按钮与能力文案、预览壳刷新/复制路径/全屏/Ask Nexon/历史、`mode_notice` 与 `requested_mode`（信任后生效）。
- 关键实现口径：常驻/会话授权的指纹在获批工具 `tool_end` 之后采样，仅对成功结束的工具提交，并在一张授权回答后续调用后刷新；`allow-once` 只回答当次调用，不写授权或 ledger；`write`/`edit` 授权键哈希完整参数，替换文本变化即重新询问；`ssh_*`/`code`/`schedule`/`computer`/团队/网络/设置不提供范围授权；SVG 归入文本预览（可看源码、`sandbox=""`）；CSS/JS/字体/图片资源 `CORP: cross-origin`，HTML 文档 `CORP: same-origin`；预览头部下载与外部打开按 descriptor 动作门控；HTML/SVG 超过 200KB 显示截断提示；HTML 文档注入链接/表单导航拦截，PDF/媒体 inline 响应带 `Permissions-Policy` 与 `Referrer-Policy`；不建预览 worker（路由 1MB/文本 200KB 上限下收益为负）。
- 验证（2026-12-25）：`npm run build:core` exit 0、`npm run build:renderer` exit 0、`npm test -- --test-force-exit` 2481 tests / 2471 pass / 0 fail / 10 skipped；真实 Electron 窗口探针验证了审批卡「允许一次 / 本会话内允许 / 始终允许 / 拒绝」、`approval-grants.json` 落盘、设置页「始终允许」列表与撤销按钮、预览壳头部动作、历史前进/后退、Ask Nexon 预填（带路径与 cwd）、复制路径提示与 HTML 预览 iframe 的 `sandbox/allow/referrerpolicy`。
- 审查：`reviewer` 与 `guard` 第一轮发现并已修复：授权身份曾随写入内容变化导致常驻写授权自失效（改为在工具结束后采样/刷新指纹）、`mode` 在未信任文件夹下曾持久化并显示为已生效（改为 `requested_mode`，信任后应用）、`approvalForPage` 丢 `false` 布尔（改为始终输出）、资源 `CORP` 与沙箱 opaque origin 冲突（改为 `cross-origin`）、预览 worker 过度设计（移除）、SVG 预览死分支（归入文本预览）。第二轮发现并已修复：`write`/`edit` 常驻授权改为完整参数指纹、`allow-once` 去掉静默复用、`flushApprovalGrants` 按工具名与成功结果提交（`shell` 路径同步调用并清理中断的 pending）、单条撤销响应脱敏与稳定错误码、会话授权 API/设置页查看与撤销、常驻授权覆盖同键会话授权、预览动作门控与 HTML 截断提示、HTML 导航拦截与 PDF/媒体 inline 头。
- 未完成项：无。

## Risks / 后续

- **持久化授权是新的安全面**：必须 fail-closed（损坏/未知字段拒绝读取并提示），不存敏感值，写入原子化；撤销即删；`always_ask` 与硬拒绝优先级不可被绕过。
- **预览 CSP/沙箱改动可能影响 PDF/媒体**：每类 frame 单独验证，不以放宽 CSP 换功能。
- **i18n**：新增文案一次补齐六语言；`settings-strings.test.ts` / `panel-strings.test.ts` 必须覆盖。
- 不在本轮：跨设备同步授权、按项目/组织的复杂权限策略、预览评论与协作、Web Worker 以外的独立进程隔离。
