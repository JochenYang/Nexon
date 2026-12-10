# 会话 ID 与跨会话读取

- Status: active
- Plan date: 2026-12-09
- Risk: medium

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
每个会话有一个能复制的 ID。把这个 ID 贴进另一个会话，模型就能读那个会话的上下文（有界、脱敏、只读）接着开发；助手本来就能读。用户不用再把上一段对话复制粘贴过来。

## Scope
- Must-have: 会话菜单里「复制会话 ID」；普通会话也提供 `session_search`，但必须带 `sessionId`；读出来的每一行都脱敏；工具说明写清 ID 的样子
- 后续补充（用户 2026-12-09）：侧边栏会话行的下拉菜单也要有「复制会话 ID」，复制的是那一行的会话，不是当前打开的会话
- Out of scope: 写或改另一个会话；自动把整段上下文塞进当前会话；跨机器的会话引用

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 只允许读同一项目的会话 | 用户 2026-12-09 决定允许跨项目：贴 ID 就能读本机任何会话 |
| 新做一个 `session_read` 工具 | `session_search` 已有五种形态、经过加固与两轮审查；再加一个工具就是第二条读路径 |
| 普通会话也能浏览和跨会话搜索 | 用户要的是「贴 ID 读那一个会话」，不是让每个会话都能枚举全部会话 |
| 另造一套短 ID | 现有 ID 已经够用；另造一套要处理映射、冲突和迁移 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 服务：`src/tools/session-search.ts` 的 `SessionSearchOptions` 增加 `requireSessionId`；为真且调用没带 `sessionId` 时拒绝，并说清「把会话 ID 贴给我」；助手传假 | [x] |
| W2 | P0 | 服务：`src/agent.ts` 的工具面在普通会话里也提供 `session_search`（`tools()` 与执行选项都按会话种类传 `requireSessionId`） | [x] |
| W3 | P0 | 服务：读出的每一行都脱敏——`readMessages` 的消息文本用散文版 `redactSecrets`，`src/search.ts` 的片段同样处理（会话内搜索与助手的跨会话搜索都走它）；2026-12-09 审查后标题（`displayTitle`）也脱敏 | [x] |
| W4 | P0 | 界面：会话菜单加「复制会话 ID」（助手会话也有），走 `bridge().clipboardWriteText`，菜单保持打开并把标签换成「已复制」；没有打开会话时该项禁用 | [x] |
| W5 | P1 | 工具说明：写明 ID 的样子（`mxfnm2og-7ce23a`）、用户贴了 ID 就用它读、普通会话必须带 ID；提示词的工具列表里普通会话也列出 `session_search` | [x] |
| W6 | P1 | 测试：按 ID 读、缺 ID 被拒、助手仍可浏览、脱敏覆盖消息文本与标题；界面探针：菜单项复制出当前会话 ID、贴 ID 后模型读到那个会话 | [x] |
| W7 | P1 | 界面：侧边栏会话行的下拉菜单加「复制会话 ID」——复制该行的 `row.id`，不打开会话；位置在「导出 Markdown」之后、分割线之前，与标题栏菜单一致；复制后标签变「已复制」（`ResourceMenuAction` 支持不关闭菜单就保持打开并换标签，不支持则关闭菜单并给一个顶部的「已复制」提示）；助手与归档列表不在这个菜单里 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1–W6 | 条目全 [x]；`npx tsc --noEmit -p .` 0、`npm test` 0 失败、渲染层三项检查通过；真实窗口探针：菜单复制 ID、在另一个会话贴 ID 后模型读到那个会话、缺 ID 的调用被拒 |
| 2 | W7 | 条目 [x]；渲染层三项检查通过；真实窗口探针：在侧边栏某一行的菜单里复制，剪贴板里是那一行的会话 ID（当前打开的是另一个会话） |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 普通会话提供 `session_search` | added | `src/agent.ts`（`tools()` 与执行选项） |
| 缺 `sessionId` 的调用在普通会话里被拒 | added | `src/tools/session-search.ts`（`runSessionSearch`） |
| 读出的消息行与搜索片段脱敏 | modified | `src/tools/session-search.ts`（`readMessages`）、`src/search.ts`（`journalEntry`、`transcriptEntries`） |
| 提示词的工具列表含 `session_search` | modified | `src/prompt.ts` |
| 会话菜单「复制会话 ID」 | added | `desktop/renderer/src/App.tsx`（会话菜单） |
| 侧边栏会话行菜单「复制会话 ID」 | added | `desktop/renderer/src/sidebar.tsx`（`renderMenu`） |
| 助手的 `session_search`（浏览、跨会话搜索） | 不变 | `src/tools/session-search.ts` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 普通会话缺 ID | `runSessionSearch({}, { home, requireSessionId: true })` | 拒绝并提到会话 ID | `npx tsx --test tests/session-search.test.ts` | PASS |
| 2 (W1) | 普通会话带 ID | `runSessionSearch({ sessionId }, { home, requireSessionId: true })` | 读到那个会话的首尾消息 | 同上 | PASS |
| 3 (W1) | 助手缺 ID | `runSessionSearch({}, { home })` | 仍然浏览 | 同上 | PASS |
| 4 (W2) | 普通会话的工具面 | 构造普通会话的 agent，读模型收到的工具 | 含 `session_search`、不含 `schedule` | `npx tsx --test tests/assistant.test.ts tests/tools-registry.test.ts` | PASS |
| 5 (W3) | 消息里的凭据 | 会话里有一条含 `GITHUB_TOKEN=…` 的用户消息，读取、滚动、会话内搜索 | 行里是 `[redacted]`，全文里没有密钥 | `npx tsx --test tests/session-search.test.ts` | PASS |
| 5b (W3) | 标题里的凭据 | 标题含 `GITHUB_TOKEN=…`，browse、discover、`{sessionId}`、`{sessionId, query}` | 四种形态都不含密钥，标题里是 `[redacted]` | 同上；另用独立探针 `.devflow/tmp/title-redaction-probe.ts` 复核 | PASS |
| 6 (W4) | 菜单复制 ID | 真实窗口里点「复制会话 ID」 | 剪贴板里是当前会话 ID，标签变「已复制」 | `.devflow/tmp/session-id-probe.cjs` | PASS |
| 7 (W4) | 贴 ID 后模型读到 | 第二个会话里模型用贴的 ID 调 `session_search`，另一次不带 ID | 读到第一个会话的内容；不带 ID 被拒 | 同上 | PASS |
| 8 (W7) | 侧边栏行菜单复制 ID | 打开会话 A，在侧边栏会话 B 的行菜单里点「复制会话 ID」 | 剪贴板里是 B 的会话 ID，不是 A 的；标签变「已复制」；会话没有因此切换 | `.devflow/tmp/batch-probe.cjs`（隔离数据目录、脚本化模型） | PASS（剪贴板里是 B 的 ID；标签变「已复制」后恢复；打开菜单与复制都没有切换会话） |

## Verification commands
- `npx tsc --noEmit -p .`
- `npm test`
- `cd desktop/renderer && npx tsc -b && npx oxlint src && npx vite build`
- `npm run build:core`
- 真实窗口探针 `.devflow/tmp/session-id-probe.cjs`（会话菜单那条路）、`.devflow/tmp/batch-probe.cjs`（侧边栏行菜单，W7）；都是隔离数据目录、脚本化模型

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 标题栏常显会话 ID | 菜单里复制已经够用；常显会挤标题 | 用户提出时 |
| 普通会话里浏览全部会话 | 用户要的是贴 ID 读一个 | 用户提出时 |
| 跨机器引用会话 | 会话记录在本机 | 有同步方案时 |

## Rollback
三处改动互相独立：把 `src/agent.ts` 的 `sessionSearch` 改回只给助手，读取能力即回退；删掉菜单项即回退界面；脱敏改动可以单独保留。旧会话记录不受影响。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1 | 2026-12-09 | `npx tsc --noEmit -p .` 0；`npm test` 963 项 0 失败（5 项原有跳过）；渲染层三项 0；`npm run build:core` 0；真实窗口探针 6 项全过；标题脱敏另用独立探针复核 | 通过 |
| 2 | 2026-12-10 | W7 已实现：`desktop/renderer/src/sidebar.tsx` 的行菜单在「导出 Markdown」之后加「复制会话 ID」，菜单保持打开、写入成功后才换标签；`ResourceMenuAction` 增加可选 `testId`；渲染层 `tsc -b` 0、`oxlint` 0、`vite build` 0。真实窗口探针 `.devflow/tmp/batch-probe.cjs` 51 项全过；探针查出「行菜单里的操作会打开那一行的会话」并已修（菜单项自己截住点击与双击） | 通过 |
