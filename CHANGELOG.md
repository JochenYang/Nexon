# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.3.0] - 2026-12-19

### 中文

#### Added
- `fetch` 工具支持 POST JSON 请求，并向 Nex精灵 首轮直接开放 `fetch` 与 `websearch`，减少查资料时写临时脚本的绕路。
- 回合来源（`Citations`）支持规范化本地读取路径与非 ASCII ID 哈希，确保链接与引用展示稳定可靠。
- 为清空 Nex精灵 对话、删除会话、移除项目、清空目标及删除已归档会话补齐统一的二次确认弹窗与二步确认按钮。

#### Changed
- 优化复核模式边界与解析逻辑（密文脱敏、总开关门禁、中止信号传递及 Markdown 包裹判定解析）。
- 将 `AgentProgress` 与运行态指示器迁移为纯 CSS 动画并补齐 `prefers-reduced-motion` 保护，后台标签页自动暂停轮询，并将多处原生 `title` 提示替换为统一 Tooltip 组件、清理硬编码色值为语义 Token。
- 构建配置 `vite.config.ts` 改用 `import.meta.dirname`，消除 Vite 弃用告警。

#### Fixed
- 修复清空 Nex精灵 对话后前端未即时刷新、上下文分布与右侧面板残留，以及重置时未拦截运行中任务/子智能体、未广播 `reset` SSE 事件和静默吞掉日志截断失败的问题。
- 修复多项会话与侧栏隐患：为置顶/归档/删除/重命名补充错误捕获与 Toast 提示、确认删除会话改为显式按目标 ID 删除、移除侧栏删除项目前的提前折叠清理。
- 修复子智能体与主会话联动问题：`hasActiveWork()` 仅统计运行中条目、后台完成不再误清 `liveTool` 或写入孤立工具记录、手动停止后不再触发报告回合、`send_message` 续聊原位重开卡片并同步状态、定时器进入运行态升速至 1 秒、停止按钮逐行独立并清理错误提示、淘汰缓存时保护运行中条目。
- 修复复选框勾选时的 `+3px` 基线高度跳变（`align-top`），还原上游 `6px` 圆角方框（`rounded-sm`）并补齐勾号绝对居中堆叠避免切换挤压；修复侧栏 `popLayout` 锚点定位。

### English

#### Added
- Added POST JSON support to the `fetch` tool and exposed `fetch` and `websearch` directly to the assistant from turn one to avoid ad-hoc data-fetching scripts.
- Added normalized local read paths and hashed non-ASCII IDs for turn source citations.
- Added unified confirmation modals for clearing the assistant conversation, deleting sessions, removing sidebar projects, and clearing goals, plus two-step confirmation for deleting archived sessions.

#### Changed
- Hardened review mode with secret redaction, master-switch gating, abort signal propagation, and markdown-wrapped verdict parsing.
- Moved `AgentProgress` and running indicators to pure CSS animations with `prefers-reduced-motion` guards, paused background-tab polling, replaced native `title` attributes with shared Tooltip components, and replaced raw palette colors with semantic tokens.
- Switched `desktop/renderer/vite.config.ts` from `__dirname` to `import.meta.dirname` to remove the Vite deprecation warning.

#### Fixed
- Fixed clearing the assistant conversation leaving stale messages, context breakdown, or right-hand panels visible; guarded resets against running background tasks/sub-agents and journal truncation failures; and broadcast `reset` SSE events aligned to `seq: 0`.
- Fixed missing error handling on session flag/rename/delete actions (now caught with error toasts), updated session delete confirmation to target the explicit `action.id`, and stopped dropping project fold state before removal is confirmed.
- Fixed sub-agent and main-session linkage: `hasActiveWork()` counts only running sub-agents, background completion no longer clears newer live `agent` tools or logs orphan tool rows, user-stopped sub-agents skip report delivery turns, `send_message` resumptions reopen the existing card in place, the polling timer speeds up to `1s` when tracked runs start, stop buttons isolate state per row and clear stale errors, and cache eviction skips running entries.
- Fixed the `+3px` checkbox baseline height jump on toggle (`align-top`), aligned corners to the intended `6px` rounded square (`rounded-sm`) with stacked absolute SVG marks, and fixed sidebar `popLayout` anchor positioning.

## [1.2.0] - 2026-12-19

### 中文

#### Added
- 新增系统托盘图标与多语言右键菜单（支持跟随系统语言），以及关闭窗口确认弹窗（第二行浅色说明提示「可在设置 → 通用中修改」）与 **设置 → 通用** 中的关闭行为选项（询问 / 最小化到托盘 / 直接退出）。
- 新增内置方案卡（`present_plan` 工具与自适应宽度的展开弹窗，支持批准/修改/暂缓与状态持久化），以及回合进度条中的实时当前步骤标题。
- 左侧边栏新增 **自动化** 工作台（支持多步骤复用工作流、手动/定时/回合结束触发），并为定时任务与自动化补充全局事件流、前台提示与后台桌面通知（点击直达）。
- 新增轻量悬浮式滚动条（不占布局宽度、悬停或滚动时淡入、静止自动淡出，支持拖拽与点击跳转），已接入会话区与设置页左右双栏。

#### Changed
- 更新品牌 slogan 与核心理念文案（欢迎页、关于弹窗、六语言 README、CLI 与品牌图标），调整设置页分组排序、加粗放大分组标题并将搜索框固定在可滚动导航上方。
- 优化更新源展示文案，统一使用「加速镜像源」等更清晰的描述。
- 拆分渲染层第三方依赖 chunk，减小首屏主包体积。

#### Fixed
- 修复托盘菜单在「跟随系统」语言下始终显示英文、快捷窗口未创建时无法从托盘唤起、点击「检查更新」未跳转到 **设置 → 更新** 的问题。
- 修复自动更新链路边界问题（开发态空保护、安装前标记退出状态、更新就绪后台通知、下载进度条与错误提示样式）。
- 修复上下文指示器穿透定时任务/自动化浮层、编辑定时任务/自动化时重置启用状态、方案卡展开弹窗宽度受限，以及会话区在溢出时完全隐藏滚动条的问题。
- 优化空载内存、页面帧率与启动动画流畅度：隐藏通知窗口闲置 60 秒自动销毁；会话滚动导航改用 rAF 节流并修复静止唤醒句柄；秒级时钟降频至 1 秒；移除模态/抽屉遮罩全屏模糊与侧栏常驻 `will-change-[width]`；优化启动 Logo 收尾曲线、圆点/字标衔接动画与合成层隔离。

### English

#### Added
- Added a system tray icon with a localized context menu (respecting system locale), a close confirmation modal with a muted secondary hint, and a close-behavior setting (**Ask / Minimize to tray / Quit**) under **Settings → General**.
- Added built-in **Plan Cards** (`present_plan` tool with an adaptive expanded modal supporting Approve, Revise, and Dismiss plus persisted status) and live in-progress step titles in turn progress.
- Added the **Automations** workbench in the sidebar (reusable multi-step workflows triggered manually, on a schedule, or on `session_end`) with global SSE foreground toasts and clickable background desktop notifications for scheduled tasks and automations.
- Added a GPU-composited **overlay scrollbar** (zero layout width, fades in on hover or scroll, auto-hides when idle, supports dragging and track jumps) wired into the conversation area and settings sidebar/content panes.

#### Changed
- Refreshed brand slogans and core positioning copy across the welcome screen, About modal, all six READMEs, CLI, and brand assets; reordered settings groups, enlarged section headings, and pinned the search box above the scrollable nav.
- Refined the update source display label to use clearer wording ("Accelerated mirror").
- Split renderer vendor chunks to shrink the main bundle.

#### Fixed
- Fixed the tray menu defaulting to English when language is set to `system`, Quick Window failing to reveal from the tray before first creation, and "Check for updates" not switching to **Settings → Updates**.
- Fixed auto-update lifecycle edge cases (dev-mode guard when the updater is unavailable, setting quitting state before installing, background update-ready notification, download progress bar, and error styling).
- Fixed the context meter bleeding through Schedules/Automations overlays, edits resetting `enabled` on schedules/automations, cramped Plan Card expanded modal width, and the conversation scrollbar being completely hidden when the message rail overflowed.
- Improved idle memory usage, frame rate, and startup animation smoothness: auto-disposing hidden notice windows after 60s idle, rAF-throttling scroll rail lookups and resetting the hold frame handle on settle, slowing the second-level clock from 250ms to 1000ms, removing full-viewport modal/drawer backdrop blurs and permanent `will-change-[width]` on sidebars, and smoothing the startup logo ending with a cleaner easing curve, overlapping accent/wordmark entrances, layer isolation, and `animationend` exit.

## [1.1.0] - 2026-12-18

### 中文

#### Added
- 后台任务：`bash` 支持 `run_in_background`，新增 `task` 工具（查看、读取、等待与停止）；composer 显示运行计数，右侧新增 **Tasks** 面板查看任务状态、日志尾部并停止；任务完成会唤起通知轮次并弹出通知。
- 设置新增独立的「通知」页：通知方式、后台任务完成通知与通知提示音开关。

#### Changed
- 新安装且未配置模型供应商时，composer 显示「模型未配置」，不再内置测试模型与测试网关；已有 `config.json` 的旧配置仍可继续使用。

#### Fixed
- 修复退出 Nexon 后偶发进程残留：即使隐藏的通知窗口仍然存在，关闭主窗口也会清理通知窗口并退出本地服务与 Electron。
- 修复通知弹窗标题固定为「新建会话」的问题，改为显示完成的会话名称，并区分回复完成与后台任务完成文案。

### English

#### Added
- Background tasks: `bash` accepts `run_in_background` and a new `task` tool lists, reads, waits on and stops them; the composer shows the running count, a **Tasks** side panel shows status with a log tail and stop button, and a finished task opens a notification turn and notice.
- A separate **Notifications** settings page with notification mode, background-task notice and notice-sound switches.

#### Changed
- A fresh install with no model provider configured now shows "Model not configured" in the composer instead of a bundled test model and gateway; existing `config.json` setups keep working.

#### Fixed
- Fixed Nexon processes left behind after exit: closing the main window now disposes a hidden notice window and shuts down the local service and Electron even when a notice is open.
- Fixed the notice popup title staying "New conversation"; it now shows the finished conversation's name and distinguishes a finished reply from a finished background task.

## [1.0.1] - 2026-12-18

### 中文

#### Added
- 设置页新增「使用统计」（数据与高级）：支持历史累计总 Tokens、52 周活动热力图（悬停气泡与单日下钻）、按日堆叠趋势、模型分布筛选与高活跃会话跳转，并支持增量日志缓存。
- 新增全模式交互式 `ask` 提问卡（基于 beUI `ApprovalCard` 支持单选/多选/自定义输入与分步提问）及沙盒隔离的 `render_widget` 内联 HTML 交互视图。

#### Changed
- 重构回复底部状态栏：将复制与分叉操作前置到左侧，右侧收拢为相对时间、紧凑耗时与可点击展开明细的诊断胶囊。
- 优化发版流水线与版本管理脚本，全面对齐 SemVer 2.0.0 与 Keep a Changelog 1.1.0 规范；在「关于」弹窗版本号行加入仓库图标入口。

#### Fixed
- 修复消息列表发送后偶发向上滚动动画或未停在最底的问题，并优化代码高亮按需加载、会话流式扫描与日志读取时的桌面端 CPU/内存占用。
- 修复 `Radio` 控件点击跳动、会话自动命名逻辑偏弱（直接截断提示词或中断轮次未命名）以及异步记忆提取队列竞争。

### English

#### Added
- Added a **Usage statistics** page under Settings (`Data & advanced`) showing all-time cumulative tokens, a 52-week activity heatmap with floating tooltips and daily drill-down, daily stacked trends, per-model filtering, and top sessions with incremental log caching.
- Added the built-in `ask` interactive question card (powered by beUI `ApprovalCard`, available across all permission modes) and sandboxed `render_widget` inline HTML views.

#### Changed
- Redesigned the turn bottom status bar with leading Copy/Fork actions, compact relative time/duration, and a click-to-expand diagnostics pill.
- Standardized the release pipeline and version scripts around SemVer 2.0.0 and Keep a Changelog 1.1.0; added the repository icon link on the About modal version line.

#### Fixed
- Fixed spurious upward scroll animations on message send, lazy-loaded Shiki languages, streamed journal scans, and trimmed background memory/CPU usage.
- Fixed Radio selection bounce, improved automatic session title generation (including interrupted/capped turns), and serialized background memory extraction queues.

## [v1.0.0] - 2026-12-18

### 中文

- 首个公开版本：极简 TypeScript agent harness，加上 Electron 桌面应用。
- 内核：单一 ReAct 循环、模型自管 transcript、文件工具（read / write / edit / grep / find）、bash、fetch、websearch、browser、跨会话记忆、定时任务与会话搜索。
- 供应商：Anthropic Messages、Chat Completions、Responses 三种协议，支持单模型测试、模型发现、推理等级与脱敏调用轨迹。
- 权限与安全：Plan / Confirm changes / Autonomous / Full access 四种模式、会话内审批卡、目录信任门、凭据文件拒绝与无人值守守卫。
- 桌面应用：自绘标题栏、会话侧栏、输入框浮层、改动卡片、终端坞、右侧面板（文件 / Git / 审查 / 上下文 / 轨迹 / 子智能体 / 团队 / 浏览器 / MCP / 快照）、按能力分组的设置页与六语言界面。
- 扩展能力：子智能体、Agent Teams、skills、hooks、commands、MCP 服务器与插件市场。
- 其他：SSH 连接、内置浏览器与可选的 Chrome / Edge 扩展桥接、GitHub Releases + ModelScope 镜像的自动更新链路。
- 文档：多语言 README、文档索引、架构与开发指南、设计系统与计划索引。

### English

- First public release: a minimal TypeScript agent harness with an Electron desktop app.
- Kernel: one ReAct loop, model-managed transcript, file tools (read / write / edit / grep / find), bash, fetch, websearch, browser, cross-session memory, scheduled runs and session search.
- Providers: Anthropic Messages, Chat Completions and Responses, with per-model tests, model discovery, reasoning effort and a redacted call trace.
- Permissions and security: Plan / Confirm changes / Autonomous / Full access modes, in-conversation approval cards, folder trust, credential-file refusal and unattended-run guards.
- Desktop app: custom title bar, conversation sidebar, composer panels, change cards, terminal dock, right-hand panels (files / git / review / context / trace / sub-agents / teams / browser / MCP / snapshots), capability-grouped settings pages and six UI languages.
- Extensions: sub-agents, Agent Teams, skills, hooks, commands, MCP servers and a plugin marketplace.
- More: SSH connections, built-in browser with an optional Chrome / Edge extension bridge, and automatic updates via GitHub Releases and a ModelScope mirror.
- Documentation: multilingual READMEs, documentation index, architecture and development guides, design system and plan index.

[Unreleased]: https://github.com/JochenYang/Nexon/compare/v1.3.0...HEAD
[1.3.0]: https://github.com/JochenYang/Nexon/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/JochenYang/Nexon/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/JochenYang/Nexon/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/JochenYang/Nexon/compare/v1.0.0...v1.0.1
[v1.0.0]: https://github.com/JochenYang/Nexon/releases/tag/v1.0.0
