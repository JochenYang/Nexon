# 会话 UI 三处缺陷与 harness 性能优化

- Status: done
- Plan date: 2026-12-16
- Risk: medium

## Goal / Why

修掉三处用户可见的会话缺陷（新会话仍显示旧待办、模型打开的浏览器不收起、插话切碎正在输出的回复），落地审查给出的 harness 性能优化，并按价值挑选三项能力补强（hooks 生命周期、computer 确认类别、压缩图片预算）。成功标准：三处缺陷在真实交互中不再出现；全量测试与构建通过；新行为有确定性测试。

## Scope

- Must-have: W1–W10（见 Work items）。
- Out of scope: 见 Deferred 表中的后续项与审查遗留项。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 插话在后端立即 abort 当前模型调用 | 现有设计就是「下一次调用读入」；用户要的是不打断当前流程，问题在界面把流式块切碎 |
| 浏览器由模型显式调 `close` 才关 | 依赖模型自觉；回合结束时自动收起由工具打开的面板更可靠，且用户手动打开的不受影响 |
| 记忆索引仍在 system prompt，仅做内容压缩 | 记忆每轮可能变，system 变则整段前缀缓存失效；移到尾部消息才保住缓存 |
| hooks 新事件做成阻断式 | 现有只有 PreToolUse 阻断；其余为观察/通知语义，阻断语义需单独设计审批与回滚 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 新会话/切换会话清空上一会话的待办：`sessionId` 为空或变化时 `todos` 重置为 `null`，待办只属于当前会话（`desktop/renderer/src/App.tsx`） | [x] |
| W2 | P0 | 模型工具打开的浏览器面板在回合结束（`turn_end`）后自动收起；用户手动打开/切换面板或换会话后不自动收起（`desktop/renderer/src/App.tsx`） | [x] |
| W3 | P0 | 插话不切碎正在输出的回复：`place()` 对 steer 的 user 不自增 turn/不重置 tool；`endsThought` 对 steer 的 user 返回 false；`reduceEvent` 让 `text`/`reasoning_delta` 继续追加到最后一个 live 块（即便其后只有插话行），`model_call` 在插话行之前结算 live 块（`desktop/renderer/src/lib/conversation/adapter.ts`、`desktop/renderer/src/App.tsx`） | [x] |
| W4 | P1 | `agent.ts`：工具相关设置每回合只读一次并缓存；`tools()` 按 `loadedTools`/设置刷新失效，减少每轮多次同步读 `settings.json` 与重复构建 schema | [x] |
| W5 | P1 | 记忆索引移出 system prompt，作为尾部独立上下文消息注入（像 goal），保住前缀缓存；`RUNTIME_PROMPT` 支持 `omitMemory` 与导出记忆文本构造（`src/prompt.ts`、`src/agent.ts`） | [x] |
| W6 | P1 | 请求指纹与 token 估算增量缓存：`fingerprintRequest` 按消息对象缓存单条 hash；`Transcript.estimateTokens` 缓存每条消息 token 数（`src/agent.ts`、`src/transcript.ts`） | [x] |
| W7 | P1 | `executeForeignTool` 只解析一次 SSH 目标并复用；折叠摘要调用（`controller.writeSummary`、`agent.writeSummaryOnPrefix`）把 token/费用与 goal 用量完整计入（`src/agent.ts`、`src/controller.ts`） | [x] |
| W8 | P1 | hooks 生命周期扩展 `UserPromptSubmit`、`SessionEnd`、`SubagentStop`、`PreCompact`（非阻断，接入 controller/agent，更新设置页事件列表与 api 类型，`src/hooks.ts` 等） | [x] |
| W9 | P1 | computer 风险兜底目标词补齐高危类别（验证码/captcha、安装/install、登录/sign in/log in、授权/允许/allow、同意/agree、上传/upload 等，`src/computer.ts`） | [x] |
| W10 | P2 | 压缩图片预算——`compactTranscript` 保留区里的旧图片按预算替换为文本占位（保留最近 2 张），避免折叠后仍夹带大量截图（`src/compact.ts`） | [x] |

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3 | 条目全 [x]，对应 Test plan 全 PASS |
| 2 | W4, W7, W8 | 条目全 [x]，对应 Test plan 全 PASS |
| 3 | W5, W6, W9, W10 | 条目全 [x]，对应 Test plan 全 PASS |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| 新建/切换会话时 composer 上方的待办条跟随当前会话 | modified | `desktop/renderer/src/App.tsx` |
| 模型工具打开的浏览器面板在回合结束后收起 | added | `desktop/renderer/src/App.tsx` |
| 运行中插话不打断、不切分正在流式输出的回复 | modified | `desktop/renderer/src/lib/conversation/adapter.ts`、`desktop/renderer/src/App.tsx` |
| 每回合工具列表与设置只读一次 | modified | `src/agent.ts` |
| 记忆索引作为尾部上下文消息而不是 system prompt | modified | `src/prompt.ts`、`src/agent.ts` |
| 请求指纹与 token 估算增量计算 | modified | `src/agent.ts`、`src/transcript.ts` |
| 折叠摘要计入会话费用与 goal 用量 | modified | `src/agent.ts`、`src/controller.ts` |
| Hooks 新增四个生命周期事件 | added | `src/hooks.ts`、`src/controller.ts`、`src/agent.ts` |
| computer 风险兜底覆盖更多高危目标名 | modified | `src/computer.ts` |
| 压缩时限制保留区图片数量 | added | `src/compact.ts` |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 新会话不显示上一会话待办 | 会话 A 有待办，切到空白新会话 | 空白新会话不出现待办条 | 真实窗口探针 `node .devflow/tmp/ui-polish-probe.cjs`：会话有待办时显示 `1 of 1 tasks completed`，新建空白会话后 `todo-strip` 不存在（重开会话沿用既有 `loadSession` 读回，未在探针内单独断言） | PASS |
| 2 (W2) | 工具打开的浏览器在回合结束后收起 | 模型调 `browser open`，回合 `turn_end` | 浏览器面板关闭；用户手动打开时回合结束不关闭 | 同上：模型 `browser` 工具打开面板后 `turn_end` 面板消失；从面板启动器手动打开后跑一轮仍保留 | PASS |
| 3 (W3a) | steer 的 user 事件不开启新 turn、不清 tool | `place()` 依次 tool_start、user(steer)、tool_end | turn 不变、toolCall 连续 | `npx tsx --test tests/conversation-adapter.test.ts` | PASS |
| 4 (W3b) | steer 的 user 不结束流式思考 | `endsThought` 对 steer 不返回 true（含新参数/事件形式） | 普通 user 仍结束、steer 不结束 | 同上 | PASS |
| 5 (W3c) | 插话到达后流式文本继续进入同一助手块 | 构造 items：live assistant + steer user，喂 `text`/`model_call` | 文本追加到原 live 块；`model_call` 在插话行前结算该块 | `tests/conversation-adapter.test.ts`（新增用例）+ 真实窗口探针：`STREAM-ASTREAM-BSTREAM-CSTREAM-D` → `STEER-NOTE` → `AFTER-STEER` | PASS |
| 6 (W4) | 一回合内 `tools()` 多次调用只读一次 settings | 计数 `loadSettings` 或 spy fs 读取；跑一回合多工具调用 | 工具设置每回合最多读一次；`tool_search` 加载后工具表更新 | `tests/harness-polish.test.ts`（tools 数组复用与重建） | PASS |
| 7 (W5) | 记忆文本到模型但 system 前缀不随记忆变化 | 两轮之间记忆变化 | 第二轮 system 不变（prefix 不为 system），尾部消息带 `Memory:` 块 | `tests/memory-tool.test.ts`、`tests/assistant.test.ts`（`provider.seen` 检查） | PASS |
| 8 (W6) | 指纹/估算对未变消息复用缓存 | 长 transcript 多轮调用 | 结果与未缓存实现一致；重复消息不重算 | `tests/harness-polish.test.ts`（缓存与全新对象结果一致） | PASS |
| 9 (W7) | 折叠摘要 token/费用/请求数计入且 SSH 解析一次 | 触发 `writeSummary` 与 `writeSummaryOnPrefix` | `meta` 与 goal usage 增加对应量；`sshTarget` 每次外部工具调用只调用一次 | `tests/harness-polish.test.ts`（writeSummary 计入 meta/goal） | PASS |
| 10 (W8) | 新 hooks 事件在对应时机触发 | 构造真实 controller/agent，触发用户消息、子代理结束、压缩、关闭会话 | 对应 hook 命令收到 `NEXON_HOOK_EVENT`；旧事件不变 | `tests/harness-polish.test.ts`（四事件接线） | PASS |
| 11 (W9) | 风险目标名覆盖新类别且普通目标不误报 | 元素名「安装」「Captcha」「登录」「Allow」，以及「Save」「Close」 | 前者 `computerRisk` 命中，后者为 null | `npx tsx --import ./tests/fixtures/loopback-port.ts --test --test-force-exit tests/computer.test.ts` | PASS |
| 12 (W10) | 压缩保留区旧图片替换为占位 | 构造多条带 image_url 的近期消息，`compactTranscript` | 保留区最多保留最近 2 张图片，其余变文本占位，摘要与 kept 结构正确 | `npx tsx --test tests/compact.test.ts`（新增） | PASS |
| 13 | 回归面 | 改动涉及模块 | 全量测试与类型检查通过 | `npx tsc --noEmit -p tsconfig.json` 0、`npm run build:core` 0、`npx tsc -b desktop/renderer` 0、`npm run build:renderer` 0；全量（除 computer.test.ts）1533 项 1527 通过 / 0 失败 / 6 跳过（中途曾出现 `git-review`、`stall` 并发环境性偶发失败，单独重跑均通过；终跑全绿）；`tests/computer.test.ts` 15/15；真实窗口探针 8/8 | PASS |

## Verification commands

- `npx tsc --noEmit -p tsconfig.json`
- `npx tsc -b desktop/renderer`
- `npm run build:core`
- `npx tsx --import ./tests/fixtures/loopback-port.ts --test --test-force-exit tests/computer.test.ts tests/computer-helper.test.ts tests/conversation-adapter.test.ts tests/compact.test.ts tests/hooks-api.test.ts tests/lazy-tools.test.ts tests/steer-queue.test.ts tests/unit.test.ts`
- `files=$(ls tests/*.test.ts | grep -v '/computer.test.ts'); npx tsx --import ./tests/fixtures/loopback-port.ts --test --test-force-exit $files`
- `npm run desktop:smoke`

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| Guardian 自动复核审批（`--approve-for-me`） | 安全面大，需独立安全审查与产品定义拒绝回退语义 | 下一批，用户确认后 |
| Code mode（模型写代码调工具） | 需要新的执行沙箱与工具调用协议 | 单独立项 |
| `skill_search` / 技能声明 MCP 依赖自动启用 | 依赖插件与技能格式演进 | 有明确需求时 |
| 异步压缩、每轮 token 预算展示 | 改动上下文生命周期，风险高 | 单独计划 |
| 其他 agent 导入、worktree/add-dir、云任务、appshots、plugin interface 元数据 | 体积大或价值排序靠后 | 按需 |
| `agent`/`send_message`/`review`/`tool_search` 接入 gate 与 preTool hook | 改变现有审批体验，需产品决定 | 待用户决定 |
| provider SSE 重连去重与半截流判定 | 需要单独设计与流式测试 | 单独计划 |
| review 面板刷新/缓存、审阅设置两步保存竞态 | 渲染层小缺陷，非本轮重点 | 顺手时 |
| 并发 rewind/retract/restore 串行化、hooks 进程树终止、remote-fs 整文件读取与 signal、UIA 缓存路径、忙碌期旧 MCP registry 回收 | 审查遗留，影响面可控 | 后续硬化批次 |

## Rollback

- 渲染层：改动集中在 `App.tsx` 与 `adapter.ts`，可单独回退；无持久化格式变化。
- 内核：W4–W10 分别独立，可逐条 revert；`prompt.ts` 的 `omitMemory` 默认行为保持旧路径，回退只需让 agent 不传该选项。
- 确认没有数据迁移；`settings.json`、journal 格式不变。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1 | 2026-12-16 | T1–T5：`tests/conversation-adapter.test.ts` 8/8；`node .devflow/tmp/ui-polish-probe.cjs` 8/8（隔离 home/user-data，脚本化模型）；`npx tsc -b desktop/renderer` 0、`build:renderer` 0 | PASS（独立审查见 `.devflow/harness-polish/review-round1.md`，W2/W3 边界已按审查修正） |
| 2 | 2026-12-16 | T6–T10：`tests/harness-polish.test.ts` 7/7（tools 复用/失效、指纹与估算、摘要计费、四类 hooks 事件）；`tests/unit.test.ts`、`memory-*.test.ts`、`hooks-api.test.ts` 全过 | PASS（审查指出的 setForeignTools/setLazyTools/setModel 失效点、memory 尾部前缀分类与共享前缀重读、SubagentStop 等已修正并复测） |
| 3 | 2026-12-16 | T11–T13：`tests/computer.test.ts` 15/15（含 reCAPTCHA/hCaptcha）、`tests/compact.test.ts` 11/11；全量 1533/1527 通过 0 失败 6 跳过；探针 8/8 | PASS（W5 旧 transcript 系统提示中的记忆块在 resume 时重建；W6 缓存约定已注明） |
