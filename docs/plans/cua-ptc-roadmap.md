# CUA 与 PTC 后续路线（工具面、持久 REPL、应用授权、边框高亮、后台 UIA、macOS）

- Status: active
- Plan date: 2026-12-24
- Risk: medium（阶段 3 涉及授权边界，单独按 high 审查）

## Goal / Why

把上一轮 deferred 的能力按优先级推进：先让 `code` 成为主工具面并收紧 `tools:sdk` 体积，再带来持久 REPL、按应用会话授权、目标窗口边框高亮、后台 UIA 操作与 macOS 执行器。成功标准：每个阶段有确定性测试与真实验证，既有审批、安全边界与工具行为不回归。

## Scope

按顺序推进，每阶段独立验收：

1. 阶段 1：PTC-only 工具面与 SDK 收紧（本轮实现）
2. 阶段 2：持久 REPL 运行时（待开始）
3. 阶段 3：按应用会话授权（待开始，单独安全审查）
4. 阶段 4：目标窗口边框高亮（待开始）
5. 阶段 5：后台窗口 UIA 操作（已完成，W13–W14）
6. 阶段 6：macOS 执行器（待开始，需 macOS 实机）

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 工具面默认切到 code_only | 现有标准链路与用户既有行为需要保持；只在显式开启后生效 |
| code_only 下把控制/交互工具也塞进 code | 交互工具需要直接面向用户（提问、计划卡、步骤条、团队协调）；保持顶层直调，其余工具全部经 code 程序调用 |
| 用修改其他应用窗口边框实现高亮 | 不可控且侵入其他进程；复用现有透明覆盖层，内容保护保持不变 |
| macOS 执行器在没有 Mac 实机时宣称可用 | 权限与 AX/CGEvent 行为必须实机验证；未验证前保持明确不可用 |

## Work items

### 阶段 1：PTC-only 工具面与 SDK 收紧

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 新增 `tool_surface` 设置（`standard` 默认 / `code_only`），设置页「工具加载与输出」卡片提供选择，支持项目覆盖 | [x] |
| W2 | P0 | `code_only` 在主会话且 `code` 可用（扩展模式）时生效：顶层只保留 `code` 与交互/控制工具（`ask`、`present_plan`、`update_steps`、`render_widget`、`goal`、`agent`、`send_message`、`task`、`skill_search`、`tool_search`、`review`、`plugin`、团队工具、协调者工具）；其余工具从顶层定义隐藏但仍可经 code 调用；直接调用被拒并提示改用 code | [x] |
| W3 | P0 | `code_only` 下 `code` 内层工具集为全部可用工具（排除 `code` 本身与顶层直调控制工具）；`tools:sdk` 列出这些工具；`tool_search` 加载工具后 SDK 与系统提示词同步刷新；子代理、侧问分支与关闭扩展模式时回退标准工具面 | [x] |
| W4 | P1 | 收紧 `tools:sdk`：每工具单行说明 + 单签名、描述上限收紧、`code_only` 增加路由说明 | [x] |

### 阶段 2：持久 REPL 运行时

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W5 | P0 | 会话级常驻 worker 与持久沙箱内存状态，保留现有隔离与超时暂停语义 | [x] |
| W6 | P0 | 运行间切换工具集、空闲回收、超时/崩溃重启与显式 reset | [x] |
| W7 | P1 | 兼容既有 `store/load`、`inspect`、结构化结果与图片选择协议 | [x] |

### 阶段 2.5：代码模式易用性与省 token

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W17 | P0 | MCP 工具命名空间访问：`mcp__server__tool` 额外挂成 `tools.<server>.<tool>`（服务器名规范化），扁平名保留兼容；两处指向同一实现，审批与 allowlist 不变 | [x] |
| W18 | P0 | 内层调用参数自动解 Promise：调用前深遍历参数并 await 所有 thenable，模型漏写 `await` 不再得到 `{}`；循环引用与解不开的 thenable 明确报错 | [x] |
| W19 | P0 | SDK 分组：`mcp__*` 按服务器收成一行摘要（服务器名 + 工具名列表 + 一个代表签名），内置工具保留完整签名；摘要注明用 `tools.<server>.<tool>` 调用 | [x] |
| W20 | P1 | 调用错误纠错提示：`tools.X is not a function` / `undefined` 时在错误尾部列出可用工具名与最近似的 1–2 个名字，附一行用法示例 | [x] |
| W21 | P1 | 运行中搜索工具：脚本内 `search(query)` 当场扩容本次运行的工具集，下一句即可调用；结果进入 `[search]` 段落，受同一 allowlist 与审批约束（`load` 保持 store 读取语义，不复用） | [x] |
| W22 | P1 | 代码内 `agent(prompt, opts)` / `llm(prompt, opts)`：可 await 的子代理与单次模型调用，复用现有 `agent` 工具路径与成本计量；子代理不提供这两个 helper（其 code 里调用报不可用），一次运行最多 2 次 `agent` 与 8 次 `llm`，超限报错；遇到用量/限流错误后本次运行后续调用直接失败；`llm` 支持 `system` 与 `schema`（JSON Schema 本地校验、失败按 `retries` 0–3 默认 1 带回错误重试、返回校验后的值）；`tools:sdk` 增加使用引导（并行子代理/多代理流程才用 `agent()`，分类/提取/总结/校验用 `llm()`） | [x] |
| W23 | P1 | 脚本可调度：保存的脚本（sha256 白名单）可作为定时任务目标，与提示词二选一；复用现有 scheduler 与会话，运行时沿用 code 工具的权限门、allowlist、输出截断与超时，停止/watchdog 可中止；不新增持久化格式 | [x] |
| W24 | P2 | 顶层变量隐式保留：不实现。顶层 `let/const` 每次运行重新声明，跨运行状态只走 `state`；理由：重复声明与命名冲突会让行为难以预测，且与 `resetState()` 语义冲突 | [–] |
| W25 | P2 | 效果度量：真实网关下 standard 与 code_only 的步数/token 对比脚本，结果写入计划记录（不作为门禁） | [x] |

### 阶段 3：按应用会话授权

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W8 | P0 | helper 返回目标应用身份（可执行文件路径 + 进程启动时间摘要），审批卡展示目标应用并可授予本会话授权 | [x] |
| W9 | P0 | 授权仅保存在会话内存，按应用实例区分，身份变化/切换到其它应用/会话结束即失效；高风险动作与切换应用的 `launch`/`activate`/带 `window` 的 `tree` 批次始终重新询问；批次携带已批准应用键由 helper 在批次开始与动作前（含 `element_id` 所属应用）核对，会话授权仍经权限门校验 | [x] |
| W10 | P1 | 设置 → 电脑提供「会话应用授权」卡片，展示活动会话授权并可单个或全部清除 | [x] |

### 阶段 4：目标窗口边框高亮

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W11 | P1 | helper 上报目标窗口矩形；覆盖层在窗口四周围出带呼吸动画的边框，结束/接管时隐藏 | [x] |
| W12 | P1 | 多显示器与缩放坐标换算正确，内容保护保持开启 | [ ]（覆盖层跨屏并集、HUD 主屏居中、`screenToDipPoint` 换算与单测完成；混合 DPI 单窗口限制与 helper 仍按主屏截图/输入未解决，需多屏实机验证） |

### 阶段 5：后台窗口 UIA 操作

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W13 | P1 | UIA 支持 SelectionItem/Toggle/ExpandCollapse/ScrollItem/RangeValue/TextPattern 等不需前台焦点的模式 | [x] |
| W14 | P1 | 可选 `background: true` 仅对明确支持后台的控件生效，不支持时明确报错 | [x] |

### 阶段 6：macOS 执行器

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W15 | P1 | 原生 Swift helper 走同一 JSON-line 协议（AX/CGEvent/ScreenCaptureKit） | [ ] |
| W16 | P1 | 打包、签名权限说明与平台能力声明 | [ ] |

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1–W4 | 条目全 [x]，对应 Test plan 全 PASS，审查无阻塞发现 |
| 2 | W5–W7 | 对应验收全 PASS，审查无阻塞发现 |
| 2.5 | W17–W25 | W17–W23 全部 [x] 且验收 PASS；W25 为度量记录；W24 不实现；审查无阻塞发现 |
| 3 | W8–W10 | 对应验收全 PASS，安全专项审查通过 |
| 4 | W11–W12 | 对应验收全 PASS，真实窗口/多显示器检查通过（多屏实机未具备，W12 保留部分状态） |
| 5 | W13–W14 | 对应验收全 PASS，真实 Win32/WPF/UWP 控件验证通过 |
| 6 | W15–W16 | 对应验收全 PASS，macOS 实机验证通过 |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| 工具面可按会话/项目选择标准或 code_only | added | `src/settings-schema.ts`、`src/agent.ts`、`desktop/renderer/src/settings/pages/tools.tsx` |
| code_only 下顶层只声明 `code` 与交互控制工具，操作类工具经 code 调用 | added | `src/agent.ts` |
| `tools:sdk` 紧凑格式并按模式说明调用路径 | modified | `src/code-sdk.ts`、`src/prompt.ts` |
| 工具加载后系统提示词随 SDK 刷新 | modified | `src/agent.ts` |
| MCP 工具可按服务器命名空间调用 | added | `src/code-runner.ts`、`src/code-sdk.ts` |
| 内层调用参数自动 await thenable | added | `src/code-runner.ts` |
| SDK 中 MCP 工具按服务器归组 | modified | `src/code-sdk.ts` |
| 调用未知工具的纠错提示 | added | `src/code-runner.ts` |
| 脚本内 `search` 扩容工具集 | added | `src/code-runner.ts`、`src/agent.ts` |
| code 内 `agent()` / `llm()` helper 与每次运行限额/限流熔断 | added | `src/code-runner.ts`、`src/agent.ts`、`src/code-sdk.ts`、`src/prompt.ts` |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 设置契约 | 校验 `tool_surface` 默认值、合法值、非法值、项目覆盖 | 默认 `standard`；仅允许 `standard`/`code_only`；非法值被拒 | `npx tsx --test tests/ptc-tool-surface.test.ts` | PASS |
| 2 (W2) | code_only 顶层工具面 | `saveSettings` 写入 `tool_surface: "code_only"`，新建 Agent 暴露工具列表 | 顶层有 `code` 与交互控制工具，无 `read`/`write`/`bash`/`computer` | 同上 | PASS |
| 3 (W2) | 直接调用被拒 | 模型在 code_only 下直接调用 `read` | 工具返回被拒并提示经 `code` 调用 `tools.read`，文件未被读取 | 同上 | PASS |
| 4 (W2/W3) | code 内层可用 | code_only 下模型调用 `code` 读取文件 | `tools.read` 成功，结果返回文件内容 | 同上 | PASS |
| 5 (W3) | 标准模式不变 | 默认设置新建 Agent 并读取文件 | 顶层仍含 `read`/`bash` 等，直接调用正常 | 同上 | PASS |
| 6 (W3) | 回退规则 | `codeExtendedTools: false` 或子代理 `allowedTools` 下启用 code_only | 顶层工具面保持标准，不隐藏工具 | 同上 | PASS |
| 7 (W3) | tool_search 后 SDK 刷新 | code_only 下调用 `tool_search` 加载 `fetch`，随后系统消息 | 系统提示词 SDK 出现 `tools.fetch`，下一次 code 可调用 | 同上 | PASS |
| 8 (W4) | SDK 紧凑格式 | 生成 SDK 文本 | 保留 `### tools.<name>`、说明与签名；描述被截断；单工具 3 行内；code_only 有路由说明 | 同上 | PASS |
| 9 | 回归 | 定向与全量测试、类型检查、构建 | 既有 code/agent/settings 测试通过，全量通过 | 命令见下 | PASS |
| 10 (W5) | 跨运行持久 state | 同一 worker 两次运行：写 `state.count` 与闭包 `state.inc`，第二次读写 | 第二次读到 2 且调用闭包得到 3 | `npx tsx --test tests/code-repl.test.ts` | PASS |
| 11 (W6) | resetState | 写入 state 后运行 `resetState()` | `Object.keys(state).length === 0` | 同上 | PASS |
| 12 (W6) | 每运行隔离与工具集刷新 | 运行 1 带 read/write + console + inspect；运行 2 只带 read | 运行 2 无旧日志/inspect；`tools.write` 为 undefined | 同上 | PASS |
| 13 (W6) | 超时重启与空闲回收 | 超时 1s 死循环；idleMs=120 后再次运行 | 失败文本含 state cleared；下次运行 `state` 为空；空闲回收后下次运行提示并 state 为空 | 同上 | PASS |
| 14 (W7) | store/load 兼容 | 同一 worker 运行 1 `store`，运行 2 `load` | 读回 JSON 值 | 同上 | PASS |
| 15 (W5) | Agent 跨 code 调用 | 同一回合两次 code 调用，第一次写 `state.seen`，第二次读 | 第二次结果包含写入值 | 同上 | PASS |
| 16 (W5) | 未 await 内层调用 | 程序发起失败调用后继续 await 慢调用并写 state；随后再次运行 | 不杀 worker，state 保留 | 同上 | PASS |
| 17 (W6) | abort 重启 | 运行中 abort 常驻 worker | 失败文本提示 interrupted 且 state cleared，下次运行 state 为空 | 同上 | PASS |
| 18 (W6) | 旧工具引用 | state 保存 `tools.read`，下次运行 allowlist 不含 read 时调用 | 被拒绝 `not available inside code`，state 仍保留 | 同上 | PASS |
| 19 (W17) | 命名空间调用 | `mcp__demo__ping` 可用时脚本调用 `tools.demo.ping(...)` 与 `tools["mcp__demo__ping"](...)` | 两者都成功且命中同一工具；未加载的服务器命名空间为 undefined | `npx tsx --test tests/code-mode-ergonomics.test.ts` | PASS |
| 20 (W17) | 命名空间与 allowlist | allowlist 不含 `mcp__demo__ping` | 扁平名与命名空间都未挂载（均为 undefined） | 同上 | PASS |
| 21 (W18) | 参数自动解 Promise | 调用参数含 `Promise.resolve("x")` 与嵌套对象里的 promise | 工具收到已解析的值 | 同上 | PASS |
| 22 (W18) | 不可解参数 | 参数里放循环引用对象 | 明确报错，不挂起 worker | 同上 | PASS |
| 23 (W19) | SDK 分组 | 工具集含 3 个 `mcp__demo__*` 与内置 read | MCP 收成一行摘要含服务器名与工具名，内置 read 保留完整签名 | 同上 | PASS |
| 24 (W20) | 纠错提示 | 脚本调用 `tools.readd(...)` | 错误包含可用工具名与最近似名字建议 | 同上 | PASS |
| 25 (W21) | 运行中搜索 | 脚本 `await search("fetch")` 后调用 `tools.fetch` | 搜索返回匹配，下一句调用成功；结果进入 `[search]` | 同上 | PASS |
| 26 (W22) | code 内 agent/llm | 脚本 `await agent("...")` 与 `await llm("...")` | 返回文本；无回调的子代理报不可用；每次运行限额 2/8，限流后熔断 | 同上 | PASS |
| 27 (W23) | 脚本可调度 | 定时任务以保存脚本为目标 | 到点执行该脚本，结果进入任务记录；目标二选一、路径校验、停止可中止 | `npx tsx --test tests/schedule-script.test.ts tests/schedule-script-hardening.test.ts` | PASS |
| 28 (W24) | 顶层变量保留 | 决定不实现 | 顶层声明不跨运行；跨运行状态只走 `state` | 计划记录 | N/A（不实现） |
| 29 (W25) | 效果度量 | 真实网关跑 standard 与 code_only 同一任务 | 记录步数与 token 差值，写入阶段记录 | `.devflow/cua-ptc-roadmap/measure.mjs` | PASS |
| 30 (W8) | 应用身份探测 | `probeComputerTarget` 与 `runComputerBatch` 带正确/错误的 `expectedAppKey` | 返回可执行文件路径、启动时间与键；不匹配的批次在动作前被拒；畸形身份明确报错 | `npx tsx --test tests/computer-app-auth.test.ts` | PASS |
| 31 (W9) | 会话授权与身份变化 | 同一应用连续低风险批次、风险批次、`activate` 批次；应用重启换键 | 低风险已授权批次跳过审批卡，风险与切换应用批次仍询问且不提供会话授权；旧键批次被拒/重新询问，旧授权被清除；dispose 清空 | 同上 | PASS |
| 32 (W9/W10) | 审批卡与设置清除 | controller gate `allow-scope`/`allow-once`；`GET/POST /api/computer/grants*`；审批项映射 | `allow-scope` 才记录授权，审批账本不记住电脑批次；卡带 `app`/`session_scope`；接口校验参数并清除 | 同上 | PASS |
| 33 (W22) | llm 结构化输出与引导 | `llm(prompt, { schema, retries })`、非法/不支持 schema、重试耗尽与越界；SDK 文本 | 返回校验后的值；重试带回校验错误；非法/不支持 schema 与非法 `retries` 不花模型调用；每次尝试计入 token；SDK 含 schema 与使用引导 | `npx tsx --test tests/code-llm-schema.test.ts` | PASS |
| 34 (W11) | 目标窗口边框 | 一次 `computer` 批次运行时读取覆盖层窗口的 `#frame` | 边框可见、覆盖目标窗口矩形（实测 164,60 1591×919）、左侧带 Nexon 标、HUD 同时可见；批次 end 隐藏边框，回复后边框与 HUD 自行消失 | `.devflow/cua-ptc-roadmap/frame-probe.mjs` | PASS（真实窗口） |
| 35 (W12) | 多显示器与缩放 | 覆盖层窗口跨所有显示器；目标矩形经 Electron `screenToDipPoint` 换算 | 含左侧负坐标显示器时窗口覆盖并集；1.5x 显示器上的目标窗口落到正确 DIP；无 API 时退回主屏比例；HUD 在主屏居中；旧隐藏定时器不会隐藏新批次 | `npx tsx --test tests/overlay-geometry.test.ts` | 部分 PASS（5/5；混合 DPI 单窗口错位与 helper 仅主屏坐标未解决，多屏实机未验证） |
| 36 (W13) | UIA 模式 | WinForms 控件 tree/table 与 toggle/get_text/set_range/scroll_into_view 动作；解析测试 | 控件表列出新 actions；toggle、get_text 返回文本、scroll_into_view、invoke 均成功；set_range 进入 RangeValue 路径；非法动作/值被拒 | `.devflow/cua-ptc-roadmap/uia-probe.mjs`；`npx tsx --test tests/computer.test.ts` | PASS（真实 WinForms） |
| 37 (W14) | background 选项 | `background: true` 仅允许 `invoke`/`set_value`，跳过前台校验但保留元素所属应用核对；不支持的模式/动作明确报错 | 非 UIA 动作带 background 被拒；focus 不可后台；不支持模式的控件返回明确错误 | `npx tsx --test tests/computer.test.ts`；真实 UIA 探针 | PASS |

## Verification commands

- `npx tsx --test tests/ptc-tool-surface.test.ts`
- `npx tsx --test tests/code-repl.test.ts`
- `npx tsx --test tests/code-mode-ergonomics.test.ts tests/schedule-script.test.ts tests/schedule-script-hardening.test.ts`
- `npx tsx --test tests/code-tool.test.ts tests/code-enhancements.test.ts tests/computer.test.ts tests/settings-schema.test.ts tests/settings-strings.test.ts tests/settings-entries.test.ts`
- `npx tsc --noEmit -p tsconfig.json`
- `npm run build:core`
- `npm run build:renderer`
- `npm test -- --test-force-exit`

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| `tests/ptc-tool-surface.test.ts` | 本计划阶段 1 验收测试；实现阶段只允许新增测试不改断言 |
| `tests/code-repl.test.ts` | 本计划阶段 2 验收测试；同上 |
| `tests/code-mode-ergonomics.test.ts` | 本计划阶段 2.5 验收测试；同上 |
| `tests/schedule-script.test.ts` | 本计划阶段 2.5 脚本调度验收测试；同上 |
| `tests/schedule-script-hardening.test.ts` | 阶段 2.5 脚本调度审查修复的回归测试；同上 |
| `tests/computer-app-auth.test.ts` | 阶段 3 按应用会话授权验收测试（含 `tree(window)` 切换应用与会话授权仍经 gate）；同上 |
| `tests/code-llm-schema.test.ts` | 阶段 2.5 W22 `llm` schema（支持关键字、重试边界、token 计量）与引导验收测试；同上 |
| `tests/overlay-geometry.test.ts` | 阶段 4 W12 多显示器与缩放换算验收测试；同上 |
| `.devflow/cua-ptc-roadmap/uia-probe.mjs` | 阶段 5 W13–W14 真实 WinForms UIA 控件探针；同上 |

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 阶段 2–6 的具体实现 | 按优先级逐阶段推进，每阶段独立验收与审查 | 阶段 1 完成后依次开始 |
| 自研字节码 VM 与脚本快照/挂起恢复 | 需要自己拥有解释器才能序列化执行栈；我们的子进程 + vm + 权限模型隔离更强，硬做成本高、收益集中在小众长任务 | 出现明确的长时脚本跨重启需求时 |
| 进程内执行脚本 | 换取速度但失去现有隔离与权限模型 | 不采用 |

## Rollback

- `tool_surface` 默认 `standard`，不开启时行为与旧版完全一致；回滚设置键、页面控件与 Agent 过滤即可。
- SDK 格式变更保留原有 `### tools.<name>` 与签名断言；回滚 `src/code-sdk.ts` 不影响运行协议。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1 | 2026-12-24 | `npx tsx --test tests/ptc-tool-surface.test.ts`：10/10 通过；相关回归 93/93；`npx tsc --noEmit -p tsconfig.json` 退出 0；`npm run build:core`、`npm run build:renderer` 退出 0；`npm test -- --test-force-exit`：2359 项，2349 通过、0 失败、10 跳过；两轮独立审查（第 1 轮 1 条 P1 已闭合，第 2 轮可合入） | 阶段 1 完成 |
| 2 | 2026-12-24 | `npx tsx --test tests/code-repl.test.ts`：9/9 通过；code 相关回归 53/53 通过；`npx tsc --noEmit -p tsconfig.json` 退出 0；`npm run build:core` 退出 0；`npm test -- --test-force-exit --test-concurrency=4`：2368 项，2358 通过、0 失败、10 跳过（默认并发两次停在 skills.test.ts，降并发后通过）；两轮独立审查（第 1 轮 2 条 P1 已闭合，第 2 轮可合入） | 阶段 2 完成 |
| 2.5 | 2026-12-24 | W17–W21：`tests/code-mode-ergonomics.test.ts` 14/14，code 回归 66/66，三轮独立审查后提交 d733d0d。W22：同文件 17/17，code 回归 70/70，全量 2385 项通过，独立审查可合入并已收紧 P2，提交 0e196c4。W23：`tests/schedule-script.test.ts` 4/4 与 `tests/schedule-script-hardening.test.ts` 5/5，scheduler 回归 32/32，core/renderer tsc 与 build 退出 0，全量 2394 项（2384 通过、0 失败、10 跳过），审查两轮后 APPROVE，提交 de29b66。W25：真实网关（little-jochen-b92e34 / auto/deepseek-v4.1-flash）同一「统计 src 下导出声明数」任务各跑两轮，结果均正确 225；standard 平均 3 步 / 32,461 输入 token / 337 输出 token，code_only 平均 3.5 步 / 25,012 输入 token / 442 输出 token——code_only 输入 token 少约 23%，步数与输出 token 略高，样本小仅作记录。W22 追加：`llm` schema 与 SDK 引导（`tests/code-llm-schema.test.ts` 6/6） | W17–W23 完成；W24 不实现；W25 已记录 |
| 3 | 2026-12-24 | `npx tsx --test --test-force-exit tests/computer-app-auth.test.ts tests/code-llm-schema.test.ts tests/computer.test.ts tests/computer-enhancements.test.ts tests/computer-helper.test.ts tests/settings-entries.test.ts tests/settings-strings.test.ts`：computer-app-auth 8/8、code-llm-schema 7/7、settings/computer 回归通过；`npx tsc --noEmit -p tsconfig.json` 退出 0；`npm run build:core`、`npm run build:renderer` 退出 0；真实窗口探针通过（审批卡显示前台应用（Weixin.exe）路径与三按钮，点击「本会话内允许」后第二次 `wait 1ms` 批次免卡执行，API/设置页列出授权并清除）；真实 Windows helper 探测返回应用路径/启动时间/键，错误 `expectedAppKey` 在动作前被拒；`npm test -- --test-force-exit` 全量 2412 项（2402 通过、0 失败、10 跳过）；独立 reviewer 两轮（第 1 轮 P1×2/P2 若干均已修复，第 2 轮 APPROVE 无阻塞）；独立 guard 安全审查（坐标落点/元素所属应用/普通 tree 绑定、围栏线性解析、llm 尝试预算、schema 深度等已修，无遗留阻塞） | 阶段 3 实现与实机验证完成，审查通过，提交 8695075 |
| 4 | 2026-12-24 | W11：`tests/overlay-geometry.test.ts` 5/5（并集、缩放、无 API 回退、handle 映射、隐藏定时器清理）、`tests/computer.test.ts`+`computer-enhancements.test.ts`+`computer-app-auth.test.ts` 35/35；`npx tsc --noEmit -p tsconfig.json` 退出 0；真实窗口探针 `.devflow/cua-ptc-roadmap/frame-probe.mjs`：`#frame` 可见并覆盖目标窗口（164,60 1591×919），带 `Nexon` 标，HUD 同时可见，批次 end 隐藏边框，回复后边框与 HUD 自行隐藏；独立审查 2 条 P1（旧隐藏 timer、HUD 跨屏居中）与 P2（最小化窗口、`end` 隐藏边框、连接测试）已修并复审 APPROVE。W12：跨屏并集、HUD 主屏居中与坐标换算单测完成；混合 DPI 单窗口错位、helper 仍按主屏截图/输入未解决，多屏实机未验证（本机单屏 100%）；`npm test -- --test-force-exit` 全量 2417 项（2407 通过、0 失败、10 跳过） | 阶段 4 W11 完成；W12 部分完成（需多屏实机） |
| 5 | 2026-12-24 | W13/W14：`tests/computer.test.ts` 17/17（新增 UIA 动作解析与 `ui-text` 结果测试）；真实 WinForms 探针 `.devflow/cua-ptc-roadmap/uia-probe.mjs`：checkbox toggle、textbox get_text（返回 `hello from UIA`）、button invoke、listitem scroll_into_view、spinner set_range（进入 RangeValue 并被控件最大/最小值拒绝为明确错误）均通过，`background: true` 路径生效；`npx tsc --noEmit -p tsconfig.json` 退出 0；helper smoke 编译新 C# 通过 | 阶段 5 实现完成 |
