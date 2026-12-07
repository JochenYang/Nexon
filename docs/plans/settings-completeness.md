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
| W1 | P0 | `progress_updates`：`runBash` 增加增量回调；`Agent` 在开关打开时发 `tool_output`（`{ delta }`），按时间与字节节流（命令跑过一小段时间后才开始发，避免短命令刷屏）；控制器把设置传给 Agent；关闭时一个事件都不发 | [ ] |
| W2 | P0 | 推理强度「模型默认」：`configure("reasoning_effort", "")` 清掉会话的 `cfg.reasoningEffort`（现在空串被 `isReasoningEffort` 挡掉，会话保留旧值）；新会话保存空值时不再回落到 `config.json` 里的 `reasoningEffort` | [ ] |
| W3 | P0 | 设置保存失败：`changeSetting` 的 catch 里给出可见的错误（toast，带原因）并把本地值回滚到服务端返回的那份；`POST /api/settings` 的 400（shell 不可用、键不可写）要能被看到 | [ ] |
| W4 | P0 | MCP 可见性：`readMcpConfig` 的错误与「全部禁用」的条目进入 `/mcp` 响应（现在直接 return，页面显示「未配置」）；Tools 页与右侧 MCP 面板都能显示原因（面板的类型缺 `blocked`/`scope`） | [ ] |
| W5 | P1 | MCP 重载：新增会话级重载接口（调 `hub.startMcp()`），Tools 页放「重新加载」按钮；文案不再让用户「去改 mcp.json 后重启」 | [ ] |
| W6 | P1 | 小缺陷与残留：Tools 页无会话时的空态与三个请求的错误显示；`hooks.error` 从不显示；`schedules.json` 损坏时显示错误而不是空列表；Memory 页初始项目在 `overview` 晚到时自动选中；「检查更新」按钮的调用加 try/catch；数据页显示 `config.json` 的真实路径；删掉死键 `show_thinking`、`api_base`、`api_key_env` 与死 IPC `set-shortcuts`；删掉 15 个未使用的设置文案键（六种语言）；更新 `settings-window.md` 的页面 id 与实现一致 | [ ] |
| W7 | P1 | 测试与验证：服务端单测、核心全量测试、渲染层检查、真实窗口走查 | [ ] |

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
