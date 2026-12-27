# CodeMode 后台任务结构化结果、顾问复核超时与长会话缓存修复

- Status: done
- Plan date: 2026-12-27
- Risk: medium

## Goal / Why

让模型直接用任务 ID 编排后台命令，能分别判断程序、工具调用和进程结果，并减少每次启动时重复发送的指导文字。同时修正最终顾问复核因 30 秒等待上限而频繁超时的问题，并消除长会话中由动态加载工具改写 `system`、台阶折叠改写极早历史、无粘性缓存键、早期图片淘汰与 Anthropic 工具断点缺失引发的 Prompt 缓存骤降。

## Scope

- Must-have: P0 打通后台 `bash` 与 `task` 的 `.json()`、成功 `.safe().facts` 和 SDK 说明。P1 精简模型可见文本及 `[subcalls]`，保留异常证据和任务关联。P0 统一顾问复核预算并只以总预算中止请求；P1 增加慢响应回归并同步设置默认值。P0 修复 `tool_search` / `code` 动态加载工具改写 `system`、修正 `tool_result_fold` 的校准放大与前段重写范围；P1 补齐中转粘性路由键、Anthropic `tools` 断点与批次图片淘汰。
- Out of scope: 前台命令语义、普通工具模式的直接调用、审批策略、并发限制、通知投递和持久化格式均保持原状；顾问提示词内容、模型选择和非阻塞主流程策略不变。不照搬 5 分钟阻塞等待，也不在交付后继续注入建议。不对所有中转硬发未确认兼容的私有请求头。

### 三层判定

| 层级 | 依据 | 判断范围 |
|---|---|---|
| CodeMode | `[code] done` 或 `[code] failed: …` | JavaScript 正常返回或未处理异常。保留现有超时、中止、启动错误诊断 |
| Subcall | `[subcalls]` 每项的 `id`、`name`、`ok` | 本次请求是否成功。启动、读结果、停止分别判断 |
| Task | `task_id`、`status`、已知时的 `exitCode` | 后台管理器在操作时观察到的进程状态。仅 `exited` 且退出码为 0 表示命令正常完成 |

```mermaid
stateDiagram-v2
    [*] --> running: 启动已受理
    running --> exited: 正常退出且退出码为 0
    running --> failed: 启动后报错或异常退出
    running --> stopped: 主动停止或正常关闭时停止
    running --> interrupted: 重启时发现遗留运行记录
```

- 当脚本捕获工具错误时，允许 `done` 与 `ok:false` 共存。当启动后脚本抛错时，已成功的调用保留 `ok:true` 和关联 ID，不能据此重启命令。
- 当查询已失败的进程成功时，返回 `ok:true` 和 `status:"failed"`。当 ID 不存在时，调用失败并提供稳定的错误码，不生成虚假 Task。
- 当阻塞读取超时且任务仍运行时，返回 `running`，保留通知资格。读取终态沿用现有消费规则，用户主动停止沿用通知抑制规则。

### 建议的模型可见契约

| 入口 | 成功结果 | 边界 |
|---|---|---|
| `tools.bash.json({…,run_in_background:true})` | `{task_id,status}` | 从启动记录取快照，启动时为 `running`。不重复通知说明、`notify`、`poll` |
| `tools.task.json({action:"list"})` | `{tasks:[{task_id,status,exitCode?,description?}]}` | 只含本会话任务，空列表为 `[]`，不读取日志正文 |
| `tools.task.json({action:"output",task_id})` | `{task_id,status,exitCode?,output}` | 保留已有输出上限、截断信号与完成消费语义，运行中不填虚构退出码 |
| `tools.task.json({action:"stop",task_id})` | `{task_id,status,exitCode?,stopReason?}` | 返回管理器实际结果，保留自然退出与停止竞争时的真实终态 |
| `tools.<name>.safe(args)` | `{ok,text,facts}` | 成功时传递已有允许公开的事实，包括可用的 `backgroundTaskId`。失败仍以值返回 |
| `tools.<name>(args)` | 字符串 | CodeMode 内启动回执精简为含 ID 与状态的短文本。默认调用和 `.json()` 在工具失败时仍抛错，其他工具的结构化回退行为不变 |

SDK 在具备相应能力时一次说明启动、自动通知、无需反复轮询、按需读取和停止，以及三层判定。说明必须在 `code_only` 最终提示词中可见，不依赖单个工具描述的 180 字符上限。自动通知受消费、停止与会话投递条件约束。

调用示例与预期输出（ID 为示例值）

```javascript
const task = await tools.bash.json({ command: 'npm run build:core', run_in_background: true })
await store('buildTask', task.task_id)
inspect(task)
```

```text
[code] done
[inspect]
{"task_id":"bg-example","status":"running"}
[subcalls]
[{"id":203,"name":"bash","ok":true,"backgroundTaskId":"bg-example"}]
```

`[inspect]` 只展示脚本选择的内容。`[subcalls]` 独立保留关联 ID，按子调用 ID 排序。仅在模型文本中省略 `approval:"allowed"` 和 `truncated:false`，缺失字段不能作为授权凭据。保留其他审批状态、真实截断、错误码和内部完整事实。

### 补充诊断：顾问复核超时（2026-12-27）

- 现场日志 `mxzze6zw-edc8b7` 两次最终检查均为 `outcome=timeout`、`durationMs=30123/30109`、`phase=response`，模型 `MiniMax-M4`，`selectedTokens=16309/16307`。30 秒内未收到响应头，请求被 `review_final_wait_s=30` 主动中止。
- 实测当前真实配置 `minimax-m-plan-44badc / MiniMax-M4 / effort=low`：约 16,287 token 输入在 120 秒预算下四次独立运行耗时 20.7s、21.1s、8.9s、42.4s（其中一次 42.4s 会超过 30 秒）。模型可正常响应，问题是 30 秒预算短于正常慢尾。
- `review_timeout_s` 默认 120 秒，却被 `src/agent.ts:5649` 的 `Math.min(profile.timeoutMs, remainingMs)` 截成 `review_final_wait_s` 默认 30 秒；`src/review.ts` 另有 60 秒首字与 30 秒流式空闲计时，与总预算形成多个更短的中止点。
- 第三方公开实现普遍采用更宽的顾问调用窗口：单次调用统一上限 5 分钟，35 秒只显示慢提示不取消，超时以 `timed_out` 结算并继续主流程。这种设计同样会超时，但不会在正常慢响应区间提前取消。
- 本轮决策：不照搬 5 分钟阻塞交付，改为将 `review_final_wait_s` 默认值与 `review_timeout_s` 对齐为 120 秒；单次请求只受总预算与用户停止约束，移除首字/流式空闲的提前中止；保留超时后继续交付的非阻塞语义。

### 补充诊断：长会话 Prompt 缓存命中率波动与骤降（2026-12-27）

对 `~/.nexon/usage-cache.json` 与 `~/.nexon/sessions/` 真实 `model_call` 日志审计显示，全盘均值约 `94.2%`（单节点稳定通道如 `opencode-go` `98.1%`、`MiniMax-M4` `97.9%`、`kimi-k3.2-flash` `97.3%`），但长会话会周期性掉到 `0%–3%`，造成单轮百万级重复输入与 UI 单轮低命中告警，根因按影响排序如下：

1. **P1 中转/兼容网关无会话粘性路由导致 `append-only` 随机归零**：`cpa.geluman.cn`（`auto/deepseek-v4.1-flash`）在同一工具链内、间隔仅 3–30 秒且 `prefix === "append-only"` 时频繁跌到 `0%–5%` 并在下一轮立刻恢复 99%（`mxzze6zw-edc8b7` 出现 12 次、`mxfnm2og-7ce23a` 11 次、`my3pmhsz-80b031` 9 次、`my3plr0c-16c73a` 8 次、`my167d33-dd4ab2` 8 次）。原因：[src/provider.ts:1133](src/provider.ts)、[src/provider.ts:1281](src/provider.ts) 与 [src/providers/responses.ts:730](src/providers/responses.ts) 仅在 `https://api.openai.com/...` 发送 `prompt_cache_key`，对其他网关/直连端点无可选粘性键或会话路由头；上游路由漂移只是可能原因之一（本地 `prefix` 仍为 `append-only`，说明本次改动未改写请求前缀；上游缓存命中策略或实例亲和性属于服务端行为，未获上游证实）。本轮通过可选 `NEXON_PROMPT_CACHE_KEY_HOSTS` 提供亲和提示，不承诺消除上游波动。
2. **P0 `tool_search` / `code` 动态加载工具原地改写 `system` 首块**：`my3pmhsz-80b031` Turn 456（99.7%）调用 `tool_search` 加载 `websearch` 后，Turn 457 触发 `prefixDiff: "system"` 跌至 **1%**（`2,560 / 245,194`）；Turn 459（99.7%）加载 `fetch` 后，Turn 460 再次 `prefixDiff: "system"` 跌至 **0.8%**（`2,048 / 246,933`）。原因：[src/agent.ts:4253](src/agent.ts)、[src/agent.ts:4450](src/agent.ts) 与 [src/agent.ts:7148](src/agent.ts) 在 `loadedTools.add(...)` 后立刻调 `syncSystemPrompt()`，重算 `codeSdkSection()` 并替换 `items[0]`，直接击穿从第 0 条开始的整条缓存前缀。
   - **修复方向**：动态加载新工具后保持冻结 `system`（`items[0]`）字节不变，将新增工具的 SDK/使用说明作为增量追加消息写入对话流（紧贴或跟随稳定前缀），直到下次压缩重建前缀时再合并进 `system`；并确保 `skill_catalog_changed` / `tool_window_changed` 在非压缩期间尽可能走增量提醒而非原地改写 `system`。
3. **P0 `tool_result_fold` 从极早历史改写且比例系数放大收益**：`mxzze6zw-edc8b7` Turn 304 触发 `tool_result_fold`（44 条）改写自 `message 12`，`578,563` token 仅命中 **3%**；`my3plr0c-16c73a` Turn 131 折叠 9 条改写自 `message 5`，真实输入仅从 `710,773` 降到 `692,017`（省 18.8k），却命中跌至 **3%**（重算 67.2 万）。原因：[src/agent-context-utils.ts:104-159](src/agent-context-utils.ts) 中 `planToolResultFold` 从 `index = 0` 扫描到末尾 24 条之前，一旦命中早期大输出就打穿整条前缀；且 `decideToolResultFold` 用整体 `scale = contextTokens / estimatedTokens`（该会话达 `4.16x`）放大局部纯文本工具节省量，误判已达 10% 收益门槛。
   - **修复方向**：校准纯文本 `savableTokens` 不得直接乘以含代码/非均匀 token 的整体膨胀比（或设保守系数上限），并将折叠扫描起点/策略限制为优先裁剪较靠后且累计节省真实覆盖重构代价的区段（或提高启动水位，保护前段已稳态命中的大前缀）。
4. **P1 历史图片淘汰与窗口变更打穿前缀**：`mxfnm2og-7ce23a` Turn 210 / 443 与 `my3pmhsz-80b031` Turn 563 / 621 因 `pruneOldTranscriptImages`（[src/agent.ts:7273](src/agent.ts)）改写早期消息内图片块，导致 `diverged: message 46 / 290 / 429 / 468`，命中率跌至 **15%–50%**。
   - **修复方向**：沿用批量裁剪水位线外，记录已裁剪锚点/延迟到更接近压缩或仅从最新未缓存区段前缘推进，减少对极早历史消息块的原地修改。
5. **P1 Anthropic 协议家族缺少 `tools` 缓存断点**：[src/providers/anthropic.ts:846](src/providers/anthropic.ts) 与 [src/providers/anthropic.ts:623](src/providers/anthropic.ts) 仅在 `body.system` 与 `messages` 末尾放 `cache_control: { type: "ephemeral" }`，未给 `body.tools` 最后一项挂断点；在 `tools -> system -> messages` 缓存层级下，工具 schema 无法独立稳住，且单消息场景（`messages.length <= cacheTail`）会跳过对话断点。
   - **修复方向**：为 `AnthropicProvider` 的 `tools` 末尾块补充可选 `cache_control` 断点（控制在 Anthropic 4 断点预算内，兼容不支持该字段的中转安全回退），并修正 `cacheTail` 边界下 `markConversationCache` 的最小回退逻辑。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 从英文回执解析 ID 或从命令输出推导状态 | 文案、钩子替换和任意日志内容都会干扰判断 |
| 仅在 `inspect` 展示 ID | 脚本提前报错或未调用 `inspect` 时无法找回已启动的任务 |
| 用 `notify:true` 承诺一定送达 | 结果可能已被消费，用户可能停止任务，会话也可能延迟投递 |
| 直接序列化任务记录或统一改写工具文本 | 会扩大内部字段暴露范围并改变普通调用者及钩子行为 |
| 将最终顾问等待直接改为 5 分钟阻塞交付 | 会明显拖慢用户看到最终回复，Nexon 采用非阻塞最终复核，120 秒上限足够覆盖正常慢尾 |
| 交付超时后在后台继续复核并自动注入结果 | 回复已发送给用户，后续注入会改变已交付对话的因果顺序，超出本轮预算修正范围 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|---|---|---|
| W1 | P0 | 先写 `tests/code-task-results.test.ts`，从实际 Agent、CodeMode 和后台管理器验证 T1–T8。先跑旧契约，再证明新断言在基线上按预期失败。交用户评审确认后冻结 | [x] |
| W2 | P0 | 在 `src/code-sdk.ts` 按可用工具注入行为说明，验证最终模型请求的提示词，再精简回执 | [x] |
| W3 | P0 | 在 `src/agent.ts` 从同次调用的管理器结果投影启动、列表、读取、停止字段，复用 `toolResultStructured`，保留钩子与错误处理 | [x] |
| W4 | P0 | 在 `src/code-runner.ts` 打通成功事实到 `.safe()` 的传递，隔离并发调用，保持 `.json()`、抛错及字节限制 | [x] |
| W5 | P1 | 精简 CodeMode 启动文本和子调用展示，保留失败后的 ID 与审计事实。在 `tests/conformance-code.test.ts` 仅调整变动的文本预期，完整事实断言保留 | [x] |
| W6 | P1 | 同步 `docs/architecture.md` 的工具契约与 `docs/plans/README.md` 索引，执行真实后台进程续接、通知与兼容回归，记录前后回执长度 | [x] |
| W7 | P0 | 统一顾问最终复核预算：`review_final_wait_s` 默认 30→120 秒，设置页默认值与选项同步；明确它与 `review_timeout_s` 都是上限，单次请求同时受两者约束，默认值下不再被隐藏截成 30 秒 | [x] |
| W8 | P0 | `src/review.ts` 只以总预算和外部取消中止顾问请求，移除 60 秒首字/30 秒流式空闲的提前早退；保留超时后 `timeout` 结算、主流程继续及原有阶段诊断字段 | [x] |
| W9 | P1 | 新增 `tests/advisor-timeout.test.ts`：覆写默认 120 秒、42 秒慢响应成功、响应后长停顿不早退、显式小预算超时仍在预算内返回；先证明旧实现失败。同步 `tests/reviewer-settings-api.test.ts` 默认值断言与 `tests/advisor-nonblocking.test.ts` 兼容回归 | [x] |
| W10 | P1 | 在设置页检查并更新等待说明与默认值，验证实际桌面窗口状态；更新 `docs/architecture.md` 的顾问预算说明并记录修复前后实测耗时 | [x] |
| W11 | P0 | `tool_search` / `code` 动态加载工具时冻结 `items[0]`（`system`），将新增工具 SDK/声明作为追加消息注入并在下次压缩合入，消除 `prefixDiff: "system"` 归零 | [x] |
| W12 | P0 | 修正 `decideToolResultFold` 的节省 token 估算上限与 `planToolResultFold` 扫描边界，避免从 `message 5/12` 重写导致得不偿失的全历史重算 | [x] |
| W13 | P1 | 在供应商能力/配置中支持为兼容中转网关可选传递会话粘性缓存键或路由头（不破坏默认不支持额外字段的中继） | [x] |
| W14 | P1 | 优化 `AnthropicProvider` 断点策略（`tools` 末尾与 `cacheTail` 边界保护）及长会话图片批次裁剪位置，降低非必要前缀分叉 | [x] |
| W15 | P0 | 在 `tests/prompt-cache.test.ts` 与 `tests/agent-context-utils` 相关测试中补齐 W11–W14 回归（动态 `tool_search` 保持 `prefix !== "diverged"`、折叠不再因高 `scale` 提前打穿前段、Anthropic 工具断点与边界保护） | [x] |
| W16 | P1 | 更新 `docs/architecture.md` 的前缀缓存与折叠策略说明，对比修复前后真实多轮会话缓存命中与失配次数 | [x] |

状态仅在本表更新。`[ ]` 待办 → `[~]` 已改未审 → `[x]` 审查通过。`[?]` 待重做，`[!]` 待裁决，`[–]` 写明排除理由。首次改代码前改为 `active`。

## Phases

| 阶段 | 包含条目 | Gate |
|---|---|---|
| 1 | W1–W6 | W1 红测经确认后才动实现。最终条目全 `[x]`，T1–T8 全 PASS，构建通过，独立审查无阻塞发现 |
| 2 | W7–W10 | W9 红测经确认后才动实现。最终条目全 `[x]`，T9–T11 全 PASS，渲染层构建通过，独立审查无阻塞发现 |
| 3 | W11–W16 | W15 红测确立后才动实现。最终条目全 `[x]`，T12–T15 全 PASS，构建及 `tests/prompt-cache.test.ts` 全通过，独立审查无阻塞发现 |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| SDK 说明及能力过滤 | modified | `src/code-sdk.ts:159`、`src/code-sdk.ts:204`、`src/prompt.ts:677` |
| 启动和管理结果接入既有结构化通道 | added | `src/tasks.ts:245` → `src/agent.ts:6269`、`src/agent.ts:5076` → `src/agent.ts:4318` |
| 成功事实与结构化值跨工作线程传递 | modified | `src/code-runner.ts:1625` → `src/code-runner.ts:603` → `src/code-runner.ts:344` |
| 模型回执精简及异常关联 | modified | `src/agent.ts:6272`、`src/code-runner.ts:1423`、`tests/conformance-code.test.ts:19` |
| 移除 CodeMode 启动回执中的重复指导文字 | removed | `src/agent.ts:6274`，保留 `src/tasks.ts:245` 原始回执供直接调用使用 |
| 顾问最终等待默认值与设置页选项 | modified | `src/settings-schema.ts:79`、`desktop/renderer/src/settings/pages/models.tsx:566`、`desktop/renderer/src/settings/pages/models.tsx:730`、`tests/reviewer-settings-api.test.ts:61` |
| 顾问请求只受总预算约束 | modified | `src/review.ts:692`、`src/review.ts:700`、`src/review.ts:844`、`src/agent.ts:5649`、`src/agent.ts:8042` |
| 新增顾问慢响应与超时回归 | added | `tests/advisor-timeout.test.ts` |
| 动态加载工具增量注入，不改写 `system` | modified | `src/agent.ts:4253`、`src/agent.ts:4450`、`src/agent.ts:7148` |
| 台阶折叠节省量校准与前段保护 | modified | `src/agent-context-utils.ts:104`、`src/agent-context-utils.ts:136`、`src/agent.ts:7489` |
| 中转粘性路由键与 Anthropic `tools` 缓存断点 | modified | `src/provider.ts:1133`、`src/providers/responses.ts:730`、`src/providers/anthropic.ts:623`、`src/providers/anthropic.ts:846` |
| 历史图片裁剪边界保护 | modified | `src/agent.ts:7273` |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|---|---|---|---|---|
| T1 (W1,W2) | 模型实际可见说明 | 捕获 standard、code_only 和后台能力关闭时的模型请求 | 可用时含三层语义和管理规则，精简描述后仍可见。不可用时不宣称可用 | V2、V3 | PASS (V2/V3/V5/V7, 2026-12-27) |
| T2 (W1,W3,W6) | 跨程序续接 | 启动可控本地进程，保存 ID，下一次 code 加载 ID、列举、限时读取，再释放进程并读终态 | ID 一致，列表隔离会话，超时仍 running，终态 exited 且退出码为 0，能读取真实输出 | V2 | PASS (V2/V3/V5/V7, 2026-12-27) |
| T3 (W1,W3) | 区分两类失败 | 进程退出码 7 后查询，再查询不存在的 ID | 前者查询成功且 failed、退出码 7。后者 `.json()` 抛错，`.safe()` 返回失败与错误码 | V2 | PASS (V2/V3/V5/V7, 2026-12-27) |
| T4 (W1,W4) | 成功与失败事实 | `.safe()` 成功启动，再捕获失败。并发只读调用以不同顺序完成 | `done` 允许内层失败，成功 ID 可读，事实不串用，错误和截断保留 | V2、V3 | PASS (V2/V3/V5/V7, 2026-12-27) |
| T5 (W1,W5) | 外层报错 | 启动后不调用 inspect，立即抛错，按子调用 ID 找回并停止任务 | `[code] failed`，启动仍成功，关联 ID 对应唯一进程，未重复启动 | V2 | PASS (V2/V3/V5/V7, 2026-12-27) |
| T6 (W1,W5,W6) | 回执差分 | 同一固定样本比较新旧启动回执、拒绝与截断结果，核对直接调用和内部事实 | 模型回执更短且无重复指导，默认字段省略，异常字段、直接调用和内部事实完整 | V2、V3 | PASS (V2/V3/V5/V7, 2026-12-27) |
| T7 (W1,W3,W6) | 停止、通知和重启 | 运行中读取、消费终态、模型停止、用户停止、恢复遗留 running 记录 | 运行中读取不消费，已消费或用户停止不补发，停止返回实际状态，遗留记录为 interrupted | V2、V3 | PASS (V2/V3/V5/V7, 2026-12-27) |
| T8 (W1,W3,W4,W6) | 兼容与限制 | 模拟钩子替换、前台命令、无后台能力、超限输出及日志中的伪造 ID | 替换结果不被旁路，前台语义不变，不可用时明确失败，结构化结果遵守预算，日志不能覆盖任务事实 | V2、V3、V4 | PASS (V2/V3/V5/V7, 2026-12-27) |
| T9 (W7,W9) | 默认预算与慢响应成功 | 默认设置下用 42 秒后才返回的顾问桩运行最终复核；读取设置 API 与设置页默认值 | 默认 `review_final_wait_s=120`，42 秒请求正常完成并返回清晰 `complete`，不再在 30 秒超时 | V5、V6 | PASS (V2/V3/V5/V7, 2026-12-27) |
| T10 (W8,W9) | 响应后长停顿不早退 | 顾问先发响应头和首个增量，停顿 40 秒再完成，总耗时小于 120 秒 | 不会在 30 秒空闲时中止，最终正常结算；外部用户停止仍立即中止 | V5 | PASS (V2/V3/V5/V7, 2026-12-27) |
| T11 (W8,W9,W10) | 显式小预算与诊断 | 显式设置 5 秒/30 秒预算并让顾问不响应；复跑既有交付继续测试 | 在预算附近返回 `timeout`、`phase=response`、带 `durationMs`，主流程继续且不重试；正常预算下无提前超时 | V5、V6 | PASS (V2/V3/V5/V7, 2026-12-27) |
| T12 (W11,W15) | 动态加载工具不破坏 `system` 缓存 | 在 `code_only` 与普通模式下调用 `tool_search` 加载 `fetch` 后连续发起下一轮及跨回合模型调用 | `code_only` 的 `prefix` 为 `append-only`（不出现 `system`/`tools` 变化）；普通模式保持 `system` 字节不变、仅 `tools` 窗口新增声明（`prefixDiff:"tools"`），且不出现 `prefixDiff:"system"`。新工具立即可在 `code` 内调用；压缩后合并进 `system` | V7 | PASS (V2/V3/V5/V7, 2026-12-27) |
| T13 (W12,W15) | 台阶折叠校准与前段保护 | 构造 `contextTokens >> estimatedTokens` 且早期 `message 5` 有大输出的会话，接近阈值前触发检查 | 不因 `scale` 虚高而提前改写极早历史导致得不偿失的全量失配；仅在真实收益足够时折叠 | V7 | PASS (V2/V3/V5/V7, 2026-12-27) |
| T14 (W13,W15) | 兼容中转粘性缓存路由 | 配置允许粘性键的兼容端点或直连端点与默认严格拒收未知字段端点分别发起请求 | 开启/兼容端点携带稳定的 `prompt_cache_key` 或粘性路由标识；未授权普通兼容端点仍安全不报错 | V7 | PASS (V2/V3/V5/V7, 2026-12-27) |
| T15 (W14,W15,W16) | Anthropic `tools` 断点与图片边界 | 构造含工具列表的 `AnthropicProvider` 请求及多图长会话边界 | `body.tools` 末尾携带 `cache_control` 且总断点数不超限；单消息 `cacheTail` 不越界；图片淘汰不频繁改写最前段前缀 | V7 | PASS (V2/V3/V5/V7, 2026-12-27) |

## Verification commands

- V1 类型检查 `npx tsc --noEmit -p tsconfig.json`
- V2 新验收 `node --import tsx --import ./tests/fixtures/test-isolation.ts --test --test-force-exit tests/code-task-results.test.ts tests/cache-stability.test.ts`
- V3 既有回归 `node --import tsx --import ./tests/fixtures/test-isolation.ts --test --test-force-exit tests/conformance-code.test.ts tests/tasks.test.ts tests/code-mode-ergonomics.test.ts tests/ptc-tool-surface.test.ts`
- V4 内核构建 `npm run build:core`，随后用 V2 复验真实进程链路。每例用独立会话，按任务句柄清理，确认无残留。
- V5 顾问回归 `node --import tsx --import ./tests/fixtures/test-isolation.ts --test --test-force-exit tests/advisor-timeout.test.ts tests/advisor-nonblocking.test.ts tests/reviewer-settings-api.test.ts tests/review-engine-flow.test.ts`
- V6 渲染层构建 `npm run build:renderer`
- V7 缓存回归 `node --import tsx --import ./tests/fixtures/test-isolation.ts --test --test-force-exit tests/prompt-cache.test.ts tests/runtime-efficiency.test.ts tests/provider-cache-routing.test.ts tests/context-accounting.test.ts tests/media-transcript-limit.test.ts`
- 所有定向测试必须加载 `tests/fixtures/test-isolation.ts`，防止读取本机 `~/.nexon/settings.json` 中的顾问配置导致假失败。
- V3 在 W1 先记录基线，V5 在 W9 先记录基线。新验收首次失败应能定位协议差异，排除环境错误。实现后按 V1–V6 顺序执行，保留命令、退出码和失败输出。

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| `tests/code-task-results.test.ts` | W1 新建并经评审确认后冻结，后续不得修改验收条件 |
| `tests/advisor-timeout.test.ts` | W9 新建并经评审确认后冻结，后续不得修改验收条件 |
| `tests/tasks.test.ts`、`tests/ptc-tool-surface.test.ts`、`tests/code-mode-ergonomics.test.ts` | 保持生命周期、工具可见性与通用 SDK 兼容检查 |
| `tests/advisor-nonblocking.test.ts`、`tests/review-engine-flow.test.ts` | 保持顾问非阻塞与交付继续行为（`tests/reviewer-settings-api.test.ts` 仅按 W9 更新默认值为 120） |
| `tests/prompt-cache.test.ts` | 保持状态行尾置、官方端点 `prompt_cache_key` 边界与既有前缀指纹不变式 |

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| P2 多任务等待、依赖编排、定向重试 | 本轮只建立单任务契约 | 需要跨任务协调并已明确重复执行策略时 |
| P2 跨重启进程恢复与通知补偿 | 当前仅恢复记录，重启后无法凭 ID 保证进程仍可控 | 需要跨进程续接并明确进程归属和通知去重时 |
| 真实模型 Token 节省率 | 文本字节量不能直接推导模型计费 | 有固定模型、分词器和代表性样本时 |
| 35 秒顾问慢尾提示 UI | 本轮先修正提前超时根因，提示不改变失败判定 | 需要优化长等待感知，且确认设置文案位置时 |

## Rollback

- 若旧脚本依赖英文启动文案、`.json()` 通用回退形状或完整默认字段，按同一批次恢复 SDK、结果投影、桥接、文本序列化与对应契约文档，重建内核并重启应用。保留验收证据，记录受影响调用。
- 顾问预算变更可单独回退 `src/settings-schema.ts`、`desktop/renderer/src/settings/pages/models.tsx`、`src/review.ts` 与 `docs/architecture.md`，重建内核和渲染层并重启应用。回退后恢复 30 秒默认值，慢响应会重新出现 `timeout`，不涉及数据迁移。
- Prompt 缓存修复（W11–W14）相互独立，按单文件即可分别回退（如恢复 `syncSystemPrompt()` 同步策略、关闭粘性路由键透传或移除 `tools` 断点），均不涉及持久化会话结构变更或数据迁移。
- 无数据迁移。已启动任务先按原 ID 查询，避免因外层失败重复启动。旧会话及已保存脚本不批量改写。

## Phase log

仅由 `test-changed` 在验证及独立审查后写入 Gate。记录状态自检、命令与输出、主张复核、最小性、新风险、反例、可检查性、`check-level`、审查记录和闸门结果。长输出存 `.devflow/code-task-results/`。

| 阶段 | 日期 | 证据 | 结论 |
|---|---|---|---|
| 1 | 2026-12-27 | `tsc --noEmit` exit 0；`build:core` exit 0；V2 16/16 PASS、V3 40/40 PASS；真实后台进程续接/停止/钩子在 `tests/code-task-results.test.ts` 验证。五问：主张复核（T1–T8 PASS）、最小性（仅改既有桥接/投影）、新风险（旧脚本若依赖英文回执已在 Rollback 记录）、反例（T3 不存在 ID、T8 钩子替换不泄露原文）、可检查性 `check-level: test`。审查：`.devflow/code-task-results/review-1.md`、`guard-1.md`，`review-gate.mjs` 返回 `converged`（exit 0） | Gate 通过 |
| 2 | 2026-12-27 | `build:renderer` exit 0；V5 28/28 PASS；独立桌面窗口（隔离 NEXON_HOME/user-data-dir）验证默认 120 秒、切换 30 秒持久化、恢复 120 秒为 null、标题栏退出后窗口与服务退出。五问：主张复核（T9–T11 PASS）、最小性（仅预算默认值与计时）、新风险（慢尾最长等待增加，保留显式小预算）、反例（T11 显式 5s 预算按时 timeout 且主流程继续）、可检查性 `check-level: test`。审查：`.devflow/code-task-results/review-1.md`、`guard-1.md`，`review-gate.mjs` `converged`（exit 0） | Gate 通过 |
| 3 | 2026-12-27 | V7 49/49 PASS，最新核心验收与冻结集合 72/72 PASS（另 10 文件集合此前 89/89 PASS）；`tests/unit.test.ts` 13/13 PASS。五问：主张复核（T12–T15 PASS，`code_only` 前缀由 `system` 改写变为 `append-only`）、最小性（复用现有 `contextSnapshot`/`toolResultStructured`/`prompt_cache_key` 通道，无新依赖）、新风险（standard 仍因顶层 `tools` 声明变化触发 `tools` 窗口，已在 T12 明确）、反例（高 scale 不再虚增收益、放不下新图不删历史、拒绝未知 ID 带错误码）、可检查性 `check-level: test`。审查：`.devflow/code-task-results/review-1.md`、`guard-1.md`、`review-summary.md`，`review-gate.mjs` `converged`（exit 0）。全量非集成测试 2721/2736 PASS，6 项失败在基线复现或串行重跑通过（证据 `.devflow/code-task-results/full-suite.log`、`baseline-*.log`、`retry-5.log`） | Gate 通过 |

## 2.6.0 发布后独立复审与修复（2026-12-27）

`v2.6.0`（`27174fd`）发布前的新增测试未覆盖后续追加的会话亲和包装器、Windows Job 宿主边界与任务停止确认。外部独立复审发现并由用户授权修复以下问题（均先补红测，再改实现）：

| 根因 | 后果 | 修复与回归 |
|---|---|---|
| Job 宿主以 `echo base64 \| base64 -d \| bash` 通过 stdin 喂脚本 | `read`/Node 读取 stdin 吞掉后续脚本行且退出码为 0；约 6.1KB 命令输出 base64；约 31KB 抛 Win32Exception | 宿主用 `CreateProcessW` 挂起创建绝对路径 Bash、先 `AssignProcessToJobObject` 再 `ResumeThread`，命令作为直接参数传入；stdin 为 `NUL`（EOF），stdout/stderr 直接继承不经宿主中转；命令行超 8000 UTF-16 单元（Git Bash 约 8190 处静默截断）或含 NUL 时显式拒绝并提示写入脚本文件执行。`tests/windows-job.test.ts` |
| 宿主 `Join(1500)*2` 等待输出泵线程 | 带 `&` 后台子进程的短命令被误判超时并杀掉 | 去掉输出泵，宿主只等待主 Bash 退出，由 `runBash`/`tasks` 监听句柄处理退出 |
| `withSessionAffinity` 未转发 `searchesItself` | 默认 `auto`/`on` 下原生搜索模型同时看到内置 `websearch` | getter 动态透传 `searchesItself` 与 `promptCache` |
| OAuth 构造器未透传 `promptCacheKey` | 用户在设置页选 `off` 仍发送 `prompt_cache_key` | OAuth Chat/JSON/Responses 三路径均透传，并补测试 |
| `prompt_cache_key` / `cache_control` 拒收用实例布尔短路重试 | 并发请求被拒时只有一个重试成功；参数/断点错误也永久降级 | 每个请求按自身是否携带该字段独立重试一次；只有明确“未知/不支持字段”的拒收才记入实例能力；Anthropic 合并 `opts.headers` 且不允许覆盖认证与版本头 |
| 自动专用头仅凭 `providerId` 前缀；Anthropic 不接亲和头 | 自定义 `opencode-*` ID 指向第三方也发专用头；OpenCode Messages 模板无亲和且设置页无开关 | `auto` 仅按 `https://opencode.ai` Go 路径判定；Anthropic Messages 同样接入亲和头与设置页控件 |
| `tool-sdk` 快照沿用“替换此前快照”文案，分批 MCP 生成互相覆盖的命名空间签名 | 先加载 A 再加载 B 时模型误以为 A 声明失效 | `tool-sdk` 明确为累计追加；`declarationsOnly` 下 MCP 按扁平 `tools["mcp__…"]` 逐项声明 |
| 目录名匹配正则直接当亲和键、`resetTranscript` 只重置 `.nexon-session`、拒绝打开前即写 `cache-affinity.json` | 不同会话共享亲和键、清空后沿用旧键、误开已有目录改坏原键 | 亲和键统一持久化随机 UUID 并原子写入；通过打开检查后加载，`resetTranscript` 统一换新键；子代理仍继承根会话键 |
| `tool-sdk` 消息在顾问输入中包成 `<user>`；`</context_snapshot>` 未加入转义表 | 顾问可能把运行时说明误当用户要求 | 使用 `<context_snapshot>` 标签，补充顾问规则说明并在标签转义正则中登记 |
| `BackgroundTaskManager.stop` 发信号后立即写 `stopped`、`-1` 退出码并提前唤醒 waiters/清掉强杀计时器 | 进程尚未退出就报告终态，且伪造 `exitCode` | `stop` 等待 `exit` 事件再结算，未知退出码省略；并发 `stop` 共享同一结算 Promise；保留首个停止原因；强杀失败或超时仍存活返回 `ok:false` 并保持 `running` |
| 审查追加：Anthropic 递归删除 `cache_control` 键名；缓存宿主仅验 `MZ`；`runBash` 结算后仍累加后台子进程 stdout；能力记忆短语匹配过宽；`cache-affinity.json` 读写异常阻塞 resume | 破坏同名业务 schema/参数；缓存文件被替换/损坏后运行坏文件或错误二进制；后台长驻输出导致内存增长与越界回调；错误永久关闭缓存；目录只读或损坏时打不开会话 | Anthropic 仅剥真实断点（复用 `buildBody(..., strip=true)` 重建）；宿主校验 PE 头 + SHA-256 sidecar 并收紧缓存目录 ACL，PowerShell/icacls 用系统绝对路径；`runBash` 结算时摘除 data 监听并恢复 drain（不杀后台作业）；`refusesUnknownField` 改白名单精确短语；亲和键读写失败回退内存随机键不阻塞会话 |
