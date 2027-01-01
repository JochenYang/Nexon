# Nexon Design System

> 本文件是 Nexon 桌面端视觉系统的**规范**（spec），不是实现。实现的事实来源是：
> `desktop/renderer/src/index.css`（Token）、`desktop/renderer/src/components/**`（beUI registry 组件）、`desktop/renderer/src/App.tsx` 等页面组合。
> 规则：**代码与本文件冲突时以本文件为准并修代码**；本文件与用户明确指令冲突时以用户指令为准并回写本文件。

- 版本：1.0.0
- 日期：2026-12-18（视觉规范最近核对；第 0 节盘点数字为 2026-12-04 历史值）
- 适用平台：Electron 桌面（Windows / Linux / macOS），同一份 CSS 变量也服务浏览器调试路径
- 技术栈：React 19 + Tailwind v4 + beUI（`@beui` shadcn registry）+ motion + lucide-react

---

## 0. Discovery Notes（现状盘点）

| 项 | 结论 |
|---|---|
| Token 来源 | `desktop/renderer/src/index.css`：`@theme inline` 暴露 Tailwind 工具类，`:root` / `.dark` 定义 shadcn 语义变量 + Nexon 纸墨色 |
| 组件来源 | beUI registry（`src/components/agents/*`、`src/components/motion/*`、`src/components/ui/*`），`components.json` 声明 `@beui` registry |
| 图标来源 | `lucide-react`（唯一来源）；品牌标记为自绘 SVG（`Brand.tsx`） |
| 字体 | `MiSans Latin` + `MiSans`（UI，随应用打包，`Geist Variable` 为回退）+ `JetBrains Mono`（代码，回退到系统等宽）；字体来源与授权见 `desktop/NOTICE.md` |
| 主题机制 | `document.documentElement.classList.toggle("dark")` + `color-scheme`；设置项 `system / light / dark` |
| 硬编码审计 | `python <design-system-engineer>/scripts/audit_hardcoded.py desktop/renderer/src` → 107 文件 / 215 命中（hex 196、color-function 14、radius 4、shadow 1）；热点：`App.tsx` 98、`index.css` 90（Token 定义本身）、`TitleBar.tsx` 19 |
| 缺口 | ①页面层直接写 hex，未走语义 Token；②缺 z-index / spacing / motion / elevation / icon-size 档位 Token；③大量原生 `<button>/<input>/<select>` 未替换为 beUI 组件；④组件状态矩阵未逐项走查 |

**来源裁决（高 → 低）**：用户当前指令（严格使用 beUI 组件库、暖白纸主题、独立品牌） > 本文件 > 项目现有 Token/组件 > 平台规范（Windows/macOS HIG、WCAG） > 通用建议。

---

## 1. Visual Direction

### 1.1 产品与受众

Nexon 是一个「把判断还给模型、把决权留给人」的个人智能体工作台。桌面端让你在与模型长期协作时，既能放手推进任务，也能一眼看清它的思考、改动与等待你确认的边界。

- 任务特征：长时间注视、密集信息（对话流 + 工具卡 + 终端 + Git 状态）、高频键盘操作。
- 情绪目标：**纸面上的秩序感**——像在笔记本上工作：纸是底、墨是字、荧光笔只标重点。安静、克制、可长时间停留。

### 1.2 Design Principles

1. **纸与墨，不是玻璃与霓虹。** 界面底色是暖白纸；层级靠纸色深浅与细线表达，不靠大面积阴影与渐变。
2. **荧光笔只给"此刻最重要的一件事"。** 高亮色 `#ffe24a` 每屏最多一处（品牌字、主操作、当前选中）。
3. **信息密度优先于留白表演。** 工具卡、文件树、Git 列表可以密，但必须对齐到同一套间距与字号档位。
4. **状态必须可见。** 运行中 / 等待批准 / 被拒绝 / 出错，四种状态在颜色之外必须有图标或文字冗余。
5. **动效只解释变化。** 动效回答"什么变了、去了哪里"，不做入场表演；减动效设置下产品仍完整可用。

### 1.3 明确排除

| 排除 | 理由 |
|---|---|
| 其他 agent 产品的渐变与配色 | 品牌必须独立 |
| 大面积毛玻璃面板 | 与纸面质感冲突，且在低端机掉帧；模态与图片预览的遮罩另用高斯模糊压暗背景 |
| 多套图标风格混用 | 漂移最显眼 |
| 页面级自绘按钮/输入框 | 用户要求统一使用 beUI 组件库 |

---

## 2. Design Tokens

### 2.1 命名约定

- 结构：`<category>-<role>-<variant>-<state>`，段数可截断，顺序不可乱。
- category 词性：`text-` / `surface-` / `border-` / `action-` / `feedback-` / `space-` / `radius-` / `z-` / `duration-` / `easing-` / `icon-`。
- 载体：CSS 自定义属性（`--token`）+ Tailwind v4 `@theme inline` 映射为工具类（`bg-surface-default`、`text-muted-foreground`）。**不引入第二套 Token 载体**（不建 JSON/TS 主题对象）。
- 与既有约定的一致性：沿用 shadcn/beUI 的语义名（`background`/`foreground`/`card`/`popover`/`primary`/`secondary`/`muted`/`accent`/`destructive`/`border`/`input`/`ring`/`sidebar-*`），Nexon 扩展语义加 `paper`/`ink`/`highlighter`/`pen-*` 前缀。**不重命名既有 Token**。

### 2.2 Primitive（原始值，仅 Semantic 引用）

| Token | Value | 用途 |
|---|---|---|
| `--paper-100` | `#fffefb` | 浮层/卡片纸（paper-hi） |
| `--paper-200` | `#fbfaf5` | 页面底纸（paper） |
| `--paper-300` | `#f6f3ea` | 侧栏纸 |
| `--paper-400` | `#ece8dc` | 选中/悬停纸 |
| `--ink-900` | `#23262d` | 正文墨 |
| `--ink-700` | `#555d6a` | 次要文字 |
| `--ink-500` | `#9aa1ab` | 三级文字/占位 |
| `--grid-300` | `#d5dbe4` | 分隔线 |
| `--highlighter-400` | `#ffe24a` | 荧光笔 |
| `--pen-pink` | `#e6336d` | 错误/危险 |
| `--pen-blue` | `#2563eb` | 链接/焦点/运行中 |
| `--pen-orange` | `#d4560a` | 警告 |
| `--pen-purple` | `#7c3aed` | 外部/MCP |
| `--pen-green` | `#0b8f47` | 成功 |
| `--night-900` | `#16181c` | 暗色页面底 |
| `--night-800` | `#191c21` | 暗色侧栏 |
| `--night-700` | `#1d2025` | 暗色卡片/浮层 |
| `--night-600` | `#24282f` | 暗色选中 |
| `--night-line` | `#2f343d` | 暗色分隔线 |
| `--night-ink` | `#f5f2e8` | 暗色正文 |
| `--night-ink-soft` | `#a8adb8` | 暗色次要文字 |
| `--space-1..8` | `4 / 8 / 12 / 16 / 24 / 32 / 48 / 64` px | 唯一间距来源 |
| `--radius-sm / -md / -lg / -full` | `6 / 8 / 10 / 9999` px | 圆角档位（`--radius-lg` 沿用既有 `var(--radius)`=10px） |
| `--font-size-caption / -body / -subtitle / -title / -display` | `12 / 14 / 16 / 20 / 28` px | 字阶（基准 14px，公比 ≈1.2） |
| `--duration-instant / -fast / -base / -slow` | `80 / 150 / 240 / 400` ms | 动效时长档 |
| `--easing-standard / -decelerate / -accelerate` | `cubic-bezier(0.2,0,0,1)` / `cubic-bezier(0.16,1,0.3,1)` / `cubic-bezier(0.4,0,1,1)` | 曲线档 |

### 2.3 Semantic（用途；主题切换只发生在这一层）

| Token | Light | Dark | 用途 |
|---|---|---|---|
| `surface-default`（`--background`） | `--paper-200` | `--night-900` | 页面底 |
| `surface-raised`（`--card` / `--popover`） | `--paper-100` | `--night-700` | 卡片、浮层、对话框 |
| `surface-sunken`（`--sidebar`） | `--paper-300` | `--night-800` | 侧栏、面板底 |
| `surface-active`（`--sidebar-accent`） | `--paper-400` | `--night-600` | 选中项 |
| `surface-hover`（`--hover`） | `rgb(35 38 45 / .055)` | `rgb(245 242 232 / .075)` | 行、幽灵按钮悬停底 |
| `surface-hover-strong`（`--hover-strong`） | `rgb(35 38 45 / .10)` | `rgb(245 242 232 / .13)` | 描边按钮、选择框悬停底 |
| `border-hover`（`--border-hover`） | `rgb(35 38 45 / .32)` | `rgb(245 242 232 / .34)` | 描边控件悬停边 |
| `text-primary`（`--foreground`） | `--ink-900` | `--night-ink` | 正文 |
| `text-secondary`（`--muted-foreground`） | `--ink-700` | `--night-ink-soft` | 次要文字 |
| `text-tertiary` | `--ink-500` | `--night-ink-soft` | 占位、禁用、时间戳 |
| `text-inverse`（`--primary-foreground`） | `--paper-200` | `--night-900` | 反色底上的文字 |
| `action-primary`（`--primary`） | `--ink-900` | `--night-ink` | 主操作底色 |
| `action-accent`（`--accent`） | `--highlighter-400` | `--highlighter-400` | 荧光笔强调（每屏 ≤1 处） |
| `border-subtle`（`--border`） | `--grid-300` | `--night-line` | 分隔线、控件描边 |
| `border-strong`（`--border-strong`） | `rgb(35 38 45 / .16)` | `rgb(245 242 232 / .12)` | 需明确边界的控件 |

**Hover 分层规则（2026-12-31 定稿）**：一个 hover 单元里，容器与内部填充块最多只有一层可以改底色，否则 `--secondary` 的标签/示例块会与容器融成一片。
- 静态卡片不响应 hover；可点击或可选中的大卡片（引导页模式卡、市场卡片、模型选择卡）用 `card-hover` 只加强边框到 `--border-hover`，底色保持 `--card` 不变；选中态 hover 保持 `--foreground` 边框。
- 卡片内的标签、示例块用 `inset-block`（`--secondary` 底 + 1px `--border` 60% 边），保证在任何卡片底色和暗色主题下都有边界。
- 按钮与列表行按既有 `--hover` / `--hover-strong` ink wash；全站不使用 `hover:bg-secondary`、`hover:bg-muted`、`hover:bg-accent` 作为 hover 底色。
- 纸面语言不加位移、阴影或缩放；hover 只改颜色与边框，过渡 150ms。
| `feedback-error`（`--destructive`） | `#b3261e` | `#ff8a80` | 错误 |
| `feedback-success`（`--success`） | `--pen-green` | `#5ad68f` | 成功 |
| `feedback-warning`（`--warning`） | `--pen-orange` | `#ff9b5c` | 警告 |
| ~~`focus-ring`（`--ring`）~~ | — | — | 桌面端不设焦点环（2026-12-13 用户决定；`--ring` 仅作主题变量保留，不用于描边） |
| `brand-mark` | `--ink-900` | `--night-ink` | 品牌标记与字标 |

> 现有 `--color-paper` / `--color-paper-hi` / `--color-ink` / `--color-highlighter` / `--color-pen-*` 保留为 Tailwind 工具类入口（`bg-paper`、`text-ink`…），语义上分别等于 `surface-default` / `surface-raised` / `text-primary` / `action-accent` / `feedback-*`。**页面代码只允许写工具类或语义变量，禁止写 hex。**

### 2.4 Component（组件部位；只引用 Semantic）

| Token | Maps to | 适用组件 |
|---|---|---|
| `--titlebar-surface` | `surface-sunken` | 自绘标题栏底 |
| `--titlebar-height` | `36px` | 标题栏高度（macOS 与红绿灯对齐） |
| `--caption-hover` | `surface-active` | 窗口按钮悬停 |
| `--caption-close-hover` | `feedback-error` | 关闭按钮悬停 |
| `--composer-border-focus` | `border-strong` | PromptInput 聚焦描边 |
| `--tool-card-border` | `border-subtle` | ToolResult / ToolApproval 卡片描边 |
| `--approval-pending` | `feedback-warning` | 审批等待态 |
| `--approval-approved` | `feedback-success` | 审批通过态 |
| `--approval-denied` | `feedback-error` | 审批拒绝态 |
| `--scrim` | `rgb(0 0 0 / .4)`（暗色 `.55`） | 模态遮罩；全站唯一允许的中性黑，明暗两套都不参与主题；卡片弹出时叠加 `backdrop-blur-xs` 高斯模糊（让背景隐约可见），图片预览遮罩可用 `backdrop-blur-lg/xl` |
| `--thread-process-fg`（工具类 `text-thread-process`） | 浅色：`color-mix(in srgb, var(--muted-foreground) 50%, var(--text-tertiary) 50%)`；深色：`color-mix(in srgb, var(--muted-foreground) 85%, var(--background) 15%)` | 会话过程区主文字：步骤行（动词与目标）、折叠组汇总行（汇总 `font-medium`）、正在思考/已思考标题行、展开的思考正文。工作行对背景对比度约 5.3–6.1:1，与正文（约 14:1）的对比度比约 2.5–2.8 倍，一眼区分过程与答案；hover 只回到 `muted-foreground` |
| `--thread-meta-fg`（工具类 `text-thread-meta`） | 浅色：`var(--text-tertiary)`；深色：`color-mix(in srgb, var(--text-tertiary) 75%, var(--background) 25%)` | 过程行右侧元信息（12px `text-caption`）：耗时、`N 个文件`、完成数、模型名、全文已存档。深色下与 `--thread-process-fg` 拉开对比（不沿用 `--text-tertiary` 与 `--muted-foreground` 同值的全局设置）；过程区的运行中文字扫光（`.thread-process .beui-text-shimmer`）底色也用 `--thread-process-fg`、扫光峰值用 `--muted-foreground` |

### 2.5 Z-index 分层（禁止散值）

| 档 | 值 | 语义 | 消费者 |
|---|---|---|---|
| `z-base` | 0 | 常规文档流 | 默认 |
| `z-raised` | 10 | 吸顶、悬浮卡片 | 线程头、面板头 |
| `z-sticky` | 100 | 吸附 | — |
| `z-overlay` | 1000 | 浮层 | 菜单、Tooltip、Popover、CommandPalette |
| `z-modal` | 2000 | 模态 | 设置对话框、Drawer 及遮罩 |
| `z-toast` | 3000 | 全局瞬时反馈 | Toast、通知 |

同层内不比较大小（禁止 `z-overlay + 1`）。

### 2.6 Elevation

| 档 | 值 | 用途 |
|---|---|---|
| `elevation-none` | 无 | 页面内卡片（纸面语言默认无阴影） |
| `elevation-low` | `0 1px 0 0 rgb(35 38 45 / .06), 0 8px 24px -16px rgb(35 38 45 / .28)` | 菜单、Popover |
| `elevation-high` | `0 24px 60px -24px rgb(0 0 0 / .45)` | 对话框、Drawer |

暗色下阴影不可见，层级改用更亮的 surface 与 `border-strong` 表达。

### 2.7 主题切换策略

- 机制：在 `<html>` 的 layout effect（首帧 paint 前）同步切换 `classList.toggle("dark")` + `style.colorScheme`；设置项 `system` 时监听 `prefers-color-scheme`。
- 切换动效：圆形生长 + 柔边模糊一体（View Transition API，径向遮罩驱动）：新主题快照从右上角（`--theme-vt-origin: 100% 0%`，主题选择器所在一侧）以圆盘形式向外覆盖旧主题——**圆盘内部完全不模糊**（新主题色与文字清晰锐利），只有圆周外沿一圈 `36px` 柔焦羽化。实现上用 `@property --nexon-vt-radius`（`<length>`，`0px → 160vmax`）驱动 `radial-gradient(circle at var(--theme-vt-origin), #000 var(--nexon-vt-radius), transparent calc(var(--nexon-vt-radius) + 36px))` 的 `mask-image`，时长 `650ms`、曲线 `cubic-bezier(0.32, 0.72, 0, 1)`。**禁止**对整个快照用 `filter: blur(...)`（会把圆内界面一起糊掉，看起来只剩一团模糊在扩散而不是主题色圆盘切换）。浅色/深色切换与配色方案（`theme_preset`）切换共用 `runThemeReveal`（`src/lib/theme-transition.ts`）。连续点击（非回调内部）用 `skipTransition()` 替换未播完的上一次揭示；`reduce_motion` 为 `always` 或不支持 View Transition 时降级为同步直切。
- 防自取消约束：`runThemeReveal` 在 transition 回调执行期间持有 `inRevealCallback` 标记，回调内部（含 `flushSync` 同步触发的 `useLayoutEffect`）再次调用 `runThemeReveal` 只合并执行 DOM 更新，**绝不嵌套调用 `startViewTransition`、绝不 `skipTransition` 当前动画**。同时提交顺序必须先写 `<html>` 主题属性（`writeDocumentDark` / `writeDocumentPreset`）再 `flushSync` 提交 React 状态，保证幂等的 `useTheme` 布局效应看到已更新的 `<html>` 后直接跳过。
- 切换时机（原子提交，避免“先显示选中、随后才换肤”与后续硬切）：主题/配色点击后由 `ThemeCommitController`（`src/lib/theme-commit.ts`）统一调度。选择框关闭自己的局部动画（`Select` 传 `instantCommit`：面板立即关闭且跳过退出阶段渲染、触发框文字不滚动），并立即启动 `runThemeReveal`；更新回调内读取**控制器当时的最新 `intent` 组合**，先写 `<html>` 主题属性（`writeDocumentDark` / `writeDocumentPreset`）再 `flushSync` 提交 React 选中状态，任何迟到的旧回调或被跨键回滚改写过的值都不会落屏。持久化请求随后在同键串行链上发出（带 15s 超时与超时回读校验），但**响应合并与失败回滚只在视觉提交结果出来后进行**，且只按本键合并服务端确认值/回滚到本键 `confirmed`（绝不拿整份快照覆盖另一键的新选择，跨键失败也能纠正已经被其他回调顺带展示的失败值）。代际保护（`revealGeneration` + `visualGen`）保证被取代回调不写过期状态。外部整包快照（focus 刷新、其他设置保存响应、项目覆盖恢复）一律走 `mergeExternal` 带发起时 `epoch` 合并：有本地在途主题写入或本地点击晚于该外部请求发起时保留本地主题值；无本地在途时采纳外部值并同步更新控制器的 `intent`/`confirmed`。`useThemeSurface` 把明暗与配色合并为单个布局效应一次对比、一次 `runThemeReveal` 同时写两个属性，杜绝两个布局效应互相取消。`reduce_motion` 为 `always` 或系统减少动效时不播动画。
- 防撕裂约束：主题写入必须在 transition 回调 / layout effect 内同步完成 DOM 修改（不能只在 `useEffect` 里等 paint 后改），并在整个过渡期间（以及降级直切时的一次强制样式重算）给 `<html>` 加 `.theme-switching { transition: none !important }`。`theme-switching` 只允许随 `transition.finished` 或同步重算结束而移除，禁止依赖 RAF（隐藏窗口会卡住 RAF 导致全局过渡永久关闭）。原因：`motion.button` 等组件外层有 `transition-colors` 而内层 label 无过渡，裸切 `.dark` 会让按钮背景与文字色错位（黑底深字）。
- 只切换 Semantic 层：`.dark { --background: …; --foreground: … }`，Component token 与页面代码零改动。
- 例外：`--highlighter-400` 在两种主题下同值（品牌色不参与主题），已显式登记。
- 暗色不是反色：状态色在暗底重新校准对比度（见上表）。
- 内置配色板：`warm`（默认暖白纸墨，无需属性）、`frost`、`moss`、`dusk`，各自提供亮暗两套语义变量；`--color-pen-*` 绑定 `var(--pen-*)`，在 `.dark` 与各配色板中同步校准对比度。
- 图片预览分工：会话区图片（正文 / 用户消息 / 工具缩略图）点击统一打开**居中灯箱**；右侧图片面板专注**会话全部图片管理（画廊）**，点击条目同样打开居中灯箱。

### 2.8 平台落位

| 平台 | 落位 |
|---|---|
| Electron（Win/Linux/macOS） | 同一份 CSS 变量；窗口底色 `backgroundColor` 跟随主题（`#f6f3ea` / `#16181c`），避免首帧闪白 |
| 浏览器调试路径 | 同上，无平台差异 |

---

## 3. Typography

- **字体栈**
  - UI：`'MiSans Latin', 'MiSans', 'Geist Variable', sans-serif`（MiSans 随应用打包，为唯一 UI 字体来源；见 `desktop/NOTICE.md`）
  - 标题/品牌：`'Noto Serif SC', 'Source Han Serif SC', Georgia, 'Times New Roman', serif`（`--font-serif`）
  - 等宽（代码、命令、路径、ID、版本号）：`ui-monospace, 'SF Mono', 'Cascadia Mono', Menlo, Consolas, monospace`
- **字阶**（基准 14px，公比 ≈1.2，禁止档外字号）

| 档 | 字号 | 行高 | 用途 |
|---|---|---|---|
| `caption` | 12px | 1.5 | 时间戳、辅助说明、快捷键提示、过程行右侧的耗时/增删/文件数等元信息徽章、展开的工具输出详情 |
| `body` | 14px | 1.6 | 正文、列表、工具卡、会话过程区主行（步骤摘要、折叠组汇总、正在思考状态行、思考正文） |
| `subtitle` | 16px | 1.5 | 分组标题、设置分区 |
| `title` | 20px | 1.4 | 线程标题、对话框标题 |
| `display` | 28px | 1.25 | 空状态品牌字、启动画面 |

- **字重**：仅 `regular(400)` / `medium(500)` / `bold(600)` 三档；正文禁用 ≤300。
- **中文排版**：中文正文行高 1.6（高于西文 1.5）；中西文与数字之间不手动打空格；全角标点用于中文语境。
- **数字**：计数、token 用量、耗时、Git 增删行数使用 `tabular-nums`。
- **截断**：每个文本容器必须声明策略——单行省略（`truncate`）、多行上限（`line-clamp-N`）、或换行扩展；截断必须有全文入口（悬停 title 仅作兜底）。
- **加载**：`MiSans` 走 `font-display: swap`；中文不引入 Web 字体（系统字体优先）。

---

## 4. Iconography

- **唯一来源**：`lucide-react`（stroke 风格，24 网格，round 端点）。自绘 SVG 仅限品牌与专属状态标记：品牌标记（N 一笔）与字标（`Brand.tsx`）；子智能体「纸角」标记（`components/subagents.tsx` `SubagentMark`，2027-01-01，16 网格：带右上折角的纸片 + 两只圆点墨眼，折角叠 20% 墨 `agent-shade`；按运行实例 `agentId` 分配五种中调色之一（`agent-coral`/`-amber`/`-teal`/`-iris`/`-slate`，新运行取新色并优先避开同会话已用色、五种用尽后按哈希重复，`send_message` 复用保持原色，由 `subagentFlavours` 分配）；尺寸由外层决定：右侧列表 24px、会话卡片 20px、状态条 16px，SVG `size-full`；运行中=眼睛先看左、再看右、回正中间后眨眼一次（4.2s 一轮，眨眼约 0.25s），仅动眼睛 `transform`，纸片本体不动，减动效/应用内减弱动效静止；结束态纸片右下角几何挖圆槽放状态徽标：完成绿勾、失败粉 ×、停止中性方块、中断橙暂停条，徽标 160ms 缩放入场（减动效静止），眼睛回正视）。与 lucide 风格参数一致（round linecap/linejoin）。
- **动态内容图标例外**：「打开方式」菜单中的应用图标属于系统返回的内容图片（`iconDataUrl` 的 PNG 位图），允许以 `img` 原样展示（16px、`object-contain`、圆角 3px）；加载失败或系统未提供图标时回退到 `AppWindow` lucide 占位，不借用其他应用的图标。菜单本身的操作图标（定位、另存为、复制、箭头）仍只用 lucide。
- **禁止**：混用第二套图标库；图标内写死色值；为状态另存异色图标文件；用填充风格图标（选中态用颜色与背景表达，不用 fill）。
- **尺寸档**：`icon-xs 12`（行内）/ `icon-s 16`（控件内，默认）/ `icon-m 20`（独立操作位）/ `icon-l 24`（面板标题）/ `icon-xl 32`（空态）。
- **颜色**：一律 `currentColor`，由消费处文字色（语义 token）决定。
- **可访问性**：纯图标按钮必须有 `aria-label`（描述动作而非形状，如「收起侧栏」）；图标+文字并存时图标 `aria-hidden`；装饰性图标 `aria-hidden`。
- **入库**：新图标先查 lucide 是否有语义对应；自绘图标需登记来源、网格、stroke 参数与日期。

---

## 5. Motion

| 档 | 时长 | 曲线 | 用途 |
|---|---|---|---|
| `duration-instant` | 80ms | `easing-standard` | 按下、开关拨动 |
| `duration-fast` | 150ms | `easing-standard` | hover、focus、选中、淡入淡出 |
| `duration-base` | 240ms | `easing-decelerate`（入）/ `easing-accelerate`（出） | 对话框、抽屉、展开折叠、面板切换 |
| `duration-slow` | 400ms | `easing-decelerate` | 启动画面笔画、品牌表达（全产品 ≤3 处） |

- **三类语义**：状态反馈（instant~fast）/ 视图过渡（base，方向有意义）/ 品牌表达（slow，可跳过且只播一次）。
- **该动**：状态变化、空间关系变化、注意力引导（新内容出现位置）。**不该动**：正文阅读区、高频重复路径、无信息量的入场。
- **容器形态变化**（侧栏折叠、面板展开、审批卡状态切换）必须先定四件事：变化维度、锚点、内容出现时机、是否可逆；展开与收回走同一路径。
- **性能红线**：只动 `transform` / `opacity`；尺寸变化走 FLIP 或 `grid-template-rows` 并写明理由；`will-change` 用完即撤；长列表不做逐项入场。
- **降级**：`prefers-reduced-motion` 下位移动效降级为透明度淡入，缩放/视差关闭，状态反馈保留；启动画面直接跳过。beUI 组件统一用 `useReducedMotion()`。
- **打断**：动效进行中用户发起新操作，新操作立即生效，从当前位置过渡，不排队播完。
- **只在人做事时动**：组件挂载、切换所展示的对象（换一个子智能体、换一个面板、打开一段对话）都按最终形态直接画出来，不播入场、不播折叠。凡是动效目标值要在挂载后测量才知道的（例如「这段文字是否超过四行」），改为从数据先判定，首帧就是终值；`initial={false}`。挂载时测量再设高度，会让每次切换都完整展开一次再收缩。2026-12-13 子智能体面板的任务折叠就是这样被用户点出来的（「为什么我在不同的子agent切换 那个发送的消息都有那个入场动画？就是完全展开再收缩」）。

---

## 6. Components

### 6.1 来源与铁律

1. **所有交互组件来自 beUI registry**（`@beui/<slug>`）。禁止在页面里手写 `<button>`、`<input>`、`<select>`、`<textarea>`、`<dialog>`、`<details>` 等原生控件作为交互元素。
2. **禁止 fork beUI 内部实现**：外观差异用 `className` + 语义 token 表达；确需改行为时先回到组件 API 审视，必要时用 `labels` / props 扩展。
3. **beUI 组件文案必须走 i18n**：`labels` 覆盖或 `LocaleProvider` 的命名空间（`promptInput` / `toolApproval` / `toolResult` / `codeBlock` / `message`）。
4. **状态矩阵必须覆盖**：交互组件至少实现 Default / Hover / Pressed / Disabled，适用时加 Loading / Error / Selected / Empty。桌面端不画焦点环（见 §9.1），不要求 Focus-visible 状态。

### 6.2 组件选型表（本项目用到的语义 → beUI slug）

| 语义 | 用这个 | 不要用 |
|---|---|---|
| 应用外壳侧栏 | `animated-sidebar`（已装） | 手写 aside 动画 |
| 会话/文件树 | `ai-sidebar`（已装） | 自绘树 |
| 对话流 | `message` + `message-bubble` + `message-scroller` | 自绘气泡与滚动 |
| 输入框 | `prompt-input` | textarea + 自绘按钮 |
| 工具输出 | `tool-result` | 裸 `<pre>` |
| 工具审批 | `tool-approval` / `approval-card` | `alert()` / 自绘卡片 |
| 代码 | `code-block` | 裸 `<pre><code>` |
| 文件差异 | `file-diff` | 自绘 diff |
| 任务计划 | `todo-list` | 自绘清单 |
| 引用 | `citations` | 编号链接 |
| 模型/模式选择 | `select` / `combobox` | 原生 `<select>` |
| 设置分区 | `tabs` | 自绘 tab 条 |
| 开关/复选 | `switch` / `checkbox` | 原生 checkbox |
| 文本输入 | `input` | 原生 `<input>` |
| 命令面板（Ctrl+K） | `command-palette` | 自绘搜索框 |
| 侧面板 | `drawer` | 自绘滑出面板 |
| 数据表（CSV / Git） | `table` | 裸 `<table>` |
| 全局反馈 | `animated-toast-stack` | 自绘 toast |
| 右键菜单 | `context-menu` | 自绘菜单 |
| 项目卡片 | `project-folder` | 自绘文件夹 |
| 思考状态 | `thinking-shimmer` / `reasoning-text` / `agent-progress` | 自绘 spinner |
| 附件 | `attachment-upload` | 裸 `<input type=file>` |
| 提示 | `tooltip` | `title` 属性 |
| 菜单 | `menu` / `dropdown-menu` | 自绘下拉 |

### 6.3 十节规格（共享组件）

每个共享组件按十节定义（Purpose / Anatomy / Variants / Sizes / States / Content / Spacing / Accessibility / Responsive / Usage）。本项目已用组件的要点：

#### Button（beUI `button` / `button-base`）
- Purpose：触发即时操作；不用于跳转（跳转用链接）与提交表单流（提交在 PromptInput 内）。
- Variants：`primary`（每屏一个主操作）/ `secondary` / `ghost`（工具条、图标按钮）/ `danger`（删除、丢弃改动）。
- Sizes：`S`（工具条 28px 高）/ `M`（默认 32px）/ `L`（对话框主操作 36px）。
- States：Default / Hover / Pressed（`scale(0.97)`，instant）/ Disabled（opacity 40%，不可聚焦触发）/ Loading（替换为 `loader`，防重复触发）。桌面端不画焦点环。
- Content：动词开头，中文 ≤4 字；纯图标必须 `aria-label`。
- Spacing：内边距 `space-2 space-3`（S）/ `space-2 space-4`（M）；icon 与 label 间距 `space-1`。
- Accessibility：`role=button`；Space/Enter 触发；Disabled 用 `aria-disabled`。
- Responsive：窄容器下可退化为纯图标，但必须保留 `aria-label` 与 Tooltip。
- Anti-pattern：同一屏两个 `primary`；用 `danger` 表达非破坏性操作。

#### Input（beUI `input`）
- Purpose：单行文本输入（模型名、搜索、分支名）；多行用 PromptInput。
- States：Default / Hover / Disabled / Error（`feedback-error` 描边 + 图标 + 文字，不只靠颜色）。输入获得焦点时靠已有的边框、底色与光标位置表明，不加描边。
- Content：占位符用动词短语，不重复 label；错误文案出现在输入框下方。
- Accessibility：必须有 `<label>` 或 `aria-label`；Error 用 `aria-invalid` + `aria-describedby`。
- Anti-pattern：用 `defaultValue` + `onBlur` 保存设置（会丢输入）；设置项必须受控并在 Enter/失焦时提交。

#### Select / Combobox（beUI `select` / `combobox`）
- Purpose：模式、模型、语言、主题等枚举选择；可搜索时用 `combobox`（模型列表、命令面板）。
- States：Default / Hover / Open / Selected / Disabled / Error。
- Accessibility：`role=listbox`、方向键导航、Esc 关闭并回收焦点、当前值可被读出。

#### Tabs（beUI `tabs`）
- Purpose：设置分区、面板切换；不用于导航。
- States：Default / Hover / Active（当前项，用 `surface-active` + 文字色，不用下划线颜色单独表达）/ Disabled。
- Accessibility：`role=tablist` / `tab` / `tabpanel`，左右方向键切换。

#### Dialog / Drawer（beUI `dialog` / `drawer`）
- Purpose：Dialog 用于需要决策的模态（设置、确认丢弃改动）；Drawer 用于不打断主任务的侧面板（文件、Git、终端）。
- States：Closed / Opening（base，decelerate）/ Open / Closing（base，accelerate）。
- Backdrop：`bg-scrim` + `backdrop-blur-xs`；卡片浮在轻微失焦的背景之上（仍能隐约看到背景内容），图片预览可用更大档位。
- Accessibility：焦点陷阱、Esc 关闭、关闭后焦点回到触发处；遮罩点击可关闭（破坏性确认除外）。

#### ToolApproval / ToolResult（beUI `tool-approval` / `tool-result`）
- Purpose：审批卡是**阻塞点**，必须显眼且可键盘操作；工具结果卡是阅读材料，默认折叠长输出。
- States：pending（`approval-pending` + 文字「等待批准」）/ approved（`feedback-success`）/ denied（`feedback-error`）/ running / success / error / cancelled。
- Content：命令用等宽字体、超长中间省略（保留头尾）；输出默认截断到 800 字符并提供「展开」。
- Anti-pattern：把审批做成 Toast 或自动消失的提示。

#### PromptInput（beUI `prompt-input`）
- Purpose：唯一的消息入口；承载模式选择、模型选择、附件、斜杠命令、排队。
- States：Empty / Typing / Disabled（回合进行中）/ Loading（发送中）/ Error。
- Accessibility：`aria-label` 来自 i18n；Enter 发送、Shift+Enter 换行、Ctrl+Enter 排队必须在 hint 中可见。

#### CommandPalette（beUI `command-palette`）
- Purpose：Ctrl+K 的统一入口（会话搜索、面板切换、设置）。
- States：Closed / Open / Filtering / Empty（无结果）/ Loading。
- Accessibility：方向键选择、Enter 执行、Esc 关闭；结果数用 `aria-live` 播报。

### 6.4 状态矩阵（本项目适用）

桌面端不画焦点环，状态矩阵不再单列 Focus-visible 一列（键盘可达与名称仍按 §9.2/§9.3 执行）。

| 组件 | Default | Hover | Pressed | Active | Selected | Disabled | Loading | Error | Empty |
|---|:--:|:--:|:--:|:--:|:--:|:--:|:--:|:--:|:--:|
| Button | ● | ● | ● | ○ | — | ● | ● | ○ | — |
| Input | ● | ● | ○ | — | — | ● | ○ | ● | — |
| Select/Combobox | ● | ● | ● | ○ | ● | ● | ○ | ○ | ● |
| Tabs | ● | ● | — | ● | ● | — | ○ | — | — |
| Dialog/Drawer | ● | — | — | ● | — | — | — | ○ | — |
| ToolApproval | ● | ● | ● | ● | — | — | ● | ● | ● |
| ToolResult | ● | ● | ○ | ● | — | — | ● | ● | ● |
| PromptInput | ● | ● | ● | ● | — | — | ● | ● | ● |
| CommandPalette | ● | ● | ● | ● | ● | ● | — | ● | — |
| Toast | ● | — | — | ○ | — | — | — | — | ● | — |

● 必需（交付前必须实现并走查） ○ 按场景 — 不适用

---

## 7. Page Specs

### 7.1 App Shell（唯一页面骨架）

```
┌───────────────────────────────────────────────────────────────┐
│ 标题栏 36px：品牌标记 · 菜单（Win/Linux） · 拖拽区 · 窗口按钮    │  surface-sunken
├───────────┬───────────────────────────────────┬───────────────┤
│ 侧栏 256px │ 线程头 52px：项目 · 标题 · 面板动作   │ 侧面板 320px   │
│ 品牌+设置  │───────────────────────────────────│ 文件/Git/终端/ │
│ 新建会话   │ 消息流（max-w 3xl，居中）           │ 上下文/活动/   │
│ 搜索      │                                   │ 健康           │
│ 会话/项目  │                                   │               │
│ 版本号     ├───────────────────────────────────┤               │
│           │ Composer（max-w 3xl）+ hint        │               │
└───────────┴───────────────────────────────────┴───────────────┘
```

- **层级**：页面 H1 = 线程标题（`title`）；H2 = 面板标题（`subtitle`）；H3 = 卡片标题（`body` + medium）。全页层级数 ≤3。
- **间距节奏**：线程头 `space-4` 内边距；消息流 `space-3` 间距；面板 `space-3` 内边距；Section 间距（`space-6`）> Section 内元素间距（`space-2`）。
- **空态**：只有品牌标记 + 一条 slogan（`display` + `body`）+ 三条原则，无重复标题；空态不放插画；尚未配置供应商时在原则下方补一条配置入口（说明 + 主按钮），配置完成后消失。
- **加载**：会话列表用骨架行；消息流用 `thinking-shimmer`；面板用 `loader`。
- **错误**：会话不存在、文件夹不可读、Git 不可用 → 就地一行错误（`feedback-error` + 图标 + 文字 + 重试动作），不弹模态。
- **响应式**：最小宽度 420px；<900px 时侧栏默认收起、侧面板覆盖主区（Drawer）；不出现意外横向滚动。

### 7.2 关键页面状态清单

| 页面/区域 | 必查状态 |
|---|---|
| 侧栏 | 有会话 / 无会话 / 搜索无结果 / 会话运行中 / 已置顶 / 已归档 |
| 线程 | 空态 / 流式中 / 等待审批 / 工具运行中 / 工具失败 / 被拒绝 / 回合结束 / 已中断 / 上下文已压缩 |
| Composer | 空 / 有草稿 / 发送中 / 回合中（可排队）/ 禁用 |
| 设置 | 五个分区、25 个页面 / 侧栏当前项可见 / 搜索定位并高亮设置 / 语言切换即时生效 / 模型保存成功与失败 / 设置读取失败可重试 / 窄窗口分区选择器 / 输入非法有字段级提示与恢复默认 |
| 面板 | 加载 / 空 / 错误 / 只读（无 Git 仓库） |
| 标题栏 | 菜单展开 / 菜单关闭 / 窗口最大化 / macOS（无自绘按钮） |

---

## 8. Platform Adaptation

| 平台 | 标题栏 | 菜单 | 窗口按钮 | 备注 |
|---|---|---|---|---|
| Windows | 自绘（`frame:false`） | 页面内菜单栏 | 自绘最小化/最大化/关闭 | 拖拽区 `[app-region:drag]`，按钮 `no-drag`；双击拖拽区切换最大化 |
| Linux | 同 Windows | 同 Windows | 同 Windows | — |
| macOS | `titleBarStyle:'hiddenInset'` + `trafficLightPosition {x:14,y:12}` | 原生应用菜单 | 原生红绿灯（页面不画） | 标题栏左侧留 70px 让出红绿灯 |

- 快捷键：Ctrl/Cmd+N 新建、Ctrl/Cmd+, 设置、Ctrl/Cmd+K 命令面板、Ctrl/Cmd+B 侧栏、Ctrl/Cmd+O 打开文件夹、Ctrl/Cmd+Enter 排队、Alt+1..5 面板。
- 窗口底色跟随主题，避免首帧闪白。
- 触控：桌面端以键鼠为主，但所有可点击目标命中区 ≥24×24 CSS px。

---

## 9. Accessibility

1. **桌面端不画焦点环**：这是桌面应用，以指针操作为主；焦点描边在真实界面里读作“选中边框”，只会误导。故全应用不绘制 `:focus-visible` 描边与阴影环（`index.css` 的全局规则兜底）。这条优先于上游组件库默认与 §9.6 旧的“控件边界与焦点指示 ≥3:1”口径：控件自身的静态边界仍须可辨，焦点指示不再另计。不要为此给组件恢复 `focus-visible:ring-*`；键盘用户靠 Tab 顺序、当前项底色与 `aria-current`/`aria-pressed` 等状态定位。
2. **键盘可达且顺序正确**：全部交互可 Tab 到达；对话框/抽屉有焦点陷阱，Esc 关闭并回收焦点。
3. **语义角色与名称**：纯图标控件有 `aria-label`；菜单 `role=menu`/`menuitem`；对话框 `role=dialog` + `aria-modal`。
4. **状态可感知**：运行中/等待批准/拒绝/错误除颜色外有图标与文字；`aria-live` 播报回合结束与审批请求。
5. **色彩非唯一载体**：错误 = 红色 + 图标 + 文案；成功 = 绿色 + 图标 + 文案；转灰度后仍可区分。
6. **对比度**：正文 ≥4.5:1；≥18.66px Bold 或 ≥24px ≥3:1；控件静态边界 ≥3:1（明暗两套分别实测）。焦点指示按 §9.1 不设焦点的对比度要求。
7. **动效降级**：`prefers-reduced-motion` 开启时启动画面跳过、位移动效降级为淡入。

---

## 10. Visual QA 清单（交付门槛）

| 类别 | 检查项 | 阈值 / 方法 |
|---|---|---|
| Token | 新增/改动代码硬编码视觉值 | `audit_hardcoded.py` 扫描 = 0；存量只允许减少 |
| Token | 引用方向 | 页面与组件只消费 Semantic，不直引 Primitive |
| Color | 正文对比度 | 实测 ≥4.5:1（明/暗各一次） |
| Color | 状态色语义 | 成功/警告/错误全站同色同义 |
| Typography | 字号档位 | 只出现 12/14/16/20/28；字重只出现 400/500/600 |
| Typography | 行高与截断 | 正文 1.6；每个文本容器有截断策略 |
| Spacing | 间距命中 | 每页抽 10 个间距值，全部落在 `space-*` 档位 |
| Radius | 圆角命中 | 只用 `radius-sm/md/lg/full` |
| Elevation | 阴影命中 | 只用三档；页面内卡片无阴影 |
| Icon | 一致性 | 单一 lucide 来源、stroke 风格、尺寸档位 |
| 组件 | 状态矩阵 | 每个交互组件覆盖 ● 项 |
| 组件 | 平行实现 | 同语义组件唯一实现（发现第二套 = Major） |
| 组件 | 原生控件 | 页面中无原生交互控件（例外需登记） |
| 响应式 | 断点 | 420 / 900 / 1280 三档无横向滚动、内容不消失 |
| 平台 | 标题栏 | Win/Linux 自绘、macOS 原生红绿灯 |
| 可访问性 | 键盘与焦点 | 全流程可键盘完成；桌面端不画焦点环（§9.1） |
| 可访问性 | 动效降级 | 减动效下功能完整 |

**分级**：Blocker（功能/可用性受损，正文对比度不足、状态缺失、键盘不可达）必须清零；Major（系统一致性受损，硬编码、平行实现、层级混乱）逐项有修复计划；Minor（局部瑕疵）进待办。

---

## 11. Governance

- **变更分级**：
  - Token 变更（新增/改值）：需更新本文件 + `index.css`，并跑审计；Semantic 改值视为破坏性变更，需回归明暗两套。
  - 组件变更：新增组件需过「准入三问」（复用 ≥2 处？现有组合表达不了？语义不重叠？）；状态矩阵 ● 项必须实现。
  - 页面变更：只允许组合既有组件与语义 token；新增视觉字面量需登记例外。
- **design-code 同步**：本文件与 `index.css` 是同一决策的两处落点，改一处必须改另一处；PR 描述里写明改了哪些 Token/组件。
- **审计命令**（每次视觉改动后跑）：
  ```bash
  python <design-system-engineer>/scripts/audit_hardcoded.py desktop/renderer/src
  ```
  目标：`App.tsx`、`TitleBar.tsx` 等页面文件命中数 → 0；beUI registry 目录（`src/components/**`）视为外部来源，只记录不修改。
- **例外登记**：任何偏离本文件的实现必须在代码注释里写 `design-exception: <原因> / 触发条件 / 何时回来`，并在本文件附录登记。

---

## 12. 现状缺口与整改（对应 `docs/plans/desktop-chrome-and-parity.md`）

| 缺口 | 证据 | 整改 |
|---|---|---|
| 页面层硬编码 hex | `App.tsx` 98 处、`TitleBar.tsx` 19 处 | ✅ 已全部替换为语义工具类（`bg-card`、`text-muted-foreground`、`border-border`…），复扫命中 0 |
| 缺 z-index / spacing / motion / elevation / icon-size Token | `index.css` 无这些档位 | 在 `index.css` 补齐 §2.5–2.6、§3、§5 的档位 |
| 原生控件 | 设置页 `<select>`/`<input>`、侧栏 `<button>`、面板 `<table>` | 替换为 beUI `select`/`input`/`button`/`tabs`/`switch`/`table`/`drawer` |
| 缺组件 | 命令面板、抽屉、toast、上下文菜单、思考态、附件 | 安装并接线 `command-palette`、`drawer`、`animated-toast-stack`、`context-menu`、`thinking-shimmer`、`attachment-upload` 等 |
| 状态矩阵未走查 | 无 QA 报告 | 按 §10 清单走查并落盘 `.devflow/<slug>/visual-qa.md` |

---

## 附录 A：术语表

| 术语 | 含义 |
|---|---|
| 纸（paper） | 页面与浮层底色，暖白 |
| 墨（ink） | 文字与图标主色 |
| 荧光笔（highlighter） | 品牌强调色，每屏 ≤1 处 |
| 笔色（pen-*） | 状态色：粉=错误、蓝=链接/运行、橙=警告、紫=外部、绿=成功 |
| 语义 Token | 表达用途的 Token（`surface-default`），主题切换只改这一层 |

## 附录 B：例外登记

| 位置 | 例外 | 理由 | 何时回来 |
|---|---|---|---|
| `Brand.tsx` 的 SVG `strokeWidth` | 直接写数值 | 品牌标记是自绘图形，尺寸随容器缩放 | 品牌重绘时 |
| `index.css` 中的 hex | Token 定义本身 | Primitive 层的原始值 | — |
| `src/components/motion/textarea.tsx` | 本地组件，不来自 beUI registry | beUI 的 237 项 registry 里没有独立多行输入（`input` 是单行、`prompt-input` 是完整 composer），而设置里的记忆正文需要多行；该组件镜像 `Input` 的 chrome（label、边框、focus/error ring），只用语义 token | beUI 新增独立 textarea 时换回 registry 版本 |
