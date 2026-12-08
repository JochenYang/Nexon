# 设置功能完整度：补齐审查发现的缺口

- Status: planned（等内核工具那一批落地后开工，避免两个实现者同时改 `src/agent.ts` 与 `src/controller.ts`）
- Plan date: 2026-12-06
- Risk: medium（改设置落盘、会话配置、事件流与审批可见性）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目。`[~]` 表示已改未审，`[x]` 表示已验证并通过审查。

## Goal / Why
用户 2026-12-06 要求「对设置功能的实现和完整度进行审查，没完成就改进补充」。当天的只读审查（`integrator`）逐页核对了七个设置页，结论：

- 七个页面的控件都有落盘与运行时消费者，设置写入的键全部在 `POST /api/settings` 的白名单内（跑出来的比对，差集为空）。
- 但有 1 个控件完全不生效、1 个对打开的会话不生效、保存失败全程静默；MCP 配置出错或全部禁用时界面显示「未配置」；改完 `mcp.json` 没有重载入口。
- MCP / Skills / Hooks 目前是纯只读展示；插件与扩展接口不存在（归下一批）。

协调者逐条抽查了 P1 的四条（`progress_updates` 无消费者、`reasoning_effort` 空值被忽略、`changeSetting` 的 catch 为空、`readMcpConfig` 的错误被吞），均成立。

## Scope
- Must-have:
  - W1 `progress_updates` 接上真实功能（现在只存不读）
  - W2 推理强度选「模型默认」对打开的会话生效，并能覆盖 `config.json` 里的值
  - W3 设置保存失败可见并回滚本地值
  - W4 MCP 配置错误与「全部禁用」在接口与界面上可见
  - W5 MCP 重载入口
  - W6 审查列出的其余小缺陷与残留
- Out of scope: MCP 服务器的增删改查与启停、工具级启用/禁用、插件与扩展接口（下一批）；`scheduled_mode` 界面；`websearch` 的环境变量界面；供应商 `keyRef: env:NAME` 的界面入口

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 把 `progress_updates` 开关直接删掉 | 页面已经会处理 `tool_output` 事件（`App.tsx:277` 按 `delta` 追加输出），runtime 只是从不发；接上比删掉更符合「没完成就补齐」 |
| 让界面写项目级 `.nexon/mcp.json` | 写配置文件属于信任边界（`settings-window.md` 的既有决定）；下一批的 MCP 写接口只写用户级 `~/.nexon/mcp.json`，项目级保持只读展示。这是协调者的判断，用户可以改 |
| 把 MCP / 插件一起塞进本批 | 用户给的顺序是先补齐设置，再做客户端与 runtime 的对接 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | `progress_updates`：`runBash` 增加增量回调；`Agent` 在开关打开时发 `tool_output`（`{ delta }`），按时间与字节节流（命令跑过一小段时间后才开始发，避免短命令刷屏）；控制器把设置传给 Agent；关闭时一个事件都不发 | [~] 内核已改（`src/bash.ts` 的 `onOutput`、`src/agent.ts` 的节流发射、`src/controller.ts` 接线）；协调者复跑 `tsc` 0、相关 109 项测试全过；待走查与审查 |
| W2 | P0 | 推理强度「模型默认」：`configure("reasoning_effort", "")` 清掉会话的 `cfg.reasoningEffort`（现在空串被 `isReasoningEffort` 挡掉，会话保留旧值）；新会话保存空值时不再回落到 `config.json` 里的 `reasoningEffort` | [~] 内核已改（`configure` 清空、`currentConfig`/`controller()` 不再回落、设置页的 `null` 落盘为 `""`）；同上 |
| W3 | P0 | 设置保存失败：`changeSetting` 的 catch 里给出可见的错误（toast，带原因）并把本地值回滚到服务端返回的那份；`POST /api/settings` 的 400（shell 不可用、键不可写）要能被看到 | [~] 界面已改（2026-12-07）：`changeSetting` 返回拒绝原因，`Workbench` 的 `change` 弹 toast 并把值回滚到服务端那份；真实窗口走查待 W7 |
| W4 | P0 | MCP 可见性：`readMcpConfig` 的错误与「全部禁用」的条目进入 `/mcp` 响应（现在直接 return，页面显示「未配置」）；Tools 页与右侧 MCP 面板都能显示原因（面板的类型缺 `blocked`/`scope`） | [~] 内核已改（顶层 `error`、禁用项带 `blocked`/`scope`）；界面已改（Tools 页 2026-12-07 起也显示 200 响应里的顶层 `error`，MCP 面板早已显示）；待走查 |
| W5 | P1 | MCP 重载：新增会话级重载接口（调 `hub.startMcp()`），Tools 页放「重新加载」按钮；文案不再让用户「去改 mcp.json 后重启」 | [~] 内核已改（`POST /api/sessions/:id/mcp/reload`）；按钮在 Tools 页 MCP 卡片的标题行（2026-12-07）；待走查 |
| W6 | P1 | 小缺陷与残留：Tools 页无会话时的空态与三个请求的错误显示；`hooks.error` 从不显示；`schedules.json` 损坏时显示错误而不是空列表；Memory 页初始项目在 `overview` 晚到时自动选中；「检查更新」按钮的调用加 try/catch；数据页显示 `config.json` 的真实路径；删掉死键 `show_thinking`、`api_base`、`api_key_env` 与死 IPC `set-shortcuts`；删掉 15 个未使用的设置文案键（六种语言）；更新 `settings-window.md` 的页面 id 与实现一致 | [~] 全部已改（界面部分 + 内核的 `paths.config`、损坏的 `schedules.json` 报错、死键）；协调者复跑 `tsc` 0、相关测试全过；待审查 |
| W7 | P1 | 测试与验证：服务端单测、核心全量测试、渲染层检查、真实窗口走查 | [~] 单测、渲染层 `tsc`/`oxlint`/`vite build` 已过；真实窗口覆盖了工具页的 MCP 卡片（列表、原因、重新加载按钮、开关）与钩子空态之外的部分；「`mcp.json` 写错时显示原因」「设置保存失败回滚」「模型默认」三条走查未做；独立审查未做 |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3, W4 | 核心类型检查与全量测试通过；新测试在改前会失败 |
| 2 | W5, W6 | 渲染层 tsc/oxlint/build 通过 |
| 3 | W7 | 真实窗口走查通过；一轮独立审查（reviewer + guard）通过 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| `progress_updates` 只存不读 | modified | `src/bash.ts`、`src/agent.ts`、`src/controller.ts`、`src/server.ts` |
| 「模型默认」对打开的会话无效 | modified | `src/controller.ts`、`src/server.ts` |
| 设置保存失败静默 | modified | `desktop/renderer/src/App.tsx` |
| MCP 配置错误显示为「未配置」 | modified | `src/server.ts`、`src/mcp.ts`、Tools 页、右侧 MCP 面板 |
| 改完 `mcp.json` 要重启才生效 | modified | `src/server.ts`、Tools 页 |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|---------|------|----------|------|
| 1 (W1) | 开关打开 | 跑一条输出多行、持续数秒的命令 | 收到若干 `tool_output`，末尾 `tool_end` 的输出与最终输出一致 | 单测 + 走查 | 待跑 |
| 2 (W1) | 开关关闭 | 同上 | 没有 `tool_output` | 单测 | 待跑 |
| 3 (W2) | 模型默认 | 会话等级 `high`，设置里选「模型默认」 | 会话的等级被清掉，请求不带 `reasoning_effort` | 单测 + 走查 | 待跑 |
| 4 (W3) | 保存失败 | 让 `POST /api/settings` 返回 400 | 页面出现带原因的错误，控件回到旧值 | 走查 | 待跑 |
| 5 (W4) | MCP 配置写错 | `mcp.json` 里写错一个字段 | Tools 页与面板显示原因，不是「未配置」 | 单测 + 走查 | 待跑 |
| 6 (W5) | 重载 | 改 `mcp.json` 后点「重新加载」 | 列表更新，不重启应用 | 走查 | 待跑 |
| 7 (W6) | 残留清理 | 全仓 grep 被删的键与文案 | 没有引用 | 命令 | 待跑 |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit && npx tsx --test tests/*.test.ts`
- `cd desktop/renderer && npx tsc -b --pretty false && npx oxlint && cd ../.. && npm run build`
- 真实窗口走查（隔离主目录，启动前先说明会在屏幕上看到什么）

## Rollback
W1 去掉 `runBash` 的回调与 `tool_output` 发射即可回到「只存不读」；W2 是 `configure` 与新会话配置各一处条件；W3 是 `changeSetting` 的 catch；W4/W5 是 `/mcp` 响应的形状与一个新路由；W6 逐条独立。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 审查 | 2026-12-06 | `integrator` 只读审查：七页控件表、缺口清单（P1 五条、P2 十五条）、MCP/插件现状；协调者抽查 P1 四条成立 | 缺口确认，范围定为 W1–W7 |
| 内核落地 | 2026-12-07 | `backend` 实现 W1/W2/W4/W5 与 W6 的内核部分；协调者复跑 `npx tsc -p tsconfig.json --noEmit` 退出码 0、`tests/server.test.ts tests/scheduler-core.test.ts tests/session-model.test.ts tests/cli-extras.test.ts tests/modes.test.ts tests/session-fork.test.ts tests/plugins.test.ts` 共 109 项全过 | 内核 `[~]`；一次测试挂起 22 分钟的根因是进度用例没设权限模式、命令卡在审批等待，已在测试里修掉并给 SSE 等待加了 30 秒上界 |
| 残留缺陷 | 2026-12-07 | `startMcpNow` 在零服务器时保留旧 registry；重载时配置不可读会同时返回旧列表与新 `error`；`scheduler.ts` 的定时任务仍回落 `config.json` 的推理强度 | 前两项并入 `mcp-and-plugins.md` 的契约一并修；第三项不在本批范围 |
| 独立审查后的界面修复 | 2026-12-07 | 原生搜索开关只对 Anthropic Messages 与 Responses 两种格式显示，其它格式保存时写 `false`；钩子导入认应用自己写的数组形式；钩子文件读不到时添加 / 导入 / JSON / 保存全部关闭并写明原因（否则保存会覆盖没读到的行）；`configPath` 标签由「设置文件」改为「配置文件」；工具开关连点用待提交集合，不再互相覆盖；删除确认改成固定槽位 `ConfirmSlot`（普通按钮与确认对叠在同一格，未用的那个保留占位），用户报告的「删除时按钮乱跳」消失。真实窗口 `tools-page-probe` 34/34、`extensions-probe` 22/22，其中几何断言实测确认前后开关、编辑按钮与行右边缘坐标不变 | 本批完成 |
| 别的客户端的 MCP 写法 | 2026-12-08 | 用户报告「MCP 通过 JSON 编辑无法保存」，并说明那份配置在别的工具里可用。查明三处：JSON 编辑器只认单个服务器，粘贴整份文件（`mcpServers` / `servers` / `mcp.servers`）会被当成一个没有 `command` 的服务器；从别的工具里单独拷出来的一个服务器（`{ "名字": { … } }`，没有外层）同样如此；`type` 只认 `stdio` 与 `http`，别的工具写的 `remote`、`streamable-http`、`sse`、`local` 被拒。现在整份文件里唯一的那个服务器、以及不带外层的单个命名服务器都会被取出来并带上名字，含多个服务器时按名字拒绝；这些 `type` 名称按同一种服务器读取，落盘时写成本应用自己的名字；缺 `command` 的报错写明远程服务器该写什么。新测试在改前失败；`tools-page-probe` 42/42（含不带外层的命名服务器） | 已验证 |
| 模型列表拖拽时的光标 | 2026-12-08 | 用户报告拖拽时鼠标闪烁禁用图标。浏览器在拖拽未被接受的位置画「禁止」光标，而行会在指针下移动，列表边缘、行间空隙与列表外的页面都会闪一下。拖拽期间改为整个窗口接受拖拽（`window` 上的 `dragover`），指针下不再有被拒绝的位置。`model-reorder-probe` 15/15 复跑通过；光标本身是系统绘制的，探针只能证明拖拽改序没被破坏 | 已验证 |
| 没有会话时工具页也能用 | 2026-12-08 | 用户报告启动后「无法添加 MCP 和工具都看不到了」：工具页的 MCP、工具、技能、钩子都通过会话读取，而启动时与「新建任务」后都没有会话。服务新增三条不依赖会话的读取（`GET /api/mcp`、`GET /api/skills`、`GET /api/hooks/specs`）与 `POST /api/mcp/reload`；页面在没有会话时读它们，服务器按配置列出、状态为已停止，添加 / 编辑 / 删除照常可用，工具卡说明为什么没有 MCP 工具。新测试在改前失败（路由不存在时 404）；`npm test` 821 项 816 过 / 5 跳过 / 0 失败；`tools-page-probe` 41/41（新增四项：无会话时列出服务器、提供添加按钮、添加成功、工具卡有说明） | 已验证 |
| 按钮不漂移（第二次） | 2026-12-08 | 用户两次报告「点编辑再取消或退出时按钮会漂移」（带开关的行）。查明三个原因并分别修掉：(1) 删除确认换成同一个按钮上的两态 `ConfirmButton`——两个标签叠放在同一网格单元（未用的那个 `invisible`），宽度由较宽的标签决定，不依赖固定宽度；两种状态用同一个 variant（armed 只换颜色），因为 primary 没有边框、比 outline 窄 2px。(2) 编辑器原来打开在卡片顶部，而被点的行可能在列表底部：真实鼠标点击会让浏览器滚动以保住被点按钮的可见位置，用户滚到编辑器再离开后那一行就不在原处了。现在 MCP 的编辑器**就地打开**（出现在那一行的位置，上面的行不动），并新增 `useScrollRestore`：打开时记住滚动位置，关闭时还原；钩子的两个编辑器同样处理。(3) 设置页滚动容器加 `scrollbarGutter: stable`（内容高度变化时滚动条出现 / 消失会把整列右端按钮横移）。`tools-page-probe` 45/45：实测编辑器顶边与被编辑行的顶边同为 298，上方行坐标不变，取消后开关 y 338→338、滚动位置 769→769，armed 前后按钮宽 69→69 | 已验证 |
| 保存 MCP 不再等服务器启动 | 2026-12-08 | 用户报告「添加完保存 MCP 会卡半天」。`addMcpServer` / `updateMcpServer` / `deleteMcpServer` 原来 `await hub.startMcp()`，一个启动慢或永不握手的服务器会把保存拖到连接超时（实测 44 秒）。现在写完文件即应答，服务器在后台启动（`startMcpInBackground`），未就绪的行显示「启动中」，工具页每 1.5 秒重读直到不再有启动中的行。启动标志改为同步计数（原先要等一个微任务才置位，刚保存的行会显示成「已停止」而不轮询）。行改为「配置来自文件、状态来自运行中的 registry」：合并时若沿用 registry 的行，会在重启完成前显示旧配置（探针实测：磁盘是 7001 而编辑器里是 7000），已改并由 `tools-page-probe` 覆盖。新测试 `mcp api: saving a server answers before it has started` 在改前失败（保存耗时 44 秒） | 已验证 |
| 步骤行不再有悬停气泡 | 2026-12-08 | 用户看到长命令的悬停气泡又大又多行、盖住会话，先要求限制气泡，随后决定「不要气泡，展开就能看」。`LineTooltip` 整个删除（步骤行、分组行、思考行）；行被截断时改为可展开，面板里先显示整条命令（命令类）或整句（其它），再显示输出。库的气泡是单行药丸样式（`rounded-full` + 不换行），多行内容会变成椭圆，这是用户看到「椭圆」的原因。`steps-probe` 29/29：长命令行可展开且面板含整条命令，悬停不出现任何气泡 | 已验证 |
| 模型请求超时改为「无数据 300 秒」 | 2026-12-08 | 用户报告运行中 `model call failed: Anthropic stream interrupted: request timed out`。原因不是协议：两个 provider 的 `linkAbort` 给整个请求设了 300 秒上限，流式回答跑满 5 分钟就被自己的定时器掐断。现在每收到一块数据就重新计时（`touch`），只有连续 300 秒没有数据才放弃，报错写明 `request timed out after 300s without data`（仍匹配 fallback 的判定）。新测试 `tests/provider-idle-timeout.test.ts` 三项，去掉 `touch` 后其中两项失败 | 已验证 |
| 独立审查后的修复 | 2026-12-08 | `reviewer` 与 `guard` 并行只读审查（`.devflow/settings-completeness/review-round1.md`、`review-round2.md`）：无阻塞发现。round 1 的两条 P2 与三条 should-fix、round 2 的一条 should-fix 与一条 P2 全部已修——关闭时不再漏掉正在启动的服务器；删除服务器立即停止，且**删除落在一次启动飞行中时，那次启动会被停掉并丢弃**（代数 `mcpGeneration`，否则被删的服务器会在它完成后被交回会话）；确认按钮宽度与语言无关；关闭后不再发起 HTTP 回退尝试；连接失败错误里的 URL 不再带 query 凭据（`safeUrl` 复用 `maskedUrl`）；未知 `type` 不再按字段推断目标。未改：关闭流程不等待子进程终止、`runCommand` 的依赖数组、选择器触发器的 `aria` 语义，列为后续项。每条修复都有测试，去掉修复后失败。`npm test` 827 项 821 过 / 5 跳过 / 0 失败（两次全量各有一次与本批无关的偶发失败：`todo.test.ts`、`unattended-pin.test.ts`，单独重跑均通过）；四个探针 45/45、22/22、17/17、29/29 | 已验证 |
| 网关流错误：报全字段 + 未输出时重试 | 2026-12-08 | 用户报告 M4 回合失败：`Anthropic stream error: unknown error, 100 (1000)`。会话记录（`~/.nexon/sessions/<id>/log/journal.jsonl`）显示是网关在流里发的 `error` 事件，发生在约 5 分 19 秒处；同回合上一次调用成功（6 分 30 秒、28,990 输出 token）。不是 Nexon 的超时，但适配器有两处不同：Anthropic / Responses 两条线路遇到流里的错误直接结束回合（OpenAI 兼容线路会重连最多 3 次），报错只取 `message` 一个字段。现在：模型尚未输出任何内容时流失败会重试（最多两次，间隔 1 秒、3 秒；调用方中止、4xx、自己 300 秒静默超时不重试）；上游错误按字段报告（`type` / `code` / `message` / `request_id` 等，密钥照旧遮蔽）。新测试 `tests/provider-retry.test.ts` 6 项，去掉修复后 3 项失败。可疑但未证实：我们给 M4 发的 `max_tokens` 是目录里的 262144，单次回答可以跑好几分钟 | 已验证 |
| 开关滑块「从上掉下来」的根因 | 2026-12-08 | 用户第三次报告漂移，描述为「添加服务器 / 取消编辑时开关像是从上掉下来的、有弹性」。前两次修的是位置（就地编辑、滚动还原、叠放标签），这次是动画：库里的滑块用 `layout`，页面任何重排（上方打开编辑器、行增删）都会让 Motion 把每个滑块从它**旧的屏幕位置**弹到新位置。逐帧采样实测：临时恢复 `layout` 时滑块相对轨道偏移 616px；去掉后为 0。现在滑块只按自己的开 / 关位移做动画（显式 `animate={{ x }}`，`THUMB_TRAVEL = 20`），禁用时的抖动改为相对静止位的偏移。`tools-page-probe` 47/47，其中 `switchThumbStaysPutWhenThePageMoves` 逐帧采样、`switchThumbStillTravels` 确认开关仍然会滑 | 已验证 |
| 重试判定标记在重新包装时丢失 | 2026-12-08 | 补 reviewer 建议的测试时发现：流里的「请求形状被拒」（`invalid_request_error` 等）和中止在读循环里被重新包装成 `stream interrupted` / `request failed` 时，`status` 与 `AbortError` 名字都丢了，于是 `worthRetrying` 判成「值得重试」，同一个请求会被再发一次并被同样拒绝。`keepIdle` 改为 `keepMarks`（保留 `idle` / `status` / 中止标记），两个 provider 都改；`upstreamErrorText` 遇到字符串形式的 `error` 直接取它（原先会报成 `type=error`）。新增 7 项测试（429 与 5xx 重试、连接没打开重试、形状拒绝不重试、中止不重试、空闲超时不重试、根上的 id 与字符串 error），去掉 `keepMarks` 的两行后 3 项失败。`npm test` 840 项 835 过 / 5 跳过 / 0 失败 | 已验证 |
