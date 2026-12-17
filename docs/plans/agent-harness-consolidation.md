# Agent harness 巩固与交互去入场动画

- Status: done（W1–W13 已实现，通过测试、真实窗口探针与两轮独立审查）
- Plan date: 2026-12-17
- Risk: medium-high（并行工具执行、上下文注入、权限过滤、压缩与提示词均在 agent 主循环；修改面大，需真实窗口与回归测试）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目。`[~]` 表示已改未审，`[x]` 表示已验证并通过审查。

## Goal / Why
用户 2026-12-17 同意把 A/B/C 三组全部条目写入计划并执行，同时要求“组件不要打开就有入场动画（例如 message scroll）”。

目标是巩固本地优先 agent harness：
1. 并行安全工具、最后一步收尾、参数校验、权限过滤、项目说明注入；
2. 压缩渐进裁剪、压缩保留运行中状态、按可用工具生成提示词、重试可观测；
3. MCP/自定义工具权限策略、统一停止原因、复用现有 review 工具承担中途咨询。

特别约束：`maxTurns=0` 在 Nexon 表示**不限制轮次**（由上下文大小管理），只有有限 `maxTurns > 0` 才触发“最后一步收尾”，绝不能给无限模式强加轮次上限。

## Scope
- Must-have:
  - W1 并行只读工具执行（core + UI 按 callId 关联）
  - W2 有限轮次上限前的最后一步收尾（`maxTurns > 0` 才启用；`maxTurns = 0` 永不因轮次触发）
  - W3 外部/MCP 工具参数校验与可行动错误
  - W4 必然被策略拒绝的工具不提供给模型
  - W5 项目说明文件自动注入与变更刷新（仅已信任目录、大小上限、标签转义）
  - W6 压缩渐进裁剪（摘要输入按级别裁剪，溢出回退尺寸逐步缩小）
  - W7 压缩后保留运行中工作状态（运行中的后台子代理等）
  - W8 提示词按实际提供的工具生成（工具面与指引一致）
  - W9 重试可观测（retry 事件进入会话事件流，订阅者可读，不持久化）
  - W10 MCP/自定义工具权限策略（auto / always_ask / always_allow，叠加现有规则与硬拒绝）
  - W11 统一停止原因字段 `stop_reason`（保留旧 status 兼容）
  - W12 中途咨询复用现有 `review` 工具（不新增重复工具；明确提示与入口）
  - W13 组件打开不再播放入场动画（优先 message scroller / 消息与首屏外壳）
- Out of scope:
  - 云任务、appshots、异步压缩（用户已明确后续再做）
  - 迁移到其他 agent 架构/数据库/响应式框架
  - provider 原生压缩窗口、云端托管部署/记忆库/隧道
  - 完整多智能体 coordinator/workflow 编排

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 把所有工具调用都并行 | 写文件、bash、审批与 hook 有顺序和副作用；只并行无副作用的只读工具 |
| 对 `maxTurns=0` 也做轮次收尾 | 0 是“不限制”，由上下文压缩与停滞守卫管理；强加轮次上限会改变既有语义 |
| 把新增能力做成新设置页/新依赖 | 尽量复用现有权限规则、工具列表与设置；不引入新运行时依赖 |
| 关闭所有动效（含 hover/展开/流式） | 只去除“组件打开时的入场动画”，保留必要的反馈动效与展开过渡 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 无审批的只读内置工具（read/grep/find/session_search）同一回复内并行执行；有副作用、审批、网络读取、agent/skill/tool_search/code 仍串行；tool 事件带 callId，adapter/UI 保留真实 callId，结果按原调用顺序写入 transcript；PreTool/PostTool hook 随调用并发执行（记录为取舍），中断/失败隔离 | [x] |
| W2 | P1 | `maxTurns > 0` 且即将达到上限时进入最后一步：`toolChoice: none`，追加收尾提示（总结已完成/未做/下一步）；`maxTurns = 0` 不触发；最后一步跳过 final 自动复核；保留 stalled 收尾与 token/cost 停止 | [x] |
| W3 | P1 | 外部/MCP 工具执行前按声明 schema 校验参数；错误列出字段、期望、实际 JSON，并提示修正后重调；校验不通过不执行工具；字段检查走 `Object.hasOwn`，序列化异常有兜底 | [x] |
| W4 | P1 | 设置中静态整工具 deny 规则（及 disabled 工具）不再出现在 offered 工具列表；code/skill_search 同样隐藏；执行侧仍保留拒绝兜底；带 match 的局部 deny 不隐藏工具；非门控工具（agent/send_message/goal/review/tool_search）不隐藏 | [x] |
| W5 | P1 | 已信任目录的 AGENTS.md/CLAUDE.md 内容自动注入尾部上下文块，单文件/合计限额、路径与优先级声明、标签转义；拒绝符号链接与凭证路径；每轮刷新列表与内容；未信任目录不注入 | [x] |
| W6 | P1 | 摘要输入按级别渐进裁剪（保留全量→截断工具输出→去工具输出→仅用户文本→省略）；连续 overflow 时摘要保留预算按 `[1, 0.5, 0.35, 0.25, 0.2]` 递减；不改变现有摘要格式测试 | [x] |
| W7 | P1 | 压缩恢复后附带运行中工作状态（运行中的子代理，字段做单行与标签转义），避免压缩后重复启动或遗忘 | [x] |
| W8 | P1 | `RUNTIME_PROMPT` 按实际提供工具生成工具清单、on-demand 列表与相应指引；设置变化后下一轮重建 system prompt；默认参数保持现有测试兼容与 150–450 词上限 | [x] |
| W9 | P1 | provider 重试事件转为会话事件流 `retry` 事件，携带 reason/attempt/maxRetries，订阅者可观测；不写入模型上下文、不持久化、不改变页面显示 | [x] |
| W10 | P1 | 工具策略设置 `tool_policies`：`auto`（沿用现有模式/规则/自动复核）、`always_ask`（强制审批）、`always_allow`（仅把非 plan 模式会问的动作改为放行，硬拒绝/凭证/沙箱/plan 仍生效）；服务端校验，拒绝 `*`/原型名/非门控工具，TUI 同样生效；UI 只为门控工具提供每工具策略 | [x] |
| W11 | P1 | `turn_end` 增加归一化 `stop_reason`：completed / cancelled / requires_action / limit_reached / error；旧 `status` 保留；页面不因新字段变化 | [x] |
| W12 | P1 | 中途咨询继续由现有 `review` 工具承担（更新工具说明/提示使其覆盖“改方案前/卡住时咨询”）；不新增重复 advisor 工具 | [x] |
| W13 | P1 | 去掉组件打开时的入场动画：MessageScroller 跳跃按钮、消息导航 ticks 与预览卡、活动行、斜杠面板、命令面板、抽屉、居中弹层、撤回/图片预览与提示条等打开瞬间不播放入场；保留 hover、展开、退出与流式反馈 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1–W5 | 核心与渲染层类型检查通过；相关单测通过；并行执行/参数校验/权限过滤/说明注入有回归测试 |
| 2 | W6–W12 | 核心单测通过；提示词词数不超限；权限策略服务端校验与 UI 可用 |
| 3 | W13 | 渲染层构建通过；真实窗口确认打开页面/切换会话时无入场动画，消息滚动与阅读不受影响 |
| 4 | 收尾 | 全量核心测试通过；真实窗口探针通过；一轮独立审查（reviewer + guard）通过 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 多个工具调用串行执行 | modified | `src/agent.ts`、`desktop/renderer/src/App.tsx` |
| 无限轮次被误加最后一步 | prevented | `src/agent.ts` |
| 外部工具参数不校验/错误不具体 | modified | `src/agent.ts`、新校验模块、`src/mcp.ts` |
| 静态 deny 工具仍出现在工具清单 | modified | `src/agent.ts`、`src/policy.ts`/`src/permission-rules.ts` |
| 项目说明只给路径不注入 | modified | `src/instructions.ts`、`src/agent.ts`、`src/controller.ts` |
| 压缩输入不裁剪/压缩后丢失运行中状态 | modified | `src/compact.ts`、`src/agent.ts` |
| 提示词固定列全量工具 | modified | `src/prompt.ts`、`src/agent.ts` |
| 重试不可见 | modified | `src/agent.ts`、`src/controller.ts` |
| 无每工具策略设置 | modified | `src/session.ts`、`src/server.ts`、`src/policy.ts`、`src/agent.ts`、设置页 |
| `turn_end` 只有 status | modified | `src/agent.ts`、`src/controller.ts` |
| 组件打开播放入场动画 | modified | `desktop/renderer/src/components/agents/*`、`App.tsx` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|---------|------|----------|------|
| 1 (W1) | 并发只读与顺序写 | 同一回复含多个 read/grep 与 write/审批 | 只读并发、写串行；结果按调用顺序；事件按 callId 归属 | 单测 + 真实窗口 | PASS：hook 延时证明两 read 同时执行；transcript 顺序正确；adapter/App 保留真实 callId 并补单测 |
| 2 (W2) | 最后一步 | `maxTurns=2` 与 `maxTurns=0` 各跑多工具回复 | 有限上限进入收尾禁工具并提示；0 不上限、不触发收尾 | 单测 | PASS：`maxTurns=3` 末次 `toolChoice:none`、执行 2 次工具、状态 max_turns；`maxTurns=0` 无收尾提示 |
| 3 (W3) | 参数校验 | MCP 工具缺必填/类型错/多余字段 | 不执行工具；错误含字段、期望、实际与修正提示 | 单测 | PASS：缺必填/类型/多余字段均列明，server 仅收到合法调用；原型键与序列化异常已加固 |
| 4 (W4) | 工具隐藏 | 整工具 deny 规则、匹配型 deny、disabled 工具 | 整工具 deny 不出现在 offered；局部 deny 仍出现且执行被拒 | 单测 | PASS：整工具 deny 隐藏、带 match 保留；code/skill_search 隐藏，非门控工具仍 offered |
| 5 (W5) | 说明注入 | 受信任 AGENTS.md/CLAUDE.md、超限文件、未信任目录、标签注入 | 内容注入尾部块并转义；超限截断；未信任不注入 | 单测 + 真实窗口 | PASS：内容注入/转义/截断/第二轮刷新/符号链接跳过均通过；controller 每轮刷新列表与内容 |
| 6 (W6) | 压缩裁剪 | 长 transcript 含大工具输出、连续 overflow | 摘要输入按级别裁剪；预算递减；摘要仍可用 | 单测 | PASS：aggression 2 裁剪工具输出且跳过共享前缀；overflow 回退步长 `[1,0.5,0.35,0.25,0.2]`；auto-compact 现有测试通过 |
| 7 (W7) | 压缩状态 | 有运行中子代理时 fold | 恢复上下文含运行中工作说明 | 单测 | PASS：恢复消息含 `<nexon:running_work>` 与转义后的子代理信息 |
| 8 (W8) | 动态提示词 | 不含 computer/browser/agent 的工具面 | 清单与指引一致；默认参数仍 150–450 词 | 单测 | PASS：最小工具面只列 bash/read 且无 computer 指引；默认提示词不变；禁用惰性工具后下一轮提示词刷新 |
| 9 (W9) | retry 事件 | 脚本化 provider 首发 500 后成功 | 会话收到 retry 事件（reason/attempt/maxRetries） | 单测 | PASS：agent 与 SessionController 事件流均收到 retry；不进入 transcript |
| 10 (W10) | 工具策略 | 设置 always_ask/always_allow/auto；校验非法值；硬拒绝仍拒绝 | auto 沿用原行为；always_ask 必问；always_allow 不放行硬拒绝；UI 可设 | 单测 + 真实窗口 | PASS：API 校验/保存、always_allow 放行 ask、deny 仍拒绝、plan 不让 always_allow、`*`/原型名/非门控拒绝；真实窗口 Tools 页有每工具策略 |
| 11 (W11) | stop_reason | done/interrupted/maxTurns/error/token budget 等 | stop_reason 枚举正确，旧 status 不变 | 单测 | PASS：映射函数与 agent/controller turn_end 事件校验 |
| 12 (W12) | 咨询入口 | 开启按需复核时查看 review 工具说明与提示词 | 覆盖中途咨询场景，不增加重复工具 | 单测 | PASS：`REVIEW_NOTE`/`REVIEW_TOOL` 明确 mid-turn advisor，未新增重复工具 |
| 13 (W13) | 打开无入场动画 | 启动/切换会话/打开设置与面板，采样首帧元素 | 无 opacity/translate/scale 入场；滚动正常 | 真实窗口探针 | PASS：打开会话无 thread 动画、导航 ticks/preview 无入场动画；设置 Tools 页策略可见 |

## Verification commands
- `npx tsc --noEmit -p tsconfig.json && npx tsc -b desktop/renderer`
- 定向单测（相关新建/既有 test 文件）
- 真实窗口探针（隔离 home/user-data，启动前说明，只按 PID 结束）
- 全量核心测试（排除 `computer.test.ts`，另单独 `--test-force-exit`）

## Rollback
各 W 项独立：并行执行可退回串行循环；收尾步仅由有限 maxTurns 触发可关闭；说明注入/压缩裁剪/动态提示词/策略均可按开关或条件回退；UI 入场动画为组件默认值改动可单点还原。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 计划 | 2026-12-17 | 读现有 agent 循环、iterate 工具、权限规则、压缩、说明文件、设置与渲染层动画代码 | 进入实现 |
| 实现 | 2026-12-17 | 完成 W1–W13 与对应单测、真实窗口探针；全量核心 1583 通过 / 0 失败 / 6 跳过；computer 15/15；animation/fold 探针 4/4、5/5 | 进入独立审查 |
| 审查 | 2026-12-17 | reviewer 首轮 REQUEST_CHANGES（P1：adapter/App 把并行工具事件 callId 覆盖为合成序号，工具行会错配；另指出 W8 提示词命名被禁用惰性工具、W2 最后一步后仍跑 final review、W6 回退步长过缓、W9 仅事件流可见、TUI 未读取策略等）；guard 首轮发现 P1 说明文件注入跟随符号链接、P2 策略通配/非门控/plan 语义、P3 校验与转义问题。已修复：adapter/App 优先保留真实 callId 并补单测；prompt 只命名可加载工具并在设置变化后重建 system prompt；最后一步跳过 final review；overflow 步长 `[1,0.5,0.35,0.25,0.2]`；retry 进入 controller 事件流；说明文件 lstat 拒绝符号链接并排除凭证路径；`running_work` 字段转义；工具策略拒绝 `*`/原型名/非门控工具、大小写无关、plan 不受 always_allow 影响，UI 隐藏非门控选择并防并发覆盖；TUI 同策略；tool-args 边界加固 | 复审通过（reviewer APPROVE_WITH_COMMENTS、guard PASS），无阻塞项；标 `[x]` |
| 审计跟进 | 2026-12-17 | 核对全部借鉴项与 W1–W13 已接线；修复导入后刷新、导入指令校验/加锁/原子写、全局说明符号链接/有界读取/转义、隐藏 JSON 配置发现、`skill_search` 未知精确名称、并行 read 策略审批串行、自动复核截断回退人工审批、最后一步收尾文本保留；diff 长行自动换行并通过真实窗口探针（4/4）；独立审查第 1 轮发现超长全局说明保存截断、CRLF 去重、不可读文件覆盖、裸 Agent/TUI 并发审批、长命令复核截断等问题，已全部修复，第 2 轮 reviewer APPROVE_WITH_COMMENTS、guard PASS；定向导入/审批/并行/全局说明 33/33；全量核心 1611 项 1605 通过 / 0 失败 / 6 跳过；computer 15/15 | 完善，无未落地借鉴项 |
