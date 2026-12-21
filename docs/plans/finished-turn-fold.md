# 最终回复后的过程折叠

- Status: in-review
- Plan date: 2026-12-21
- Risk: low

## Goal / Why
回合结束后最终回复之前的过程不应继续铺开：用户只应看到过程摘要行、最终回复与底部统计；需要复盘时再展开摘要行查看完整过程。此前仅连续工具/思考段落折叠，中间回复、提示和单步会把一整轮拆成多行，最终回复出现后仍显得冗长。

## Scope
- Must-have:
  - 回合结束（非运行中）且存在最终 assistant 回复时，把回复之前的全部行（工具、思考、中间回复、提示、插话）折叠为一个过程组。
  - 折叠组默认关闭，摘要行沿用既有 `groupSummary` 统计（查阅/命令/编辑/兜底工具数）。
  - 展开后按原顺序显示全部过程行，包括中间回复与各工具步骤；最终回复始终可见。
  - 最终回复之后的来源、变更卡片与底部统计保持原样可见。
- Out of scope:
  - 不改变运行中回合的实时分组与工具行样式。
  - 不修改服务端事件流或 transcript 结构。

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | `turnProcessFold()` 纯函数计算结束回合的折叠范围、最终回复位置并排除不可见 stats | [x] |
| W2 | P0 | `TurnBlock` 渲染单个过程组，展开时复用原行组件与 steered 用户消息 | [x] |
| W3 | P1 | 单元测试覆盖折叠范围、运行中/无回复不折叠及回复后行不进入折叠 | [x] |
| W4 | P1 | 真实桌面窗口探针验证折叠、展开与最终回复/底部统计显示 | [x] |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 | 完成回合整体折叠 | 含思考、两次工具、中间回复、笔记、最终回复、stats、changes 的行 | 仅折叠最终回复前的行，stats 不计入，索引保持原值 | `tests/thread-rows.test.ts` | PASS |
| 2 | 边界不折叠 | 运行中 / 无最终回复 / 仅 stats 在回复前 / 回复后有行 | 均不把无关行纳入折叠 | `tests/thread-rows.test.ts` | PASS |
| 3 | 真实窗口折叠与展开 | 真实 Electron 窗口运行脚本化模型回合 | 结束后仅 1 个关闭的摘要组、无中间回复与步骤行；展开后恢复 2 个步骤和中间回复，最终回复始终可见 | `.devflow/tmp/process-fold-probe.cjs` | PASS |

## Verification commands
- `npx tsx --import ./tests/fixtures/loopback-port.ts --test tests/thread-rows.test.ts`
- `npx tsc --noEmit -p tsconfig.json`
- `npm run build:renderer`
- `node .devflow/tmp/process-fold-probe.cjs`

## 实施与验证记录（2026-12-21）
- 新增 `turnProcessFold(rows, turnOver)`；`TurnBlock` 在回合结束且存在最终回复时用一个 `StepGroup` 承载回复前所有过程行，摘要为 `groupSummary` 统计结果，展开时通过 `renderRow` 按原顺序恢复过程。
- 真实窗口探针 6/6 检查通过：`groups=1`、`open=false`、摘要行存在、无中间回复/步骤行、最终回复与 `turn-footer` 可见；点击后 `open=true`、`stepRows=2`、中间回复恢复、最终回复仍在。
