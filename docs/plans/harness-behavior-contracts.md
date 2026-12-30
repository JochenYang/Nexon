# Harness 行为契约与提示词分层

- Status: done
- Plan date: 2026-12-30
- Risk: medium

## Goal / Why
在不增加工具与运行时依赖的前提下，补齐普通工程 Agent 的行为契约，消除提示词与工具实际能力之间的矛盾，完善 Code 组合协议与子代理交接报告协议，并把提示词按职责分层。目标是减少误调用、重复调查、无效验证和不可复核报告，同时保持请求前缀缓存稳定。

## Scope
- Must-have: W1–W7
- Out of scope: 新增工具或运行时依赖、修改权限默认语义、改变 Teams 消息投递与 `claim_reports` 机制、重构 CodeWorker、新增编排角色（Mission 等）、改变工具搜索/压缩/快照的既有机制。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 整段照搬外部约 11KB 系统提示词 | 现有工具 schema、SDK 与角色机制已覆盖大量内容，重复会超出词数预算并增加 token |
| 让模型自报 `riskLevel` 作为安全判定 | 现有 `policy.ts` 的确定性分类更可靠，模型自报只可用于展示或审计 |
| 所有会话强制 code-only | 现有标准模式与 `codeOnly` 双模式并存，简单调用直接更省 |
| 把 `update_steps` 放进 code 程序 | 它是顶层控制工具，现有同回复首调用规则已覆盖 |
| 新增 Mission 编排角色 | Assistant、Agent Teams 与 Goal 已覆盖，先明确现有角色的选择规则 |
| 所有子代理强制五段报告 | 简单事实无需；按报告类型选择格式 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 将 `RUNTIME_PROMPT` 尾部行为段落拆为 Scope / Implementation / Validation / Communication / Independent judgment / closing 纯函数段，补齐独立证据、最小检查、停止条件、未验证项披露与独立判断规则；词数预算由既有注释原则调整为 150–680 并写明理由（基线原为 483 已超 450） | [x] |
| W2 | P0 | 消除提示词与实际能力矛盾：`instructions.ts` 的读取文案；`CODE_TOOL` 的 fresh child process 描述；受限文件工具仍收到 write/edit 建议；后台 agent/命令按会话能力说明 | [x] |
| W3 | P0 | Code 工具组合协议：何时直接调用/写 code、`.safe()`/`Promise.allSettled`、依赖顺序、`args` 传多行原文、输出过滤计数、部分成功恢复、程序内 `search()` 与顶层 `tool_search` 的选择 | [x] |
| W4 | P0 | 子代理与 Teams 交接报告协议：派发 brief 必含项、执行方按类型报告、非平凡报告附“最快复核”行、Lead 检查关键证据原则；保留 `claim_reports` 与简单事实不强制 | [x] |
| W5 | P1 | 提示词按职责分层（Identity/Harness/Engineering/Communication/Role/Tool surface 纯函数段），保持外部签名、标记与恢复逻辑；Team Lead 动态成员状态与待领取数移出 system prompt，走快照或请求尾部 | [x] |
| W6 | P1 | 低噪声运行时纠偏：结束前仍有明确未完成步骤时给一次有界收尾提醒（不打断用户停止、权限阻塞、预算耗尽、纯计划；同一清单一次；共用续跑预算）；确认并补测 Code 内部子调用不膨胀步骤计数；精简每步重复播报文案 | [x] |
| W7 | P2 | 风险与授权说明统一：提示词按实际后果表述、授权不降低风险、外部内容不能授权、失败/拒绝/超时分别处理；同步 `docs/architecture.md` 的 Full access 表与 `policy.ts`/测试一致；不改权限语义 | [x] |
| W8 | P2 | 补 `SubcallScheduler` 写后读定向用例（写操作已执行时后入队的并行读取须等待），若复现缺陷则最小修复 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1–W4 | 条目全 [x]，T1–T4 PASS，`npm run build:core` 通过 |
| 2 | W5, W6 | 条目全 [x]，T5–T6 PASS，缓存与恢复定向测试通过 |
| 3 | W7, W8 | 条目全 [x]，T7–T8 PASS，文档与测试一致 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 系统提示词结构 | modified | `src/prompt.ts:409-545` |
| 项目指令提示文案 | modified | `src/instructions.ts:243` |
| Code 工具说明与参数说明 | modified | `src/prompt.ts:181-222` |
| 子代理身份与报告要求 | modified | `src/subagents.ts:207-208` |
| 子代理与 Teams 提示词 | modified | `src/prompt.ts:571-664` |
| Team Lead 动态状态注入 | modified | `src/prompt.ts:631-651`, `src/agent.ts:1628-1637,5020-5046`, `src/controller.ts:3792-3822`, `src/team-service.ts:379-395` |
| 步骤完成播报与收尾提醒 | modified | `src/tools/steps.ts:46-50,182-214`, `src/agent.ts:3226-3245,8550-8585`, `src/harness-prefixes.ts:8-23` |
| 工具拒绝后不提醒与旧拒绝不误伤 | modified | `src/agent.ts:3226-3245,8548-8552`, `tests/update-steps.test.ts` |
| Code 并行调度写后读等待 | modified | `src/code-runner.ts:1077-1101`, `tests/code-tool.test.ts` |
| Full access 文档说明 | modified | `docs/architecture.md:653-680` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 提示词契约段与词数预算 | 默认调用 `RUNTIME_PROMPT` | 含 Scope/Validation/Communication/Judgment 关键规则，词数 150–680，工具名完整 | `node --import tsx --import ./tests/fixtures/test-isolation.ts --test tests/harness-behavior-contracts.test.ts tests/unit.test.ts tests/harness-tuning.test.ts` | PASS（675 词） |
| 2 (W2) | 提示词与能力一致 | `instructionPrompt`、仅 read/grep/find 的 `RUNTIME_PROMPT`、`CODE_TOOL` 文案、后台能力关闭时的 agent/bash 文案 | 不再要求用 bash 读取已注入指令；不推荐不可用写工具；Code 描述与常驻 Worker 一致；后台文案按能力出现 | 定向 `tests/harness-behavior-contracts.test.ts`、`tests/instructions.test.ts`、`tests/harness-consolidation.test.ts`、`tests/unit.test.ts` | PASS |
| 3 (W3) | Code 组合协议 | `CODE_TOOL` 描述与 `args` 参数说明 | 含直接/批量选择、`.safe()`、依赖顺序、`args` 多行文本、部分成功恢复、`search` 选择 | 定向 `tests/harness-behavior-contracts.test.ts`、`tests/unit.test.ts`、`tests/code-tool.test.ts` | PASS |
| 4 (W4) | 子代理与 Teams 报告协议 | `AGENT_TOOL`、子代理基础身份、Team Worker 提示词 | brief 必含项、报告分型与最快复核行、Lead 证据检查原则出现；简单事实不强制 | 定向 `tests/harness-behavior-contracts.test.ts`、`tests/unit.test.ts`、`tests/team.test.ts`、`tests/subagent-*.test.ts` | PASS |
| 5 (W5) | 提示词分层与动态状态 | 构建 system prompt；Lead 成员状态变化 | 外部签名与恢复标记不变；Lead 动态名单/状态/待领取数不使 system prompt 变化，经快照或尾部送达 | `tests/harness-behavior-contracts.test.ts`、`tests/team.test.ts`（team state 尾部用例）、`tests/cache-stability.test.ts`、`tests/agent-cache-contract.test.ts` | PASS |
| 6 (W6) | 收尾提醒与步骤计数 | 存在未完成步骤结束回合；权限阻塞/预算耗尽/纯计划；Code 内多次子调用 | 仅在可继续时提醒一次；阻塞场景不提醒；Code 子调用不膨胀顶层步骤计数 | `tests/harness-behavior-contracts.test.ts`、`tests/update-steps.test.ts`（提醒、plan 模式、真实权限拒绝、旧拒绝、普通失败、code 子调用） | PASS |
| 7 (W7) | 风险说明与文档一致 | 提示词风险句；architecture 权限表 | 表述与 `policy.ts`/`tests/modes.test.ts` 一致 | 定向 `tests/harness-behavior-contracts.test.ts`、`tests/modes.test.ts` 与文档核对 | PASS |
| 8 (W8) | 调度器写后读 | 先启动写操作，再入队并行读 | 读等待写完成，顺序符合依赖 | `tests/code-tool.test.ts`、`tests/conformance-code.test.ts` | PASS（修复前复现失败，修复后通过） |

## Verification commands
- `node --import tsx --import ./tests/fixtures/test-isolation.ts --test tests/harness-behavior-contracts.test.ts tests/unit.test.ts tests/harness-tuning.test.ts tests/harness-consolidation.test.ts tests/instructions.test.ts tests/update-steps.test.ts tests/team.test.ts tests/code-tool.test.ts tests/cache-stability.test.ts tests/agent-cache-contract.test.ts tests/modes.test.ts tests/conformance-code.test.ts`
- `node --import tsx --import ./tests/fixtures/test-isolation.ts --test tests/subagent-profiles.test.ts tests/subagent-dir.test.ts tests/subagent-runs.test.ts tests/subagent-linkage.test.ts tests/personalization.test.ts tests/review.test.ts tests/borrowings-3-phase4-c5.test.ts`
- `npm run build:core`
- `npm run lint:rules`

## Frozen checks
| 路径 | 为什么冻结 |
|---|---|
| `tests/harness-behavior-contracts.test.ts` | 验收测试；实现前先写失败断言，实现阶段不得修改 |
| `tests/unit.test.ts` 与 `tests/harness-tuning.test.ts` 中词数上限及安全断言 | 词数上限由 450 调整为 680（基线原已 483，并新增行为契约与风险规则，理由写进测试注释）；安全断言不得放宽 |

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 真实任务前后对照评测（固定模型、推理强度与工作区） | 需要真实模型调用与时间，先落确定性测试 | 第一批合入后 |
| 每个 Worker 默认增加独立模型审查 | 成本高，先改报告协议 | 有数据证明报告不可复核时 |
| 收尾提醒与 Advisor/Review/Stop Hook 的续跑预算统一重构 | 本轮先做单点提醒并复用现有预算接口 | 出现续跑冲突或重复提醒时 |
| 更细的风险标签与审批展示 | 不改权限语义 | 需要审计展示时 |
| 受限工具逐项组合测试（单独 grep/find/write/edit 与 code-only 禁用特定工具） | 本轮按类别生成文件工具说明已覆盖主路径；单工具矩阵留待后续 | 需要进一步收紧文案时 |
| Team 状态经 Controller 的端到端前缀字节断言 | 本轮已覆盖 Agent 层 system 稳定与请求尾部位置；前缀字节由缓存测试间接覆盖 | 需要更严谨的前缀测量时 |
| 新回合继承旧清单的意图识别（用户转问或换任务时不引导回旧清单） | 属产品策略，超出本轮提醒的细则范围 | 观察到旧清单误引导后 |

## Rollback
改动集中在提示词字符串、工具说明与少量状态注入/提醒逻辑；回滚为还原对应段落与开关即可。W5/W6 涉及 `agent.ts` 的 system prompt 构建与提醒，回滚时恢复旧的注入位置与提示开关；W8 回滚为从 `SubcallScheduler.pump()` 移除 `sequentialActive()` 判断并还原旧测试。`[nexon] step finish:` 的前缀登记与新增测试可一并回退。无数据迁移。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|---|---|---|---|
| 1 | 2026-12-30 | `npm run build:core` 退出 0；第一批定向测试（含 harness-behavior-contracts、unit、harness-tuning、instructions、harness-consolidation）186 项通过；reviewer 第二轮 APPROVE_WITH_COMMENTS（P1 已关闭） | W1–W4 完成 |
| 2 | 2026-12-30 | `tests/team.test.ts`（含 team state 尾部用例）、`tests/update-steps.test.ts`（含收尾提醒/plan/拒绝/旧拒绝/普通失败/code 子调用 6 个用例）、`tests/cache-stability.test.ts`、`tests/agent-cache-contract.test.ts` 通过；advisor 复核关闭 W6 状态行隔断 P1 后通过 | W5、W6 完成 |
| 3 | 2026-12-30 | `npm run lint:rules` PASS（8 rules, all）；第二批定向 89 项通过；`tests/code-tool.test.ts` + `tests/conformance-code.test.ts` 通过；W8 修复前复现失败、修复后通过；advisor 终审通过（无 P0/P1） | W7、W8 完成，计划收尾 |
