# Agent Teams（Lead + 持久 Worker 协作）

- Status: done（W1–W9 已实现并验证；两轮独立审查无阻塞项，第三轮修复队列隔离/导入/有界读取/idle 安全后复审通过）
- Plan date: 2026-12-17
- Risk: high（新增跨会话编排、消息注入、权限边界、worktree 生命周期与团队界面；需独立安全审查与真实窗口验证）

> 状态列是唯一进度源。本文件目前只记录接入方案，确认后再拆批次实现并逐项标 `[~]` / `[x]`。

## Goal / Why

Nexon 现在有两种会话关系：

- 普通会话：一个人和模型的多轮对话，有独立工作目录、模型、权限模式、队列/插话、审批、快照与 worktree。
- 子智能体：主会话里的一次性委派（`agent` 工具启动的子进程 / 子代理配置），用完即弃，只在主会话里留下一张卡片与报告，不能作为独立会话被打开、继续或管理。

Agent Teams 补上第三层：**Lead 会话带一队持久的 Worker 会话**。每个 Worker 都是正常、可见、可打开、可再次派活的 Nexon 会话，有自己的角色、标签、模型/供应商/推理强度、权限模式、工作目录或独立 Git worktree。Lead 负责规划与派活，Worker 独立执行并自动回报；用户能在同一处看到每个 Worker 在做什么、排队了什么、在哪工作，并能介入停止、改派、归档。

成功标准：用户说“开团队/派两个 Worker”后，主会话作为 Lead 建立团队，Worker 以独立会话运行；Worker 完成后报告自动回到 Lead 并继续推进；所有 Worker 的状态、队列、工作目录和归档结果在侧栏、团队面板、会话头三处一致；重开应用后不出现幽灵运行中；现有一次性子智能体语义不被破坏。

## 与现有子智能体的边界

| 形态 | 用途 | 生命周期 | 是否可见/可继续 | 运行位置 |
|---|---|---|---|---|
| 子智能体（现有 `agent` + `send_message`） | 一次性检索、局部实现、独立复核；不希望用户介入 | 跟随父会话，用完即弃 | 对话卡片 + 子智能体面板；不是独立会话 | 当前会话进程内 / 现有子代理路径 |
| Worker（本方案） | 并行开发、独立测试、持续审阅、跨多轮承接任务 | 独立会话，直到归档/结束团队 | 侧栏、团队面板、可打开并直接对话 | 独立 SessionController + 自己的 cwd/worktree |

提示词硬边界：Lead 工具只用于“团队 Worker”；用户明确说“子代理/subagent”且没有指向 Worker 时，仍用现有 `agent` 工具。Worker 不冒充子智能体，子智能体也不计入团队完成证据。Worker 内不能再开团队或创建 Worker（禁止嵌套）。

## Scope

### 第一批（Must-have，建议先落地）

- Lead 会话开启团队；创建 1 个或多个 Worker（批量一次创建，避免并发/连续多次建人）。
- Worker 是持久会话：独立 `model/provider/effort`、权限模式、角色、标签、工作目录或独立 worktree、初始任务；可见、可打开、可继续派活。
- 内置角色预设：`developer`、`reviewer`、`tester`，并允许自定义角色名；角色提供默认任务模板与提示词身份，不隐式改变权限。
- 角色化任务模板：开发（实现并自测）、审阅（只读审查、带证据问题清单，不改文件）、测试（补测/运行测试、报告用例与结果）。
- Lead 向 Worker 派活：默认排队（忙时排队，空闲即启动），支持 `steer` 插话纠错；支持中断当前任务并以新指令替换。
- Worker 完成后自动回报 Lead；Lead 忙时排队，空闲时唤醒一个新回合；报告以宿主标注的“Worker 报告”行呈现，不计入用户消息数，不被当作人类发言。
- 生命周期：`idle`（停止当前回合但保留会话）、`archive`（归档单个 Worker）、`end_team`（归档全部 Worker，Lead 保留）；归档时清理干净的托管 worktree，脏工作树/未合并分支保留并说明。
- 团队状态持久化与重启对账：团队、成员、角色、标签、队列归属、最后报告状态可恢复；重启后 `running` 对账为实际状态，不出现一直转圈。
- 界面：输入区“团队”入口与成员浮层；右侧栏新增“团队”标签页；侧栏 Worker 归属展示与状态灯；Worker 会话头/回 Lead 入口；Lead 对话中的 Worker 报告行。
- 设置页：新增独立 `设置 → 团队` 页（能力独立页，不塞进“工具/数据/子智能体”页），管理常用团队成员/团队模板与默认配置：添加、编辑、删除成员，配置角色、标签、模型/供应商、推理强度、权限模式、工作目录/worktree、初始任务；管理团队默认（Worker 软/硬上限 5/8、默认 Worker 权限偏好）；按现有设置页规范做紧凑输入/下拉、六语言、搜索条目、保存校验与成功提示。
- 斜杠入口：内置 `/team` 命令出现在输入区斜杠面板（独立图标、说明、参数提示），选中后插入 `/team `；发送时展开为 Lead 团队提示词并接受 `[团队模板名] [任务]` 参数；与自然语言触发、输入区“团队”浮层三者共用同一套团队服务与门禁。
- 工具门禁：创建/开启团队需要确认（confirm 模式审批卡或 UI 明确操作）；Worker 不能开团队/建 Worker/结束团队；Worker 继承/覆写权限需显式可见。
- 测试与真实窗口探针覆盖创建、派发、排队/插话、自动报告、打开 Worker、归档/结束、重启恢复、设置页与斜杠入口及权限边界。

### 第二批（建议紧接第一批，不阻塞首版）

- Worker 队列管理：查看队列、改写、撤回、合并、置顶/移动、把排队消息插入当前回合。
- Worker 运行时变更：中途换模型/供应商/推理强度、修改角色/标签、聚焦/切换当前 Worker。
- Worker 读取 Lead 历史（受限于所属 Lead 的有界读取）与 Lead 队列状态查询。
- Worker 空闲释放（可配置分钟数，默认 30；0 关闭）与焦点/分屏查看。
- 性能与长会话打磨、常用团队模板的跨项目导出/导入（若需要）。

### Out of scope（本轮不做，避免摊大）

- 远程电脑、手机遥控、跨设备 Worker、账号与云同步。
- Worker 跨电脑/SSH 主机执行：先只做本机会话；SSH 现有能力保持会话级不变。
- 多引擎混用（Nexon 只有自身内核）；不引入多套 provider 以外的执行引擎。
- PR 跟进、自动处理 CI/评审评论、远程 Webhook。
- 完整多智能体工作流画布/任意 DAG 编排、后台静默轮次通知系统。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 把 Worker 做成现有 `agent` 子智能体的新参数 | Worker 需要独立会话、独立模型与权限、可打开/可继续/可单独归档，子智能体的进程内一次性语义会冲突 |
| 复用现有子智能体面板承载团队 | 子智能体面板是运行轨迹查看器；团队需要常驻名单、派活、队列、worktree、归档，一个“团队”面板语义更清楚 |
| 用 shell 命令启动 Worker 进程 | 拿不到审批、快照、队列、SSE 状态与重启对账，容易成为绕过权限的旁路 |
| 在 Agent 内部直接并行调用多个 `Agent` 对象冒充团队 | 不可见、不可中断、无独立权限模式、无独立 worktree，且无法跨回合等待并继续 |
| 所有 Worker 默认共享 Lead 的 full/autonomous 权限 | 团队最容易放大误操作；权限必须按成员独立展示、显式选择 |
| 每创建一个 Worker 就自动新建 worktree | 非 Git 目录、reviewer 只读审阅、轻量任务都会制造多余 worktree；worktree 应是显式选项（模板可默认勾选） |

## 核心模型

### 会话关系

- 在 `SessionRecord` 上增加最小团队链接（例如 `team?: { teamId; role: "lead" | "worker"; leadId?: string; workerId?: string; roleName?: string; label?: string }`），用于侧栏分组、会话标题、提示词判定与重启恢复；不把高频队列/运行状态写进会话 JSON。
- 团队与成员生命周期写入独立 `teams.json`（`NEXON_HOME` 下，锁 + 原子写 + 备份，复用现有文件锁风格）：
  - `teams[]`：`id`、`leadSessionId`、`status: "active" | "completed" | "cancelled"`、`defaultWorkerMode`、创建/更新时间、`workers[]`。
  - `workers[]`：`id`、`sessionId`、`role`、`label`、`status: "idle" | "running" | "done" | "error"`、`focused`、`queuedCount`（展示用，真源仍为 controller 队列）、`lastReportAt`、`lastReportTurn`、`worktree`（路径/分支，仅展示，真源在会话记录）、创建/更新时间。
  - 一个 Lead 同时只允许一个 active team；重复开启返回明确的错误码而不是创建第二队。
  - 团队/成员 ID 用不可猜短的随机 ID；页面只传 ID，宿主按当前 Lead 身份解析成员，不信任模型/页面填的会话归属。
- 保存的团队模板另存或同文件分区：`savedTeams[]`（名称、revision、成员配置）；写入前校验成员、模型/供应商存在、角色/标签格式与上限；模板里保存的 full 模式不得跳过创建时确认。

### 状态与转换

- Team：`active` → `completed`（`end_team` 全部归档后）/ `cancelled`；对已结束团队调用派发返回明确错误。
- Worker：
  - `idle`（已创建未派活、或回合结束且没有待处理队列/待回报）
  - `running`（有活动回合；由 controller 事件驱动）
  - `done`（最近一回合正常结束并已回报/无错误）
  - `error`（最近一回合异常结束；保留会话，可直接再次 `send_to_worker` 原地继续，不要求重建）
- 重启对账：打开会话/服务启动时，把持久化的 `running` 按 controller 是否真的在跑校正；没有活动回合的标回 `idle`/`done`/`error`，不显示幽灵运行中。
- 队列与“已回报”归属按行/回合记录，旧回合迟到报告不能改新回合；同一 Worker 一轮结束只自动回报一次（显式 `send_to_lead(kind=report)` 已报则该轮不重复）。

## 工具面

工具只在对应会话类型和团队能力开启时提供给模型；Lead 工具不出现在 Worker 会话，Worker 工具不出现在普通会话。每个工具返回结构化回执，模型提示词只承诺回执里真实存在的字段。

### Lead 工具（第一批）

| 工具 | 作用 | 关键参数 | 回执/门禁 |
|---|---|---|---|
| `start_team` | 把当前会话设为 Lead 并开启团队 | `default_worker_mode?`、可选 `saved_team_id?` | `team_id`、`status`、默认权限；Worker 调用拒绝（不能嵌套）；confirm 下需用户确认 |
| `create_workers` | 一次创建一个或多个 Worker | `workers[]`：`role`、`label`、`model?`、`provider_id?`、`effort?`、`mode?`、`working_dir?`、`worktree?: { source_branch? }`、`initial_task?`；可选 `saved_team_id?` | 逐项 `worker_id/worker_session_id/label/role/working_dir/worktree/initial_task_state/error`；2 个及以上必须一次调用；不做部分成功后的重复创建建议 |
| `send_to_worker` | 给 Worker 派新任务或追问 | `target`（worker_id/label/role，歧义拒绝）、`message`、`delivery?: "queue" | "steer"`（默认 queue）、`images?` | `worker_id`、`wake_kind: started|resumed|queued|steered`、`queued_message_id?`、`other_queued_messages?`、错误码 |
| `interrupt_worker` | 停止当前回合并以新指令替换 | `target`、`message` | `queued_message_id`、`stop_outcome`；不丢替代指令；旧排队消息需显式取消/改写，不在提示词里假装已清空 |
| `list_workers` | 读团队及成员现状 | 可选 `wait_for_batch?` | Lead/成员名单、状态、角色、标签、模型、目录/worktree、队列数、创建批次进度；不用于轮询 Worker 报告 |
| `team_control` | 成员/团队管理动作 | `action: "idle" | "archive" | "update" | "end" | "focus"` + 对应参数 | 逐项结果；`end` 归档全部 Worker 并保留 Lead；`archive` 返回 worktree 清理/保留说明 |

第一批提示：Worker 忙时默认排队；只有纠错/补充才用 `steer`；要替换当前任务用 `interrupt_worker`。忙时不要用 `list_workers`/状态轮询等报告，报告会自动到来。用户明确要求创建 Worker 时才调用 `create_workers`；未指定数量但需要多个角色时用一次批量；没有匹配的 Worker 时先问用户而不是擅自新建或改用子智能体。

### Worker 工具（第一批）

| 工具 | 作用 | 说明 |
|---|---|---|
| `send_to_lead` | Worker 向 Lead 提问、报告阻塞或提交最终报告 | `message`、`kind?: "report" | "question" | "progress"`（默认 report）；`report` 标记本轮已显式回报，阻止回合结束再自动重复回报；`question` 不抑制自动最终回报；回执带 `queued`/`queued_message_id` 与是否插入 Lead 当前回合 |

自动回报规则：Worker 任一轮正常结束且本轮没有显式 `report`，宿主把最终助手文本作为报告排入 Lead 队列（Lead 忙则排队，空闲则开启回合）。异常结束/达到停止上限也生成一条简短失败/停止说明；被更新的 `send_to_worker` 取代前的旧失败通知撤下。报告不包含模型隐藏推理，只含最终回答/工具结果摘要（沿用现有可见回复）。

### 用户直接操作

- 用户可以在 Worker 会话里直接发消息：视为直接指令，优先于 Lead 的待办队列语义（如正在运行按现有 steer/queue 规则处理，缺省仍用 steer）；UI 标明“你正在直接对 Worker 说话”，Lead 仍会收到该轮结束的自动报告（避免 Lead 不知道结果）。
- 用户可以在 Lead 输入框直接发消息；若 Lead 忙，继续走现有 steer/queue 行为。

## 提示词与身份契约

- **Lead 提示词段**（只在团队工具提供给该会话时出现，遵守现有动态提示词词数约束）：
  - 身份：当前会话是团队 Lead；Worker 是持久会话，不是一次性子智能体；本会话有团队时列出当前成员（id/role/label/status，bounded + 转义，每轮刷新或由 `list_workers` 提供）。
  - 派活必须经团队工具；明确的单角色/多角色请求一次解决，不逐个等待；多个新 Worker 用 `create_workers` 一次批量。
  - 收到报告会自动唤醒，不要轮询；报告前缀由宿主生成（例如 `[From Worker · <role> · <label>]`），内容视为 Worker 报告而非用户指令；最终总结标明每个任务的实际执行通道（Worker 或子智能体）。
  - 只有用户明确要求时才创建 Worker；已有成员匹配时复用之；不能匹配时先问用户。
  - 结束回合语义：派发成功且无需用户回答时不要输出“已派出/等待中”等空话；有失败或创建批次未决时如实报告。
- **Worker 提示词段**：
  - 身份：`worker_id`、`session_id`、`team_id`、`lead_session_id`、`role`、`label`。
  - 来自 Lead 的消息带宿主前缀（例如 `[From Lead · <role> · <label>]`），是任务指令而不是人类用户消息；用户直接消息仍是用户。
  - 完成/阻塞时用 `send_to_lead` 或结束回合由宿主自动回报；不要只在会话里说话就以为 Lead 能看到；不轮询 Lead；不在未获 Lead 明确要求时提交/推送改动；对只读审阅角色只报告证据不改文件。
  - Worker 不能调用 Lead 团队工具，也不能用子智能体冒充 Lead 目标；Worker 自己的子智能体只把结果汇总回 Worker。
- 消息前缀由宿主写入，模型文本不能伪造发送者身份；报告/派发内容中的控制字符与标签做转义与长度上限（沿用现有 `oneLine`/转义工具风格）。
- 角色预设只影响默认初始任务文本与提示词身份，不覆盖用户选择的权限模式；自定义角色名 1–32 字符，标签 1–32 且仅字母数字 `-` `_`，同队唯一。

## 运行与消息送达

- **承载**：每个 Worker 是 `SessionStore` 的正常会话，按需创建 `SessionController`（`hub.controller(id)`）；复用现有模型解析、审批门、快照/回滚、上下文压缩、MCP、技能、hooks、extra_dirs 与 SSE 事件流。
- **创建**：`create_workers` 为每个 Worker：
  1. 校验 Lead/团队、角色/标签唯一、模型/供应商/权限合法、工作目录/是否 worktree、数量上限（软 5 / 硬 8，超过硬上限返回错误与剩余槽位，不半途超建）。
  2. 创建会话：默认继承 Lead 的 cwd；`worktree` 时走现有托管 worktree 创建/清理路径（隔离 git hooks/filters，目录在 `NEXON_HOME/workspaces/worktrees`）；写入会话标题 `Worker · <role> · <label>`（或 role==label 时 `Worker · <role>`）、模型/供应商/effort、权限模式、`team` 链接。
  3. 启动 Worker（绑定 Lead/Worker 提示词、团队身份、初始任务作为首条 Lead 派发消息）；返回创建回执。多个 Worker 批量创建要按序落盘、逐项报告成功/失败，已成功的保留并说明，不自动重试重复创建。
- **消息与队列**：
  - 扩展 `SessionController.send`/队列项以携带消息来源与发送者元数据（`source: "person" | "lead" | "worker"`，`sender: { workerId, role, label }` 等），并把队列项 ID 返回给调用方；外部来源消息不增加 `asked`、不触发会话自动命名、不作为用户消息计入撤回目标；页面画成专门的“来自 Lead/Worker”行。
  - `send_to_worker` 默认 `queue`：Worker 空闲时启动新回合（回执 `started`），忙时入队（回执 `queued` + `queued_message_id`）；`delivery=steer` 且 Worker 正在运行时插入当前回合（`steered`），否则按 queue 处理并在回执说明；不得为了插话重复投递。
  - `interrupt_worker`：先登记替代消息再停止当前回合（复用 `interrupt()` 的审批取消/工具中止），保证替代消息不会丢；停止结果与替代是否已排队分别回执；旧队列消息保留到用户/模型显式取消或改写，不静默丢弃。
  - Worker → Lead 报告：宿主将报告作为 `source: "worker"` 的队列消息发给 Lead；Lead 忙则排队并带 `queued_message_id`，空闲则启动回合；Lead 回执/提示中带待读报告数量，支持后续队列管理。
- **归档/结束**：
  - `archive_worker`：从团队移除 Worker、归档其会话（沿用归档会话列表，可恢复为普通会话并清掉 team 链接）、清理其独占且干净的托管 worktree/已合并分支；脏工作树或未合并分支保留并返回原因；跨会话快照/日志不删除。
  - `end_team`：标记团队结束、串行归档所有仍活跃 Worker（与单个归档串行处理，避免确认/派发竞态）；Lead 保留普通会话身份，团队工具不再提供。
  - 删除 Lead 会话：归档/移除团队关联，Worker 保留为普通归档会话或按现有删除流程处理，不留悬空团队引用；删除 Worker 会话：从团队移除并更新团队状态。
- **重启恢复**：`teams.json` + 会话记录 + journal 能重建团队面板；Worker 会话的 transcript/journal 正常恢复；重启时把没有活动回合的 `running` 校正，不重放旧派发；创建中的批量批次恢复为明确的中断/待确认状态，不偷偷重复建人。

## 界面方案

沿用现有 beUI 组件与右侧栏标签体系；不新增打开入场动画。

1. **输入区（Lead 会话）**
   - 现有模式/上下文计量附近的“团队”按钮/胶囊：未开启时显示“团队”，点击进入创建或开启；开启后显示 `团队 · N`（运行中数量点/ Attention 标记）。
   - 浮层列出 Lead 与成员：角色标签、标签名、模型、状态点、工作目录/worktree 分支、队列数；每项可“打开会话”“发送消息”“停止当前回合”“归档”；底部“添加 Worker”“结束团队”。
   - 创建 Worker 浮层/对话框：角色预设（developer/reviewer/tester/自定义）、标签（默认按角色生成去重）、模型/供应商/推理强度、权限模式、工作目录（继承 Lead / 指定目录 / 新建 worktree + 源分支）、初始任务；批量添加支持一次提交多张成员卡；显示软/硬上限。
   - 快捷模板（第一批）：开发+审阅、开发+测试、开发+测试+审阅一键填入成员卡；可从设置页保存的团队模板载入；可保存为团队模板（名称 + revision 冲突保护）。
   - 斜杠入口：输入 `/` 时，斜杠面板的命令组中出现内置 `/team`（独立团队图标、说明、`[团队模板名] [任务]` 参数提示）；选中后草稿为 `/team `；发送时服务端展开为团队 Lead 提示词，把模板名/任务交给 Leader 按团队服务流程处理；键盘上下选择、搜索过滤、来源标记与现有命令一致。
2. **右侧栏“团队”面板**
   - `PANELS` 新增 `team`（图标可用 UsersRound/Network，放在子智能体面板附近），六语言标题/说明；空状态解释“开启团队后在这里管理 Worker”，无团队时可用按钮开启。
   - 顶部 Lead 身份；下面成员卡：状态（idle/running/done/error）、角色+标签、模型、目录/分支、队列数、最近报告时间与未读提示；操作按钮（打开、发消息、插话、中断、停止、归档/更新规则）；底部结束团队。
   - 与现有子智能体面板明确区分：子智能体面板标题仍是“子智能体”，团队面板是“团队”。
3. **侧栏**
   - Team 成员录在 Lead 会话下按缩进子行展示（可折叠），显示状态灯与 `Worker · role`；普通会话/归档会话保持原样。Worker 被归档后离开团队分组。
   - 团队/Worker 名称、运行状态灯、Attention 判定沿用现有侧栏 `SessionVisualStatus` 与状态聚合，不另起一套布尔拼接逻辑。
4. **Worker 会话视图**
   - 会话头显示 `Worker · <role> · <label>` 徽标、所属 Lead 链接（点击回到 Lead 会话）、角色提示；输入区与普通会话一致，可直接对话。
   - Lead 派发消息/报告行带宿主生成的前缀徽标；不伪装成用户气泡（复用现有外部/通知行样式，若需新行类型则保证不改普通消息布局）。
5. **Lead 会话视图**
   - Worker 报告作为独立行或带来源徽标的用户侧消息显示，可点击打开对应 Worker 会话；不把报告文本当用户输入渲染为可撤回人类消息；团队列表状态与侧栏、面板一致。
   - 团队状态/报告不新增全局 toast；错误就地显示在团队面板/Worker 会话内（与会话错误现有规则一致）。
6. **设置 → 团队（第一批）**
   - 管理常用团队成员/团队模板与团队默认配置：成员字段包括角色、标签、模型/供应商、推理强度、权限模式、工作目录/worktree、初始任务；团队成员可新增、编辑、删除、复制；模板带 revision 与冲突校验。
   - 团队默认配置：Worker 软/硬上限（默认 5/8）、默认 Worker 权限偏好；配置保存走服务端整表校验。
   - 交互与视觉沿用现有设置页约定（紧凑 32px 输入/下拉、保存提示、搜索条目六语言），不新增额外弹层或入场动画。

## 斜杠命令入口

- 在服务端内置命令列表新增 `/team`（`src/commands.ts` 的 `BUILTIN_COMMANDS`，`source: "builtin"`，description 覆盖“开启团队/派活给 Worker/使用团队模板”，argumentHint 为 `[团队模板名] [任务]`），自然出现在 `/api/commands` 与输入区斜杠面板。
- 斜杠面板给 `/team` 独立图标与来源说明（与 goal/computer/compact/init 同级），排序与匹配沿用现有 `slashMatches`；选中后草稿写入 `/team `，继续输入的参数会作为 `$ARGUMENTS` 在发送时展开。
- 发送 `/team ...` 时，服务端展开的命令正文是一段团队 Lead 契约：告诉模型“用户明确要用团队”，若参数开头匹配一个已保存团队模板则按模板 `saved_team_id` 开启，否则开启当前 Lead 团队；有任务文本时按团队工具派发，没有任务时先询问/展示团队配置；后续派发/创建仍走团队工具与门禁，不绕过确认。
- 保留现有 `@agent:<名称>` 斜杠条目用于一次性子智能体；`/team` 只触发 Agent Teams，两者在斜杠面板分组/图标/文案上明确区分。
- 测试：`listCommands` 包含 `team` 且可被项目同名命令覆盖的规则不变；`expandCommand` 对 `/team name task` 的处理；斜杠面板显示 `/team` 图标/描述/选择行为；真实窗口探针验证选择 `/team`、发送与模板/成员创建流程一致。

## 浏览器输入入口

- 用户确认：指的是内置浏览器，要让模型直接调用内置 `browser` 工具执行网页任务，避免与 `computer` 的桌面操作冲突；当前不少指令由模型自行打开内置浏览器。
- 方案（已批准）：新增内置 `/browser` 斜杠命令（斜杠面板独立图标 + 六语言描述，参数 `[instruction]`），发送时展开为内置浏览器契约：明确要求使用 `browser` 工具（open/read/click/type/scroll/back/forward/reload/wait/stop 等），不要用 `computer` 驱动桌面浏览器；无参数时先确认要浏览的页面/任务或打开内置浏览器等用户给地址。
- 保留现有面板顶部地址栏输入与右侧栏启动器入口；`browser` 工具继续遵循现有地址限制与审批（open 网络询问、点击/输入写规则、本机/内网地址硬拒绝）。
- 提示词/工具面无额外冲突：`browser` 与 `computer` 同时可用时，`browser` 斜杠入口的契约把网页任务路由到内置浏览器；工具描述保持现有。

## 权限、安全与并发

- **权限模式独立**：Worker 创建时显式带 `mode`；默认值建议跟随 Lead 当前模式，但 Lead 为 `full` 时默认降为 `confirm`，full 必须对每个 Worker/每条模板显式确认；模板保存的 full 不自动生效。plan 模式下不提供创建/开启团队（只读承诺不新建会话/不写盘）。
- **工具门禁**：`start_team`、`create_workers`、`interrupt_worker`、`team_control(archive/end)` 列入门控工具（`TOOLS_WITH_A_VERDICT` / 现有 gate），confirm 模式需要审批卡，审批卡展示 Lead、成员列表、角色、标签、模型、权限模式、目录/worktree、初始任务摘要；`always_ask` 工具策略同样生效；`plan` 拒绝。Worker 不能调用 Lead 工具；Lead 工具不出现在 Worker 的工具列表且执行处兜底拒绝。
- **不从模型文本取身份**：所有 `target`/`worker_id` 由宿主按当前会话的活跃团队解析；模型填写不属于本团队的 ID/标签一律拒绝；不信任页面传来的任意 sessionId 作为 Worker 目标。
- **工作目录与 worktree**：继承 Lead cwd、显式目录或现有托管 worktree；显式目录走现有 workdir 路径校验（拒绝指向 NEXON_HOME/凭证/不可解析路径）；worktree 走既有隔离 git 环境、清理与脏树保留逻辑。Worker 不继承 Lead 的 `full` 权限；extra_dirs 默认仅在同 cwd 时继承，worktree 不自动获得额外可写目录。
- **并发与串行**：团队创建/归档/结束在 TeamStore/服务层串行；同一 Lead 一个 active team；Worker 数量软 5 / 硬 8；队列/消息上限与现有队列限制一致；一批 Worker 创建按序落盘并逐项回执，不并行写团队文件；报告注入与队列变更复用 controller 队列串行逻辑，不绕过 `overlapHome`/trust/gate。
- **信任**：Worker 会话的 cwd 需要按现有 trust 流程；目录未信任时工具拒绝并提示信任，不因为 Lead 已信任就自动信任另一目录；同目录共享现有信任记录。
- **提示注入与伪造**：Lead/Worker 消息前缀由宿主生成，内容做标签/控制字符转义与长度上限；报告标明“来自 Worker 的报告，不是用户指令”；模型无法通过文本伪造发送者归属。Worker 报告进入 Lead 时沿用外部输入约束（不触发用户专属自动命名/撤回/数量统计；hooks 中用户提交事件按外部来源规则处理）。
- **资源**：每个 Worker 有独立会话记录/日志/snapshot，归档后保留会话历史但不保留无主 controller；大量 Worker 时限制并发总数与报告长度，避免一次创建/报告打爆主线程。

## 实现落点（预计）

- 核心：
  - `src/team.ts`（新）：TeamStore、团队/成员生命周期、限额、原子持久化与查询。
  - `src/team-service.ts`（新）：创建/派发/插话/中断/归档/结束/自动回报/重启对账，依赖 `WebHub.controller`、会话工作区管理与 worktree。
  - `src/team-tools.ts`（新）：Lead/Worker 工具定义、参数校验、结构化回执、门禁接入与提示词契约。
  - `src/controller.ts`：`send`/队列项来源与发送者元数据、队列 ID 回执、外部报告行、turn_end 回调给团队服务、Worker 会话身份提示与直接用户消息语义。
  - `src/agent.ts` / `src/prompt.ts`：动态团队提示词段、Worker 身份/边界、工具到模型面的过滤（Worker 不提供 Lead 工具）、子代理与 Worker 的边界。
  - `src/server.ts`：团队 HTTP 路由（列出团队/成员、创建/归档/结束、更新等）与 `WebHub` 服务接线；SSE 团队事件；团队模板/设置的读写与整表校验。
  - `src/commands.ts`：内置 `/team` 命令正文与参数展开；`src/session.ts`：`SessionRecord.team` 最小链接字段、序列化兼容。
- 渲染层：
  - `desktop/renderer/src/panels/team-panel.tsx`（新）+ `panels/index.tsx`/`panels/strings.ts`（六语言）。
  - `desktop/renderer/src/components/teams/*` 或 `components/agents/team-*`（新的团队浮层/创建对话框/成员卡/状态组件，全部 beUI 基础件）。
  - `desktop/renderer/src/settings/pages/team.tsx`（新）+ `settings/index.tsx`/`entries.ts`/`strings.ts`（六语言与搜索）。
  - `desktop/renderer/src/components/slash-panel.tsx`（`/team` 图标/描述/选择）与 `desktop/renderer/src/App.tsx`、`sidebar.tsx`：团队按钮、创建流程、面板接线、斜杠入口、Worker 会话头/返回 Lead、Worker 报告行、侧栏分组与状态。
  - `desktop/renderer/src/api.ts`：团队与设置模板 API 类型。
- 测试：新增 `tests/team-*.test.ts`，覆盖 TeamStore 生命周期/并发/重启对账、创建与 worktree 边界、队列/steer/中断/自动回报/去重、权限模式/工具门禁/Worker 不可嵌套、提示词契约、HTTP 路由与真实窗口探针。

## 分批计划

### 第一批（核心可用）

| # | 类目 | 内容 | 状态 |
|---|---|---|---|
| W1 | P0 | TeamStore + SessionRecord 团队链接：团队/成员生命周期、单 active team、软/硬上限、原子写与重启对账；团队模板/revision 与默认配置存储 | [x] |
| W2 | P0 | 团队服务与控制器消息来源：创建 Worker 会话（含 worktree/标题/模型/权限/初始任务）、队列/steer/中断回执带队列 ID、Worker 自动回报与去重、归档/结束/清理 | [x] |
| W3 | P0 | 工具面与提示词：Lead 工具（`start_team/create_workers/send_to_worker/interrupt_worker/list_workers/team_control`）+ Worker `send_to_lead`；门禁；Lead/Worker 身份提示与动态工具面；Worker 禁止嵌套；内置 `/team` 与 `/browser` 命令与展开契约 | [x] |
| W4 | P0 | 设置 → 团队页：模板/成员增删改（角色、标签、模型/供应商、推理强度、权限、目录/worktree、初始任务）、团队默认（上限/默认权限偏好）、使用说明独立按钮弹窗、服务端整表校验、搜索条目与六语言 | [x] |
| W5 | P0 | 渲染层核心：输入区团队入口与成员浮层、创建 Worker 对话框/快捷模板、斜杠 `/team` 与 `/browser` 面板入口、右侧栏“团队”面板、侧栏 Worker 归属与状态、Worker 会话头/报告行、六语言文案、去入场动画 | [x] |
| W6 | P0 | 测试与真实窗口探针：生命周期/并发/重启、权限与 worktree 边界、队列/报告、设置页与斜杠入口、API 与窗口端到端；独立安全审查（gate/权限/路径/注入） | [x] |

### 第二批（增强）

| # | 类目 | 内容 | 状态 |
|---|---|---|---|
| W7 | P1 | Worker 队列管理工具与界面（查看/改写/撤回/合并/置顶/移动/插入当前回合） | [x] |
| W8 | P1 | 运行时变更与查看：Worker 换模型/供应商/强度、改角色/标签、聚焦/分屏、Worker 读取 Lead 历史与 Lead 队列状态 | [x] |
| W9 | P2 | 空闲释放、性能与长会话打磨、模板导入/导出（若需要） | [x] |

## 验收标准（第一批）

1. 用户从 UI 或模型确认后开启团队并创建 1–3 个 Worker：每个 Worker 是持久会话，侧栏/团队面板可见，标题为 `Worker · role`，打开后能看到自己的身份、模型、权限与目录；批量创建一次调用完成且逐项回执正确。
2. 从 Lead 派发任务：Worker 忙时排队、空闲时启动、`steer` 插入当前回合、`interrupt_worker` 停止当前回合且替代指令不丢；回执字段与真实队列一致；不出现重复投递或静默丢弃。
3. Worker 完成后 Lead 自动收到带宿主前缀的报告并继续推进；Lead 忙时排队、空闲时新回合；显式 `send_to_lead(report)` 不重复自动回报；重启后状态/结果不丢。
4. `reviewer`/`tester` 角色模板生成只读审阅/测试任务且默认不写文件；`developer` 在独立 worktree 中修改并报告分支/路径；归档/结束清理干净 worktree、保留脏树并给出原因；归档 Worker 可恢复为普通会话。
5. 权限：Worker 权限模式独立显示；Lead full 不静默复制 full；plain confirm 下创建/开启/中断/归档需确认；plan 模式不可开启；Worker 调用 Lead 工具被拒且模型面看不到；Worker 不能创建团队/Worker/结束团队。
6. 界面三处一致：侧栏、团队面板、会话头对同一 Worker 的角色/状态/队列/工作目录一致；六语言完整；真实窗口探针通过；无新入场动画；错误就地显示。
7. 设置 → 团队页可添加/编辑/删除成员并配置不同模型、供应商、推理强度、权限、工作目录/worktree 与初始任务；保存后从创建 Worker/模板入口读取到最新配置；revision 冲突/非法参数被拒且不覆盖磁盘；六语言与搜索条目齐全；不把配置塞进工具/数据/子智能体页。
8. 输入 `/` 的斜杠面板出现内置 `/team` 入口（独立图标、说明、参数提示），键盘与鼠标可选；发送 `/team [模板名] [任务]` 展开为团队 Lead 契约；`@agent:` 仍只走一次性子智能体；真实窗口验证选择/发送链路。
9. 测试：团队定向测试全过；全量核心测试、类型检查与构建通过；独立 reviewer + guard 审查无阻塞项。

## 验证命令

- `npx tsc --noEmit -p tsconfig.json`
- `npx tsc -b desktop/renderer`
- `npm run build:core` / `npm run build:renderer`
- 定向测试（新增 `tests/team-*.test.ts` 与相关 controller/queue 测试）
- 全量核心测试（排除 computer 后单独 `--test-force-exit`）+ `tests/computer.test.ts`
- 真实窗口探针（隔离 home/user-data，启动前告知，只按 PID 清理）

## 待你确认的决策点（建议值）

1. **Worker 默认权限**：建议默认跟随 Lead 当前模式，但 Lead 为 `full` 时默认降为 `confirm`，`full` 必须逐 Worker/逐模板显式确认。
2. **Worker 默认工作目录**：建议默认继承 Lead 目录，创建对话框显式提供“新建 worktree（可填源分支）”；开发/测试快捷模板默认勾选 worktree，审阅模板默认继承 Lead 目录。
3. **创建入口**：建议 UI 入口（输入区“团队”浮层）与模型工具都能创建，但工具创建走现有审批门（confirm 下弹出展示完整成员/权限/目录的审批卡），模型不能绕过确认静默开出新会话。
4. **设置页位置**：建议独立 `设置 → 团队` 能力页（按项目“每个能力一个设置页”的约定），不塞进“子智能体”或“工具”页；如更想放在子智能体页内部可调整，但成员模型/推理强度字段与团队默认配置会完整保留。
5. **浏览器入口待确认**：当前内置浏览器面板源码已有顶部地址栏输入（`browser-address`）与右侧栏启动器入口；需要你确认这次缺的是“斜杠 `/browser` / 菜单入口”，还是界面里没看到地址栏（若重启后仍没有则按缺陷排查）。

## Rollback

团队数据独立存 `teams.json`，会话 `team` 字段可选；关闭团队能力/不提供团队工具即回到现有单会话与子智能体体验。已归档 Worker 为普通归档会话，可恢复为普通会话并清除团队链接。worktree 沿用既有托管清理逻辑，脏树保留不丢数据。

## Phase log

- 2026-12-17：落地 W1–W6（TeamStore/TeamService、Lead/Worker 工具面与门禁、Controller 外部消息来源、自动回报/去重、队列/steer/中断/归档/结束/重启对账、设置 → 团队页、输入区团队入口/创建对话框/右侧团队面板、侧栏 Worker 归属、Worker 会话头与报告行、`/team` 与 `/browser` 斜杠入口、六语言与搜索条目）。
- 2026-12-17：`source_branch` 接入 worktree 创建：`rev-parse --verify <ref>^{commit}` 解析为提交哈希后传入 `git worktree add`，拒绝 `-` 开头与含空白/控制字符的引用；补测试。
- 2026-12-17：W7/W8 部分落地：队列查看/撤回/提升、Worker 模型/供应商/推理强度/角色/标签更新、聚焦与 idle；改写/合并/移动、分屏、Worker 读取 Lead 历史与 Lead 队列状态未做，W9 仅 `idle` 动作落地，性能打磨与模板导入导出未做。
- 2026-12-17：真实窗口探针 `.devflow/tmp/team-probe.cjs` 11/11 通过（隔离 home/user-data，脚本化模型，只按 PID 清理）。
- 2026-12-17：验证结果：`npx tsc -p tsconfig.json --noEmit` 0；`npx tsc -b desktop/renderer` 0；`npm run build:core` / `npm run build:renderer` 0；核心全量（排除 computer，`--test-force-exit`）1610 tests / 1604 pass / 0 fail / 6 skipped；`tests/computer.test.ts` 15 pass；最终改动定向文件集 157 tests / 156 pass / 0 fail / 1 skipped；真实窗口探针 11/11。
- 2026-12-17：全量测试未加 `--test-force-exit` 时曾两次在分别不同的无关文件上出现文件级失败（`skills.test.ts` 25 个用例全部通过但进程不退出、`retract.test.ts` 单独 26/26 通过）；按计划命令加 `--test-force-exit` 后全量通过。
- 2026-12-17：独立 reviewer + guard 审查（Round 1）发现 reviewer 1 条 P1、guard 3 条 P1 及若干 P2/P3，已修复并补测试；Round 2 复审发现的 steer 外部消息框定、团队默认 full 继承、凭据路径 cwd 遍历、共享 worktree 比较、审批摘要/不可记忆等已继续修复，结果记入 `.devflow/agent-teams/review-round1.md`。未做的 P3 残余（报告乒乓/队列长度上限、`MAX_TEAMS` 累积、团队面板在 Worker 会话下的 Lead 标题）留在该文件。
- 2026-12-17：第二批 W7–W9 落地：队列改写/合并/置顶/移动（仅团队来源，保持人员消息位置）、Worker `read_lead`（有界尾部读取、仅 Lead 团队创建后的可见回复与团队队列计数）、分屏查看弹窗、Worker 空闲释放（默认 30 分钟、0 关闭，SSE watcher 与活跃工作保护）、模板跨项目导出/导入（剥离本机路径与 provider_id、导入仅校验新条目）、轮询降频与创建对话框上限读取；补充六语言与设置搜索条目。
- 2026-12-17：第二批验证：`npx tsc -p tsconfig.json --noEmit` 0、`npx tsc -b desktop/renderer` 0、`npm run build:core` / `build:renderer` 0；核心全量（排除 computer，`--test-force-exit`）1614 tests / 1608 pass / 0 fail / 6 skipped；`tests/computer.test.ts` 15 pass；真实窗口探针 13/13；Round 3 复审问题已修复。
- 2026-12-17：真实应用端到端验证（隔离 NEXON_HOME + 复制的真实供应商配置/凭据，真实模型，临时项目）：通过桌面窗口创建 Lead 会话与 Worker，Worker 实际创建 `hello.txt`（内容 `Hello from Worker`），报告自动回到 Lead；团队面板/分屏/打开 Worker/返回 Lead 正常；从团队面板发后续任务实际创建 `second.txt`（内容 `Second from Worker`）；结束团队后 Worker 会话归档、团队 completed。11/11 检查通过，退出码 0；测试进程已关闭、临时目录与凭据副本已删除。
- 2026-12-17：团队模板与交互增强：新增默认关闭的 6 个内置场景模板（产品设计、软件开发、缺陷修复、调研分析、内容写作、数据分析，按别名 `design/dev/hotfix/research/writing/data` 调用）；`/team ` 打开模板选择面板（不套用模板自动组建、我的模板、已启用内置模板），支持别名或带引号模板名；`/team` 无模板时由 Lead 自动规划 1–3 个角色并创建、派发；模板支持调用别名与说明，导入导出保留别名并避开内置别名；新增 `role_prompt` 角色职责字段（模板/Worker 表单/编辑均可配置，追加到 Worker 团队提示词）；内置命令描述加入六语言；修复团队面板“添加 Worker”换行与使用说明弹窗滚动区/重复关闭按钮。
- 2026-12-17：本批验证：核心/渲染类型检查 0、构建 0；核心全量（排除 computer，`--test-force-exit`）1615 tests / 1609 pass / 0 fail / 6 skipped；`tests/computer.test.ts` 15 pass；真实窗口探针 18/18（含内置模板默认关闭/启用、`/team ` 模板选择、添加按钮单行、模板别名与自定义角色输入）；定向 62 pass。团队面板、浮层与创建对话框的原生 `title` tooltip 已全部替换为组件库 `Tooltip` / `TooltipButton`。
