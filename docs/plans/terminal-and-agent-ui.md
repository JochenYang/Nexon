# 计划：系统终端 + beUI agents 组件接线

- Status: done（终端与 beUI agents 组件已落地；正文保留历次排查记录）

分支：`feat/desktop-shell`（延续 `docs/plans/desktop-chrome-and-parity.md`）
日期：2026-12-04
来源：用户反馈「终端实现有问题，应当读取系统的 PowerShell / terminal / Git bash；当前实现并不是一个终端」，并要求把 beUI agents 组件（agent-activity、loading-states、ai-sidebar、approval-card、chat-app、citations、context-meter、file-diff、message-scroller、prompt-input、todo-list、tool-approval）接入桌面端。

## Goal / Why
- 终端面板要是一个**真正的系统终端**：探测并可选系统 shell（PowerShell 7 / Windows PowerShell / Git Bash / WSL / cmd；macOS/Linux 读 `$SHELL`），输出流式到达，支持多标签。
- 桌面端把 beUI agents 组件真正用起来，而不是只装在 `src/components/agents` 里。

## 现状（已核查）
| 项 | 现状 |
|---|---|
| 终端 shell | `src/pty.ts:resolveShell` 在 Windows 上优先 `bash -l`（Git Bash），其次 `powershell.exe`，**从不尝试 `pwsh`**；服务端 `POST /api/workbench/terminal` 启动时**没有传 shell 参数**（`new PtyTerminal(record.cwd, sid, name)`），界面没有选择器 |
| 终端输出 | 面板每 **400ms 轮询** `terminalRead`（`POLL_MS = 400`），回显滞后；服务端已支持多终端（`hub.terminals`）但面板只有一个 |
| beUI 组件 | 12 项中 11 项已安装；`context-meter` 未安装（已在本轮安装，新增 `agents/context-meter.tsx`、`motion/animated-number.tsx`，15 个同名文件判定一致未覆盖）；**未接线**：agent-activity、loading-states、ai-sidebar、chat-app、citations、message-scroller、todo-list、context-meter |

## 决策（本轮采用，用户未否决）
1. 终端：对齐 **主流 harness 的 profile 做法**（已核查参考实现打包产物：`node-pty` + ConPTY + `@xterm/xterm`，profile 概念含 `defaultProfile`/`pwsh`/`powershell.exe`/`git-bash`，addons 为 fit/clipboard/image）。默认 **PowerShell 7（pwsh）** → Windows PowerShell → Git Bash → WSL → cmd；macOS/Linux 用 `$SHELL` → zsh → bash。profile id 为 `pwsh`/`powershell`/`git-bash`/`wsl`/`cmd`；提供 shell 选择器 + 多标签（+ 新建 / × 关闭），输出改为 SSE 流式；补装 `@xterm/addon-clipboard`（Ctrl+C 复制选区、Ctrl+V 粘贴，剪贴板走 shell bridge）。
2. 外壳：以**视觉统一**为准（用户要求）。**不采用 `ChatApp`**：它把整个工作区包进 `rounded-2xl border border-border bg-background`，会在无边框窗口里再套一层圆角边框，与标题栏拖拽区、面板列冲突；用户自己的参考项目也是自绘外壳（`AppShell` + 自有 `Sidebar` 64/232px 轨道）。侧栏**有条件**换成 beUI `AnimatedSidebar`：必须保留 `--sidebar`/`--sidebar-border` 表面与边框、不引入第二层边框/圆角/阴影、收起态保持「侧栏消失 + 左上角展开按钮 + 线程头部文字」与探针 testid；若其图标轨道模式会迫使重做侧栏内容或回退已验收的收起布局，则保留现有侧栏并说明理由——视觉统一优先于动画。
3. `todo-list` 数据来源：**由模型维护计划**（用户确认：待办是「用户与模型讨论确定的开发计划」或「模型针对任务创建的计划」）——助手消息里的 ```` ```todo ```` 围栏块（JSON 数组）由内核解析成 `todo` 事件与会话状态，界面用 `todo-list` 渲染；状态必须反映真实进度（未完成不得标 completed，同时最多一个 in-progress）。

## Work items
| # | 优先级 | 内容 | 归属 | 状态 |
|---|---|---|---|---|
| T1 | P0 | `src/pty.ts`：新增 `listShells()`（`{id,label,file,args,kind}`），默认顺序改为 pwsh 优先，`resolveShell` 接受 shell id 或绝对路径 | 终端批次 | [x] `ShellProbe` 可注入平台/环境；Windows 顺序 pwsh → powershell → git-bash → wsl → cmd；`-NoLogo`（保留 profile）/ `-l`；`onData` 订阅 |
| T2 | P0 | `src/server.ts`：`GET /api/workbench/shells`（列表 + 默认 id）；`POST /api/workbench/terminal` 接受 `shell`；新增终端输出 SSE（保留 `terminals` 快照接口） | 终端批次 | [x] `shells` 路由、`shell` 透传（未知 id → 400）、`terminals/stream`（增量帧 + 退出帧 + 断开清理）；`tests/terminal-shells.test.ts` |
| T3 | P0 | `src/terminal.ts`（管道回退）接受同一个 shell 选择 | 终端批次 | [x] 走同一 `resolveShell`，带 `onData`；本机 node-pty 可用故仅用一次性脚本验证 |
| T4 | P0 | 面板：shell 选择器（beUI Select）+ 多标签（beUI Tabs + Button）+ EventSource 流式输出；每标签可重启/关闭 | 终端批次 | [x] 巡检 `terminal` 步骤通过：`shells` 返回 pwsh/powershell/git-bash/wsl/cmd（默认 pwsh），选择器 1 个、标签 1 个、xterm 存在、`echo tour-ok` 有回显 |
| U1 | P0 | `context-meter` 接入线程（数据用 `state.context_tokens/context_window/context_share`） | 界面批次 | [x] 接在 composer 下方（`contextLimit > 0` 时渲染），渲染层 tsc/lint/build 通过 |
| U2 | P0 | `message-scroller` 替换线程滚动容器（followOutput、busy、jumpButton） | 界面批次 | [x] 线程容器已换；巡检 `turn` 步骤消息可发出并回显 |
| U3 | P0 | `agent-activity` 渲染回合活动（由 tool_start/tool_end/thinking 事件构造 items） | 界面批次 | [x] 已接线（`AgentActivity` + `AgentProgress`）；内容需带工具调用的回合，**待 mock 回合验证** |
| U4 | P1 | `loading-states`：首 token 前 `ThinkingShimmer`、等待中 `ReasoningText`、耗时 `AgentProgress` | 界面批次 | [x] 三者均已接入线程与活动卡 |
| U5 | P1 | `ai-sidebar` 替换文件面板的表格为资源树（保留预览/下载） | 界面批次 | [x] 巡检 `panel1` 渲染真实目录数据 |
| U6 | P1 | `citations`：会话搜索命中用 `CitationList`；回答中的 `path:line` 引用渲染为 citation | 界面批次 | [x] 搜索命中走 `CitationList`，回答内 `path:line` 走 `Citations` |
| U7 | P1 | 侧栏换成 `AnimatedSidebar`（保留收起/展开 testid 与快捷键） | 界面批次 | [x] 巡检 `sidebar` 步骤：收起/展开 testid 均在 |
| U8 | P1 | `todo-list` 渲染 `state.todos`（契约见下） | 界面批次 | [x] 已接线（`todoItems`）；内容需模型回复带 ```` ```todo ```` 块，**待 mock 回合验证** |
| U9 | P0 | 线程头部重设计：14 个图标按钮 → 「面板」下拉（beUI DropdownMenu，9 项 + Alt+N 提示 + 当前项打勾）+「更多操作」菜单（重命名/置顶/归档/导出/删除，删除为 destructive） | 界面批次 | [x] 巡检 `headerMenus`：panels=9、actions=5；截图确认头部只剩两个控件；新增 `panels`/`moreActions` 六语言键（`tests/i18n.test.ts` 8/8） |
| U10 | P1 | 设置弹窗支持 Escape 关闭（有 select 展开时 Escape 归 select） | 界面批次 | [x] 巡检 `updates`：`closed:true` |
| U11 | P0 | 修「设置里改模型保存不了」：巡检发现输入后服务端仍是旧模型（`saved` 诊断） | 界面批次 | [x] **不是缺陷**：后端 POST 200 且读回一致；隐藏窗口不派发 focus 事件，`blur()` 触发不了 `onBlur`。显示窗口（`NEXON_DESKTOP_SHOW=1`）下三阶段全部落盘：失焦 → `…X`、Enter → `…XY`、脚本清空后失焦 → `Z`，共 3 次 POST，弹窗全程打开。巡检改为 Enter 提交（两种窗口都可靠） |
| U12 | P1 | 助手消息不再重复显示计划围栏：渲染前剥掉 ```` ```todo ```` 块（含未闭合的尾部），计划只由 `TodoList` 呈现 | 界面批次 | [x] `withoutPlanFence()`；围栏仍留在 transcript 里，`lastPlanIn` 的恢复能力不受影响 |
| U13 | P2 | 巡检/探针加固：模型字段三阶段提交验证、终端键入每字符 25ms 且等 shell 提示符、断言输出行而非命令行、`NEXON_DESKTOP_SHOW` 开关、脚本化模型带计划围栏 | 工具 | [x] `desktop/main.js`、`desktop/scripts/tour.js`、`desktop/scripts/mock-service.mjs` |
| V1 | P0 | `src/prompt.ts`：多步任务用 ```` ```todo ```` 围栏块维护计划（pending/in-progress/completed/cancelled） | 内核批次 | [x] 提示已写入，`RUNTIME_PROMPT` 224 词（预算 150–230） |
| V2 | P0 | `src/agent.ts`：解析助手消息中最后一个 todo 块，更新 `agent.todos` 并发 `todo` 事件；非法 JSON 忽略并保留上一份 | 内核批次 | [x] `parseTodoBlock` + `adoptTodos`；主会话另补 `lastPlanIn(transcript)`，恢复会话时找回计划 |
| V3 | P0 | `src/controller.ts`：`state().todos` + `todo` 事件透传 | 内核批次 | [x] `state().todos` 与 `{type:"todo"}` 转发；`HISTORY_TYPES` 有意不扩展（计划可由 `state().todos` 恢复） |

### 契约（跨批次，必须一致）
- 会话状态：`state.todos: { id: string; title: string; status: "pending" | "in-progress" | "completed" | "cancelled" }[]`（无计划时为 `[]`）。
- 事件：`{ type: "todo", todos: [...] }`。
- 终端：`GET /api/workbench/shells` → `{ shells: { id: string; label: string; kind: string }[]; default: string }`；`POST /api/workbench/terminal { action: "start", session, shell? }`；`GET /api/workbench/terminals/stream?session=&id=` → SSE `data: {"cursor":number,"output":string}`（保留 `GET /api/workbench/terminals?session=&id=&after=` 作为快照/回填）。
- 界面批次不得改终端相关文件；终端批次不得改 `App.tsx`；内核批次不得改 `src/server.ts`。

## Ruled out
| 项 | 原因 |
|---|---|
| 整体改用 `ChatApp` 外壳 | 需要重验标题栏拖拽区、面板列与设置弹窗，收益小于风险；本轮只换侧栏 |
| 在 Electron 里嵌入 Windows Terminal | 无法嵌入外部终端窗口；改为探测并 spawn 系统 shell |
| 为 todo-list 新增一个工具 | 内核坚持「一个 bash 工具」；改用消息里的围栏块 |

## Test plan
| # | 用例 | 预期 | 验证方式 |
|---|---|---|---|
| 1 (T1/T2) | `GET /api/workbench/shells` | 返回本机可用 shell 与默认 id；Windows 上存在 pwsh 时默认 `pwsh` | 单元测试（探测逻辑可注入 PATH） |
| 2 (T2/T3) | 指定 shell 启动终端 | 进程为所选 shell；不可用时给出可读错误 | 单元测试 |
| 3 (T2/T4) | 终端输出 | 写入后 SSE 收到增量；快照接口仍可用 | 单元测试 + 探针 |
| 4 (T4) | 多标签 | 新建/关闭标签，切换后各自保留会话 | 探针（`NEXON_DESKTOP_PROBE` 扩展） |
| 5 (U1–U8) | 组件接线 | 渲染层 tsc/build/lint 通过；页面文件硬编码 0 命中；面板字符串六语言齐全 | 命令 + `audit_hardcoded.py` + `tests/panel-strings.test.ts` |
| 6 (V1–V3) | 模型计划 | 助手消息含 todo 块 → `state.todos` 更新并发事件；非法 JSON 不破坏既有状态 | 单元测试（脚本化 provider） |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `npx tsx --test <非 integration 测试文件>`
- `npm run build`
- `cd desktop/renderer && npm run lint`
- `python <design-system-engineer>/scripts/audit_hardcoded.py desktop/renderer/src`
- `NEXON_DESKTOP_SMOKE=1 NEXON_DESKTOP_PROBE=1 node desktop/scripts/smoke.js`

## Deferred
| 项 | 为什么本轮不做 |
|---|---|
| 终端会话持久化（重启应用后恢复标签） | 需要落盘终端状态，超出本轮范围 |
| 终端输出回放/搜索 | 同上 |

## Rollback
- 终端：`src/pty.ts`、`src/terminal.ts`、`src/server.ts` 的终端路由、面板与 `api.ts` 的终端方法可整体 revert（保留 400ms 轮询的旧面板作为回退）。
- 界面：`App.tsx` 与各面板可整体 revert；`context-meter` 的两个新文件可直接删除。
- 内核：`src/prompt.ts`、`src/agent.ts`、`src/controller.ts` 的 todo 相关改动可整体 revert。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 落地与验证 | 2026-12-04 | 后端 `tsc` 0；渲染层 `tsc -b --force` 0、oxlint 0/0、`build:renderer` OK；页面文件硬编码 0 命中；非 integration 测试 **241/241**；功能巡检 **29/29**（`NEXON_BIN=mock-service` + `NEXON_DESKTOP_SHOW=1`）；探针模型三阶段 3 次 POST | 终端是真实系统终端（默认 pwsh、5 个 shell、SSE 回显、输出行断言通过）；头部两个菜单；计划卡渲染且消息里不再重复显示围栏 |
| 排查 | 2026-12-04 | 巡检 `shells` 404 → `dist/` 未重建（15:01 的旧构建里没有该路由）；设置弹窗 Escape 不关闭 → 已修；「模型保存不了」→ 隐藏窗口不派发 focus 事件，`blur()` 触发不了 `onBlur` | 冒烟/巡检前必须 `npm run build`；需要真实焦点行为时加 `NEXON_DESKTOP_SHOW=1`；巡检改为 Enter 提交 |
| 本轮发现（待修） | 2026-12-04 | 被拒绝的命令在界面上显示「权限模式阻止」，而内核给的是 `Not run: this folder is not trusted yet.`；每次应用/冒烟启动泄漏一个 `web --daemon` 后端（实测残留 5 个） | 前者改界面（显示工具自带原因）；后者派 `builder`：应用退出时关掉自己启动的后端 |

