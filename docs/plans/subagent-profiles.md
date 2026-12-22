# 具名子代理（内置两个 + 自己添加的，每个有自己的模型、工具与说明）

- Status: active
- Plan date: 2026-12-09
- Risk: medium

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
现在只有一个全局的子代理模型（`worker_model` / `worker_provider`），所有委派都跑在同一个模型上。目标：设置里有一份子代理列表——**内置两个**（通用、只读检索），**自己添加的**每个有自己的供应商、模型、推理强度、可用工具和附加说明；模型派活时按名称点名，子代理跑在对应模型上、只拿到允许的工具、把报告交回。成功标准：把「检索」指到便宜的模型、把一个自建子代理指到贵的模型，模型点名后确实跑在对应模型上、名单外的工具拿不到也执行不了。

## Scope
- Must-have:
  - 内核内置两个子代理：`general-purpose`（通用，全部工具）与 `explore`（只读检索：`read`/`grep`/`find`/`fetch`/`websearch`）；内置项只能改供应商、模型、推理强度
  - `settings.json` 新键 `subagents`（自建列表：`name`、`description`、`model?`、`provider?`、`effort?`、`tools?`、`instructions?`）与 `subagent_overrides`（内置项的覆盖：`{ [内置名]: { model?, provider?, effort? } }`）
  - 内核：`--subagent NAME` 解析配置；未知名称是一行 usage 错误、退出码 2；优先级 `--model` > 子代理/覆盖的 `model` > `worker_model` > 继承（供应商同理）；`effort`、`tools`、`instructions` 生效
  - Agent：工具白名单——名单外的工具既不出现在定义里，也在执行处被拒绝
  - 提示：bash 工具描述动态列出可用子代理（名称 + 说明）与点名方式；不点名时是 `general-purpose`
  - 服务：`/api/settings` 读出 `subagents`、`subagent_overrides`、`subagent_builtins`，保存前整表校验（数量、名称格式与唯一、长度、供应商存在且启用、effort 合法、工具名合法、说明长度）
  - 界面：设置 → 子智能体：「已安装」组（标题旁「添加子智能体」，行内就地编辑/移除）与「内置」组（两行，就地改供应商与模型）；表单字段：名称、说明、供应商、模型、推理强度、工具（全部/自选）、其它工具名、附加说明
  - 测试：解析与优先级、白名单、未知名称、接口校验、提示词契约
- Out of scope: 项目级文件定义；按子代理注入技能；每个子代理单独的 MCP 服务器；子代理外观（颜色、头像）；设备/项目作用域菜单；列表搜索；子代理自己的 `maxTurns`

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 项目里的 `.nexon/agents/<名称>.md` 文件 | 用户 2026-12-09 选择「设置里的列表」 |
| 去掉全局默认 `worker_model` / `worker_provider` | 用户选择保留：它就是内置「通用」的模型，也是自建子代理没指定模型时的回退 |
| 新增一个「派发」工具 | 内核保持一个 bash 工具：子代理仍由模型用命令行启动，只多一个 `--subagent` 参数 |
| 每个子代理一套 MCP 服务器 | 超出范围；白名单只按工具名过滤 |
| 强制填写系统提示 | 内核保持统一运行时提示：子代理拿到同一份运行时提示，附加说明是追加，不是替换 |
| 设备/项目作用域、插件分组、搜索框 | Nexon 是单机单用户，没有这些维度 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 内核：`src/subagents.ts`（两个内置项 + 解析 + `resolveSubagent` / `listSubagents`）、`Settings` 与 `SETTINGS_KEYS` 增加 `subagents`、`subagent_overrides` | [~] 已改（backend）；未审 |
| W2 | P0 | 内核：`src/cli.ts` 的 `--subagent NAME`：模型/供应商优先级、`effort`、`tools`、`instructions` 接线；未知名称退出 2 且无栈；一次性任务路径以 `<home>/config.json` 为底 | [~] 已改（backend）；未审 |
| W3 | P0 | 内核：`src/agent.ts` 工具白名单——`tools()` 过滤，执行处拒绝名单外的工具 | [~] 已改（backend）；未审 |
| W4 | P0 | 提示：`src/prompt.ts` 的 bash 描述按当前子代理列表生成（内置 + 自建，名称 + 说明 + 点名方式） | [~] 已改（backend）；未审 |
| W5 | P0 | 服务：`src/server.ts` 的 `/api/settings` 读出三个键，保存 `subagents` / `subagent_overrides` 前整表校验 | [~] 已改（backend）；未审 |
| W6 | P0 | 界面：设置 → 子智能体页（已安装组 + 内置组 + 就地表单，六语言文案）；设置页所有下拉改为 32px 圆角 8px 的紧凑触发器 | [~] 已改；渲染层 tsc/oxlint/vite 通过；真机探针待跑 |
| W7 | P1 | 测试：解析、优先级、白名单、未知名称、接口校验、提示词契约；每条新测试验证「去掉修复即变红」 | [~] 新增 4 个测试文件共 17 项（backend 自查去掉修复变红）；未审 |
| W8 | P1 | 真机探针：内置两行可改模型；新建一个子智能体并保存；脚本化模型点名后，子代理请求确实发到对应模型与供应商 | [x] `.devflow/tmp/subagent-probe.cjs` 15/15 |
| W9 | P0 | 推理强度：设置键 `worker_effort`（`general-purpose` 的强度、自建子代理没填强度时的回退），`explore` 走覆盖里的 `effort`；内置两行各加一个紧凑下拉 | [x] 内核与界面都已改；测试 + 真机探针通过 |
| W10 | P1 | 下拉性能：关闭的面板不挂选项（触发器标签与键盘行从元素声明读取）、长列表不做逐行动效、面板限高可滚 | [x] 300 个模型的探针复测通过 |
| W11 | P1 | 界面：网络工具标记与「默认工具集，不是沙箱」提示；工具清单去掉 `schedule`；保存被服务端拒绝时保留草稿并显示原因 | [x] 探针通过 |
| W12 | P0 | 第 2 轮审查的内核修复：R1（env key 经 bash）、G1（报告写不进）、G2（`general-purpose` 单来源）、R3（home 底的 `model` 不作显式）、G5–G8、R5/R6/R11 | [x] 已改、抽查并复验；第 3 轮确认成立 |
| W13 | P1 | 长会话打字卡顿：每一轮传入当场新建的回调，memo 每次失效，整段会话随每个按键重画；改传稳定回调 | [x] 40 回合（18.5 万字）打字每键中位 52–64 ms → 21 ms，长任务消失 |
| W14 | P0 | 第 3 轮审查的修复：放行名单收到最小（删会话档案、跳过已禁用档案、legacy 只在无档案时）、home 的 `model` 改为兜底、页面模型列表按真实回退链、其它工具名可逐字输入、换供应商清旧模型、Select 注册合并、文案与计划 Deferred | [x] 内核与界面都已改；全量测试与两支真机探针通过 |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3, W4, W5, W7 | 条目全 [x]；`npx tsc --noEmit -p .` 0、`npm test` 0 失败；新测试去掉修复后变红 |
| 2 | W6, W8 | 渲染层三项检查通过；真实窗口探针通过 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 内核自带两个子代理 | added | `src/subagents.ts` |
| `settings.json` 接受 `subagents` 与 `subagent_overrides` | added | `src/session.ts` |
| 一次性任务可按名称取子代理配置 | added | `src/cli.ts` |
| 会话可带工具白名单 | added | `src/agent.ts` |
| bash 工具描述随子代理列表变化 | modified | `src/prompt.ts` |
| `/api/settings` 读写三个键 | added | `src/server.ts` |
| 设置新增「子智能体」页（已安装 + 内置两组） | added | `desktop/renderer/src/settings/index.tsx`、`desktop/renderer/src/settings/pages/subagents.tsx` |
| 设置页的下拉触发器改为紧凑尺寸（32px、圆角 8px） | modified | `desktop/renderer/src/components/motion/select.tsx` 及各设置页 |
| 关闭的下拉面板不再挂选项；长列表不逐行动效；面板限高 256px 并可滚 | modified | `desktop/renderer/src/components/motion/select.tsx` |
| 默认子智能体的推理强度可设（`worker_effort`） | added | `src/session.ts`、`src/server.ts`、`src/cli.ts` |
| 内置两行可改推理强度；网络工具标记；被拒的保存保留草稿 | added | `desktop/renderer/src/settings/pages/subagents.tsx`、`desktop/renderer/src/settings/strings.ts` |
| 长会话里打字不再重画整段会话（每一轮拿到稳定的回调） | modified | `desktop/renderer/src/App.tsx` |
| 默认两行（`worker_model` / `worker_provider`）与未点名时的行为 | 不变 | `src/cli.ts` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|---------|------|----------|------|
| 1 (W1) | 畸形项 | `subagents` 里混入非对象、缺 `name`、名称非法、重复名称、内置名 | 只返回合法项；内置名与重复名被拒 | 新增用例 | PASS（`tests/subagent-profiles.test.ts`） |
| 2 (W2) | 模型优先级 | 子代理有 `model`；另有 `worker_model`；再传 `--model` | 依次取 `--model`、子代理、默认 | 新增用例 | PASS（`tests/subagent-cli.test.ts`、`tests/home-config-task.test.ts`） |
| 3 (W2) | 未知名称 | `--subagent nope` | 一行错误、退出码 2、无栈 | 新增用例 | PASS（`tests/subagent-cli.test.ts`） |
| 4 (W2) | 供应商、推理强度、说明 | 子代理配了第二档案、`effort`、`instructions` | 请求发到第二档案；请求带该强度；系统提示末尾有该说明 | 新增用例（脚本化模型记录请求） | PASS（`tests/subagent-cli.test.ts`） |
| 5 (W3) | 白名单 | `tools: ["read","grep"]` | 定义里只有这两个；模型硬点 `write` 时被拒绝且不执行 | 新增用例 | PASS（`tests/subagent-profiles.test.ts`） |
| 6 (W4) | 提示词 | 有自建子代理 / 没有 | 描述里出现内置两个与自建的名称和说明 | 新增用例 | PASS（`tests/subagent-profiles.test.ts`） |
| 7 (W5) | 接口校验 | 合法列表；越界（超过 20 项、名称非法或重复、说明过长、未知或已禁用供应商、非法 effort、非法工具名、覆盖里的未知内置名） | 合法列表 200 并落盘；越界 400 且不写盘；空数组或 `null` 删除键 | 新增用例 | PASS（`tests/subagent-list-api.test.ts`） |
| 8 (W6) | 界面 | 真实窗口：内置两行改模型；新增一个子智能体并保存，再删掉 | 列表与 `settings.json` 一致 | 探针 | PASS（`.devflow/tmp/subagent-probe.cjs`，15/15） |
| 9 (W8) | 端到端 | 脚本化模型在回合里用 `--subagent explore` 派活 | 子代理的请求发到 explore 的模型与供应商、只拿到只读工具；报告回到主会话 | 探针 | PASS（同上） |
| 10 (W2) | home 配置为底 | `<home>/config.json` 写 `maxTurns`、`bashTimeoutS`、`recursionMaxDepth`；另一次传 `--config` | 任务路径照做；传了 `--config` 时不叠加；显式模型仍压过 home 的模型 | 新增用例 | PASS（`tests/home-config-task.test.ts`） |
| 11 (W9) | 内置推理强度 | 两行各选一个强度；未点名任务与点名但没填强度的子代理各跑一次 | `worker_effort` / 覆盖的 `effort` 落盘；请求带该强度；子代理自己的强度压过默认 | 新增用例 + 探针 | PASS（`tests/subagent-settings-api.test.ts`、`tests/subagent-cli.test.ts`；探针 30/30） |
| 12 (W10) | 长列表下拉 | 300 个模型的供应商；打开、滚到末尾、选最后一项、键盘移动与连续输入 | 首帧与最差帧间隔明显下降、无长任务、关闭时不留选项节点、键盘仍能走完整列表 | 探针（`.devflow/tmp/select-perf-probe.cjs`） | PASS：首帧 74–85 ms → 15–28 ms，长任务 68–77 ms → 无，选末项 99 ms → 28–37 ms，常驻选项 608–921 → 0，键盘与落盘正确 |
| 13 (W11) | 被拒的保存 | 表单里填一个非法工具名后保存 | 表单不关闭、显示服务端原因、磁盘不变 | 探针 | PASS（表单保留、原因来自服务端、磁盘不变） |
| 14 (R1) | 子代理请求带密钥 | 父会话用 bash 工具启动子代理；供应商密钥来自环境变量；脚本化端点校验 `Authorization` | 子代理的请求带正确的 Bearer；无关的密钥变量仍被过滤 | 新增用例 + 探针 | PASS（`tests/subagent-cli.test.ts`；探针：子代理请求 `Bearer local-scripted`） |
| 15 (W13) | 长会话打字 | 40 回合、每回合约 5000 字；输入框连续敲 24 个字符 | 每键耗时与长任务 | 探针（`.devflow/tmp/perf-probe.cjs`） | PASS：中位 52–64 ms、20 次长任务 → 中位 21 ms、无长任务 |
| 16 (W14) | 放行名单最小 | 会话档案不是默认/worker/子代理；home 有档案；档案已禁用 | 三种情况下对应的 env 密钥都不在 bash 环境里 | 新增用例（`tests/delegated-env.test.ts`） | PASS |
| 17 (W14) | home model 兜底 | 无档案 + home 端点/密钥/模型；`--json-provider`；档案无可用模型；档案有默认模型 | 前三种请求带 home 的模型；第四种仍是档案默认 | 新增用例（`tests/home-config-task.test.ts`） | PASS |
| 18 (W14) | 页面三处 | 空供应商时列哪个供应商的模型；逐字输入 `mcp__alpha, mcp__beta`；换供应商后旧模型 | 列默认子智能体供应商的模型；逗号保留且两个名字都保存；旧模型被清掉 | 探针 | PASS（33/33） |
| 19 (W14) | Select 注册合并 | 声明式选项 + 由组件渲染的选项混用；关闭后触发器标签 | 两类都在键盘行里；关闭后标签仍在 | 读代码 + 下拉探针（键盘与落盘正确） | PASS |
| 20 | 按子代理继承项目说明（2026-12-16 补） | 子智能体表单开/关「继承项目说明文件」；`--subagent` 与 `agent` 工具两条路径；项目里有 `AGENTS.md` | 开启时子智能体的系统提示列出 `AGENTS.md`；关闭时不列；非法布尔被拒绝；默认开启 | `tests/subagent-profiles.test.ts`、`tests/subagent-cli.test.ts`、`tests/subagent-runs.test.ts` | PASS |

## Verification commands
- `npx tsc --noEmit -p .`
- `npm test`
- `npm run build:core`
- `cd desktop/renderer && npx tsc -b && npx oxlint src && npx vite build`
- 真实窗口探针（隔离数据目录、脚本化模型）

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 项目级子代理定义文件 | 用户选择设置里的列表 | 用户要在团队里共享子代理时 |
| 按子代理注入技能 | 技能目前按主目录加载；白名单已能限制工具 | 用户要「检索子代理只带某几个技能」时 |
| 内置项的推理强度在界面里改 | 行内已有供应商与模型两个下拉，再加一个会把行挤窄；内核支持 `effort` 覆盖 | 已做（用户 2026-12-09 要求，W9） |
| 子代理外观（颜色、头像） | 设置页不需要 | 界面要按子代理区分身份时 |
| 子代理自己的 `maxTurns`、超时 | 一次性任务路径已改为读 `<home>/config.json`（用户 2026-12-09 决定），这些值跟随用户配置；不按子代理单独设 | 用户要「检索子代理只跑 5 回合」时 |
| env key 的放行成本（F1，第 3 轮） | 委派所必需档案的 `env:` 密钥对模型写的 bash 可见，值可能进对话、日志与报告；`store:` 形式的密钥不在这条通道上。彻底消除要靠内核自己的派发工具（密钥不经 shell 环境），那是另一项设计 | 用户要「子代理能用供应商密钥、模型自己读不到」时 |
| controller 旧摘要路径不计用量（G9） | controller 不持有 Agent 的 meta，改动面大于收益；共享前缀路径已计入 | 统一用量口径时 |
| `subagents` / `subagent_overrides` 整表写入的并发覆盖（G10） | 单机单用户；页面乐观更新后只有极窄的交错窗口 | 多窗口同时改子智能体时 |
| 供应商自带工具不在白名单内（G11） | 白名单按名字过滤 harness 工具；界面已写明「本机工具」与「供应商自带的工具不在名单里」 | 供应商原生搜索要按子代理关闭时 |
| 下拉面板翻转只按视口算（Q3-8） | 面板已限高可滚，比改动前好；小窗口里近底触发器翻上后仍可能超出顶端 | 有人在小窗口里被面板挡住时 |
| 桌面会话报告写不进的页面提示（S3-6） | 服务端只往 stderr 留一行；新增事件与页面行超出本批 | 用户遇到会话报告写不进时 |
| UI 行为证据的探针不在仓库里（Q3-9） | 探针在 `.devflow/tmp/`（gitignored），依赖本机路径 | 下次要复现 UI 验收时 |

## Rollback
删掉 `subagents` / `subagent_overrides` 键与 `--subagent` 分支，bash 描述回到静态句子，界面回到「默认子智能体」两行；已存的键会被 `SETTINGS_KEYS` 忽略，不影响现有行为。紧凑下拉是纯样式开关，去掉 `compact` 即回到原来的尺寸。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1 | 2026-12-09 | `npx tsc --noEmit -p .` 0；`npm test` 1039 项 0 失败（5 跳过）；`npm run build:core` 0 | 通过 |
| 2 | 2026-12-09 | 渲染层 `tsc -b` / `oxlint` / `vite build` 0；真机探针 33/33；下拉探针首帧 13–18 ms、无长任务、键盘与落盘正确 | 通过 |
| 3 | 2026-12-16 | 按子代理继承项目说明：`inherit_instructions` 默认开；`tests/subagent-profiles.test.ts`、`tests/subagent-cli.test.ts`、`tests/subagent-runs.test.ts` 通过；`npx tsc --noEmit -p tsconfig.json` 0、`npx tsc -b desktop/renderer` 0 | 通过 |
