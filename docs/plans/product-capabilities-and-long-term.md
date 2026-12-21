# 产品能力与长线工程

- Status: done
- Plan date: 2026-12-21
- Risk: medium（跨数据层与 UI 的产品能力；部分条目拆为独立立项，本计划只做边界与首批可用切片）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
实现尚未覆盖的产品与长期工程能力：统一命令/动作与模板参数、会话分支与回退范围、后台工作与工作线/Library、浏览器核心抽取、数据版本化与备份、遥测/评测契约；原生沙盒、OAuth/租约与完整 SQLite 迁移明确为独立未来立项。成功标准：本批首批切片有明确接口、测试与文档；长线项有可执行设计边界，不一次性堆砌。

## Scope
- Must-have: W1–W4；长线条目 W5–W8 先落接口/契约与最小切片，完整平台化（原生沙盒、OAuth、SQLite）不在本批实现。
- Out of scope: 原生 OS 沙盒落地、OAuth 账号登录、全量数据库迁移；这些条目在本计划中只定义边界与触发条件。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 一次性引入 SQLite 替换全部文件存储 | 迁移风险与改动面过大，先做版本化/备份/恢复 |
| 立即实现所有工作线与 Library 的完整 UI | 先定义领域模型与最小存储/API，再评估 UI |
| 将浏览器工具重写为 headless Chrome 优先 | 桌面内置浏览器已可用，先抽 transport 与写账本 |
| 把 TUI 全面迁移为终端差分渲染组件体系 | 桌面为主战场，CLI 只做行级 diff 与同步输出（可选） |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P1 | 命令/动作与模板参数：统一 slash 命令/动作元数据（分类、可见性、旁路白名单、参数提示、缓存稳定），桌面 slash panel/TUI/旁路共用；模板参数支持 shell-like 引号、`$1/${N:-default}/${@:N:L}` 与参数补全；发送前展开预览 | [x] |
| W2 | P1 | 分支与回退体验：fork/旁路来源关系展示、分支标签；rewind 支持「仅对话 / 对话+文件」范围选择与预览；会话树节点模型/投影（先 API 与只读视图，编辑 overlay 后续） | [x] |
| W3 | P2 | 统一后台工作与工作线：后台任务/Worker/子代理状态统一投影（状态优先级、等待原因、工具计数）；用户停止级联取消并抑制通知、保留未读；Space/workline 实体（objective、projects、context.md、会话归属、交付物 Library）先落存储/API 与最小面板 | [x] |
| W4 | P1 | 浏览器核心与数据可靠性：抽出浏览器 transport/快照/ref 生命周期/写操作账本/对话框/可交互性模块，内置/Chrome/Edge 复用；会话/团队/记忆/调度文件加 schema 版本、迁移注册表、备份与损坏只读恢复；统一 retention 策略接入 `gc` | [x] |
| W5 | P2 | 遥测/评测契约（最小切片）：`TelemetryContext` 显式注入 + noop/内存收集器 + 热路径埋点（turn/tool/compact/retry）；轻量离线 eval runner（脚本化 provider、配对报告）；若未来上传，先定白名单 schema 与计数投影/分通道 opt-in | [x] |
| W6 | P2 | Profile 与凭据扩展（设计+最小实现）：`NEXON_PROFILE`/`--profile` 目录隔离与路径段校验（含 Windows 保留名）；凭据刷新跨进程锁/原子写接入；OAuth/lease 只留接口与设计文档 | [x] |
| W7 | OPT | 原生沙盒与可恢复删除（独立立项）：定义信任边界、Windows 优先回收站重写与宿主目标复核；网络出口代理与凭据 sentinel 方案评估 | [–] 本轮不做：平台工程量大，需单独安全立项 |
| W8 | OPT | 完整 SQLite/多端协议（ACP、Python SDK）：在 W5/W6 与 exec 协议稳定后评估 | [–] 本轮不做：依赖前面协议与迁移基线 |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2 | 条目全 [x]，对应 Test plan 全 PASS |
| 2 | W3, W4 | 条目全 [x]，对应 Test plan 全 PASS |
| 3 | W5, W6 | 条目全 [x]，对应 Test plan 全 PASS |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 命令/模板分散在 slash panel 与 `commands.ts` | modified | `src/commands.ts`、`desktop/renderer/src/components/slash-panel.tsx`、`src/tui.ts` |
| rewind/fork 无范围选择与分支关系 | modified | `src/controller.ts`、`src/fork.ts`、`desktop/renderer/src/panels/snapshots-panel.tsx` |
| 后台任务/团队/子代理分散面板 | modified | `src/tasks.ts`、`src/team*.ts`、`panels/*` |
| 浏览器工具单文件耦合 | modified | `src/tools/browser.ts`、新增 browser-core 模块 |
| 存储无统一版本/备份 | added | `src/session.ts`、`src/snapshot.ts`、`src/gc.ts` |
| 遥测/评测无契约 | added | `src/trace.ts`、`scripts/evals/` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 模板参数 | 输入 `/review "API 兼容性" a b` 与 `${2:-默认}` | 引号参数整体保留；默认值/切片正确；展开预览一致 | `tests/commands.test.ts` 扩展 | PASS |
| 2 (W1) | 动作/命令目录 | 桌面 slash panel、旁路、TUI 读取同一目录 | 旁路只出现白名单动作；提示/来源/可见性一致 | `tests/command-catalog.test.ts` | PASS |
| 3 (W2) | rewind 范围 | 修改文件后选择仅对话/对话+文件回退 | 对话与文件分别符合范围，预览差异准确 | `tests/rewind-scope.test.ts`、窗口探针 | PASS |
| 4 (W2) | 分支来源 | fork 后查看会话关系/标签 | 来源关系与标签可见，列表/搜索不重复 | 组件/服务测试 | PASS |
| 5 (W3) | 后台统一状态 | 同时后台任务、Worker、子代理；用户停止 | 状态优先级/等待原因正确；停止级联取消并压制通知，结果保留未读 | `tests/background-work.test.ts` | PASS |
| 6 (W3) | 工作线/Library | 创建 Space、关联会话、生成交付物 | context.md revision 递增；Library 按 space 分类列出 | `tests/workline.test.ts` | PASS |
| 7 (W4) | 浏览器写账本 | 写操作超时/网络失败后重试 | 不确定写被标记，不重复盲重试 | `tests/browser-core.test.ts` | PASS |
| 8 (W4) | 数据迁移备份 | 旧 schema 文件启动/损坏文件 | 迁移可恢复；损坏文件进入只读恢复并提示备份路径 | `tests/storage-migration.test.ts` | PASS |
| 9 (W5) | 遥测与 eval | 运行脚本化 turn 与离线 eval | 内存 span 树断言通过；配对报告缺失臂显式失败 | `tests/telemetry.test.ts`、`scripts/evals` | PASS |
| 10 (W6) | profile 隔离 | 设置 `--profile test` | 所有状态写入独立目录；非法名称拒绝 | `tests/profile.test.ts` | PASS |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `npx tsx --test tests/commands.test.ts tests/command-catalog.test.ts tests/rewind-scope.test.ts tests/background-work.test.ts tests/workline.test.ts tests/browser-core.test.ts tests/storage-migration.test.ts tests/telemetry.test.ts tests/profile.test.ts`
- `npm run build:core` 与 `npm run build:renderer`

## Frozen checks
| 路径 | 为什么冻结 |
|---|---|
| 既有 fork/side/rewind 边界与安全测试 | 防止回退范围或分支投影破坏原有安全边界 |
| 既有浏览器 URL/审批与 Guard 测试 | 防止 transport 抽取绕过权限/注入限制 |
| 数据迁移与备份验收测试 | 实现阶段不得修改判定标准 |

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 原生沙盒、Windows WFP/独立用户、凭据 sentinel 代理 | 需要分平台安全立项与独立审查 | 用户确认安全 roadmap 后 |
| OAuth 账号、短期 token lease broker | 无账号体系需求时价值有限 | 引入订阅账号或工具子进程隔离时 |
| ACP / Python SDK | 取决于 CLI 执行协议稳定 | 协议发布后 |
| 完整会话树编辑器/context-edit overlay | 先做投影与只读视图 | 会话树 API 稳定后 |

## Rollback
各条按文件边界独立：命令目录与模板（`src/commands.ts` + 前端面板）、rewind/分支（controller/fork/UI）、后台工作与工作线（新模块+面板）、浏览器核心（新目录+适配层）、存储迁移（新版本字段+旧读路径）。数据库/迁移改动保留旧文件读取，不删除原数据；profile 隔离通过默认目录不变保持兼容。

## 已知坑
- 与 `context-compaction-and-tools.md`、`exec-protocol-and-security.md` 共享 `src/controller.ts`/`src/agent.ts`/`src/server.ts` 的条目必须串行，不可并行派发。
- 工作线/界面改动涉及 UI 的由主智能体完成；子代理仅做存储/API 与测试。
- 原生沙盒、OAuth 属于安全高风险，未实现前不得以「接口占位」假装能力存在。
- 探索性 UI/存储功能先做最小可用切片并记录 `shortcut:` 触发条件。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|---|---|---|---|
| 阶段 1–2（部分实现） | 2026-12-21 | `npx tsc -p tsconfig.json --noEmit` exit 0；`npx tsx --import ./tests/fixtures/test-isolation.ts --test tests/browser-core.test.ts tests/browser-guard.test.ts tests/commands.test.ts tests/command-catalog.test.ts` 全通过 | 命令/动作目录与模板参数后端、浏览器核心抽取已完成；数据迁移/工作线/遥测/Profile 与前端接线未开工 |
| 阶段 1–3（实现） | 2026-12-21 | 新增 `src/branch-tree.ts`、`src/background-work.ts`、`src/workline.ts`、`src/profile.ts`、`src/storage-format.ts`、`src/telemetry.ts`、`src/eval-runner.ts`；rewind scope / 分支标签 / 会话树 / 后台工作 / Spaces / 存储迁移备份 / `--profile` / 遥测与 eval 接线；前端 slash 目录+展开预览、Checkpoints 范围选择、分支 chip 与标签编辑、分支树只读视图、统一后台工作面板、Spaces 面板；`npx tsc -p tsconfig.json --noEmit` 与 renderer `tsc -b` exit 0；定向测试 `tests/rewind-scope.test.ts`、`tests/branch-tree.test.ts`、`tests/background-work.test.ts`、`tests/workline.test.ts`、`tests/profile.test.ts`、`tests/storage-migration.test.ts`、`tests/storage-callers.test.ts`、`tests/telemetry.test.ts`、`tests/telemetry-hotpath.test.ts` 通过 | W1–W6 实现完成，待独立审查与全量回归；W7/W8 仍为本轮不做 |
| 审查与收尾 | 2026-12-21 | `reviewer` 与 `guard` 审查（未打断）后修复：profile 在 daemon 子进程不再重复应用、CLI 帮助补充 `--profile`、探针/测试/mcp/桌面端统一 profile home；后台工作汇总增加 `undelivered`（含 notice-owed）并用于消息区计数；Spaces 保存 context 冲突时保留编辑草稿；存储迁移并发冲突与只读诊断补齐；回归测试通过。全量测试 2195（2186 pass / 0 fail / 9 skipped）exit 0；`npm run build:core` / `npm run build:renderer` exit 0；`node scripts/run-gates.mjs` 6/6 PASS；真实窗口探针 6/6 PASS | 审查发现全部处理；W7/W8 明确为本轮不做，计划完成 |
