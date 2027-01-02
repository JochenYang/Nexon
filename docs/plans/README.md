# 计划索引

`docs/plans/` 下每份计划是一个任务与验收记录，状态以文件开头的 `- Status:` 为唯一进度源。状态词：

| 状态 | 含义 |
|---|---|
| `draft` | 方案草稿，未开工 |
| `active` | 进行中或有未完成项 |
| `in-review` | 实现完成，等待审查或复验 |
| `done` | 已实现并验证 |

本目录是任务与计划的历史与进度来源；当前架构、命令与视觉事实分别以
[architecture.md](../architecture.md)、[development.md](../development.md)、[design.md](../../design.md) 为准。
计划正文里的验证表、探针结果和审查轮次属于过程记录，不作为当前事实。

## 计划清单

| 计划 | 标题 | 状态 |
|---|---|---|
| [agent-harness-consolidation.md](agent-harness-consolidation.md) | Agent harness 巩固与交互去入场动画 | done |
| [agent-teams.md](agent-teams.md) | Agent Teams（Lead + 持久 Worker 协作） | done |
| [code-index.md](code-index.md) | 代码索引（内置项目代码图谱） | active |
| [connectors-and-work-mode.md](connectors-and-work-mode.md) | 连接器、办公能力与工作模式 | draft |
| [approval-ux-and-preview-shell.md](approval-ux-and-preview-shell.md) | 权限审批体验与预览壳（P0） | done |
| [assistant-and-perf-polish.md](assistant-and-perf-polish.md) | 精灵写脚本治理与运行态动画降耗 | done |
| [assistant-bot.md](assistant-bot.md) | 侧边栏常驻助手与本地事务 | done |
| [background-tasks.md](background-tasks.md) | 后台命令任务与完成通知（含通知弹窗与会话名、通知设置开关） | done |
| [code-review-and-sidebar.md](code-review-and-sidebar.md) | 代码评审（GitHub/Gitee/CNB）与侧边栏自定义 | in-review |
| [file-open-menu.md](file-open-menu.md) | 文件「打开」下拉菜单与应用真实图标 | in-review |
| [borrowings-2.md](borrowings-2.md) | 借鉴项补全（第二批） | done |
| [borrowings-3.md](borrowings-3.md) | Harness 能力补全（第三批） | done |
| [builtin-skills-and-plugin-creator.md](builtin-skills-and-plugin-creator.md) | 内置技能自动触发与插件创建器 | done |
| [update-steps-and-slash-panel.md](update-steps-and-slash-panel.md) | 工具驱动步骤清单与斜杠命令弹窗 | done |
| [ui-and-engineering-baseline.md](ui-and-engineering-baseline.md) | 设置与界面打磨 + 工程基线 | done |
| [context-compaction-and-tools.md](context-compaction-and-tools.md) | 上下文、压缩与工具调度 | done |
| [exec-protocol-and-security.md](exec-protocol-and-security.md) | 机器协议、设置契约与安全硬化 | done |
| [product-capabilities-and-long-term.md](product-capabilities-and-long-term.md) | 产品能力与长线工程 | done |
| [builtin-browser.md](builtin-browser.md) | 内置浏览器：右侧面板、登录态与模型工具 | done |
| [browser-computer-hardening.md](browser-computer-hardening.md) | browser 与 computer 工具加固（目标绑定、写保护与跨后端一致性） | active |
| [builtin-prompts-audit.md](builtin-prompts-audit.md) | 内置系统提示词审计与三批修正 | in-review |
| [builtin-websearch.md](builtin-websearch.md) | 内置网络搜索（默认免费额度 + 自备 key） | active |
| [chromium-extension-bridge.md](chromium-extension-bridge.md) | Chrome / Edge 扩展桥接（默认不安装） | done |
| [code-task-results.md](code-task-results.md) | CodeMode 后台任务、顾问复核预算与长会话缓存 | done |
| [command-policy-reads.md](command-policy-reads.md) | 命令策略：重定向、只读的 git config、关键字后面的命令 | done |
| [composer-input-smooth.md](composer-input-smooth.md) | 输入框光标平滑与中文组合输入可见 | done |
| [conversation-turns.md](conversation-turns.md) | 会话区按轮组装、显示真实推理、已归档会话的管理 | in-review |
| [conversation-ui-polish.md](conversation-ui-polish.md) | 主会话展示与 UI 规范一致性打磨（两批） | done |
| [computer-frames-stall.md](computer-frames-stall.md) | computer 历史帧与 stall 反馈 | done |
| [runtime-efficiency-batch-2.md](runtime-efficiency-batch-2.md) | 运行时效率优化第二批（大输出、上下文计数、资源回收、SSE 背压与状态轮询） | done |
| [connectors-and-mcp.md](connectors-and-mcp.md) | 连接器与 MCP 体验升级（诊断恢复、工具治理、Gmail/Outlook 与 P2） | done |
| [cua-code-polish.md](cua-code-polish.md) | CUA 与 code 工具增强（相对位移、暂停态、SDK 提示词与结构化结果） | done |
| [cua-ptc-roadmap.md](cua-ptc-roadmap.md) | CUA 与 PTC 后续路线（工具面、持久 REPL、应用授权、边框高亮、后台 UIA、macOS） | active |
| [desktop-chrome-and-parity.md](desktop-chrome-and-parity.md) | 桌面外壳修复与功能对齐（beUI 组件 + 外部参考差距项） | draft |
| [desktop-harness-followup.md](desktop-harness-followup.md) | 桌面体验与 Harness 后续优化（压缩状态、缓存、旁路提问、性能） | in-review |
| [desktop-layout-terminal.md](desktop-layout-terminal.md) | 桌面布局：设置页铺满、终端重设计、区域可拖拽 | active |
| [finished-turn-fold.md](finished-turn-fold.md) | 最终回复后的过程折叠 | in-review |
| [harness-behavior-contracts.md](harness-behavior-contracts.md) | Harness 行为契约、提示词分层与工具组合协议 | done |
| [harness-chain-gaps.md](harness-chain-gaps.md) | Harness 链路差距：顾问不阻塞、技能目录预算、压缩显示一致、子智能体协同、助手入口 | done |
| [harness-polish.md](harness-polish.md) | 会话 UI 三处缺陷与 harness 性能优化 | done |
| [harness-tuning.md](harness-tuning.md) | Agent loop 调优：提示词、环境上下文与目标成功标准 | done |
| [kernel-and-states.md](kernel-and-states.md) | 组件状态机、内核加法与界面文案 | draft |
| [kernel-file-tools.md](kernel-file-tools.md) | 内核补五个文件工具（read / write / edit / grep / find） | done |
| [mcp-and-plugins.md](mcp-and-plugins.md) | MCP 管理、工具级禁用与插件扩展 | active |
| [model-picker-and-workbench.md](model-picker-and-workbench.md) | 启动修复、模型选择、命令面板与侧栏操作 | in-review |
| [model-settings-redesign.md](model-settings-redesign.md) | 模型设置页重做、模型选择框改成弹出面板、供应商页三处缺陷 | done |
| [multi-agent-collaboration.md](multi-agent-collaboration.md) | 原生多智能体协作（默认智能协作、运行中消息、可靠交付与验收） | active |
| [next-features.md](next-features.md) | 下一批功能（内置工具 / 跨会话记忆 / 定时任务 / 子智能体界面） | done |
| [plugin-marketplace.md](plugin-marketplace.md) | 插件市场：agents 字段、上游适配、更新检测与卡片页 | done |
| [plugin-runtime.md](plugin-runtime.md) | 插件运行时演进草案（模板 → 隔离 RPC → 受控 UI） | done |
| [provider-management.md](provider-management.md) | 供应商管理（对齐参考实现 models-advanced） | done |
| [chatgpt-codex-login.md](chatgpt-codex-login.md) | ChatGPT（Codex）账号登录与首次添加无加载态 | done |
| [provider-gemini.md](provider-gemini.md) | 供应商三分类与 Gemini 账号 / 原生协议 | done |
| [provider-oauth-and-settings.md](provider-oauth-and-settings.md) | 供应商 OAuth 登录、默认目录与设置页交互打磨 | done |
| [provider-models-and-trace.md](provider-models-and-trace.md) | 供应商管理的报错与模型设置、输入框上的浮层、分步调用轨迹 | done |
| [ptc-optimization.md](ptc-optimization.md) | Code mode（PTC）并发、状态与引导优化 | in-review |
| [context-snapshot-cache.md](context-snapshot-cache.md) | 上下文快照与请求前缀缓存优化 | in-review |
| [fold-cache-aware-and-artifact-readback.md](fold-cache-aware-and-artifact-readback.md) | 折叠缓存感知与折叠文件读回 | done |
| [image-limit-low-water.md](image-limit-low-water.md) | 截图上限裁剪的缓存代价 | done |
| [provider-page-fill.md](provider-page-fill.md) | 供应商管理页铺满右侧面板，模型编辑后只留已保存的标记 | in-review |
| [react-beui-desktop.md](react-beui-desktop.md) | React + beUI 桌面端、六语言与权限模式 | done |
| [reasoning-levels-from-provider.md](reasoning-levels-from-provider.md) | 推理等级与模型能力取自供应商自己的模型列表 | done |
| [release-and-update.md](release-and-update.md) | 发版与更新 | active |
| [retract-dialog.md](retract-dialog.md) | 撤回确认框重做与撤回卡顿 | done |
| [right-sidebar.md](right-sidebar.md) | 右侧栏：启动器 + 标签页，Git 面板重做 | done |
| [runtime-and-shell-borrowings.md](runtime-and-shell-borrowings.md) | 运行时与外壳：吸收一批外部做法 | done |
| [runtime-efficiency-optimization.md](runtime-efficiency-optimization.md) | 运行时与上下文效率优化（前两批 A1–A5、B1–B5） | done |
| [runtime-host-hardening.md](runtime-host-hardening.md) | 本地服务与守护进程：两处加固 | done |
| [session-id-sharing.md](session-id-sharing.md) | 会话 ID 与跨会话读取 | done |
| [session-ux-todo.md](session-ux-todo.md) | 会话体验优化待办（折叠、长链、来源、设置宽度、斜杠位置） | done |
| [ssh-and-harness-polish.md](ssh-and-harness-polish.md) | SSH 配置补全、选择框与上下文动画、Harness 工程提优 | active |
| [settings-completeness.md](settings-completeness.md) | 设置功能完整度：补齐审查发现的缺口 | draft |
| [settings-window.md](settings-window.md) | 设置窗口重做（对齐参考应用的侧栏页面 + 卡片行） | active |
| [steering-queue.md](steering-queue.md) | 运行中插话与排队消息 | done |
| [subagent-dir-loader.md](subagent-dir-loader.md) | 子智能体用户级目录加载器（~/.nexon/agents，设置页直写） | done |
| [subagent-profiles.md](subagent-profiles.md) | 具名子代理（内置两个 + 自己添加的，每个有自己的模型、工具与说明） | done |
| [subagent-status.md](subagent-status.md) | 子智能体的状态与过程 | done |
| [taskbar-badge.md](taskbar-badge.md) | 任务栏图标的状态点（等你处理 / 出错 / 已回复） | done |
| [terminal-and-agent-ui.md](terminal-and-agent-ui.md) | 系统终端 + beUI agents 组件接线 | done |
| [sprite-coordinator.md](sprite-coordinator.md) | Nex精灵协调者与来源语义 | done |
| [unattended-guard.md](unattended-guard.md) | 无人值守运行的授权门（CLI 一次性任务 + `.nexon` 指纹） | done |

> 状态分布以各文件的 `- Status:` 为准；本表在新增计划或状态变化时同步更新。计划的过程记录与审查轮次在 `.devflow/<slug>/`（本地，已 gitignore）。
