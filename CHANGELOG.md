# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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

[Unreleased]: https://github.com/JochenYang/Nexon/compare/v1.0.1...HEAD
[1.0.1]: https://github.com/JochenYang/Nexon/compare/v1.0.0...v1.0.1
[v1.0.0]: https://github.com/JochenYang/Nexon/releases/tag/v1.0.0
