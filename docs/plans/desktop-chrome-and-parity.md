# 桌面外壳修复与功能对齐（beUI 组件 + FreeHand 差距项）

- Status: draft
- Plan date: 2026-12-04
- Risk: high

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
修掉桌面端四处界面缺陷（收起/展开图标与收起态布局、设置页模型无法输入、空状态标题重复、缺少自绘标题栏），把界面控件统一到 beUI agents 组件库，并补齐 README 差距表里尚未实现的功能（skills/hooks/命令、MCP、PTY、Git 写操作、rewind、压缩摘要、调用轨迹、传输回退、推理强度、模型发现、附件、缩略图/下载、会话全文搜索、任务面板、CLI 子命令、TUI、信任提示、打包配置）。成功标准：用户可见缺陷消失，差距表中除「需要外部凭据/证书」的条目外全部有可用实现与测试证据。

## Scope
- Must-have: W1–W16（见 Work items）。
- Out of scope: 签名证书与发布流水线本身（无凭据）；ChatGPT/Copilot OAuth 账号体系（无 client id/凭据，只做 OpenAI 兼容与 Anthropic/gateway 适配层）。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 继续手写控件 | 用户要求统一用 beUI agents 组件 |
| Windows/Linux 保留原生标题栏 | 用户要求移除并自绘一套与主题一致的外壳 |
| macOS 也自绘红绿灯 | macOS 需保留原生窗口控制与菜单（hiddenInset） |
| 多智能体同时改 `src/server.ts` / `src/controller.ts` / `src/agent.ts` | 并行批次必须文件互斥；内核接线由主会话统一做 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 自绘标题栏：Win/Linux `frame:false` + 拖拽区 + 自绘菜单与最小化/最大化/关闭；macOS `titleBarStyle:'hiddenInset'` 保留原生红绿灯与菜单；IPC 暴露窗口状态 | [[x]] |
| W2 | P0 | 侧栏收起/展开图标（PanelLeft 系列）与收起态左上角布局修复（不再用 fixed 悬浮按钮压住标题） | [[x]] |
| W3 | P0 | 空状态只保留 logo + 底部 slogan；slogan 为 Nexon 自有文案，不使用 FreeHand 的 | [[x]] |
| W4 | P0 | 设置页模型输入可用（可控输入 + 保存/回显），设置页控件改用 beUI | [[x]] |
| W5 | P1 | beUI 组件移植与接线：command-palette、select/combobox、tabs、switch/input/checkbox、thinking-shimmer/reasoning-text/agent-progress、attachment-upload、drawer、table、animated-toast-stack、context-menu、project-folder、message-status、loader | [[x]] |
| W6 | P0 | Skills：读取顺序 `[x]/.nexon/skills` → `[x]/.agents/skills` → 项目内；注入系统提示；composer `/` 菜单 | [[x]] |
| W7 | P1 | Hooks 与用户命令（`[x]/.nexon/commands`、项目 `.nexon/commands`、hooks 配置） | [~] |
| W8 | P0 | MCP：stdio/HTTP 服务器、工具列表、调用、后台守护；工具并入 agent 工具表 | [~] |
| W9 | P1 | 终端升级：优先 node-pty（真实 pty、resize、ANSI），不可用时保留增强版持久 shell 并明确降级 | [~] |
| W10 | P1 | Git 写操作：stage/unstage/commit/push/pull/stash/branch/worktree/单文件 diff；PR 走 `gh`（无 gh 时明确报错） | [~] |
| W11 | P1 | 撤销/rewind/branch：git 快照 + 按消息回滚 + 会话分支 | [~] |
| W12 | P1 | 内核对齐：模型写入的上下文压缩（含动画事件）、调用轨迹、传输回退、推理强度、模型发现、Anthropic/gateway 适配 | [~] |
| W13 | P1 | 附件（图片/文件进消息）、文件缩略图与下载、CSV 表格视图、任务/收件箱面板、会话全文搜索 | [~] |
| W14 | P1 | CLI：`stats`、`doctor`、`gc`、`update` 与交互式 TUI | [~] |
| W15 | P2 | 打包：electron-builder 配置、自动更新接线；签名留占位并说明所需凭据 | [~] |
| W16 | P1 | 每文件夹信任提示（首次进入目录需确认） | [~] |
| W17 | P0 | 帮助菜单 = 关于 + 使用帮助：关于是居中 modal（beUI `center-morph-modal`）且卡片悬停 3D 倾斜（`tilt-card`），只留仓库地址与关于文案；使用帮助是应用内弹窗（基础用法 + 快捷键表）；主进程菜单（mac 应用菜单与 Help）同步 | [x] |
| W18 | P0 | 设置页裁剪：只留 通用 / 外观 / 快捷键 / 模型与供应商 / 记忆（按项目）/ 工具 / 数据；删掉上下文、定时任务、Nexon 页与服务健康；路径并入数据页；更新检查并入通用页；清理 17 个无人引用的字符串键（六语言） | [x] |
| W19 | P0 | 侧栏重做：品牌 + 版本、搜索、顶部功能（新建对话 / 定时任务）、项目树（beUI `AISidebar`，项目下挂会话）、默认工作目录的对话按 今天/昨天/本周/更早 分组、底部设置 | [x] |
| W20 | P1 | 定时任务从侧栏打开为主区视图（`views/schedules.tsx`）；手动运行后页面轮询到该行出现 `lastRun`/`lastError` | [x] |
| W21 | P0 | 上下文计量留在 composer（beUI `context-meter`）；服务端读 `<home>/config.json` 以提供上下文窗口（此前恒为 0，计量条从不渲染） | [x] |
| W22 | P0 | 侧栏会话列表改为平铺（用户要求「对话不用分组」）：顶部功能（新建对话 / 定时任务 / 打开文件夹）+ 单一会话列表（按最近排序，每行标题 + 所属项目 + 相对时间；右键置顶/归档/删除，悬停删除需二次确认）+ 底部设置；去掉项目树与时间分组；打开文件夹即在该目录新建对话；清掉 6 个随之失效的字符串键（六语言） | [x] |
| W23 | P1 | 供应商表单的「API 格式」下拉：Anthropic Messages (`/v1/messages`) / Chat Completions (`/chat/completions`) / Responses (`/responses`)，行内提示显示格式名与端点；标签由「协议」改为「API 格式」（六语言） | [x] |
| W24 | P0 | 去掉工作台「服务健康」面板：面板表、组件文件、面板字符串（六语言）、页面菜单与原生菜单、`api.health`、服务端 `workbench/health` 路由；面板与 Alt+N 统一为剩下 8 个的顺序（页面菜单此前用 `workbench:<id>` 调不到命令，一并修掉） | [x] |
| W25 | P0 | composer 权限选择改为 beUI 菜单：图标 + 名称 + 一句说明，选中行打勾，选项框加宽且名称不换行；模式名与说明按用户图1 改写（六语言） | [x] |
| W26 | P0 | 模型选择与 context window 移到发送按钮前：composer 底行左侧为权限与附件，右侧为计量条，beUI 自带模型菜单紧随其后 | [x] |
| W27 | P0 | 信任提示只在打开项目时出现：`<home>/workspaces/**` 是 Nexon 自有暂存目录，默认信任（`isScratch` + 控制器 + 兼容旧记录），新增 `tests/trust-scratch.test.ts` | [x] |
| W28 | P0 | 面板切换从下拉改为右侧展开栏（`panels/launcher.tsx`）：图标 + 标题 + 描述 + 「打开」与 Alt+N 提示；页面菜单与原生菜单同步为 8 个面板 | [x] |
| W29 | P0 | 去掉侧栏重复 logo（标题栏保留），接入 `desktop/build` 的新 logo 全套：标记与字标按 `nexon-mark.svg` / `nexon-logo.svg` 重绘并随主题取色，启动动画按 `nexon-animated.svg` 的时间线，favicon 用 `nexon-app-icon.svg`，应用图标沿用 `icon.png` | [x] |
| W30 | P1 | 会话页动效与 beUI 组件：消息行与气泡按 beUI `animateIn` 入场（只给新到达的行），「文件已变更」从手写盒子改为 beUI `ToolResult` | [x] |
| W31 | P0 | 关于弹窗按用户要求 4 改写：删掉「Electron 外壳源自 FreeHand（MIT）」与 UI 架构段，改为 Nexon 的介绍 + 想法两段，底部 `Jochen · <年份>`；六语言同步；仓库地址仍留空（不渲染该行） | [x] |
| W32 | P0 | composer 按用户要求 5 加「+」：底行顺序改为 `+` → 回形针 → 权限选择，点「+」在 composer **上方**展开添加面板（`components/add-context-panel.tsx`：搜索、本机文件、技能列表、页脚提示）；选技能把前导 `$name` 写进草稿（后端 `expandSkill` 展开），点附件行交回文件选择器；面板关闭时 inert 且不占高度；新增 10 个 `addContext*` 键 ×6 语言 | [x] |
| W33 | P0 | 按用户 2026-12-05 要求：composer 底行**移除回形针按钮**（`App.tsx:1412`，`data-testid="attachments-toggle"`），附件入口只留在「+」面板里；待发送附件数的角标从回形针移到「+」按钮（否则数量无处可见）；`attachOpen` 不再由按钮切换 | [~] |
| W34 | P0 | 按用户 2026-12-05 要求：「添加附件」**直接打开系统文件选择框**，不再显示「拖放文件或浏览」拖放区。现状与 W32 写的不一致：`onAttach`（`App.tsx:1381`）只是 `setAttachOpen(true)`，打开的是 `AttachmentUpload` 的拖放卡片（`App.tsx:1337`）。待发送附件列表仍要可见、可删除 | [~] |
| W35 | P1 | 原生 tooltip 换成 beUI `Tooltip`：渲染层 57 处 `title=` 里 54 处是我们自己的代码（App 13、panels 20、settings 18、views 1、TitleBar 3…），逐处改成 `Tooltip` + `TooltipTrigger asChild` + `TooltipContent`（已有 `aria-label` 的作描述，没有的用 `asLabel` 作名称），删掉 `title`；`panels/shared.tsx` 的 `IconButton` 是现成范式，抽成共用 `TooltipButton` 后由它复用；vendored 组件内部的 3 处不改（见 Deferred） | [~] |
| W36 | P0 | 会话页顶部改成**一行会话标题**：去掉项目/路径那一行 caption（`App.tsx:1206`）与头部的 `sidebar-expand`（随 W37 移到标题栏），标题单行 truncate；标题**跟随任务自动更新**——未手动改名的会话，每次用户发消息都用最新消息更新标题（60 字），手动改名后锁定（`SessionRecord.titleLocked`） | [~] |
| W37 | P0 | 标题栏 logo 悬停显示「展开/收起侧栏」图标：logo 淡出、图标浮现，点击切换侧栏（参考 `D:\codes\coding-usage`）；标题栏需要知道侧栏状态；移除会话页头部的展开按钮 | [~] |
| W38 | P0 | 右侧面板开关移到标题栏右侧图标行（与窗口控制同排，如图 2）；右侧栏展开/收起用左侧栏同一套 `SIDEBAR_MORPH_TRANSITION` 做宽度动画（现在 `PanelShell` 是固定 `w-80`、无动画）；终端开关也在这一行 | [~] |
| W39 | P0 | 终端改为停靠在会话页**底部**（图 3）：底部停靠面板 + 标签页（`终端 PowerShell | Nexon ×`）+ 右侧 `+` / `×`；终端不再占右侧面板（`PANELS` 保留条目与 Alt+3，选中时打开底部停靠）；停靠面板保持挂载，收起只隐藏，避免关掉 pty | [~] |
| W40 | P0 | 通知弹窗（`desktop/notice.html` / `notice.js` / `notice-preload.js` / `main.js`）：「Dismiss」点击无反应——窗口 `setIgnoreMouseEvents(true, {forward:true})` 时只有页面自己收到 mousemove 才关掉穿透，而原生 tooltip 由浏览器按命中测试绘制，于是「tooltip 显示、点击却穿过去」。改为页面只上报卡片矩形（`notice-bounds`），主进程按屏幕光标位置判定是否在卡片上并切换穿透（100ms 轮询，`unref`）；关闭按钮的原生 `title` 换成 CSS 提示；新增 `tests/notice-window.test.ts` | [~] |
| W41 | P1 | 供应商「停用/启用」开关连点两次会发同一个值（第二次点击时 `reload()` 还没刷新，开关按旧状态计算下一个值）：`providers.tsx` 的 `patch` 入队时先乐观更新本行（ref 与 state） | [~] |
| W42 | P0 | 按用户 2026-12-05 要求：展开态的三角一律朝上。模式 chip 的菜单在 chip 上方展开，三角却恒为向下（`App.tsx` 的 `ModeSelect`）；`ContextMeter` 在 `side="top"` 时展开态三角朝下（beUI 的「折叠方向」约定，与此相反）；`TodoList` 展开时 header 上跳、列表向下展开（`ClipResizeFrame` 默认 `edge="bottom"`）。改法：模式 chip 受控 `open` + `motion.span` 旋转；`context-meter.tsx` 的展开态三角恒为 `rotate-180`（本地偏离 beUI，已注释）；`todo-list.tsx` 新增 `direction?: "down" \| "up"`，`up` 用 `edge="top"` + `flex-col-reverse`，App 传 `direction="up"` | [~] |
| W43 | P0 | todo 的 in-progress 环不转（用户探针所见）。根因：包住每一行的 `<AnimatePresence initial={false}>` 会屏蔽子元素的 `initial`（motion 的 `isInitialAnimationBlocked` 用 `animate` 当起始值），行挂载即 in-progress 时环从 360° 起步；motion 的 `canAnimate()` 判定关键帧全等就把动画变瞬时并清掉 `repeat`。改法：环的旋转改用 CSS 动画（`animate-spin`，`animationDuration: 1.1s`），旋转期间静止角设为 0° 使循环闭合；仍由 `!reduce` 门控 | [~] |
| W44 | P0 | 关于弹窗要**整卡倾斜**，不是在 box 里嵌一个倾斜卡片：`TiltCard` 原本在 `CenterMorphModalContent` 内部。改法：`tilt-card.tsx` 抽出 `useTilt()`（`style` + 两个指针事件 + `glare`），`center-morph-modal.tsx` 新增 `panelProps` 合并到面板本身，`about-modal.tsx` 把倾斜交给对话框表面 | [~] |
| W45 | P1 | 核对 vendored 组件与 beUI 线上 registry：106 个文件里 93 个逐字一致；13 个差异中 7 个是线上新增的文档注释、3 个是本地有意改动（`dropdown-menu/item-base.tsx` 的 `data-testid`、`center-morph-modal.tsx` 的帧循环停滞保护、`tooltip.tsx` 少一个 `asChild`）。同步 `tooltip.tsx` 的简写用法为 `asChild`（否则 `<Tooltip content>` 会把子元素再包一层 `<button>`）；`TooltipButton` 改用 `asLabel`，去掉与 `aria-describedby` 重复的 `aria-label` | [~] |
| W46 | P1 | 新增动效探针 `desktop/scripts/motion-probe.js`（`NEXON_DESKTOP_MOTION=1`）：帧率与 `prefers-reduced-motion`、三角方向审计（沿祖先累加 `transform` 与 CSS `rotate`）、todo 环是否旋转、todo 展开方向与 header/composer 是否位移、转录区折叠、关于整卡倾斜、loading 状态；`mock-service.mjs` 加 `NEXON_MOCK_DELAY_MS` 以便观察 loading；smoke 运行关闭 Windows 遮挡检测（`CalculateNativeWinOcclusion`），否则被遮挡的窗口帧循环停摆、motion 动画全部读成「跳到位」 | [~] |
| W47 | P1 | 两份独立审查（round 6）的界面侧修复：上传/删除附件期间切会话不再把旧会话的待发送列表写进新会话（`sessionIdRef` 守卫）；右侧栏卸载改由 `onAnimationComplete` 触发（弹簧约 0.5–0.7s，原 500ms 定时器会提前卸载），保留 1500ms 兜底；停靠终端在会话状态未就绪时不传旧 `cwd`（`terminal-panel.tsx` 空 `cwd` 不起 shell）；删 `SidePanel` 的死 prop `className`；`IconButton` 复用 `TooltipButton`；「+」按钮的可访问名带上待发送数量；`api.ts` 删掉无人读取的 `docs` 字段 | [~] |
| W48 | P0 | 按用户 2026-12-05 要求：「模型与供应商」页**移除顶部的「模型」「连接」两张卡**（旧的单供应商配置：默认模型输入框、端点、密钥环境变量）。「模型设定应该在点击添加后的供应商里显示」：供应商详情新增「默认模型」下拉（`provider-default-model`，从该供应商未停用的模型里选，`null` = 列表中的第一个），模型行带「默认」标记；推理强度不是某个供应商的设置，保留为页面底部「新会话」卡里的一行。后端配套见 `provider-management.md` P13 | [~] |
| W49 | P0 | 按用户要求「设计完全照搬了 zcode，我们没有官方分类」：目录去掉「官方 / 其他」分组，改为**一张带搜索的平铺列表**（`provider-search`，匹配中英文名与 id；无匹配时提示）；`ProviderGroup` 与 `providersGroup*` 字符串删除，六语言新增 7 键（默认模型、搜索、无匹配、新会话、推理强度说明） | [~] |
| W50 | P0 | 按用户要求换桌面图标：`desktop/scripts/render-icon.js` 原本硬编码旧渐变「N」，改为渲染 `build/nexon-app-icon.svg`（强制 1× 缩放，512×512），`build/icon.png` 重新生成——窗口图标、通知图标、打包后的 exe / 安装器 / 桌面快捷方式都读它。Nexon 没有系统托盘，用户所说的「托盘」是任务栏按钮 | [~] |
| W51 | P1 | 组件库完整检查后的修正：标题栏四个菜单原本是手写 `<button>` + 自绘下拉（design.md 禁止的「自绘菜单」），改为 beUI `DropdownMenu`（受控 `open`，一个菜单展开时悬停另一个标题即切换，`DropdownMenuShortcut` 显示快捷键）；标题栏窗口按钮与 logo 开关改 `TooltipButton`；添加面板、面板启动器、供应商列表行与目录卡片的原生 `<button>` 全部换 beUI `Button`（按下反馈与焦点环一致）。自查结论：自有代码里不再有原生 `<button>` / `<select>` / `<table>`；仅剩 `App.tsx` 的浏览器回退 `window.prompt`（桌面壳有原生文件夹选择框，不会走到） | [~] |
| W52 | P1 | 设置窗口接入库的 `useFocusTrap`（替换手写的 Esc 监听：Tab 留在窗口内、打开时焦点进入、关闭后回到原处，Select / 菜单作为上层图层各自先吃掉 Esc）；新加的巡检 `settingsFocus` 步抓到库缺陷并修正——`lib/focusable.ts` 的 `focusablesIn()` 只看 `tabIndex`，被断点隐藏的控件（`md:hidden` 的分区选择器）被算成最后一个可聚焦元素，按 Tab 会离开文档，改为同时要求元素有布局盒（**本地偏离 beUI，已注释**）；`ConfirmIconButton` 改 `asLabel`（去掉读屏会念两遍的 `aria-label`）；模型行的编辑/删除改 `TooltipButton` | [~] |
| W53 | P1 | 脚本跟上：巡检删 `modelInput` / `modelPersists`（目标输入框已不存在），新增 `settingsFocus`（8 次 Tab 都在窗口内），`providers` 步改为断言「无分组标题、搜索能收窄/清空恢复、默认模型写入服务端」，`reasoningEffort` 步断言页面只有「供应商」「新会话」两张卡且列表在前；`main.js` 的冒烟探针「设置页能接收真实按键」改测目录搜索（敲 `deep` 剩 2 条、清空回 35 条）；动效探针按 round 7 审查意见去掉三处对实现结构的绑定（角度沿祖先累加并读 CSS `rotate`；`ok` 要求计量面板确实打开过） | [~] |
| W54 | P1 | guard round 7 P3：信任横幅区分「从未信任」与「被隔离」。会话状态新增 `quarantined`（`backend` 暴露并在检测到篡改时推一次 state）；`App.tsx` 的横幅按它切换标题与说明（`trustQuarantinedTitle` / `trustQuarantinedBody`，六语言），`data-quarantined` 供巡检读取。重新信任仍然解除隔离，但这一次点击是在知道发生过什么的前提下做出的 | [~] |
| W55 | P1 | 打包产物的 exe 带上新图标。`electron-builder.yml` 的 `signAndEditExecutable: false` 不只跳过签名，也跳过往 exe 写图标与版本信息（已装的 `app-builder-lib` 26.18.0 在该选项下直接返回），所以 12-04 打出的 `Nexon.exe` 内嵌的仍是 Electron 默认图标，桌面快捷方式与固定到任务栏的图标不会是 Nexon 的。改为 `signExecutable: false`（只跳过代码签名，图标与版本信息照写），头注释同步 | [~] |
| W56 | P2 | 巡检抓到的隔离漏判：`isQuarantined` 原先只拿「解析后的路径」比对隔离行，目录用 8.3 短名打开（本机临时目录就是 `ADMINI~1`）时解析结果与行里的字符串不同，被隔离的目录显示成普通的「信任此文件夹」。改为与 `clearQuarantine` 的删除判定完全一致（解析后的路径 + 原样路径），保证「标记它的」正好是「信任后解除的」；不重新解析行里的路径，避免跟随 junction 误删别的目录的隔离记录。补单测「a row stored as typed marks the folder, and trusting lifts it」 | [~] |
| W57 | P0 | 用户报告的启动回归（`npm run desktop` 报「Local service startup timed out (45 seconds)」，每次失败留下一个 `web --daemon` 进程）。根因：round 8 让 `readWebRecord` 每读一次 `web.json` 都同步起 PowerShell 查 DACL（空闲约 1.1 秒，测试套件压机时撞 20 秒超时），而 `ensureBackground` 每 200 毫秒轮询它。第一次修复（每个文件版本只查一次）在机器忙时仍会超时，因为每次握手还是要等 1–2 次同步 PowerShell；用户重试时后端正在跑全量测试，再次失败。最终修复：启动路径不再依赖 PowerShell——`store.ts` 新增异步的 `fileRestrictedWithin(file, budgetMs)`（超时即「未证实」）；`web.ts` 把「读记录」与「验权限」拆开，只对上一次运行留下的记录做一次有 3 秒预算的检查（先 ping 再查，查不到就新起服务），轮询里对新守护进程写的记录不再检查（它在写入前已施 ACL，施不上就退出）；守护进程退出后循环立即结束。顺带修 `--background` 失败时退出码仍为 0（reviewer round 8 P2），以及桌面主进程把含 token 的地址打进 stderr（guard round 8 P3）。round 9 复审后补（guard P2：握手会把新出现的 `web.json` 当成自己启动的服务写的，可被诱导加载伪造地址）：握手地址只取自子进程 stdout 的管道，循环里不再读共享文件；复用旧记录前先做一次不带 token 的探测（服务答 403）再验权限；预算到期终止检查进程；握手失败时停掉本次启动的守护进程 | [~] |

> W22/W23：巡检 37/38（唯一失败是已登记的 pty 偶发项）与独立复核（PASS，0 阻塞）都已过；协议真正生效（含 Responses 适配器）由 `ai-app` 落地，见 `docs/plans/next-features.md`。

> W33/W34 的实现约束（已读代码）：vendored 的 `AttachmentUpload`（`components/motion/attachment-upload.tsx`）**没有**「隐藏拖放区」或「从外部触发选择框」的 prop——文件 input 是内部 `useRef`，`ref` 不外传，`classNames.dropzone` 只能改样式。三个做法：(a) 用 `classNames.dropzone` 隐藏拖放区，再在外层 wrapper 里 `querySelector('input[type=file]').click()` 触发（最小，保留组件自带的体积/数量校验与行动效；依赖「组件内始终有 file input」这一约定，用巡检断言兜底）；(b) 自己放隐藏 input + 受控 `value`/`onValueChange` 喂列表（要自己造 `AttachmentUploadItem`，重复内部的 kind 推断与 objectURL 生命周期）；(c) 给 vendored 文件加 `hideDropzone` + 外部触发 prop（会改 vendored 代码，下次同步 beUI 要重打补丁）。建议 (a)，(b)/(c) 作为退路。

> 顺带发现既有缺陷（归入 W34）：`App.tsx` 没有接 `onRemove`，`api.removeAttachment` 从未被调用——在列表里删掉一行只改前端，服务端附件还在。需要用 `api.addAttachment` 返回的服务端 id 建「前端行 → 服务端附件」映射，再在 `onRemove` 里删。

> `[~]` = 已改未审；转 `[x]` 需 `test-changed` 复跑验证并经独立审查。

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1–W4 | 界面缺陷探针全 PASS；构建与既有测试通过 |
| 2 | W5–W7 | beUI 组件接线可用；skills 读取顺序与 hooks/命令测试 PASS |
| 3 | W8–W11 | MCP/PTY/Git/rewind 模块测试 PASS 并接入服务 |
| 4 | W12–W13 | 内核对齐与附件/搜索/面板测试 PASS |
| 5 | W14–W16 | CLI 子命令与信任提示可用；打包配置可构建（未签名） |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 窗口外观与窗口控制 | modified | `desktop/main.js`、`desktop/preload.js`、`desktop/renderer/src/` |
| 侧栏折叠态布局 | modified | `desktop/renderer/src/App.tsx` |
| 空状态文案 | modified | `desktop/renderer/src/App.tsx`、`desktop/renderer/src/i18n.tsx` |
| 设置页模型输入 | modified | `desktop/renderer/src/App.tsx` |
| 系统提示包含 skills | added | `src/agent.ts`、`src/skills.ts` |
| agent 可用工具集合 | modified | `src/agent.ts`、`src/mcp.ts` |
| 终端面板 | modified | `src/terminal.ts`、`src/pty.ts`、`src/server.ts` |
| Git 面板写操作 | added | `src/git.ts`、`src/server.ts` |
| 会话回滚/分支 | added | `src/snapshots.ts`、`src/controller.ts` |
| 上下文压缩 | modified | `src/agent.ts` |
| 消息附件 | added | `src/controller.ts`、`src/server.ts`、`desktop/renderer/src/` |
| CLI 命令集 | added | `src/cli.ts`、`src/stats.ts`、`src/doctor.ts`、`src/gc.ts`、`src/update.ts`、`src/tui.ts` |
| composer 底行的回形针按钮 | removed | `desktop/renderer/src/App.tsx:1412` |
| 附件添加入口（改为直接弹系统选择框，不再显示拖放区） | modified | `desktop/renderer/src/App.tsx:1337`、`desktop/renderer/src/App.tsx:1381` |
| 待发送附件的删除（服务端同步，今天未接线） | added | `desktop/renderer/src/App.tsx:1339` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 自绘标题栏与窗口按钮 | 启动桌面；点击最小化/最大化/关闭 | 窗口无原生标题栏，按钮生效，拖拽区可移动窗口 | 桌面冒烟探针（`NEXON_DESKTOP_PROBE=1`） | PASS（titleBar=true、captionButtons=3、menus=4） |
| 2 (W1) | macOS 分支 | 平台为 darwin 时创建窗口 | `titleBarStyle: hiddenInset`，不绘制自绘窗口按钮 | 单元/探针（平台分支断言） | N/A（仅 Windows 主机，macOS 分支未运行） |
| 3 (W2) | 收起与展开 | Ctrl+B / 点击图标 | 收起后左上角为展开图标且不遮挡标题 | 冒烟探针 | PASS（sidebar=false、expand=true、headerText 完整） |
| 4 (W3) | 空状态 | 无会话时打开页面 | 只有一个 logo 与一条 slogan，无重复 Nexon | 冒烟探针（文本计数） | PASS（`Nexon 写下任务，看它动手。`） |
| 5 (W4) | 设置页模型输入 | 打开设置 → 模型 → 输入新值 | 输入可编辑、失焦保存、重开回显 | 冒烟探针（真实键事件） | PASS（`auto/hy4flash-free` → `…XY`） |
| 6 (W5) | beUI 组件接线 | 打开命令面板、设置页、面板 | 组件渲染且无控制台错误 | 冒烟探针 + 构建 | PASS（`npm run build:renderer` exit 0；探针 `panel.title=文件`、`panel.text=文件 . 这个文件夹是空的。`；设置页与模型输入正常） |
| 7 (W6) | skills 读取顺序 | 同时存在 `~/.nexon/skills` 与 `~/.agents/skills` 同名 skill | 取 `~/.nexon/skills`；仅后者存在时取后者 | 单元测试 | PASS（`tests/skills.test.ts` 14/14） |
| 8 (W7) | hooks 与用户命令 | 配置 hook 与命令文件 | 列表可见、命令可执行、hook 触发 | 单元测试 | PASS（同上，含 blocked/超时/展开/项目级信任门/SessionStart+TurnEnd/输出上限） |
| 9 (W8) | MCP stdio/HTTP | 启动本地 stdio 服务器与 HTTP 服务器 | 工具列表可见、可调用、失败可见 | 单元测试（内置 stdio/HTTP 测试服务器） | PASS（`tests/mcp.test.ts` 16/16，含未信任不启动、项目级拿不到父进程环境；参数透传 `tests/tool-arguments.test.ts` 8/8） |
| 10 (W9) | 终端 | 启动终端；`cd`、环境变量、`resize` | 状态跨命令保持；pty 可用时支持全屏程序 | 单元测试 | PASS（`tests/pty.test.ts` 7/7，Windows/ConPTY） |
| 11 (W10) | Git 写操作 | stage → commit → branch → stash | 仓库状态符合预期，失败有可读错误 | 单元测试（临时仓库） | PASS（`tests/git.test.ts` 19/19，含字面 pathspec、继承 GIT_DIR 隔离、全 scheme 脱敏、暂存新文件 discard） |
| 12 (W11) | rewind | 改文件后回滚到快照 | 工作区恢复，快照列表可查 | 单元测试（临时仓库） | PASS（`tests/snapshots.test.ts` 含 gitignore 感知守卫） |
| 13 (W12) | 压缩/轨迹/回退/推理强度/模型发现 | 触发上下文溢出；断流；列模型 | 压缩事件与摘要、轨迹条目、回退成功、模型列表返回 | 单元测试（脚本化 provider） | PASS（`tests/provider-extra.test.ts` 15/15；接线 `tests/wiring.test.ts` 8/8：轨迹、脱敏、回退、推理强度、模型发现） |
| 14 (W13) | 附件/搜索/面板 | 发送带图片消息；全文搜索；任务面板 | 附件进入消息并可预览；搜索命中；面板渲染 | 单元测试 + 冒烟 | PASS（`tests/attachments.test.ts` + `tests/search.test.ts` + `tests/wiring.test.ts` 附件接线；探针中文件面板渲染真实数据） |
| 15 (W14) | CLI 子命令 | `stats`/`doctor`/`gc`/`update`、TUI 启动 | 输出正确、退出码 0；TUI 可进入与退出 | 命令 | PASS（`tests/cli-extras.test.ts`、`tests/tui.test.ts`、`tests/wiring.test.ts` CLI 子命令用例） |
| 16 (W15) | 打包配置 | `electron-builder` 配置校验 | 配置可解析、产物可生成（未签名） | 命令 | PASS（`electron-builder --dir --win` 产出 `release/win-unpacked/Nexon.exe`） |
| 17 (W16) | 信任提示 | 打开未信任目录 | 出现确认；拒绝后不执行命令 | 单元测试 + 冒烟 | PASS（`tests/server.test.ts` 新增用例；13/13；项目级 MCP 与 hooks 同样受信任门约束） |

| 18 (W33) | 底行无回形针 | 打开会话看 composer 底行 | 只有 `+` → 权限选择（计量条在右）；待发送数量角标在 `+` 上 | 桌面巡检 `composer` 步（同步改 `ordered` 断言） | PASS（巡检 31：41 步 41 通过） |
| 19 (W34) | 附件直接弹选择框 | 点「+」→ 点「从这台电脑添加文件」 | 立即触发系统文件选择框；页面上不出现「拖放文件或浏览」区域；选完文件后待发送列表出现该文件 | 桌面巡检 `addContext` 步：给 `input[type=file]` 的 `click()` 打桩记录调用，再合成 `change` 事件注入文件（原生对话框本身不可驱动） | PASS（巡检 31：41 步 41 通过） |
| 20 (W34) | 附件删除同步服务端 | 在待发送列表里删掉一行 | `GET /api/sessions/:id/attachments` 不再包含它，角标数减一 | 巡检 + 接口断言 | PASS（巡检 31：41 步 41 通过） |

| 26 (W40) | 通知卡片可点 | 光标在卡片矩形内 / 外 | 窗口分别接收点击与穿透；非通知窗口的 `notice-open` 被拒；非法矩形被忽略 | `npx tsx --test tests/notice-window.test.ts` | PASS（2/2） |
| 27 (W41) | 停用后再启用 | 巡检里连点两次开关 | 服务端回到 `enabled !== false` | 桌面巡检 `providers` 步 | PASS（巡检 31，`enabled: true`） |
| 28 (W42) | 展开态三角朝上 | 打开模式菜单、上下文计量面板、todo 列表 | 三者展开时三角都朝上；菜单在 chip 上方 | 动效探针 `chevronsOpen` | PASS（探针 12：10 步全绿） |
| 29 (W42) | todo 向上展开 | 折叠再展开 todo 列表 | header 与 composer 的 y 不变，列表出现在 header 上方 | 动效探针 `chevronsOpen`（`listSide: above`、`headerMoved: false`、`composerMoved: false`） | PASS |
| 30 (W43) | in-progress 环旋转 | 计划到达后采样 1.4s | 环的 `transform` 出现多个不同角度 | 动效探针 `todoRing`（12 个角度） | PASS |
| 31 (W44) | 关于整卡倾斜 | 指针移到对话框右上 | `[role=dialog]` 自身带 `rotateX/rotateY`，内部没有倾斜元素 | 动效探针 `about`（`rotateX(4.01726deg) rotateY(3.99554deg)`）+ 巡检 `about` 步 | PASS |
| 32 (W46) | transform 动画不是跳变 | 打开模式菜单并在 600ms 内每 40ms 采样 | 三角经过多段中间角度 | 动效探针 `transformMotion`（9 段） | PASS |
| 33 (W48) | 默认模型是供应商的设置 | 在供应商详情里把 `tour-model` 设为默认 | 模型行出现「默认」标记；`GET /api/providers` 该行 `defaultModel === 'tour-model'` | 桌面巡检 `providers` 步 | PASS（巡检 37：40 步 40 通过） |
| 34 (W48) | 页面只剩供应商列表与推理强度 | 打开「模型与供应商」 | 卡片恰为「供应商」「新会话」两张；不存在 `model-input`；供应商在前 | 桌面巡检 `reasoningEffort` 步 | PASS |
| 35 (W49) | 目录无分组且可搜索 | 点「添加供应商」 | 分组标题数 0；34 条预设 + 自定义卡平铺；搜 `deepseek` 剩 2 条，搜不存在的名字出现无匹配，清空恢复 | 桌面巡检 `providers` 步 + 冒烟探针真实按键 | PASS |
| 36 (W51) | 标题栏菜单是库组件 | 打开文件菜单 / 帮助菜单 | 菜单项数正确，选择后执行，Esc 关闭 | 桌面巡检 `menus` / `about` / `help` 步 | PASS |
| 37 (W52) | 设置窗口的焦点陷阱 | 设置打开后连按 8 次 Tab | 焦点始终在窗口内，末尾绕回第一个 | 桌面巡检 `settingsFocus` 步 | PASS（修库前 8 次里有 1 次落到窗口外） |
| 38 (W55) | 打包 exe 的图标 | `npx electron-builder --win --dir --config electron-builder.yml` 后读 `release/win-unpacked/Nexon.exe` 内嵌的 256px 图标 | 采样点与 `desktop/build/icon.png` 相同，64×64 缩略的平均通道差接近 0 | `.devflow/tmp/exe-icon.ps1`（`PrivateExtractIcons` 取 256px 成员，与参考图逐通道比较） | PASS（exit 0；修后采样点 `#25282D` / `#F8F7F2` 与参考一致、平均差 0.95；修前 12-04 的产物采样点与 `electron.exe` 逐项相同、平均差 42.4） |
| 39 (W54/W56) | 被隔离目录的横幅 | 巡检在 `NEXON_HOME/quarantine.json` 写入当前临时目录的隔离行后打开该目录的会话 | 横幅标题是「此文件夹已被隔离」、`data-quarantined="true"`；点信任后隔离行消失 | 桌面巡检 `projectTrust` 步（`quarantineShown` / `bannerTitle` / `lifted`）+ `tests/trust-guard-round7.test.ts` | PASS（巡检 39：40 步 40 通过；修 `isQuarantined` 前巡检 38 为 39/40，`bannerTitle` 是普通的「Trust this folder?」） |
| 40 (W57) | 桌面能启动 | `npm run desktop` 的等价命令（`electron .`） | 页面加载出标题「Nexon」、stderr 无启动报错；服务起不来时 `--background` 非 0 退出且快速失败 | 实际拉起应用并通过调试端口读页面标题（验证后按进程号关闭）；`tests/web-background.test.ts`、`tests/web-record.test.ts`；reviewer 的 `web-exit.sh` 探针 | PASS（修前：用户三次启动均超时，每次留下一个 `web --daemon` 进程；第一次修复只把每轮轮询的检查减到一次，机器忙时仍超时。最终版：全量测试套件压机、CPU 85–96% 时用真实流程冷启动 3.7 秒出现标题「Nexon」，空闲时冷启动 2.5 秒，已有服务时握手 1.5–1.8 秒；`web-record` + `web-background` 全部通过；探针退出码 0 → 1、耗时 45s → 1s） |
| 41 (W57) | 握手不采用共享文件里的地址 | 用 `NEXON_CLI` 指向一个假守护进程：往 `NEXON_HOME` 写一条不受保护、指向本地另一台服务的记录，然后退出，从不宣告地址 | `--background` 非 0 退出，stdout 不含伪造地址，被指向的服务 0 次命中 | `tests/web-background.test.ts`「takes the address from the daemon it started, not from a record planted in the home」 | PASS（guard 在 round 9 用同样的手法让旧实现采用了伪造地址） |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `npx tsx --test tests/*.test.ts`（排除 integration）
- `npm run build`
- `node desktop/scripts/smoke.js`（设置 `NEXON_DESKTOP_SMOKE=1` 与相应探针变量）

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 安装包签名与公证 | 需要证书与凭据 | 用户提供证书后 |
| ChatGPT/Copilot OAuth 登录 | 需要官方 client id 与回调域名 | 有凭据后 |
| 项目级 skills/commands 单文件大小上限 | 需要在读取层加限制并只解析 frontmatter | 下一轮安全加固 |
| pty 缓冲改为字节上限 | 现有按块数上限在高速输出下仍可能占用过多内存 | 下一轮 |
| 后端用户可见字符串统一语言 | 界面已六语言，后端错误字符串仍中英混排 | 下一轮 |
| `git.ts` 与 `trace.ts` 两套脱敏合并 | 行为已对齐，合并属重构 | 下一轮 |
| 已删除会话没有恢复入口 | 删除是移入 `~/.nexon/trash/`，但渲染层没有回收站界面；右键菜单的「删除」仍是单击即删（悬停按钮有两步确认） | 需要恢复功能时：加回收站视图，并让菜单项也走确认 |
| 「打开文件夹」的原生选择器无法被巡检驱动 | 侧栏按钮与 Ctrl+O 都走 `bridge().pickFolder()`（系统对话框）；巡检只覆盖命令面板那条路径 | 需要覆盖时：给 `pickFolder` 注入桩（先确认 contextBridge 对象可写） |

| 拖放文件到 composer | 用户要的是「点一下直接弹选择框」；隐藏拖放区后拖放入口随之消失，重新支持需要额外接线 | 用户要拖放时 |
| 原生文件选择框本身无法被巡检驱动 | 与既有 `pickFolder` 那条同因；巡检只能验证「点击触发了选择框」与「选完文件后的列表」 | 需要端到端覆盖时：给文件选择注入桩（先确认可写） |

## 独立审查
| 轮次 | 审查者 | 结论 | 记录 |
|---|---|---|---|
| 1 | reviewer | REQUEST_CHANGES（1 × P1）→ 已修 | `.devflow/desktop-chrome-and-parity/review-round1.md` |
| 1 | guard | BLOCKED（1 × P0 + 2 × P1）→ 已修 | `.devflow/desktop-chrome-and-parity/review-round1.md` |
| 2 | guard | 进行中（只审本轮安全 diff） | `.devflow/desktop-chrome-and-parity/review-round2.md` |
| 3 | reviewer | PASS（0 阻塞；3 × P2 + 9 × P3）→ P2 与 6 个 P3 已修并复验 | `.devflow/desktop-chrome-and-parity/review-round3-ui.md` |
| 4 | reviewer | REQUEST_CHANGES（1 × P1、3 × P2、4 × P3）→ 全部已修（W24–W30） | `.devflow/desktop-chrome-and-parity/review-round4-ui.md` |
| 5 | guard | 进行中（只审 round 5 安全修复的新增 diff） | `.devflow/next-features/review-guard-round1.md` |
| 5 | reviewer | APPROVE_WITH_COMMENTS（0 × P1、3 × P2、7 × P3、8 × nit）→ P2 与 6 个 P3 已修 | `.devflow/desktop-chrome-and-parity/review-round5-ui.md` |
| 6 | reviewer | APPROVE_WITH_COMMENTS（0 阻塞；2 × P2、14 × P3）→ 界面侧已修（W47），后端侧交 `backend` | `.devflow/desktop-chrome-and-parity/review-round6.md` |
| 6 | guard | NEEDS WORK（1 × P1、4 × P2、8 × P3）→ P1/P2 与低成本 P3 交 `backend` 修复并补「第二次运行必须拒绝」的测试 | `.devflow/desktop-chrome-and-parity/review-round6.md` |
| 7 | reviewer | APPROVE_WITH_COMMENTS（0 阻塞；2 × P2：篡改写失败路径 fail-open、定时任务缺 home 重叠检查；P3：`web.json` 写入顺序、scratch 被 CLI 误拒、动效探针三处绑定实现、realpath 无迁移说明）→ 界面侧已修（W53、todo 向上时的内边距、`preserve-3d` 死属性），后端侧交 `backend` | `.devflow/desktop-chrome-and-parity/review-round7.md` |
| 7 | guard | NEEDS WORK（1 × P1：篡改写失败时隔离记录完全丢失；4 × P2：并发写丢记录、隔离表读失败当成空表、定时任务缺 home 重叠检查、`web.json` 先写 token 后收紧 ACL；P3 若干）→ 全部交 `backend`（round 8），修完需再复审 | `.devflow/desktop-chrome-and-parity/review-round7.md` |
| 8 | reviewer | APPROVE_WITH_COMMENTS（0 阻塞；round 7 的 4 × P2 机制上均闭合，真并发探针 48/48 无丢失；6 × P2：`--background` 失败退出码仍为 0、`recordTamper` 兜底删除不持锁可被回滚、`patch` / `writeUiState` / `writeProjects` 读在锁外、并发测试实际串行、大小写用例在 POSIX 必败、已有会话模型被默认值覆盖）→ 退出码已修（主会话），前四项交 `backend`（round 9），会话模型留给 composer 模型切换任务 | `.devflow/desktop-chrome-and-parity/review-round8.md` |
| 8 | guard | APPROVE_WITH_COMMENTS（无 P0 / P1；round 7 的 P1 与 4 × P2 均实测闭合；3 × P2：无人值守策略只靠文本且 scratch 豁免让工作目录落在 `NEXON_HOME` 内、被停用的默认模型仍会被请求、隔离行原样路径比对单向；P3：日志里的 token、锁的陈旧判定与同步阻塞、并发测试串行、调度器落盘失败、损坏隔离表被静默清空、POSIX 默认 umask）→ 停用的默认模型、改名保留现场交 `backend`（round 9），token 脱敏已修（主会话），scratch 与 `NEXON_HOME` 的关系需产品裁决，单向比对有意不改 | `.devflow/desktop-chrome-and-parity/review-round8.md` |
| 9 | reviewer | APPROVE_WITH_COMMENTS（round 8 的 P2-1 至 P2-5 全部闭合并有运行证据；兜底只在撤销信任失败时执行被判为正确；启动修复机制成立；4 × P3：同步 SID 查询推迟预算、到期不终止检查进程、`usableDefault`「无测试」（不成立，`provider-resolve.test.ts:340` 已有）、`recordTamper` 最坏阻塞 15 秒）→ 前两条已修，后两条不改 | `.devflow/desktop-chrome-and-parity/review-round9.md` |
| 9 | guard | APPROVE_WITH_COMMENTS（round 8 的 6 条处置逐条闭合；**1 × P2**：握手把新出现的 `web.json` 当成自己启动的服务写的，可诱导桌面加载伪造地址；3 × P3：先发 token 再验权限、3 秒预算不是硬上限、损坏隔离表先于信任写盘被移走；nit：对话框未脱敏、`process.exit` 可能截断输出、并发测试墙钟屏障、全禁用 profile 静默回落）→ P2 与三条 P3、前三条 nit 已修，最后一条记录为后续项 | `.devflow/desktop-chrome-and-parity/review-round9.md` |

## Rollback
- 界面批次可整体 revert（`desktop/main.js`、`desktop/preload.js`、`desktop/renderer/`）。
- 后端新模块均为新增文件；接线集中在 `src/server.ts`/`src/controller.ts`/`src/agent.ts`，回滚时一并 revert。
- 终端：pty 不可用时自动回落到既有管道 shell，不影响既有行为。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| UI 重排（用户五条指令） | 2026-12-04 | W17–W21：帮助菜单两项 + 关于弹窗倾斜；设置 7 页 + 记忆按项目 + 死键清理；侧栏顶部功能/项目树/时间分组对话/底部设置；定时任务主区视图；composer 计量条。渲染层 tsc 0 / oxlint 0（195 文件）；字符串测试 8/8（含新增 `aiSidebar` 命名空间一致性）；硬编码审计页面文件 0 命中；`npm run build` exit 0 | 通过 |
| 真实应用巡检 | 2026-12-04 | `NEXON_DESKTOP_SMOKE/TOUR/MOCK/SHOW=1` + `NEXON_BIN=mock-service.mjs`，37 步（含 `projectTree`）。逐轮结果：① 34/36（`terminal`+`terminalTabs`：pty 启动挂起）② 看门狗超时无报告（服务被 pty 启动卡住）③ **37/37 中 36/36 全通过**（`about` 悬停后 `rotateX(4.07deg) rotateY(3.99deg)`；`help` 5+10；`settingsPages` 7 页；`contextMeter` 打开/折叠；`memory` 按项目增删；`schedules` 侧栏入口 + 手动运行后行刷新）④ 35/36（`plan`：待办折叠时按页面文本找不到标题 → 改为同时核对会话状态）⑤ 35/36（`terminal` 再次挂起）⑥ 35/37（`terminalTabs` 挂起；`projectTree` 当时按「项目里应已有会话」断言，而按设计「新建对话」落在非项目暂存目录 → 改为走项目行菜单新建）⑦ 33/37（`about`/`help`/`updates`/`contextMeter`：渲染进程动画帧被节流，弹簧不动、退出动画不完成；同样四步在前四轮均通过） | UI 部分通过；两类环境性不稳定项见 `docs/plans/next-features.md` 的 Deferred |
| 决定留待用户 | 2026-12-04 | ① 关于弹窗的仓库地址：仓库无 remote、`package.json.repository` 为空，`REPOSITORY_URL` 留空且该行不渲染；② 工作台「服务健康」面板（Alt+5）按「设置里不该有」只从设置与帮助菜单移除，面板本身保留 | ① 用户决定：仓库地址暂不需要，等整体完成再统一做（保持留空）；② 用户决定：服务健康面板去掉，已按 W24 删除 |
| 侧栏平铺 + API 格式 | 2026-12-04 | W22/W23：侧栏去掉项目树与时间分组，改为单一会话列表（标题 / 所属项目 / 相对时间，悬停删除二次确认），顶部新增「打开文件夹」；供应商协议下拉改为三项 + 端点路径。渲染层 tsc 0 / oxlint 0（195 文件）；字符串测试 13/13；硬编码审计 0 新增命中；巡检 **39 步 38 通过**（唯一失败是已登记的 pty 偶发项）：`sidebar` nav=3 + 平铺列表 + 无时间分组；`projectSession` 项目会话进列表并打开该目录；`approvals` 三条审批路径；`sessionDelete` 悬停删除的两次点击 | 通过；独立复核 PASS（0 阻塞） |
| 用户六条痛点 + 去掉服务健康 | 2026-12-04 | W24–W30：权限菜单（图标 + 名称 + 说明 + 选中打勾，宽 18rem 不换行）；计量条与模型菜单移到发送按钮前；暂存会话默认信任（`isScratch`）；面板切换改为右侧展开栏；侧栏重复 logo 去掉并接入 `desktop/build` 新 logo 全套；消息行/气泡 `animateIn`（仅新行）、「文件已变更」改 beUI `ToolResult`；服务健康面板与路由删除。顺带修掉页面「视图」菜单面板项失效（`workbench:<id>` 无人解析）与 Alt+N 编号错位。验证：渲染层 tsc 0 / oxlint 0（194 文件）；核心 tsc 0；字符串与信任测试 15/15；策略与调度 22/22；`npm run build` exit 0；真实应用巡检 **39 步 39 通过**（`headerMenus` 启动栏 8 项且条目能打开面板；`composer` 权限菜单 4 项各两行、切换后恢复、底行实测顺序 权限 → 附件 → 计量条 → 模型 → 发送；`trust` 无横幅；`about` 倾斜 `rotateX(4.07deg) rotateY(3.99deg)`、帧率 120；`contextMeter` 2%） | 通过；独立审查进行中 |
| 用户要求 2–5：关于弹窗、composer「+」、供应商两栏页 | 2026-12-05 | W31 关于弹窗（删 FreeHand/MIT 与 UI 架构段，六语言改成介绍 + 想法两段，底部 `Jochen · 2026`）；W32 composer 底行 `+` → 回形针 → 权限，点「+」在 composer 上方展开添加面板（搜索、本机文件、技能列表、页脚提示），选技能写前导 `$name`（后端 `expandSkill` 展开，新增 `tests/skill-expand.test.ts` 端到端证明）；供应商页改两栏（左侧档案、右侧预设目录或档案设置），后端加模型条目属性 / 档案 `enabled` / 29 条模板分三组 / 按协议推导模型列表地址 / 上下文窗口取模型值，26 条预设补官方取 Key 链接（逐条核实出处）。reviewer round 5：3 × P2 + 6 × P3 已修、1 × P3 取舍接受；guard round 6–8：1 × P1（我上一轮引入的 `git -c` 回归）+ 6 × P2 + 7 × P3 全部已修。验证：渲染层 tsc 0 / oxlint 0（197 文件）；核心 tsc 0；定向安全测试 49/49；provider 相关 78 项 76 通过 0 失败 2 跳过；`npm run build` exit 0；真实应用巡检 **41 步 41 通过**（`addContext` 面板在 composer 上方、技能选中写入 `$tour-skill`、附件行交回文件选择器；`composer` 4 行名称单行且勾在行内；`providers` 30 张预设卡 / 3 个分组 / 写密钥 / 测试连接 / 获取模型报错 / 停用开关 / 手工加模型 128K / 删除；`projectTrust` 未信任项目会话弹横幅、点信任后消失；`terminal` 2.2s、`terminalTabs` 4.9s；`about` 帧率 124） | 通过 |
| 用户新三点 + 通知弹窗 + 供应商开关竞态 | 2026-12-05 | W33–W41：底行去回形针、附件直接弹系统选择框、待发送列表删除同步服务端（W33/W34，删掉拖放区与 `AttachmentUpload`）；顶部一行会话标题且标题跟随任务（W36，核心 `titleLocked` + `tests/session-title.test.ts`）；标题栏 logo 悬停显示展开/收起侧栏图标（W37，参考 `D:\codes\coding-usage`）；右侧栏用左侧栏同一套 `SIDEBAR_MORPH_TRANSITION`、开关移到标题栏、终端改底部停靠（W38/W39，`panels/right-column.tsx`、`panels/terminal-dock.tsx`；隐藏的停靠面板不为新会话起 shell；右侧栏收起动画结束后卸载内容）；54 处原生 tooltip 换 beUI `Tooltip`（W35，`components/tooltip-button.tsx`，`builder` 执行、主会话核对）；通知弹窗点击穿透判定移到主进程 + 关闭按钮改 CSS 提示（W40，`tests/notice-window.test.ts` 2/2）；供应商开关乐观更新（W41）。验证：渲染层 tsc 0 / oxlint 0（201 文件）；核心 tsc 0；全量 402 项 399 通过 / 2 跳过 / 1 失败（既有 `tests/integration.test.ts`；`tests/todo.test.ts` 在一次全量里失败过，单独 9/9、重跑全量通过）；`npm run build` exit 0；真实应用巡检 **41 步 41 通过**（`about` 帧率 122；`providers` 35 张卡 / 2 个分组 / 停用再启用；`terminal` 2.4s、`terminalTabs` 4.2s；`projectTrust` 通过，临时目录清理仍被 Windows 占住、已降级为记录） | 已改未审：等统一独立审查（`reviewer` + `guard`） |
| 用户新三点（三角方向 / 关于整卡倾斜 / 会话区动效）+ 审查 round 6 | 2026-12-05 | W42–W47：展开态三角一律朝上（模式 chip 受控 `open` + 旋转；`context-meter.tsx` 展开态恒 `rotate-180`，本地偏离 beUI 并已注释；`todo-list.tsx` 新增 `direction="up"`，`edge="top"` + `flex-col-reverse`，header 与 composer 都不动）；todo 的 in-progress 环改 CSS `animate-spin`（根因：包住行的 `AnimatePresence initial={false}` 屏蔽子元素 `initial`，行挂载即 in-progress 时环从 360° 起步，motion 的 `canAnimate()` 判定关键帧全等后把动画变瞬时并清掉 `repeat`）；关于弹窗整卡倾斜（`useTilt()` + `CenterMorphModalContent.panelProps`，对话框表面自己带 transform，内部不再有倾斜元素）；vendored 组件与线上 registry 核对（106 文件 93 逐字一致；13 处差异是线上新增注释或本地有意改动；同步 `tooltip.tsx` 简写用法的 `asChild`）；新增动效探针 `desktop/scripts/motion-probe.js`（10 步）+ `NEXON_MOCK_DELAY_MS` + smoke 运行关闭 Windows 遮挡检测（否则被遮挡的窗口帧循环停摆，motion 动画全部读成「跳到位」）；reviewer round 6 界面侧修复（附件 stale id 守卫、右侧栏卸载改 `onAnimationComplete` + 1500ms 兜底、停靠终端不传旧 `cwd`、删 `SidePanel` 死 prop、`IconButton` 复用 `TooltipButton`、`TooltipButton` 改 `asLabel`、「+」可访问名带数量、`api.ts` 删 `docs`）。验证：渲染层 tsc 0；`npm run build` exit 0；动效探针 **10 步全绿**（146 fps；`todoRing` 12 个角度；`transformMotion` 9 段；`listSide: above`、`headerMoved: false`、`composerMoved: false`；`about` 表面 `rotateX(4.01726deg) rotateY(3.99554deg)`、内部无倾斜）；真实应用巡检 **41 步 41 通过**（`about` 帧率 126、整卡倾斜；`sessionDelete` 改按 `data-testid` + `aria-labelledby` 读名后通过；`projectTrust` 临时目录清理仍 EBUSY、已降级为记录）。巡检 32 先失败一步：`TooltipButton` 改用 `asLabel` 后不再带 `aria-label`，巡检按 `button[aria-label]` 找不到侧栏删除按钮——已给该按钮加 `data-testid="session-delete"`，巡检改按 testid 找、名字按 `aria-labelledby` 读 | 已改未审：后端/安全侧（guard P1 + P2 + 低成本 P3、reviewer 后端条目与三条测试缺口）由 `backend` 修复中 |
| 供应商页去 ZCode 化 + 新图标 + 组件库完整检查 + 审查 round 7 | 2026-12-05 | W48–W55：供应商页移除顶部「模型」「连接」两张卡，默认模型成为供应商设置；目录去掉「官方 / 其他」改为平铺 + 搜索；`render-icon.js` 改为渲染 `nexon-app-icon.svg`，`icon.png` 重新生成；打包 exe 图标（`electron-builder.yml` 由 `signAndEditExecutable: false` 改为 `signExecutable: false`，原选项连往 exe 写图标也一并跳过）；标题栏菜单从手写下拉改为 beUI `DropdownMenu`，自有代码里的原生 `<button>` 清零；设置窗口接入 `useFocusTrap`，并修正库 `focusablesIn()` 把断点隐藏控件算作可聚焦的缺陷（本地偏离，已注释）；`ConfirmIconButton` 改 `asLabel`；动效探针去过拟合；信任横幅区分被隔离。round 7 审查：`reviewer` 无阻塞，`guard` NEEDS WORK（篡改写失败路径 P1 + 并发写丢记录等 4 × P2）→ 全部交 `backend`（round 8，进行中），连同供应商页的后端配套（新会话模型改为供应商默认模型优先、`defaultModel` 可清空、模板删 `group`）。验证：渲染层 tsc 0 / oxlint 0（201 文件）；字符串测试 13/13；巡检 **40 步 40 通过**（新增 `settingsFocus`；`providers` 步：35 张卡无分组、搜索 2 条 / 无匹配 / 恢复、默认模型写入服务端）；动效探针 **10 步全绿**；冒烟探针的真实按键改测目录搜索通过；`electron-builder --win --dir` exit 0，新 `Nexon.exe` 内嵌的 256px 图标与新 logo 采样点一致（64×64 平均通道差 0.95；修前的产物与 `electron.exe` 逐项相同、平均差 42.4） | 已验证：round 8 复审中 |
| round 8 后端回报后的验证 | 2026-12-05 | `backend` 交回：篡改记录两次独立写入 + 兜底清空信任表（CLI 两次都失败时退出码 4 并提示手动处理，定时任务写 `lastError` 并停用）；`trusted.json` / `quarantine.json` / `settings.json` / 会话 `info.json` 改唯一临时名 + `wx` + 跨进程锁；隔离表损坏视为既不受信任也被隔离；定时任务补 `NEXON_HOME` 重叠检查；`web.json` 先 ACL 后写 token；会话状态新增 `quarantined`；桌面新会话模型改为供应商默认模型优先并写进会话 override；模板与接口删 `group`。主会话抽查：`recordTamper` 四种写入组合、`sessionProvider` 的 `preferDefaultModel`、`controller.state()` 的 `quarantined`、CLI 退出码 3/4 与 scheduler 的 `ScheduleTamperError` 均与回报一致。验证（跑出来的）：核心 `npx tsc --noEmit` exit 0；`npm run build` exit 0；全量 `npx tsx --test tests/*.test.ts` 442 项 438 通过 / 3 跳过 / 1 失败（既有 `tests/integration.test.ts`，`ENOENT D:\root\.hermes\config.yaml`）；巡检 39 **40 步 40 通过**（`projectTrust`：`isolated` / `quarantineShown` / `lifted` 均为 true，标题「This folder was isolated」）；动效探针 **10 步全绿**；`electron-builder --win --dir` exit 0 且 exe 内嵌图标为新 logo。巡检 38 先失败一步（39/40）：被隔离目录的横幅是普通文案，根因是 `isQuarantined` 不比对原样路径（W56），修后重跑通过 | 等统一复审（`reviewer` + `guard`，round 8） |
| 审查 round 8 处置 + round 9 + 启动回归 | 2026-12-05 | round 8：两位均 APPROVE_WITH_COMMENTS、无 P0 / P1（明细 `.devflow/desktop-chrome-and-parity/review-round8.md`）。`backend` round 9：`recordTamper` 的兜底删除放进锁内、锁拿不到即报失败；`SessionStore.patch` / `updateProjects` / `updateUiState` 的读移进锁；被停用的默认模型不再被请求；并发测试改真并发并断言重叠；大小写用例按平台分叉；损坏的隔离表先改名保留现场；`notifyTamper` 改用 `sameFolder`。主会话：兜底只在撤销信任失败时执行（隔离写失败但信任已撤销时不再清空其它目录的信任）；启动回归彻底修复（W57）。验证（跑出来的）：核心 tsc 0；定向 54 项 53 通过 / 1 跳过；全量 448 项 444 通过 / 3 跳过 / 1 失败（既有 `tests/integration.test.ts`）；`npm run build` exit 0；巡检 40 **40 步 40 通过**；动效探针 **10 步全绿**（探针 15）；压机冷启动约 3 秒、空闲冷启动 2.4 秒 | 通过（round 9：两位均 APPROVE_WITH_COMMENTS、无 P0 / P1，明细 `.devflow/desktop-chrome-and-parity/review-round9.md`） |
| round 9 发现处置 | 2026-12-05 | reviewer：权限检查里的同步 SID 查询会推迟预算、到期不终止检查进程。guard：握手采用未经验证的新 `web.json`（P2，可诱导桌面加载伪造地址）、先发 token 再验权限、预算不是硬上限、损坏隔离表先于信任写盘被移走。处置：握手地址只取自子进程 stdout 管道；无 token 探测先行；SID 查询移到计时器之前并在到期时终止检查进程；表损坏时先写信任后替换；并发测试改握手屏障；恢复对话框脱敏。验证（跑出来的）：核心 tsc 0；定向 68 项 67 通过 / 1 跳过；全量 449 项 445 通过 / 3 跳过 / 1 失败（既有 `tests/integration.test.ts`，两次结果一致）；`npm run build` exit 0；巡检 41 **40 步 40 通过**；动效探针 **10 步全绿**（探针 16）；真实流程冷启动空闲 2.5 秒、压机（CPU 85–96%）3.7 秒 | 等 round 10 确认（同两位审查者，只审这一段 diff） |：等 `backend` round 8 回报后做全量验证，再统一送 `reviewer` + `guard` |
