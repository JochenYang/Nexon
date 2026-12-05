# 桌面布局：设置页铺满、终端重设计、区域可拖拽

- Status: active
- Plan date: 2026-12-05
- Risk: medium

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
设置点开后铺满标题栏以下的整个窗口而不是弹窗；终端按参考图（ZCode 的终端坞）重做，Shell 的选择移到设置页；侧栏、右侧面板、终端的高度可以用鼠标拖拽调整并记住。成功标准：三项在真实应用里都能用真实指针操作走通，巡检对应步骤通过。

## Scope
- Must-have: 设置页（W1）；终端坞外观与标签（W2）；设置页「终端」里的默认 Shell（W3）；终端提示符配色（W4）；三处拖拽（W5）；巡检与文案（W6）
- Out of scope: 背景壁纸功能；同一坞里并排分屏；每个标签单独选 Shell；Nexon 之外终端的外观

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 引入 `react-resizable-panels` 一类依赖 | beUI 没有对应组件；三处拖拽用一个指针钩子即可，不值得新增依赖 |
| 设置仍是 `role=dialog` 的全屏弹窗 | 要的是页面：标题栏在设置打开时仍可用，困住 Tab 的焦点陷阱是错的 |
| 布局尺寸写进 `settings.json` | 属于本机的界面状态，和语言、主题这类配置不同；存 `localStorage`，不动服务端白名单 |
| 每个标签各自选 Shell | 用户明确要求把 Shell 选择放到设置页；「+」按设置的默认 Shell 新建 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 设置页铺满标题栏以下的窗口：左侧分区导航 + 内容；返回按钮、Esc、`Ctrl+,` 关闭；工作区隐藏但保持挂载（终端的 pty 不中断）；Tab 可达标题栏；打开时焦点进入页面 | [~] |
| W2 | P0 | 终端坞按参考图重做：头部「终端」+ 标签（Shell 名 / 文件夹名 / ×）+ 右侧「+」与「×」；清屏与重启放进标签的右键菜单；Shell 退出时行内给「启动」；去掉每标签工具条与 Shell 下拉 | [~] |
| W3 | P0 | 设置页新增「终端」分区：默认 Shell（`terminal_shell`，服务端白名单 + 校验）；「+」与首个标签使用它 | [~] |
| W4 | P1 | 终端提示符：文件夹 / Git 分支 / `❯` 的配色分段，可在设置页关掉以跟随 Shell 自己的配置（`src/shell-prompt.ts`，PowerShell 与 Bash 注入；cmd 与 WSL 保持原样） | [~] |
| W5 | P0 | 侧栏宽度、右侧面板宽度、终端高度可拖拽（带最小/最大限制），尺寸记在 `localStorage` | [~] |
| W6 | P1 | 巡检：设置页与终端的新结构、真实指针拖拽与真实点击；设置字符串六语言一致 | [~] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W5 | 条目全 [x]，对应 Test plan 全 PASS |
| 2 | W2, W3, W6 | 条目全 [x]，对应 Test plan 全 PASS |
| 3 | W4 | 条目全 [x]，对应 Test plan 全 PASS |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 设置以弹窗打开 | removed | `desktop/renderer/src/settings/index.tsx:78` |
| 设置作为页面铺满窗口 | added | `desktop/renderer/src/settings/index.tsx` |
| 工作区在设置打开时隐藏但保持挂载 | added | `desktop/renderer/src/App.tsx` |
| 终端坞高度、右侧面板宽度、侧栏宽度固定 | modified | `panels/terminal-dock.tsx:15`、`panels/right-column.tsx:22`、`App.tsx`（`--sidebar-width`） |
| 终端坞工具条与 Shell 下拉 | removed | `panels/terminal-panel.tsx:319`、`:339` |
| 服务端设置键 | modified | `src/session.ts`（`SETTINGS_KEYS`）、`src/server.ts`（`api/settings` 的 `allowed`） |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 设置铺满窗口 | `Ctrl+,` | 设置页占满标题栏以下的区域（四边偏差 0），没有遮罩与 `role=dialog`，工作区 `inert` | 巡检 `settingsPages` | PASS |
| 2 (W1) | 关闭设置的几条路 | `Esc` / 返回按钮 / `Ctrl+,` | 回到工作区，工作区恢复可交互 | 巡检 `updates`、`memory`、`language` | PASS |
| 3 (W1) | 设置打开时终端不断 | 打开终端 → 打开设置 → 关闭 | Shell 仍在（同一进程，先前的输出还在） | 巡检 `terminal` | PASS |
| 4 (W1) | Tab 能到标题栏 | 设置页内按 Tab 到末尾 | 焦点走出页面进入标题栏；打开时焦点落在页面内 | 巡检 `settingsFocus` | PASS |
| 4a (W1) | 设置页自身可交互（反例） | 用真实指针点设置页的分区 | 页面切换：`inert` 只在工作区上，脚本点击会绕过 `inert`，所以必须用真实指针 | 巡检 `settingsPages`（`realClick`） | PASS |
| 5 (W5) | 拖拽改变尺寸 | 真实指针拖三条边 | 侧栏 256→336、面板 320→390、终端 288→348 | 巡检 `resize` | PASS |
| 6 (W5) | 拖过头被限制 | 把面板拖到远超极限 | 停在窗口的一半（640），会话区保留另一半 | 巡检 `resize` | PASS |
| 7 (W5) | 尺寸被记住 | 拖拽后读 `localStorage` | 三个键与拖拽后的尺寸一致 | 巡检 `resize` | PASS |
| 8 (W2) | 终端坞头部结构 | 打开终端 | 「终端」标签、标签带 Shell 名与文件夹名、右侧「+」「×」，没有 Shell 下拉与工具条 | 巡检 `terminal`（`header`） | PASS |
| 9 (W3) | 默认 Shell 落盘 | 设置里选一个 Shell，点「+」 | 服务端保存该键，新标签以它命名 | 巡检 `terminalShell` + `tests/terminal-shells.test.ts` | PASS |
| 10 (W3) | 非法值被拒绝（反例） | `POST /api/settings` 传不存在的 Shell | 400，设置文件不变 | `tests/terminal-shells.test.ts` | PASS |
| 11 (W4) | 提示符分段 | 用真实 Shell 执行提示符脚本 | 输出含文件夹、分支、`❯` 与颜色转义 | `tests/shell-prompt.test.ts`（真实 PowerShell 与 Git Bash） | PASS |
| 12 (W4) | 关掉后跟随原配置 | `withPrompt(shell, false)` | 原样返回 Shell 的启动参数 | `tests/shell-prompt.test.ts` | PASS |
| 13 (W6) | 六语言字符串一致 | — | 键与占位符一致 | `tests/settings-strings.test.ts` | PASS |

## Verification commands
- `cd desktop/renderer && npx tsc -b --pretty false && npx oxlint && cd ../.. && npm run build`
- `npx tsc -p tsconfig.json --noEmit && npx tsx --test tests/*.test.ts`
- 巡检：见 `.devflow/desktop-layout-terminal.md`

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 背景壁纸 | 参考图里的图是 ZCode 自己的外观功能，不是终端的一部分 | 用户提出要背景图时 |
| 终端并排分屏 | 未要求 | 用户提出时 |
| cmd 与 WSL 的彩色提示符 | 这两种 Shell 没有可靠的注入方式（cmd 无启动脚本；WSL 里的 Shell 在另一个系统里） | 用户提出时 |
| 终端标签关闭前的确认 | Shell 在跑时关标签会直接结束它，与参考图一致 | 用户提出时 |

## 已知风险
| 风险 | 说明 | 缓解 |
|---|---|---|
| 巡检用脚本点击会绕过 `inert` | 本轮因此漏掉「设置页自身被设为 inert、真实指针无法操作」的缺陷 | `settingsPages` 步骤已加真实指针点击断言；新增覆盖层时同样要用真实指针验证 |
| 拖拽状态可能卡住 | 把手随边缘移动，指针在别处松开时 `pointerup` 可能送不到把手 | 把手同时监听窗口级 `pointerup` / `pointercancel` / `blur`，卸载时清理类名 |
| 包裹层把布局撑出窗口 | 为铺满设置页新加的包裹层若不带 `min-w-0 overflow-hidden`，会被内容撑宽，侧面板打开后跑到窗口之外（真实指针点不到它的把手） | 两层包裹都带 `min-w-0 overflow-hidden`；巡检 `resize` 步骤用真实指针拖三条边，把手在窗口外时立即失败 |

## 未决项
| 问题 | 已知事实 | 状态 |
|---|---|---|
| 设置页偶尔按一次 Esc 关不掉 | 约 20 次巡检里出现 3 次；失败时页面状态与成功时相同，第二次 Esc 必定成功；之后连续 5 次未复现 | 原因未定位。已排除退场中的浮层、关闭状态的下拉、toast。巡检 `memory` 步骤记录 Esc 事件的传播轨迹，复现时可读到 |
| Bash 终端不再以登录 Shell 启动 | 系统级 rc 被跳过，用户自己的 `PROMPT_COMMAND` 被替换 | 已知差异；Git Bash 的 PATH 经 `/etc/profile` 仍生效；可在设置里关闭 Nexon 提示符 |
| 记住的尺寸不按当前窗口裁剪 | 大窗口拖宽后换到小窗口，首次显示可能超过一半 | 未改，拖动一次即恢复 |

## Rollback
三个部分各自独立：设置页（`settings/index.tsx` 与 `App.tsx` 的挂载处）、终端（`panels/terminal-panel.tsx`、`terminal-dock.tsx`、`src/pty.ts`、`src/shell-prompt.ts`）、拖拽（`components/motion/resize-handle.tsx`、`lib/layout.ts`、`right-column.tsx`、`terminal-dock.tsx`、`sidebar.tsx`）。按文件回退即可；服务端多两个设置键（`terminal_shell`、`terminal_prompt`），旧版本读到会忽略。`localStorage` 里的 `nexon.layout` 可以直接清掉。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 实现（W1–W6） | 2026-12-05 | 渲染层 `tsc -b` 0、`oxlint` 0/0；核心 `tsc --noEmit` 0；`npm run build` 0；动效探针 `motion17` 10/10；真实应用（最终构建、全新主目录）14 项真实指针检查全过 | 实现与自测完成 |
| 审查 round 1 | 2026-12-05 | `.devflow/desktop-layout-terminal/review-round1.md`（`reviewer` 与 `guard` 并行） | 两位均「需要修改」：2 个 P1（Bash 提示符命令注入、终端清屏无效）、2 个 P2、若干 P3；无 P0。全部阻塞发现已修复并各有回归检查；**修复本身未经审查者复查** |
| 修复后复验 | 2026-12-05 | `tests/*.test.ts` 459 项：454 通过、1 既有失败（`integration.test.ts` 缺 `D:\root\.hermes\config.yaml`）、1 个与本轮无关的偶发（`session-concurrency`，Windows 文件锁 `EPERM`，单独重跑 3/3 通过）、3 跳过；巡检 tour71–75 连续 5 次 43/43 | 通过。工作项保持 `[~]`：按状态规则，转 `[x]` 需要独立审查对修复无阻塞发现 |
