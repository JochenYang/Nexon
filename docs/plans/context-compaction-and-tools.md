# 上下文、压缩与工具调度

- Status: done
- Plan date: 2026-12-21
- Risk: medium（内核 agent loop、上下文与工具执行；影响长会话与缓存行为，需回归）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
提升长会话稳定性、压缩可验证性、上下文用量可解释性与工具调度效率：加入结构化上下文用量快照、压缩 checkpoint 协议校验与降级/准入、token 预算保留窗口、分支摘要、工具加载状态持久化与技能/ MCP 渐进披露、扩展现有 `code` 工具编排。成功标准：每条有行为级测试，真实会话/脚本化模型验证通过，不破坏现有提示缓存前缀、权限门与恢复路径。

## Scope
- Must-have: W1–W6。
- Out of scope: 完整会话树导航与 context-edit overlay（见 `product-capabilities-and-long-term.md`）；`code` 工具替换 QuickJS 运行时（Deferred）；全量 SQLite 迁移（见长线计划）。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 重写 `src/agent.ts` 为多包架构 | 风险与改动量过大，先以增量模块与接口接入 |
| 只改提示词让模型记住 Todo/后台任务 | 压缩会丢失且不可验证，必须宿主投影 |
| 直接将 MCP 工具全部内联暴露 | 每次请求 tool definition 字节过大，应渐进披露 |
| code 工具立即切换 QuickJS | 现阶段子进程 + Node permission model 已安全，先补能力与可观测性 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | Context usage 快照：新增 `src/context-usage.ts`，按 SYSTEM_PROMPT/MEMORY/TOOLS/SKILLS/MESSAGES/OTHER 分解，标注 `LOCAL_ESTIMATE` / `PROVIDER_USAGE_ANCHORED`；接通 `src/agent.ts`、`src/controller.ts`、`src/server.ts` 与 Context 面板/上下文条；压缩后锚点失效 | [x] |
| W2 | P0 | 压缩 checkpoint 协议：固定 section schema（Goal / Constraints & Preferences / Completed Work / Current State / Blockers / Key Decisions / Pending User Asks / Critical Context & Relevant Files），`exact`/`soft_fallback` 校验；确定性候选降级（去媒体/去旧工具结果/保留骨架+用户原话）；压缩前后成对 footprint 测量与最终请求准入；Todo/后台任务/子代理状态 host 投影 | [x] |
| W3 | P1 | 压缩窗口与分支摘要：保留窗口从最近消息条数升级为 token 预算（兼容旧配置）；安全切点不拆 tool pair；超长单轮支持历史摘要+前缀摘要；fork/旁路返回主线时可选分支摘要并注入；压缩元数据记录 `tokensBefore`、usage、来源供 UI/审计 | [x] |
| W4 | P0 | 工具搜索与技能/MCP 披露：`loadedTools` 持久化到会话并随 fork 继承；`tool-search.ts` 升级为 BM25（含 schema 内文本与中文）；MCP 工具纳入按需披露，支持 namespace 过滤与 `select:` 精确加载；技能目录窗口冻结与偏差通知（`skill-catalog-window` 状态与提醒）；压缩/恢复时窗口重置 | [x] |
| W5 | P1 | `code` 工具编排增强：`ALLOWED_TOOLS` 扩到 bash、MCP/插件等已授权工具（走同一权限门/审批/hook）；调度器写工具独占、并行上限可配；子调用结构化事实（审批/截断/后台任务/错误）；审批等待暂停程序计时；桥接字节预算；saved scripts 目录/allowlist/sha256 与 `run_code({ path, args })` | [x] |
| W6 | P1 | 契约测试集：权限决策表、prompt cache/压缩请求形状与降级、compression checkpoint 校验与准入、code/PTC 子调用顺序与预算的确定性测试与 golden fixtures | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2 | 条目全 [x]，对应 Test plan 全 PASS |
| 2 | W3, W4 | 条目全 [x]，对应 Test plan 全 PASS |
| 3 | W5, W6 | 条目全 [x]，对应 Test plan 全 PASS |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 上下文单一 token 估算 | modified | `src/agent.ts:1653`、`src/controller.ts`、`desktop/renderer/src/components/agents/context-meter.tsx` |
| 压缩摘要无 schema 校验与准入 | modified | `src/compact.ts`、`src/agent.ts` |
| 压缩保留窗口按消息条数 | modified | `src/compact.ts:576` |
| fork/side 无分支摘要 | added | `src/fork.ts`、`src/compact.ts`、`src/controller.ts` |
| `loadedTools` 仅内存 | modified | `src/agent.ts:930,4869` |
| `tool_search` 仅内置 4 项 | modified | `src/tool-search.ts`、`src/prompt.ts`、`src/mcp.ts` |
| 技能目录每次重建 | modified | `src/skills.ts`、`src/prompt.ts` |
| code 工具仅 5 个文件工具 | modified | `src/code-runner.ts`、`src/agent.ts`、`src/prompt.ts` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 组件分解 | 构造含 system/memory/tools/skills/messages 的会话，读取快照 | 六类分项与 token 来源字段正确；provider usage 后来源为 anchored；压缩后回退估算 | `tests/context-usage.test.ts` | PASS |
| 2 (W2) | 协议校验 | 生成缺 section/多 section/正确 8 段摘要 | 缺段走 soft_fallback，完整标记 exact；校验失败不损坏会话 | `tests/compact-checkpoint.test.ts` | PASS |
| 3 (W2) | 候选降级与准入 | 构造超大图片/旧工具结果导致超预算 | 依次走候选，最终请求测量不通过则拒绝并给可读原因 | `tests/compact-checkpoint.test.ts` | PASS |
| 4 (W2) | host 投影 | 有 Todo/后台任务/子代理时压缩 | 投影进入 checkpoint 元数据，不依赖模型文本 | `tests/compact-checkpoint.test.ts` | PASS |
| 5 (W3) | token 窗口与切点 | 长工具结果用户轮/多轮历史 | 不拆 tool call/result 对；超长单轮拆成两段摘要；旧配置兼容 | `tests/compact.test.ts` 扩展 | PASS |
| 6 (W3) | 分支摘要 | fork/旁路返回主线 | 可选生成分支摘要并出现在新上下文，丢弃分支无副作用 | `tests/fork-branch-summary.test.ts` | PASS |
| 7 (W4) | 工具加载持久化 | 加载 lazy 工具→重启/恢复/fork | 已加载工具仍在请求中；未加载不出现；窗口变化可解释 | `tests/tool-search-persistence.test.ts` | PASS |
| 8 (W4) | MCP 渐进披露 | 配置多个 MCP 工具，用 namespace/select/关键词查询 | 默认不全量注入；检索命中；加载后可用；压缩后窗口重置 | `tests/mcp-disclosure.test.ts` | PASS |
| 9 (W4) | 技能目录窗口 | 会话中新增/修改/删除技能，连续多轮请求 | 目录字节在窗口内不变；偏差提醒进 user reminder；确认状态正确 | `tests/skill-catalog-window.test.ts` | PASS |
| 10 (W5) | code 工具扩展 | 通过 code 调 bash/MCP/写工具 | 走同一权限/审批/hook；写独占；审批等待不计时；超限有结构化原因 | `tests/code-tool.test.ts` 扩展 | PASS |
| 11 (W6) | 契约与 golden | 运行契约测试集 | 全部 PASS；固定 fixture 输出字节稳定 | `tests/conformance-*.test.ts` | PASS |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `npx tsx --test tests/context-usage.test.ts tests/compact-checkpoint.test.ts tests/compact.test.ts tests/fork-branch-summary.test.ts tests/tool-search-persistence.test.ts tests/mcp-disclosure.test.ts tests/skill-catalog-window.test.ts tests/code-tool.test.ts tests/prompt-cache.test.ts`
- `npm run build:core`

## Frozen checks
| 路径 | 为什么冻结 |
|---|---|
| 既有 `tests/prompt-cache.test.ts` 前缀/缓存断言 | 防止新上下文或目录变化破坏缓存前缀 |
| 既有 `tests/terminal-refusal.test.ts` 与权限测试 | 防止 code 工具扩展绕过权限/审批 |
| 验收测试文件（本批新增） | 实现阶段不得修改测试来迁就实现 |

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| QuickJS 替换 `node:vm` 与确定性重放 | 需新增依赖与打包评估，现有子进程隔离可用 | 出现重放/跨重启脚本需求时 |
| 远程环境 ExecutionEnv 化与 SSH daemon | 成本高，先借主机密钥流程 | SSH 成为完整工作目录需求时 |
| 全量会话树导航 | 需 UI 与存储配合，先做分支摘要 | 见长线计划 |

## Rollback
上下文快照与压缩 checkpoint 为新增模块与可选字段，可通过设置开关（默认兼容旧路径）关闭回退；`code` 工具扩展保留旧白名单开关。所有变更点保留旧行为分支，回滚以文件为单位：`src/context-usage.ts`、`src/compact.ts`、`src/tool-search.ts`、`src/skills.ts`、`src/code-runner.ts` 与对应接入行。

## 已知坑
- `src/agent.ts` 与 `src/controller.ts` 体量大且与其他任务共用，同一时刻只允许一个实现者修改；变更前先跑 `tests/prompt-cache.test.ts` 与 `tests/compact*.test.ts` 建基线。
- 压缩/技能目录变更极易破坏 prompt cache，所有新增内容必须放在稳定边界（system/tail 规则见现有 `harness-prefixes.ts`）。
- 测试必须能去掉实现后失败；不能只做源码字符串断言。
- 子代理不跑全量 `npm test`，只跑定向测试与 `tsc`。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|---|---|---|---|
| 阶段 1–2（实现） | 2026-12-21 | `npx tsc -p tsconfig.json --noEmit` exit 0；`npx tsx --import ./tests/fixtures/test-isolation.ts --test tests/context-usage.test.ts tests/compact-checkpoint.test.ts tests/compact.test.ts tests/compact-restore.test.ts tests/compact-route.test.ts tests/fork-boundary.test.ts tests/fork-branch-summary.test.ts tests/prompt-cache.test.ts tests/tool-search-persistence.test.ts tests/mcp-disclosure.test.ts tests/skill-catalog-window.test.ts tests/tool-search.test.ts tests/lazy-tools.test.ts tests/skills.test.ts` 全通过；`npm run build:core` exit 0 | 实现完成，待独立审查；W5/W6 未开工 |
| 阶段 3（W5/W6 实现） | 2026-12-21 | `src/code-runner.ts` 扩展子调用面/bash/MCP 工具、并行上限与写独占、结构化 facts、桥接预算、saved scripts；`src/agent.ts` 复用同一 executeTool 路径并接入审批/Pre/Post hook 暂停计时；`src/capability.ts` 能力抑制与 `src/tool-review.ts` 输入/结果审核端口；`tests/code-tool.test.ts` 扩展与 `tests/conformance-code.test.ts`、`tests/conformance-permissions.test.ts`、`tests/tool-review.test.ts` 通过（36/36）；`npx tsc -p tsconfig.json --noEmit` exit 0 | W5/W6 实现完成，待独立审查与全量回归 |
| 审查与收尾 | 2026-12-21 | `reviewer` 与 `guard` 审查（未打断）后修复：`code` 能力被抑制时禁止按名直接执行；PreToolUse `updatedInput` 在 code/skill/goal/team 调用中先于 gate/执行生效；工具审核端口拒绝输入时事件不再带原始参数、配置结果审核时关闭原始流式输出；补充契约与回归测试。`npx tsc -p tsconfig.json --noEmit` exit 0；全量测试 2195（2186 pass / 0 fail / 9 skipped）exit 0；`npm run build:core` exit 0；`node scripts/run-gates.mjs` 6/6 PASS | 审查发现全部处理，计划完成 |
