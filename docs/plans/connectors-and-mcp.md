# 连接器与 MCP 体验升级（诊断、工具治理与 Gmail）

- Status: done
- Plan date: 2027-01-02
- Risk: medium（连接器/MCP 诊断与工具配置面；不改变凭据存储与信任边界，但涉及设置页、HTTP API 与 MCP 运行状态）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why

把 Nexon 的本地连接器与 MCP 从“配置后能跑”提升为“可诊断、可恢复、可按工具收窄”，并补齐 Gmail/Outlook 邮件连接器。成功标准：普通用户不看日志就能知道某个连接为什么不可用、下一步点哪里；连接建立后能看到并管理模型可调用的工具；凭据与项目信任边界保持不放宽。

## Scope

- Must-have（P0）：
  - 连接器与 MCP 结构化故障分类、恢复动作和状态呈现；mcp-oauth 只有注册表 ready 才显示已连接，未就绪显示启动中/失败原因；未连接目录条目不冒充故障。
  - 新增 Gmail、Outlook 邮件连接器（IMAP/SMTP、六语言名称/描述/提示、校验与映射）。
  - MCP 配置来源（user/project/plugin/connector）与可操作错误（文件、服务器、字段、可靠行列号，绝不回显凭据）。
- Must-have（P1）：
  - 连接器卡片与 MCP 服务器行可展开查看工具、计数与已启用状态；复用 `disabled_tools` 与 `tool_policies`；修复保存禁用集合时丢失未展示工具记录。
  - 对话内连接器授权/停用/不可用失败提供稳定错误类别与设置页恢复提示，不自动重放原调用。
- Must-have（P2）：
  - MCP `enabledTools` 正向白名单（空数组=全部关闭，未列出的新增工具默认关闭，只收窄不授权）。
  - 单服务器重试（MCP 重新连接指定服务器，不影响其他服务；连接器刷新复用）。
  - 用户级 MCP `headers` 支持 `$VAR` 引用（项目级含 `$` 的 env/headers 阻断），配置文件读取拒绝符号链接并复查读取结果。
- Out of scope：团队/云端服务账号与共享连接器；Cloud Agent；Slack App 管理；浏览器 Cookie/历史导入；VSCode 扩展宿主；远程 MCP（SSH/WSL/Tailscale）执行编排；命令沙箱。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 新增第二套 MCP allowlist/审批系统 | Nexon 已有 `disabled_tools`、`tool_policies`、权限门与审批；重复建设会分裂安全边界 |
| 通配自动放行（`*:*` / Run Everything） | 会扩大新工具默认执行权限，与现有最小权限冲突 |
| 连接器/MCP 诊断直接展示原始异常或解析器原文 | 可能带出 env/header/token 片段，破坏已有脱敏约束 |
| 对话内失败自动重试原工具调用 | 写操作/发信可能已在外端成功，自动重放可能重复副作用 |
| 远程 MCP 不可达自动回退本机 | 同一命令可能操作不同机器上的不同数据与凭据 |
| 新增运行时依赖 | 当前需求用现有 Node/Electron/beUI 即可完成 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 连接器/MCP 状态诊断与恢复：`ConnectorRow` 增加结构化诊断（kind/action/message）；修正 mcp-oauth 状态机（授权有令牌但注册表未 ready → starting，failed → 错误分类，ready → connected+工具数）；custom/mail/cli 状态同样带诊断与主操作；`refresh` 对 mcp-oauth/custom 触发单服务器重试；连接器页把需处理的已配置条目置前，未连接目录条目保持可选展示 | [x] |
| W2 | P0 | Gmail、Outlook 邮件连接器：`MailPresetId` 与预设、catalog 条目、`mailPresetOf`、validation、SMTP STARTTLS（Outlook 587）、连接器页专用提示；六语言名称/描述/提示与搜索条目同步 | [x] |
| W3 | P0 | MCP 配置来源与错误定位：`McpServerConfig`/`McpServerStatus` 增加来源类别（user/project/plugin/connector）；配置解析错误补充安全的位置/字段信息（不进原文、不泄露凭据）；MCP 页显示来源与可编辑范围、错误定位 | [x] |
| W4 | P1 | 连接器/MCP 工具治理：MCP 状态/连接器行提供按服务器的工具明细（原始名/限定名/描述/禁用状态/策略）；无会话 MCP 载荷也返回工具；连接器卡片与 MCP 行可展开查看；复用 `disabled_tools`/`tool_policies`；修复开关保存时从完整已保存集合增删、保留离线/未展示工具记录 | [x] |
| W5 | P1 | 对话内连接器故障引导：`mcp.ts` 失败分类带稳定错误种类与连接器/服务器标识；授权过期、已停用、服务未就绪的 tool 结果显示对应设置页恢复提示；不改变审批/不自动重试；补充负向测试确保敏感信息不出现 | [x] |
| W6 | P2 | `enabledTools` 正向白名单：mcp.json 解析/校验/保存/页面 masked config 保留；仅暴露白名单内工具（`[]` 暴露 0 个，新增工具默认不暴露）；直接调用未列出工具拒绝；不作为审批放行依据 | [x] |
| W7 | P2 | 单服务器重试：`McpRegistry` 支持按服务器重新连接并刷新限定名与工具表；HTTP 路由（会话/无会话）与连接器 refresh 复用；重试期间状态 starting，失败保留错误，不影响其他服务器 | [x] |
| W8 | P2 | 凭据引用与配置读取加固：用户级 MCP `headers` 支持 `$VAR`（项目级含 `$` 的 env/headers 阻断并说明原因）；配置读取拒绝符号链接/非普通文件、按实际打开文件复查大小；headers 中引用缺失变量给出可读错误 | [x] |

类目：P0 不做就走不通 · P1 静默失败或数据风险 · P2 清理与一致性 · OPT 可选（不做要写明理由）。

状态流转（就地更新，不得跳级）：
- `[ ]` 待办 → `[~]` 已改未审 → `[x]` 审查通过
- `[?]` 审查不通过，已回退或待重做；`[–]` 本轮不做（写明理由）；`[!]` 待用户决定，阻塞当前阶段直到裁决后转 `[x]` / `[?]` / `[–]`

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 诊断、目录与来源 | W1, W2, W3 | 条目全 `[x]`，T1–T5 PASS，无阻塞审查 |
| 2 工具治理与对话引导 | W4, W5 | 条目全 `[x]`，T6–T8 PASS，无阻塞审查 |
| 3 P2 收尾 | W6, W7, W8 | 条目全 `[x]`，T9–T12 PASS，全量测试通过 |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| 连接器状态推导与诊断字段 | modified | `src/connectors/service.ts`、`src/connectors/catalog.ts` |
| 连接器设置页状态分组、恢复动作、工具展开、Gmail/Outlook 提示 | modified | `desktop/renderer/src/settings/pages/connectors.tsx`、`settings/strings.ts`、`settings/entries.ts`、`api.ts` |
| 邮件预设与校验 | modified | `src/mail/presets.ts`、`src/mail/validation.ts`、`src/mail/smtp.ts` |
| MCP 配置解析、来源、错误位置、enabledTools、headers $VAR、符号链接加固 | modified | `src/mcp.ts` |
| MCP 注册表单服务器重试与工具明细 | added | `src/mcp.ts`、`src/server.ts` |
| MCP 设置页工具分组、来源/错误显示与重试 | modified | `desktop/renderer/src/settings/pages/tools.tsx`、`api.ts`、`settings/strings.ts` |
| 对话内连接器失败提示 | modified | `src/mcp.ts`、`src/agent.ts`（仅错误结果文本/结构，不改重试） |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| T1 (W1) | 连接器诊断状态机 | 无实例、仅有令牌未 ready、ready、failed(auth/network)、disabled、custom、mail | 未连接不报故障；仅有令牌显示 starting；ready 才 connected 且有工具数；错误带类别与恢复动作；禁用不报故障 | `tests/connectors-mcp-diagnostics.test.ts` | PASS |
| T2 (W1/W4) | 连接器页展示与工具管理 | 模拟需处理/未配置/已连接/禁用行；展开工具并切换禁用/策略；服务离线时改其他工具 | 异常已配置行置前；未配置目录不被标故障；工具列表与计数正确；保存 disabled_tools 时保留未展示工具 | `tests/connectors-mcp-diagnostics.test.ts` + renderer 静态/组件断言 | PASS |
| T3 (W2) | Gmail/Outlook 连接器 | catalog 与预设映射、validation（地址/授权码/preset）、SMTP 参数、mail 连接测试（脚本化） | 条目出现且六语言完整；gmail/outlook 映射到正确 IMAP/SMTP；outlook 587 使用 STARTTLS；旧 qq/foxmail/163 不变 | `tests/connectors-mcp-diagnostics.test.ts` + `tests/settings-*.test.ts` | PASS |
| T4 (W3) | MCP 来源与错误定位 | 用户/项目/插件/托管连接器配置；损坏 JSON、字段类型错误、项目 env/header $ 引用 | 来源类别正确且可编辑范围正确；错误给出文件/服务器/字段与安全位置；不出现 env/token 原文 | `tests/connectors-mcp-diagnostics.test.ts` + `tests/mcp*.test.ts` | PASS |
| T5 (W3) | MCP 无会话载荷 | 无会话读取 MCP 页 | 显示来源、状态与工具管理所需数据，不伪造已就绪 | `tests/mcp-api.test.ts` 扩展 + 新测试 | PASS |
| T6 (W4) | 工具开关与策略 | 关闭工具后直接调用、tool_search 加载后关闭、离线/其它分组修改、always_allow 并存 | 禁用立即/下一轮生效；调用被拒；未展示工具禁用不丢失；策略不扩大权限 | `tests/connectors-mcp-diagnostics.test.ts` + 既有工具策略测试 | PASS |
| T7 (W4) | 连接器/MCP 工具展开数据 | mcp-oauth/custom ready、MCP ready、无会话 | 分组工具、限定名、禁用状态与总数一致；不可用不显示假工具 | `tests/connectors-mcp-diagnostics.test.ts` + `tests/mcp-api.test.ts` | PASS |
| T8 (W5) | 对话失败引导与脱敏 | 断开/禁用连接器后调用工具；伪造 server 返回含 token 的错误 | 结果含稳定失败类别与设置页提示；不自动重试；响应/日志不含 token | `tests/connectors-mcp-diagnostics.test.ts` + `tests/mcp.test.ts` | PASS |
| T9 (W6) | enabledTools 白名单 | `enabledTools: []`、指定子集、服务新增工具、直接调用未列出工具 | 只暴露白名单工具；空数组=0；新增工具默认关闭；不变成审批放行 | `tests/connectors-mcp-diagnostics.test.ts` | PASS |
| T10 (W7) | 单服务器重试 | 两个本地 MCP 服务，其中一个重启失败后重试 | 只重连目标服务器；其他连接不受影响；限定名/工具表一致；重试后恢复或保留错误 | `tests/connectors-mcp-diagnostics.test.ts` | PASS |
| T11 (W8) | headers $VAR 与配置加固 | 用户级 headers `$TOKEN`、缺失变量、项目级 headers `$TOKEN`、符号链接配置 | 用户级解析、缺失变量报可读错误；项目级阻断；符号链接/非普通文件被拒 | `tests/connectors-mcp-diagnostics.test.ts` + `tests/trust-mcp.test.ts` | PASS |
| T12 (All) | 构建、lint、回归与全量 | 定向 + 全量 + build + lint | 定向/新用例全过，旧兼容测试不削弱，双端构建与全量通过 | Verification commands | PASS |

## Verification commands

- `npx tsc --noEmit -p tsconfig.json`
- `npm run build:core`
- `npm run build:renderer`
- `npm run lint:rules`
- `node --import tsx --import ./tests/fixtures/loopback-port.ts --import ./tests/fixtures/test-isolation.ts --test --test-force-exit --test-concurrency=3 tests/connectors-mcp-diagnostics.test.ts tests/mcp.test.ts tests/mcp-api.test.ts tests/mcp-v2.test.ts tests/trust-mcp.test.ts tests/connectors*.test.ts tests/settings-entries.test.ts tests/settings-strings.test.ts tests/i18n.test.ts`
- 全量测试由主会话执行

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| `tests/connectors-mcp-diagnostics.test.ts` | 本次新增验收测试；实现阶段不得改断言 |
| 既有 `tests/mcp*.test.ts`、`tests/trust-mcp.test.ts`、`tests/connectors*.test.ts` | 兼容契约；可新增用例，不得削弱现有断言 |

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 远程 MCP（SSH/WSL/Tailscale）执行目标 | 需要设计远程凭据/工作目录隔离与失败语义，且“不可达自动回退本机”有数据风险；现有 SSH 工具可覆盖部分场景 | 有明确远程 MCP 使用需求且安全模型确定后 |
| 团队/云端共享连接器与服务账号 | 与本地单用户定位冲突 | 产品确定多用户/云端方向后 |
| 通配 MCP 自动放行 / Run Everything | 与现有最小权限审批机制重复且扩大默认权限 | 不做 |
| 插件能力预览 | 现有 marketplace 预览已展示 skills/commands/hooks/agents/MCP/runtime 贡献，无需重复；本轮只补连接器目录 | 需要新增扩展类型时 |

## Rollback

- 所有新增字段均为可选，旧 `ConnectorRow`/`McpServerStatus` 消费者在字段缺省时保持原行为；回滚 UI 仅隐藏新展示。
- `enabledTools` 仅在配置显式出现时生效；删掉字段恢复全量工具。`headers` `$VAR` 仅用户级生效；项目级仍安全阻断。
- 单服务器重试只影响目标服务器；失败保留原状态且可整体重启恢复。
- 注意：不要改动 `connectors.json` / `mcp.json` 既有数据格式，不回写凭据；测试使用隔离 home。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|---|---|---|---|
| 1 诊断、目录与来源 | 2027-01-02 | W1–W3 完成；T1–T5 PASS；`tests/connectors-mcp-diagnostics.test.ts` 13 项、`tests/connectors-mcp-ui.test.ts` 4 项、连接器/MCP/设置相关定向 144 项全部通过；reviewer/guard 审查发现项已修复 | 通过 |
| 2 工具治理与对话引导 | 2027-01-02 | W4–W5 完成；T6–T8 PASS；连接器与 MCP 工具明细、基于完整 `disabled_tools` 的开关保存、稳定 `errorKind` 与设置页恢复提示；审查发现项已修复 | 通过 |
| 3 P2 收尾 | 2027-01-02 | W6–W8 完成；T9–T12 PASS；新增 `tests/connectors-mcp-hardening.test.ts` 12 项安全/边界回归；最终全量 3502 项（3492 pass / 0 fail / 10 skipped，exit 0）；`build:core`、`build:renderer`、`lint:rules` 均通过；reviewer APPROVE、guard PASS | 通过 |
