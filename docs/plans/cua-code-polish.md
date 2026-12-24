# CUA 与 code 工具增强（相对位移、暂停态、SDK 提示词与结构化结果）

- Status: done
- Plan date: 2026-12-24
- Risk: medium

## Goal / Why

补齐桌面操控（`computer`）与程序化工具调用（`code`）在多步任务里的可用性：鼠标可按相对位移移动，按键接受常见别名，审批/提问/方案评审等待时桌面 HUD 明确显示暂停态；`code` 获得按工具生成的参数/返回签名与显式 `inspect()` 选择输出，`computer` 提供结构化结果供程序筛选。成功标准：新行为有确定性测试与真实窗口/桌面探针，既有安全边界不变，全量测试与构建通过。

## Scope

- Must-have: W1–W8（见 Work items）。
- Out of scope: 持久 REPL 运行时、原生窗口边框动画、后台窗口消息输入、macOS 执行器、固定 PTC-only 工具面；按应用会话授权本轮暂缓（见 Deferred）。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 按应用会话授权在本轮实现 | 现有审批模型是逐批审批 + 风险下限，没有稳定的应用身份层（窗口标题/进程名不可靠且会扩大权限）；先保留逐批审批，等显式应用句柄出现后再设计 |
| 在 `code` 子进程里常驻用户变量/对象句柄 | 需要持久 JS 执行环境与对象生命周期管理，改变现有每调用新子进程的隔离与清理模型；`store/load` 已覆盖 JSON 状态 |
| 把 `inspect()` 改成唯一输出通道 | 现有 `result`/`console` 与内层图片自动附带已被使用；改为「调用过 `inspect` 才按选择输出，否则保持自动附带」以兼容旧程序 |
| 鼠标相对位移使用绝对坐标模拟 | 绝对坐标仍依赖上一次截图与屏幕尺寸；直接使用系统相对位移才能做到与截图无关的微调 |
| 树差分依赖 UIA 事件订阅 | 事件订阅在部分控件上漏报且实现面大；按当前树与上次树的元素行做行级差分，首次/截断/换窗回退完整树即可显著降 token |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | `computer` 的 `move` 支持相对位移 `dx`/`dy`（截图像素，按屏幕比例换算；单步幅度受限；Windows 用系统相对鼠标输入，Linux 用 XTest 相对移动；不与绝对 `x`/`y` 混用） | [x] |
| W2 | P0 | 按键别名归一化：`numpad/keypad/KP` 数字与运算键、`Arrow*`、`Page_Up/Page_Down`、`minus/plus/equal` 等；Windows/Linux helper 共用同一解析；未知键名报错列出可用写法 | [x] |
| W3 | P0 | 桌面 HUD 暂停态：审批、`ask` 提问、自动方案评审等待期间发送 `paused`/`resumed` 覆盖层事件，HUD 显示暂停文案、冻结隐藏计时，恢复后切回操控中；无前台操控历史时不弹 HUD | [x] |
| W4 | P0 | `code` 的系统提示词加入 `tools:sdk` 节：按工具名字典序输出每个可用工具的一句话说明、参数/返回 TypeScript 签名，固定 preamble；工具集合不变时文本稳定 | [x] |
| W5 | P0 | `code` 增加 `inspect(...values)`：文字/对象输出到 `[inspect]` 节；内层调用返回的图片登记到全局 `images` 数组，`inspect` 可选中其中图片；一旦程序调用过 `inspect`，外层只附带被选中的图片，未调用时保持原自动附带行为 | [x] |
| W6 | P1 | `computer` 新增 `activate` 动作：按 `window` 标题子串或上次目标窗口置前/恢复，返回 `activated: { window, foregroundChanged }`；窗口不存在时报错并列出可见窗口 | [x] |
| W7 | P1 | `tree` 动作支持 `show_diff: true`：同一窗口、同一读取参数且上次未截断时只返回新增/变化/删除行；首次、换窗、截断或参数变化回退完整树 | [x] |
| W8 | P1 | `computer` 结果增加结构化字段（宽高、窗口、变化/稳定、元素表、树、激活结果等），`code` 的 `tools.<name>.json(args)` 返回该结构化值；供程序循环筛选 UI 观察而不解析文本 | [x] |

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3, W4, W5 | 条目全 [x]，对应 Test plan 全 PASS，审查无阻塞发现 |
| 2 | W6, W7, W8 | 条目全 [x]，对应 Test plan 全 PASS，审查无阻塞发现 |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| `move` 可按相对位移移动鼠标 | added | `src/computer.ts`、`src/computer-helper.mjs`、`src/computer-helper-linux.mjs` |
| 按键别名解析统一 | modified | `src/computer-keys.mjs`（新增）、两个 helper、`src/computer.ts` |
| 审批/提问/方案评审等待时桌面 HUD 暂停态 | added | `src/agent.ts`、`src/controller.ts`、`desktop/overlay.js`、`desktop/overlay.html` |
| `code` 系统提示词带 `tools:sdk` 签名节 | added | `src/code-sdk.ts`（新增）、`src/agent.ts`、`src/prompt.ts` |
| `code` 的 `inspect()` 选择文字/图片输出 | added | `src/code-runner.ts`、`src/agent.ts` |
| `computer` 支持 `activate` 动作 | added | `src/computer.ts`、`src/computer-helper.mjs`、`src/computer-helper-linux.mjs` |
| `tree` 支持 `show_diff` 增量输出 | added | `src/computer.ts`、`src/computer-helper.mjs` |
| `computer` 结构化结果与 `tools.<name>.json()` | added | `src/computer.ts`、`src/tools/index.ts`、`src/code-runner.ts`、`src/agent.ts` |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 相对位移解析与边界 | `move` 只给 `dx/dy`；给 `x/y` 与 `dx/dy` 混用；给非整数/超范围 | 纯相对位移通过并保留负数；混用与非法值被拒绝；`briefAction` 显示位移 | `npx tsx --test tests/computer-enhancements.test.ts` | PASS |
| 2 (W1) | 相对位移到达 helper 协议 | 假 helper 记录请求 | `actions[0]` 带 `dx`/`dy` 且无 `x`/`y` | 同上 | PASS |
| 3 (W2) | 按键别名归一化 | `Numpad1`、`Keypad0`、`KP1`、`ArrowDown`、`Page_Down`、`minus`、`ctrl+plus` | 归一为 `num1`、`num0`、`num1`、`down`、`pagedown`、`-`、`ctrl+shift+=` | `npx tsx --test tests/computer-enhancements.test.ts` | PASS |
| 4 (W2) | 未知键名报错 | `key` 动作含未知键名 | 错误信息包含该键名并提示可用写法（helper 协议测试/纯函数） | 同上 | PASS |
| 5 (W3) | 暂停态事件只在用过前台操控后发送 | agent 有 `foregroundOverlayUsed` 时进入审批等待；无历史时等待 | 前者发送 `paused`/`resumed`，后者不发；`resumed` 在审批结果后发出 | `npx tsx --test tests/computer-enhancements.test.ts` | PASS |
| 6 (W3) | 覆盖层暂停态 HUD 与计时 | 读取 `desktop/overlay.html` 与 `desktop/overlay.js`；模拟 `paused`/`resumed` | HTML 有暂停文案与 `.paused` 样式；JS 在暂停时清隐藏计时并显示、恢复后重新计时 | 同上 | PASS |
| 7 (W4) | `tools:sdk` 节稳定且有签名 | 构造两个工具定义生成 SDK 文本；交换定义顺序再生成 | 字典序稳定、含 `tools.read: (args: {` 参数与返回类型、说明被截断到上限 | `npx tsx --test tests/code-enhancements.test.ts` | PASS |
| 8 (W4) | 系统提示词在工具集不变时不抖动 | 构造 agent 两次构建系统消息 | 两次 SDK 节字节一致；新增工具后重新生成 | 同上 | PASS |
| 9 (W5) | `inspect` 文本输出与图片选择 | 程序 `inspect("a", {n:1})` 且不选图片；另一次 `inspect(images[0])` | 文本进入 `[inspect]` 节；前者不附带任何内层图片，后者只附带选中图片；不调用 `inspect` 时保持自动附带 | 同上 | PASS |
| 10 (W5) | `inspect` 输出有上限且不影响 `result` | 程序多次 inspect 大量文本后设置 result | `[inspect]` 截断到上限；`[result]` 仍存在 | 同上 | PASS |
| 11 (W6) | `activate` 解析、风险与结果格式化 | 解析 `{kind:"activate", window:"Music"}`；假 helper 返回 `activated` | 解析通过；结果文本包含激活窗口与是否改变前台；未知窗口错误被保留 | `npx tsx --test tests/computer-enhancements.test.ts` | PASS |
| 12 (W7) | 树差分行级输出 | 纯函数 `diffTreeLines(prev, curr)`：新增、变化、删除、无变化；首次/截断回退由 helper 路径测试 | 只输出 `+`/`~`/`-` 行与计数；无变化返回 `(no changes)` | 同上 | PASS |
| 13 (W7) | `show_diff` 解析与传递 | `tree` 动作带 `show_diff: true` | 解析保留该字段并传给 helper；未带时保持完整树 | 同上 | PASS |
| 14 (W8) | `computer` 结构化结果到 `code` | 假 helper 返回元素表/树/变化；程序调用 `tools.computer.json(args)` | 程序拿到对象含 `elements`/`changed`/`width`；普通调用仍返回文本 | `npx tsx --test tests/code-enhancements.test.ts` | PASS |
| 15 | 回归面 | 改动涉及模块 | 既有 computer/code/prompt/overlay 测试与全量测试、类型检查、构建通过 | `npx tsx --test tests/computer.test.ts tests/code-tool.test.ts tests/computer-helper.test.ts`、`npx tsc --noEmit -p tsconfig.json`、`npm run build:core`、`npm test -- --test-force-exit` | PASS |

## Verification commands

- `npx tsx --test tests/computer-enhancements.test.ts tests/code-enhancements.test.ts`
- `npx tsx --test tests/computer.test.ts tests/code-tool.test.ts tests/computer-helper.test.ts`
- `npx tsc --noEmit -p tsconfig.json`
- `npm run build:core`
- `npm run build:renderer`（改 `desktop/overlay.*` 时）
- `npm test -- --test-force-exit`

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| `tests/computer-enhancements.test.ts` | 本计划验收测试；实现阶段只允许新增测试不改断言，若检查有问题先停下报告 |
| `tests/code-enhancements.test.ts` | 本计划验收测试；同上 |

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 按应用会话授权 | 现有审批为逐批审批 + 风险下限，缺少可靠应用身份层；避免引入绕过 confirm 模式的授权记忆 | 出现显式应用句柄/身份校验后 |
| 持久 REPL 运行时 | 改变 `code` 每调用新子进程的隔离与清理模型，影响面大 | 有真实长会话脚本复用需求且隔离方案明确时 |
| 原生窗口边框动画 | 现有全屏 HUD 已足够提示状态，原生覆盖层成本高 | 有明确多窗口目标指示需求时 |
| 后台窗口消息输入 | 对 UWP/WPF/WinUI 兼容性差，保持前台真实键鼠 + 让路/接管 | 平台兼容方案成熟后 |
| macOS 执行器 | 需独立辅助功能/屏幕录制权限与原生 helper 工程 | 明确支持 macOS 桌面操控时 |
| 固定 PTC-only 工具面 | 涉及顶层工具裁剪、提示词与会话迁移 | 有真实 PTC 使用数据后 |

## Rollback

- 所有新增动作字段与事件均为可选：回滚 `src/computer.ts` 与 helper 解析即可关闭新动作；`inspect` 未调用时行为与旧版一致。
- 覆盖层暂停态由 `paused`/`resumed` 事件驱动，回滚 `overlay.js`/`overlay.html` 不影响普通批次。
- SDK 提示词节由独立模块生成，回滚 `buildSystemMessage` 中一行即可移除。
- 数据注意点：无新持久化设置；`code` 的 `store/load` 与 `computer` 元素表作用域不变。已知 flaky：Windows 文件锁偶发 `EPERM` 与并行测试超时，全量使用 `--test-force-exit`。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1–2 | 2026-12-24 | `npx tsx --test tests/computer-enhancements.test.ts tests/code-enhancements.test.ts`：11/11 通过；`tests/computer.test.ts tests/code-tool.test.ts tests/computer-helper.test.ts tests/unit.test.ts tests/harness-tuning.test.ts`：67/67 通过；`npx tsc --noEmit -p tsconfig.json` 退出 0；`npm run build:core` 退出 0；`npm test -- --test-force-exit`：2343 项，2333 通过、0 失败、10 跳过；Windows helper 冒烟 `.devflow/cua-code-polish/helper-smoke.mjs`：ok=true（截图、tree、show_diff、未知键提示） | 实现完成，T1–T15 PASS；等待独立审查 |
| 审查修复 | 2026-12-24 | 第 1 轮独立审查 4 项阻断 + 多项 P2（见 `.devflow/cua-code-polish/review.md`）全部修复；新增 `tests/cua-code-polish-hardening.test.ts` 6 项；定向 61 项与新增 17 项通过；`npm run build:core`、`npm run build:renderer` 退出 0；`npm test -- --test-force-exit`：2349 项，2339 通过、0 失败、10 跳过；第 2 轮复审 APPROVE_WITH_COMMENTS，无残余 blocking，末项 `relativeTarget` 二次缩放与 `CODE_TOOL` 描述已修 | 审查闭合，计划完成 |
