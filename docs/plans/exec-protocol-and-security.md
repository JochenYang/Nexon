# 机器协议、设置契约与安全硬化

- Status: done
- Plan date: 2026-12-21
- Risk: high（公共 CLI 契约、设置 Schema/项目级配置、权限与凭据、插件供应链；涉及安全与兼容面）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
把 Nexon 对外可编程面与配置/插件/权限边界做成可验证契约：稳定 JSONL 执行协议与 SDK、设置单一 Schema 与项目级覆盖、Hook JSON 中间件与仅展示消息通道、权限决策源排序与审批后复核、插件 Schema/校验器/摘要向量、凭据存储与进程所有权加固。成功标准：协议有版本号与退出码测试；设置/插件校验单一来源；安全面经独立审查无阻塞发现。

## Scope
- Must-have: W1–W6。
- Out of scope: 账号 OAuth/lease broker（见 `product-capabilities-and-long-term.md`）；完整事件信封迁移（先兼容适配，见 Deferred）；全量 SQLite 迁移（Deferred）。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 另起一套 HTTP/SSE 协议替代现有服务 | 桌面端依赖现有 SSE，先增加 CLI 标准输出协议并兼容复用 controller |
| 只写文档约束插件字段 | 需要运行时、CI 与作者共用同一校验器，否则会漂移 |
| 用宽松未知字段策略保留兼容而不报告 | 新字段应给出诊断/警告，破坏性字段需显式拒绝 |
| 在 Hook 中放开任意 JSON 修改而不设边界 | 保留 fail-closed 默认，并只开放显式字段与作用域 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 机器执行协议：`nexon exec`/运行模式支持 `--output-format text/json/stream-json`、`--output-schema`、`--output-last-message`；固定 `schemaVersion` 结果信封（status/output/error/model/usage/duration/sessionId/turnId）与稳定退出码；薄 TS SDK 解析 CLI 不读内部状态；补协议版本与错误分类测试 | [x] |
| W2 | P0 | 设置单一 Schema 与项目级覆盖：建立单一配置 schema 派生类型/校验/默认值/JSON Schema/设置页元数据/启动诊断；受信任的 `.nexon/settings.json` 覆盖用户级设置（标量深合并，数组资源支持 `+/-` 增量）；设置页显示来源徽标、默认值与「恢复继承值」 | [x] |
| W3 | P1 | Hook 中间件与仅展示消息：Hook stdout JSON 协议支持 `decision`、`updatedInput`、`additionalContext`、`replaceResult`；`systemMessage` 只进展示历史不进模型上下文/压缩/导出；保留 fail-closed、超时/输出上限与信任门；补隔离测试 | [x] |
| W4 | P1 | 权限与工具策略硬化：明确权限决策源顺序（deny 优先、旁路/自动放行降级为一次 ask、审批后 `policy_recheck`、审批不可用 fail-closed）；按模型能力抑制冗余工具；可选工具参数/结果审核端口与指标；更新审批卡文案 | [x] |
| W5 | P0 | 插件与凭据契约：插件 manifest JSON Schema + 零依赖校验器 + `sha256-tree-v1` content digest + 测试向量（保留旧 manifest 读取）；凭据存储统一模块（私有目录权限/原子写/跨进程锁）；daemon 锁文件加启动时间令牌 | [x] |
| W6 | P1 | 契约与安全测试：权限决策表、请求/事件信封兼容、插件校验器与向量、凭据权限/锁并发、Hook 隔离的确定性测试与 golden fixtures | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W5 | 条目全 [x]，对应 Test plan 全 PASS |
| 2 | W2, W3 | 条目全 [x]，对应 Test plan 全 PASS |
| 3 | W4, W6 | 条目全 [x]，对应 Test plan 全 PASS |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| CLI 无稳定 JSON 结果协议 | modified | `src/cli.ts`、新增 `src/exec-protocol.ts`、`sdk/` |
| 设置仅全局文件与分散校验 | modified | `src/session.ts:1470-1501`、`src/server.ts`、`settings/` |
| Hook 仅阻断/记录 | modified | `src/hooks.ts`、`src/controller.ts` |
| 权限无审批后 recheck/旁路降级 | modified | `src/policy.ts`、`src/controller.ts`、`src/agent.ts` |
| 插件 manifest 未知字段忽略 | modified | `src/plugins.ts`、`schemas/`、`scripts/validate-plugin.mjs` |
| 凭据/服务锁未统一 | modified | `src/providers/store.ts`、`src/web.ts`、`desktop/app-main.js` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | JSON 输出协议 | 用脚本化模型执行 `nexon exec --output-format stream-json` | 事件逐行 JSONL 且最后有稳定结果信封；版本/退出码正确；非法 `--output-schema` 有结构化错误 | `tests/exec-protocol.test.ts` | PASS |
| 2 (W1) | SDK 续跑 | SDK 启动 turn、读取 sessionId、resumeThread 再运行 | 不读内部文件，错误分类正确，取消后进程清理 | `tests/sdk.test.ts` | PASS |
| 3 (W2) | 设置 schema 与项目覆盖 | 用户设置+项目 `.nexon/settings.json` 冲突/增量 | 有效值合并正确；未信任项目不加载；非法字段有诊断 | `tests/settings-schema.test.ts` | PASS |
| 4 (W2) | 来源与恢复继承 UI | 设置页查看项目覆盖项并点恢复继承 | 显示来源徽标；恢复后删除项目键并回到用户值/默认值 | 组件测试/窗口探针 | PASS |
| 5 (W3) | Hook JSON | PreToolUse 返回 updatedInput/decision，PostToolUse 返回 systemMessage | 参数按协议生效；systemMessage 只在展示历史且不进模型/压缩/导出 | `tests/hooks.test.ts` 扩展 | PASS |
| 6 (W3) | Hook fail-closed | Hook 超时/非法 JSON/非零退出 | 默认拒绝工具；错误可读且不污染对话 | `tests/hooks.test.ts` 扩展 | PASS |
| 7 (W4) | 权限顺序 | deny 来源、旁路自动放行、审批中策略变化 | deny 永远胜出；旁路降级 ask；审批后 recheck 拒绝 | `tests/policy.test.ts` 扩展 | PASS |
| 8 (W5) | 插件校验器与向量 | 校验合法/非法 manifest、未知字段、路径越界、digest 不符 | 校验器退出码与诊断正确；运行时复用同一规则；旧插件兼容 | `tests/plugin-schema.test.ts`、`test-vectors/` | PASS |
| 9 (W5) | 凭据与锁 | 非私有权限文件、并发刷新、进程重启租约 | 权限异常显式失败；刷新串行；锁文件 startToken 防止 PID 复用 | `tests/credential-store.test.ts` | PASS |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `npx tsx --test tests/exec-protocol.test.ts tests/sdk.test.ts tests/settings-schema.test.ts tests/hooks.test.ts tests/policy.test.ts tests/plugin-schema.test.ts tests/credential-store.test.ts`
- `node scripts/run-gates.mjs`
- `npm run build:core` 与 `npm run build:renderer`（涉及 UI 时）

## Frozen checks
| 路径 | 为什么冻结 |
|---|---|
| 既有安全/权限测试（`tests/terminal-refusal.test.ts`、策略与凭据相关测试） | 防止硬化改变既有安全保证 |
| 本批新增验收测试与测试向量 | 实现阶段不得修改判定标准 |
| 现有插件安装/市场测试 | 确保旧 manifest 兼容不被收紧字段破坏 |

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 统一事件信封与 `ACTION_REQUIRED` 全面迁移 | 需与桌面 SSE/控制器同步迁移，先以兼容适配层处理 | 桌面与 CLI 共享协议统一时 |
| ACP server | 依赖 CLI exec 协议稳定后再评估 | SDK/CLI 稳定后 |
| OAuth 账号与短期 lease broker | 需账号体系与工具子进程隔离需求 | 见长线计划 |
| 原生系统沙盒 | 平台工程量高，独立立项 | 见长线计划 |

## Rollback
CLI 新输出格式为新增选项，旧输出保持默认；设置 Schema 与项目覆盖通过开关/兼容读旧全局设置回退；Hook JSON 协议向后兼容旧退出码语义；插件校验器提供兼容模式。安全硬化每项变更保留既有测试与开关，可按文件回退（`src/cli.ts`、新增协议文件、`src/session.ts`、`src/hooks.ts`、`src/policy.ts`、`src/plugins.ts`、`src/providers/store.ts`）。

## 已知坑
- W2 与并行 UI 设置任务共用设置页与六语言文案，需按文件分批合流，避免同时修改 `settings/`。
- W4 修改 `src/controller.ts`/`src/agent.ts` 前必须先完成批次二内核任务，避免写冲突。
- 插件字段收紧需先保留兼容读取，非法未知字段以诊断告警为主，避免旧市场插件瞬间失效。
- 安全面完成后必须经 `reviewer` + `guard` 独立审查。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|---|---|---|---|
| 阶段 1–2（实现） | 2026-12-21 | `npx tsc -p tsconfig.json --noEmit` exit 0；`npx tsx --import ./tests/fixtures/loopback-port.ts --import ./tests/fixtures/test-isolation.ts --test tests/exec-protocol.test.ts tests/sdk.test.ts tests/hooks-middleware.test.ts tests/hooks.test.ts tests/hooks-isolation.test.ts tests/hooks-api.test.ts tests/plugin-schema.test.ts tests/plugins.test.ts tests/plugin-interface.test.ts tests/plugin-capabilities.test.ts tests/plugin-agents.test.ts tests/plugin-marketplace.test.ts tests/plugin-upstream.test.ts tests/plugin-catalogue.test.ts tests/credential-store.test.ts tests/service-lock.test.ts tests/web-record.test.ts tests/web-background.test.ts tests/provider-store.test.ts tests/settings-schema.test.ts tests/settings-entries.test.ts tests/settings-strings.test.ts` 全通过 | 实现完成，待独立审查（含 guard）；W4/W6 未开工 |
| 阶段 3（W4 切片） | 2026-12-21 | 新增 `src/permission-gate.ts` 与 `tests/permission-gate-hardening.test.ts`：`resolveGateAction` 固定顺序、旁路分支 fail-closed、审批后重跑策略；controller 接入；`npx tsc -p tsconfig.json --noEmit` exit 0；`npx tsx --import ./tests/fixtures/loopback-port.ts --import ./tests/fixtures/test-isolation.ts --test tests/permission-gate-hardening.test.ts tests/harness-consolidation.test.ts tests/mcp-disclosure.test.ts tests/tool-search-persistence.test.ts tests/approval-reuse.test.ts` 通过 | W4 的决策顺序/旁路/审批后复核已实现；模型能力抑制与可选内容审核端口未做，W5/W6 仍未开工 |
| 阶段 3（W4/W6 补齐） | 2026-12-21 | `src/capability.ts` 能力抑制表与 Agent 工具面接线、`src/tool-review.ts` 可注入审核端口与指标、`tests/conformance-permissions.test.ts`/`tests/tool-review.test.ts` 通过；设置项目覆盖增加 `DELETE /api/settings/override` 与设置页恢复继承值入口；`npx tsc -p tsconfig.json --noEmit` exit 0；`node scripts/run-gates.mjs` 6/6 PASS | W4/W6 实现完成，待独立审查 |
| 审查与收尾 | 2026-12-21 | `guard` 与 `reviewer` 审查（未打断）后修复全部阻塞项：项目 `.nexon/settings.json` 禁止覆盖 `default_mode`/`review_mode`/`auto_review_approvals`；权限裁决顺序改为终态拒绝 > 规则（allow 仅回应 ask）> 旁路写拒绝 > 策略；TUI 增加文件夹信任/重叠门禁、审批后规则与策略复核、仅可信项目命令；hook 旧式 `[` stdout 兼容且非法 JSON 仍 fail-closed；profile 仅 daemon 子进程解析一次；迁移写入加文件锁并报告并发冲突；`doctor` 与 `/api/state` 暴露 session storage 诊断；项目设置读写做真实路径/类型/大小校验与加锁；daemon 停止前用 `/api/ping` 的 `startToken` 核对身份；工具审核拒绝事件脱敏、流式输出在结果审核前不泄露。回归测试与全量测试 2195（2186 pass / 0 fail / 9 skipped）exit 0；`npm run build:core` / `npm run build:renderer` exit 0；`node scripts/run-gates.mjs` 6/6 PASS；真实窗口探针 6/6 PASS | 安全与审查发现全部处理；Workline 交付物路径仅作展示元数据不参与文件读写，保留现状并记录 |
