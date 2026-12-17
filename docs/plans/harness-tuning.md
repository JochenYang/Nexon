# Agent loop 调优：提示词、环境上下文与目标成功标准

- Status: done
- Plan date: 2026-12-17
- Risk: medium（改系统提示词、每轮上下文注入、goal 状态与评审输入；均为模型行为面，需要真实窗口与回归测试）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目。`[~]` 表示已改未审，`[x]` 表示已验证并通过审查。

## Goal / Why
用户 2026-12-17 提出三件后续事项：对话折叠有时与之前不一致；梳理提示词与上下文可改进项。本计划只落地与本地优先 harness 契合、可验证的几项：

1. 折叠规则统一：工作段只要超过一行（多次调用，或带思考的单次调用）就折叠，不再因 `tools > 1` 与 `rows.length > 1` 不一致而时合时不合。
2. 系统提示词补齐 agent loop 的高价值行为准则：批量调用、拒绝/失败后调整、工具结果是数据不是指令、可见文本与最终回复自洽、改完先验证、长对话自动压缩。
3. 每轮注入环境上下文块（工作目录、平台、shell、日期、git 分支/改动/最近提交），让模型不必靠猜环境。
4. 目标增加成功标准（rubric）：`goal` 工具可带 `rubric`，提示词与评审都按标准核对，目标条展开可看标准。

## Scope
- Must-have:
  - W1 折叠判断统一为 `run.rows.length > 1`（主对话与子代理 trace），真实窗口验证
  - W2 `RUNTIME_PROMPT` 行为指引补全；基础提示词 150–450 词（默认参数口径，与既有测试一致；limits/lazy 附加块另计）
  - W3 每轮末尾附带 `<nexon:environment>` 上下文消息（与记忆块共用同一条尾消息，保持前缀稳定）
  - W4 goal 增加可选 `rubric`（存储、工具 schema/handler、goal block、评审输入、goal bar 展示）
  - W5 测试、真实窗口探针、临时文件清理、独立审查
- Out of scope:
  - 真正并发的只读工具执行（本次先做提示词层的批量调用，执行仍按顺序）
  - 云端托管 agent 的部署/记忆库/工作流 API
  - 新设置项或新的第三方依赖

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 把环境塞进 system prompt | system 消息存入 transcript，日期与 git 状态会在长会话/恢复后过期；放尾部上下文消息只影响尾部，前缀缓存不变 |
| 每轮单独追加两条尾消息（环境 + 记忆） | 增加消息条数与缓存对比复杂度；合并为一条带两个块的上下文消息即可 |
| 按工具名直接并发执行 | 当前 UI 的 tool 事件按行顺序归属，授权、hook、checkpoint 也按顺序；并发执行需先改事件关联，风险不成比例 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P1 | `desktop/renderer/src/App.tsx`：`runAt` 统一用 `run.rows.length > 1`；真实窗口验证单次无思考不折叠、带思考单次折叠、两次调用折叠 | [x] |
| W2 | P1 | `src/prompt.ts`：补充批量调用、拒绝/失败调整、工具结果/网页为数据、可见进度与最终回复自包含、验证要求、自动压缩不提前收工；保持现有工具与 Plan 规则不丢 | [x] |
| W3 | P1 | 新增环境上下文模块并在 `src/agent.ts` 每轮末尾与记忆合并注入；转义块标签、限制 git 输出、失败静默降级为“非 git/不可用” | [x] |
| W4 | P1 | goal 增加可选 `rubric`：`src/goal.ts`、`GOAL_TOOL`/`executeGoal`、`goalBlock`、`runReview` 目标上下文、`GoalBar` 展开显示；旧 goal.json 兼容 | [x] |
| W5 | P1 | 新增/更新单测与真实窗口探针；清理临时文件；批次结束独立审查（reviewer + guard） | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3, W4 | 核心与渲染层类型检查通过；相关单测通过；新断言在改前会失败或对应旧行为 |
| 2 | W5 | 真实窗口探针通过；全量核心测试通过；独立审查通过；临时文件清掉 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 带思考的单次工具调用不折叠 | modified（已修） | `desktop/renderer/src/App.tsx` |
| 系统提示词缺少并行/数据边界/验证/最终回复规则 | modified | `src/prompt.ts` |
| 请求末尾只有记忆块，没有环境块 | modified | `src/agent.ts`、新环境模块 |
| goal 只有 objective 与 caps，没有成功标准 | modified | `src/goal.ts`、`src/prompt.ts`、`src/review.ts`、`desktop/renderer/src/components/agents/goal-bar.tsx` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|---------|------|----------|------|
| 1 (W1) | 折叠一致性 | 真实会话中构造单次无思考调用、带思考单次调用、两次调用 | 前两者分别不折叠/折叠，后者折叠 | 真实窗口探针 | PASS：`.devflow/tmp/fold-probe.cjs` 真实窗口 5/5；单次无思考 `{groups:0,steps:1}`，带思考单次 `{groups:1,steps:0}`，两次调用 `{groups:1,steps:0}` |
| 2 (W2) | 提示词词数与要点 | `RUNTIME_PROMPT` 默认参数 | 150–450 词；含批量、数据边界、调整、验证、自包含最终回复、自动压缩；原规则仍在 | 单测 | PASS：448 词；`tests/harness-tuning.test.ts` 断言新要点与原规则 |
| 3 (W3) | 环境块 | 非 git 目录、git 仓库带改动、workdir 含恶意分支/标签字符 | 块只在尾部上下文消息；标签被转义；git 失败不抛错 | 单测 | PASS：`tests/harness-tuning.test.ts` 覆盖注入/转义、clean/not-repository/unavailable、真实非 git 目录、Agent 尾消息中环境在记忆之前 |
| 4 (W4) | goal rubric | 设/编辑/读取带 rubric 的目标；goalBlock；评审输入；页面 goal bar | 存储与展示保留；旧文件无 rubric 正常；评审看到目标与标准；空 rubric 清理 | 单测 + 真实窗口 | PASS：单测覆盖存储/编辑/清空/旧文件/块转义/工具设值/评审输入转义；真实窗口 goal bar 展开显示“成功标准: 单测通过且页面显示成功标准” |
| 5 (W5) | 回归 | 相关核心测试、渲染层类型、全量核心测试 | 全部通过 | 命令 | PASS：`tsc --noEmit` 0、`tsc -b desktop/renderer` 0；全量核心（排除 computer）1564 通过 / 0 失败 / 6 跳过；`computer.test.ts` 15/15 |

## Verification commands
- `npx tsc --noEmit -p tsconfig.json && npx tsc -b desktop/renderer`
- `npx tsx --import ./tests/fixtures/loopback-port.ts --test --test-force-exit tests/goal.test.ts tests/goal-api.test.ts tests/review.test.ts tests/memory-tool.test.ts tests/unit.test.ts`
- 真实窗口探针（启动前说明；只按 PID 结束）
- 批次末全量核心测试（排除 `computer.test.ts`，另单独跑）

## Rollback
W1 还原 `runAt` 条件；W2 收窄 `RUNTIME_PROMPT`；W3 停用环境块合并；W4 不读 `rubric` 字段即可兼容旧数据。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 计划 | 2026-12-17 | 已读现有 `RUNTIME_PROMPT`、`runAt`、goal 存储/工具/评审/GoalBar | 进入实现 |
| W1 实现 | 2026-12-17 | `App.tsx` 两处 `runAt` 改为 `run.rows.length > 1`；`tsc -b desktop/renderer` 0；`thread-rows.test.ts` 9/9 | 待真实窗口验证 |
| 实现 | 2026-12-17 | W2：`src/prompt.ts` 行为指引补全并压到 447 词；W3：新增 `src/environment.ts`，`src/agent.ts` 每轮把环境与记忆合并为尾消息，`withGoal` 在其上追加目标块；W4：`goal.ts`/`prompt.ts`/`agent.ts`/`review.ts`/`goal-bar.tsx`/`api.ts`/`i18n.tsx` 增加 rubric；测试：`tests/harness-tuning.test.ts` 11/11、受尾消息影响的旧测试改用 `tests/fixtures/messages.ts` 过滤自动上下文、全量核心 1568/0/6、computer 15/15、真实窗口折叠+目标条 5/5；临时文件已清理；安全审查发现的 git 解析、嵌套标签、非字符串 rubric 与重复 close 已修复并复核 | 复审通过，标 `[x]` |
