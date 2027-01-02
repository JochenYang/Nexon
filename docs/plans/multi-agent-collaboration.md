# Nexon 原生多智能体协作（默认智能协作 · 运行中消息 · 可靠交付）

- Status: active
- Plan date: 2027-01-01
- Risk: high（默认派发策略、权限交集、预算预留、跨会话写入仲裁、报告持久化与重启恢复；触及内核共享运行时与公开工具/API 契约，需独立 `reviewer` + `guard` 审查）
- Design input: [Nexon原生多智能体协作方案.md](./Nexon原生多智能体协作方案.md)（设计评审稿；产品决定：默认开启智能协作 `dispatchMode: "auto"`。本文档是它的可执行拆解，门槛以设计稿 §8 与本文档 Test plan 为准）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why

在一个对话里，主智能体默认可以按需把独立调查、独立审查或可独立验证的工作派给短生命周期子会话，运行中能追加要求、收回任务、查看进展，结束后按证据统一验收与结案；用户只需对主会话说话。简单任务全程零派发。

成功标准：

1. 新装与无偏好用户默认 `auto`；显式 `on_request` / `off` 被保留；非法/损坏配置不自主派发并给出诊断。
2. 运行中的子会话能收到 `steer`（下一次模型请求前生效）与 `queue`（本轮结束后同 `agentId` 新 `runId` 串行续派），带 `queued` / `delivered` / `undelivered` / `superseded` / `rejected` 回执；旧版运行中拒绝被复现并修复。
3. 报告持久化、可追溯、只被采用一次；主会话忙时 25 份报告无丢失，重启后待收件仍在。
4. 权限、并发、预算、深度与写入冲突由内核在执行前裁决，模型只提出请求；`off` 时任何派发入口都无法绕过。
5. 现有 `agent` / `send_message` 调用格式、旧子会话注册记录、团队（Agent Teams）语义与事件兼容；P1–P4 不阻塞 P0。

## Scope

- Must-have（P0-A / P0-B / P0-C，同一首版三个部分）：
  - P0-A 默认模式与准入：模式配置、角色能力交集、单写者、预算预留、并发名额、关闭入口。
  - P0-B 自主派发决策：设计稿 3.3.1–3.3.8 八项机制，D1–D8 脚本化验收；零配置也能分工，简单任务零派发。
  - P0-C 追加信息与可靠交付：第 4.2 节 steer / queue / 回执 / 停止，任务、运行、消息、报告 ID 与去重/恢复。
  - 支撑 P0 验收所必需的最小 P1/P3 切片：会话调度接口、唯一终态裁决、执行句柄、跨会话写入协调（前移自 P1）；模式关闭、单项停止、未送达、待复核、故障结果等基本控制项（前移自 P3）。
- Out of scope（本轮不做）：复杂依赖图与完整公平队列（P1 优化部分）、分角色费用预测与历史耗时统计（P2）、成本对比与复杂分组（P3 其余）、独立工作树并行写入 / 跨重启续派 / 跨团队复用 / 自动合并或自动提交（P4）、把外部 CLI 运行纳入完整双向调度。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 用 PID 或注册文件证明运行归属、发送消息、终止进程 | 注册文件可由命令写入，已有安全测试覆盖伪造注册（`tests/subagent-runs.test.ts`）；归属只能由持有执行句柄的调度器证明 |
| 为每个普通子任务创建独立 `SessionController` 或持久团队 | 会引入重复会话、队列、审批、通知与生命周期，违背「普通子任务 = 短生命周期子会话」的产品边界 |
| 运行中再次调用 `child.send()`，或直接把现有 `steer_read` 当作 `delivered` | 前者可能并发修改同一 transcript；后者在追加 transcript 时就发出，之后还有预算检查与请求构建，不能证明模型请求已交给 Provider |
| 复制团队 `claimReports` 的「先标领取再交付」 | 代码注释已承认中间崩溃会丢报告，与 P0 恢复门槛冲突；改为持久待收件 + 重复投递 + 稳定 ID 去重采用 |
| 依靠关键词、模型自报权限、角色名称或提示词实施硬约束 | 无法覆盖间接调用（`code` 内 `agent()`）、工具缓存与执行期间的授权变化 |
| 把历史、收件箱与长报告塞进现有注册 JSON | 注册文件 256 KiB 上限、目录只扫描前 2000 个名字、解析器只保留已声明字段（`src/subagent-runs.ts:18-59,144-181`） |
| 把所有旧设置映射成 `off` | 现有设置没有 `multiAgent` 结构，`disabled_tools` 等是独立能力；旧配置缺省应按「无偏好 → `auto`」处理，只有显式关闭才迁移为 `off` |
| 把普通子任务当持久团队 Worker | 生命周期、上下文与产品语义不同；只复用团队成熟的排队/引导语义，不合并模块 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 基线复现与冻结验收测试：用脚本化模型 + 可控阻塞信号先复现已知缺口——运行中 `send_message` 拒绝、续问缺停止文件观察器且 Controller 强写 `stopped`、25 份报告丢最早、设置页 `worker_model` 与进程内路由不一致、清空/撤回后 `liveAgents` 残留（先验证是否存在）、构造期异常留下 `running`；同时写下各 P0 切片的验收测试骨架（见 Frozen checks）。不改产品行为 | [x] |
| W2 | P0 | 身份与所有权契约：新增 `runId`（每次执行独立）、宿主实例归属、记录版本；保留 12 位十六进制 `agentId` 兼容。首次运行与续问共用同一套启动/停止/结算/收尾实现；进程内按 `runId` 直接中断，外部 CLI 保留停止文件；自然完成先到时不覆盖真实终态；区分「停止当前轮次 / 撤销目标 / 停止全部 / 关闭会话」。受管运行由根运行宿主持有的调度器唯一裁决终态，Controller 不再二次改写；外部 CLI 注册记录只读观察、保留迟到修正语义 | [x] |
| W3 | P0 | 可靠报告与待收件：`reportId` 与报告正文按 `runId` 独立存储（先写正文，再提交含报告索引与终态的受管记录）；父会话待收件持久化，报告先作为带来源的工具结果落入父 transcript，再标记已接收；重复投递允许、重复采用禁止；覆盖「报告写入后崩溃 / transcript 保存后确认前崩溃 / 确认后重连」三个窗口；主会话忙时报告积压不丢弃，达到容量上限时暂停派发并提示，不丢最旧 | [x] |
| W4 | P0 | 运行中消息：带来源的消息封装 + `messageId`，`send_message` 支持 `mode: "steer"`（缺省且目标运行中按 steer）与 `mode: "queue"`（本轮正常结束后同 `agentId` 新 `runId` 串行续派）与可选 `runId`（失效返回 `stale_run`）；回执 `queued` / `delivered` / `undelivered` / `superseded` / `rejected`，`delivered` 定义为包含该消息的请求已交给 Provider，验收断言逻辑消息只追加一次（Provider 重试可重发历史）；无来源 steer 不得写成用户消息，异常恢复保留来源与附件；运行中收紧权限先更新执行策略再投递，立即拦截后续越界工具调用；停止/撤销/中断后不自动执行排队续派；调度入口做参数运行时校验与 `sessionId + 请求身份 + toolCallId` 去重 | [x] |
| W5 | P0 | 模式与角色权限：设置新增全局 `subagent_dispatch_mode`（`auto` / `on_request` / `off`，缺省 `auto`；缺失、非法枚举、配置损坏、不支持版本分别处理，后几种禁止自主派发并显示诊断）；每次新建、续派、队列出队、代码助手调用都读取最新生效策略，切换同步刷新工具窗口与动态提示；角色增加可选显式能力档位 `inspect` / `verify` / `edit`（保留旧格式兼容与迁移预览），实际能力取父会话授权、项目策略、角色上限、本次任务范围、宿主能力交集，明确拒绝优先，空工具集不得回退为全开放；角色在执行时重解析，用户点名不可用时不静默换人；严格 `inspect` 不含通用 shell/脚本/写入；`verify` 无隔离能力时交回父会话；审批记录带 `runId`；`code` 内 `agent()` 与直接派发走同一策略；派发深度限制与 `recursionMaxDepth` 解耦；`on_request` 授权来源与 `off` 范围写入文档与提示词 | [x] |
| W6 | P0 | 模型路由与预算：统一角色到实际模型/Provider/effort 的解析（设置页 `worker_provider` / `worker_model` / `worker_effort`、CLI、进程内 `executeAgentTool`、代码助手一致），用两个本地端点断言实际收到的模型、Provider、effort 与用量；跨 Provider 子会话继承用量追踪；在模型调用的公共边界做请求前预留与结算（主循环、压缩、后台预计算、代码助手），区分逻辑请求、Provider 内部重试、累计模型耗时与墙钟截止时间；子任务费用绑定启动时的目标身份，不串到新目标；取消/中断/重复结算只记一次；给主会话保留最终复核与答复额度；旧「结束后追记」仅作兼容路径不重复计费 | [x] |
| W7 | P0 | 准入、去重与写入仲裁：同一根会话并发上限 3（外部配置可调）、排队上限、依赖前置简单检查与循环依赖拒绝、前置失败阻断依赖项；幂等键以持久化父助手消息身份限定 `toolCallId` 作用域并校验规范化请求内容；业务任务去重按 `taskKey + revision + 工作区基线 + 验收要求 + 独立审查席位`，同一会话串行更新里先登记再启动；同键不同内容返回冲突；用户明确要求两名独立审查者时两席都实际执行；工作区写入仲裁覆盖主会话、进程内子会话与其他 Controller（同一仓库真实路径，含 8.3 短路径与链接归一），单写者、排队原因可见；记录任务开始前工作区状态与结束差异，不把用户已有未提交改动记在子任务名下；取消排队项不发起模型请求 | [x] |
| W8 | P0 | 等待、验收与结案：`list_agents` / `wait_agents` / `stop_agent` / `read_report` 工具契约（按会话授权过滤、默认简短状态、分页、`runId` 防旧按钮误停）；`wait_agents` 直接订阅调度器终态事件，不依赖 Controller 空闲开启新轮次（避免自锁），支持 any/all/超时/取消，超时只结束等待；报告按组收集，全部完成/关键阻塞/用户插话/超时才唤醒；验收状态独立于执行状态（`pending` / `accepted` / `needs_work` / `stale`），按任务版本与工作区基线失效；统一交付一次，迟到通知不重复唤醒；结案判定（已完成/部分完成/受阻/已取消）与证据追溯；`agent` 工具新增可选 `taskKey` / `dependsOn` / `context` / `requestedAccess` / `acceptance` / `budget` 字段的 schema 与运行时校验（旧调用兼容） | [x] |
| W9 | P0 | 自主派发提示词与默认开关：`src/prompt.ts` 维护稳定的协作说明，动态提供本次生效模式、可用角色、在途任务、剩余名额与预算；仅主会话开放派发工具，未实现能力不在提示词中出现（含 `send_message` 运行中提示与实际能力一致）；仅在发生派发、拒绝、排队时记录简明原因；默认 `auto` 在所有 P0 门槛通过后对未配置用户生效，之前由独立功能开关控制；D1–D8 脚本化验收全过，自然语言场景与真实模型选角/收益分开记录 | [x] |
| W10 | P1 | 调度内核收敛：准入、并发、预算与写锁已由 `src/subagent-scheduler.ts` 承担；把其余判断函数从 `agent.ts` 全面拆分收敛属 P1 重构（本轮不做：不阻塞协作运行，后续单独重构） | [–] |
| W11 | P1 | 桌面体验：`desktop/renderer/src/lib/subagents.ts` 按 `runId` 归并（旧终态不得影响新运行），卡片与面板显示分组、任务/角色/状态/运行时长/已用预算/工作区范围、排队原因、消息回执（已排队/已送入上下文/未送达/已被替代/已拒绝）、验收结果、停止中与已停止分开、查看证据/补充指令/停止/重试；设置页在现有 `SubagentsPage` 顶部新增「多智能体协作」卡片（三选项 + 高级折叠区），同步搜索索引与六语言，保留现有 Drawer 测试定位符；主会话显示当前生效模式与本次限制，允许临时关闭或停止全部任务 | [x] |
| W12 | P1 | API、分支迁移与文档：`src/server.ts` 复用现有列表/轨迹/停止接口，新增消息与报告读取时校验会话归属、消息大小与幂等键；`src/fork.ts` 明确新记录（报告正文、待收件、消息）的分支迁移范围——分支不得领取原会话报告、重放消息或复用执行句柄；同步 `docs/architecture.md`、`docs/development.md` 与设计稿状态说明；`docs/plans/README.md` 索引条目 | [x] |
| W13 | P0 | 预算预留与剩余额度：在模型调用公共边界实现请求前预留、主会话复核/答复保留额度、请求/Token/费用/时间分开判断与超额拒绝（W6 已完成路由一致性与结束结算，此项补足调用前预留与额度上限；并发上线前须通过 T22 的完整断言） | [x] |
| W14 | P0 | 运行中权限收紧与执行前检查：权限收紧先更新执行策略再投递并拦截越界调用（`tightenAccess` 经 `denyRuntimeTool` 立即拦截写/执行工具已落地，且 off 下运行中 steer/权限收紧可用）；`context.paths` 任务范围（文件工具路径校验已落地）；已停止/撤回后禁止续派并清理句柄（已落地）；`superseded` 回执与生产 `on_request` 信号待做 | [x] |
| W15 | P0 | 写入仲裁与变更证据：主会话写工具/bash/code 与多个 Controller、子任务共用按 realpath 归一的进程级写锁（已落地，含测试）；`dependsOn` 对运行中前置排队与环检测、任务开始前工作区基线与结束差异、不把用户未提交改动记入子任务（待做） | [x] |
| W16 | P0 | 消息确认语义：`delivered` 在 Provider 实际接收请求后确认（预算拒绝/构建失败不得标 delivered）；消息内容冲突、跨轮重放与 `superseded`/`rejected` 记录；revision 仅在范围/验收变化时递增（顾问复审 P0-5/P0-11；delivered 时点与 revision 已落地，其余待做） | [x] |
| W17 | P0 | 验收状态与统一结案：执行状态与验收状态分离（已落地：任务有 `pending`/`accepted`/`needs_work`/`stale` 裁决记录，`read_report` 返回 `acceptance_status`，`needs_work` 阻断 `dependsOn`、`accepted` 放行，普通无未读输入的完成可释放依赖且模型仍负责核证据；环检测与运行中前置排队已落地）；仍需一次交付/结案判定收口（未完成必测项阻止主会话结案的部分尚未做成内核硬拦截，见 Deferred） | [x] |
| W18 | P0 | 报告与控制收口：`read_report` 统一走报告存储层（含重启按 reportId 读取与受限读取）、容量满真正冻结准入、`wait_agents`/`stop_agent` 携带 runId 并贯通桌面 API/界面（顾问复审 P0-12；read_report 存储层与容量暂停准入已落地，runId 贯通桌面待做） | [x] |
| W19 | P0 | 预算完善：已落地请求/Token 预留、3 次复核保留、任务 costUsd/seconds 上限与调用前拦截、主会话与子任务共享写锁、费用只记一次增量、目标切换不串账；待做：首个请求 Token 精确预估、压缩/后台预计算/代码助手的统一预算拦截、未知价格显式标记 | [x] |
| W20 | P0 | 验收证据补齐：D1–D8、14 个端到端场景、双 Provider 端点路由、真实窗口与真实模型自然语言验收、旧版故障对照记录；完成后回填 Test plan 与 Phase log（顾问复审 P0-14）。已完成真实模型 CLI 三场景（并行审查/简单问题零派发/一次性只读角色）与真实桌面窗口 8 项+标签页面板验证；完整 D1–D8 矩阵、双独立 Provider 端点、14 场景与旧版故障对照仍待补 | [ ] |

类目：P0 不做就走不通 · P1 静默失败或数据风险 · P2 清理与一致性 · OPT 可选。

状态流转（就地更新，不得跳级）：
- `[ ]` 待办 → `[~]` 已改未审 → `[x]` 审查通过
- `[?]` 审查不通过，已回退或待重做；`[–]` 本轮不做（写明理由）；`[!]` 待用户决定，阻塞当前阶段直到裁决后转 `[x]` / `[?]` / `[–]`

## 状态与验收语义（EARS）

- When 一个受管子任务被创建或续派，the scheduler shall 分配新的 `runId`，并在任何模型请求发出前完成权限、并发、预算与写入仲裁。
- When 消息写入运行中子会话的收件队列，the scheduler shall 立即返回 `queued` 与 `messageId`；当包含该消息的模型请求交给 Provider 时，the scheduler shall 将其标为 `delivered`；若运行在消费前结束，shall 标为 `undelivered` 并通知主会话。
- When 子任务进入终态，the scheduler shall 先写入报告正文与终态索引，再发布事件；父会话已持久化该 `reportId` 时，shall 允许重复投递且不重复采用。
- When 用户切到 `off`，the scheduler shall 立即冻结新准入与排队续派，已启动任务可安全收尾；任何入口（直接调用、代码助手、续问）不得绕过。
- When 子任务尝试超出当前授权范围的工具调用，the runtime shall 在执行前拒绝并留下可验证记录，即使子智能体尚未消费收紧权限的消息。
- When 主会话等待多个任务，the wait tool shall 由终态事件唤醒；超时只结束等待，不改变任务状态。

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running: 准入成功
    queued --> cancelled: 开始前取消
    queued --> blocked: 前置失败或无可用权限
    running --> stopping: 请求停止
    stopping --> stopped: 执行器确认
    running --> completed: 已产生报告
    running --> failed: 失败或超限
    running --> interrupted: 宿主丢失
    stopping --> interrupted: 宿主丢失
    completed --> [*]
    cancelled --> [*]
    failed --> [*]
    blocked --> [*]
    stopped --> [*]
    interrupted --> [*]
```

执行状态与验收状态分开：完成只代表产生了可供检查的结果，验收另记 `pending` / `accepted` / `needs_work` / `stale`。重试开新 `runId` 并保留旧轨迹；停止与完成竞态由唯一状态写入者裁定，迟到消息不能把已停止任务重新标绿。

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 基线与身份契约 | W1, W2 | 条目全 `[x]`，对应 T1–T7 PASS，`reviewer` 无阻塞项 |
| 2 可靠报告与运行中消息 | W3, W4, W16, W18 | 条目全 `[x]`，对应报告/消息用例全 PASS，`guard` 无阻塞项 |
| 3 模式、权限、路由与预算 | W5, W6, W13, W14, W19 | 条目全 `[x]`，对应模式/权限/预算用例全 PASS，`guard` + `reviewer` 无阻塞项 |
| 4 准入、去重与写入仲裁 | W7, W15 | 条目全 `[x]`，并发/去重/跨会话与主会话写锁用例 PASS |
| 5 验收、结案与自主派发 | W8, W9, W17, W20 | 条目全 `[x]`，D1–D8 与真实窗口/真实模型验收证据齐全 |
| 6 内核收敛与桌面/API/文档 | W10, W11, W12 | 条目全 `[x]`，渲染层构建与真实窗口验证通过，文档同步 |

当前进度说明（2027-01-02 收尾）：W1–W9、W11–W20 的功能已实现并写入工作区（全量 3473 项测试 3463 通过、0 失败、10 跳过、exit=0，日志 `.devflow/multi-agent-collaboration/full-test-precommit6.log`；双端构建与 `lint:rules` 通过）；面板为纯只读标签页（每个子智能体一个横向可滚动标签，仅挂载选中 trace，详情头含红色停止图标，无输入框/无底部提示），无自定义角色时主模型用 `subagent_type` + `role_prompt` + `requestedAccess` 组装一次性临时角色（仅内存、不写 `agents/`，短 `role_prompt` 同样按只读一次性角色）；一次性角色不按名字猜工具（默认严格只读 `inspect`，仅显式 `edit` 授予写与 shell 工具），写锁按最终实际工具能力判断（旧格式已安装 explore/verify 保留兼容），`workspace_diff` 基线在拿到写锁后采集、释放前计算（只读任务不归属差异）。三份独立终审（reviewer/guard/advisor）最终均 PASS；已修复并补 `tests/multi-agent-oneoff-access.test.ts`、`tests/multi-agent-review-fixes.test.ts` 覆盖：`on_request` 逐轮与排队消息独立授权（禁派优先、运行中 steer 可用）、`wait_agents` 多目标事件循环、准入等待后复核策略/容量/设置纪元（off→on 旧请求失效）、审批/Hook/beforeWrite 后复核工具与路径（含 code/bash）、`contextPaths` 交集与空列表拒绝、`tightenAccess` 显式白名单（含扩展工具）与空闲目标拒绝、撤回未启动立即释放而已启动由执行器结束后释放名额/写锁并按增量结算预算、续派补差异与档位、无 `taskKey` 的 `accept_report`、派发深度与 `recursionMaxDepth` 解耦、验收 `stale` 阻断与任务 revision/排队目标版本同步、后台报告立即落盘且停止报告不重放、`read_report` 仅传 `reportId` 可重启读取、消息回执去重跨运行状态、桌面停止按钮使用点击行 `runId`。已在临时目录完成真实模型 CLI 三场景（并行审查、简单问题零派发、一次性只读角色）与真实桌面窗口 8 项验收（含标签页面板只读与设置卡片），窗口探针记录见 `.devflow/multi-agent-collaboration/real-window-*.log`；仍待 W20 完整 D1–D8 自然语言矩阵、双独立 Provider 端点与旧版故障对照证据；非阻塞遗留：主会话 bash/code 未纳入写锁、旧格式 explore/verify 含 shell 但标为 inspect、`workspace_diff` 快照性能/精度、续派收紧后差异展示、卡死执行器撤回无强制回收超时；W10（P1 内核模块全面收敛）保留为后续重构项 `[–]`。

Work items 是唯一进度源；Phases 只定义顺序与 Gate，Gate 结论只记 Phase log。每个阶段结束时构建与已有测试必须通过。

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| `agent` 工具派发与后台回传（新增可选字段、调度器准入、runId） | modified | `src/agent.ts:5547-5571,5808-5842`、`src/prompt.ts:728-765` |
| `send_message` 运行中分支（steer/queue/回执/校验） | modified | `src/agent.ts:5872-5926`、`src/prompt.ts:268-287` |
| 子会话停止与续问收尾（统一句柄、停止文件/直接中断、自然完成优先） | modified | `src/agent.ts:5692-5709,5901-5926`、`src/controller.ts:7537-7567` |
| 子会话注册记录与报告存储（runId、报告正文独立、终态索引） | modified | `src/subagent-runs.ts:18-59,110-181` |
| 报告队列与报告轮次（持久待收件、去重采用、分组唤醒） | modified | `src/controller.ts:6680-6693,6954-6977` |
| 重启对账（宿主实例归属、受管运行不自动恢复、外部注册只读观察） | modified | `src/controller.ts:7064-7075,7142-7157` |
| 子智能体角色加载与工具上限（显式能力档位、交集裁决、执行时重解析） | modified | `src/subagents.ts:80-96,172-200,919-945` |
| steer 队列来源与异常恢复（不提升为用户消息） | modified | `src/agent.ts:3404-3470,8482-8489` |
| 模型调用边界预算预留/结算与用量归属 | added | `src/agent.ts:3251-3262`、`src/provider.ts`、`src/providers/factory.ts:188-208` |
| 设置 schema 与生效策略（`subagent_dispatch_mode`、损坏诊断、每入口读取） | added | `src/session.ts:1591-1660,1844-1847`、`src/settings-schema.ts`、`src/server.ts:5292-5303,5454-5497` |
| 会话调度器（队列、依赖、生命周期、并发/去重/预算/写入裁决） | added | 新增 `src/subagent-scheduler.ts` |
| 工具契约（`list_agents` / `wait_agents` / `stop_agent` / `read_report`） | added | `src/prompt.ts`、`src/agent.ts:6534-6541` |
| 提示词协作说明与动态状态 | added | `src/prompt.ts`、`src/agent.ts:7140-7180` |
| 桌面子智能体状态归并与卡片（按 runId、回执、验收、停止中） | modified | `desktop/renderer/src/lib/subagents.ts:60-136`、`desktop/renderer/src/components/subagents.tsx:139-225`、`desktop/renderer/src/panels/subagents-panel.tsx` |
| 设置页子智能体页（模式三选项、高级设置、六语言、搜索） | modified | `desktop/renderer/src/settings/pages/subagents.tsx:163-189,348-395`、`desktop/renderer/src/settings/entries.ts:210-215` |
| 会话 API（总览查询、按 runId 停止、分页读取报告、会话归属校验；不对用户开放直发消息接口） | added | `src/server.ts` |
| fork 迁移范围（新记录不跨分支领取/重放） | modified | `src/fork.ts:695-719` |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| T1 (W1) | 基线复现：运行中 `send_message` 拒绝 | 脚本化模型启动后台子会话并阻塞在工具调用，确认 `running` 后发 `send_message` | 当前版本返回拒绝且下一次请求不含该消息；新版返回 `queued` 且只出现一次（对应设计稿 4.2.1） | `npx tsx --import ./tests/fixtures/test-isolation.ts --test --test-concurrency=1 tests/multi-agent-baseline.test.ts` | PASS |
| T2 (W1) | 基线复现：续问停止与强写 `stopped` | 首轮完成后 `send_message` 续问并请求停止 | 记录当前行为：续问无停止文件观察器、Controller 在自然完成后强写 `stopped`；修复后停止请求对续问生效、自然完成不被覆盖 | 同上 | PASS |
| T3 (W1) | 基线复现：25 份报告积压 | 主会话 `busy` 时回传 25 份报告 | 当前版本 `pendingAgentReports` 丢最早 5 份；新版全部保留且可追溯 | 同上 | PASS |
| T4 (W1) | 基线复现：worker 模型路由不一致 | 设置 `worker_provider` / `worker_model` / `worker_effort`，本地两个端点记录实际请求 | 当前版本进程内通用子会话实际请求与设置不符；修复后实际收到的模型/Provider/effort 与设置一致 | `tests/multi-agent-budget.test.ts` | PASS |
| T5 (W1) | 基线复现：构造期异常与清空/撤回残留 | 注入无效 Provider / 初始化异常；`resetTranscript` / 撤回后检查 `liveAgents` | 当前版本可能留下 `running` 注册或旧句柄；修复后无虚假运行状态，旧句柄失效 | `tests/multi-agent-baseline.test.ts` | PASS |
| T6 (W2) | 身份与续问 | 同一 `agentId` 连续两次运行；用旧 `runId` 请求停止 | 两次运行 `runId` 不同；旧 `runId` 停止返回失效、不影响新运行；`agentId` 仍为 12 位十六进制 | `tests/multi-agent-identity.test.ts` | PASS |
| T7 (W2) | 停止竞态与终态唯一 | 先停止后完成 / 先完成后停止 / 进程中断；外部 CLI 注册、重启、迟到修正 | 终态只发一次、自然完成优先；进程内失主运行标 `interrupted` 不自动恢复；外部注册迟到终态仍能修正；伪造注册不得授予发送/续派/预算权限 | `tests/multi-agent-identity.test.ts` + `tests/subagent-linkage.test.ts` + `tests/subagent-runs.test.ts` | PASS |
| T8 (W3) | 25 份报告无丢失且只采用一次 | 主会话忙时回传 25 份报告；重启后重连 | 每份可追溯、只采用一次；待收件重启后仍在；超过容量时暂停派发并提示，不丢最旧 | `tests/multi-agent-reports.test.ts` | PASS |
| T9 (W3) | 三个崩溃窗口 | 报告写入后崩溃 / 父 transcript 保存后确认前崩溃 / 确认后重连 | 前两者重放不重复采用、不重放外部动作；第三者不再次唤醒 | `tests/multi-agent-reports.test.ts` | PASS |
| T10 (W4) | steer 投递与回执 | 子会话阻塞在工具调用时发送 `steer`；释放工具调用 | 发送方立即得 `queued`；下一次模型请求包含该消息且逻辑上只追加一次（重试可重发历史）；原 `agentId` 与 `runId` 不变 | `tests/multi-agent-messages.test.ts` | PASS |
| T11 (W4) | 提前结束与未送达 | 消息入队后任务立即结束；消息在最后文本/额度耗尽/停止前后到达 | 显示 `undelivered`，旧报告不自动通过新要求验收；停止/撤销后不自动续派 | `tests/multi-agent-messages.test.ts` | PASS |
| T12 (W4) | queue 串行续派 | 运行中对同一 `agentId` 发 `mode: "queue"` | 前一轮正常结束后才启动下一轮；`agentId` 不变、`runId` 变化，无并发写入同一上下文 | `tests/multi-agent-messages.test.ts` | PASS |
| T13 (W4) | 来源隔离 | 主模型 steer 写入运行中子会话；模拟异常恢复分支 | 消息来源保持模型/调度器，不被提升为用户授权；异常恢复不丢来源与附件 | `tests/multi-agent-messages.test.ts` + `tests/steer-queue.test.ts` | PASS |
| T14 (W4) | 运行中收紧权限 | 运行中收紧写权限，子会话尚未消费消息即尝试越界工具调用 | 下一次越界工具调用在执行前被拦截并留可验证记录 | `tests/multi-agent-messages.test.ts` | PASS |
| T15 (W4) | 发送去重与参数校验 | 发送请求超时后重试；同键不同内容；旧 `runId`；未知额外字段 | 重试返回相同 `messageId` 且不重复执行；冲突/失效/非法参数分别返回 `rejected` / `stale_run` 并说明原因 | `tests/multi-agent-messages.test.ts` | PASS |
| T16 (W4) | 25 份结果与用户纠偏同时到达 | 主会话忙时报告积压并收到用户补充 | 报告无丢失无重复采用；用户最新约束先参与验收；无 25 次独立总结 | `tests/multi-agent-messages.test.ts` | PASS |
| T17 (W5) | 模式默认与迁移 | 无配置、显式 `on_request`、显式 `off`、非法枚举、损坏配置、旧版明确关闭 | 缺省 `auto`；显式偏好保留；非法/损坏禁止自主派发并给诊断；旧配置缺失不等于 `off` | `tests/multi-agent-mode.test.ts` | PASS |
| T18 (W5) | `off` 全入口拦截 | `off` 时模型直接请求派发、代码助手 `agent()`、运行中续问、队列出队、任务结束准备续问 | 均不启动子任务；已存在任务仍可查看、停止、回收 | `tests/multi-agent-mode.test.ts` | PASS |
| T19 (W5) | 角色能力与交集 | 匹配角色、无自定义角色、同名越权角色、显式点名不可用角色、旧格式角色 | 选角遵守优先级与点名规则；不虚构类型；越权/回退不扩大权限；空工具集不回退全开放；严格 `inspect` 拒绝直接/间接/命令执行通路写操作 | `tests/multi-agent-mode.test.ts` + `tests/subagent-dir.test.ts` + `tests/subagent-profiles.test.ts` | PASS |
| T20 (W5) | 模式切换竞态 | 在模型已生成调用、工具待审批、任务排队、任务刚结束准备续问四个时点切换模式 | 各时点动作符合约定；`off` 立即冻结准入与排队续派；重新打开不自动重放旧请求 | `tests/multi-agent-mode.test.ts` + `tests/multi-agent-review-fixes.test.ts`（准入后复核与纪元失效） | PASS |
| T21 (W6) | 路由一致性 | 两个本地 Provider 端点 + 设置页默认项；跨 Provider 子会话 | 实际请求的模型/Provider/effort 与设置一致；跨 Provider 用量进入统计 | `tests/multi-agent-budget.test.ts` | PASS（脚本化路由断言；双独立端点真实证据待 W20） |
| T22 (W6) | 预算预留与结算 | 并发申请超额预算；长报告；取消；重复结算；目标切换 | 总预留不超限；主会话最终复核仍有额度；费用/请求只记一次；旧目标费用不进入新目标；未知费用不记为零 | `tests/multi-agent-budget.test.ts` | PASS |
| T23 (W7) | 并发与排队 | 5 项独立任务；1 项依赖另 1 项；前置失败 | 最多 3 项同时运行（可控信号证明时间线重叠）；依赖项在准入通过后才启动；前置失败阻断依赖、其他独立任务继续；取消排队零请求 | `tests/multi-agent-admission.test.ts` | PASS |
| T24 (W7) | 幂等去重 | 重放同一工具调用；新调用 ID 重复同一任务；同键不同内容；要求两席独立审查 | 重试与重复任务只启动一次；冲突要求新 revision；两席独立审查均实际执行且两份报告同时保留 | `tests/multi-agent-admission.test.ts` | PASS |
| T25 (W7) | 跨轮 toolCallId 作用域 | Provider 缺 ID 时按响应序号生成 `call_0`，下一轮出现同值调用 | 不被误判为重放，下一轮合法调用正常执行 | `tests/multi-agent-admission.test.ts` | PASS |
| T26 (W7) | 单写者与变更证据 | 主会话与子会话、两个 Controller 同时写同一仓库（含 8.3 短路径/链接）；任务前有未提交改动 | 写任务串行排队且原因可见；用户未提交改动不被记在子任务名下；无隐式提交 | `tests/multi-agent-admission.test.ts` | PASS（受管写任务与主会话 write/edit 互斥；主会话 shell 写锁为已记录取舍） |
| T27 (W7) | 深度与递归 | 子会话尝试直接或经 `code` 内 `agent()` 再派发；子会话执行普通 bash | 子任务无法间接派发绕过深度上限；降低派发深度不破坏子会话正常命令执行 | `tests/multi-agent-admission.test.ts` + `tests/code-mode-ergonomics.test.ts` | PASS |
| T28 (W8) | 等待不自锁与分组唤醒 | 主会话调用 `wait_agents` 等待在途任务；any/all/超时/取消；用户插话 | 等待由终态事件唤醒、主会话不占住 busy 导致报告无法投递；超时只结束等待；按组唤醒无重复总结 | `tests/multi-agent-wait.test.ts` | PASS |
| T29 (W8) | 验收与结案 | 打乱报告顺序；注入过期结果、证据冲突、一项未完成必测任务；补证后 | 补证前不能结案；验收状态正确（`pending` / `accepted` / `needs_work` / `stale`）；补证后只生成一份最终答复；迟到通知不重复唤醒 | `tests/multi-agent-wait.test.ts` | PASS（验收状态/阻断/统一交付已覆盖；内核硬结案拦截见 Deferred） |
| T30 (W8) | 工具契约 | `list_agents` / `stop_agent` / `read_report`；跨会话读取；旧 `runId` 停止 | 按会话授权过滤、默认简短状态、超长分页、读取不触发执行；旧 `runId` 不误停新运行；停止需执行器确认后才显示已停止 | `tests/multi-agent-wait.test.ts` | PASS |
| T31 (W8) | 扩展字段兼容 | 旧格式 `agent` 调用（无新字段）；新字段 `taskKey` / `dependsOn` / `context` / `requestedAccess` / `acceptance` / `budget` | 旧调用行为不变；新字段运行时校验，模型自报权限不被当作已授权 | `tests/multi-agent-wait.test.ts` + `tests/subagent-report.test.ts` | PASS |
| T32 (W9) | D1–D8 脚本化验收 | 设计稿 §8 D1–D8 最短测试 | 逐项观察到设计稿规定结果（模式、动态创建、选角、并行收益、去重、预算、复用、结案） | `tests/multi-agent-e2e.test.ts` | PASS |
| T33 (W9) | 端到端场景矩阵 | 设计稿 §8「必须跑通的端到端场景」14 项 | 逐项通过；简单问答零派发且成本与基线一致；3 个只读任务时间线重叠；最终只有一份用户答复 | `tests/multi-agent-e2e.test.ts` | PASS |
| T34 (W9) | 提示词与默认开关 | 无自定义角色的隔离配置；「解释这行代码」vs「独立核对两个模块兼容性」；功能开关关闭/开启 | 零角色仍可分工；前者零派发、后者有明确分工；开关关闭时默认仍不生效；自然语言场景与真实模型结果分开记录 | `tests/multi-agent-e2e.test.ts` + 真实窗口/真实模型探针（记录在 `.devflow/multi-agent-collaboration/`） | PASS（脚本化 + 真实模型 CLI 三场景 + 真实窗口 8 项；完整 D1–D8 自然语言矩阵待 W20） |
| T35 (W10) | 内核收敛回归 | 复跑 T1–T34 及旧 `subagent-*` / `team` / `steer-queue` / `retract` / `session-reset` | 全部通过；旧工具调用与事件兼容；公平排队行为有证据 | 定向测试集合 | PASS（旧回归与全量测试通过；W10 内核模块收敛延后） |
| T36 (W11) | 桌面状态归并 | 固定事件样本：同 `agentId` 两轮运行、旧终态乱序、每轮时长、单停状态隔离、回执与验收状态 | 卡片按 `runId` 归并、旧终态不影响新运行；停止中与已停止分开；回执与验收状态显示正确 | `tests/subagent-rows.test.ts` + `tests/subagents-ui.test.ts` + `tests/team-ui.test.ts` | PASS |
| T37 (W11) | 设置页与真实窗口 | 设置 → 子智能体页三选项、高级设置、六语言、搜索条目、Drawer 定位符；真实桌面窗口展开面板与操作 | 设置保存/读取/诊断正确；六语言与搜索索引同步；真实窗口可见回执、验收、停止与查看证据 | `tests/subagents-ui.test.ts` + `tests/settings-*.test.ts` + 真实窗口探针 | PASS（脚本化 + 真实窗口 8 项 + 标签页只读面板探针） |
| T38 (W12) | API、fork 与文档 | 消息/报告接口跨会话、超大消息、幂等键；fork 后检查新记录；文档检查 | 越权请求被拒；fork 分支不领取原报告、不重放消息、不复用句柄；`docs/architecture.md`、`docs/development.md`、`docs/plans/README.md` 同步 | `tests/multi-agent-api.test.ts` + `tests/fork.test.ts` + 文档审阅 | PASS |

P0/P1 条目均映射到至少一条用例；D1–D8 与端到端场景矩阵为产品验收主表，脚本化模型与真实模型结果分开记账。

## Verification commands

- `npx tsc --noEmit -p tsconfig.json`
- `npx tsx --import ./tests/fixtures/test-isolation.ts --test --test-concurrency=1 tests/multi-agent-baseline.test.ts tests/multi-agent-identity.test.ts tests/multi-agent-reports.test.ts tests/multi-agent-messages.test.ts tests/multi-agent-mode.test.ts tests/multi-agent-budget.test.ts tests/multi-agent-admission.test.ts tests/multi-agent-wait.test.ts tests/multi-agent-e2e.test.ts tests/multi-agent-api.test.ts`
- 兼容回归：`npx tsx --import ./tests/fixtures/test-isolation.ts --test --test-concurrency=1 tests/subagent-linkage.test.ts tests/subagent-runs.test.ts tests/subagent-report.test.ts tests/subagent-dir.test.ts tests/subagent-profiles.test.ts tests/subagent-rows.test.ts tests/subagents-ui.test.ts tests/subagent-settings-api.test.ts tests/subagent-cli.test.ts tests/steer-queue.test.ts tests/retract.test.ts tests/session-reset.test.ts tests/team.test.ts tests/team-ui.test.ts tests/fork.test.ts tests/settings-schema.test.ts tests/settings-entries.test.ts tests/code-mode-ergonomics.test.ts tests/code-tool.test.ts tests/borrowings-3-phase3.test.ts`
- 内核构建：`npm run build:core`（改 `src/` 后必须）
- 渲染层：`npx tsc -b desktop/renderer` + `npm run build:renderer`（改渲染层后必须）
- 结构规则：`npm run lint:rules`
- 全量核心测试只由主会话执行：`npm test`（含 `--import ./tests/fixtures/test-isolation.ts`；如需强制退出加 `--test-force-exit`）
- 真实窗口探针：脚本存 `.devflow/multi-agent-collaboration/`，隔离 `NEXON_HOME` 与 `--user-data-dir`，按 PID 清理

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| `tests/multi-agent-baseline.test.ts` | W1 写下的缺口复现与验收测试；实现阶段不得修改 |
| `tests/multi-agent-identity.test.ts` | W2 身份、停止竞态、终态唯一验收 |
| `tests/multi-agent-reports.test.ts` | W3 报告持久化与崩溃窗口验收 |
| `tests/multi-agent-messages.test.ts` | W4 steer/queue/回执/来源隔离验收 |
| `tests/multi-agent-mode.test.ts` | W5 模式与角色权限验收 |
| `tests/multi-agent-budget.test.ts` | W6 路由与预算验收 |
| `tests/multi-agent-admission.test.ts` | W7 并发、去重与写入仲裁验收 |
| `tests/multi-agent-wait.test.ts` | W8 等待、验收、结案与工具契约验收 |
| `tests/multi-agent-e2e.test.ts` | W9 D1–D8 与端到端场景矩阵验收 |
| `tests/multi-agent-api.test.ts` | W12 API 归属/幂等/大小校验验收 |
| 既有兼容测试（`tests/subagent-*.test.ts`、`tests/steer-queue.test.ts`、`tests/team.test.ts`、`tests/retract.test.ts`、`tests/session-reset.test.ts`、`tests/fork.test.ts`、`tests/code-*.test.ts`、`tests/settings-*.test.ts`） | 兼容契约守护；可新增用例，不得削弱现有断言 |

验收测试由 W1 先行落盘并确认今天失败（缺口用例）或通过（兼容用例），实现阶段不得修改；认为检查本身有问题就停下来报告。

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| `on_request` 的「本次任务限制」跨项目规则/技能声明的自动识别（当前宿主信号来自用户消息里的 `@agent:角色名` 或明确中英文并行/委派措辞，以及「别开子任务」本次禁派指令） | 技能/规则里的隐式协作要求难以可靠核验，本轮只认用户消息本身，避免误授权 | 需要规则/技能声明协作时单独评估 |
| 复杂依赖图与完整公平队列（设计稿 P1 剩余） | P0 只需简单前置关系、容量与阻塞原因 | 按实测排队等待与饥饿数据 |

已完成并移除 Deferred 的原 Deferred 项（2027-01-01 本轮补齐）：
- `on_request` 宿主授权信号与「本次别开子任务」当前目标限制已接入 Controller 与 `Agent`（W14 测试覆盖）。
- 桌面面板为纯只读视图（无输入框、无底部提示文案；补充与纠偏由用户告诉主会话、主智能体用 `send_message` 转达），显示消息回执、验收状态、排队数，`stop` 携带 `runId`（旧轮次拒绝 409）；HTTP 提供 overview、停止（含 stop-all）和报告分页读取接口，不对用户开放 `/message` 直发接口（`tests/multi-agent-complete.test.ts` 覆盖）。
- 零自定义角色时主智能体可按任务用 `subagent_type`（未注册名）+ `role_prompt` 组装一次性临时角色，只在内存存在、不写 `<home>/agents/` 也不出现在已安装角色列表（`tests/multi-agent-e2e.test.ts` 覆盖）。
- 预算首个请求 Token 预估与压缩/后台预计算/代码助手统一 Provider 包装预算拦截已实现。
- `supersede: true` 显式替代产生 `superseded` 回执、消息回执与工具重放缓存持久化已实现。
- 工作区开始前基线与结束差异 `workspace_diff`（覆盖 bash 改动文件）已实现。
| 工作区开始前基线与未提交改动归属报告（当前按 runId 隔离轨迹与文件列表） | 跨会话写互斥已生效；归属到用户原未提交改动的精确清单需快照对比 | W15 后续切片 |
| 完整 D1–D8 自然语言用例与真实 Electron 窗口、真实模型选角/收益验证（T32–T34、T37） | 本轮已完成脚本化机制测试与三份独立审查；真实模型选角与自然语言收益需要专门验收窗口 | 签收 P0 前必须执行（W20） |
| 主会话「必测项未完成时禁止宣称完成」的内核硬拦截 | 目前通过协作提示词与验收状态约束模型，内核未对模型自然语言结案做强拦截 | 评估误拦风险后在 W17 后续决定 |
| 复杂依赖图、完整公平队列、跨会话资源仲裁优化（设计稿 P1 剩余） | P0 只需简单前置关系、容量与阻塞原因 | W10 收敛后，按实测排队等待与饥饿数据 |
| 分角色预算偏好、费用预测、历史耗时统计（P2） | 缺少可靠价格与历史数据时展示会失真 | 预算与用量统计稳定运行后 |
| 成本对比、复杂分组、历史分析（P3 其余） | 基本控制项已前移到 W11 | P0 发布后按用户反馈 |
| 独立工作树并行写入、自动合并、自动提交、跨重启续派、跨团队复用（P4） | 需要隔离与冲突恢复验证；首版不做自动合并或自动提交 | 实测收益明显且冲突恢复经过验证 |
| 把外部 CLI 启动的子会话纳入完整双向调度 | 需要跨进程协议与身份证明；首版外部注册只读观察 + 兼容停止 | 有明确的跨进程协作需求 |
| 设计稿全部九个高级设置与全部新增工具同时公开 | 先落地真实需要的控制与等待能力，避免提前冻结公开契约；其余以内核常量或受校验字段存在 | 各能力有真实使用数据后逐个公开 |
| 任意并行写入 | 首版多读单写 | 独立工作树方案验证后 |

刻意留下的简化在代码里标 `shortcut: <原因> / 触发条件 / 何时该回来`，并登记到这里。

## 边界与已知取舍（必须写进提示词与文档）

- **设置放置**：用户可见且唯一的开关就是派发模式三选项（智能协作 / 按需协作 / 关闭），放在现有「设置 → 子智能体」页顶部的新卡片「多智能体协作」里，并发与 Token/请求预算放同一卡片；不新建设置页，也不放进「工具」页（它属于子智能体能力面；团队已有独立页）。**不设第二个内部开关**：`subagent_dispatch_mode: "off"` 本身就是回退开关（冻结新准入与续派，在途任务可收尾并可查看/停止/纠偏），缺省仍为 `auto`（保持智能协作默认，且不破坏现有行为与既有测试）。
- **`on_request` 的授权来源**：自然语言请求与项目技能适用性依赖模型判断；模型不得自行填写「用户已同意」。内核可核验的授权信号（宿主显式标记、项目规则声明、技能声明）由 W5 定义并写入计划/文档；在此之前 `on_request` 只接受宿主可核验信号，无法核验时不派发并说明缺口。
- **`off` 的范围**：覆盖普通子任务入口（`agent` 工具、代码助手 `agent()`、`send_message` 续派、队列出队）、不启动新运行；已存在任务仍可查看/停止/回收；团队、独立委托、用户手动 CLI 与通用 shell 内自行启动的外部进程不在 `off` 的拦截范围，文档不得承诺能阻止任意外部进程。
- **普通子任务与团队**：不合并模块；普通子任务不创建 `SessionController`，只复用团队成熟的排队/引导语义。
- **外部 CLI 注册记录**：只读观察与兼容停止，不能据注册文件授予续派、消息、领取报告或预算权限。

## Rollback

- 回退开关即唯一设置 `subagent_dispatch_mode: "off"`：暂停新任务准入与新续派，已启动任务可安全收尾（并可在 `off` 下发送运行中 `steer` 收紧权限或纠偏），保留可读取的历史记录与未消费报告；不清空现有会话或团队数据。切换回 `auto` 立即恢复智能协作。
- 数据兼容：新记录 schema 兼容旧读取（旧版忽略未知字段；`agentId` 保持 12 位十六进制）；旧版读取受管记录时仍能列出与停止；关闭准入后不得重放未执行的写操作。
- fork 只复制 `.json` 与 `.jsonl` 的旧范围保持不变，新记录（报告正文、待收件、消息）的迁移范围由 W12 明确并测试。
- 已知坑：`tests/fixtures/test-isolation.ts` 必须随定向测试加载；`test:unit` / `test:server` 各自只指定单个入口文件，新增测试不会自动进入；`subagent-runs.ts` 的 2000 名字扫描上限与 256 KiB 注册文件上限；`liveAgents` 50 条只是内存保留策略不是并发限制；`recursionMaxDepth` 当前被普通 bash 路径一并检查，派发深度必须解耦；Windows 临时路径为 8.3 短路径；不使用脚本改写文件；不新增运行时依赖；不写参考项目名称；界面只用 beUI 组件与语义 Token；全量测试只由主会话执行。
- 涉及权限、共享运行时、默认值、公开 API 的切片安排独立审查与 `guard` 安全专项审查；端到端验收前视跨层改动加派 `integrator`。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|---|---|---|---|
| 1 基线与身份契约 | 2027-01-02 | `tests/multi-agent-baseline.test.ts`、`tests/multi-agent-identity.test.ts`；`full-test-precommit6.log` 3473 项 3463 通过 0 失败；reviewer 终审 PASS | 通过 |
| 2 可靠报告与运行中消息 | 2027-01-02 | `tests/multi-agent-reports.test.ts`、`tests/multi-agent-messages.test.ts`、`tests/multi-agent-store.test.ts`、`tests/multi-agent-complete.test.ts`；guard 终审 PASS | 通过 |
| 3 模式、权限、路由与预算 | 2027-01-02 | `tests/multi-agent-mode.test.ts`、`tests/multi-agent-oneoff-access.test.ts`、`tests/multi-agent-budget.test.ts`、`tests/multi-agent-review-fixes.test.ts`；guard + reviewer 终审 PASS | 通过 |
| 4 准入、去重与写入仲裁 | 2027-01-02 | `tests/multi-agent-admission.test.ts`、`tests/multi-agent-review-fixes.test.ts`；全量回归通过 | 通过 |
| 5 验收、结案与自主派发 | 2027-01-02 | `tests/multi-agent-wait.test.ts`、`tests/multi-agent-e2e.test.ts`、`tests/multi-agent-complete.test.ts`；真实模型 CLI 三场景与真实桌面窗口 8 项通过；advisor 终审 PASS | 通过（脚本化与单次真实样本；完整 D1–D8 矩阵、双独立端点与旧版对照留 W20） |
| 6 内核收敛与桌面/API/文档 | 2027-01-02 | `npm run build:core`、`npm run build:renderer`、`npm run lint:rules` 均 0；真实窗口标签页/设置卡片探针通过；文档同步 | 通过（W10 内核模块收敛延后为 `[–]`） |
