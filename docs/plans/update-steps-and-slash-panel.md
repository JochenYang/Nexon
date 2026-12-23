# 工具驱动步骤清单与斜杠命令弹窗

- Status: done
- Plan date: 2026-12-23
- Risk: medium（系统提示词、内置工具策略与页面布局）

## Goal / Why
把待办从「回复里的 ```todo 围栏块」改成模型可实时调用的 `update_steps` 工具：每次提交完整有序步骤列表（最多 24 步、建议 3-8 个交付阶段，标题 + 状态），调用即刷新会话状态与页面待办条，恢复、撤回与 plan 模式审查按工具调用结果计算。同时修复 `/` 命令弹窗：去掉顶部无作用的放大镜图标（输入本身就过滤），保留 `/` 开头的输入回显，并把弹窗高度限制在输入框上方实际可用空间内，让初始空页的弹窗也不会顶出标题栏。

## Scope
- Must-have:
  - 新增内置 `update_steps` 工具（`steps[]`，标题必填，状态 `pending` / `in_progress` / `done` / `skipped` / `failed`，上限 24 步、按 3-8 个交付阶段规划），映射到会话现有待办状态（`done` → `completed`，`skipped`/`failed` → `cancelled`）。
  - `update_steps` 只读、所有权限模式允许；工具调用立即写会话待办并发出 `todo` 事件；每次调用替换上一次列表，空数组清空。
  - 会话恢复、撤回与 plan 模式计划变更审查都能从成功的 `update_steps` 调用恢复/判断；旧的 `todo` 围栏仍兼容。
  - 系统提示词改为引导 `update_steps`（完整列表、激活项 `in_progress`、最终回复前全部 `done`）。
  - `/` 面板删除顶部搜索图标，保留 `/` 开头的输入回显（弹窗浮在输入框上方时仍能看到正在输入的文本）；按输入框上方实际空间计算浮动面板最大高度并内部滚动。
- Out of scope:
  - 不改 TodoList 的现有四种展示状态与图标。
  - 不新增模型无法调用的强制收尾拦截（仅按工具说明与系统提示词引导）。

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 新增 `src/tools/steps.ts`：`update_steps` 定义、校验、状态映射与结果文本 | [x] |
| W2 | P0 | 接入 `tools/index.ts`、`policy.ts`、`subagents.ts`、`prompt.ts` 与 `agent.ts`（实时写待办、plan 变更标记） | [x] |
| W3 | P0 | `lastPlanIn` 支持成功的 `update_steps` 调用，兼容旧围栏；覆盖恢复、撤回、plan 审查 | [x] |
| W4 | P0 | `/` 面板移除搜索行；`App.tsx` 动态计算浮动面板可用高度 | [x] |
| W5 | P1 | 定向/全量测试、真实窗口探针、文档与 CHANGELOG 同步 | [x] |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 | 工具注册与策略 | `isBuiltinTool`/`hasBuiltinVerdict`/`isReadOnlyToolCall`/`decideBuiltinTool` 四种模式 | 已注册、只读、所有模式 allow | `tests/update-steps.test.ts` | PASS |
| 2 | 输入校验与状态映射 | 正常 5 步、空列表、缺 steps、坏状态、25 步、24 步、空标题 | 正常映射并统计；25 步拒绝、24 步接受；空列表清空 | `tests/update-steps.test.ts` | PASS |
| 2b | 复杂长任务 | 24 阶段计划分两次更新（0 完成 → 12 完成） | 24 步全部保留、状态正确，不因上限拒绝 | `tests/update-steps.test.ts` | PASS |
| 3 | 调用即刷新 | 连续两次 `update_steps` 后回复 | 两次 `todo` 事件；最终状态与 `[nexon] plan:` 状态行正确 | `tests/update-steps.test.ts` | PASS |
| 4 | 失败不改计划 | 先建立计划，再发超限调用 | 工具 `ok:false`，计划保持 | `tests/update-steps.test.ts` | PASS |
| 5 | 恢复/撤回/兼容 | `lastPlanIn` 直接校验；恢复 controller；撤回含步骤的回合；旧围栏混合 | 成功调用才生效；撤回恢复上一计划；旧围栏仍可用 | `tests/update-steps.test.ts`、`tests/todo.test.ts` | PASS |
| 6 | plan 模式审查 | plan 模式调用 `update_steps` 后纯文本结束 | 触发一次 review 回退路径 | `tests/borrowings-3-phase4-c9.test.ts` | PASS |
| 7 | 真实窗口 UI | 初始空页输入 `/`，再输入 `/br`；发送消息驱动 3 次 `update_steps` | 弹窗顶 59px、标题栏底 36px、浮动层顶 58px；顶部回显 `/`、无搜索图标且长列表可滚动；待办条经历 0/2 → 1/2 → 2/2 并显示两条步骤 | `.devflow/update-steps-and-slash/probe.mjs` | PASS |
| 8 | 全量回归 | `npm test -- --test-force-exit`、类型检查与构建 | 全部通过 | 命令见下 | PASS |

## Verification commands
- `npx tsx --test tests/update-steps.test.ts tests/todo.test.ts tests/borrowings-3-phase4-c9.test.ts tests/lazy-tools.test.ts tests/tools-registry.test.ts tests/assistant.test.ts tests/memory-tool.test.ts tests/unit.test.ts tests/harness-tuning.test.ts tests/subagent-profiles.test.ts tests/subagent-list-api.test.ts`（150 pass）
- `node .devflow/update-steps-and-slash/probe.mjs`（ok: true）
- `npx tsc -p tsconfig.json --noEmit`
- `npm run build:core`
- `npm run build:renderer`
- `npm test -- --test-force-exit`
