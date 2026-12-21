# 上下文快照与请求前缀缓存优化

- Status: in-review
- Plan date: 2026-12-21
- Risk: medium

## Goal / Why
参考成熟 harness 的前缀缓存设计，把不常变化的大块上下文移出每次重建的动态尾部，改为按节持久化的只追加快照；每次请求尾部只保留很短的实时信息，使长会话缓存命中从“每轮重发上下文”提升到接近只追加历史的水平。

## Scope
- Must-have:
  - W1：计划行、已批准方案、项目说明、记忆索引按节生成上下文快照，以 user 消息持久化在 transcript 中。
  - W2：仅在某节内容变化时追加该节新快照；旧快照保持原字节，最新快照声明取代旧快照。
  - W3：`requestMessages` 的请求尾部只保留 goal、实时环境与状态行；状态行不再携带 plan 进入请求尾部（transcript 的状态行仍保留 plan 供持久化/恢复）。
  - W4：自动压缩与溢出恢复可能移除快照后，立即补回当前快照。
- Out of scope:
  - 不改变系统提示整体重建策略（系统提示变更低频，后续单列）。
  - 不改变状态行/生命周期的 UI 展示与压缩阈值设置。
  - 不引入外部依赖。

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | `ChatMessage.contextSnapshot` 字段与按节快照生成 | [x] |
| W2 | P0 | 内容比较后追加、保存 transcript、压缩后补回 | [x] |
| W3 | P0 | 尾部收缩为 goal + environment + status line，plan 改由快照承载 | [x] |
| W4 | P1 | 测试更新与新增：稳定快照不重复、计划变化追加一次、旧断言同步 | [x] |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 | 稳定快照不重复 | 含记忆条目的会话连续两轮工具调用 | 每轮请求中 memory 快照只出现一次且位置/字节相同；尾部无 memory | `tests/desktop-harness-followup.test.ts` | PASS |
| 2 | 计划变化追加 | 首轮回复 todo block 与工具调用 | 第二轮起恰好一个 plan 快照，后续复用不再追加 | `tests/desktop-harness-followup.test.ts` | PASS |
| 3 | 尾部环境顺序 | 单轮完成后检查请求消息 | 环境只在最后一条尾部出现，memory 快照在尾部之前 | `tests/harness-tuning.test.ts` | PASS |
| 4 | 既有缓存/状态行为 | 状态行、目标+环境单尾部、状态行旧记录、压缩恢复 | 既有断言保持通过 | `tests/prompt-cache.test.ts`、`tests/context-accounting.test.ts`、`tests/compact-restore.test.ts`、`tests/fold-handoff.test.ts` | PASS |

## Verification commands
- `npx tsx --import ./tests/fixtures/loopback-port.ts --test tests/prompt-cache.test.ts tests/harness-tuning.test.ts tests/desktop-harness-followup.test.ts tests/context-accounting.test.ts tests/compact-restore.test.ts tests/fold-handoff.test.ts`
- `npx tsc --noEmit -p tsconfig.json`
- `npm run build:core`

## 实施与验证记录（2026-12-21）
- 新增 `contextSnapshot` 标记；`stableContextSections()` 输出 `plan` / `approved_plan` / `instructions` / `memory` 四节，`syncContextSnapshots()` 比较最新同节快照后只追加变化节并保存 transcript。
- 请求尾部现在只含 goal、environment 和 status line；plan 行仍保留在 transcript 状态行中用于恢复与展示，但进入请求的是 plan 快照。
- 在自动压缩与溢出恢复后调用 `syncContextSnapshots()`，确保被折叠掉的节在下一请求前补回。
- 定向测试：`prompt-cache`/`harness-tuning`/`desktop-harness-followup`/`context-accounting` 37/37 通过；`compact-restore`/`fold-handoff` 于同一轮 60 项中通过；`tsc --noEmit` 与 `build:core` 通过。
