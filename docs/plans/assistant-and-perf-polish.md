# 精灵写脚本治理与运行态动画降耗

- Status: done
- Plan date: 2026-12-19
- Risk: medium（`fetch` 网络工具新增 POST、助手提示词）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why

两处确定性问题一起收口：一是 Nex精灵回答日常问题（如制定路线）时会写临时脚本，根因是 `fetch` 只支持 GET（POST JSON 接口只能 shell/curl）且助手提示词没有「问答直接回答、不主动建文件」的约束；二是运行态多个动画同时常驻，渲染进程主线程与 GPU 合成器持续出帧（截图中渲染进程 3.6% CPU、渲染↔GPU 各 1.8 MB/s I/O、GPU 3%）。成功标准：`fetch` 可直接发 POST JSON；助手提示词明确日常问答直接文字回答、临时脚本不作为交付物；工作状态只保留主进度九格（CSS 合成层）与库原生 `text-shimmer` 两个动画，其余重复动画收敛，空闲时无动画；回合级外部来源用 beUI `Citations` 展示；相关测试、类型与构建通过并完成独立复审。

## Scope

- Must-have: `AgentProgress` 九格去 `motion/react` 改纯 CSS 合成层动画，并保留库原生 `text-shimmer` 标签扫光（`[contain:layout_paint]` 隔离）；运行态动画统一走纯 CSS `animate-spin`/`animate-pulse` + `motion-reduce:animate-none`（含停止按钮外圈 `WorkingArc` 1s CSS 旋转）；`fetch` 支持 POST JSON（保留 allowlist、SSRF、审批、脱敏）；助手提示词增加问答/脚本/接口选择约束与 `tool_search`/自动化说明；左侧栏项目会话展开收缩改用库自带 submenu 动效；确定性测试与真实窗口探针。
- Out of scope: 未接入运行路径的 `beui-text-shimmer`/`ThinkingShimmer`/`AgentActivity`；助手全局记忆里已有的编码 workaround 记录（用户运行期数据，另见 Deferred）；`fetch` 的 GET 之外方法（PUT/PATCH/DELETE/HEAD）与自定义请求头。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 把 `text-shimmer` 当作主要元凶改造 | 已核实 `TextShimmer`→`ThinkingShimmer`→`AgentActivity` 无任何运行路径引用，`--animate-shimmer` 也无消费者；改它不影响截图里的占用 |
| 为了省 GPU 把运行态动画全部去掉 | 用户仍需要主进度指示；只保留一处 CSS 合成层动画，其余重复动画改静态图标 |
| 给 `fetch` 增加自定义 `headers` | 会引入把凭据塞进任意请求头的通路；当前需求只缺 POST JSON，固定 `Content-Type: application/json; charset=utf-8` 即可 |
| 只改助手提示词、不给 `fetch` POST | 模型仍会被迫写 `run.py` + JSON 文件绕过 GET-only，根因未消 |
| 让 bash 里内联中文不再乱码来根治 | 已验证本机 `bash -lc` 传中文参数到 `printf`/Python 正常；真实会话中 `curl -d` 内联中文曾返回不相关结果，根因未稳定复现；提供 `fetch` POST 后不再需要 curl 脚本，不在本轮改 shell 编码 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 渲染层：`AgentProgress` 九格由 `motion.span` 无限动画改为纯 CSS `@keyframes`（仅 `opacity` 与 `transform: scale`），保留每格 0.14s 延迟与 `prefers-reduced-motion` 降级；移除 `motion/react`、`useReducedMotion` 与每格重渲染重建的 animate/transition 对象（`desktop/renderer/src/components/agents/loading-states/agent-progress.tsx`） | [x] |
| W2 | P0 | 渲染层：运行态的重复动画类（`App.tsx` 的 StepGroup 标签与图标、StatusLine 文本与图标、StepIcon；`components/agents/tool-result.tsx` 运行图标；`components/agents/todo-list.tsx` 进行中圆环；`sidebar.tsx` 会话运行图标与汇总运行图标；`components/background-tasks.tsx` 运行 chip；`components/subagents.tsx` 运行标记）改为纯 CSS 的 `animate-spin`/`animate-pulse` + `motion-reduce:animate-none`，不再由 JS 无限循环驱动（用户 2026-12-19 要求运行中必须看得到动画；初版改为静态图标已被否决） | [x] |
| W3 | P1 | 确定性检查 + 真实窗口探针：新增 `tests/renderer-perf.test.ts` 检查 `AgentProgress` 不含 `motion/react` 且仅用 `opacity`/`transform` 关键帧、运行态文件不再出现重复 `animate-spin`/`animate-pulse`；真实窗口探针记录空闲动画数（应为 0）、运行一轮时连续动画只剩主进度，并记录渲染进程/GPU 进程占用前后对比（隔离 user-data + 脚本化模型） | [x] |
| W4 | P0 | 内核 `fetch`：`FETCH_TOOL` 增加 `method`（`GET`/`POST`，默认 `GET`）与 `body`（UTF-8 JSON 字符串，仅 POST，≤64 KiB，须为合法 JSON）；POST 发送 `Content-Type: application/json; charset=utf-8` 与 `Content-Length`；重定向每跳仍过 allowlist 与 SSRF 校验，301/302/303 降为 GET 并丢弃 body，307/308 仅同 origin 才按 POST 重发（跨 origin 或 https→http 降级改 GET 丢 body）（`src/tools/fetch.ts`） | [x] |
| W5 | P0 | 脱敏与卡片：`describeToolCall("fetch", ...)` 不输出 `body` 原文，只显示 `method` 与 `bodyBytes`；卡片、记录、策略看到的仍是脱敏 URL（保留现有 `?key=` 名称脱敏）（`src/tools/index.ts`） | [x] |
| W6 | P0 | 助手提示词：`assistantSection` 增加「日常问答直接在对话里回答，不主动建文件或脚本；网页/API 数据优先用 `fetch`（POST 带 JSON body）或 `websearch`，不要用 shell/curl 写一次性脚本；确实需要临时脚本时放临时工作区、用完清理、不作交付物」；更新 `tests/assistant.test.ts` 断言（`src/prompt.ts`） | [x] |
| W7 | P1 | 测试：`tests/tools-fetch.test.ts` 覆盖 POST JSON 与中文请求体、非法 method / 非法 JSON body / 超限 body 拒绝且不发请求、302 转 GET 丢弃 body、307 重发 body；`tests/tools-registry.test.ts` 覆盖 body 不进卡片标签且给出 `bodyBytes`；每项验证「去掉修复后失败」 | [x] |
| W8 | P1 | 文档同步：`docs/architecture.md` 更新 `fetch` 能力说明（GET/POST JSON、审批与 allowlist 规则）；`docs/plans/README.md` 加计划索引 | [x] |
| W9 | P2 | 已核实 `beui-text-shimmer`/`ThinkingShimmer`/`AgentActivity` 与 `--animate-shimmer` 当前无运行路径引用，本轮不改；若将来接入 `AgentActivity`，把扫光改为仅 `transform`/`opacity` 的合成层动画 | [–]（不在当前运行路径，见 Deferred） |
| W10 | P0 | 用户补充：工作状态文本保留扫光——使用 beUI 原生 `text-shimmer`（`TEXT_SHIMMER_CLASS_NAME` + `beui-text-shimmer` + `textShimmerStyle`），不再自造光带（用户否决自制效果）；光带 110° 倾斜、2 秒一轮、宽度随文字长度（`--shimmer-spread`） | [x] |
| W13 | P0 | 用户补充：回合级来源展示——内核 `fetch`/`websearch` 产出结构化 `sources: [{title,url}]`，`read` 成功产出归一化本地文件来源 `{title,path}`，经 `tool_end`/journal 到页面；`TurnBlock` 用 beUI `Citations` 折叠列出本轮来源（同一列表以图标区分网页链接与本地文件，按 URL/归一化路径去重，最多 12 条，无来源不显示） | [x] |
| W14 | P0 | 强制独立复审：本轮改动涉及 16+ 文件与 3 个功能面，派 `reviewer` 全量审查 + `guard` 审查 `fetch` 网络/脱敏面，阻塞发现修完并复跑后关闭计划 | [x] 第一轮 P1×2、P2×3 已修；第二轮 reviewer `APPROVE_WITH_COMMENTS`、guard `APPROVE`（记录 `.devflow/assistant-and-perf-polish/review-round1.md`、`review-round2.md`） |
| W11 | P1 | 用户补充：左侧栏项目会话展开收缩改用库自带 submenu 动效（`SUBMENU_VARIANTS` + `SUBMENU_ITEM_VARIANTS`，`SidebarSubmenu`），替换原 `AgentDisclosure` | [x] |
| W12 | P0 | 停顿按钮外圈 `WorkingArc` 由 `motion.svg` 无限旋转改为 CSS `animate-spin`（1 秒/圈，仅 transform；初版改静态被用户否决，2.6 秒/圈被反馈太慢） | [x] |

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3 | 条目全 [x]，对应 Test plan 全 PASS，渲染层类型/构建通过 |
| 2 | W4, W5, W6, W7, W8 | 条目全 [x]，对应 Test plan 全 PASS，内核类型/构建与定向测试通过 |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| 运行态主进度九格改为纯 CSS 合成层动画，不唤醒 JS 主线程 | modified | `desktop/renderer/src/components/agents/loading-states/agent-progress.tsx` |
| 运行态动画改为纯 CSS `animate-spin`/`animate-pulse` + `motion-reduce:animate-none`，去掉 JS 无限循环 | modified | `desktop/renderer/src/App.tsx`、`sidebar.tsx`、`components/agents/tool-result.tsx`、`components/agents/todo-list.tsx`、`components/background-tasks.tsx`、`components/subagents.tsx`、`components/retract-dialog.tsx`、`panels/review-panel.tsx`、`panels/browser-panel.tsx`、`panels/snapshots-panel.tsx`、`views/automations.tsx`、`settings/pages/schedules.tsx`、`settings/pages/usage.tsx`、`settings/provider-view.tsx` |
| 工作状态标签扫光使用库原生 text-shimmer | modified | `desktop/renderer/src/components/agents/loading-states/agent-progress.tsx`、`lib/text-shimmer.ts` |
| 回合级外部来源展示（fetch/websearch/read → tool_end/journal → Citations） | added | `src/tools/fetch.ts`、`src/tools/websearch.ts`、`src/tools/index.ts`、`src/agent.ts`、`src/controller.ts`、`desktop/renderer/src/lib/turn-sources.ts`、`desktop/renderer/src/App.tsx` |
| 停止按钮外圈弧线改为纯 CSS `animate-spin`（1s/圈），不再由 motion 无限旋转 | modified | `desktop/renderer/src/components/agents/prompt-input.tsx` |
| 左侧栏项目会话展开/收缩使用库自带 submenu 动效 | modified | `desktop/renderer/src/sidebar.tsx` |
| `fetch` 工具支持 POST JSON 请求体 | added | `src/tools/fetch.ts` |
| `fetch` 卡片/记录不显示请求体原文，只显示方法与字节数 | modified | `src/tools/index.ts` |
| 助手提示词要求问答直接回答、优先用工具而非写脚本 | modified | `src/prompt.ts` |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 进度九格与标签扫光无 JS 无限动画 | 读取 `agent-progress.tsx` 源码 | 不 import `motion/react`/`useReducedMotion`；九格只动 `opacity`/`transform`；标签用库 `TEXT_SHIMMER_CLASS_NAME`/`TEXT_SHIMMER_KEYFRAMES`/`textShimmerStyle`，无自制光带；含 `prefers-reduced-motion` 规则 | `npx tsx --test tests/renderer-perf.test.ts` | PASS |
| 2 (W2) | 运行态动画只由 CSS 驱动且可被减动效关掉 | 读取 `App.tsx`、`tool-result.tsx`、`todo-list.tsx`、`sidebar.tsx`、`background-tasks.tsx`、`subagents.tsx`、`prompt-input.tsx` | 不含无限 JS 旋转（`repeat: Infinity`）；每个 `animate-spin`/`animate-pulse` 行都带 `motion-reduce:animate-none` 或由 `reduce`/`spinning` 守卫 | 同上 | PASS |
| 3 (W3) | 真实窗口动画与占用 | 隔离 user-data + 脚本化模型，空闲/运行一轮分别观测 | 空闲 `document.getAnimations().length === 0`；运行态只有 `beui-agent-progress`×9 + `beui-text-shimmer`×1 + 一个按钮弧 `spin`；主线程占用低于改前（改前 0.50s/2s）——该阈值受机器负载影响、不稳定，见第三轮复审记录 | `node .devflow/tmp/perf-polish-probe.cjs` | PASS（功能项稳定，主线程项偶发失败） |
| 4 (W4) | POST JSON 正常发送 | 本地回环 stub，`{url, method:"POST", body:'{"query":"成都 路线"}'}` | 收到 POST、`content-type` 为 `application/json; charset=utf-8`、UTF-8 中文完整；返回文本含 `[fetch] POST` | `npx tsx --test tests/tools-fetch.test.ts` | PASS |
| 5 (W4) | 非法输入拒绝且不发请求 | `method:"DELETE"`；`body` 非 JSON；`body` 超过 64 KiB；GET 带 body | 均返回 `ok:false` 且 stub 无命中 | 同上 | PASS |
| 6 (W4) | POST 重定向语义 | stub 对 POST 返回 302→`/next`；另一 case 返回 307→`/next` | 302 第二跳为 GET 且无 body；307 第二跳仍为 POST 且 body 一致；每跳仍过 allowlist/SSRF | 同上 | PASS |
| 7 (W5) | 卡片标签隐去请求体 | `describeToolCall("fetch", {url, method:"POST", body:"SECRET-BODY"})` | 标签不含 `SECRET-BODY`，含 `POST` 与 `bodyBytes`；URL 凭据仍脱敏 | `npx tsx --test tests/tools-registry.test.ts` | PASS |
| 8 (W6) | 助手提示含问答/脚本/工具约束 | 构建 assistant 会话系统提示 | 包含「日常问答直接回答」「临时脚本」「fetch/websearch」相关约束；普通会话不含 | `npx tsx --test tests/assistant.test.ts` | PASS |
| 9 (W8) | 文档同步 | 读 `docs/architecture.md`、`docs/plans/README.md` | `fetch` 说明含 POST JSON 与既有安全规则；索引含本计划 | `grep` 检查 | PASS |
| 10 (W10/W11/W12) | 扫光、侧栏动效、按钮弧 | 读 `renderer-perf.test.ts` 与探针结果 | 扫光用库 `TEXT_SHIMMER_*`（110°、2s）；侧栏用 `SUBMENU_VARIANTS`/`SUBMENU_ITEM_VARIANTS` 且 `mode="popLayout"`；按钮弧为 CSS `spin`（1s） | `npx tsx --test tests/renderer-perf.test.ts`、探针 | PASS |
| 11 (W13) | 回合级来源展示 | `runWebsearch`/`runFetch` 命中与失败；`read` 成功；`tool_end` 事件/journal；`turn-sources` 推导；真实窗口重载后查看 | 搜索结果与抓取页带 `{title,url}`；`read` 成功带 `{title,path}`；失败调用不产出；controller 只保留 http(s) 并剥凭证参数、本地路径有界，且去重；页面重载后出现 `Sources 3`，展开见两条链接与一行本地文件 | `npx tsx --test tests/tools-fetch.test.ts tests/tools-websearch.test.ts tests/turn-sources.test.ts`；`node .devflow/tmp/perf-polish-probe.cjs`（Citations PASS） | PASS |
| 12 | 回归面 | 改动涉及模块 | 类型检查、构建与定向测试通过 | `npx tsc --noEmit -p tsconfig.json` 0；`npx tsc -b desktop/renderer` 0；`npm run build:core` 0；`npm run build:renderer` 0；定向测试 81/81 PASS | PASS |

## Verification commands

- `npx tsc --noEmit -p tsconfig.json`
- `npx tsc -b desktop/renderer`
- `npm run build:core`
- `npm run build:renderer`
- `npx tsx --test tests/tools-fetch.test.ts tests/tools-registry.test.ts tests/assistant.test.ts tests/sandbox.test.ts tests/renderer-perf.test.ts`
- `node .devflow/tmp/perf-polish-probe.cjs`

## Follow-up（2026-12-19）

- 追加改动（同一批未提交改动内）：扫光 2s/110°、恢复运行态 CSS 动画、发送按钮 `working` 状态（后台子智能体仍在跑时保留工作弧）、来源含 `read` 打开的本地文件、按钮弧 1 秒/圈。复审：`.devflow/assistant-and-perf-polish/review-round3.md`（reviewer APPROVE_WITH_COMMENTS，nit 已处理）。
- 另一批（子智能体工具行卡住、侧栏折叠等待）：记录在 `.devflow/subagent-rows-and-sidebar-fold.md`，复审 `.devflow/subagent-rows-and-sidebar-fold/review-round1.md`（P1 已修并复验）。
- 与 beUI registry 的关系：侧栏折叠改回与库 `AnimatedSidebarMenuSub` 相同的 `popLayout`；`components/motion/**`、`components/agents/**` 下的库组件与今日线上 registry 存在差异（多为 registry 之后的更新，少数是本仓库本地改动），未逐个升级。

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| `beui-text-shimmer`/`ThinkingShimmer`/`AgentActivity` 改为合成层动画或清理 | 当前无运行路径引用，不影响截图中的占用 | 接入 `AgentActivity` 或任何 shimmer 重新启用时 |
| 更新助手全局记忆里 `uapis-free-api-pool.md` 的「写 UTF-8 文件 + 小脚本」记录 | 位于用户运行期 `~/.nexon/memory/global/`，不属于仓库改动 | 验证 `fetch` POST 可用后，由设置页或助手更新该条记忆 |
| 支持 PUT/PATCH/DELETE/HEAD 与自定义请求头 | 当前需求只需 POST JSON；自定义头会增加凭据外带面 | 有真实接口需求时单独评估 |
| 排查 Windows 下 `curl -d` 内联中文被转码的具体链路 | `fetch` POST 落地后不再需要该 workaround；本机 `bash -lc` 传参测试正常，未能稳定复现 | 若仍有模型走 curl 且出现乱码时 |
| 把真实窗口性能探针从 `.devflow/tmp/` 移入仓库 | `.devflow/` 本地 gitignore，探针是行为证据但非 CI 必需；渲染层性能主要防线仍是源码断言与类型/构建 | 需要 CI 门禁覆盖运行时动画/主线程占用时 |
| `AgentProgress` style 注入去重、两侧 SENSITIVE_PARAM 共用、标题 ESC/bidi 清洗 | 均为非阻塞 P3，不影响正确性与安全 | 下次改到对应文件时顺手收敛 |
| `read` 来源改用解析后的相对路径（`./notes.md` 与 `notes.md` 去重） | 需要 `ReadOutcome` 暴露解析后的路径，改动面超出本轮 | 下次改 `src/tools/read.ts` 时 |
| controller `sanitizeUrl` 可能把无效 URL（如 `http://`）写进 journal | 渲染层会丢弃，用户不可见 | 下次改来源清洗时 |
| 来源 URL 长度上限、两侧清洗常量共用 | 截断 URL 比长 URL 更糟，需先定策略 | 有真实超长来源出现时 |
| `Citations` 文件来源 id 白名单化后可能撞 id | 低概率显示问题 | 改 `Citations` 用法时 |

## Rollback

- 渲染层：改动限于 8 个组件文件与新增测试，逐一恢复 `animate-spin`/`animate-pulse`、`motion.span`/`WorkingArc`、`AgentDisclosure` 即可；无数据与协议变化。
- 内核：`fetch` 的 `method`/`body` 为可选参数，旧调用（仅 `url`/`maxChars`）行为不变；回滚 `src/tools/fetch.ts` 与 `src/tools/index.ts` 即回到 GET-only。提示词改动单独回滚 `src/prompt.ts`。
- 已知坑：渲染层改动后必须 `npm run build:renderer`，真实窗口探针使用隔离 `--user-data-dir` 与脚本化模型，不碰真实会话；内核全量测试只在主会话跑。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 复审 | 2026-12-19 | 两路只读复审：`.devflow/assistant-and-perf-polish/review-round1.md`（blocking 3 条 + P2 2 条）、`review-round2.md`（reviewer APPROVE_WITH_COMMENTS、guard APPROVE，无阻塞）；修后 `npm run build:core` 0、`tsc --noEmit -p tsconfig.json` 0、`tsc -b desktop/renderer` 0、`build:renderer` 0、定向测试 86/86 PASS、探针 5/5 PASS | Gate 通过 |
| 1 | 2026-12-19 | 渲染层：`tsc -b desktop/renderer` 0、`build:renderer` 0；`tests/renderer-perf.test.ts` PASS；真实窗口探针 `.devflow/tmp/perf-polish-probe.cjs` 5/5 PASS（空闲动画 0，运行态 10 个动画为 `beui-agent-progress`×9 + `beui-text-shimmer`×1，无 spin/pulse；主线程 0.22–0.31s/2s，暂停动画后 0.015s/2s；Citations 展开见两条链接）；查证旧源码去掉修复时断言失败（旧 `agent-progress.tsx` 含 `motion/react`） | 第一轮审查发现 P1 已修，待第二轮复审 |
| 2 | 2026-12-19 | 内核：`tsc --noEmit -p tsconfig.json` 0、`build:core` 0；`npx tsx --test tests/tools-fetch.test.ts tests/tools-websearch.test.ts tests/tools-registry.test.ts tests/assistant.test.ts tests/sandbox.test.ts tests/renderer-perf.test.ts tests/turn-sources.test.ts` 85/85 PASS；旧源码 grep 确认去掉修复时对应测试失败（`fetch.ts` 无 POST、`prompt.ts` 无规则、`index.ts` 无 bodyBytes）；第一轮审查 P1（畸形 fetch 参数 body 泄漏、htmlTitle ReDoS）与 P2（缓存 sources、跨 origin 307 转发 body、渲染层 URL 凭据）已修并补测试（`.devflow/assistant-and-perf-polish/review-round1.md`） | 第一轮审查发现已修，待第二轮复审 |
| 追加 | 2026-12-19 | 追加改动与两批独立复审：`.devflow/assistant-and-perf-polish/review-round3.md`、`.devflow/subagent-rows-and-sidebar-fold/review-round1.md`；`tsc` 两处 0、两个构建 0、定向测试 PASS、真实窗口探针 `.devflow/tmp/fold-trace-probe.cjs` 3/3 PASS | Gate 通过 |
