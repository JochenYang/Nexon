# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project versions with decimal-carry `X.Y.Z` (each segment one digit 0-9; 9 carries left).

## [Unreleased]

## [3.4.0] - 2027-01-02

### 中文

#### Added
- 原生多智能体协作：主智能体在「智能协作」（默认）、「按需协作」「关闭」三档下按任务自主派发临时角色或已安装角色，支持运行中收发消息与转向、可靠交付与回执、报告验收与返工、预算预留结算、写锁与工作区差异核对；一次性临时角色默认只读，仅显式请求编辑权限时开放写/shell 工具，不写入本地角色目录。设置唯一开关在「设置 → 子智能体 → 多智能体协作」，模式下方附选择说明；子智能体面板改为横向可滚动标签页，只读展示运行详情，提供红色停止按钮。
- 连接器新增 Gmail、Outlook 邮件项：IMAP/SMTP 预设、六语言名称/描述/提示、Outlook 587 强制 STARTTLS，并补齐官方品牌图标。
- 连接器与 MCP 工具治理：连接器行与 MCP 服务器行提供结构化诊断与恢复动作（重试、重新授权）、工具明细展开、单工具开关与权限策略；MCP 行标明来源（用户、项目、插件、连接器）并提供单服务器重试。
- MCP 新增 `enabledTools` 正向白名单：只有白名单内工具暴露给模型（空数组不暴露任何工具，服务新增工具默认关闭），且不放宽审批权限。

#### Changed
- 连接器页的「需要处理」分组只收纳已配置且连接异常、需要重新授权或缺少依赖的条目，单纯未连接的目录项回到原分组；主对话/子会话工具设置保存时保留未展示或离线工具的禁用记录。

#### Fixed
- MCP 配置解析错误只报告文件、字段与行列位置，不回显原文或凭据；修复同名项目插件被误判为用户级配置、绕过项目级 `$` 变量隔离的问题。
- 加固 MCP 配置读取：拒绝符号链接与 junction（含中间目录）并复查文件大小与 inode；用户级请求头支持 `$VAR`（含 `Bearer $TOKEN`），项目级 env/headers 含 `$` 一律阻断；调整 `enabledTools` 不再改变其他工具的限定名或挪用其权限策略。
- 自定义连接器卡片脱敏显示 URL 与参数，编辑保存时保留原有凭据；MCP 工具错误结果中的凭据在文本和结构化字段里一并脱敏。
- 性能：Bash 大输出超过内联上限时流式写入临时文件并只保留有界预览，运行中进度缓冲同样受预算约束，降低峰值内存；上下文六组件统计复用消息与工具缓存；会话空闲后自动回收被替换的旧 MCP 与插件运行时；会话 SSE 增加慢消费者背压与溢出重连；侧边栏状态轮询合并并发请求。

### English

#### Added
- Native multi-agent collaboration: the lead agent dispatches temporary or installed roles per task under Smart (default), On request or Off mode, with mid-turn messaging and steering, reliable delivery and receipts, report acceptance and rework, budget reservation and settlement, write locks and workspace diff checks. One-off temporary roles default to read-only and gain write/shell tools only on an explicit edit request without being written to disk. The single switch lives under Settings → Sub-agents → Multi-agent collaboration with a mode hint, and the sub-agent panel uses horizontally scrollable tabs with read-only run details and a red stop button.
- New Gmail and Outlook mail connectors: IMAP/SMTP presets, six-language names, descriptions and hints, STARTTLS enforced on Outlook 587, and official brand icons.
- Connector and MCP tool governance: connector rows and MCP server rows provide structured diagnostics and recovery actions (retry, re-authenticate), expandable per-tool details, per-tool switches and permission policies; MCP rows label their source (user, project, plugin, connector) and offer single-server retry.
- New MCP `enabledTools` allowlist: only allowlisted tools are exposed to the model (an empty list exposes none, tools added by the server stay off by default) without widening approval.

#### Changed
- The Connectors page's "Needs attention" group only collects configured connectors with failures, re-authentication needs or missing dependencies; unconnected catalog entries stay in their original groups, and toggling a tool switch preserves disabled entries for hidden or offline tools.

#### Fixed
- MCP config parse errors report only file, field and line/column without echoing raw text or secrets; fixed same-name project plugins being treated as user scope and bypassing the project `$` variable block.
- Hardened MCP config reads: symlinks/junctions (including intermediate directories) are refused, file size and inode are re-checked, user-level headers support `$VAR` (including `Bearer $TOKEN`), and project env/headers containing `$` stay blocked; changing `enabledTools` no longer shifts other tools' qualified names or transfers their policies.
- Custom connectors mask URL and argument secrets while editing without overwriting stored values, and MCP error results scrub secrets from both text and structured fields.
- Performance: large Bash outputs stream to a temp file with a bounded preview and bounded progress buffering to cut peak memory; context usage reuses message and tool caches; replaced MCP registries and plugin runtimes are reclaimed once sessions are idle; session SSE streams apply backpressure with bounded queues and reconnect on overflow; sidebar status refreshes coalesce overlapping requests.

## [3.3.0] - 2027-01-01

### 中文

#### Added
- 电脑操控（`computer`）新增多帧对比与停滞反馈：工具结果附带本对话最近两张不同历史截图（排在当前截图之前，随附来源说明），清空、撤回或关闭会话时一并清理；同一动作连续两次无可见变化或同一元素连续两次过期被拒时，结果给出明确的停滞提示与重新定位指引（结构化结果携带 `stalled` / `stallCount`），便于模型及时换策略而不是反复重试。

#### Changed
- 主题与配色切换改用自右上角生长的圆形过渡（圆盘内部新主题清晰锐利、圆周边缘柔焦羽化）；点击选择后下拉面板立即收起、选中项与新主题在同一快照中一起切换，本地保存响应不再抢先触发二次切换或导致后续切换硬切，开启减少动效时直接切换。
- 会话过程区（步骤行、折叠汇总行、思考状态与思考正文）字号统一为 14px，并采用独立于正文的层级配色（折叠汇总加粗、右侧耗时与元信息徽章弱化），与正文答案拉开主从对比；正文保持 14px 不变。
- 设置页左侧导航菜单项调为 14px、分组标题调为 12px 次要色，修正原分组标题大于菜单项的层级反差。

### English

#### Added
- `computer` now includes multi-frame comparison and stall feedback: tool results attach up to two earlier distinct screenshots from the same conversation (placed before the current screenshot, with their source actions labelled) and clear them when a conversation is cleared, retracted or closed. Two consecutive unchanged outcomes for the same action, or two consecutive stale refusals for the same element, add an explicit stalled message with recovery guidance (and `stalled` / `stallCount` in structured output) so the model switches strategy instead of retrying blindly.

#### Changed
- Theme and palette switches now use a circle reveal growing from the top-right corner (crisp new-theme colours inside the circle, a soft blurred feather along its rim). Choosing an option closes the dropdown at once and commits the selected label and the new theme together in one snapshot; local save responses never race ahead to trigger a second transition or turn later switches into hard cuts, and reduced motion switches immediately.
- Conversation process rows (step rows, collapsed group summaries, thinking status and expanded thought text) use 14px text with dedicated process colours (medium-weight group summaries, quieter 12px elapsed/metadata badges), separating them from the 14px answer body.

#### Fixed
- Settings navigation items now render at 14px beneath 12px secondary-colour section labels, fixing section headers appearing larger than the items they group.

## [3.2.0] - 2027-01-01

### 中文

#### Added
- 子智能体标记改为「纸角」纸片加圆点眼睛：按运行实例分配五种颜色（新创建运行取新色并避开同会话已用色，`send_message` 复用的运行保持原色）；运行中眼睛先看左、再看右、回正中间后眨眼一次，结束态在右下角显示状态徽标（完成绿勾、失败粉叉、停止方块、中断暂停条）；右侧列表 24px、会话卡片 20px、输入框状态条 16px，减动效时静止。
- 输入框在已有文本之后调用命令、技能或子智能体时按光标原位插入；发送时服务端在句中展开（命令以 token 之后的文字为参数、之前的文字保留在前；技能与子智能体以整句为请求），`/compact`、`/handoff`、`/worktree` 仍只在行首生效，外部报告与通知不参与句中展开。

#### Changed
- 会话「来源」只列出 `fetch`/`websearch` 读到的外链；本地文件不再作为来源（回复正文里的文件路径引用不再生成来源列表，只读文件保留在工具步骤，变更归变更卡片与审查面板）。

#### Fixed
- 后台任务或子智能体报告结束后的通知轮次保留全部回复，选项列表等正文不再被收进「已完成」折叠块。
- 回复中的超长裸链接显示为短标签（域名加前段路径），跳转地址保持完整，已有 Markdown 链接标题与 `mailto:` 不变。
- 子智能体详情与主会话一致只显示外链来源，并修复子智能体记录未携带外链来源的问题。
- 子智能体设置抽屉加宽并优先给模型列空间，长模型名不再被挤压换行，下拉选项保持单行。

### English

#### Added
- The sub-agent mark is now a folded-corner sheet with two dot eyes: five colours assigned per run (a new run takes a fresh colour that avoids ones already used in the conversation, while a run resumed via `send_message` keeps its colour); while running the eyes look left, look right, return to the centre, then blink once; ended runs show a status badge in the lower-right socket (done check, failed cross, stopped square, interrupted pause bars); 24px in the side list, 20px in the thread card, 16px in the composer chip, still under reduced motion.
- Typing a command, skill or sub-agent token after existing text in the composer inserts it at the caret; on send, the service expands such tokens mid-sentence (a command takes the words after it as arguments and keeps the words before it ahead; a skill or sub-agent takes the whole sentence as its request). `/compact`, `/handoff` and `/worktree` still work only at the head of a message, and notices, reports and team messages are never mid-sentence expanded.

#### Changed
- A conversation's Sources list shows only external links read by `fetch`/`websearch`; local files are no longer sources (file-path references in reply text no longer produce a source list, read-only files stay in the tool steps and changes belong to the change card and review panel).

#### Fixed
- A notice turn after a background task or sub-agent report keeps all of its replies, so an options list earlier in the turn is no longer folded away.
- A long bare URL in a reply shows a short label (host plus the leading path) while the link target stays complete; Markdown link titles and `mailto:` links are unchanged.
- Sub-agent details show only external sources like the main conversation, and sub-agent trace events now carry their external sources.
- The sub-agent settings drawer is wider with more room for the model column, so long model names no longer wrap and menu options stay on one line.

## [3.1.1] - 2026-12-31

### 中文

#### Fixed
- 侧边栏：恢复统一的共享悬停滑块（顶部导航、项目与会话共用同一块滑动高亮），去掉重复的悬停底色与逐行底色，修复悬停高亮生硬、不跟随滑动的问题。
- 开屏与引导：启动动画结束后直接淡出衔接到工作模式引导页，不再先闪现主界面。
- 协调任务：修复任务在轮次结束后的快照清理期间被当作忙碌丢弃且不再结算、导致任务永久停在运行中的问题。
- 快照：新建快照改用独立临时索引并原子替换共享索引，修复创建快照期间并发读取变更时报文件被删除的假象。
- 创建工作树：对非 Git 目录返回正确的「不在 git 仓库中」错误。
- 图片提示词补充 data:/http(s) URL 说明；子智能体抽屉与密码显隐控件补齐多语言文案。
- `/compact` 斜杠命令改为直接触发手动压缩上下文（与上下文面板的压缩按钮相同），不再作为普通提示词发送到会话区，也不显示提示词展开预览。

### English

#### Fixed
- Sidebar: restored the single shared hover pill across top navigation, project rows and session rows, removing duplicate hover backgrounds and per-row clearing so the highlight glides instead of snapping.
- Launch: the splash now fades directly into the work-mode guide instead of briefly flashing the main workspace first.
- Coordinator tasks: fixed tasks being dropped as busy during post-turn snapshot cleanup and never settling, leaving them stuck in running.
- Snapshots: new snapshots build in a private temp index and atomically replace the shared index, fixing transient "deleted file" reports during concurrent change reads.
- Worktree creation: non-Git folders now report the proper not-in-a-git-repository error.
- Image prompt now states the data:/http(s) URL form; sub-agent drawer and password reveal controls now carry translations in all locales.
- Typing `/compact` now runs manual context compaction directly (the same action as the context meter's Compact button) instead of sending a prompt into the conversation, and no longer shows a prompt expansion preview.

## [3.1.0] - 2026-12-31

### 中文

#### Added
- 连接器：新增「设置 › 连接器」页面，支持飞书、企业微信、钉钉、腾讯会议、Notion、Airtable、Atlassian、Linear、腾讯文档等厂商连接器（CLI 与远程 MCP/OAuth），以及 QQ 邮箱、Foxmail、163 邮箱的内置邮箱连接；支持自定义 HTTP / 本地命令连接器，密钥存于凭据库。
- 办公与邮件工具：新增 `office` 工具（读取和生成 PDF、Word、PPT、Excel，PDF 内嵌中文字体）与 `mail` 工具（邮箱文件夹、搜索、读取与发送邮件），模型通过 `connector_cli` 调用已连接的厂商 CLI；三者默认按需加载（通过 `tool_search` 调用），不占首轮上下文；发送邮件必须人工审批。
- 工作模式：新增「办公 / 编程」工作模式与独立设置页、引导页以及办公场景快捷模板；引导页在本次升级后对所有安装用户弹出一次（选模式或点“稍后设置”都会记录已读，点“稍后设置”保留当前模式）。

#### Fixed
- 收紧连接器与邮件安全边界：邮件附件路径受工作目录边界和凭据文件检查约束、审批前后复核发件人/收件人/正文与附件内容摘要；Office 输出路径在补全扩展名后再次校验目录边界并拒绝符号链接；自定义连接器保存失败按严格回读恢复旧凭据，状态不明时清除凭据。
- 暖纸色界面统一悬停共享高亮（侧栏导航、设置导航、右侧面板标签、启动器、模型选择器与命令面板）；修复输入框点击模板后光标跳到开头的问题（冻结输入框初始默认文本，不再触发重设文本节点）。

### English

#### Added
- Connectors: new "Settings > Connectors" page for Feishu, WeCom, DingTalk, Tencent Meeting, Notion, Airtable, Atlassian, Linear and Tencent Docs (CLI and remote MCP/OAuth), plus built-in mail connectors for QQ Mail, Foxmail and 163 Mail; custom HTTP or local-command connectors are supported and secrets live in the credential store.
- Office and mail tools: new `office` tool (read and create PDF, Word, PowerPoint and Excel, with embedded CJK fonts for PDF) and `mail` tool (mailboxes, search, read and send over IMAP/SMTP), plus `connector_cli` for connected vendor CLIs; all three load on demand via `tool_search` so they do not occupy the first request's context; sending mail always requires manual approval.
- Work mode: new Office / Code work mode with its own settings page, onboarding guide and office starter templates. The guide shows once after this update for every installation: choosing a mode or clicking "Set up later" marks this guide revision as seen, and "Set up later" keeps the current mode unchanged.

#### Fixed
- Tightened connector and mail boundaries: mail attachments obey the workdir boundary and credential-file checks, and approval re-verifies sender, recipients, bodies and attachment content digests before and after the prompt; office output paths are re-checked after appending an extension and symlinks are refused; failed custom-connector saves restore the old secret via strict readback or clear it when the on-disk state is unknown.
- Unified warm-paper hover highlights across sidebar nav, settings nav, panel tabs, launcher, model picker and command palette; fixed the caret jumping to the start when clicking a template in the composer.

## [3.0.1] - 2026-12-31

### 中文

#### Fixed
- 侧边栏导航调整：移除独立的「打开文件夹」入口（新建任务的输入框已可选择文件夹），并将「新建任务」与「Nex精灵」排在导航前两位。

### English

#### Fixed
- Sidebar navigation: removed the standalone "Open folder" destination (the new-task composer already lets you pick a folder), and moved "New task" and "Nex Sprite" to the first two positions.

## [3.0.0] - 2026-12-31

### 中文

#### Added
- 会话交接 `/handoff`（「在新会话继续」）：整理当前会话进度，在同一工作区新建会话并自动开始首轮；交接摘要作为新会话的背景上下文，旧会话保持不变；入口位于输入框斜杠面板，支持追加给新会话的补充要求。

#### Fixed
- 顾问主动模式：修复顾问提示词与严格复核的 `INSUFFICIENT_EVIDENCE` 指令互相冲突导致的频繁「顾问未能得出可靠结论」/超时失败提示；检查失败、超时、无法连接或无法判定只记录到诊断（`review_check`），不再向对话插入失败提示；解析器容忍大小写、Markdown 包裹、全角标点与合理多余文字，无建议的 `HIT`、矛盾判定与截断回复不再注入建议。
- 顾问模式与复核不再作用于独立任务（无项目会话）、Nex精灵（助手会话）、任务会话（由 Nex精灵 派发的协调任务）、定时任务运行、Agent Teams Worker、一次性 CLI 运行、侧边分支与子代理（含子代理调用触发的自动审批复核）：不提供 `review` 工具、不运行顾问与自动复核、不触发计划复核与自动审批复核；项目会话与项目内 Team Lead 保持原有复核能力。
- 记忆提取会带上已有条目的当前正文摘要（带字数上限），并要求更新条目时保留仍然成立的旧细节，避免同名更新时遗漏旧记忆。
- 记忆设置页：保存的记忆可点击展开预览完整正文并编辑摘要、类别与正文；编辑会保留来源、确认与锚点等元数据，并直接更新条目（开启工作状态账本时编辑也会先经过写前复核并记录）。
- 浏览器工具：默认目标说明改为按设置（自动 = 已连接扩展优先，仅在没有扩展连接时降级内置浏览器），并要求模型在用户未明确指定时省略 `target`，避免误选内置浏览器。

### English

#### Added
- Conversation handoff `/handoff` ("Continue in new session"): summarizes the current conversation, creates a new conversation in the same workspace and starts its first turn; the brief is carried as background context in the new conversation while the old one stays untouched; the entry lives in the composer's slash panel and accepts an optional instruction for the new conversation.

#### Fixed
- Proactive advisor: fixed the conflict between the advisor prompt and the strict-review `INSUFFICIENT_EVIDENCE` instruction that caused frequent inconclusive/timeout failure notices; failed, timed-out, unreachable or inconclusive checks are now recorded only in diagnostics (`review_check`) and never shown as a failed review; the parser tolerates case, Markdown wrapping, full-width punctuation and extra prose, and never injects advice-less hits, contradictory verdicts or truncated replies.
- Advisor mode and review no longer apply to standalone no-project tasks, Nex Sprite (the assistant session), coordinator task conversations, scheduled runs, Agent Teams Workers, one-off CLI runs, side branches or sub-agents (including their inherited automatic approval review): no `review` tool, no advisor or automatic checks, no plan-change review and no automatic approval review; project conversations and a project Team Lead keep review.
- Memory extraction now includes a bounded preview of each existing entry's current text and asks an update to keep still-true details, so updating an entry by name does not silently drop earlier memory.
- Memory settings page: saved entries can be clicked to preview their full body and edited in place (summary, kind and body); editing keeps provenance metadata (source, confirmation, anchor) and updates the entry directly (while the working-state ledger is on, the edit also passes its pre-write review and is logged).
- Browser tool: the default-target description now follows Settings (auto = connected extension first, falling back to the built-in browser only when no extension is connected) and asks the model to omit `target` unless the person asked for a specific browser.

## [2.9.0] - 2026-12-30

### 中文

#### Added
- 内置代码索引（默认关闭，设置 → 能力 → 代码索引手动开启）：后台按项目建立符号/引用/调用/导入图谱，新增三个只读内置工具 `code_index_lookup`（search/symbol/callers/callees/impact/outline/cycles/affected）、`code_index_map` 与 `code_index_status`；会话打开已信任项目时后台预热，写入/编辑成功后标脏增量同步；输入框状态位显示构建进度或文件数；设置页提供开关、当前项目状态、刷新/重建、索引存储列表、清理策略与两步确认删除。索引存放在 Nexon 数据目录的 `code-index/indexes/`，仅由本机受信任文件夹建立，凭据文件不入库，SSH 远程会话不提供。
- 文件「打开」菜单统一升级：文件预览头部提供 `[默认应用图标] 打开 ▾` 分体按钮与下拉，文件行菜单、会话变更文件与 Review 外部打开入口共用同一菜单；Windows 与 macOS 均展示系统关联应用的真实图标与本地化名称（macOS 通过系统 `NSWorkspace` 枚举默认与关联 `.app` 应用并用 `sips` 读取图标），默认应用置顶并标「默认」，最多直显 3 个，其余收进「更多打开方式」子菜单与「选择其他应用…」系统原生选择器，并提供在资源管理器/Finder 中显示、另存为（桌面端原生保存框流式写入原文件字节、覆盖失败不破坏原文件，Web 端下载）、复制绝对路径与复制相对路径。
- 菜单单次选择应用只影响当前文件，不修改设置中的默认打开方式；主按钮始终遵循「设置 → 通用 → 默认打开方式」。
- 按文件用途智能过滤关联应用：代码/文本文件（如 `.ts` 与视频格式同名）排除媒体播放器与纯媒体套件，图片排除纯播放器，音视频正常显示播放器，并剔除已卸载软件的失效残留；服务启动后后台预热常用文件类型关联，菜单按扩展名共享缓存，消除首次展开菜单的加载延迟；Windows 打包版随包预编译原生关联查询程序，避免运行时编译。
- 代码评审（左侧栏「更多」→ 代码评审）：支持 GitHub、Gitee、CNB 三个平台，OAuth 登录（GitHub/CNB 设备码，Gitee 授权码 + 本机回环回调），凭据只存凭据文件，断开时清理该平台的会话与工作区绑定并对 CNB 撤销令牌。
- 合并请求列表与详情：跨已连接仓库列出开放/已关闭/全部 PR，默认只显示「我创建的」与「待我评审」（可切换查看「仓库全部 PR」），GitHub 自动纳入当前账号创建的跨仓库 PR；文件树加单文件差异查看，缺失补丁、截断与二进制文件显式标注；列表列、文件树、状态栏与会话 PR 侧栏可拖拽调宽并记住；列表状态筛选、搜索与粘贴链接直接打开。
- 评审与写回：AI 评审在独立上下文、无工具的请求中生成绑定 head/base 快照的草稿，PR 版本变化后自动过期；评论、正式评审、行内评论与评论下的行内回复（GitHub 行内评论走原生线程，其余平台以引用评论发布）都需二次确认，并在发布前复核版本；合并与关闭按仓库权限与作者身份控制，服务端写前复查并在合并前再次核对 head。
- PR/issue 内对话：PR 页与议题页内置 composer 与绑定会话，可选模型、权限模式与推理强度；会话页按绑定显示可折叠的 PR 详情侧栏。
- 远程议题：三平台 issue 列表、详情与评论，支持发表评论和关闭/重开。
- 独立 worktree 修复：从 PR head 检出独立 worktree 并自动发送 PR 上下文，issue 从项目当前 HEAD 创建；修复后可合并回项目，干净合并在清理工作区与分支后将会话迁回项目，存在未提交/未跟踪/忽略文件、运行中会话或共享工作区时保留并说明原因；PR worktree 不加载远端提交里的 `.nexon` 项目配置（hooks、MCP、技能、指令）。
- 左侧栏「更多」与自定义布局：默认把「定时任务」与「代码评审」收进「更多」；自定义模式支持拖拽与键盘排序、显示/隐藏、完成/取消/恢复默认，布局按设置持久化。

#### Changed
- 合并/关闭 PR 需具备仓库写权限或为 PR 作者本人；权限未知时按钮置灰并给出原因，服务端在写入前用同一规则复查；Gitee 议题状态更新改用其文档规定的 `PATCH /repos/{owner}/issues/{number}` 与表单 `repo` 参数。

#### Security
- 远端标题、正文、评论与差异作为不可信数据放入显式边界，进入模型提示前转义边界标记；OAuth 只面向官方域名并拒绝重定向，Gitee 回调仅监听本机回环并校验 state；令牌不写入设置、接口响应或日志，写回内容与目标评论在发送前复核。

#### Fixed
- 修复 CNB 仓库列表把 `Public` 枚举误判为私有、已连接平台但未添加仓库时 PR 列表不加载、仓库选择器的「私有」标签与名称紧贴，以及 OAuth 刷新在途时断开/重登导致凭据被覆盖等问题。
- 代码评审账号与发布防护：断开后旧账号的列表/身份不再混入新账号，取消或切换账号时所有写回、AI 评审与修复会话在发送前复核登录身份；发布确认框展示服务端实际将发送的正文与行内评论数并绑定当前登录实例，AI 重试失败保留过期标记与未编辑保护；超长引用评论回复不再被误判为内容已变化；代码评审确认框统一使用 beUI 弹窗。
- 修复 macOS JXA 脚本未返回结果导致关联应用列表为空/选择器被当作取消的问题；macOS `.app` 应用包打开前同样需要确认，Finder 中显示不会启动应用。
- 合并回项目前的忽略文件检查覆盖大小写等价路径与目录前缀，预检查失败时拒绝合并。
- 可执行与脚本文件（`.exe`/`.bat`/`.cmd`/`.ps1` 等）无论从主按钮、菜单候选、系统默认回退或「选择其他应用…」打开，统一先经确认对话框确认后才运行；点取消或确认后的重试失败均有明确结果且不残留后台异常。
- 修复文件下载路由整文件读入内存与中文文件名导致 HTTP 头编码失败的问题，改为流式发送并按 RFC 5987 编码非 ASCII 文件名（纯 ASCII 文件名保持原响应头格式）。

### English

#### Added
- Built-in code index (off by default; Settings → Capabilities → Code index): builds a per-project symbol/reference/call/import graph in the background and adds three read-only built-in tools, `code_index_lookup` (search/symbol/callers/callees/impact/outline/cycles/affected), `code_index_map` and `code_index_status`; a session on a trusted project primes its index at open and successful writes/edits mark the file dirty for incremental sync; a composer status chip shows build progress or the file count; the settings page carries the switch, current-project state, refresh/rebuild, stored index list, cleanup policy and two-step removal. Indexes live under the Nexon data folder's `code-index/indexes/`, are built only for trusted local folders, never ingest credential files, and are not offered on SSH sessions.
- Unified file "Open" menu: the file preview header gets an `[app icon] Open ▾` split button, while file-row menus, changed-file cards and Review external-open controls share the same menu. On both Windows and macOS it lists the OS's associated applications with their real icons and localized names (on macOS via system `NSWorkspace` for default and associated `.app` apps with icons rendered through `sips`), with the default app pinned and marked Default, up to three shown directly, the rest in a "More open with" submenu plus "Choose another app…" using the OS picker, and offers Reveal in File Explorer / Finder, Save as (native save dialog streaming original bytes on desktop with atomic overwrite that never destroys the original on failure, browser download on Web), Copy absolute path, and Copy relative path.
- Picking an application from the menu opens that file once without changing the default opener in Settings; the primary Open button always follows Settings → General → Default file opener.
- Purpose-aware association filtering: code/text files (such as `.ts`, also a video suffix) exclude media players and media-only suites, images exclude pure players, audio/video keep players, and stale entries from uninstalled apps are dropped. The service pre-warms common file types in the background and the page caches candidates by extension to eliminate first-open menu lag; Windows packaged builds ship a precompiled helper executable so nothing is compiled at runtime.
- Code review (sidebar More → Code review): GitHub, Gitee and CNB with OAuth sign-in (device flow for GitHub and CNB, authorization code with a local loopback callback for Gitee); credentials live only in the credential store, and disconnecting drops that platform's chat and worktree bindings and revokes the CNB token.
- Pull request list and detail: open, closed and all pull requests across connected repositories, showing Mine and Awaiting my review by default with a switch to all repository PRs, and GitHub also including the signed-in account's authored pull requests across repositories; a file tree beside the single-file diff; omitted patches, truncation and binary files are labelled; list column, file tree, status rail and the conversation's PR side panel resize by dragging and remember their width; state filter, search and pasting a PR link open it directly.
- Review and writeback: AI review runs in an isolated request with no conversation history and no tools, producing a draft bound to the head/base snapshot that turns stale when the pull request changes; comments, formal reviews, inline comments and inline replies (native threads for GitHub inline comments, quoted comments elsewhere) all require explicit confirmation and re-check the head/base before sending; merge and close follow repository permissions and authorship, re-checked server-side, with the head read again right before the merge request.
- Conversations on PRs and issues: a composer with the bound conversation on both the PR and issue pages, with model, permission mode and reasoning effort choices; a conversation bound to a pull request shows a collapsible PR side panel on the session page.
- Remote issues: issue lists, details and comments on all three platforms, with commenting and close/reopen.
- Independent worktree fixes: a PR's head is checked out into its own managed worktree and the PR context is sent automatically, while an issue starts a worktree from the project's current HEAD; the fix can be merged back into the project, cleaning up the merged worktree and branch and returning the session to the project folder, and leaving the worktree in place with a stated reason when it holds uncommitted, untracked or ignored files, a running turn or a shared folder; the PR worktree never loads the remote commit's `.nexon` project configuration (hooks, MCP servers, skills, instructions).
- Sidebar More and customizable layout: Schedules and Code review start in the More menu; customize mode supports drag and keyboard reordering, showing/hiding entries, done/cancel and reset to default, persisted as a setting.

#### Changed
- Merging or closing a pull request requires repository write access or being its author; with unknown permissions the button is disabled with a reason and the server re-checks with the same rule before writing; Gitee issue state updates use its documented `PATCH /repos/{owner}/issues/{number}` with `repo` in the form body.

#### Security
- Remote titles, bodies, comments and diffs are placed inside explicit boundaries as untrusted data and boundary markers are escaped before reaching a model prompt; OAuth targets only official hosts and refuses redirects, the Gitee callback listens on loopback only and validates state; tokens never enter settings, responses or logs, and writeback bodies and reply targets are re-checked before sending.

#### Fixed
- Fixed CNB repository lists marking `Public` repositories as private, PR lists not loading when a platform was connected without an added repository, the right-aligned Connect/Disconnect buttons, the privacy label crowding the repository name, and an OAuth refresh in flight overwriting a disconnect or re-login.
- Code review account and publishing safeguards: lists and identities from a disconnected account never mix into a new sign-in, and writebacks, AI reviews and fix sessions re-check the sign-in before sending after a cancel or account switch; the confirmation dialog shows the exact body and inline count the service will send and is bound to one sign-in instance; failed AI retries keep stale marking and protect edits; replies quoting truncated comments are no longer falsely rejected; review confirmation dialogs use beUI modals.
- Fixed macOS JXA scripts not returning their JSON result, which left associated app lists empty and treated app chooser results as cancellation; macOS `.app` bundles now require confirmation before opening and Reveal in Finder never launches them.
- Merging back into the project now checks ignored files case-insensitively and by directory prefix, and refuses the merge if that pre-check fails.
- Executable and script files (`.exe`/`.bat`/`.cmd`/`.ps1`, etc.) now require explicit confirmation before launching from the primary button, menu candidates, system-default fallback, or "Choose another app…"; cancelling never runs the file, and errors on confirmed retries are surfaced cleanly.
- Fixed `/api/workbench/download` reading whole files into memory and failing on non-ASCII filenames in HTTP headers; downloads now stream with `Content-Length` and RFC 5987 filename encoding while ASCII filenames keep the exact previous header format.

## [2.8.0] - 2026-12-29

### 中文

#### Added
- browser 工具与浏览器后端加固：写操作前探测页面状态（加载或弹窗时阻断，`stop` 除外），成功 read 后按实际后端清除不确定写账本；扩展桥接首次连接需配对确认（扩展生成配对码、桌面弹窗核对、token 按端口保存并绑定实例），WebSocket 校验掩码/控制帧/分片与消息大小并设认证超时；扩展与内置浏览器共用内网/元数据/非 http(s)/allowlist 导航规则（覆盖主框架与子框架）；命令按标签串行、截图前后核验标签与文档、标签归属会话并绑定实际后端身份。
- computer 工具加固：UIA 元素快照号校验并在审批时冻结，launch/activate/tree window 重定位后重绑目标应用并核验前台；发送前按实时焦点检查密码框、风险控件（含修饰键 Enter/Space）与焦点归属；锁屏以输入桌面名核验；部分执行汇报区分已完成/可能生效/未开始；Linux helper 修正 XImage 字段、相对移动签名与坐标缩放，拒绝 element_id，加入接管与锁屏检测。
- 结构规则检查：新增 `npm run lint:rules`（AST 规则覆盖 UI 控件与语义色、渲染层与内核边界、Electron 安全配置、显式 any）并注册为 quality gate `structure`；5 个面板改用 beUI 组件与语义色。

#### Changed
- browser 与 computer 结果统一标注不可信外部内容；审批摘要补齐 target、方向、按键、元素与 background；HUD 事件携带会话/批次/序号并过滤过期与后台批次；扩展 manifest 升至 0.4.0。

#### Fixed
- 修复 PostToolUse 替换结果后原文仍经 parts、structured、diff、artifact 或 `code` 工具 full 结果泄漏的问题；修复浏览器失败文本与 computer 失败结果缺少不可信提示的问题。
- 修复按键别名（control/cmd/win/super/meta）与风险判断不一致、launch 禁止清单被尾点或解释器绕过的问题；修复 HUD 跨会话事件干扰与 overlay 转发非绘制字段的问题。

#### Security
- 配对码改由扩展生成且服务端不回传，限制待配对数量与 hello 频率、未认证连接数，配对文件权限 0600 且写盘失败不签发 token；浏览器写账本按实际后端与页面隔离，防止不确定写被盲目重试。

### English

#### Added
- Hardened the browser tool and both browser backends: writes probe page state first (blocked while loading or on a dialog, except `stop`), and a successful read clears uncertain writes per actual backend; the extension bridge requires one-time pairing confirmation (extension-generated code checked in a desktop dialog, token stored per port and bound to the instance), validates WebSocket masking/control frames/fragmentation and message size with an authentication deadline; the extension and built-in browser share loopback/metadata/non-http(s)/allowlist navigation rules (main frame and subframes); commands serialize per tab, screenshots verify the active tab and document before and after, and tabs belong to a conversation and the actual backend identity.
- Hardened the computer tool: UIA element snapshot numbers are validated and frozen at approval time; launch/activate/tree-window rebind the target application and verify the foreground window; input checks the live focused control for password fields, risky controls (including modified Enter/Space) and focus identity; lock detection checks the input desktop name; partial execution reports completed/may-have-taken-effect/not-started; the Linux helper fixes XImage fields, relative-motion signature and coordinate scaling, refuses element_id, and adds takeover and lock detection.
- Added structure rules: `npm run lint:rules` (AST rules for UI controls and semantic colours, renderer/kernel boundaries, Electron security settings, explicit `any`) registered as the `structure` quality gate; five panels now use beUI components and semantic tokens.

#### Changed
- Browser and computer results mark untrusted external content; approval summaries include target, direction, keys, elements and background; HUD events carry conversation/batch/sequence and drop stale or background events; extension manifest bumped to 0.4.0.

#### Fixed
- Fixed PostToolUse replacements still leaking the original text through parts, structured values, diffs, artifacts or the `code` tool's full result; fixed missing untrusted-content notices on browser failure text and computer failure results.
- Fixed inconsistent key-alias risk checks (control/cmd/win/super/meta) and launch forbidden-list bypasses via trailing dots or interpreters; fixed cross-conversation HUD interference and overlay forwarding non-drawing fields.

#### Security
- Pairing codes are generated by the extension and never returned by the server, with bounded pending pairings, hello rate limiting and unauthenticated socket limits; the pairing file is 0600 and a failed save issues no token; the browser write ledger is isolated per actual backend and page so uncertain writes cannot be blindly retried.

## [2.7.0] - 2026-12-29

### 中文

#### Added
- 自动压缩默认阈值改为 85%（设置支持 80/85/90/95 自选），并在达到阈值前于后台预生成摘要，到点直接替换、不再阻塞回合；预摘要会计入目标预算，可取消、有超时与失败上限。
- 待办计划在压缩后保留在宿主检查点里（最多 24 步）并可从摘要恢复；页面手动勾选/关闭会带上所基于的列表版本，过期操作会被拒绝并提示，重复的相同计划不再覆盖手动编辑。
- 定时任务与自动化支持版本化存储、损坏文件只读保护，写盘失败不再改变内存状态；未指定目录的会话结束规则跟随触发会话目录，定时/手动规则在 `workspaces/automations` 默认工作区运行，界面与台账显示实际目录语义。
- 审查面板在会话打开时预取默认来源，打开即可看到文件列表；被省略的补丁可按需加载（带并发上限），补丁过大时给出明确提示。
- 终端面板在连接丢失时给出提示并可用原终端重连；终端不存在时引导新建。
- SSH 连接的测试结果在修改地址/端口/密钥/认证/Shell 或更换密码后清除，异步探测结果不会落到已改动的主机上。

#### Fixed
- 流式文本、思考和工具输出的增量按 60ms 合并发送，序列号保持连续；journal 改为 80ms 批量写入并在边界与读取前刷盘，重入通知按序交付。
- `update_steps` 的结果按所在回复配对，避免复用调用 ID 误判；失败/跳过/取消状态语义在提示词中统一，step check 提醒优先列出未完成步骤。
- 修复审查面板按需补丁用于 hunk 操作失败、特殊文件名被 git pathspec 误匹配等问题。

### English

#### Added
- Default automatic compaction threshold is now 85% (80/85/90/95 selectable in settings), with a background precomputed summary used at the threshold so the turn is not blocked; it counts against the goal budget and can be cancelled with timeout and failure caps.
- The step plan survives compaction through the host checkpoint (up to 24 steps) and is restored from the summary; manual page edits carry the list version they were made on, stale edits are refused with a notice, and an unchanged model list no longer overrides a manual edit.
- Schedules and automations use versioned storage with corrupt-file read-only protection, and a failed write leaves memory unchanged; folderless session-end rules follow the triggering conversation's folder, scheduled/manual rules run in the `workspaces/automations` default workspace, and the UI and ledger show the actual folder semantics.
- The review panel prefetches its default source when a conversation opens so rows appear at once; omitted patches load on demand with a concurrency cap, and an oversized diff says so.
- The terminal panel reports a lost link and reconnects to the same shell; a missing shell offers a fresh start.
- SSH connection test results are cleared when the destination, port, key, auth or shell changes or the password is replaced, and a late probe result never lands on a changed host.

#### Fixed
- Streamed text, reasoning and tool-output deltas are coalesced at 60 ms with consecutive sequence numbers; journal lines are written in 80 ms batches and flushed at boundaries and before reads, and reentrant notifications are delivered in order.
- `update_steps` results pair with the reply that made the call so a reused call id cannot mislead; status semantics for failed/skipped/cancelled are aligned in prompts and the step check lists unfinished steps first.
- Fix review panel hunk actions failing for on-demand patches and special filenames being misread by git pathspecs.

## [2.6.5] - 2026-12-28

### 中文

#### Added
- `browser` 工具新增 `swipe` 动作，可向左/右/上/下发送触摸手势，用于只响应触摸滑动的 H5 阅读器与触控轮播。
- 给 `browser` 增加触摸手势支持：内置浏览器通过 CDP 发送真实触摸事件，Chrome/Edge 扩展发送页面合成触摸事件（缺少 Touch 构造器时回退 PointerEvent），并在结果中注明页面变化未确认。

#### Fixed
- 修复 H5 阅读器里 `press` PageDown/PageUp 无法翻页且结果没有提示的问题：按键结果注明页面变化未确认，并在 `press` 未滚动页面时提示核对页面后显式调用 `swipe`（不再自动横向滑动，避免一次操作翻两页）。
- 改进嵌套滚动阅读区的键盘滚动：一次按键只滚动最近一个还能在该方向移动的容器，并按容器自身高度计算步长；方向键保持固定 60px 步长，平滑滚动时不会同时移动内外容器。
- 将 `swipe` 纳入浏览器写操作权限与写账本分类（plan 拒绝、confirm 询问，扩展写操作键包含方向）；触摸手势中途失败或页面切换时取消触点，不再重放已开始的手势，结果不确定时不自动重试。
- Chrome/Edge 扩展升至 0.3.1，桥接在收到不支持 `swipe` 的旧扩展时提示重新加载。

### English

#### Added
- Add a `swipe` action to the `browser` tool for left/right/up/down touch gestures, for H5 readers and touch carousels that only respond to touch swipes.
- Add touch gesture support for `browser`: the built-in browser sends real touch events through CDP, the Chrome/Edge extension sends synthetic touch events (falling back to PointerEvent when Touch is unavailable), and the result states that the page change is unconfirmed.

#### Fixed
- Fix `press` PageDown/PageUp on H5 readers silently doing nothing: the result now states that the key was sent and the page change is unconfirmed, and points to verifying the page then calling `swipe` explicitly (automatic horizontal fallback is removed so one key never turns two pages).
- Improve keyboard scrolling in nested reader areas: one key press scrolls only the nearest container that can still move in that direction, using that container's own visible height; arrow keys keep their fixed 60px step, and smooth scrolling no longer moves inner and outer containers together.
- Treat `swipe` as a browser write for policy and the write ledger (plan denies, confirm asks, extension write keys include the direction); a touch gesture that fails mid-way or crosses a page change cancels its touch instead of replaying it, and uncertain results are not retried automatically.
- Bump the Chrome/Edge extension to 0.3.1; the bridge tells the person to reload an older extension that predates `swipe`.

## [2.6.4] - 2026-12-28

### 中文

#### Fixed
- 降低长会话滚动时的渲染开销：消息导航轨改用缓存几何位置定位，预览轨道按需重绘；屏外回合使用 `content-visibility`，屏外流式回复暂停逐字解析，并合并重复的尺寸观察与滚动条状态写入。

### English

#### Fixed
- Reduce long-conversation scroll cost: the message navigation rail now resolves from cached geometry and repaints on demand; offscreen turns use `content-visibility`, offscreen streaming replies pause reveal parsing, and duplicate resize observations and scrollbar style writes are removed.

## [2.6.3] - 2026-12-28

### 中文

#### Fixed
- 修复后台任务或子代理通知回合被并入上一回合，导致上一回合最终回复被折叠进过程摘要的问题；通知现在开启独立回合，并保留各自的统计与分叉边界。

### English

#### Fixed
- Fix background task and sub-agent notice turns merging into the preceding turn and folding its final reply into the process summary; notices now start their own turn with separate stats and fork boundaries.

## [2.6.2] - 2026-12-28

### 中文

#### Fixed
- 后台任务停止失败或等待退出超时后，可以再次停止。Bash 命令正常退出后，收集剩余输出期间的超时或取消信号不会再把成功结果改为失败。
- 修复 Anthropic Messages 重试时重新发送已裁剪的历史图片，以及仅系统提示含缓存断点时无法重试的问题。Responses 遇到请求体过大时也会保留已移除缓存键的状态。
- 修复相似字段名导致后续请求误停用提示词缓存的问题。

### English

#### Fixed
- Allow another stop attempt when a background task cannot be signalled or does not exit in time. A timeout or cancellation during output collection no longer turns a successful Bash exit into a failure.
- Keep trimmed images out of Anthropic Messages retries and handle rejected system-only cache breakpoints. Responses now keeps a rejected cache key out of subsequent retries for oversized requests.
- Prevent errors about similarly named fields from disabling prompt caching on later requests.

## [2.6.1] - 2026-12-27

### 中文

#### Fixed
- 修复 Windows 命令通过 Job 宿主运行时标准输入被脚本管道占用导致 `read` 吞掉后续命令行、长命令输出 base64 被截断，以及带后台子进程命令被误判超时的问题；命令现在直接传给 Bash 执行，超长命令明确拒绝并提示写入脚本文件。
- 修复默认开启会话亲和时模型同时拿到原生搜索与内置搜索工具、OAuth 登录供应商忽略前缀缓存键关闭设置的问题；供应商亲和与缓存键的拒收回退改为按单次请求独立重试，Anthropic Messages 协议同样支持会话亲和设置。
- 后台任务停止改为确认进程退出后再返回，不再提前写入 `-1` 退出码；无法停止时明确返回失败并保持运行状态，避免误报已停止。
- 修复连续加载多个工具时增量声明互相声称替换前一条的问题，并让顾问复核把运行时快照与用户消息区分开；会话缓存标识在恢复、清空和打开冲突时保持一致与正确隔离。

### English

#### Fixed
- Fix Windows commands running through the Job host losing script lines to `read`, corrupting long commands via base64, or reporting false timeouts when background children were started; commands now reach Bash directly as arguments, and oversized command lines are refused with guidance to write a script file.
- Fix models receiving both native and built-in web search when session affinity is enabled, and OAuth profiles ignoring the prompt cache key toggle; affinity and prompt cache key fallbacks now retry per request, and Anthropic Messages endpoints also support session affinity.
- Background task stops now settle once the process actually exits without inventing an `exitCode` of `-1`, and report failure with the task still running when termination cannot stop it.
- Fix incremental tool declarations claiming to replace earlier ones when multiple tools load in sequence, separate runtime context snapshots from user messages in advisor reviews, and keep per-conversation cache identities stable across resume, reset, and conflicting opens.

## [2.6.0] - 2026-12-27

### 中文

#### Added
- 供应商新增「会话亲和请求头」与「前缀缓存键」两项独立配置：OpenCode 网关自动发送 `x-opencode-session`，Responses 协议默认发送 `prompt_cache_key`；设置页可按供应商切换为自动、开启或关闭。子任务共享根会话的亲和标识。
- CodeMode 后台任务支持结构化调用：`bash.json` 直接返回 `task_id` 和状态，`task.json` 支持列表、读取和停止；`.safe()` 成功时也返回事实字段，精简了模型可见的回执文本与默认子调用字段，程序异常退出后仍可通过任务 ID 找回并管理已启动的后台进程。

#### Changed
- 顾问交付前等待上限默认值从 30 秒提高到 120 秒，与单次复核上限对齐；顾问请求只受总预算与用户停止约束，不再因响应头后 60 秒或流式空闲 30 秒被提前中止，超时后仍继续交付本轮回复。
- 长会话缓存前缀稳定性增强：`code_only` 下 `tool_search` 和程序内搜索加载的工具改为追加增量签名，不再原地改写系统提示；重复传入相同项目指令不再触发系统提示重建；压缩时再将增量合入系统提示。
- 历史工具结果折叠不再因整体请求校准系数放大局部文本收益，并只折叠能保留最长前缀的后缀区段；历史图片在字节超限且新图无法容纳时不再先删旧图，需要腾空间时按精确差额批量淘汰。
- Anthropic 协议请求为最后一个客户端工具补充缓存断点（总断点数不超过 4，计入已有断点，全动态尾部不标断点）；上游拒收 `cache_control` 时仅在未输出前自动剥离并重试一次。

#### Fixed
- 修复第三方中转使用 `openai-responses` 协议时返回 `error: null` 被误判为请求失败的问题；Responses 请求遇到上游明确拒收 `prompt_cache_key` 时会自动剥离该字段重试并记住。
- 修复 PostToolUse hook 替换结果后 CodeMode 仍能通过 `.json()` 读取原始任务列表或日志文本的脱敏旁路，以及顶层直接调用 `task` 绕过整工具拒绝规则的问题。
- 修复 Windows 下停止后台任务或中止前台 bash 时可能留下孙进程残留（继续占用端口或文件夹）的问题：命令改在 Windows 内核 Job 中运行，强制停止时随宿主句柄关闭一并终止所有子进程；正常结束仍保留 `nohup ... &` 后台作业。
- 修复工具增量快照被误判为用户最新消息，导致图片预算裁剪时错误淘汰用户最新图片的问题；同步修正六种语言的顾问等待说明文案。

### English

#### Added
- Add per-provider Session affinity header and Prompt cache key settings: OpenCode gateways automatically receive `x-opencode-session` and Responses endpoints send `prompt_cache_key` by default; each can be set to auto, on, or off in provider settings. Sub-agents share the root conversation's affinity identity.
- Add structured background-task calls in CodeMode: `bash.json` returns `task_id` and status directly, `task.json` supports list/output/stop, and `.safe()` carries success facts; model-visible receipts omit repeated guidance and default sub-call fields while task IDs remain recoverable if the program throws later.

#### Changed
- Raise the default final-review wait limit from 30 to 120 seconds to align with the per-review limit; advisor calls are bounded only by the total budget and user stop, removing premature 60s first-token and 30s stream-idle aborts while still delivering replies on timeout.
- Improve prefix-cache stability in long conversations: dynamically loaded tools in `code_only` append incremental signatures after tool results instead of rewriting the system prompt, identical instruction strings no longer force a system rebuild, and compaction merges pending increments into the system prompt.
- Make old tool-result folding avoid inflating local text savings by the whole-request calibration factor and fold only the suffix needed to keep the longest earlier prefix; transcript byte-pressure pruning never rewrites history for an attachment that cannot fit and retires only the needed oldest bytes and count.
- Add an ephemeral breakpoint on the last client tool for Anthropic requests within the four-breakpoint budget (never marking an all-dynamic tail), retrying once without breakpoints only when a relay rejects `cache_control` before output.

#### Fixed
- Fix Responses endpoints returning `error: null` on successful JSON bodies being misread as request failures, and retry once without `prompt_cache_key` when a relay explicitly rejects it.
- Close a redaction bypass where PostToolUse `replaceResult` text replacements were exposed to CodeMode `.json()` for task lists or bash IDs, and enforce whole-tool permission deny rules on direct `task` calls.
- Fix Windows command stops leaving orphaned grandchild processes behind (holding ports or working folders): commands run inside a kernel Job so forced stops end all descendants through handle closure, while normal exits keep intentional `nohup ... &` jobs alive.
- Classify tool-SDK incremental snapshots as harness messages so image pruning still protects the person's latest image, and synchronize advisor wait-limit hints across all six languages.

## [2.5.0] - 2026-12-27

### 中文

#### Added
- 任务栏角标新增即时状态同步：通过全局事件流推送会话开始、等待审批或提问、回合结束和错误状态，前台查看其他会话时也能立即显示角标，最小化时角标先于通知触发。
- 顾问主动模式新增「自动（改动与验证）」检查节奏，在文件修改、测试和构建等关键节点后台复核，并支持增量确认、合并待检查变化和清除失效证据。
- 按需复核的 `review` 工具支持 `focus`、`question` 和 `targets` 定向参数，兼容无参数调用；相同证据与问题的重复复核会复用本轮成功结果。

#### Changed
- 两种复核模式共用按模型上下文窗口动态分配预算的复核引擎，优先保留最新用户要求、最终回答、验证失败、关键改动和定向目标证据，避免长对话中丢弃当前需求。
- 复核等待上限默认从 45 秒调整为 120 秒，并新增独立的「交付前等待上限」（默认 30 秒，按回合累计）；支持识别响应头、首段内容和流式停滞阶段，并将超时、上下文溢出、模型不可用、证据不足、格式异常和取消分别记录。
- 复核设置页新增自动检查节奏和交付前等待上限；各供应商协议支持复核请求独立的输出预算与响应计时。

#### Fixed
- 修复回合结束保存快照期间概览仍显示运行中而清除刚显示的任务栏角标的问题；独立审批命令不再把上一轮已读回复重新标记为未读。

### English

#### Added
- Add immediate taskbar badge updates: the global event stream reports turn starts, pending approvals or questions, turn endings, and errors, so a conversation finishing elsewhere appears immediately while the app is in the foreground, and the dot is set before the notification when minimized.
- Add an Automatic (changes and verification) advisor cadence that checks edits, tests, and builds in the background, with incremental confirmation, coalesced pending changes, and invalidation of stale evidence.
- Extend the on-demand `review` tool with optional `focus`, `question`, and `targets` parameters while keeping unscoped calls compatible; identical requests with unchanged evidence reuse the turn's successful result.

#### Changed
- Unify both review modes on an engine that budgets evidence from the reviewer's context window, preserving the latest requirements, final answers, failed checks, key edits, and scoped targets instead of dropping current requirements in long conversations.
- Raise the default per-review wait limit from 45 to 120 seconds and add a separate cumulative Final review wait (default 30 seconds per turn); report response headers, first content, and stalled streams, distinguishing timeout, context overflow, model unavailability, insufficient evidence, malformed verdicts, and cancellation in diagnostics.
- Add automatic cadence and final-wait controls to the review settings page, with per-request output budgets and response timing across supported provider protocols.

#### Fixed
- Fix completed taskbar badges being cleared while the final snapshot was still saving, and stop standalone approval commands from marking the previous read reply as unseen again.

## [2.4.3] - 2026-12-26

### 中文

#### Changed
- 新建会话空白页品牌字标改用 beUI `ParticleMorph` 绘制 `NEXON` 点阵（`gap={2.8}`、`dotSize={2.1}`），随主题切换纸墨颜色、静止零循环，悬停或点击可交互拨散回弹。
- 启动开屏动画放大 `И.` 与 `Nexon` 主锁组比例，副标「思考交给它，方向归于你。」移至居中对齐，并在画布底部增设「無限進步」繁体落款。

### English

#### Changed
- Render the blank new-conversation `NEXON` wordmark using beUI `ParticleMorph` (`gap={2.8}`, `dotSize={2.1}`), matching paper/ink theme colours with zero idle animation loop and interactive pointer scatter/burst.
- Scale up the startup splash `И.` mark and `Nexon` wordmark proportions, centre the tagline underneath the lockup, and add a subtle Traditional Chinese `無限進步` footer motto.

## [2.4.2] - 2026-12-26

### 中文

#### Fixed
- `code` 步骤的「输出已截断」徽标改为中性表述「全文已存档」并使用中性灰底：超长输出是全文写入会话 artifact 后以回执分页读回（不是丢失或出错），旧的橙色「截断」字样容易被误读为失败。本次仅改文案与徽标颜色，截断与回执机制不变。

### English

#### Fixed
- The "Output truncated" badge on `code` steps now reads "Full text saved" in a neutral style: over-long output is stored whole as a session artifact and read back in bounded pieces (nothing is lost or failed), so the old orange "truncated" wording invited a misreading. Wording and badge colour only; the shortening and receipt mechanism is unchanged.

## [2.4.1] - 2026-12-26

### 中文

#### Fixed
- `code` 步骤在 Nex精灵会话与普通模式下也显示步骤文本：`code` 工具的 `rationale` 参数改为必填，所有工具面的系统提示都要求每次调用给出它并用作步骤标签；模型没给时，步骤行改用本次程序内部第一个子调用的目标或文件兜底。此前 Nex精灵的长会话里 155 次 `code` 调用全部省略 `rationale`，步骤行只剩「运行了 code」。

### English

#### Fixed
- `code` steps now carry a label in the Nex Sprite conversation and on the standard surface too: `rationale` is required on the `code` tool and every surface's system prompt asks for it on each call as the step label; when a model leaves it out, the row falls back to the first inner sub-call's target or file. The assistant conversation had omitted `rationale` on all 155 `code` calls, leaving the row with only "Ran code".

## [2.4.0] - 2026-12-26

### 中文

#### Added
- 钩子的三处补齐：新增 `Stop` 事件（回合即将以回复结束时运行），钩子输出 `{"continue": true, "additionalContext": "…"}` 可把回合再送出去一次并把这些话交给模型，让钩子能把模型送回它没做完的工作；一个回合最多续跑三次，没带新内容不续跑，人停掉的回合不会被钩子复活。`SessionStart` 在每次压缩后以 `source: "compact"` 再跑一次，其 `matcher` 是对启动原因（会话首个回合的 `startup`、压缩后的 `compact`）的正则，可以让一个钩子只在压缩后恢复计划；钩子的 `additionalContext` 上限从 2,000 提到 16,000 字符（一次请求里所有钩子合计 32,000）。
- 任务栏图标的状态点（Windows）：Nexon 的任务栏按钮图标上显示一个小圆点——有会话等你处理是橙色，有会话出错未看是错误色，有会话回复未看是绿色，最紧急的先显示；前台后台都生效，打开那个会话即清除「已回复 / 出错」，「等你处理」回答之后才消失。页面是唯一的状态来源（`desktop/renderer/src/lib/taskbar-badge.ts` 记账、`desktop/taskbar-badge.js` 画 16 点叠加图），不跟随通知设置；托盘图标与菜单不变。
- 复核模型的三项独立设置：`review_effort`（推理强度，默认 `low`；空字符串表示用模型自己的默认；与工作模型的 `reasoning_effort` 完全独立）、`review_images`（检查时是否附最近最多四张截图，默认关）、`review_timeout_s`（一次检查的等待上限，10–300 秒，默认 45）。设置页「复核」卡片新增对应三行，服务端不认识这些键时页面不显示它们。
- 技能目录支持 `routes`：技能可在 frontmatter 用 `routes`（YAML 列表或逗号分隔，最多 8 条，每条 ≤ 40 字符）声明短触发词，并入系统提示里的路由行（`触发词 → skill-name`），让常见请求不必靠模型从技能名猜。修改 `routes` 会被识别为技能变更并走既有的偏差提醒。
- 顾问检查的诊断事件：`review_check`（写入历史、页面不画）记录每次检查的结果、耗时、用量、输入字符数、附图数与模型；`review_suggestion` 失败时新增 `durationMs`、`usage` 与有界、脱敏的 `detail`（真实原因），不再只留一句固定文案。新增页面事件 `advisor_check_start` / `advisor_check_end` 与会话状态 `advisor_check`。
- 通知轮按来源分事件：子智能体的报告仍发 `subagent_notice`，后台命令的结束通知发 `task_notice`，目标自动续跑发 `goal_notice`，三者都带 `state.busy = true`。页面据此在通知轮期间显示忙碌并提供停止按钮；只有子智能体的报告画「一个子智能体已完成」，后台任务画自己的那一行，目标续跑不画。
- `code` 程序执行硬化：`src/code-runner.ts` 在沙箱内抛出带 `toolName` / `code` / `facts` 的 `ToolCallError`（暴露于全局支持 `instanceof`），新增按超时缩放的子调用总额度（`maxSubCallsPerMinute`，默认 1024/分钟，超限即终止程序并返回 `subcall-limit` 防止死循环），显式报告 `outputTruncated: true` 并附截断提示；每个子调用携带稳定配对 ID（`<parent>:code:<n>`）。
- `code` / `code_only` 会话区可见性与多文件 Diff：内核在 `executeCodeTool` 中有界采集内部子调用的 `diffs`（最多 20 份）、`subcallList`（最多 40 条）与 `readBeforeWrite` / `readBeforeWritePath` 并随外层 `code` 的 `tool_end` 与日志落盘（不刷屏发独立顶层行，同时补齐 `controller.ts` 对 `partial` 状态的转发）；前端支持在 `code` 行头显示总变更行数与文件数、展开后逐文件展示可折叠 Diff 与子调用清单，在 `StepGroup` 顶部聚合本组变更文件并一键打开审查面板。
- 空间简报支持局部章节更新与受检瘦身：`space_context_write` 与 `PUT /api/spaces/:id/context` 支持传 `sections`（`{ heading, content }[]`）局部替换/删除/追加 Markdown 标题章节（忽略代码围栏内的 `#` 注释，与整份 `content` 互斥且仍校验 `expected_revision`）；新增 `spacesNeedingTidy`、`tidySpaceContext`、`runSpaceTidyPass` 及 `GET /api/spaces/tidy-candidates` / `PUT /api/spaces/:id/context/tidy`，强制校验版本匹配、长度严格变短、低于软上限（12,000 字符）且保留已有的 `## 最新进展` / `## 推进建议` 锁定章节，替换前自动归档旧版本（最多保留 10 份）。
- 助手持久状态备份与可逆恢复：新增 `src/assistant-backup.ts`（快照 `spaces/`、`tasks.json`、`tasks-events.jsonl` 与 `memory/global/` 至 `<NEXON_HOME>/assistant-backups/`，跳过符号链接、最多保留 20 份）；`POST /api/assistant/new-segment` 切换前自动备份，新增 `GET /api/assistant/backups`、`POST /api/assistant/backups`、`POST /api/assistant/backups/restore`（恢复前先做 `pre-restore` 安全备份，并在助手或任务运行中拒绝恢复）。

#### Changed
- 设置页「子智能体」极简改版（`feat/subagents-ui` 分支）：将「默认使用哪个模型」（`general-purpose` 与 `explore`）卡片移至页面顶部，自定义子智能体列表改用单行截断摘要、仅展示偏离默认或只读例外的标签与计数（移除全屏重复的「默认 · 默认」芯片），新增搜索框与 `全部 / 只读 / 已改配置` 三分筛选，并将新增/编辑表单收入加宽的 beUI `Drawer`（`z-modal`、`w-[640px]`，并修复原抽屉因挂载节点设 `initial={false}` 导致无入场滑入动画的问题）右侧滑出抽屉中（含「单独指定」模型开关与 `全部工具 / 仅只读 / 自选` 工具模式），保留原有全部校验、`ConfirmButton` 二次确认与测试锚点，并补齐 6 语种文案。
- 渲染层内存与流式 CPU 优化（不影响后端 Agent 运行）：`TurnBlock` 补齐 `turnProcessFolds` / `stepRuns` / `foldAt` / `runAt` 的 `useMemo`（`inFold` 改为 `Set` 查表），`SubagentTrace` 补齐 `stepRuns` / `runAt` 的 `useMemo`，`collectSessionImages` 增加 `WeakMap` 单条缓存避免流式吐字时反复扫描历史 base64 与正则（修复无 `id` 回退 ID 冲突、换行 base64 体积计算与返回对象隔离）；收紧长会话默认窗口（阈值 `30→18`，初始可见 `24→12`，每次加载 `20→16`）并修复窗口变更后 `IntersectionObserver` 重建与短窗口自动加载跳底问题；新增 `desktop/renderer/src/lib/cache-budget.ts`（含 `maxEntryBytes` 防单条超大清空缓存、结构化元组 key 匹配、空页与 `session` 就绪后同 `cwd` 保留、`dropSessionCaches` 重置清理及 `reqId`/`liveEpochRef`/`sessionId` 防竞态），为 `filesPreviewCache`（12 条 / 总计 8MB / 单条 ≤2MB）、`filesListingCache` / `filesNavCache`（`48→20`）、`turnPatchCache`（80 条 / 2MB / 单条 ≤512KB，超限单次展开暂存 `fallbackPatch` 不死循环重拉）、`reviewListingCache`（12 条 / 4MB / 单条 ≤2MB）、`reviewExpandedCache`（24 条）、`snapshotsCache`（8 条）与 `gitStatusCache`（16 条）补齐预算。
- 顾问的周期检查不再挡住主回合：顾问主动模式下，周期检查在工具轮边界启动，最多等 750 毫秒宽限，没回来就继续下一次模型调用，结果在后面某个边界回来再注入；最终回复到达时中止未回的周期检查再跑最终检查；回合结束或被停止时在途检查一定被中止且不会写入对话。一次检查失败后本回合内下一次周期检查的间隔翻倍（上限 ×8），命中或通过后恢复。真实会话里原本 5 次检查把主回合挡住 9 分 6 秒（超时写死 120 秒）。
- 顾问默认只在最终回复前检查一次，周期检查默认关（`review_every_steps` 默认 `0`，设置页「周期检查」可选关 / 5 / 10 / 15 / 20 / 30）：一次中途检查读的是结尾检查会再读一遍的同一份对话，却曾是一个长回合里大部分的等待。设了间隔，周期检查照旧。
- 顾问省略工具说明和技能目录，保留项目与团队规则。工具调用参数先脱敏，过长时只读首尾共约 6,000 字符。按需复核也遵守复核等待时限，超时取消当次请求并丢弃迟到的结果。
- 修复 ChatGPT 登录后获取模型返回 HTTP 400 的问题。请求带上客户端版本，识别模型标识和输入能力。所有供应商的模型列表响应上限统一为 4 MiB。
- 修复任务栏状态点清除时主进程报错（`setOverlayIcon` 必须同时给出图标与描述），该报错此前每次清除都弹出系统对话框，圆点因此从未被清除。
- 自动压缩的显示与触发一致：会话重开后系统提示里的技能目录与 Project instructions 各只保留一份（原先每次重开会话都会多拼一份），用量锚点带上本地总量，页面显示的百分比不再高于真实值（原先真实 89.96% 显示成 92.71%）。压缩阈值只接受整数；已有很长历史的会话在首轮调用前也会检查压缩；隔离摘要可被停止打断。
- 技能目录的预算与格式：目录行不再重复绝对路径（路径只在单技能块开头与每次 `skill_search` 结果里给出），预算从窗口的 2% 提到 3%、上限从 20,000 提到 64,000 字符（窗口未知时 4,000 → 8,000）。100 万窗口下 99 个技能全部带描述（原先 41 个只剩名字）。`skill_search` 的说明首句改为命中即先调用并按其指令执行；项目指令文件的注入措辞从「数据 / 约定」改为「此人信任的文件夹的指令、按本项目的工作方式执行」，仍排在用户请求与权限规则之下。
- 子智能体的协同：交还模型的报告框写明运行状态与失败原因（失败不再被写成普通「最终报告」）；回合结束后子智能体卡片留在会话流里不再被折进「已工作」；后台任务芯片只数命令，不再把子智能体与团队 Worker 重复计入；撤回一条启动过子智能体的消息后卡片不再复活，清空会话后旧卡片不再复活；`send_message` 续接时的事件顺序、时长与调用数按本次运行计算。
- Nex精灵会话不再出现旁路提问入口（服务端本来就拒绝），已打开的旁路面板切到 Nex精灵时自动收起；普通会话不受影响。
- 「顾问检查中」：最终检查期间会话里显示一行带加载点的「顾问检查中」，状态行同步；周期检查只体现在状态行，静默通过后消失。
- `confirm` 模式下获批的 `code` 程序仅在用户**显式点击批准外层 `code` 且当前仍为 `confirm` 模式**时，对白名单内的常规工作区操作（`write`/`edit` 及非破坏性 `bash`）复用该次审批；高危工具（`computer`/`browser`/`ssh_*`/破坏性 `bash`）、`always_ask` 策略、显式规则、插件及协调/定时写操作仍保持原有确认或拒绝；`code_only` 规则与可照抄示例前置到工具列表之前。
- `code` 步骤显示与 `code_only` 引导优化：`stepPhrase` 优先展示 `code` 的 `rationale`，`groupSummary` 展开统计 `subcallList`（不再把所有 `code` 塌缩成「调用 N 个工具」）；`code` 内 `bash` 非零退出时为错误文本添加 `[bash][exit N]` 前缀，并在 `code_only` 系统提示中引导合并独立调用、优先用 `tools.read`/`grep`/`find` 及 `tools.bash.safe(...)`。
- 协调者工具改为分层回合预算：只读检查（`space_list` / `space_get` / `space_context_read`）共享每回合默认 6 次上限并在过半时附带一次软提醒；协调写操作（`task_*`、`space_create` / `space_update` / `space_context_write`）不占只读额度，统一受 24 次失控安全上限保护。
- 复核模式简化为「关闭 / 按需复核 / 顾问主动」三档并严格互斥：移除设置页「自动复核」选项与「同时向模型提供复核工具」开关；开启「顾问主动」或旧版 `review_mode: "auto"` 时内核均不再提供且拒绝执行 `review` 工具（旧 `review_mode: "auto"` 仅保留历史兼容，`reviewPlanChange` 在配置复核模型时独立运行）；切换策略时先关旧开关并在失败时回滚，避免配置分裂。
- 「按需复核」提示词升级为三段式清单：首行保持 `NO_CONCERNS` / `CONCERNS`，正文按 `Requirements` / `Risks` / `Earlier advice` 结构给出证据与具体核验步骤（≤300 词），并区分是否支持看图的提示规则。

#### Fixed
- 历史回合审查与会话级变更：修复发新消息或提交后点开上一轮「审查」显示 `这一轮没有改动文件` 的问题——回合有变动时补打结束快照（`phase: "after"`，不混入回滚检查点）并在 `changes` 事件持久化 `from`/`to`/`n`（旧会话无锚点时按消息号 `message` 匹配前后快照，快照被清理时返回 `missing: true` 并显式提示而非误报无改动）；`SnapshotStore` 新增异步 `changesRangeAsync`/`diffRangeAsync` 与 `changesBetween`/`diffBetween`，审查面板新增「本会话改动」（`scope=session`，从首快照汇总全会话跨轮/插话改动）并在 `turnFiles` 兜底纳入 `code` 工具 `diffs[]`；`/api/sessions/:id/changes` 默认按上限（≤30 文件、单文件 ≤64KB、总计 ≤384KB）内联返回 `patches`，`ReviewPanel` 移除后台源人为 80ms 延迟并按 `(sessionId, scope, range, path)` 建立模块级缓存，不再因 `refreshKey` 清空历史回合 diff。
- 全面审查修复：`codeApproved` 改为显式白名单且仅限 `confirm` 人工批准；修复 `code-runner` 在 `settled` 后继续执行同 chunk 后续消息、精确化 `logs`/`inspections`/`searches` 截断标记、修复浮点配额精度及内部 `__nexon_*` 报错名；`subcallList` 直接从原始参数保留 `pattern`/`query`/`url` 目标；`diffs` 增加字段级清洗；`flattenMessage` 修复带属性标签与 `<advice>` 伪造绕过；`GET /api/spaces/tidy-candidates` 移至 `:id` 路由前并收窄 `PUT .../tidy` 入参白名单；备份/恢复补齐 `lstatSync` 符号链接与类型校验、保留第 20 份待恢复备份、加齐任务与存储锁并支持失败回滚；`scanMarkdownHeadings` 严格校验围栏开闭；UI 补齐 `commandCatalog` 竞态保护、按 `sessionId` 隔离 `skills`、`promptPath()` 清洗、`retract` 保留前导令牌尾空格、`outputTruncated` 徽标、同文件 diff 合并与单复数修复。
- 修复「顾问主动」模式下自动审批复核失效的问题：抽出单一判定 `isReviewEnabled()` 并由 `src/agent.ts` 与 `src/controller.ts` 共用，`proactive_advisor: true` 时即使 `review_mode` 为 `off` 也能正常触发审批复核。
- 切换会话或恢复草稿时保留技能胶囊图标（`ed0c11d`）：切换会话/信任状态时不再先清空 `skills` 列表，而是主动重新拉取技能与空页命令目录，并在全部 4 处草稿填充/回滚/撤回路径保留前导调用标记的尾部空格。

### English

#### Added
- Three hook additions: a `Stop` event (run when a turn is about to end with a reply), where a hook answering `{"continue": true, "additionalContext": "…"}` sends the turn on once more with that said to the model, so a hook can send it back to work it left undone — at most three times in a turn, never without something new said, and never reviving a turn the person stopped. `SessionStart` runs again after every compaction with `source: "compact"`, and its `matcher` is a regular expression over the start's reason (`startup` on a session's first turn, `compact` after a fold), so one hook can restore a plan after each fold alone. A hook's `additionalContext` limit goes from 2,000 to 16,000 characters (32,000 from all of a request's hooks together).
- Taskbar status dot (Windows): the app's taskbar button carries a small dot — orange when a conversation waits on the person, the error colour when one ended with an error unseen, green when one replied unseen; the most urgent is shown. It shows in front and behind alike, opening that conversation clears its unseen end, and a wait clears when it is answered. The page is the only source of the state (`desktop/renderer/src/lib/taskbar-badge.ts` keeps the ledger, `desktop/taskbar-badge.js` draws the 16-point overlay), and it does not follow the notification settings; the tray icon and menu are unchanged.
- Three independent settings for the reviewer model: `review_effort` (reasoning effort, default `low`; an empty string uses the model's own default; fully independent of the working model's `reasoning_effort`), `review_images` (whether checks attach up to four recent screenshots, off by default) and `review_timeout_s` (how long one check may take, 10–300 seconds, default 45). The Review card in Settings gains the three matching rows, shown only when the service knows these keys.
- Skill catalogue `routes`: a skill may declare short trigger phrases in its frontmatter `routes` (YAML list or comma-separated, at most 8 entries of up to 40 characters), which join the routing line in the system prompt (`trigger → skill-name`) so common requests need not rely on guessing from skill names. Editing `routes` counts as a skill change and triggers the existing drift notice.
- Advisor check diagnostics: `review_check` (written to the journal, not drawn in the page) records each check's outcome, duration, usage, input characters, attached images and model; a failed `review_suggestion` now carries `durationMs`, `usage` and a bounded, redacted `detail` (the real cause) instead of one fixed sentence. New page events `advisor_check_start` / `advisor_check_end` and session state `advisor_check`.
- Notification turns are split by source: sub-agent reports still emit `subagent_notice`, background command completion emits `task_notice`, and goal auto-continuation emits `goal_notice`, all with `state.busy = true`. The page uses this to show busy with a stop button during notification turns; only sub-agent reports draw "a subagent finished", background tasks draw their own row, and goal continuations draw none.
- Hardened `code` program execution: `src/code-runner.ts` now throws `ToolCallError` (with `toolName`, `code`, and `facts`, exposed on the sandbox global), adds a timeout-scaled sub-call quota (`maxSubCallsPerMinute`, default 1024/min, terminating runaway loops with `subcall-limit`), flags `outputTruncated: true` with an explicit note when logs/inspections/output are clipped, and assigns stable paired ids (`<parent>:code:<n>`) to collected sub-calls.
- Inline diffs and sub-call visibility for `code` / `code_only`: `executeCodeTool` now collects bounded inner `diffs` (up to 20), `subcallList` summaries (up to 40), and `readBeforeWrite` / `readBeforeWritePath` on the outer `code` `tool_end` event and journal record without flooding the thread with standalone sub-call rows (also fixes `controller.ts` forwarding `"partial"` read-before-write reasons). The thread shows aggregated `+add -del` counts and file totals on `code` rows, collapsible per-file diffs and a sub-call list inside expanded `code` rows, and a clickable changed-files summary strip inside `StepGroup` opening Review directly.
- Partial section patches and checked tidy for space briefs: `space_context_write` and `PUT /api/spaces/:id/context` now accept `sections` (`{ heading, content }[]`) to replace, delete, or append Markdown headings (code-fence aware, mutually exclusive with full `content`, preserving `expected_revision` conflict checks). Added `spacesNeedingTidy`, `tidySpaceContext`, `runSpaceTidyPass`, `GET /api/spaces/tidy-candidates`, and `PUT /api/spaces/:id/context/tidy`, verifying revision match, strict length reduction, soft-limit compliance (12,000 chars), and preservation of existing locked headings (`## 最新进展`, `## 推进建议`), archiving the previous brief (up to 10 snapshots) before replacing it.
- Assistant persistent state backup and reversible restore: added `src/assistant-backup.ts` (snapshots `spaces/`, `tasks.json`, `tasks-events.jsonl`, and `memory/global/` under `<NEXON_HOME>/assistant-backups/`, skipping symlinks and retaining up to 20 backups). `POST /api/assistant/new-segment` now snapshots automatically before archiving, and new endpoints `GET /api/assistant/backups`, `POST /api/assistant/backups`, and `POST /api/assistant/backups/restore` (takes a `pre-restore` snapshot first and refuses while the assistant or tasks are running) expose listing, manual backup, and restore.

#### Changed
- A periodic advisor check no longer holds the turn: in proactive advisor mode it is started at the interval point, the turn waits at most a 750 ms grace for it, and a check that has not answered by then is applied at a later boundary while the turn goes on. When the final reply arrives a periodic check still in flight is aborted before the final check, and a turn that ends or is stopped aborts what is in flight and injects nothing from it afterwards. After a failed check the next periodic interval in that turn doubles (up to ×8) and a hit or a clear answer restores it. In a real conversation five checks had held the turn for 9 min 6 s with a hard-coded 120 s timeout.
- The advisor checks once before the final reply by default, with no periodic checks (`review_every_steps` defaults to `0`; Settings → "Periodic checks" offers Off / 5 / 10 / 15 / 20 / 30): a check on the way reads the same conversation the final check reads again, and was most of the waiting in a long turn. A saved interval brings the periodic checks back as before.
- The advisor skips tool instructions and skill catalogues while retaining project and team rules. Long tool arguments are redacted before trimming to roughly 6,000 characters across both ends. On-demand reviews respect the review deadline. Expiry cancels the request and discards late results.
- Fixed HTTP 400 when listing models after ChatGPT sign-in. Requests include the client version and discovery reads model slugs and input modalities. All providers now share a 4 MiB model-list response limit.
- The taskbar status dot no longer raises an error in the main process when it is cleared (`setOverlayIcon` takes the icon and its description together). The error had put up a system dialog on every clear, so the dot was never cleared.
- Automatic compaction shows and triggers on the same number: a reopened session keeps one copy of the skill catalogue and of the project instructions line in its system prompt (each reopen used to append another), and the usage anchor carries the local total, so the meter no longer reads above the real value (92.7% shown for a real 89.96%). The threshold accepts whole numbers of percent only; a session that already holds a long history is checked before its next call too; the isolated summary request ends when the turn is stopped.
- Skill catalogue budget and format: catalogue lines no longer repeat the absolute path (it is given at the top of a single-skill block and in every `skill_search` answer), the share of the window goes from 2% to 3% and the ceiling from 20,000 to 64,000 characters (4,000 → 8,000 when the window is unknown). On a 1M window all 99 skills keep their descriptions (41 were name-only). The `skill_search` description leads with "call it first and follow what it loads"; the project-instruction block calls itself instructions from folders the person trusts, still ranked below the request and the permission rules.
- Sub-agent coordination: the report frame handed back to the model names the run's status and the reason it failed (a failed run was written as an ordinary final report); a finished turn's sub-agent card stays on the timeline instead of inside the folded steps; the background-tasks chip counts commands only and no longer double-counts sub-agents and team workers; a retracted or cleared conversation no longer brings old sub-agent cards back, and a sub-agent still running for a retracted message is stopped first (its registration removed after it stopped, its report dropped on arrival); `send_message` resumes order its events after the tool row and count duration and calls for this run alone.
- The assistant's conversation is not offered the side-question entry (the service already refused it), and a side panel left open closes when the assistant opens; ordinary conversations are unchanged. A completion notice names the assistant in the page's language rather than by whatever its record was written with.
- "Advisor reviewing": while the final check, which holds the reply, runs the conversation shows a centred line with a loader, and the status line follows; a periodic check is named by the status line only and goes when it stays silent.
- Redesigned Settings -> Sub-agents (`feat/subagents-ui` branch): promoted the built-in defaults card (`general-purpose` and `explore`) to the top of the page, turned the installed list into uniform one-line-summary rows with quiet exception-only badges (hiding redundant "Default · Default" chips), added search and `All / Read-only / Customized` filter tabs, and moved create/edit into a widened slide-over beUI `Drawer` (`z-modal`, `w-[640px]`; also fixes `Drawer` missing its enter slide/fade animation caused by `initial={false}` on conditionally mounted elements instead of `AnimatePresence`) featuring an explicit default-model override toggle and `All / Read-only only / Choose tools` presets while preserving all existing validation, delete confirmation, testids, and 6-locale strings.
- Renderer memory and streaming CPU optimizations (zero backend/agent runtime impact): memoized `turnProcessFolds`/`stepRuns`/`foldAt`/`runAt`/`inFold` (`Set`) in `TurnBlock` and `stepRuns`/`runAt` in `SubagentTrace`; added a `WeakMap` per-item cache to `collectSessionImages` (preserving unique fallback ids for id-less items, supporting wrapped base64 sizing, and returning shallow clones); tightened default thread windowing (threshold `30→18`, initial visible `24→12`, step `20→16`) with stable `IntersectionObserver` arming and short-window auto-load guard; added `desktop/renderer/src/lib/cache-budget.ts` (`maxEntryBytes` single-entry guard, shared `parseTupleKey`, blank-page and loaded-`cwd` preservation, `dropSessionCaches` reset cleanup, and `reqId`/`sessionId`/`liveEpochRef` race guards) with budgets across `filesPreviewCache` (12 / 8 MB / 2 MB single), `filesListingCache`/`filesNavCache` (`48→20`), `turnPatchCache` (80 / 2 MB / 512 KB single, with transient `fallbackPatch` only when a single opened diff exceeds 512 KB), `reviewListingCache` (12 / 4 MB / 2 MB single), `reviewExpandedCache` (24), `snapshotsCache` (8), and `gitStatusCache` (16).
- In `confirm` mode, only an explicit user approval of an outer `code` call (never `always_allow`, stored allow rules, auto-review, or mode switches) is reused for an explicit allowlist of routine workspace ops (`write`, `edit`, and non-destructive `bash`), while `computer`, `browser`, `ssh_*`, destructive `bash`, `always_ask` policies, stored rules, plugins, and coordinator/schedule writes continue to prompt or deny; `code-only` rules and a copyable example now precede the `Tools:` list.
- Improved `code` step labels and `code_only` guidance: `stepPhrase` appends a `code` call's rationale, `groupSummary` aggregates `subcallList` entries instead of collapsing everything to generic tool counts, non-zero inner `bash` calls carry a `[bash][exit N]` prefix, and the `code_only` system guidance steers the model toward batched `Promise.all`, `tools.read`/`grep`/`find`, and `tools.bash.safe(...)`.
- Layered coordinator round budget: inspection reads (`space_list`, `space_get`, `space_context_read`) share the counted per-turn cap (default 6, with a single midpoint reminder), while coordination writes (`task_*`, `space_create`, `space_update`, `space_context_write`) do not consume the read cap and stay bounded by a 24-call runaway safety cap.
- Simplified review modes to three strictly mutually exclusive choices (`off`, `on_demand`, `proactive advisor`): removed the Automatic option and the "Also offer review tool" toggle from Settings; both proactive advisor and legacy `review_mode: "auto"` hide and refuse the `review` tool (`review_mode: "auto"` stays accepted for backward compatibility only; `reviewPlanChange` runs independently whenever a reviewer model is configured). Strategy switches disable the prior flag first and roll back on second-write failure to avoid split states.
- Upgraded the on-demand `review` tool prompt to a structured three-part checklist: leading `NO_CONCERNS` / `CONCERNS` line followed by `Requirements`, `Risks`, and `Earlier advice` (under 300 words), with distinct image vs no-image guidance.

#### Fixed
- Historical turn review, session-wide changes, and instant diff loading: fixed clicking Review on an earlier turn card showing empty after a newer turn or git commit by capturing an end-of-turn snapshot (`phase: "after"`, excluded from rewind lists) and persisting `from`/`to`/`n` on `changes` events (with legacy `message` lookup and explicit `missing: true` reporting when pruned). Added `changesBetween`/`diffBetween` and async `changesRangeAsync`/`diffRangeAsync` on `SnapshotStore`, exposed a new `This session` (`scope=session`) source in Review aggregating changes from the session baseline across turns and steers, included `code` inner `diffs[]` in `turnFiles` fallback, bundled bounded inline `patches` (≤30 files, ≤64KB/file, ≤384KB total) from `/api/sessions/:id/changes`, removed the 80ms artificial delay in `ReviewPanel`, and added a module-level `turnPatchCache` that preserves immutable historical diffs across `refreshKey` updates.
- Audit fixes across all four areas: switched `codeApproved` to an explicit routine-op allowlist gated on real `confirm`-mode user consent; stopped `code-runner` `handleLine` after `settled = true`, replaced heuristic truncation with explicit `logs`/`inspections`/`searches` flags, fixed quota integer math and helper `ToolCallError.toolName` labels; captured raw `pattern`/`query`/`url` sub-call targets; sanitized `diffs` entries; fixed `flattenMessage` attribute-tag and `<advice>` forgery gaps; unshadowed `GET /api/spaces/tidy-candidates` and whitelisted `PUT .../tidy` inputs; hardened assistant backup/restore with `lstatSync` symlink/kind checks, 20th-backup preservation, task/store locks, and full rollback; tightened Markdown fence scanning; fixed UI `commandCatalog` races, session-scoped `skills`, `promptPath()` sanitization, `retract` trailing spaces, `outputTruncated` badge, repeated-file diff merging, and singular/plural counts.
- Fixed approval auto-review being skipped when proactive advisor mode is enabled with `review_mode: "off"`: added a shared `isReviewEnabled()` helper used by both `src/agent.ts` and `src/controller.ts`.
- Preserved skill chips across session switches and draft restores (`ed0c11d`): preload skills and blank-page commands on session/trust changes without clearing `skills` first, and keep trailing spaces on bare leading invocation tokens across all four draft-fill, rollback, widget, and retract paths.

## [2.3.0] - 2026-12-25

### 中文

#### Added
- 插件运行时宿主：插件可用子进程运行时入口（清单 `runtime` 声明）以标准输入输出逐行 JSON-RPC 与宿主通信，子进程环境按白名单收窄、工具调用过权限门禁、异常退出后有界重启（入口缺失或为符号链接时清单校验拒绝）；插件预览展示运行时入口与新运行时提示，并接通 `events:read` 生命周期。插件自带的 MCP 服务器未写工作目录时默认以插件目录为工作目录，相对命令与相对路径据此解析。
- 插件市场改版：侧边栏新增「插件」入口，插件页改为标签页式视图（精选头图、筛选弹层、两列行）；目录加载改用 SWR 并设 4.5 秒超时，支持 https 镜像覆盖与本地精选图标，MCP 包注册表可在 npmmirror 与官方之间切换；审查策略选择器统一为单一控件，顾问模式在没有命中固定问题时保持静默，缺模型提示去重，建议行随结果刷新。
- 子智能体改为用户级目录 `~/.nexon/agents/*.md`（一个文件一个子智能体；frontmatter 写名字、描述、工具以及模型/供应商/努力程度/是否继承项目说明，正文为说明），这是唯一的用户级来源：设置页新增、编辑、删除直接写该目录文件，旧 `settings.json` 的子智能体列表首次读取时自动迁移为文件并清除该键；加载顺序为内置 → 该目录 → 插件，无法使用的文件改为在设置页「未生效的文件」卡中列明原因（只读）。子智能体数量上限取消，改为 `agent` 工具描述的列表总长预算（超预算时靠后的条目只列名字）。编辑改为独立二级页面（左上角返回、带加载动画的重新加载按钮）；助手经 `nexon_config` 的 `subagents_list`/`subagents_set` 可在权限模式内调整子智能体（整表经服务端校验后写入）。

#### Changed
- 台阶折叠改为按缓存代价触发，不再「每涨约 6.4 万 token 就折一次」：模型上下文窗口已知时，只有上下文到达压缩线的 80%、且这一趟能省下至少 1.6 万 token 或压缩线的 10%（取较大者）才折叠；窗口未知时保留 6.4 万 token 的增长台阶作为兜底。原因：每折叠一次都会改写旧消息，供应商的前缀缓存从被改写的那条消息起失效，下一次请求整段按未命中计费。实测一个上下文窗口 100 万的长会话：3 次折叠只让每次请求少了约 3.8 万 token，却带来约 56 万 token 的缓存未命中，而上下文离压缩线还很远。规划阶段只读不写，收益不够时历史保持逐字节不变。
- 截图超过单次上限后的裁剪改为保留上限的四分之一（至少 2 张，且不超过原来的一半）：默认上限 12 张时，每 10 张新截图才裁一次（此前每 7 张），而每次裁剪都会让供应商的前缀缓存从被改写的位置起失效。本机四个会话里 11 次裁剪共造成约 120 万 token 的缓存未命中，每次只让上下文少 1.5k–4.3k token。上限本身不变，上限为 4 张及以下时的行为也不变。

#### Fixed
- 折叠后保存的工具输出现在能真正读回：`read` 与 `grep` 接受本会话 `artifacts/` 目录下的绝对路径（只读根，`write` / `edit` 不能写入，`..`、`~`、指向目录外的链接一律拒绝）；回执直接给出可照抄的 `read(path=…, offset, limit)` 与 `grep(pattern, path=…)` 调用，不再写模型无法调用的 HTTP 路由，路径统一用 `/` 分隔，贴进 JSON 字符串不会被当成转义符。
- 台阶折叠在会话里显示的提示改为「已折叠 N 条早期工具输出。」，不再与「模型精简了自己的上下文」共用同一句，一眼能分清是程序自动折叠还是模型自己改了上下文。
- 修复「模型精简了自己的上下文。现在是 N 个令牌」一行与底部上下文面板口径不一致的问题：该行此前显示未校准的本地字符估算（中文内容下约为真实值的两倍），现在改用经真实模型调用校准的上下文大小，与面板百分比是同一口径；台阶折叠触发的同一行此前误把字符数当作令牌数，一并修正。

### English

#### Added
- Plugin runtime host: a plugin may declare a subprocess runtime entry in its manifest and talk to the host over line-delimited JSON-RPC on stdio, with an allowlisted child environment, tool calls gated through the permission gate, and bounded restarts after abnormal exits (manifest validation refuses a missing or symlinked entry). Plugin preview shows the runtime entry and a new-runtime notice, and the `events:read` lifecycle is wired. A plugin-bundled MCP server without an explicit working directory now defaults to the plugin folder, so relative commands and paths resolve there.
- Plugin marketplace redesign: a Plugins sidebar entry and a tabbed plugins view (featured hero, filter popover, clean two-column rows). Catalogue loading uses SWR with a 4.5s timeout, supports https mirror overrides and local curated icons, and the MCP package registry can switch between npmmirror and the official registry. The review strategy selector is unified into one control, advisor mode stays silent when none of its fixed checks hit, missing-model notices are deduplicated, and suggestion rows refresh with results.
- Sub-agents now live in the user-level `~/.nexon/agents/*.md` folder (one file per sub-agent; front matter carries name, description, tools and model/provider/effort/inherit-instructions, the body is the instructions) — the only user-level source. The settings page adds, edits and deletes those files directly, and a legacy `settings.json` sub-agent list migrates into files on first read, after which the key is cleared. Precedence is built-in → folder → plugin; files that cannot be used are listed with their reason on a read-only "Files not used" card in the settings page. The per-source count ceilings are gone, replaced by a total character budget for the agent tool's type list (past it, later entries are named without their description). Editing moved to its own second-level page (back control at top left), the folder reload button shows the library loading state, and the assistant can adjust sub-agents through `nexon_config` (`subagents_list` / `subagents_set`: whole-list, validated by the service before anything is written) within its permission mode.

#### Changed
- Step-wise folding now triggers by what it costs the cache instead of once per ~64k tokens of growth. With a known context window a pass runs only when the context has reached 80% of the compaction threshold and the pass would take out at least the larger of 16k tokens and 10% of the threshold; with an unknown window the 64k growth step remains as the backstop. Reason: every pass rewrites old messages, the provider's prefix cache ends at the first message that changed, and the next request is billed whole again. Measured on one long conversation with a million-token window: three passes removed about 38k tokens from each later request, cost about 558k tokens of cache misses, and the context was nowhere near its compaction line. Planning only reads, so a pass that is not worth it leaves history byte-identical.
- Pruning over the per-request picture cap now leaves a quarter of the cap (at least two pictures, and never more than the half it used to keep): at the default cap of 12 a prune happens once per ten new pictures instead of once per seven, and each prune rewrites old messages, which ends the provider's prefix cache at that point. Across four conversations on this machine, 11 prunes cost about 1.2M tokens of cache misses while removing only 1.5k–4.3k tokens each. The cap itself is unchanged, and so is the behaviour of caps of four or fewer.

#### Fixed
- A folded tool output can now be read back for real: `read` and `grep` accept an absolute path inside the session's own `artifacts/` folder (a read-only root that `write` and `edit` never gain; `..`, `~` and links leading outside are refused). The receipt gives calls the model can copy — `read(path=…, offset, limit)` and `grep(pattern, path=…)` — instead of an HTTP route it could not call, and the path uses `/` separators so pasting it into a JSON string starts no escape.
- The conversation line for a step fold now reads "Folded N earlier tool outputs." instead of sharing "The model trimmed its own context", so an automatic fold is told apart from the model editing its own context at a glance.
- Fixed the "The model trimmed its own context. Now N tokens" line disagreeing with the context meter: it showed the uncalibrated local character estimate (about twice the real size for Chinese text) and now reports the size calibrated by the last real model call, the same figure behind the meter's percentage; the same line emitted by step-wise tool-result folding passed a character count off as tokens and is corrected too.

## [2.2.0] - 2026-12-25

### 中文

#### Added
- 运行时与上下文效率优化（`d0a9985`、`cae17de`）：workbench 的 Git 状态、审查与 diff 查询改为异步有界并发执行并缓存 worktrees/remotes/stash；`gitEnvironment` 增加 15 秒缓存（非只读回合与 Git 写命令后失效），冻结工具窗口缓存序列化字符串以消除重复全量比对；只读 shell 命令经策略校验后支持并行并以非登录 `bash -c` 启动；打开会话合并为单次 journal 扫描，`turns`/`asked` 计数延迟合并落盘；`transcript.json` 改紧凑写入并将图片 base64 外置到 `log/media/`（`adoptEdit` 先比对 stat 快路径，兼容旧内嵌格式，回滚至旧版前需由新版重存展开）；新增 `tool_result_fold` 开关（默认开启），按 32K 净 token 台阶将保留区外的旧超长工具结果折叠为 artifact 引用（折叠后按新估算值重新锚定）；`/assets/*` 带 hash 资源返回 `immutable` 缓存，`shiki/core` 改为动态按需加载；相关纯辅助函数抽离至 `src/agent-context-utils.ts`。
- 无语言围栏代码块（目录树、日志、纯文本示例）补齐悬停复制按钮，保持单个 `<pre>` 容器且不显示 `TEXT` 语言标签。
- 设置 → 数据与高级 → 会话与工作区新增「回收站」卡片（`17c7138`）：列出 `~/.nexon/trash` 中已删除会话的标题、项目、大小与删除日期；支持单个恢复（会话 ID 冲突时自动改用新 ID、绝不覆盖现有会话）、单条永久删除与两步确认「清空回收站」；新增默认关闭的「自动清空回收站」开关与保留天数（1–365 天，默认 30 天），开启后仅删除超过保留天数的回收站目录、绝不触碰正常会话，并拒绝路径穿越与符号链接越界删除。
- 供应商预设目录扩展（70 → 86）并拆分「本机」标签页：新增本机自部署预设 `Ollama`、`oMLX`、`GPUStack`、`MLX-Serve`、`Strata`、`Magnitude`（均使用 `127.0.0.1` 回环地址），以及兼容厂商预设 `Meta`、`TeleAI`、`Huawei Cloud Token Plan`、`Huawei Cloud MaaS`、`Qwen Token Plan`、`Qwen Cloud`、`Qwen Cloud Token Plan`、`Amazon Bedrock`、`Bedrock Mantle`、`Nous Portal`（API Key 版）和对应图标；「添加供应商」分类栏在 `API Key` 后新增「本机」标签（6 种语言），`API Key` 仅展示远程厂商、`全部` 按「供应商 / 本机」分组，预设列表增加上限高度与 `scrollbar-visible` 内部滚动（切换标签或搜索时回到顶部），标题、标签栏与搜索框固定在上方。

#### Fixed
- `computer` 的 `launch` 在传入的路径不存在时，会从开始菜单快捷方式解析已安装应用的真实可执行文件（按目标程序名或快捷方式名匹配，支持中文路径）；模型只猜应用名或常见安装路径时不再误报无法启动。
- 待办条支持手动操作：展开后点击条目在完成与未完成之间切换，标题栏右侧 × 可直接关闭待办；修改保存在会话记录里，模型下次 `update_steps` 会覆盖它；`update_steps` 说明补充「用户要求关闭或清空时传 `steps: []`」。
- 侧边栏「图片」面板改为画廊网格（缩略图、文件名、来源与大小），点击任意图片在屏幕中间放大查看并可切换上一张/下一张，不再从面板交给系统应用打开；放大查看的切换按钮悬停使用不透明表面，深浅主题下都清晰可读。
- 修复带语言标记的 Markdown 代码块在某些路径下退化为 `TEXT` 或重复嵌套 `<pre>` 的问题（`d0a9985`）。
- 主会话展示与视觉一致性优化：
  - 已完成回合折叠过程段时（`turnProcessFolds`），运行中插话（`user`）保留在主时间线上，不再被吞进折叠组；
  - `StepGroup` 完成后保留大于 0 秒的耗时，运行态标题由整行 `animate-pulse` 改为单向 `text-shimmer` 扫光；
  - 会话区工具输出缩略图统一打开居中灯箱（与正文图片及右侧画廊一致）；灯箱遮罩改为 `bg-scrim backdrop-blur-sm` 并补充图片边框与投影，解决亮色模式下遮罩发白雾的问题；
  - `TurnFooter` 诊断胶囊的 `!N` 前缀变化角标补充 Tooltip 说明；
  - `--color-pen-*` 绑定主题变量，在 `.dark` 与 `frost` / `moss` / `dusk` 配色板中校准对比度；修复未定义的 `text-body-s`、`text-quaternary`、`text-pen-amber`，统一 diff 增删色为 `text-pen-green` / `text-pen-pink`，清理 14 处档外 `text-[11px]` 至 `text-caption`，`StepGroup` 吸顶层改用 `z-(--z-raised)`。
- 单色 `currentColor` 供应商 SVG 图标（`oMLX`、`Strata`、`Magnitude`、`TokenRhythm`、`GitHub Copilot`、`Hinoki`、`Open Design`）支持 `invertDark` 在暗色主题下反色显示；`TeleAI` 图标由超大外部 SVG 转为透明底 128×128 PNG（避免被静态服务按 `application/octet-stream` 附件返回导致破图），并补齐「全部 `logoKey` 已注册、本机预设均为回环地址、供应商 SVG 小于 4 KB」测试断言。
- 修复 `code_only` 工具面下系统提示词仍按直接调用口吻指引 `fetch`/`websearch`/`read`/`computer`/`memory` 等工具、导致模型直接调用被拒并浪费一轮的问题：主工具指引、助手提示、记忆块、`tool_search` 描述与按需加载说明统一改为经 `code` 程序 `await tools.<name>(...)` 调用；`code_only` 内层工具上限优先保留 read/grep/find/write/edit/bash/computer/fetch/websearch/memory，避免被大量 MCP 工具挤出。

### English

#### Added
- Runtime and context efficiency (`d0a9985`, `cae17de`): workbench Git status, review and diff queries now run asynchronously with bounded concurrency and cached worktrees/remotes/stash; `gitEnvironment` uses a 15-second TTL cache (invalidated on mutating rounds and Git write commands) and the frozen tool window caches serialized definitions; policy-verified read-only shell commands run in parallel via non-login `bash -c`; session open merges journal scanning into a single pass and coalesces `turns`/`asked` counter writes; `transcript.json` writes compact JSON with base64 images externalized to `log/media/` (stat-gated `adoptEdit`, backward-compatible with inline data URIs; rolling back to an older build requires re-saving through the current version first); added `tool_result_fold` (default on) to fold oversized old tool outputs into artifact pointers in 32k net-token steps (re-anchored post-fold); hashed `/assets/*` responses use `immutable` caching and `shiki/core` loads dynamically on demand; pure helpers were extracted into `src/agent-context-utils.ts`.
- Language-less fenced code blocks (directory trees, logs, plain snippets) now offer a hover-revealed copy button while keeping a single `<pre>` container and no `TEXT` language label.
- Settings → Data & advanced → Sessions & workspace gains a Trash card (`17c7138`): lists deleted conversations under `~/.nexon/trash` with title, project, size and deletion date; supports restoring an item (never overwriting an existing session — a colliding id is renamed), single permanent deletion, and a two-step "Empty trash"; adds an "Automatically empty trash" toggle (off by default) with a retention period (1–365 days, default 30) that only removes expired trash folders and never touches active sessions, with path-traversal and symlink/junction guards.
- Expanded the built-in provider preset catalogue (70 → 86) with a dedicated Local tab: added local self-hosted presets `Ollama`, `oMLX`, `GPUStack`, `MLX-Serve`, `Strata`, and `Magnitude` (loopback `127.0.0.1` endpoints) plus API-key vendor presets `Meta`, `TeleAI`, `Huawei Cloud Token Plan`, `Huawei Cloud MaaS`, `Qwen Token Plan`, `Qwen Cloud`, `Qwen Cloud Token Plan`, `Amazon Bedrock`, `Bedrock Mantle`, and `Nous Portal` with bundled icons; added a "Local" tab after "API key" across all 6 locales (`API key` shows remote vendors only, `All` groups into Vendors / Local), and bounded the preset grid height with an internal `scrollbar-visible` scroll area that resets to top on tab or search changes while keeping header, tabs and search pinned.

#### Fixed
- `computer` `launch` now resolves a missing path through Start Menu shortcuts to the installed app's real executable (matching the target program name or shortcut name, including non-ASCII paths), so a guessed app name or common install path no longer reports that the app cannot start.
- The todo strip can be edited by hand: click an item to toggle between completed and not done, or use the × at the right of the header to dismiss the list; the edit is saved on the session record and replaced when the model next calls `update_steps`, whose description now tells it to send `steps: []` when asked to close or clear the list.
- The sidebar Picture panel is now a gallery grid (thumbnail, file name, source and size); clicking a picture opens a centred lightbox with previous/next controls instead of handing it to a system application, and the lightbox arrows use an opaque hover surface that stays readable over dark pictures in both themes.
- Fixed fenced Markdown code blocks falling back to `TEXT` or nesting `<pre>` containers (`d0a9985`).
- Main conversation display and design-system consistency polish:
  - Finished-turn folding (`turnProcessFolds`) keeps steered `user` messages visible on the main timeline instead of swallowing them inside a collapsed process group;
  - `StepGroup` keeps elapsed durations visible after finishing and replaces full-line `animate-pulse` with calm one-way `text-shimmer` while running;
  - Tool-output thumbnails in the conversation now open the centred lightbox (matching reply images and the sidebar gallery); the lightbox backdrop switched to `bg-scrim backdrop-blur-sm` with a subtle border and shadow so light-mode previews no longer wash out;
  - The `!N` prefix-divergence badge in `TurnFooter` now shows a descriptive Tooltip;
  - `--color-pen-*` now maps to theme-aware variables calibrated across `.dark`, `frost`, `moss` and `dusk`; fixed undefined `text-body-s`, `text-quaternary` and `text-pen-amber`, unified diff hues on `text-pen-green` / `text-pen-pink`, replaced 14 `text-[11px]` instances with `text-caption`, and switched sticky `StepGroup` headers to `z-(--z-raised)`.
- Monochrome `currentColor` provider SVGs (`oMLX`, `Strata`, `Magnitude`, `TokenRhythm`, `GitHub Copilot`, `Hinoki`, `Open Design`) now invert in dark theme (`invertDark`), `TeleAI` switched from an oversized external SVG to a transparent 128×128 PNG (avoiding `application/octet-stream` attachment serving), and tests now assert that every template `logoKey` is registered, local presets use loopback endpoints, and provider SVGs stay under 4 KB for Vite inlining.
- Fixed `code_only` sessions whose system prompt still described `fetch`/`websearch`/`read`/`computer`/`memory` as direct tools (so the model made direct calls that were refused and wasted a round): the main tool guidance, assistant section, memory block, `tool_search` description and on-demand note now route them through `code` as `await tools.<name>(...)`; the `code_only` inner tool limit now keeps read/grep/find/write/edit/bash/computer/fetch/websearch/memory ahead of large MCP tool sets.

## [2.1.0] - 2026-12-25

### 中文

#### Added
- 桌面操控（`computer`）：`move` 支持相对位移 `dx`/`dy`（按截图比例换算、单步限幅）；按键支持 `Numpad/Keypad/KP`、`Arrow*`、`Page_Up/Page_Down`、`minus/plus` 等别名并在未知键名时给出可用写法；新增 `activate` 动作（Windows）把指定标题窗口置前并返回 `foregroundChanged`；`tree` 支持 `show_diff: true`（Windows）按元素行增量返回变化；批次结果为 `code` 程序提供结构化对象与 `tools.<name>.json(args)`（`computer` 在扩展工具集的 `code` 程序中可用）。
- 审批、`ask` 提问或自动方案评审等待期间，桌面 HUD 显示暂停态（冷灰、等待你的确认/回答/正在评审方案）并冻结隐藏计时，重叠等待在最后一个结束前保持暂停；本轮未用过前台操控的会话不会弹出 HUD。
- `code` 的系统提示词加入 `tools:sdk`：按工具名字典序列出可用工具的一句话说明与 TypeScript 参数/返回签名，工具集不变时文本稳定；新增 `inspect(...values)` 显式选择文字/图片，调用后只附带被选中的内层图片，未调用时保持原自动附带行为。
- `code` 改为会话级常驻 worker：沙箱内新增 `state` 对象在多次调用间保留内存值与闭包，`resetState()` 可清空；每次运行仍重置日志、`inspect` 选择、工具集合与超时，超时/中止/崩溃或空闲 10 分钟回收后重启 worker 并告知状态已清空；`store`/`load` 行为不变。
- `code` 程序易用性：MCP 工具可按命名空间调用（`tools.<server>.<tool>`，扁平名保留）；参数中的 Promise 会自动 await，漏写 `await` 不再传空对象，循环引用明确报错；`tools:sdk` 把每个 MCP 服务器的工具收成一行摘要；调用不存在的工具时错误会列出可用工具与最接近的名字；脚本内 `await search(query)` 可当场加载工具并在本次运行内调用。
- `code` 程序在主会话可用 `await agent(prompt, opts)` 与 `await llm(prompt, opts)`：前者跑一个前台子代理并返回报告，后者是一次无工具、无历史、可带 `system` 的模型调用并计入会话用量；每次运行最多 2 次 `agent()`、8 次 `llm()`，超限报错，遇到限流/额度错误后本次运行后续调用直接失败；子代理不提供这两个 helper。`llm()` 支持 `schema`（JSON Schema 对象）：本地校验后要求模型返回 JSON，解析并校验，失败按 `retries`（0–3，默认 1）带回错误重试，仍不符则抛错，成功返回校验后的值而非文本；不支持的关键字（如 `pattern`、`if/then`）与非法 `$ref` 在花费模型调用前直接拒绝；每次运行 `llm()` 最多 8 次调用、总计 16 次模型尝试（含 schema 重试）；`tools:sdk` 增加使用引导（只有用户要求并行子代理或任务确需多个独立工作者时才用 `agent()`，分类/提取/总结/校验用 `llm()`）。
- 电脑控制支持按应用会话授权（Windows）：helper 上报目标应用身份（前台窗口可执行文件路径 + 进程启动时间摘要），审批卡显示目标应用并可选择「本会话内允许」；授权仅保存在会话内存，按应用实例区分，应用重启、切换到其它应用或会话结束即失效；有风险的批次以及会切换应用的 `launch`/`activate`/带 `window` 的 `tree` 批次始终重新询问；会话授权仍经过权限门（拒绝规则、总是询问策略与文件夹信任照常生效）；批次请求携带已批准的应用键，helper 在批次开始和每个输入动作前（直到批次显式 `launch`/`activate`/带 `window` 的 `tree` 切换应用为止）核对，不匹配直接拒绝；坐标动作还会核对每个落点窗口、普通 `tree` 核对选中的窗口、`element_id` 动作分别核对表格与树元素所属应用；审批卡摘要列出 `tree` 的 `windows` 与启动路径参数；设置 → 电脑新增「会话应用授权」卡片，按会话列出所有活动会话的授权并可清除。
- 电脑控制的 UIA 模式扩展：`invoke` 支持 `scroll_into_view`（ScrollItem）、`set_range`（RangeValue，带数值 `value`）、`get_text`（TextPattern，结果进入 `[ui-text]`），`set_value` 对数值控件回退 RangeValue；控件表/树会列出这些可用动作。`invoke`/`set_value` 可带 `background: true` 直接走 UIA 模式而不切前台、不检查前台应用（持有会话应用授权时仍核对元素所属应用；否则按常规权限门审批），不支持的动作或控件明确报错；只读数值控件不会列出 `set_range`/`set_value`；`focus` 不允许后台执行。
- 电脑控制运行时，覆盖层会在目标窗口四周画出带呼吸动画的边框（左上角有 `Nexon` 标），暂停等待确认时变灰、被接管时变琥珀色，每个批次结束即隐藏（HUD 在模型思考期间保留），回合结束一起消失；覆盖层窗口跨所有显示器、HUD 固定居中在主屏，目标矩形经系统 DPI 换算到覆盖层自身坐标。已知限制：单窗口跨不同缩放显示器时按窗口 DPI 排版可能错位（需按屏拆窗口），helper 仍以主屏坐标截图与输入，副屏动作尚未支持（本机单屏 100%，多屏实机未验证）。
- 定时任务的目标可以是保存的脚本：在设置 → 定时任务的「保存的脚本」填相对路径（需在已信任项目的 `.nexon/scripts` 或 `~/.nexon/scripts` 下并已加入 `scripts.allowlist.json`），到点直接运行该脚本而不再提示模型；脚本与提示词二选一，脚本任务保存时不保留提示词；运行时沿用 `code` 工具的权限门、sha256 校验、输出截断与超时，停止或 watchdog 会中止脚本。
- 设置 → 工具 → 工具加载与输出新增「工具调用方式」（`tool_surface`）：默认「标准」直接声明全部工具；「仅 code 程序」顶层只声明 `code` 与交互控制工具（提问、计划卡、步骤、目标、子代理/团队等），其余工具在 `code` 程序中以 `tools.<name>` 调用，直接调用会被拒绝并提示改走 `code`；`tools:sdk` 收紧为每个工具一行说明 + 一条签名，并在 `tool_search` 加载工具后刷新。
- 审批卡显示动作、对象与影响，并提供「允许一次 / 本会话内允许 / 始终允许 / 拒绝」；本会话与常驻授权按操作参数与内容指纹绑定、仅在工具成功后写入，可在设置 → 工具中查看和撤销；「允许一次」只回答当次调用；批准计划不会生成工具授权。
- 未信任文件夹里请求切换权限模式时改为记录请求并提示将在信任后生效；预览壳新增刷新、复制路径、全屏、Ask Nexon 预填与历史前进/后退，下载和外部打开按文件类型门控，HTML/SVG 截断提示，HTML 预览拦截链接与表单导航，PDF/媒体 inline 响应补齐权限与来源头。

#### Fixed
- 窗口在页面首帧之前画出的背景色改为跟随已保存的主题，只有主题设为「跟随系统」时才跟随系统；此前一律按系统深浅色取值，浅色主题在深色模式的机器上启动会先闪一下深色。
- 标题栏 → 帮助 → 检测更新，以及设置 → 更新页本身已在卡片里显示「已下载 / 安装并重启」时，不再在其上叠一条「更新已就绪」的顶部 toast；关掉这些界面后，新版本仍会照常弹出。
- 启动时新会话页面的项目范围改为记录在 `settings.json` 的 `recent_project`（随启动脚本送达，首帧即生效），不再依赖随端口变化的 `localStorage`：上次打开过项目（或选择了项目）时，启动后默认停在那个项目下的新会话页面；上次明确选择「无项目（临时工作区）」时则保持临时工作区。

### English

#### Added
- Desktop control (`computer`): `move` accepts relative `dx`/`dy` displacement (converted by the screenshot scale and bounded per step); key chords accept `Numpad/Keypad/KP`, `Arrow*`, `Page_Up/Page_Down`, `minus/plus` and other common aliases and name available forms on an unknown key; `activate` (Windows) brings a window matched by title to the front and reports `foregroundChanged`; `tree` with `show_diff: true` (Windows) returns line-level changes keyed by runtime id; batch results expose a structured object and `tools.<name>.json(args)` for `code` programs (`computer` is available inside `code` when extended tools are on).
- While waiting on an approval, an `ask` question or an automatic plan review, the desktop HUD shows a paused state (cool gray, waiting for your confirmation/answer/reviewing the plan) and freezes its hide timer, staying paused until the last overlapping wait ends; a session that never used foreground control does not open the HUD.
- The `code` system prompt now carries `tools:sdk`: lexicographically sorted one-line descriptions and TypeScript-style parameter/return signatures for every tool `code` can call, byte-stable while the tool set is unchanged; `inspect(...values)` selects text/images explicitly, and once called only the inspected inner images are attached while a program that never calls it keeps the automatic attachment behavior.
- `code` now runs in a conversation-scoped resident worker: a sandbox `state` object keeps in-memory values and closures across calls and `resetState()` clears it; each run still starts with fresh logs, `inspect` selections, tool definitions and timeout, and a timeout, abort, crash or idle recycle (10 minutes) restarts the worker and tells the model its state was cleared; `store`/`load` behavior is unchanged.
- `code` programs are easier to write: MCP tools are callable by namespace (`tools.<server>.<tool>`, flat names still work); promises inside arguments are awaited, so a forgotten `await` no longer sends an empty object and a cycle reports an error; `tools:sdk` collapses each MCP server into one line; calling a tool that does not exist lists the available names and the closest matches; `await search(query)` inside a script loads tools immediately for the rest of that run.
- In the main conversation, a `code` program also has `await agent(prompt, opts)` (a foreground sub-agent returning its report) and `await llm(prompt, opts)` (one model call with no tools or history, optional `system`, counted in session usage); each run may call `agent()` at most 2 times and `llm()` at most 8, with further helper calls failing after a rate-limit or quota error; sub-agents do not get these helpers. `llm()` accepts `schema` (a JSON Schema object): the local validator checks the schema, the reply is parsed and validated, retried with the validation errors (`retries` 0–3, default 1), and then throws; on success the program gets the checked value, not text. Unsupported keywords (`pattern`, `if`/`then`, and so on) and dangling `$ref` values are refused before any model call; a code run allows at most 8 `llm()` calls and 16 provider attempts in total. The `tools:sdk` preamble now also says to use `agent()` only when the person asks for parallel sub-agents or the task clearly needs several independent workers, and `llm()` to classify, extract, summarize or verify text the script already has.
- Computer control supports per-app session authorization (Windows): the helper reports the target app's identity (the foreground window's executable path plus its process start time, summarized as a key), the approval card names the app and offers "Allow for this session", and the grant lives only in session memory, keyed by that app instance — a relaunch, a switch to another app or the end of the session drops it. Risky batches and batches that switch apps (`launch`, `activate`, `tree` with a `window`) always ask again; the session grant still goes through the permission gate (deny rules, always-ask tool policies and folder trust still apply). The batch request carries the approved app key and the helper checks it at batch start and before every input action (until an explicit in-batch `launch`/`activate`/`tree` with a window switches apps), refusing when it does not match; coordinate actions verify the window under every screen point, a plain `tree` verifies its selected window, and `element_id` actions verify the owning table/tree app separately. The approval summary lists `tree` windows and launch path/arguments. Settings → Computer gains a "Session app grants" card that lists every active session's grants with the session identified and clears them.
- Computer control's UIA patterns are extended: `invoke` accepts `scroll_into_view` (ScrollItem), `set_range` (RangeValue with a numeric `value`) and `get_text` (TextPattern, returned as `[ui-text]`), and `set_value` falls back to RangeValue on numeric controls; the element table/tree lists the available actions. `invoke`/`set_value` may set `background: true` to act through the UIA pattern without focusing the window or checking the foreground app (with a session app grant the element's owning app is still checked; otherwise the normal permission gate decides); unsupported actions or controls report an explicit error, read-only ranges do not advertise `set_range`/`set_value`, and `focus` is refused in the background.
- While computer control runs, the overlay draws a breathing border around the target window (a small `Nexon` badge at its top-left), grey while paused for an approval and amber on takeover; the border hides at each batch end while the HUD stays for the model's thinking, and both hide when the turn ends. The overlay window spans every display, the HUD stays centred on the primary display, and the target rectangle is converted to the overlay's own coordinates through the system DPI mapping. Known limits: one window spanning displays with different scale factors lays out DOM pixels at the window's DPI, so a target on a differently scaled display can misalign (per-display windows would fix it), and the helper still captures and injects in the primary display's coordinate space, so secondary-display actions are not yet supported (this machine has one display at 100%; multi-display layouts are covered by unit tests only).
- A scheduled task may target a saved script instead of a prompt: set a relative path in Settings → Scheduled tasks ("Saved script"), under a trusted project's `.nexon/scripts` or `~/.nexon/scripts` and listed in `scripts.allowlist.json`, and the job runs that script instead of prompting the model. A schedule has one target (saving a script stores no prompt). The run uses the `code` tool's permission gate, sha256 check, output cut and timeout, and stopping the run or the watchdog aborts the script.
- Settings → Tools → Tool loading and output now has a "Tool calling surface" choice (`tool_surface`): the default "Standard" declares every tool directly; "Code only" declares `code` and the interactive control tools (ask, plan card, steps, goal, sub-agents/teams and so on) at top level and calls every other tool inside a `code` program as `tools.<name>`, refusing direct calls with that instruction. The `tools:sdk` block is compact (one-line description and one signature per tool) and refreshes after `tool_search` loads a tool.
- Approval cards show the action, target and impact and offer "Allow once / Allow for this session / Always allow / Deny"; session and standing grants are bound to the operation's arguments and a content fingerprint, are written only after the tool succeeds, and can be listed or revoked in Settings → Tools; "Allow once" answers one call only; approving a plan creates no tool grant.
- A mode change requested in an untrusted folder is recorded and explained as applying after trust; the preview shell adds refresh, copy path, full screen, Ask Nexon prefilling and back/forward history, gates download and external open by file type, shows truncation for cut HTML/SVG pages, blocks link and form navigation in HTML previews, and adds permission and referrer headers to PDF/media inline responses.

#### Fixed
- The colour a window paints before its page's first frame now follows the saved theme and follows the system only when the theme does ("system"); it used to follow the system unconditionally, so a light theme flashed dark at start on a machine set to dark mode.
- With the package already downloaded, the Help → check-for-updates dialog and the Updates settings page show the install button themselves, so the top "update is ready" toast no longer stacks on top of them; a new version still raises it once those surfaces are closed.
- The new-task page's project scope is now saved as `recent_project` in `settings.json` (delivered in the boot script, so the first frame has it) instead of the per-port `localStorage`: after a restart the blank page stays on the last opened project, or on the temporary workspace when that was explicitly chosen.

## [2.0.3] - 2026-12-23

### 中文

#### Fixed
- 待办条、目标条、已批准计划条和排队消息条改为在输入框上方占据自身高度，不再浮在会话之上遮住运行状态行和最后的消息；待办展开时向上占用自己的空间。
- 待办条默认折叠为一行（显示进度与当前进行的步骤）并保持该高度；点击展开时同一张卡片从状态条位置向上生长到会话区（不改变布局高度、不挤压消息区，也不另起带阴影的浮层窗口），高度上限 `min(224px, 32dvh)`，带可见滚动条并自动滚到进行中的步骤；全部完成或切换会话后自动收起。展开用 `grid-template-rows` 高度过渡且列表常驻，不再叠加淡入或重新挂载文字，消除展开瞬间的文字闪烁。
- 运行状态行只显示阶段与耗时，不再重复待办条已显示的当前步骤，避免同一标题在状态行和待办条上叠成两行。
- 外观设置里的下拉菜单（如「代码字号」）打开时不再被下一行的字体选择控件盖住：下拉面板层级提高到后续控件之上。
- 后台任务面板不再把已读取输出的任务误标为「通知未送达」：只有真正欠通知的任务显示中性「待通知」；读取运行中任务的日志不再提前消费完成通知；统一工作列表不再重复列出任务卡片，任务区新增标题和「全部停止」，成功退出不再显示 `退出码 0`。
- 循环守卫不再用散文分句规则切工具参数 JSON：按完整工具调用边界判重（同一回复内连续 8 次相同参数，或 2–4 个调用周期连续循环 8 轮触发；跨轮相同调用仍由停滞守卫处理），修复大段 `edit` 参数被误判为循环切断，也避免结构化重复内容误报、参数长度相位漏判与大参数平方级重扫卡顿。
- 清空对话（`resetTranscript`）重新清空最近读取文件记录，避免清空后压缩时把清空前读过的文件内容重新注回上下文。
- 新增统一 `noticeOwed` 谓词：底部后台任务状态胶囊与面板一致，只统计真正等待投递的任务通知；用户手动停止的任务不再让胶囊永久显示「通知未送达」，未读结果只在面板按「未读」显示；胶囊文案同步改为中性的「待通知」。
- 待办展开卡层级降到 `z-10`（位于输入框 `/`、加号等菜单之下），待办展开时打开命令菜单不再被待办卡盖住；展开卡与运行状态行不重复显示当前步骤。
- 权限模式不再在每次发送消息时由页面状态写回会话，只在新会话创建时写入一次，修复插话或后续消息把「完全访问」覆盖回默认「自主模式」的问题。
- 左侧项目与分组折叠状态改为保存在 `settings.json` 的 `sidebar_fold`，不再依赖随每次启动随机端口而失效的 `localStorage`；重启恢复上次会话时不再强行展开已折叠的项目，点击侧栏会话行才会展开所属项目。
- `update_steps` 保留的未完成清单连续 8 次工具调用未更新时，下一次工具结果附带当前清单与 `step check` 提醒，更新待办后计数重置，避免长工具链中待办一直停在初始步骤。

### English

#### Fixed
- The step list, goal bar, approved-plan bar and queued messages now take their own height above the composer instead of floating over the conversation and covering the running status line and the last messages; the step list still expands upward in its own space.
- The step list starts folded to one line (progress and the step in progress) and keeps that height; expanding grows the same card upward from the status bar into the conversation without changing layout height or squeezing the thread and without a separate shadowed floating layer, capped at `min(224px, 32dvh)` with a visible scrollbar that scrolls to the active step, and it folds again when all steps complete or after switching conversations. Expansion uses a `grid-template-rows` height transition with the list kept mounted, with no extra fade or remount, so the text no longer flashes on open.
- The running status line now shows only the phase and elapsed time, not the current step already shown by the todo strip, so the same title no longer appears twice in a row.
- A select dropdown in Appearance settings (such as Code font size) is no longer painted under the next row's font picker: the dropdown panel now sits above following controls.
- The background-tasks panel no longer labels tasks whose output was already read as "notice not delivered": only tasks that still owe a notice show a neutral "notice pending"; reading a running task's log no longer consumes its completion notice; the unified work list no longer repeats task cards, the task section has a title and "Stop all", and a clean exit no longer shows `exit 0`.
- The reply loop guard no longer applies prose sentence rules to tool-argument JSON: it judges whole tool calls by call boundary (8 identical calls in a row, or a cycle of 2–4 calls repeating for 8 rounds within one reply; cross-turn repeats remain the stall guard's job), fixing large `edit` arguments being cut as loops while avoiding false positives on repeated structured bodies, chunk-alignment misses, and quadratic rescans on large single pushes.
- Clearing a conversation (`resetTranscript`) clears recently read files again, so later folds never put back files read before the clear.
- One shared `noticeOwed` predicate now drives the panel badge, the bottom background-tasks status chip and the notice pump: user-stopped tasks never keep the chip showing a "notice not delivered" badge, and unread results stay "unread" in the panel instead of counting as undelivered notices; the chip wording is the neutral "notice pending".
- The expanded todo card sits at `z-10`, below the composer's `/` and `+` menus (`z-20`), so opening a command menu while the todo list is expanded is no longer covered by it.
- The permission mode is written once when a new conversation is created instead of being rewritten from page state on every message, so an interrupted turn or later message no longer overwrites Full access with the default Autonomous mode.
- Sidebar project and section fold choices are now saved in `settings.json` as `sidebar_fold` instead of `localStorage` (which resets whenever the service port changes on restart); startup session restore no longer forces folded projects open, and only explicitly opening a session row in the sidebar reveals its project.
- When an open `update_steps` checklist goes 8 tool calls without an update, the next tool result carries the current checklist and a `step check` reminder; updates reset the count, so a long tool chain no longer leaves the checklist stuck at its first step.

## [2.0.2] - 2026-12-23

### 中文

#### Added
- 标题栏「帮助」菜单新增「检查更新」：点击后直接检查并在居中弹窗中显示结果（检查中 / 已是最新 / 正在下载及进度 / 已下载可安装 / 失败可重试），macOS 原生菜单同步加入。

#### Changed
- 下载完成后的更新就绪提示（以及其它带操作按钮的 toast）的操作按钮改为右对齐，与对话框按钮的位置一致。

#### Fixed
- `tool_search` 传入 `namespace` 时可以单独列出该 MCP 服务的工具，按名称排序并用 `offset` 正确翻页（之前翻页提示给了 `offset`，但已加载工具退出候选集合会导致跳过）；提示不再在工具列表已列出 MCP 工具时声称「MCP 工具未列出」。
- 技能提示改为引导用 `skill_search` 加载正文、用 `bash` 读取工作区外的技能文件，不再建议对技能路径使用会拒绝绝对路径的 `read`。

### English

#### Added
- The title-bar Help menu now has "Check for updates": it checks directly and reports the result in a centered dialog (checking / up to date / downloading with progress / downloaded and ready to install / failed with retry); the macOS native Help menu matches.

#### Changed
- The action button on the update-ready toast (and other toasts with an action) now sits on the right side of the card, matching dialog buttons.

#### Fixed
- `tool_search` with a `namespace` alone now lists that MCP server's tools in name order and pages correctly with `offset` (previously the page hint suggested `offset` but loaded tools shrank the candidate set and skipped entries); the prompt no longer claims MCP tools are unlisted while listing loaded ones.
- The skill prompt now points to `skill_search` for full instructions and `bash` for skill files outside the working folder, instead of suggesting `read`, which refuses absolute paths there.

## [2.0.1] - 2026-12-23

### 中文

#### Fixed
- 流式回复中思考片段与正文片段交错到达时，回复不再被拆成多段换行显示：同一模型调用内的思考与正文各自合并为一块，重试提示也不会截断正在输出的回答。

### English

#### Fixed
- When streamed thought and answer pieces arrive interleaved, a reply is no longer split into separate line-broken blocks: thought and answer each stay one block per model call, and a retry note no longer cuts the streaming answer.

## [2.0.0] - 2026-12-23

### 中文

#### Added
- 内置 `plugin-creator` 技能与 `plugin` 工具：模型可在工作区草稿目录创建插件，经 `validate` / `preview` 校验后用预览摘要 `install`，安装后默认关闭，由用户在「设置 → 扩展」中确认启用。
- 内置技能补充中英双语触发描述、明确排除边界与固定路由提示，常见中文或英文请求会先加载对应技能再动手。
- 新增 `update_steps` 工具：模型每次用完整步骤列表（建议 3-8 个阶段、上限 24 步，状态 `pending` / `in_progress` / `done` / `skipped` / `failed`）更新待办并实时刷新会话状态与页面待办条；复杂任务按交付阶段分组，接近上限时舍弃已完成阶段而不是拒绝更新。恢复会话与撤回按调用结果复原计划，旧的 ```` ```todo ```` 围栏继续兼容。
- 记忆提取记录条目来源锚点（会话、消息序号、摘录），要求相对日期换算为绝对 `YYYY-MM-DD`，并在提取后校验 `source: user` / `confirmed`：没有用户原话证据或词语交集的声明降级为未确认的 `assistant`，避免工具输出被记成用户原话。

#### Changed
- 「更新已就绪」提示下移到标题栏下方并留出间距，不再遮住标题栏。
- 项目定位文案从「精简/极简」改为成熟完整的 runtime agent：六语言 README、AGENTS.md、源码注释与相关文档同步更新。
- `/` 命令与技能弹窗去掉顶部无作用的放大镜图标（输入本身即过滤），保留 `/` 开头的输入回显；并按输入框上方实际可用空间限制高度与滚动，初始空页弹窗不再顶出标题栏。
- 版本号恢复为逐位十进制进位（遇 9 进 1、每段单数字 0-9）：`1.9.0` 之后的本次功能版为 `2.0.0`，取代误发的 `1.10.0`。

### English

#### Added
- Built-in `plugin-creator` skill and `plugin` tool: a model can draft a plugin in the workspace, validate and preview it, then install it with the preview digest; installed plugins start switched off for the user to confirm in Settings → Extensions.
- Built-in skills now carry bilingual trigger wording, explicit negative boundaries and a fixed route line so common Chinese or English requests load the matching skill first.
- Added the `update_steps` tool: the model sends the full step list (aim for 3-8 deliverable phases, at most 24 steps; status `pending` / `in_progress` / `done` / `skipped` / `failed`) and the session state and composer todo strip update live; a large request is planned by phase, finished phases may drop off near the ceiling, and resume and retract restore the plan from tool results, while the legacy ```` ```todo ```` fence still parses.
- Memory extraction now records a source anchor per entry (session, message index, excerpt), asks for relative dates as absolute `YYYY-MM-DD`, and validates `source: user` / `confirmed` after parsing: a claim without the person's quote or shared wording is downgraded to an unconfirmed `assistant` entry so tool output is never stored as the person's own words.

#### Changed
- The update-ready toast now sits below the title bar with a small gap instead of covering it.
- Positioning copy now presents Nexon as a mature, complete runtime agent instead of a minimal one, across all six READMEs, AGENTS.md, source comments and related docs.
- The `/` command and skill panel drops its inert magnifier icon (typing already filters) while keeping the slash-prefixed echo of what was typed, and limits its height and scrolling to the room above the composer, so the empty-page panel no longer extends past the title bar.
- Versioning returns to decimal-carry (carry left at 9, each segment one digit 0-9): the feature release after `1.9.0` is `2.0.0`, replacing the mistaken `1.10.0`.

## [1.9.0] - 2026-12-22

### 中文

#### Added
- 添加供应商目录按「全部 / 账号登录 / API Key」三类浏览与搜索；账号登录供应商支持 OAuth 登录、设备码授权、浏览器授权与退出登录；补齐大量内置供应商预设与图标，无内置图标的供应商展示从自身地址获取的 favicon。
- 支持 ChatGPT（Codex）订阅账号登录；Gemini 使用 Google 原生 API 协议（`generateContent` / `streamGenerateContent`，支持工具调用、思考签名与模型发现）；Google AI Ultra 套餐登录按官方 OAuth + DPoP 流程实现，仅在配置了获批 OAuth client 环境变量时显示预设。
- `code` 工具（PTC）程序内读取使用宽预算（单文件至 3 MiB / 100,000 行），内层结果不再按模型显示的窄上限裁剪；新增 `tools.<name>.safe(args)`，返回 `{ ok, text, facts }` 而不抛错。

#### Changed
- 「添加供应商」按钮移到供应商卡片头部右上角，无需滚过供应商列表；首次选择预设直接进入配置页，去掉加载等待与变暗动效；删除供应商改为居中确认弹窗；模型删除确认移到删除按钮上方；模型列表限制高度并在卡片内滚动（约 8 行）。

#### Fixed
- 修复首次添加供应商等待约 2 秒才进入编辑页：`providers.json` 写入不再触发 Windows 目录 ACL 重置与权限传播（凭据写入仍保留 ACL 收紧）。
- 修复会话内打开模型选择器时显示首个供应商而非当前会话供应商的问题。
- 修复模型删除确认条与启用开关重叠的问题。

### English

#### Added
- The add-provider catalogue now has All / Account sign-in / API key categories with search; account providers support OAuth sign-in with device-code and browser authorization plus sign-out; added many built-in provider presets and icons, with missing marks fetched as favicons from the provider's own address.
- Added ChatGPT (Codex) subscription sign-in; Gemini now uses Google's native API protocol (`generateContent` / `streamGenerateContent`, with tool calls, thought signatures and model discovery); Google AI Ultra plan sign-in follows the official OAuth + DPoP flow and its preset appears only when an approved OAuth client is configured through environment variables.
- Inside the `code` tool (PTC), reads use a wide budget (up to 3 MiB / 100,000 lines per file) and sub-call results are no longer cut to the model-facing caps; `tools.<name>.safe(args)` resolves to `{ ok, text, facts }` instead of throwing.

#### Changed
- The Add provider button now sits at the top right of the provider card header; picking a preset opens its settings directly without a loading wait or dimming animation; provider deletion uses a centred confirmation modal; model delete confirmation sits above the delete button; the model list is height-limited and scrolls inside the card (about eight rows).

#### Fixed
- Fixed the ~2 second wait before the first provider's edit page opened: writing `providers.json` no longer triggers Windows directory ACL reset and propagation (credential writes still tighten ACLs).
- Fixed the composer model picker opening on the first provider instead of the conversation's own provider.
- Fixed the model delete confirmation bar overlapping the enabled switch.

## [1.8.0] - 2026-12-22

### 中文

#### Added
- Nex精灵任务派发与工作线：新增 `task_create`、`task_send`、`task_stop`、`task_cancel`、`task_take_over`、`task_summary` 与 `space_*` 工具；派发任务可选择模型或继承 Nex精灵当前模型，带任务槽位与排队；右侧任务面板显示任务状态、工作线、结论与对话框操作，侧边栏「派出的任务」分组独立于项目列表。
- 设置「会话与工作区 → 会话分支」新增逐节点删除；会话分支卡片排版对齐，归档标记与「打开」按钮不再错位溢出。
- 卡片弹窗、命令面板、抽屉和图片预览的遮罩加入轻微高斯模糊，背景仍隐约可见。

#### Changed
- 桌面端启动固定进入新建会话空页，不再自动恢复上次会话，从侧栏仍可打开历史会话；空页内容整体上移，Logo 放大，问候改为按本地时间切换的单句大号文案，空页输入框更高。
- 消息导航轨道刻度改为从左向右生长入场，消息区从无滚动切到可滚动时以展开动画出现；两个可滚动会话之间切换不重播。
- 空页输入框选择的模型与目录仅作用于本次新建会话；供应商默认模型只在设置中修改，新建会话使用该默认值。

#### Fixed
- 修复消息和工具行图片无法点击查看的问题：统一线程上下文，让消息图片打开居中放大预览，工具返回的图片在右侧图片面板查看；刷新或重载会话后工具缩略图仍保留，旧记录可按路径回退读取。
- 修复 `code` 工具（PTC）内层读取图片时丢失图片的问题：内层图片随外层 `code` 结果回到模型并显示在工具行。
- 修复图片超限重复提示：图片数量超过每请求上限时按低水位一次性裁剪并写入 transcript，只提示一次；旧会话中的重复降级提示在界面归并为一条并显示最新数量，图片在对话中仍可查看。
- 凭据读取路径移除同步 PowerShell/ACL 校验，保留写入时的 ACL/权限收紧、原子写与跨进程锁；`/api/state` 与启动状态读取不再被密钥读取阻塞。

### English

#### Added
- Coordinator task dispatch and spaces: added `task_create`, `task_send`, `task_stop`, `task_cancel`, `task_take_over`, `task_summary` and `space_*` tools; dispatched tasks can choose a model or inherit Nex Sprite's current model, with task slots and queueing; the Tasks panel shows status, space, conclusion and conversation actions, and the sidebar's "Dispatched tasks" group stays separate from projects.
- Settings → Sessions & workspaces → Conversation branches now supports per-node deletion; branch rows align cleanly and the archived badge and Open button no longer overflow.
- Card modals, command palette, drawers and image previews use a light Gaussian blur over the backdrop while keeping the page faintly visible.

#### Changed
- Desktop launch always opens a fresh conversation page instead of restoring the previous conversation, while history conversations remain reachable from the sidebar; the blank page sits higher with a larger brand mark, a single large time-of-day greeting and a taller composer.
- Message navigation rail ticks grow in from left to right, and a transcript entering from a non-scrollable state unfolds into place; switching between two scrollable conversations does not replay it.
- The model and folder picked on the blank page apply only to the conversation being created; the provider default model changes only in Settings and is used for new conversations.

#### Fixed
- Fixed message and tool-row images not opening on click: thread contexts are shared, message pictures open the centred lightbox and tool pictures open the right-side image panel; tool thumbnails survive reloads and older records fall back to reading their file path.
- Fixed `code` tool (PTC) inner image reads being lost: inner images now travel with the outer `code` result to the model and appear on the tool row.
- Fixed repeated image-limit notices: overflow images are pruned once to the low-water mark and persisted in the transcript with one notice; repeated historical notices collapse into one rolling line with the latest count, and images remain viewable in the conversation.
- Credential reads no longer launch a synchronous PowerShell/ACL check; write-time ACL/permission tightening, atomic writes and cross-process locks remain; `/api/state` and startup state reads are no longer blocked by key access.

## [1.7.1] - 2026-12-21

### 中文

#### Fixed
- 修复设置搜索定位到设置行时没有高亮的问题：描边改用主题实际定义的强调色（高亮黄）并加淡黄背景，定位样式现在可被真实计算并显示。
- 修复启动变慢约 1–2 秒的问题：写 `web.json` 时不再对整个 `NEXON_HOME` 目录重置并重新授权 ACL，只收紧 `web.json` 临时文件本身，避免在会话文件较多时触发全目录 ACL 传播。
- 修复在已打开的会话里切换模型会改写默认模型的问题：会话内切换只作用于当前会话；设置里的默认模型只用于新会话，空白页选择模型时才写入默认；设置页修改默认模型不再切换已打开的会话。

### English

#### Fixed
- Fixed settings search not highlighting the located setting row: the outline now uses the theme's defined accent colour (highlighter yellow) with a light yellow background, so the located style renders and measures.
- Fixed startup slowing down by about 1–2 seconds: writing `web.json` no longer resets and re-grants ACLs on the whole `NEXON_HOME` directory, only tightening the `web.json` temp file itself and avoiding directory-wide ACL propagation on large session stores.
- Fixed switching the model in an open conversation rewriting the default model: in-conversation switches now apply to that conversation only; the default model in Settings is for new conversations and is written only from the blank page; changing the default model in Settings no longer switches an open conversation.

## [1.7.0] - 2026-12-21

### 中文

#### Added
- 机器执行协议与 SDK：`nexon exec` 支持 `--output-format text/json/stream-json`、`--output-schema` 与 `--output-last-message`；结果信封带 `schemaVersion`，退出码区分运行失败、用法错误、工作目录被拒、篡改记录写入失败、输出不符合 schema 与结果写入失败；新增薄 TypeScript SDK（`sdk/index.ts`），通过 CLI 协议运行、续跑与流式读取，不读取内部状态。
- 设置单一 Schema 与项目级覆盖：所有持久设置由 `src/settings-schema.ts` 统一描述（类型、范围、默认值、项目覆盖规则），导出 JSON Schema；可信文件夹的 `.nexon/settings.json` 可覆盖允许的键（标量替换、数组支持 `+/-` 增量），设置页显示来源、诊断与「恢复继承值」。
- Hook JSON 中间件：stdout JSON 支持 `decision`、`updatedInput`、`additionalContext`、`replaceResult`，`updatedInput` 在 gate 与执行前生效（bash、code、skill_search、goal、team）；`systemMessage` 只进入展示历史，不进入模型上下文、压缩或导出；旧式 stdout 保持兼容，非法 JSON 仍然 fail-closed。
- 权限与工具策略硬化：权限来源顺序固定为终态拒绝 > 规则（`allow` 仅回应询问）> 旁路写拒绝 > 工具策略；旁路分支只允许只读工具；审批后重新检查规则与策略；可按模型能力抑制冗余工具（`edit`/`websearch`/`code`），被抑制的 `code` 不能按名直接执行；新增可注入的工具输入/结果审核端口与指标（默认关闭）。
- 插件与凭据契约：插件 manifest 发布 JSON Schema 与零依赖校验器（`scripts/validate-plugin.mjs`），新增 `sha256-tree-v1` 内容摘要、`interface` 展示元数据与能力声明，测试向量位于 `test-vectors/plugins/`；凭据存储统一为私有目录权限、原子写与跨进程锁；daemon 记录增加每次启动的 `startToken`，`/api/ping` 返回同一令牌，停止旧 daemon 前核对身份。
- 上下文用量与压缩协议：新增 `src/context-usage.ts` 按系统提示、记忆、工具、技能、消息与其他分解并标注估算/供应商锚点；压缩 checkpoint 固定八段 schema，缺段走 `soft_fallback` 并校验准入；保留窗口升级为 token 预算且不拆 tool call/result 对；fork/旁路返回主线可按需生成并注入分支摘要；压缩元数据记录压缩前 token、用量与来源。
- 工具搜索与渐进披露：已加载工具持久化到会话并随 fork 继承；`tool-search` 升级为 BM25（包含 schema 文本与中文）；MCP 工具按需披露，支持 namespace 与 `select:` 精确加载；技能目录窗口在会话内冻结，偏差进入提醒，压缩/恢复时重置。
- `code` 工具编排增强：子调用扩展到 bash、MCP/插件等已授权工具并复用权限门、审批与 hook；调度器读/搜索并行、写/编辑独占；子调用输出结构化事实（审批、截断、后台任务、错误）；审批等待暂停程序计时；桥接字节预算；saved scripts 目录、allowlist、sha256 与 `path`/`args` 调用。
- 命令/动作目录与模板参数：slash 命令统一元数据（分类、可见性、旁路白名单、参数提示、快捷键），桌面 slash 面板、旁路与 TUI 共用；模板参数支持引号、`$1`、`${N:-default}`、`${@:N:L}` 与发送前展开预览。
- 分支、回退与后台工作：fork/旁路来源关系与分支标签、会话树只读视图；rewind 支持「仅对话 / 对话+文件」范围选择与差异预览；后台任务、Worker、子代理统一投影（状态优先级、等待原因、工具计数），用户停止级联取消并保留未读；新增 Space/workline 实体、上下文 revision、会话归属与交付物 Library 及最小面板。
- 数据可靠性与维护：会话、设置、团队与调度文件使用带 `schemaVersion` 的存储格式，迁移前生成备份，损坏文件保留影子副本并只读恢复；`nexon doctor` 与 `/api/state` 暴露会话存储诊断；`gc` 接入统一保留策略；新增 `NEXON_PROFILE`/`--profile` 隔离状态目录；遥测上下文与离线 eval runner（`scripts/evals/run-eval.mjs`）作为最小切片；浏览器核心抽离 transport/快照/写操作账本。
- 设置页与界面体验：设置搜索定位到具体设置并高亮、模型页 tab 深链、无供应商配置入口、420px 窄窗口分区选择器、加载失败就地告警与重试、tablist 键盘方向键、默认/复核模型可搜索 Combobox、输入非法显示字段级错误与恢复默认；六语言文案同步；`design.md` 同步字体栈与状态清单；新增 `SECURITY.md` 信任边界与依赖声明/精确版本门禁，测试使用隔离 `NEXON_HOME` 与离线网络守卫。

#### Changed
- 长程上下文与压缩体验更新：压缩期间统一显示「正在压缩上下文」，尾部状态行不进请求前缀；`code` 程序内读写调度与状态保存默认生效；设置页显示项目覆盖来源徽标，恢复继承后回到用户值/默认值。
- daemon 后台启动时父进程已按 profile 解析出实际目录，子进程只接收解析后的 `NEXON_HOME` 且不带 `NEXON_PROFILE`，避免重复套用 profile。
- TUI 与桌面端统一信任门：TUI 拒绝未信任或与 `NEXON_HOME` 重叠的目录，审批后复核规则与策略，只从可信项目提供项目命令；桌面主进程同样按 profile 解析 home。

#### Fixed
- 修复项目级 `.nexon/settings.json` 可覆盖 `default_mode`、`review_mode`、`auto_review_approvals` 提升自动放行的问题；这些键现在仅允许用户级设置。
- 修复旁路分支在 `always_allow` 下可能放行写工具、以及规则 `allow` 覆盖非终态拒绝的问题；权限裁决按固定顺序执行。
- 修复迁移写回时并发更新可能被旧迁移结果覆盖的问题：迁移持久化加文件锁并检测内容变化，冲突时保留新内容并报告。
- 修复工具审核拒绝输入时 `tool_start`/`tool_end` 事件仍带原始参数、以及启用结果审核时流式输出提前到达页面的问题；现在拒绝事件参数脱敏，结果审核开启时关闭原始流式输出。
- 修复 hook 旧式 `[...]` stdout 被误判为非法 JSON 导致 fail-closed 的问题；非法 JSON 仍按失败关闭处理。
- 修复 profile 在 `web --background` 子进程被重复应用、TUI/测试隔离/探针/mcp/桌面端 home 解析不一致的问题。
- 修复切换到 profile 后后台 daemon 仍可能使用基础目录的问题；停止过期 daemon 前通过 `/api/ping` 的 `startToken` 确认同一实例。
- 修复后台工作汇总与消息区计数只统计 `unread`、遗漏 `notice-owed` 的问题；统一计数为 `undelivered`。
- 修复 Spaces 保存上下文冲突时覆盖未保存草稿的问题；冲突后保留编辑内容并刷新服务端状态。

### English

#### Added
- Machine execution protocol and SDK: `nexon exec` supports `--output-format text/json/stream-json`, `--output-schema` and `--output-last-message`; the result envelope carries `schemaVersion` and exit codes distinguish run failure, usage errors, refused folders, tamper-record write failure, schema mismatch and last-message write failure; a thin TypeScript SDK (`sdk/index.ts`) runs, resumes and streams through the CLI protocol without reading private state.
- Single settings schema and project overrides: every persisted setting is described once in `src/settings-schema.ts` (type, range, default, project-override rule) with an exported JSON Schema; a trusted folder's `.nexon/settings.json` may override allowed keys (scalar replacement, `+/-` array increments), and the settings page shows sources, diagnostics and a restore-inheritance action.
- Hook JSON middleware: stdout JSON supports `decision`, `updatedInput`, `additionalContext` and `replaceResult`; `updatedInput` applies before the gate and execution (bash, code, skill_search, goal, team); `systemMessage` reaches display history only and stays out of model context, compaction and exports; legacy stdout stays compatible and invalid JSON still fails closed.
- Permission and tool-policy hardening: source order is fixed as terminal deny > rules (`allow` answers only an ask) > side-branch write denial > tool policy; side branches allow read-only tools only; rules and policies are rechecked after approval; redundant tools (`edit`/`websearch`/`code`) can be suppressed by model capability, and a suppressed `code` cannot run by name; an injectable tool input/result review port with metrics is available (off by default).
- Plugin and credential contracts: plugin manifests get a JSON Schema and zero-dependency validator (`scripts/validate-plugin.mjs`), plus a `sha256-tree-v1` content digest, `interface` presentation metadata and capability declarations, with frozen vectors under `test-vectors/plugins/`; credentials use private directory permissions, atomic writes and a cross-process lock; daemon records gain a per-start `startToken`, `/api/ping` reports the same token and a stale daemon is signalled only after its identity is confirmed.
- Context usage and compaction protocol: `src/context-usage.ts` breaks usage into system prompt, memory, tools, skills, messages and other with estimate/provider-anchored provenance; compaction checkpoints use a fixed eight-section schema with `soft_fallback` for missing sections and admission checks; the kept window moves to a token budget without splitting tool call/result pairs; fork/side-branch return can optionally summarize and inject branch history; compaction metadata records tokens-before, usage and source.
- Tool search and progressive disclosure: loaded tools persist to the session and inherit across forks; `tool-search` moves to BM25 (including schema text and Chinese); MCP tools are disclosed on demand with namespace and `select:` loading; the skill catalog window freezes per session, deviations enter reminders, and compaction/restore resets it.
- `code` tool orchestration: sub-calls extend to bash, MCP/plugin and other authorised tools through the same gate, approval and hooks; the scheduler runs reads/searches in parallel and writes/edits exclusively; sub-calls report structured facts (approval, truncation, background tasks, errors); approval waits pause the program clock; bridge bytes are budgeted; saved scripts use a directory, allowlist, sha256 and `path`/`args` invocation.
- Command/action catalog and template arguments: slash commands share one metadata source (category, visibility, side-branch allowlist, argument hint, shortcut) across the desktop slash panel, side branch and TUI; template arguments support quotes, `$1`, `${N:-default}`, `${@:N:L}` and an expansion preview before sending.
- Branches, rewind and background work: fork/side-branch origin and branch labels plus a read-only session tree; rewind offers conversation-only or conversation+files scopes with diff preview; background tasks, Workers and subagents project into one view (status priority, wait reason, tool counts), user stop cascades cancellation and keeps unread; Space/workline entities, context revisions, session membership, a deliverable Library and minimal panels are added.
- Data reliability and maintenance: sessions, settings, teams and schedules use a `schemaVersion` storage format with pre-migration backups, corrupt files preserved beside the store for read-only recovery; `nexon doctor` and `/api/state` expose session storage diagnostics; `gc` uses a shared retention policy; `NEXON_PROFILE`/`--profile` isolates state folders; a telemetry context and offline eval runner (`scripts/evals/run-eval.mjs`) ship as minimal slices; the browser core splits out transport, snapshots and the write-operations ledger.
- Settings and UI polish: settings search locates and highlights the exact setting, model-tab deep links, a no-provider setup entry, a 420px narrow-window section picker, inline load-failure alerts with retry, keyboard tablists, searchable default/reviewer model comboboxes and field-level validation with reset-to-default; six-language copy is in sync; `design.md` matches the font stack and state list; `SECURITY.md` documents trust boundaries, dependency declaration and pinned-version gates run in CI, and tests use an isolated `NEXON_HOME` plus an offline network guard.

#### Changed
- Long-session and compaction experience: "Compacting context" is shown consistently while folding, the trailing status line stays out of the request prefix; `code` in-program scheduling and state persistence are on by default; the settings page shows project-override source badges and restores inherited values.
- A background daemon started from a profile receives the already-resolved `NEXON_HOME` and no `NEXON_PROFILE`, so the profile is never applied twice.
- TUI and desktop share the trust gate: the TUI refuses untrusted folders or ones overlapping `NEXON_HOME`, rechecks rules and policies after approval and offers project commands only from trusted projects; the desktop main process resolves its home through the profile too.

#### Fixed
- Fixed project `.nexon/settings.json` overriding `default_mode`, `review_mode` and `auto_review_approvals` to raise auto-approval; those keys are now user-level only.
- Fixed side branches possibly allowing write tools under `always_allow` and rule `allow` overriding a non-terminal deny; gate resolution now follows the fixed order.
- Fixed migration write-back overwriting a concurrent update: persisting a migration takes the file lock and detects content changes, keeping newer bytes and reporting the conflict.
- Fixed tool-review input denials leaking raw arguments through `tool_start`/`tool_end` and streaming output reaching the page before result review; denied events are redacted and raw streaming is disabled while result review is configured.
- Fixed legacy `[...]` hook stdout being treated as invalid JSON and failing closed; invalid JSON still fails closed.
- Fixed profiles being applied twice in `web --background` children and inconsistent home resolution across TUI, test isolation, probes, MCP and the desktop shell.
- Fixed the background daemon still using the base folder after switching profiles; a stale daemon is now signalled only after `/api/ping` confirms its `startToken`.
- Fixed background-work summaries and the thread counter counting only `unread` and dropping `notice-owed` items; both now use `undelivered`.
- Fixed Spaces overwriting an unsaved context draft on save conflict; the draft is kept and server state refreshed.

## [1.6.0] - 2026-12-21

### 中文

#### Added
- 增强 Find 和 Grep（`native_search`，默认开启）：`grep` 与 `find`（Windows 的 `find` 保持内置实现）在原生引擎可用时内部使用随包分发的 ripgrep 与可用的 `bfs`，缺失或无法处理时回退内置实现；工具名、参数、输出格式与凭据/越界/大文件/二进制过滤保持不变。设置在新会话或重启后恢复会话时固化，当前会话保持原有设置；原生二进制按平台随包分发、校验和固定并附许可说明。
- 插件市场新增精选插件 **tear**：直接从 `https://github.com/anomalyco/tear` 的 `skills/tear` 安装与更新；支持没有插件清单的单技能目录布局，自动生成 Nexon `plugin.json`（含技能入口）与 README，补齐六语言介绍与 MIT 许可归属。
- 插件安装包清理：翻译布局安装/更新时剥离上游宿主配置目录、已消费的清单/钩子/MCP 配置与上游说明文档，保留各层级许可文件并生成 Nexon README（名称、版本、描述、提供的扩展面、安装位置与使用提示）；已有旧安装首次加载自动清理并补齐 README，原生插件保留作者 README；预览文件清单与摘要按最终安装集合计算。

#### Changed
- 会话运行行改造：折叠时显示人类可读描述（Bash 使用模型给出的 `description`），展开后才显示完整 `$ 命令` 与完整输出，输出装在带圆角边框、浅色底与独立滚动的面板内，命令区与输出区分隔，常见 JSON 输出带语法着色；分组摘要只列查阅、命令、编辑三类具体工作，通用工具调用不再单独占一项，耗时仅在运行中显示；主对话与侧边分支合并到同一套步骤组件与文案逻辑，六语言同步。
- 默认自动压缩阈值固定为 90%，设置页默认项显示「默认 · 90%」并继续提供 80%/85%/90%/95% 自选；压缩期间消息区与左下角状态统一显示「正在压缩上下文」，压缩提示字号与运行状态一致。
- 默认打开方式新增「选择应用…」，可在 Windows 选择可执行应用、在 macOS 选择 `.app`；路径由服务端保存并校验后直接启动，不经过 shell 拼接，可清除回系统默认。
- 旁路提问统一命名为「旁路提问」，六语言界面入口、侧栏与设置项保持一致；旁路分支只开放 `read`/`grep`/`find` 只读工具，父会话历史仅供模型上下文使用，不再显示在旁路消息区；旁路的所有模型调用关闭原生服务端搜索，并跳过命名、记忆提取与自动任务完成回调。
- 内置系统提示词更新为 Nexon 工作台身份，移除极简框架的表述，并保留行为约束与稳定缓存前缀。
- 内置提示词三批审计与修正：按实际提供的工具动态列出与引导能力（`present_plan`、公网页面与 localhost/私网服务的浏览方式、`code` 批量读写、可编辑的上下文快照与受管尾部），统一项目说明/记忆不在回合中落盘的表述、完成前验证与界面实测要求、回复语言约束、子智能体无提问与回报身份、提问建议同语言；框架上下文快照与状态行不再进入压缩摘要、记忆提取和账本来源锚点。
- 回合结束后的过程折叠：存在最终回复时，回复之前的工具调用、思考、中间回复、提示与插话全部折叠为一条统计摘要行，打开的回合只保留摘要行、最终回复、来源/变更与底部统计；点开摘要行可按原顺序查看完整过程。Agent Teams 的 Lead 提示词改为按任务实际需要的角色规划（不再限制 1–3 个，例如产品、设计、开发、测试、审查），使用已保存团队模板时仍严格使用模板成员。
- 长会话优化：旁路分支不再加载并渲染父会话完整历史，消息导航栏在流式输出时复用预览并降低同步频率，代码高亮缓存增加字符总量上限；运行中的长命令输出不再反复做整段语法分词（超过 4 万字符跳过着色），纯文本与超长输出按单个文本节点渲染，避免流式增长时制造大量 token 节点。
- Code mode（PTC）优化：`code` 程序内读/搜索最多 4 路并行，写/编辑串行并阻塞后续调用；审批与前置钩子等待期间暂停程序计时；同一会话支持 `store`/`load` 保存 JSON 状态并在程序结束时提交；工具说明引导批量读取、搜索与过滤使用 `code`。
- 上下文缓存进一步优化：计划、已批准方案、项目说明与记忆索引改为按节持久化的上下文快照，仅在该节内容变化时追加，未变化时留在可复用的缓存前缀中；每次请求的尾部只保留目标、实时环境与状态行。

#### Fixed
- 修复长回合中末尾环境上下文只在回合开始时计算一次，导致工具修改文件后模型仍看到旧的工作树/git 状态并反复检查工作树的问题；现在每次模型调用前都会重建尾部上下文，且仍位于缓存断点之后。
- 修复每轮移动状态行导致请求前缀缓存反复失效的问题：历史状态行不再进入请求前缀，状态行、目标与动态上下文合并为同一条尾部消息，并修正缓存尾部消息计数。
- 补齐设置搜索中缺失的默认权限模式、SSH 分组/标签/备注/Shell 与导入等条目，设置搜索覆盖检查通过。

### English

#### Added
- Enhanced Find and Grep (`native_search`, on by default): `grep` and `find` (Windows `find` keeps the built-in implementation) internally use a bundled ripgrep and an available `bfs` when present, falling back to the built-in implementation when missing or unable to express the call; tool names, arguments, output format and the credential/outside/large/binary filters stay unchanged. The setting is frozen when a session starts or cold-resumes after a restart, while an open session keeps its current value; native binaries ship per platform, pinned by checksum, with licence notices.
- The marketplace gains the curated **tear** plugin, installed and updated directly from `https://github.com/anomalyco/tear` at `skills/tear`; repositories without a plugin manifest are supported as single-skill sources, generating a Nexon `plugin.json` (with the skill entry) and README, with six-language copy and MIT attribution.
- Plugin package cleanup: translated layouts drop upstream host configuration folders, consumed manifest/hooks/MCP files and upstream root docs, keep licence files at every level, and get a generated Nexon README (name, version, description, provided surfaces, install location and usage notes); existing installs are cleaned in place on first load while native plugins keep their own README; preview file lists and digests are computed over the final installed set.

#### Changed
- Conversation step rows now fold to a human-readable description (Bash uses the model's `description`) and reveal the exact `$ command` and full output only when opened, with the output inside a rounded bordered, softly filled scroll panel, command and output separated, and JSON output syntax-highlighted; a finished stretch summarises only looked-at items, commands run and files edited, generic tool calls no longer add a separate category, and elapsed time appears only while the stretch is working; the main conversation and side branch share one set of step components and wording helpers, with six-language copy updated.
- Automatic compaction now defaults to a fixed 90% of the context window, the default option is labelled "Default · 90%", and 80%/85%/90%/95% remain selectable in settings; while a fold runs, the thread and the bottom-left status both read "Compacting context" and the fold note uses the body text size.
- The default file opener gains "Choose application…": pick a local executable on Windows or a `.app` on macOS; the service stores and validates the path and launches it directly without shell concatenation, and the choice can be cleared back to the system default.
- Side questions are consistently named "Side question" across entry points, panels and settings in all six languages; a side branch offers only the read-only `read`/`grep`/`find` tools, the inherited parent history is kept as model context without being displayed in the side panel, every side model call disables provider-side native search, and naming, memory extraction and automatic turn-complete callbacks are skipped.
- The built-in system prompt now describes Nexon's desktop workbench identity instead of a minimal framework, while keeping its behavioural contracts and stable cache prefix.
- Built-in prompt audit and fixes across three batches: offered-tool guidance is conditional on the actual surface (`present_plan`, public pages via the browser versus loopback/private services via bash checks, batched work through `code`, editable context snapshots and the managed tail); memory/project notes are not written during a turn and the model must not claim they were saved; completion requires relevant checks and real UI behaviour; replies and suggested next questions follow the person's language; every sub-agent starts with a no-questions identity and reports its work. Framework context snapshots and status lines are excluded from compaction summaries, memory extraction and ledger source anchors.
- Finished-turn process fold: when a final reply exists, every row before it — tool calls, thoughts, intermediate replies, notes and steered messages — folds into one summary line; the closed turn shows only that line, the final reply, sources/changes and the bottom stats, and opening the line restores the full process in order. The Agent Teams Lead prompt now plans the roles the task actually needs (no longer capped at 1–3, for example product, design, developer, tester and reviewer) while a saved template's Workers remain exact.
- Long-session work: side branches no longer load and render the parent's full history, the message navigation rail reuses previews and syncs less often while streaming, and the code-highlight cache has a character budget; live long command output no longer re-tokenizes the whole buffer (outputs over 40k characters skip highlighting) and plain or oversized output renders as a single text node, avoiding thousands of token spans while the stream grows.
- Code mode (PTC) improvements: inside a `code` program reads and searches run together up to four at a time while writes and edits run sequentially and block later calls; time spent waiting on approvals or pre-tool hooks pauses the program clock; session-scoped `store`/`load` keeps JSON state across calls and commits it when the program ends; the tool description guides batching and filtering through `code`.
- Further context-cache improvement: the plan, approved plan, project instructions and memory index are durable per-section context snapshots appended only when their section text changes, staying in the reusable cached prefix when unchanged; each request now has a short live tail with only the goal, fresh environment and status line.

#### Fixed
- Fixed the trailing environment context being computed only once at turn start, which left the model seeing a stale working-tree/git state after tools changed files and made it keep re-checking the tree; the tail is now rebuilt before each model call and stays after the cache breakpoint.
- Fixed the status line moving each round and repeatedly breaking the request prefix cache: historical status lines stay out of the request prefix, the status line, goal and dynamic context share one trailing message, and the cache tail count reflects that message.
- Added missing settings-search entries for the default permission mode, SSH group/tags/note/shell and import labels so the settings-search coverage check passes.

## [1.5.0] - 2026-12-21

### 中文

#### Added
- SSH 连接管理增强：新增 `posix / cmd / powershell` shell 选择（默认 `posix`），连接搜索、分组、标签、备注、字段校验、删除二次确认、测试结果持久化与设置页内的临时命令控制台；会话可绑定多台主机、设默认与解绑，并支持会话级远端工作目录覆盖。
- SSH 远端能力改为显式工具面：本地 `bash` 与内置文件工具始终在本机执行，绑定主机通过 `ssh_exec`、`ssh_read`、`ssh_write` 显式访问；新建会话空白页支持 SSH 草稿预选，选择框只显示主机名称。
- Git 面板新增「图谱」标签与提交泳道图，审查面板复用同一结构化图谱；新增 `git push` 操作与提交图谱接口；Git 面板在会话打开时预取状态并优先展示缓存，切换目录不残留旧状态。
- 设置新增默认权限模式（`default_mode`）：保存后新会话直接使用该模式，空白页输入框同步显示，且用户手动切换后不被覆盖。
- 设置页异步操作按钮统一使用组件库加载态：保存、测试、刷新、重载、安装、导入、删除确认等按钮显示 `Working…` 与成功/失败反馈，并防止重复点击；模型测试连接成功显示绿色、失败显示粉红色。
- Harness 工程补强：工具执行管道分段、审批四值闭合、稳定工具/模型错误码、surface 与 log-only 事件分类、会话显式落盘屏障、崩溃补尾、请求快照重建、分叉边界标记与父写者排空、配置加载校验与字段目录、钩子失败隔离、MCP 可逆注册与重连退避、聚合门禁脚本与按用户路径的性能门脚本。
- Prompt 缓存优化：Anthropic 在 `system` 块和动态尾部之前的最后一条稳定历史消息上设置缓存断点；Chat Completions 与 Responses 保持稳定前缀布局，官方 OpenAI 端点发送稳定的 `prompt_cache_key`；目标预算收尾调用保留工具声明并使用 `tool_choice: "none"`，缓存前缀不再因收尾调用失效。

#### Changed
- SSH 从“会话执行面”调整为“本地默认工作区 + 按需远端能力”，系统提示与环境上下文同步说明多主机绑定和远端工具用法。
- 设置页模型编辑弹窗加高，标题与底部操作固定、字段区独立滚动并增加分隔线，启用开关与保存操作不再挤在一起；测试连接结果按成功/失败着色。
- 侧边栏项目行在窄宽度下使用截断；长串用户消息自动换行；上下文占用胶囊与弹层的数值保持锚定不漂移。
- 会话事件与持久化模型调整：surface 事件进入模型历史，审计/诊断事件只写日志；落盘与分叉通过显式屏障和边界标记处理。

#### Fixed
- 修复 Git 面板打开时显示 loading、审查面板图谱缺失以及刷新后的内容跳动问题。
- 修复测试连接结果不易识别、设置按钮点击后没有运行中与结果反馈的问题。
- 修复模型编辑窗口内容被底栏挤压/截断、上下文胶囊数值漂移、长消息溢出气泡、侧边栏窄宽度裁切等问题。
- 修复 provider 流式适配、审批重复发送、钩子失败影响主循环、MCP 替换失败残留旧声明等边界问题。

### English

#### Added
- Expanded SSH connection management: per-connection `posix / cmd / powershell` shell choice (default `posix`), search, groups, tags, notes, field validation, delete confirmation, persisted test results, and a temporary command console in Settings; sessions can bind multiple hosts with a default, unbind individually or all, and override the remote working directory per session.
- SSH remote capabilities now have an explicit tool surface: local `bash` and built-in file tools always run on this computer, while bound hosts are reached through `ssh_exec`, `ssh_read`, and `ssh_write`; a blank new conversation can preselect an SSH connection and the picker shows only the server name.
- The Git panel gained a **Graph** tab with a structured commit lane graph shared by the Review panel; added `git push`, a commit graph endpoint, cached status prefetched when a session opens, and per-folder state reset.
- Settings gained a default permission mode (`default_mode`): new conversations start in the saved mode, the blank composer reflects it, and a manual change is not overwritten.
- Settings async actions now use the component library's loading state: save, test, refresh, reload, install, import, and delete-confirm buttons show `Working…` plus success/failure feedback and prevent duplicate clicks; provider connection tests show green on success and pink on failure.
- Harness hardening: staged tool pipeline, closed four-value approvals, stable tool/provider error codes, surface vs log-only event classification, explicit session flush barriers, journal tail repair, request snapshot reconstruction, fork boundary markers with writer draining, config validation and field catalog, hook failure isolation, reversible MCP registration with reconnect backoff, aggregate quality gates, and per-user-path performance gates.
- Prompt cache optimization: Anthropic places cache breakpoints on the `system` block and the last stable history message before the dynamic tail; Chat Completions and Responses keep a stable prefix, with a stable `prompt_cache_key` sent only to the official OpenAI endpoint; goal-budget wrap-up calls keep tool definitions with `tool_choice: "none"` so the cached prefix stays valid.

#### Changed
- SSH now means a local default workspace plus on-demand remote capabilities; prompts and environment context describe multi-host bindings and remote tools accordingly.
- The model edit dialog is taller, keeps its title and footer fixed, scrolls the form body independently with a separator, and keeps the enabled switch clear of the action row; connection test results are colored by outcome.
- Sidebar project rows truncate at narrow widths, long user messages wrap, and the context meter value stays anchored while its panel opens and closes.
- Session events and persistence now distinguish model-visible surface events from log-only audit/diagnostic events, using explicit flush barriers and fork boundaries.

#### Fixed
- Fixed the Git panel opening with a loading state, the missing Review panel graph, and content jumps after refresh.
- Fixed connection test results being hard to spot and settings buttons lacking running/result feedback.
- Fixed the model dialog being squeezed by its footer, context meter value drift, long message bubble overflow, and narrow sidebar clipping.
- Fixed provider streaming adapter edges, duplicate approval emissions, hook failures affecting the main loop, and stale MCP declarations after a failed replace.

## [1.4.0] - 2026-12-20

### 中文

#### Added
- 输入框新增 `@` 提及：可搜索并插入文件、技能与子智能体引用，路径按大小写、深度、备用数据流与网络链接边界校验；文件、审查与图片面板的默认打开方式统一到同一设置。
- 新增并发旁路提问（默认关闭）：长回合运行时可在右侧面板问一句，不打断主回合、不污染主历史；再次提问继续同一分支，关闭面板保留分支，删除会话时一并删除。
- 新增回复重复循环检测与切断（默认开启，可在设置关闭）：重复片段达到阈值时停止上游流，尚未输出内容时最多重试一次，状态行给出原因；符号-only 片段不误判。
- 新增读后写账本（默认开启，可在设置关闭）：未读、只读到一部分或读后被改（包括保留时间戳的替换）的文件，内置 `write`/`edit` 拒绝覆盖；简单的 shell 读取也会记录（整读与部分读分开）；账本只在内存，审批后写前复检。
- 新增终局拒绝类别：磁盘擦除、系统根不可恢复删除、勒索特征，以及凭据或根目录来源的数据外泄，在所有权限模式（包括完全放行）拒绝；正常的 `scp`/`rsync` 部署不再被无条件拦截。审批卡对终局类别不提供「始终允许」。
- 工具输出外化为可续读产物：超限结果落盘只留回执，支持按偏移有界续读；批量代码工具失败时列出已完成子调用，超限返回值结构化缩短并可续读完整值。
- 媒体预算与自动降级：统一模态白名单、模型能力门与每类大小上限，降级原因可见；请求体超限时先移除历史图片重发一次，历史图片按低水位丢弃并保持请求前缀；最新一条用户消息的图片不被静默丢弃，单独超限时明确失败。设置里的单图与请求体上限按 MB 显示。
- 工作状态账本：条目只改状态不删行，记录取代/完成、关闭原因与来源消息，支持幂等写入与写前审核，设置页可查看和编辑（默认关闭）。
- 团队结论显式领取：结论先存储，Lead 必须用 `claim_reports` 领取后才进入上下文；存储后发送不含结论正文的唤醒通知，审查结论同样门控。
- 目标预算护栏：预算耗尽时投递专用无工具收尾回合，只总结已完成、未完成与停下原因；计量包含压缩与子会话，只有真实用户输入能提高预算。
- 后台任务四细节：消费闩、停止抑制、投递限流与列表屏障，任务面板显示未送达与确认中状态，避免重复通知、丢失唤醒或误报 0 个任务。
- 顾问主动模式（默认关闭）：复用现有自动复核流程，只在六类固定命中时开口；带准入探针与固定失败文案，未配置复核模型时明确上报模型不可用。
- Plan 模式三细节：批准后的计划以不可变快照注入实现回合，纯文本改计划自动提交审查，计划期间禁用撤回与编辑。
- 技能提示块与检索升级：预算按上下文窗口 2%（3000–20000 字符）保留内置技能与描述，补「何时该用」与正文读取规则，超预算降级为仅名字但不丢技能；中文查询按字和双字检索，英文排序与精确名字优先不变；设置页显示呈现方式、截断/降级状态与关键词。
- 浏览器扩展六语言目录（en、zh_CN、ja、ko、fr、es）与弹层状态修复：连接/错误状态、实时更新、深色模式、内部浏览器页拦截与重连竞态，扩展版本提升至 0.2.9。
- 推理等级新增显式「关闭」停靠点：模型卡片等级行最左的「关闭」默认勾选（除非条目明确拒绝），composer 推理条停靠点与卡片勾选一一对应；选中关闭时按协议发送 `none`/`disabled`。模型列表新增搜索、行内启用开关、设为默认与紧凑元数据标签，测试结果显示在操作按钮前。

#### Changed
- 工具清单改为冻结窗口：工具集不变时请求工具数组逐字节不变；新加载的工具在下一次模型调用前声明并重置窗口一次，消失的工具保留声明位并在调用时返回可读失败。
- 压缩请求复用主请求前缀，只在末尾追加控制消息；摘要保留可复制命令形状与已排除死路，不记录凭据值。子智能体工具上限收敛为单一纯函数，两条装配路径共用同一角色工具面。
- 输出上限分两种截断处理：推理中截断保留续写，工具调用内截断丢弃本次调用并重发；按回合计次。重试等待按响应头优先级取值，支持否决头，离线与休眠等待不扣重试预算，提示行显示等待来源。
- 状态投递改为基线驱动：请求仍每轮携带全量记忆索引与团队块，基线只驱动「本轮新增」上报；压缩、撤回、重置、外部编辑与新分叉后基线清空并报全量。
- 提供方流式适配硬化：重连去重、截断工具参数、签名思考回放与网关分片处理更稳。
- 模型编辑弹窗整理：标签与选项两列对齐，标题与操作固定、字段在中间滚动，token 数显示 `K`/`M` 预览，公开目录提示归位到「最大输出」下方。

#### Fixed
- 修全批自查发现的问题：最新用户图片被静默丢弃、降级提示可注入伪造行、部分读取绕过读后写、账本名称未单行化与凭据检查遗漏、批量状态幂等、技能描述重复渲染与预算过小、顾问缺少模型时静默、结论存储后空闲 Lead 不被唤醒。
- 修推理条与模型卡片映射错位：卡片勾「关闭＋高」时不再显示未勾选的「最高」，也不再在轨道下另设「模型默认／关闭」按钮；保存的未勾选等级不再冒充当前值；单停靠点模型在未选中状态点击也能真正选中。
- 修旁路面板、设置开关与会话状态联动：面板改到右侧栏并流式显示分支产出，关闭保留分支，删除会话带走分支，开关能从设置页写入并生效。
- 修附件、产物与折叠摘要的边界：超大结果写入失败时退化为头尾预览，摘要中的图片只留文件名，工具结果截断与续读提示更明确。

### English

#### Added
- Added `@` mentions in the composer: search and insert file, skill, and sub-agent references with path checks for case, depth, alternate streams, and network links; the default file opener is now shared across settings, files, review, and image panels.
- Added concurrent side questions (off by default): ask beside a running turn in the right-hand panel without interrupting it or polluting the main history; asking again continues the same branch, closing the panel keeps it, and deleting the conversation removes it.
- Added reply-loop detection and cutting (on by default, switchable in Settings): stops the upstream stream when repeated units cross the threshold, retries once only before anything was shown, and explains the stop in the status line; symbol-only units do not count.
- Added a read-before-write ledger (on by default, switchable in Settings): built-in `write`/`edit` refuse files that were not read, were only partly read, or changed since (including timestamp-preserving replacements); simple shell reads are recorded as full or partial reads; the ledger is memory-only and rechecked after approval.
- Added terminal refusal categories: disk wipes, unrecoverable deletion at a system root, ransomware traits, and data exfiltration from credential or root sources are refused in every permission mode, including full access; ordinary `scp`/`rsync` deploys are no longer refused unconditionally. Terminal approval cards no longer offer "always allow".
- Externalized oversized tool results as offset-readable artifacts, leaving only a receipt in history; batch code failures list completed sub-calls so finished work is not repeated, and oversized return values are shortened by shape with the full value kept readable in an artifact.
- Added media budgets with automatic degradation: one whitelist, capability gate, and per-kind inline limits with visible degrade reasons; oversized request bodies drop history images and resend once, history images drop to a low-water mark with the request prefix preserved, and the latest person's pictures are never silently dropped (they fail explicitly when they alone exceed the limit). Single-image and request-body limits now display in MB.
- Added an append-only working-state ledger: rows change status instead of being deleted, with superseded/completed states, close reasons, source anchors, idempotent writes, and pre-write review; manageable from Settings (off by default).
- Team conclusions are now claimed explicitly: stored first, delivered only after the Lead claims them, and a content-free wake notice prompts the claim; review conclusions are gated the same way.
- Goal budget guardrails: exhaustion delivers a dedicated tool-less wrap-up turn, metering includes compaction and child sessions, and only real person input may raise a budget.
- Background-task refinements: consumption latch, stop suppression, delivery pacing, and list barrier keep notifications from repeating, vanishing, or reporting zero tasks too early.
- Proactive advisor mode (off by default): reuses the automatic review flow and speaks only on six fixed hits, with an admission probe and fixed failure wordings; a missing review model is reported instead of staying silent.
- Plan-mode refinements: approved plans are injected as immutable snapshots, text-only plan edits are auto-submitted for review, and retract/edit are disabled during planning.
- Skills prompt budget and search upgraded: the block scales with the context window (2%, 3000–20000 chars) while keeping built-in skills and descriptions, adds when-to-use guidance and body-reading rules, degrades to name-only without dropping skills, searches Chinese queries by characters and bigrams, and keeps English ranking and exact-name priority; Settings shows presentation, truncation/degradation state, and keywords.
- Browser extension locales (en, zh_CN, ja, ko, fr, es) and popup fixes: connecting/error states, live updates, dark theme, internal-page blocking, and the reconnect race; extension version 0.2.9.
- Reasoning gained an explicit **Off** stop: the leftmost pill in the model card is checked by default (unless the entry refuses it) and the composer track stops match the checked levels exactly; choosing Off sends the wire's own stop word (`none`/`disabled`). The model list gained search, inline enable switches, make-default actions, compact metadata tags, and test results before the row actions.

#### Changed
- Tool lists now freeze per window: unchanged tool sets keep the request prefix byte-identical; a newly loaded tool is declared before the next model call and resets the window once, and vanished tools stay declared and fail readably when called.
- Compaction reuses the main request prefix byte-for-byte and appends only a control message; summaries keep reusable command shapes and ruled-out dead ends without credential values. Sub-agent tool ceilings are one pure function shared by both assembly paths.
- Output-limit cuts are handled separately: reasoning cuts continue, tool-call cuts discard and resend, counted per turn. Retry waits follow header priority, honor veto headers, keep offline/sleep waits off the budget, and show their source.
- State delivery is baseline-driven reporting: requests still carry the full memory index and team block every turn, while the baseline only drives "new this turn" reporting and resets after compaction, retract, reset, external edits, and forks.
- Provider streaming adapters were hardened for reconnect dedup, truncated tool arguments, signed thinking replay, and gateway chunking.
- Model dialog layout cleaned up: labels and choices align in two columns, title and actions stay fixed while fields scroll, token counts preview as `K`/`M`, and the public-catalogue hint sits under Max output alone.

#### Fixed
- Fixed full-batch review findings: latest-person pictures silently dropped, degrade notices open to forged lines, partial reads bypassing read-before-write, ledger names not single-lined and credential gaps, batch-transition idempotency, duplicated skill descriptions and undersized skill budget, silent advisor failures, and idle Leads never waking for stored conclusions.
- Fixed reasoning-track/card misalignment: checking only Off + High no longer shows Max, no separate Model-default/Off buttons sit under the track, saved unoffered levels no longer pose as current, and a single-stop model can finally be selected by clicking its stop while unselected.
- Fixed side-panel, settings-switch, and session-state wiring: the panel lives in the right column and streams branch output, closing keeps the branch, deleting a conversation drops its branch, and the switch writes through Settings.
- Fixed attachment, artifact, and fold boundaries: failed artifact writes fall back to head/tail previews, folded summaries keep only image filenames, and truncation guidance is clearer.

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

[Unreleased]: https://github.com/JochenYang/Nexon/compare/v3.4.0...HEAD
[3.4.0]: https://github.com/JochenYang/Nexon/compare/v3.3.0...v3.4.0
[3.3.0]: https://github.com/JochenYang/Nexon/compare/v3.2.0...v3.3.0
[3.2.0]: https://github.com/JochenYang/Nexon/compare/v3.1.1...v3.2.0
[3.1.1]: https://github.com/JochenYang/Nexon/compare/v3.1.0...v3.1.1
[3.1.0]: https://github.com/JochenYang/Nexon/compare/v3.0.1...v3.1.0
[3.0.1]: https://github.com/JochenYang/Nexon/compare/v3.0.0...v3.0.1
[3.0.0]: https://github.com/JochenYang/Nexon/compare/v2.9.0...v3.0.0
[2.9.0]: https://github.com/JochenYang/Nexon/compare/v2.8.0...v2.9.0
[2.8.0]: https://github.com/JochenYang/Nexon/compare/v2.7.0...v2.8.0
[2.7.0]: https://github.com/JochenYang/Nexon/compare/v2.6.5...v2.7.0
[2.6.5]: https://github.com/JochenYang/Nexon/compare/v2.6.4...v2.6.5
[2.6.4]: https://github.com/JochenYang/Nexon/compare/v2.6.3...v2.6.4
[2.6.3]: https://github.com/JochenYang/Nexon/compare/v2.6.2...v2.6.3
[2.6.2]: https://github.com/JochenYang/Nexon/compare/v2.6.1...v2.6.2
[2.6.1]: https://github.com/JochenYang/Nexon/compare/v2.6.0...v2.6.1
[2.6.0]: https://github.com/JochenYang/Nexon/compare/v2.5.0...v2.6.0
[2.5.0]: https://github.com/JochenYang/Nexon/compare/v2.4.3...v2.5.0
[2.4.3]: https://github.com/JochenYang/Nexon/compare/v2.4.2...v2.4.3
[2.4.2]: https://github.com/JochenYang/Nexon/compare/v2.4.1...v2.4.2
[2.4.1]: https://github.com/JochenYang/Nexon/compare/v2.4.0...v2.4.1
[2.4.0]: https://github.com/JochenYang/Nexon/compare/v2.3.0...v2.4.0
[2.3.0]: https://github.com/JochenYang/Nexon/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/JochenYang/Nexon/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/JochenYang/Nexon/compare/v2.0.3...v2.1.0
[2.0.3]: https://github.com/JochenYang/Nexon/compare/v2.0.2...v2.0.3
[2.0.2]: https://github.com/JochenYang/Nexon/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/JochenYang/Nexon/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/JochenYang/Nexon/compare/v1.9.0...v2.0.0
[1.9.0]: https://github.com/JochenYang/Nexon/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/JochenYang/Nexon/compare/v1.7.1...v1.8.0
[1.7.1]: https://github.com/JochenYang/Nexon/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/JochenYang/Nexon/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/JochenYang/Nexon/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/JochenYang/Nexon/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/JochenYang/Nexon/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/JochenYang/Nexon/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/JochenYang/Nexon/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/JochenYang/Nexon/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/JochenYang/Nexon/compare/v1.0.0...v1.0.1
[v1.0.0]: https://github.com/JochenYang/Nexon/releases/tag/v1.0.0
