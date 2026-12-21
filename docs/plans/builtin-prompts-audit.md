# 内置系统提示词审计与三批修正

- Status: in-review
- Plan date: 2026-12-21
- Risk: low

## Goal / Why
审计所有内置 system prompt 与框架注入文本，修正事实错误、条件缺失和引导冲突，同时保持稳定缓存前缀与现有行为约定。三批分别覆盖：P0 正确性（工具面、网络路由、可编辑上下文、子智能体身份）、P1 引导（计划卡片、code 模式批量工作、记忆写入说明、验证与语言）、P2 一致性与维护（建议语言、共享审查问题、框架消息过滤）。

## Scope
- Must-have:
  - 主提示词只列当前提供的工具与条件引导（`present_plan`、`browser`/`bash` 的公网与 loopback/私网分工、`code` 批量读写）。
  - 可编辑上下文说明与上下文快照、goal/environment/status 受管尾部一致；记忆说明明确“回合中不写记忆，由结束后独立提取决定，不得声称已保存”。
  - 结束规则要求实际运行相关检查；界面改动需走通真实功能；默认跟随用户语言。
  - 子智能体共享无提问身份与回报格式；下一步建议使用用户当前语言。
  - 压缩摘要、记忆提取与账本来源锚点跳过框架上下文快照与状态行。
- Out of scope:
  - 不改变模型供应商协议、缓存断点位置或压缩阈值。
  - 不新增运行时依赖，不改变工具权限模型。

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 主提示词工具清单与条件引导：`present_plan`、`computerLine` 公网/私网路由、`codeLine` 批量读写、可编辑上下文与受管尾部 | [x] |
| W2 | P0 | 子智能体共享身份 `SUBAGENT_IDENTITY` 接入进程内与 CLI 两条路径 | [x] |
| W3 | P1 | 计划卡片与 code 模式引导、记忆写入措辞、完成前验证与界面实测、语言规则 | [x] |
| W4 | P1 | 下一步建议跟随用户语言；审查提示词共享问题清单 | [x] |
| W5 | P2 | `isFrameworkTranscriptItem` 过滤压缩摘要、记忆提取与账本锚点 | [x] |
| W6 | P1 | Agent Teams Lead 与无模板 `/team` 提示词改为按任务实际角色规划，模板场景保持严格模板成员 | [x] |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 | 条件引导与工具面 | 有/无 `present_plan`、有/无 `computer`/`code` | 仅提供对应工具时出现对应说明；不泄露未提供工具名 | `tests/harness-tuning.test.ts` | PASS |
| 2 | 记忆与指令快照 | 含记忆/项目说明的会话 | 说明以持久化快照承载，不堆入每轮尾部 | `tests/unit.test.ts`、`tests/assistant.test.ts`、`tests/memory-tool.test.ts`、`tests/harness-consolidation.test.ts` | PASS |
| 3 | 框架消息不进入提取 | 带快照与状态行的 transcript | 摘要/提取输入只含真实对话，账本来源锚点落在真实用户消息 | `tests/harness-polish.test.ts`、`tests/memory-extraction.test.ts`、`tests/borrowings-3-phase5-c3.test.ts` | PASS |
| 4 | 子智能体身份 | 进程内委派与 CLI 子代理 | 系统提示包含无提问与回报身份 | `tests/subagent-runs.test.ts`、`tests/subagent-cli.test.ts` | PASS |
| 5 | 建议语言 | `suggestNext` 调用 | 系统提示要求沿用用户语言 | `tests/prediction.test.ts` | PASS |
| 6 | 审查提示词 | 主动审查与 advisor | 共享同一组问题类别，原有审查行为保持通过 | `tests/review.test.ts` | PASS |
| 7 | 团队角色提示 | 无模板 `/team` 与已保存模板 | 无模板按需规划产品/设计/开发/测试/审查等角色且不出现 1–3 限制；模板严格使用模板成员 | `tests/team.test.ts` | PASS |

## Verification commands
- `npx tsx --import ./tests/fixtures/loopback-port.ts --test tests/harness-tuning.test.ts tests/unit.test.ts tests/assistant.test.ts tests/memory-tool.test.ts tests/lazy-tools.test.ts tests/harness-consolidation.test.ts tests/harness-polish.test.ts tests/memory-extraction.test.ts tests/prediction.test.ts tests/subagent-runs.test.ts tests/subagent-cli.test.ts tests/review.test.ts tests/team.test.ts`
- `npx tsx --import ./tests/fixtures/loopback-port.ts --test tests/borrowings-3-phase5-c3.test.ts`
- `npx tsc --noEmit -p tsconfig.json`
- `npm run build:core`

## 实施与验证记录（2026-12-21）
- 主提示词在保持字数与缓存稳定前缀的前提下重写；`defaultTools` 与条件行同步实际工具面。
- 新增 `SUBAGENT_IDENTITY`，进程内 `Agent.childSuffix` 与 CLI `subagentSuffix` 共用。
- `src/controller.ts` 新增 `isFrameworkTranscriptItem`，用于 `writeSummary`、`scheduleMemoryExtraction` 与 `extractLedgerMemory` 的来源锚点选择。
- 定向测试 168/168 通过（含 C3 账本 8 项、review 与 team）；`tsc --noEmit`、`npm run build:core` 与 `git diff --check` 通过。
