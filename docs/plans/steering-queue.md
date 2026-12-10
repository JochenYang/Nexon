# 运行中插话与排队消息

- Status: active
- Plan date: 2026-12-10
- Risk: medium

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
模型在跑的时候，人可以接着说下一句话。回车是「插话」：模型下一次调用时读入；Ctrl/⌘+Enter 是「排队」：等这一轮结束，作为新一轮发出。排队中的消息在输入框上方列出，可以撤回。没被读到的插话不丢。

内核早有这两条路（`controller.send(text, mode)`、`agent.steer`、`unqueue`），缺的是桌面端：运行中输入框被锁住、发送键变成停止键、排队消息不显示。另有一个内核漏洞：模型给出最后一段文字答复时若还有没读到的插话，这一轮直接结束，那条插话没人读。

## Scope
- Must-have: 运行中可发送；回车插话、Ctrl/⌘+Enter 排队；排队消息条可撤回；最后一轮没读到的插话再调用一次读进去；一轮结束时仍未读到的插话转为排队；通用设置里选运行中默认是插话还是排队；插话消息在会话里显示状态
- Out of scope: 排队消息的编辑与重排；「立即发送」；带附件的插话（保持现状：附件留给下一条消息）

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 运行中另加一个独立的输入框；发送键与停止键并排 | 两个输入框让人不知道该用哪个；两个按钮并排也一样（用户 2026-12-10：只想发第二条消息时只应有发送键） |
| 插话一律等这一轮结束再发（不做插话） | 用户 2026-12-10 要的是「直接插话或者引导输入」 |
| 没读到的插话直接丢弃 | 代码里写明「不能丢」；参考做法是续跑或改投排队 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 内核：`src/agent.ts` 在「模型给出纯文字答复、准备结束本轮」时，若还有没读到的插话且下一轮还有余量（轮次与费用上限），把它们写进对话并继续下一次调用 | [x] |
| W2 | P0 | 内核：`src/agent.ts` 的插话队列带上消息号（`steer(text, n?)`、`takeSteer()`）；`src/controller.ts` 在一轮结束后把未读插话转成排队消息（带 `steerN`），`runTurn` 发出的 `user` 事件带 `replaces`；收尾等钩子期间若已有新一轮开始则不再动队列 | [x] |
| W3 | P0 | 测试：最后一轮写答复时插话 → 下一次调用读到；轮次已用尽时插话 → 不写进对话、留给调用方；一轮被中断时留下的插话 → 变成下一轮；三条各自去掉修复后变红 | [x] |
| W4 | P0 | 界面：`components/agents/prompt-input.tsx` 增加 `running`（补丁，带注释）：运行中输入框为空时是停止键，有字时只剩发送键，回车仍可发送（用户 2026-12-10：想发第二条消息时只应有发送键） | [x] |
| W5 | P0 | 界面：`App.tsx` 运行中传 `running`；占位提示说明两种发送方式；`send()` 在运行中排队时不提前把消息画进会话 | [x] |
| W6 | P0 | 界面：排队消息条（输入框上方浮层，与待办条同一规则）列 `session.queued_messages`，每条可撤回；`api.unqueue`；处理 `queue_changed` / `unqueued` 事件带来的状态 | [x] |
| W7 | P1 | 界面：被转成排队的插话开始新一轮时，移除它已有的那一行并在本轮的位置重画，不重复出现 | [x] |
| W8 | P1 | 文案：六语言 | [x] |
| W9 | P1 | 真实窗口探针：运行中回车插话、Ctrl+Enter 排队、撤回排队消息、最后一轮插话被读到 | [x] |
| W10 | P1 | 设置：通用设置加「运行中发送」（`send_while_running`：`steer` / `queue`），回车按它、Ctrl+Enter 取另一种；占位提示与按键提示随之切换（用户 2026-12-10 问「有没有设置」） | [x] |
| W11 | P1 | 界面：插话消息在会话里标出「插话」，读入前写「下一次调用时读入」；内核在读入时发 `steer_read`，页面据此撤掉等待字样 | [x] |
| W12 | P1 | 审查后补强：`steer_read` 写进记录（重开对话不再显示「等待读入」）；撤回排队消息时一并移除会话里那条插话行；工具批次结束时同样看轮次余量；空闲时不再提示 Ctrl+Enter；补三处测试 | [x] |
| W13 | P1 | 第三次审查后补强：撤回由插话转来的排队消息时，记录里写一条只有编号的 `steer_withdrawn`（重开对话不再画出那一行）；排队与否以服务端的回答为准（页面以为空闲而服务端正忙时，撤掉提前画的那一行）；补三处测试；回滚说明补全 | [x] |
| W14 | P1 | 探针查出的三处缺陷：删除控件取消后回到原位（按步骤量宽度，量的是当前这一步）；发送的返回不再用旧状态覆盖新到的状态，也不再清掉之后输入的文字；侧边栏行菜单里的操作不再打开那一行的会话 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1–W3 | 条目全 [x]；`npx tsc --noEmit -p .` 0；相关测试通过且去掉修复后变红 |
| 2 | W4–W8、W10–W14 | 条目全 [x]；渲染层三项检查通过 |
| 3 | W9 | 真实窗口探针全过（用户测完应用后再跑，不弹窗） |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 最后一轮答复期间送来的插话由下一次调用读入 | added | `src/agent.ts`（`send()` 的纯文字收口处） |
| 一轮结束时未读插话转为排队消息 | added | `src/agent.ts`（`steer` / `takeSteer`）、`src/controller.ts`（`runTurn` 收尾） |
| 运行中可发送：输入框为空时是停止键，有字时只剩发送键 | added | `desktop/renderer/src/components/agents/prompt-input.tsx`（`running`） |
| 运行中默认是插话还是排队可在通用设置里选 | added | `desktop/renderer/src/settings/pages/general.tsx`、`src/server.ts`、`src/session.ts` |
| 插话消息在会话里标出状态，读入后撤掉等待字样 | added | `desktop/renderer/src/App.tsx`、`src/agent.ts`（`steer_read`）、`src/controller.ts` |
| 撤回排队消息时，会话里那条插话行一并移除，重开对话也不出现 | added | `src/controller.ts`（`unqueue` 带 `n`、记录 `steer_withdrawn`）、`desktop/renderer/src/App.tsx` |
| 排队消息不提前出现在会话里：是否排队以服务端的回答为准 | modified | `desktop/renderer/src/App.tsx`（`send`） |
| 排队消息条与撤回 | added | `desktop/renderer/src/App.tsx`、`desktop/renderer/src/api.ts` |
| 删除确认取消后，控件回到原位 | fixed | `desktop/renderer/src/components/motion/delete-button.tsx` |
| 侧边栏行菜单里的操作不打开那一行的会话 | fixed | `desktop/renderer/src/components/agents/ai-sidebar/resource-menu-action.tsx` |
| 发送的返回不覆盖已到的新状态，不清掉之后输入的文字 | fixed | `desktop/renderer/src/App.tsx`（`send`） |
| 空闲时发送、Ctrl+Enter、停止键 | 不变 | `desktop/renderer/src/App.tsx` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 最后一轮写答复时插话 | 脚本化模型第一次调用返回纯文字，调用期间 `agent.steer("…")` | 再调用一次，第二次调用的对话里有这条插话；结果是 done；记录里有它 | `npx tsx --test tests/steer-queue.test.ts` | PASS（去掉续跑分支后变红：实际 `First answer.`，期望 `Second answer.`） |
| 2 (W2) | 被中断的一轮留下的插话 | 运行中 `steer`，随后 `interrupt()` | 这条插话成为排队消息并作为下一轮发出；它的 `user` 事件带 `replaces` | 同上 | PASS（去掉转换后变红：等下一轮超时） |
| 3 (W1) | 轮次已用尽时插话 | `maxTurns: 1`，第一次调用期间 `agent.steer("…")` | 不再调用；结果是 done；插话没有被写进对话，`takeSteer()` 仍拿得到 | 同上 | PASS（去掉上限判断后变红：实际 `max_turns`，期望 `done`） |
| 4 (W4–W9、W14) | 真实窗口 | 运行中回车、Ctrl+Enter、点撤回、停止、切换通用设置、重开对话；删除控件的整个流程；侧边栏行菜单复制 ID | 插话出现在会话里并在读入后撤掉等待字样；排队消息出现在输入框上方并可撤回；重开对话后不出现已撤回的消息；删除确认不移动行，取消后回到原位 | `.devflow/tmp/batch-probe.cjs`（隔离数据目录、脚本化模型） | PASS（51 项全过；查出并修掉三处缺陷，见 W14） |
| 5 (W11) | 插话被读入时发出通知 | 运行中 `steer`，随后放行第一次调用 | 记录里有 `steer_read`，编号与插话的 `user` 事件相同；下一次调用带着它 | `npx tsx --test tests/steer-queue.test.ts` | PASS（去掉通知后变红：找不到 `steer_read`） |
| 6 (W12) | 读入通知写进记录 | 同上 | `history()` 里也有 `steer_read`，重开对话不会把消息显示成还在等 | 同上 | PASS（从 `HISTORY_TYPES` 去掉后变红：只这一条断言失败） |
| 7 (W12) | 工具批次结束时没有余量 | `maxTurns: 1`，第一次调用返回工具调用，调用期间 `agent.steer` | 结果是 `max_turns`；插话没有被写进对话，`takeSteer()` 仍拿得到，没有 `steer_read` | 同上 | PASS（去掉工具路径的上限判断后变红：实际 `[]`、期望 `["one more thing"]`） |
| 8 (W10) | 运行中发送方式只接受两种值 | POST `send_while_running`：`later` / `queue` | `later` 返回 400；`queue` 存下并能读回；没设过时是 `steer` | `npx tsx --test --test-name-pattern "while a turn runs" tests/server.test.ts` | PASS（放宽取值判断后变红：实际 200、期望 400；把键移出 `SETTINGS_KEYS` 后变红：读回 `steer`） |
| 9 (W13) | 撤回由插话转来的排队消息 | 先排队一条、再插话一条，停止这一轮；排队那条跑起来后撤回插话 | `unqueued` 事件带插话的编号；记录里有 `steer_withdrawn`；队列为空；这条消息之后没有跑 | `npx tsx --test tests/steer-queue.test.ts` | PASS（去掉事件里的 `n` 后变红：实际 `undefined`、期望 `2`；关掉记录那一条后变红） |
| 10 (W13) | 费用上限已用尽时插话 | `maxCostUsd: 0.01`、一次调用花 0.015，`maxTurns: 6`，第一次调用期间 `agent.steer` | 不再调用；结果是 done；插话没有被写进对话，`takeSteer()` 仍拿得到 | 同上 | PASS（去掉余量判断里的费用条件后变红：实际 `max_cost`、期望 `done`） |
| 11 (W10) | 手改的非法值 | 往 `settings.json` 写 `send_while_running: "later"`，再读 `/api/settings` | 读回 `steer` | `npx tsx --test --test-name-pattern "while a turn runs" tests/server.test.ts` | PASS（把读法改成 `?? "steer"` 后变红：实际 `later`） |

## Verification commands
- `npx tsc --noEmit -p .`
- `npx tsx --test tests/steer-queue.test.ts`
- `npm test`
- `cd desktop/renderer && npx tsc -b && npx oxlint src && npx vite build`
- `npm run build:core`

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 排队消息的编辑、重排、「立即发送」 | 参考做法有，但用户只提了发送与撤回 | 用户提出时 |
| 带附件的插话 | 内核现状是附件留给下一条消息 | 用户提出时 |
| 既有配置里由旧对话框自动填入的输出上限 | 存进配置后无法分辨是人填的还是目录抄来的，清理要改用户的真实配置 | 用户确认后做一次性清理；在此之前弹窗会对「与目录数值相同」的条目给出提示 |

## Rollback
各步互相独立，按要退回的行为挑：

- 最后一轮插话没人读：去掉 `agent.ts` 纯文字收口处的续跑（W1）。
- 未读插话留在队列里不转排队：去掉 `controller.ts` 收尾的转换（W2）。
- 运行中不能发送：界面把 `running` 去掉（W4）。
- 运行中默认方式回到「没有这个设置」：去掉通用设置里的「运行中发送」与 `server.ts` / `session.ts` 的 `send_while_running`（W10）；页面缺这个键时按插话处理。
- 插话消息在会话里不显示状态：去掉 `App.tsx` 气泡下方的状态行，以及 `agent.ts` 的 `steer_read`（W11）。
- 撤回排队消息后会话里那一行留着：去掉 `unqueue` 的 `n` 与记录里的 `steer_withdrawn`，以及 `App.tsx` 的 `unqueued` / `steer_withdrawn` 分支（W12、W13）。
- 排队消息提前画进会话：去掉 `send()` 里按服务端回答撤掉那一行的那段（W13）。

已提交的 `send` / `steer` / `unqueue` 接口不变。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1 | 2026-12-10 | `npx tsc --noEmit -p .` 0；`tests/steer-queue.test.ts` 3 项通过，三条各自去掉修复后变红；`tests/edit-rollback.test.ts`、`tests/retract.test.ts` 通过 | 通过 |
| 2 | 2026-12-10 | 渲染层 `tsc -b` 0、`oxlint` 0、`vite build` 0；六语言字符串测试 9 项通过 | 通过 |
| 3 | 2026-12-10 | 用户同意后跑真实窗口探针 `.devflow/tmp/batch-probe.cjs`：51 项全过（删除控件 11 项、行菜单复制 ID 6 项、运行中单按钮与插话排队 15 项、撤回 5 项、停止 3 项、通用设置 7 项、重开对话 2 项…以脚本为准）。查出三处缺陷并修掉（W14），修后重跑仍全过；渲染层 `tsc -b` 0、`oxlint` 0、`vite build` 0 | 通过 |
| 补充 | 2026-12-10 | 用户提出三项：运行中只留一个按钮（空着是停止键，有字只剩发送键）、通用设置里选运行中默认是插话还是排队、插话消息在会话里的状态显示。三项已实现；`steer_read` 新测试通过并做变异验证；内核 `tsc` 0、`build:core` 0；渲染层三项 0；六语言字符串测试 9 项通过 | 通过 |
| 补充（审查后） | 2026-12-10 | 第二次全批审查（APPROVE_WITH_COMMENTS）的意见逐条核对后修完（W12）：内核 `tsc` 0、`build:core` 0；`tests/steer-queue.test.ts` 5 项通过，`tests/server.test.ts` 新用例通过，三处新断言各自去掉修复后变红；渲染层 `tsc -b` 0、`oxlint` 0、`vite build` 0；六语言字符串测试 9 项通过 | 通过 |
| 补充（第三次审查后） | 2026-12-10 | 第三次全批审查（APPROVE_WITH_COMMENTS，无阻塞）的意见修完（W13）：内核 `tsc` 0、`build:core` 0；`tests/steer-queue.test.ts` 7 项通过，`tests/server.test.ts` 新用例通过，四处变异各自变红后恢复；记录相关的 44 项通过；渲染层三项 0；六语言字符串 9 项通过。修之前那次全量 `npm test`：1046 项、1041 通过、0 失败、5 跳过；修之后：1048 项、1043 通过、0 失败、5 跳过 | 通过 |
