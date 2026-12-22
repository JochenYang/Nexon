# Nex精灵协调者与来源语义

- Status: draft
- Plan date: 2026-12-21
- Risk: medium（涉及助手工具面、会话派发、后台任务与权限门；不改认证、支付与外部凭据）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
把两件事收敛到同一套理解里：一是「来源」只表示这一轮引用过的外部网页，本地文件属于过程材料，不应进入来源列表；二是把现有 Nex精灵 升级成常驻协调者：理解目标、拆分并对独立会话派发任务、跟踪进度、按完成标准验收、维护事项简报与工作状态，并在有结果或需要决策时向用户汇报。协调者不另起一个新的机器人，直接使用现有 Nex精灵会话、Spaces、子智能体、后台任务和统一后台工作面板。

## Scope
- Must-have: W1–W8：来源语义修正、协调者提示与红线、事项工具与简报、任务派发与队列、验收与汇报、安全权限、桌面面板。
- 建议同批或紧随: W9（新对话片段、轮次预算、工作状态账本、记忆证据状态）。
- Out of scope: 云端执行与云端会话交接；远端灰度策略与发布包变体；接入外部即时通讯渠道；以 SQLite 替换现有版本化 JSON 存储；原生系统沙盒；无人值守的桌面操控；完整的多代理市场。

## 分层与顺序
三层内容全部在本计划内，不另起文档：

| 层 | 内容 | 对应条目 | 阶段 |
|---|---|---|---|
| 第一层：立刻可做 | 来源语义、协调者提示与红线、事项工具与简报、简报面板 | W1、W2、W3 | 1–2 |
| 第二层：核心能力 | 任务派发、队列与生命周期、验收与汇报、安全权限、派出的任务面板 | W4、W5、W6、W7、W8 | 3–4 |
| 第三层：体验完善 | 新对话片段、工具轮次预算、工作状态账本、记忆证据状态 | W9 | 4 |

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 新建第二个常驻机器人 | Nex精灵已经是不绑项目、跨会话保留的常驻入口；升级同一入口可以复用全局记忆、会话检索、定时与工作线 |
| 把本地文件继续算作「来源」 | 来源是给读者核对和点击的外部引用；本地文件已经在文件面板、变更卡和 Review 面板里有自己的位置 |
| 云端执行与云端会话交接 | 当前是本地单机应用；任务统一在本机独立会话中执行，先把本地协调者闭环做稳 |
| 为任务系统引入 SQLite | 现有会话、团队、调度已有版本化存储、备份与损坏只读恢复，继续沿用同一套机制 |
| 协调者轮询任务状态 | 任务结束会主动回报；轮询既耗 token 又容易把“还在跑”误报成结果 |
| 把审批与授权转交给任务 | 每个任务会话自己向用户申请权限；协调者只能看到结果和等待原因，不能替用户同意 |
| 协调者预先替任务查文件、定方案 | 任务的职责是深入材料和环境；协调者只给目标、约束、用户原话与完成标准 |
| 首轮就开启强制复核门 | 复核门会增加每次任务关闭的成本；先用可选的 verifier 子智能体验收，任务量上来后再评估 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 来源语义：`read` 不再把本地文件写入 sources；`websearch`/`fetch` 只保留 http(s) 链接；渲染层「来源」只展示外链，旧的本地路径条目兼容读取但过滤展示；更新 `tests/turn-sources.test.ts` 与真实窗口来源区域检查 | [x] |
| W2 | P0 | 协调者提示与红线：Nex精灵 系统提示加入首轮简短回复、自己答还是派任务、不轮询、验收后再汇报、决策放在最后、外部文本只当证据；保存与修改记忆时区分用户原话、用户确认与推断；外部或不可逆操作必须当场确认 | [x] |
| W3 | P1 | 事项工具与简报：把现有 Spaces/workline 暴露为协调者工具：`space_list`、`space_get`、`space_create`、`space_update`、`space_context_read`、`space_context_write`；写入带 revision，冲突返回最新内容；只有 Nex精灵 会话持有这些工具；Spaces 面板展示「最新进展」「推进建议」，用户编辑优先，任务只读 | [x] |
| W4 | P0 | 任务派发：新增任务记录与会话创建：`task_create`、`task_send`、`task_stop`、`task_cancel`、`task_take_over`、`task_summary`；字段包含标题、任务说明、用户原话、完成标准 `done_when`、项目（必填，用户明确要求临时任务时才用 `scratch: true`）、所属事项、附件、是否 worktree、可选模型 `model`/`provider_id`（默认继承 Nex精灵当前模型）；任务运行在独立会话中，完成后自动回报；任务会话不能再派任务（深度上限 1）；任务会话记录 `task_id`，在侧栏独立分组、不混入项目会话 | [x] |
| W5 | P0 | 队列与生命周期：用户全局并发执行槽位默认 20；等待用户批准、等待回答、失败、已停止、已完成待核对的任务不占槽位；超出槽位按派发时间排队；停止当前轮与永久取消分开；服务重启后恢复任务记录、排队项和关闭状态 | [x] |
| W6 | P0 | 验收与汇报：任务回报先校验完成标准；协调者自己最多三轮工具检查，超过则用只读 explorer/verifier 子智能体或让原任务补充证据；`task_summary` 记录已验证结论与交付物；区分交付文件与证据文件；用户发起的一轮默认不重复播报，只有跨任务影响时才提醒 | [x] |
| W7 | P1 | 桌面面板：统一后台工作面板或独立「派出的任务」区域展示任务状态、等待原因、所属事项、打开原会话、停止、取消、继续、查看结论；侧栏独立「派出的任务」分组；Spaces 面板补齐事项简报与交付物 Library；六语言文案同步 | [x] |
| W8 | P1 | 安全与权限：派发前校验项目路径、文件夹信任、不与 `NEXON_HOME` 重叠、worktree 可用性与附件路径；任务会话使用自己的权限门与审批，协调者不能代答；工具面仅 Nex精灵 可见；派发、停止、取消、验收写入事件与日志，便于追踪 | [x] |
| W9 | P2 | 连续性与体验：给 Nex精灵 增加「开启新对话片段」，保留全局记忆、事项和任务状态，旧对话仍可检索；协调者工具轮次预算；工作状态账本接入跨事项约定与纠正；记忆条目区分来源与确认状态 | [x] |
| W10 | P1 | 新会话空页与派发模型：空页移除 slogan/原则卡片，无会话标题栏，改为大号品牌标记 + 居中 composer；品牌与 composer 之间显示按时段的问候语与每日轮换趣味短句；composer 下方显示项目目录选择器（最近打开项目优先，回退临时工作区）与当前目录路径；发送首条消息自动创建会话；启动默认进入新会话空页而非恢复上次会话；侧栏「新建任务」直接进入空页，不再弹项目选择菜单；空页临时换模型只作用于本次新会话、不写供应商默认；`task_create` 支持显式 `model`/`provider_id`，默认继承 Nex精灵当前模型，校验供应商启用且模型可用 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2 | 条目全 `[x]`；来源列表只出现外部链接，本地文件不再出现；协调者提示与红线通过提示词测试；定向测试、核心与渲染层类型检查、构建通过 |
| 2 | W3 | 条目全 `[x]`；事项工具只在 Nex精灵 会话可见，简报 revision 冲突与用户编辑优先通过测试；Spaces 面板展示简报；定向测试通过 |
| 3 | W4, W5, W6, W8 | 条目全 `[x]`；任务创建、回报、槽位、排队、停止/取消、验收记录、权限与深度上限全部通过测试与脚本化模型端到端验证 |
| 4 | W7, W9 | 条目全 `[x]`；桌面面板与六语言文案通过真实窗口探针；新对话片段与轮次预算通过测试；全量测试、构建与门禁通过 |
| 5 | W10 | 条目全 `[x]`；空页无 slogan/原则卡片、居中 composer 与目录行通过真实窗口探针；派发模型继承/显式覆盖/非法拒绝通过测试；空页换模型不改默认通过测试；定向测试、构建与全量测试通过 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| `read` 把本地文件路径写入工具来源，来源面板列出本地文件 | modified | `src/tools/index.ts`、`src/controller.ts`、`desktop/renderer/src/lib/turn-sources.ts`、`desktop/renderer/src/App.tsx` |
| Nex精灵 只有常驻助手提示，没有协调者分工、任务派发和验收规则 | modified | `src/prompt.ts`、`src/agent.ts` |
| Spaces/workline 只有存储、API 与面板，没有面向模型的工具 | modified | `src/workline.ts`、`src/server.ts`、`src/agent.ts`、`desktop/renderer/src/panels/spaces-panel.tsx` |
| 任务派发、排队、验收和跨会话回报不存在 | added | 新增任务存储与协调者工具模块、`src/controller.ts`、`src/server.ts` |
| 统一后台工作面板只投影后台命令、Worker 和子智能体 | modified | `src/background-work.ts`、`desktop/renderer/src/panels/tasks-panel.tsx` |
| Nex精灵 的工具面只包含检索、定时与本地事务 | modified | `src/agent.ts`、`src/policy.ts`、`src/permission-gate.ts` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 本地文件不是来源 | 成功 `read` 一个文本文件、一个图片文件 | 工具结果不产生 `sources`；来源面板不显示本地路径 | `tests/turn-sources.test.ts` 扩展 |
| 2 (W1) | 外链仍是来源 | `websearch` 与 `fetch` 成功返回页面 | 来源包含 http(s) 链接，去重并按域名展示；凭证参数被去掉 | `tests/turn-sources.test.ts`、脚本化模型测试 |
| 3 (W1) | 旧会话兼容 | 旧 journal 中带 `path` 的 sources | 读取不报错，渲染层过滤本地路径，其他内容正常 | `tests/turn-sources.test.ts` |
| 4 (W2) | 协调者提示 | 构造 Nex精灵 会话系统提示 | 包含分工、验收、不轮询、红线与记忆证据规则；项目会话不含协调者段落 | `tests/assistant.test.ts` 扩展 |
| 5 (W2) | 首轮回复与决策 | 脚本化模型收到用户消息后先派任务 | 第一条对外回复简短且先于派发；需要决策时最后给出推荐 | 提示词断言 + 真实窗口脚本化会话 |
| 6 (W3) | 事项工具面 | 检查 Nex精灵 与普通项目会话的工具列表 | 只有 Nex精灵 能看到事项工具与任务工具；普通会话不出现 | `tests/assistant.test.ts` 扩展 |
| 7 (W3) | 简报写入与冲突 | 读取 revision 后写入；用旧 revision 再写 | 写入成功 revision 递增；旧 revision 返回冲突与最新内容 | `tests/workline.test.ts` 扩展 |
| 8 (W3) | 简报面板 | 用户在幻灯片中编辑简报并保存，另一个窗口写过 | 用户编辑优先且不静默覆盖；面板展示最新进展与推进建议 | `tests/workline.test.ts`、真实窗口探针 |
| 9 (W4) | 派发任务 | 协调者调用 `task_create` 传入标题、说明、用户原话、完成标准、项目与事项 | 创建独立会话与任务记录；任务会话收到任务上下文与附件；返回会话 ID 与排队状态 | 新增 `tests/coordinator-tasks.test.ts` |
| 10 (W4) | 嵌套派发被拒 | 在任务会话中尝试调用任务工具 | 任务工具不可见或调用被拒；深度限制为 1 | `tests/coordinator-tasks.test.ts` |
| 11 (W4) | 继续与停止 | 对已完成任务 `task_send`；对运行中任务 `task_stop` 后再 `task_cancel` | 继续启动新一轮；停止保持任务打开；取消后不可恢复 | `tests/coordinator-tasks.test.ts` |
| 12 (W5) | 槽位与排队 | 同时派发超过 20 个任务，其中部分等待批准或失败 | 只有执行中的占槽位；等待项不占槽位；超出的任务按派发顺序排队并在槽位释放后启动 | `tests/coordinator-tasks.test.ts` |
| 13 (W5) | 重启恢复 | 服务在任务运行与排队中重启 | 任务与排队记录恢复；关闭与取消状态保持；不重复执行已完成轮次 | `tests/coordinator-tasks.test.ts`、重启脚本 |
| 14 (W6) | 验收后才关闭 | 任务回报满足或不满足完成标准；协调者检查后记录结论 | 满足才可记录完成；未满足可返工或保持待核对；结论与交付物进入任务记录 | `tests/coordinator-tasks.test.ts` |
| 15 (W6) | 交付物与证据 | 任务列出截图、日志、最终文件 | 最终文件进入交付物；截图与日志作为证据保留在任务里 | `tests/coordinator-tasks.test.ts` |
| 16 (W8) | 安全边界 | 派发到未信任或与 `NEXON_HOME` 重叠的目录；任务请求审批 | 派发前被拒；任务使用自己的权限门，协调者不能代答；记录事件与日志 | `tests/coordinator-tasks.test.ts`、`tests/assistant.test.ts` 扩展 |
| 17 (W7) | 面板操作 | 在桌面面板查看任务、打开原会话、停止、取消、继续 | 状态与等待原因正确；操作后列表刷新；六语言文案齐全 | `tests/settings-ui-helpers.test.ts`、真实窗口探针 |
| 18 (W9) | 新对话片段 | 在 Nex精灵 中选择开启新对话 | 新对话保留事项、记忆与任务状态；旧对话仍可搜索；协调者工具轮次预算生效 | `tests/coordinator-tasks.test.ts`、`tests/assistant.test.ts` 扩展 |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `cd desktop/renderer && npx tsc -b --pretty false && npx oxlint && cd ../.. && npm run build:renderer`
- `npm run build:core`
- `npx tsx --import ./tests/fixtures/loopback-port.ts --import ./tests/fixtures/test-isolation.ts --test tests/turn-sources.test.ts tests/assistant.test.ts tests/workline.test.ts tests/coordinator-tasks.test.ts tests/background-work.test.ts tests/permission-gate-hardening.test.ts`
- 真实窗口探针：Nex精灵 来源只显示外链、事项简报编辑冲突、派发任务面板、停止/取消/继续、验收汇报

## Frozen checks
| 路径 | 为什么冻结 |
|---|---|
| 现有文件夹信任、`NEXON_HOME` 重叠与越界路径测试 | 任务派发与新工具不得绕过原有权限边界 |
| 现有审批、工具策略与旁路只读测试 | 协调者与任务会话必须走同一权限门，不能出现旁路放行 |
| 现有后台命令、Worker、子智能体与停止级联测试 | 任务投影接入统一后台工作时不得破坏既有停止与未读语义 |
| 现有会话、团队与调度存储迁移测试 | 新增任务存储沿用版本化格式，不得回退既有迁移与只读恢复 |

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 云端执行、云端会话交接与远程任务 | 当前是本地单机应用，任务只在本机独立会话中运行；没有云端后端 | 出现云后端或跨设备接续需求时 |
| 强制复核门（任务必须经复核任务关闭） | 先使用可选 verifier 子智能体验收，等任务数量与误关闭问题出现后再加 | 验收复核成为稳定需求时 |
| 外部即时通讯渠道与跨端会话 | 单机桌面定位，先把手头协调者闭环做稳 | 需要从手机或聊天工具操作 Nexon 时 |
| 协调者完整电脑操控 | 涉及跨进程桌面控制与高风险授权 | 单独的安全立项与权限设计后 |
| 把任务存储迁到数据库 | 现有版本化 JSON 与文件锁足够支撑本地规模 | 任务量、查询复杂度或并发写入成为瓶颈时 |

## Rollback
- 来源语义：`src/tools/index.ts`、`src/controller.ts`、`desktop/renderer/src/lib/turn-sources.ts` 与 `App.tsx` 的改动可独立回退；旧 journal 的 `path` 条目保留兼容读取。
- 协调者提示：`src/prompt.ts` 的协调者段落单独开关或按 `sessionKind === "assistant"` 注入，回退不影响项目会话。
- 事项工具与任务系统：新增模块与路由独立于既有会话主流程；任务存储放在 `NEXON_HOME` 下独立文件，回退后旧会话与工作线数据不变。
- 面板：任务区域与事项简报展示按组件回退，不影响底层 API 与其他面板。

## 已知坑
- 云端执行明确不做：不要为任务工具预留假的“云端”字段或占位分支；任务只在本机独立会话中执行。
- `read` 改为不产出 sources 后，旧会话和旧 journal 里仍有 `path` 条目；读取必须兼容并过滤展示，不能把旧数据当损坏。
- 任务会话的模型、工具与权限与普通会话同源；派发时不要绕过 `checkWorkdirPath`、文件夹信任与 `NEXON_HOME` 重叠检查。
- 协调者工具面只对 Nex精灵 可见；普通会话与子智能体拿到这些工具会绕过协调者的职责与深度限制。
- 任务必须由用户指定项目路径，模型不得猜测项目；只有用户明确说“临时任务/无项目”才用 `scratch: true`。附件必须在项目目录内、拒绝 NTFS 备用数据流与凭据形状路径。任务会话不得继承 `full` 模式（即使 assistant 处于 full，也以 confirm 启动）；审批不在 Always Allow 下常驻记住任务类工具。
- 任务结束回报与“用户自己发起的轮次”要分开；用户自己打开任务会话发的消息，不应被协调者重写 report 或重复播报；任务会话被删除时任务关闭并释放槽位。
- `tasks.json` 损坏或是新版本时保持只读并允许服务启动；重启恢复只结算仍在运行的轮次，关闭和取消状态保持。
- 项目文件 `.nexon/settings.json` 不能覆盖权限与复核默认值；新增设置同样遵守单一设置 schema。
- UI 改动遵循 `design.md` 与 beUI 组件，六语言文案同步并在真实窗口检查；`src/` 改动后 `npm run build:core`，渲染层改动后 `npm run build:renderer`。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|---|---|---|---|
| 计划建立 | 2026-12-21 | 来源语义核对：`src/tools/index.ts`、`src/controller.ts`、`desktop/renderer/src/turn-sources.ts`；Nex精灵 协调者方向与落地顺序梳理 | 草稿，待用户确认 |
| 1 | 2026-12-21 | W1/W2：`tests/turn-sources.test.ts`、`tests/assistant.test.ts`、`tests/tools-fetch.test.ts`、`tests/tools-websearch.test.ts` 54 pass；核心与渲染层 `tsc` 0 | 完成 |
| 2 | 2026-12-21 | W3：`src/tools/space.ts`、`src/tools/index.ts`、`src/policy.ts`、`src/agent.ts`、`desktop/renderer/src/panels/spaces-panel.tsx`、`desktop/renderer/src/lib/space-brief.ts`；`tests/workline.test.ts`、`tests/assistant.test.ts`、`tests/panel-strings.test.ts` 21 pass；核心与渲染层 `tsc`、`build:core`、`build:renderer` 通过；真实窗口探针 `desktop/scripts/spaces-probe.js` 4/4 通过（简报展示、冲突保留草稿、再次保存成功、无异常） | 完成 |
| 3 | 2026-12-21 | W4/W5/W6/W8：`src/coordinator-tasks.ts`、`src/tools/coordinator.ts`、`src/tools/index.ts`、`src/policy.ts`、`src/agent.ts`、`src/controller.ts`、`src/server.ts`、`src/settings-schema.ts`、`src/prompt.ts`、渲染层任务消息来源与六语言文案；新增 `tests/coordinator-tasks.test.ts` 7 pass（派发/独立会话/回报/验收、停止取消接管、槽位排队、审批等待不占槽、安全校验、重启恢复、脚本化模型端到端）；定向套件 37 pass，i18n 10 pass；核心与渲染层 `tsc`、`build:core`、`build:renderer` 通过 | 完成 |
| 4 | 2026-12-21 | W7/W9：`desktop/renderer/src/panels/tasks-panel.tsx` 新增「派出的任务」区域（状态、等待原因、所属事项、打开原会话、停止、取消、继续、查看结论），`desktop/renderer/src/api.ts` 增 `CoordinatorTaskRow` 与 `/api/tasks` 动作，六语言面板文案同步；`src/server.ts` 增 `/api/tasks` 动作与 `/api/assistant/new-segment`（归档旧会话片段，保留可见可检索），`desktop/renderer/src/App.tsx` 增「开启新对话片段」菜单项；`src/agent.ts` 协调者工具单轮预算 24 次（`coordinatorToolBudget`）；`src/memory.ts`/`src/tools/memory.ts`/`src/controller.ts` 记忆条目记录 `source` 与 `confirmed`；`data-testid` 覆盖 `assistant-new-segment` 与 `delegated-*`；`tests/assistant.test.ts`（新片段、预算）、`tests/memory-store.test.ts`（来源与确认）、`tests/coordinator-tasks.test.ts`（`/api/tasks` 列表含事项名）通过；定向 47 项 1 次修复后全通过；真实窗口探针 `desktop/scripts/coordinator-probe.js` 5/5 通过（任务列表与状态、结论查看、继续入口、新片段归档、无异常） | 完成 |
| 5 | 2026-12-22 | 用户确认边界调整 + 独立 reviewer/guard findings 修复：`task_create` 必须显式 `project` 或 `scratch: true`；任务会话带 `task_id` 并在侧栏独立「派出的任务」分组（`overview.dispatched`，不混入项目/无项目会话）；`task_send` 支持 `delivery: queue/steer`；附件事先 canonical 校验且必须位于项目内、拒绝 NTFS ADS 与凭据形状；任务模式继承 assistant 但 full→confirm；`task_*`/`space_*` 写工具不进入常驻授权；corrupt/newer `tasks.json` 只读且不阻塞启动；`cancel` 对已关闭任务拒绝；用户自己在完成任务会话的轮次不覆盖 report/不重复回报；删除任务会话会关闭任务并释放槽位；Hub.close 关闭 task service、`settleSoon` 合并后续 turn_end；`space-brief` 支持子标题；`memory.confirmed=true` 必须 `source=user`；`POST /api/assistant/new-segment` 仅保留 POST；`tests/coordinator-tasks.test.ts` 11 pass（显式项目/scratch/附件/模式/取消/用户追问/损坏存储/steer/槽位/审批等），关联定向 70 pass；核心与渲染层 `tsc`、`oxlint` 0 error、`build:core`/`build:renderer`、门禁通过；真实窗口探针 6/6 通过（侧栏独立分组、任务面板状态/结论/继续、新片段归档、无异常） | 完成 |
| 6 | 2026-12-22 | 复核剩余项与启动优化：`attachController` 对损坏 `tasks.json` 容错（普通/助手会话仍可打开，测试覆盖）；`task_summary` 对已关闭任务拒绝覆盖；`overview` 改为单次会话记录扫描（原多次 `store.list()`），`restartReconcile` 在无任务文件/无活动任务时不写盘；全量内核测试 2216 项：2207 pass、0 fail、9 skipped（退出 0）；核心与渲染层 `tsc`、`build:core` 通过；真实窗口探针仍 6/6 | 完成 |
| 7 | 2026-12-22 | W10（用户确认设计）：`task_create` 支持显式 `model`/`provider_id`，默认继承 Nex精灵当前模型/provider，校验供应商启用与模型可用，任务记录保存 `model`/`provider_id`，`describeTask`/任务面板显示模型；`tests/coordinator-tasks.test.ts` 新增模型继承/显式覆盖/非法拒绝（12 pass）；新会话空页移除 slogan、`empty-principles` 与大号字标，改为小号 `empty-brand` + 居中 composer + 目录行（最近项目优先、回退临时工作区、项目选择/当前路径），发送首条消息自动建会话；空页模型改为 `draftModel`，只在新建会话时 `api.config(id,"model")` 应用，不写供应商默认；更新 `tests/model-default.test.ts`（3 pass）与 `docs/architecture.md`；真实窗口探针 `desktop/scripts/coordinator-probe.js` 8/8 通过（空页居中/无 slogan/目录行/项目切换、任务面板、侧栏分组、新片段），`settings-probe.js` 6/6 通过；核心与渲染层 `tsc`、`build:core`、`build:renderer`、`oxlint` 0 error、门禁 6/6 通过；全量内核测试 2218 项：2209 pass、0 fail、9 skipped（退出 0） | 完成 |
| 8 | 2026-12-22 | 空页细节调整：无会话时不渲染顶部对话 header（标题/范围徽章），品牌标记放大为 `size-12` + `text-3xl` 字标；侧栏「新建任务」移除项目选择弹窗，点击直接进入空页（`onNew()` 使用最近项目，项目选择统一在空页目录行），`open-folder` 保留；`tests/model-default.test.ts` 3 pass；`build:renderer`、渲染层 `tsc`、`oxlint` 0 error 通过；真实窗口 `coordinator-probe.js` 9/9 通过（空页无 header/品牌尺寸/新建任务无弹窗直入空页/目录行/任务面板/侧栏分组/新片段/无异常），`settings-probe.js` 6/6 通过 | 完成 |
| 9 | 2026-12-22 | 空页品牌/问候与启动恢复：品牌标记放大为 `size-20` 并做 `-mx-4` 视觉对齐，字标 `text-5xl`；空页品牌下加入问候（按时段：早上好/上午好/中午好/下午好/晚上好/夜深了 + 每日轮换 8 条趣味短句，单行显示，`desktop/renderer/src/lib/greeting.ts`，六语言同步）；桌面主进程启动恢复上次会话（`createWindow(address + (readState().session || ""))`）；`tests/model-default.test.ts` 新增时段/每日轮换/启动恢复断言（4 pass）、`tests/i18n.test.ts` 通过；渲染层 `tsc`、`oxlint` 0 error、`build:renderer` 通过；真实窗口 `coordinator-probe.js`、`settings-probe.js` 通过 | 完成 |
| 10 | 2026-12-22 | 用户体验修复与凭据读取简化：对话区导航轨道固定 `pl-10` 让长短会话（有/无滚动条）横向位置一致（探针两侧均 432.5/1456.5）；问候语单行；移除读取时的 Windows PowerShell/`Get-Acl` ACL 校验、`ensureCredentialsReadable`、`fileRestrictedWithin`、`deferKey`/`DeferredKeyProvider`、`/api` 凭据等待中间件和后台预热，保留写入时 `icacls`/DACL、POSIX 0600/0700、原子写入与跨进程锁；`selectedProviderModel` 不再读取密钥，`/api/state` 从 4.3s 降到约 18ms，会话 GET 约 75-107ms；真实窗口从启动恢复会话约 1.5s 显示（之前 5.7-13s）；相关测试（credential-store、provider-store、provider-resolve、web-record、session-credentials、model-default、i18n、coordinator-tasks、assistant）65 pass/4 skip；核心与渲染层 `tsc`、`build:core`、`build:renderer`、`oxlint` 0 error、真实窗口 3 个探针通过 | 完成 |
| 11 | 2026-12-22 | 启动与空页改版：主进程启动固定 `createWindow(address)` 打开新会话空页（不恢复上次会话）；空页整体上移（`pb-[11dvh]`），问候改为单句大号自适应（22–30px，六语言同步，`greetingKeys` 只返回单句 key），空页 composer `minRows=3` 且内边距加大；`MessageScroller` 从无滚动消息区的状态切到可滚动会话时用自身 `animate` 从底部 `clip-path` 展开（320ms，减少动态效果跳过），并在隐藏/变不可滚动时重置标记；`PreviewRail` 刻度 `initial scaleX:0` 从左边缘向右生长并按索引错峰（进入稳定后取消延迟），在导航轨重建时重播；更新 `tests/model-default.test.ts` 与 `desktop/scripts/coordinator-probe.js`（预置上次会话 state 仍启动空页、空页单句问候与 composer 高度）、`docs/architecture.md`；定向测试、渲染层 tsc、`build:renderer` 通过 | 完成 |
