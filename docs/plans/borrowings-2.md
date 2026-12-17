# 借鉴项补全（第二批）

- Status: done
- Plan date: 2026-12-16
- Risk: medium

## Goal / Why

把上一批 Deferred 中剩余的高价值借鉴项落地：审批自动复核、技能搜索与技能声明的 MCP 依赖、Code mode、插件 interface 元数据、每轮 token 预算展示、从其他 agent 导入配置、worktree/add-dir，以及设置“个性化”里的全局 `AGENTS.md`。成功标准：每项有可验证行为与测试/探针；不破坏既有权限与测试。

## Scope

- Must-have: W1–W8（见 Work items）。
- Out of scope: 云任务、appshots（依赖云端分享服务，Nexon 本地优先，无对应后端）；异步压缩（与现有同步折叠共用预算与回滚路径，单独计划评估）。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 云任务/appshots 做假接口 | 没有云端执行或分享后端，空壳会误导用户 |
| 异步压缩在批内硬改 | 上下文生命周期与回滚语义复杂，需单独设计与压测 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P1 | 审批自动复核：设置 `auto_review_approvals`（默认关）；开启且配置审阅模型时，`SessionController.gate` 把 `ask` 交给审阅模型判定：APPROVE 放行、DENY 把原因回给模型、不可用则回退正常询问；设置页审阅卡片增加开关 | [x] |
| W2 | P1 | 技能搜索 + MCP 依赖：新增 `skill_search` 工具按需返回技能说明；技能 frontmatter 可声明 `requires_mcp`（或 `mcp`）服务器列表，使用时检查并提示缺失，可自动启用已配置但停用的服务器 | [x] |
| W3 | P1 | Code mode：新增 `code` 工具，模型写 JavaScript 通过 `tools.*` 调用内置工具（循环/过滤/组合在代码内完成），每次内层调用走正常权限门，代码在受控子进程中运行并有超时与输出上限 | [x] |
| W4 | P2 | 插件 interface 元数据：解析 `plugin.json` 的 `interface`（displayName、shortDescription、description、category、capabilities、defaultPrompt、composerIcon、brandColor、developerName 等）并在插件列表/市场展示；defaultPrompt 可用于一键填入 | [x] |
| W5 | P2 | 每轮 token 预算：会话配置 `token_budget`（模型每轮/每次响应输出预算或会话预算，明确语义），会话状态与设置页展示已用/上限 | [x] |
| W6 | P2 | 从其他 agent 导入：设置的数据页增加导入入口，读取本机常见 agent 配置（MCP 服务器、技能目录、AGENTS.md/规则提示）并让用户选择导入项 | [x] |
| W7 | P2 | worktree 与 add-dir：会话可在受管 git worktree 中运行；可添加额外可写目录（边界策略、文件工具与审批一致） | [x] |
| W8 | P2 | 设置新增“个性化”：创建/编辑全局 `AGENTS.md`（默认在 `~/.nexon/AGENTS.md`），内容直接注入每个会话的 system prompt（最多 2 万字符，超出部分提示按需读取）；项目说明文件仍按路径列出；保存为空则删除文件 | [x] |

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1 | 条目 [x]，对应 Test plan PASS，独立审查无阻塞 |
| 2 | W2, W3 | 条目 [x]，对应 Test plan PASS，独立审查无阻塞 |
| 3 | W4, W5 | 条目 [x]，对应 Test plan PASS，独立审查无阻塞 |
| 4 | W6, W7 | 条目 [x]，对应 Test plan PASS，独立审查无阻塞 |
| 5 | W8 | 条目 [x]，对应 Test plan PASS |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| 审批请求可由审阅模型自动放行或拒绝 | added | `src/review.ts`、`src/agent.ts`、`src/controller.ts`、`src/session.ts`、`src/server.ts`、`desktop/renderer/src/settings/pages/models.tsx` |
| 模型可搜索技能；技能声明的 MCP 依赖会被检查与启用 | added | `src/skills.ts`、`src/agent.ts`、`src/controller.ts`、`src/server.ts` |
| 模型可用 `code` 工具写 JS 组合调用工具 | added | `src/agent.ts`、`src/tools/index.ts`、`src/prompt.ts` |
| 插件 interface 元数据可展示与使用 | added | `src/plugins.ts`、`src/marketplace.ts`、渲染层插件页 |
| 每轮 token 预算设置与展示 | added | `src/agent.ts`、`src/session.ts`、`src/server.ts`、设置页 |
| 导入其他 agent 配置 | added | `src/server.ts`、设置页数据页 |
| 设置“个性化”创建/编辑全局 `AGENTS.md` | added | `src/instructions.ts`、`src/server.ts`、`desktop/renderer/src/settings/pages/personalization.tsx` |
| worktree 与额外可写目录 | added | `src/tools/paths.ts`、`src/policy.ts`、`src/controller.ts`、`src/server.ts` |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 自动复核放行/拒绝/不可用回退，写入内容可见、包装不可闭合 | gate 在 confirm 下收到 ask；审阅模型分别答 APPROVE / DENY / 不可用；write 请求；含 `</approval_request>` 的请求 | 放行不弹审批；拒绝原因回给模型；不可用仍正常询问；write 正文进入复核；标签被转义 | `tests/approval-review.test.ts`（含新增用例） | PASS |
| 2 (W2) | `skill_search` 找到技能并返回正文；声明缺失 MCP 时提示/启用；技能来源限制与门禁 | 工具调用、frontmatter `requires_mcp`、项目技能、gated 调用、无技能会话 | 返回匹配技能；缺失/停用服务器按预期提示或启用；仅用户级技能可自动启用；无技能不提供工具；被拒时返回拒绝 | `tests/skills.test.ts`、`tests/skill-search.test.ts` | PASS |
| 3 (W3) | `code` 工具执行 JS 调用内置工具 | 循环调用 read/grep 等；内层需审批/被禁用/不在工具表；超时/中断；沙箱逃逸探测；超长结果 | 返回代码结果；内层走门禁与工具白/黑名单；超时中止内层调用；无 require/process/fetch/import；输出与内存受控 | `tests/code-tool.test.ts` | PASS |
| 4 (W4) | 插件 interface 元数据被读取与展示 | 含 interface 的 plugin.json；扩展页插件行与默认提示词按钮 | 字段进入插件对象/列表/市场数据；缺省字段兼容；点击默认提示词填入 composer | `tests/plugin-interface.test.ts`、真实窗口探针 | PASS |
| 5 (W5) | token 预算设置保存、状态展示、限制生效 | 设置 token_budget；达到上限；设置页输入与对话徽标 | 校验通过并持久化；状态含预算与已用；达到预算时停止并说明 | `tests/token-budget.test.ts`、真实窗口探针 | PASS |
| 6 (W6) | 导入接口列出并导入其他 agent 配置 | 临时 home 放模拟配置（含密钥 args/URL 路径、技能链接）；导入后检查指令列表 | 只列出存在的项；不泄露密钥；导入写入目标配置且不覆盖无关项；非法/缺失安全处理；导入指令进入会话指令表 | `tests/import-agents.test.ts`、`tests/instructions.test.ts` | PASS |
| 7 (W7) | worktree 会话与额外可写目录边界 | 创建/删除 worktree（含恶意 hooks/filters、脏工作树）；add-dir 读写、凭证 junction、越界路径 | 会话在独立 worktree；仓库 hooks/filters 不执行；干净 worktree 随会话清理、脏的保留；add-dir 内可读写（含别名不绕过凭证检查），外部仍拒绝 | `tests/extra-dirs-worktree.test.ts`、真实窗口探针 | PASS |
| 8 | 回归面 | 全量测试、类型与构建 | 全部通过 | `npx tsc --noEmit -p tsconfig.json` 0、`npx tsc -b desktop/renderer` 0、`npm run build` 0；全量（除 computer.test.ts）1576 项 1570 通过 / 0 失败 / 6 跳过；`tests/computer.test.ts tests/computer-helper.test.ts` 19/19；真实窗口探针 8/8 | PASS |
| 9 (W8) | 个性化页创建/编辑全局 AGENTS.md，内容注入 system prompt | 打开设置 → 个性化；保存文本；清空保存；超长/非字符串提交；真实窗口创建文件并跑一轮对话 | 文件写入 `~/.nexon/AGENTS.md`；内容进入 system prompt（最多 2 万字符）；清空删除文件并即时移出提示；超长/非字符串被拒绝；编辑框默认足够高、无需拖拽 | `tests/personalization.test.ts`、设置页字符串/搜索测试、真实窗口探针 | PASS |

## Verification commands

- `npx tsc --noEmit -p tsconfig.json`
- `npx tsc -b desktop/renderer`
- `npm run build:core`
- 定向测试 + 全量测试（排除 `tests/computer.test.ts` 后单独 `--test-force-exit` 运行）

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 云任务、appshots | 依赖外部云服务/分享服务，本地优先产品无对应后端 | 有云后端时 |
| 异步压缩 | 与同步折叠共用预算与回滚路径，需单独设计与压测 | 单独计划 |

## Rollback

每项独立：设置项默认关闭或保持旧行为（W1 默认关；W2 新工具仅在技能存在时提供；W3 新工具可禁用；W4 字段可选；W5 未设置时不生效；W6 仅新增接口/页面入口；W7 仅显式启用时生效）。无持久化格式破坏。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1 | 2026-12-16 | W1：`tests/approval-review.test.ts`（放行/拒绝/不可用/设置 API/写入内容进复核/包装转义） | PASS（审查后补：write/edit/code 实际参数进入复核、标签转义、code 卡片不携带全文） |
| 2 | 2026-12-16 | W2/W3：`tests/skills.test.ts`、`tests/skill-search.test.ts`、`tests/code-tool.test.ts`；`npx tsc --noEmit -p tsconfig.json` 0 | PASS（审查后补：内层调用检查 disabled_tools/allowedTools、超时中止内层调用、vm 沙箱+权限模型、输出/内存上限、技能来源限制、skill_search 走 gate、无技能不提供工具） |
| 3 | 2026-12-16 | W4/W5：`tests/plugin-interface.test.ts`、`tests/token-budget.test.ts`、`tests/settings-*.test.ts`；渲染层 `npx tsc -b desktop/renderer` 0、`npm run build:renderer` 0 | PASS（真实窗口探针补：保存预算后徽标即时刷新） |
| 4 | 2026-12-16 | W6/W7：`tests/import-agents.test.ts`、`tests/instructions.test.ts`、`tests/extra-dirs-worktree.test.ts`；独立审查 + 安全审查见 `.devflow/borrowings-2/review-round1.md`；全量 1573/1567 通过 0 失败 6 跳过，computer 19/19，真实窗口探针 5/5 | PASS（审查后补：指令路径统一到 Nexon home、导入脱敏/限流、worktree 隔离 git hooks/filters 并清理、绝对路径保留词法与凭证 junction 检查、项目技能不自启用户 MCP） |
| 5 | 2026-12-16 | W8：`tests/personalization.test.ts`；`npx tsc --noEmit -p tsconfig.json` 0、`npx tsc -b desktop/renderer` 0；真实窗口探针 8/8（含编辑框高度与全局 AGENTS.md 注入 system prompt） | PASS（新增设置页“个性化”，全局 AGENTS.md 可创建/编辑/清空并直接注入 system prompt；子智能体“附加说明”文案改为“角色定义”，继承项目说明改为运行时提示） |
| 6 | 2026-12-17 | 审计跟进：`tests/import-agents.test.ts`、`tests/personalization.test.ts`、`tests/settings-strings.test.ts`、真实窗口 `.devflow/tmp/diff-import-probe.cjs` 4/4；独立审查两轮（reviewer APPROVE_WITH_COMMENTS、guard PASS，见 `.devflow/agent-harness-consolidation/review-round3.md`）；全量核心 1611 项 1605 通过 / 0 失败 / 6 跳过；computer 15/15 | PASS（导入后开放会话刷新；指令导入锁内读改写、CRLF 去重、不可读/超限文件拒绝覆盖；全局 AGENTS.md 拒绝符号链接与有界读取、超限不可保存且页面提示；隐藏 JSON 单文件配置发现与扫描预算；导入卡片本地化类型与跳过原因；个性化说明文案修正） |
