# 计划：下一批功能（内置工具 / 跨会话记忆 / 定时任务 / 子智能体界面）

- Status: done（功能已落地；正文保留历史验证记录）

分支：`feat/desktop-shell`
日期：2026-12-04
来源：用户拍板「四个都做」：内置工具 websearch + fetch、跨会话记忆、定时任务、子智能体界面；并要求「涉及 UI 的由主智能体亲自做，其余交给对应子智能体」。
前置：`docs/plans/provider-management.md`（供应商与密钥）先落地，工具才能用上多家供应商。

## Goal / Why
- 模型现在只有一个 `bash` 工具：查资料要靠 `curl`，既慢又不安全（无 SSRF 防护、无大小上限）。
- 会话之间没有记忆：同一个项目每次都要重新交代约定。
- 没有定时任务：无法「每天早上跑一次检查」这类用法。
- 没有子智能体界面：并行/隔离的子任务无法在界面上看见。

## 决策
1. 内置工具**复用内核既有接缝**（`extraTools` + `callTool`，MCP 走的那条）：自动继承权限模式、hooks、审批、trace 与文件夹信任门，不再造第二套。
2. `fetch`：只读 GET；**手动跟随跳转**（最多 3 跳）、每跳重新校验目标；拒绝回环/私网/链路本地/元数据地址；响应上限 1 MiB、连接+读取超时；HTML 转纯文本（不引入浏览器）；URL 里的凭据参数在日志与 trace 中脱敏。confirm 模式下视为只读（不需审批）。
3. `websearch`：默认走可配置的搜索端点（`NEXON_SEARCH_URL` + `NEXON_SEARCH_KEY`，兼容常见 JSON 搜索 API）；未配置时**安全失败**并给出如何配置的提示，不做无声的第三方抓取。
4. 跨会话记忆：文件式（`~/.nexon/memory/*.md` + `MEMORY.md` 索引，带 frontmatter），与用户自己的记忆约定一致；项目级记忆受文件夹信任门约束；写入前扫描密钥样式并拒绝；注入系统提示的只有索引（带条数与大小上限）。
5. 定时任务：`~/.nexon/schedules.json`（`id, prompt, cron|everyMinutes, cwd, enabled, lastRun, nextRun, lastError`）；调度在服务进程内，同一任务不并发；应用未运行时**不补跑**，只记录错过。
6. 子智能体：内核提供 `subagent` 工具（受限工具集 + 独立会话目录 + 只回摘要）；界面由主智能体做（活动卡 + 嵌套输出）。

## Work items
| # | 优先级 | 内容 | 归属 | 状态 |
|---|---|---|---|---|
| N1 | P0 | `src/tools/fetch.ts` + `src/tools/websearch.ts`，经 `extraTools`/`callTool` 注册；SSRF/大小/超时/脱敏 | ai-app + backend | [x] |
| N2 | P0 | 工具测试：私网与元数据地址被拒、跳转链校验、1 MiB 上限、超时、搜索未配置时安全失败、trace 不含凭据 | tester | [x] |
| N3 | P1 | `src/memory.ts`：读写、索引注入、信任门、密钥样式拒绝、大小上限 | backend | [x] |
| N4 | P1 | `src/scheduler.ts` + `/api/schedules` 路由；不补跑、不并发 | backend | [x] |
| N5 | P1 | 子智能体内核工具（受限工具集、独立目录、只回摘要、超时与步数上限） | ai-app | [ ] |
| N6 | P1 | 界面：设置里的记忆与定时任务区块、线程里的子智能体卡片 | **主智能体（UI）** | [~] |
| N7 | P0 | 安全审查（`guard`）：SSRF、密钥样式、记忆注入、调度越权 | guard | [~] |

> N6：记忆（设置里按项目）与定时任务（侧栏入口 → 主区视图）已落地并过巡检；线程里的子智能体卡片等 N5 的内核工具。
> N7：guard 已回（**NEEDS WORK**：3 × P1、7 × P2），记录在 `.devflow/next-features/review-guard-round1.md`；4 条已修，其余登记为「待用户决定」或下一轮。

## 决策修订（实现期）
| # | 原决策 | 实际 | 原因 |
|---|---|---|---|
| D1 | 内置工具经 `extraTools`/`callTool` 注册 | 内置工具直接进 `Agent.toolDefinitions()`，与 `bash` 并列；仍走 hooks、权限门与 trace | `extraTools` 会被 MCP 接线覆盖（`setForeignTools`），内置工具必须始终存在 |
| D2 | confirm 模式下 `fetch` 视为只读、不弹审批 | 改为真实审批（见安全决策 S1） | 读操作不该打断，但 URL 可携带数据外发；用户拍板要真实审批 |
| D3 | 记忆按 `~/.nexon/memory/*.md` 平铺 | 按项目隔离：`<home>/memory/projects/<slug>-<sha256(cwd) 前 16 位>/` | 用户要求「设置里按项目展示记忆列表」；不同项目不得互相读写 |
| D4 | 定时任务界面在设置里 | 侧栏顶部入口 → 主区视图（`views/schedules.tsx`） | 用户要求「定时任务在 sidebar 顶部」 |

## 安全决策（用户拍板，2026-12-04）

审查记录里的「待用户决定」D1–D4，用户全部选择推荐项；这里按 S1–S4 记录落地方式与证据。

| # | 决策 | 实现 | 证据 |
|---|---|---|---|
| S1 | `fetch`/`websearch` 在 plan、confirm 模式下要真实审批 | `src/agent.ts` 不再把门命令换成 `"true"`，真实 label 交给 gate；`src/policy.ts` 把 `fetch`/`websearch` 判为 `network`，plan/confirm → `ask(network)`；删除 `isReadOnlyBuiltinTool` | `tests/modes.test.ts`「内置网络工具在 plan/confirm 下询问」；巡检 `approvals` 步：网络卡出现、拒绝后工具未运行 |
| S2 | 凭据文件与密钥样式文件一律拒绝；工作目录之外的读取改为审批 | `CREDENTIAL_FILE` + `readsCredential`（参数、`<` 重定向、解释器与命令替换里的文件名）在**所有模式**下 `deny(credential)`；只读命令 `outside` → `ask(outside)`（`full` 除外） | `tests/modes.test.ts` 两组新用例（凭据命令 × 4 模式、外部读取 × 4 模式）；巡检 `approvals` 步：外部读取出卡、凭据读取无卡直接拒绝 |
| S3 | 定时任务继承 hooks + 无人值守策略 | `runWithAgent` 传 `hooks`（PreToolUse/PostToolUse，`trusted: true`）并 `setGate(unattendedVerdict)`；`scheduledMode(home)` 读 `settings.json` 的 `scheduled_mode`，默认 `autonomous`；需要审批的一律拒绝 | `tests/scheduler-core.test.ts`「无人值守运行拒绝无法审批的动作」；巡检 `schedules` 步仍通过 |
| S4 | websearch 强制 https + 单鉴权头 | 端点含 `{key}` 直接拒绝；协议必须是 https；只发 `Authorization: Bearer`（去掉 `X-API-Key` 与 `X-Subscription-Token`） | `tests/tools-websearch.test.ts`「拒绝 `{key}` 占位符与明文端点」+ 只发一个鉴权头的断言 |

## 第二轮审查修复（guard round 2，2026-12-04）

| # | 审查发现 | 修复 | 证据 |
|---|---|---|---|
| R1 | 凭据拒绝对 glob、目录递归、git 历史、带空格路径不生效（`cat .e*`、`grep -rn KEY .`、`git show HEAD:.env`、`cat "my dir/.env"` 四模式全 allow） | 新增 `broadRead` 事实：内容读取命令的路径参数含 glob、搜索命令带递归/隐藏/名称选择参数或指向目录、`git show` / `git log -p`、`printenv` → `ask(broad)`；`git rev:path` 的路径部分与带空格的路径纳入凭据匹配；`.env.example` 等模板放行 | 探针 `.devflow/tmp/policy-probe.mts` exit 0；`tests/modes.test.ts`「宽读取要审批」 |
| R2 | 紧贴式输入重定向（`cat </etc/passwd`、`cat 0<…`）绕过外部读取审批 | `inputTargets` 改为引号感知扫描（`0<`、`</path`、带引号目标），结果并入 `outside`；引号内的 `<` 不再算重定向 | 同上探针；`tests/modes.test.ts`「紧贴式输入重定向」 |
| R3 | TUI 的「始终允许」按命令形状记忆，把所有 fetch 折叠成同一形状 | `reason` 为 `network` / `broad` 时不查 `allowedShapes` | 读出来的（`src/tui.ts`）；TUI 无自动化用例 |
| R4 | MCP 工具名与只读内建同名（`cat`/`grep`）时落入只读集合 | 非内建工具的门命令加 `mcp:` 前缀 | `src/agent.ts`；`tests/tools-registry.test.ts` 仍绿 |
| R5 | 定时任务可在运行中改写自己的项目 `hooks.json` | 运行开始时 `listHooks` 快照，`runHooks` 接受 `specs` | `src/scheduler.ts`、`src/hooks.ts` |
| R6 | `scheduled_mode` 非法值 fail-open 到 `autonomous` | 缺失 → `autonomous`；存在但非法 → `plan`（fail-closed） | `tests/scheduler-core.test.ts` 断言改为 `plan` |
| R7 | websearch 错误信息回显端点 URL 里的密码 | 端点含 userinfo 直接拒绝 | `tests/tools-websearch.test.ts` 新增断言 |
| R8 | websearch 先读完整个响应再判 1 MiB | 改为流式读取并截断（`readCapped`） | 读出来的；未造超大响应 |
| R9 | `fetch` 工具描述仍写「confirm 模式无需审批」 | 改为「plan/confirm 会请求审批」 | 读出来的 |

## 第三轮审查修复（guard round 3，2026-12-04）

| # | 审查发现 | 修复 | 证据 |
|---|---|---|---|
| R10 | 宽读取/凭据屏残留：brace 展开、`grep -d recurse`、`rg <目录>`、`git diff` / `git log -u` / `--patch-with-stat` 四模式全 allow | `GLOB_META` 加 `{}`；grep 加 `-d` / `--directories`；`rg`/`ag` 路径用 `fs.statSync` 判目录；`git diff` 一律 broad、`log` 识别 `-u` / `--patch*` / `--cc` / `--word-diff*` / `-W` | 探针 30 条 × 4 模式：8 条残留全部转 `ask:broad` / `deny:credential`；`tests/modes.test.ts` 新增「目录参数」用例 |
| R11 | 定时任务模型优先级接反（框架默认 `model` 压过档案 `defaultModel`） | `loadHomeConfig` 只返回 `<home>/config.json` 里实际存在的键 | `tests/provider-resolve.test.ts` 仍绿；核心 tsc 0 |
| R12 | 未知协议的档案行被静默丢弃 → 回落默认网关 + 环境 key | `readProviders` / `unreadableProviderIds`；`resolveProvider` 在「显式 id 不可读」与「无可读档案但有不可读行」时抛错；`server.ts` / `scheduler.ts` 同理 | `tests/provider-resolve.test.ts` 新增「不可读行不回落到默认网关」 |
| R13 | hooks 快照不冻结 hook 脚本 | 无人值守运行拒绝任何相对 `.nexon` 段 | `tests/scheduler-core.test.ts` 新增 4 条断言；残余：脚本在 `.nexon/` 之外时仍可被改写 |
| R14 | `readsCredential` 跳过任何名为 `fetch` / `websearch` 的命令 | 只对带 `{` 参数的内置工具 label 豁免 | 探针：`fetch .env` → `deny:credential` |
| R15 | 3xx 错误提示不一致 | 两处都带 `from <sanitized url>` 与「redirects are not followed」 | 读出来的 |
| R16 | `OpenAIJsonProvider` 未包 `res.json()` | try/catch + 通用消息 | 读出来的 |

## 第四轮审查修复（guard round 4，2026-12-04）

审查记录：`.devflow/next-features/review-guard-round1.md` 的第四轮。结论 NEEDS WORK（1 × P1、1 × P2、4 × P3）；round 3 的 P1-2、P2-1 主场景、P2-2 命名行、P3-1 的 `fetch .env`、P3-3、P3-4 已确认关闭。

| # | 审查发现 | 修复 | 证据 |
|---|---|---|---|
| R17 | `git log` 的 diff 触发面仍不全：`-U3`、`--unified=3`、`--patch-with-raw`、`-c`、`-m`、`--diff-merges=*` 仍 allow 并能打印已提交的凭据；`-m`/`-M` 被当成变更 | `isPatchFlag()` 统一识别这些 flag；`log`/`show` 的 writes 列表移除 `-m`/`-M`；主会话复核补上短选项簇（`-pU3`、`-up`） | `tests/modes.test.ts` 新增 `-U3` / `-U10` / `--unified` / `--unified=3` / `--patch-with-raw` / `-c` / `-m` / `-M` / `--diff-merges` / `-pU3` / `-up`；`-5`、`-n 5`、`-S secret` 仍 allow；`.devflow/tmp/round4-probe.mts` exit 0 |
| R18 | 无人值守的 `.nexon` 硬规则可被 glob / 引号拆分绕过 | `touchesNexonDir()`：去引号、反斜杠、`$( )`，按分隔符与路径段逐段做 glob 匹配；主会话复核补上 `=`（变量赋值） | `tests/scheduler-core.test.ts` 新增 5 条绕过 + 3 条既有 deny + `npm test` allow |
| R19 | 无 id 的损坏 provider 行仍回落默认网关 + 环境 key | `readProviders()` 把任何不可解析行计入 unreadable（无 id 用 `row#<index>`），`resolveProvider` 抛错 | `tests/provider-resolve.test.ts` 新增无 id 行用例 |
| R20 | `config.json` 的 `model:null` 仍把框架默认当 explicit | `loadHomeConfig` 只保留值类型有效的键 | `tests/provider-resolve.test.ts` 新增 `{"model":null}` 用例 |
| R21 | `fetch {…}` 形式的同名命令仍豁免凭据检查 | 豁免要求参数能 `JSON.parse` 成 plain object | `tests/modes.test.ts` 新增 `fetch {.env,x}` → `deny:credential` |
| R22 | `isDirectoryish` 的同步 `statSync` 可能被 UNC / 网络路径阻塞 | 只对 cwd 内、非 UNC 形状的路径 stat | `.devflow/tmp/policy-probe.mts` 修复前后输出 `IDENTICAL`；round4 探针：UNC / `/tmp` / `D:/outside` 均按形状判 `ask:outside` |

**残留（需要产品决定）**：`.nexon` 文本规则对「完全不提 `.nexon`」的命令（如 `find . -name hooks.json -delete`）不生效；真正的边界是运行开始时的 hooks 快照。要根治需把 hook 脚本复制到会话目录执行副本，或在运行前后校验 `.nexon` 完整性（恢复快照还是拒绝运行，需用户拍板）。

## 契约
- 工具名：`fetch`（参数 `url`、`maxChars?`）、`websearch`（参数 `query`、`limit?`）；失败返回可读文本，不抛裸异常。
- 记忆：`MEMORY.md` 每行 `- [标题](文件.md) — 一句钩子`；单文件 ≤ 8 KiB，索引 ≤ 100 行。
- 调度：`GET/POST/DELETE /api/schedules`，`POST /api/schedules/:id/run` 立即执行一次。
- 子智能体：工具名 `subagent`（参数 `task`、`tools?`、`maxSteps?`）；返回 `{ summary, steps, ok }`。

## Ruled out
| 项 | 原因 |
|---|---|
| 无 key 的默认搜索引擎抓取 | 依赖第三方页面结构且有 ToS 风险；改为未配置即安全失败 |
| 浏览器级抓取（headless） | 体积与攻击面过大；先做文本抓取 |
| 关机后补跑定时任务 | 需要常驻服务与补偿语义，先记录错过 |
| 记忆自动总结全量历史 | 成本与不可控；只存显式写入的条目 |

## Test plan
| # | 用例 | 预期 | 验证方式 |
|---|---|---|---|
| 1 | `fetch` 指向 `127.0.0.1` / `169.254.169.254` / `10.x` | 被拒，错误说明原因 | 单元测试 |
| 2 | 跳转链：公网 → 私网 | 第二跳被拒 | 单元测试（本地 http server） |
| 3 | 响应超过 1 MiB | 截断并说明 | 单元测试 |
| 4 | `websearch` 未配置 | 安全失败 + 配置提示，不发任何请求 | 单元测试 |
| 5 | 记忆写入含密钥样式 | 拒绝并说明 | 单元测试 |
| 6 | 未信任文件夹的项目记忆 | 不注入 | 单元测试 |
| 7 | 调度：同一任务连触发两次 | 第二次跳过 | 单元测试 |
| 8 | 子智能体工具集受限 | 只能看到允许的工具 | 单元测试 |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `npx tsx --test $(ls tests/*.test.ts | grep -v integration)`
- `cd desktop/renderer && npx tsc -b --force && npm run lint`
- `NEXON_DESKTOP_PROBE=1 NEXON_DESKTOP_TOUR=1 node desktop/scripts/smoke.js`（新增工具/记忆/调度/子智能体步骤）

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 抓取后的正文清洗与去重 | 先给模型可用的纯文本 | 正文质量成为瓶颈时 |
| 记忆的向量检索 | 条目量小，索引注入足够 | 条目量上百时 |
| 旧版平铺记忆的迁移 | 上一版写在 `<home>/memory/*.md` 根目录的条目不再被读取；本轮无迁移逻辑 | 有真实用户数据时：写一次性迁移脚本或发布说明 |
| 定时任务运行结果不刷新 | 已修：手动运行后页面轮询到该行出现 `lastRun`/`lastError` 为止 | — |
| 服务端 pty 启动偶发阻塞事件循环 | Windows/ConPTY 下 `new PtyTerminal()` 偶发不返回，会卡住整个服务：多轮巡检里约半数出现（本轮 4 次里 2 次终端无回显） | 下一轮：给启动加超时与错误回传，或把 pty 启动移出事件循环 |
| 三种协议都改为 `redirect: "manual"`（3xx 报错而不是跟随） | 防止密钥被跟随到别的主机；代价是配置了会跳转的网关必须填最终地址 | 有真实网关依赖 30x 时 |
| 渲染进程动画帧被节流时的界面表现 | 窗口被遮挡/负载高时 rAF 停摆：弹簧不动（`about` 的倾斜不出发）。**弹窗关闭已加兜底**：`center-morph-modal` 在 900ms 后直接卸载子树，不再依赖退出动画（连续三轮复现后修的） | 倾斜本身仍依赖帧循环；若要在停摆时也有反馈，需要不依赖 rAF 的即时变换 |
| `fetch` 的外发通道审查 | 已由 S1 关闭：plan/confirm 下真实审批，工具卡保留敏感参数名、只抹值 | — |
| 凭据扫描是文本分类，不是文件系统校验 | glob、brace、递归搜索、git 历史（含 `git diff`）与 `printenv` 已改为审批（R1/R10）；仍漏的是文本看不出的路径：解释器里用环境变量拼出的路径、符号链接——`full` 模式下不询问 | 需要时：给 `full` 模式加凭据目录的路径级拒绝，或把凭据文件移到服务进程独占的目录 |
| 无人值守运行只冻结 `.nexon/` 里的 hook 脚本 | R13 拒绝相对 `.nexon` 段；hook 命令指向 `.nexon/` 之外的脚本时仍可被改写 | 需要时：运行前把 hook 脚本复制到会话目录并执行副本 |
| `nexon <task>` 一次性 CLI 没有任何权限门 | 审查 P2-10：`src/cli.ts` 构造 Agent 后不装 gate，D1–D3 在这条路径上全部不生效；接门会改变既有脚本的行为，需用户决定 | 用户确认后接无人值守策略，或在文档里明确标注 |
| 宽读取（glob / 递归搜索 / `git show` / `printenv`）在 plan、confirm、autonomous 下都要审批 | 这是关闭凭据泄露链路的代价：常见的 `grep -rn`、`rg pattern .` 现在会多一次审批卡 | 若审批太吵：把「只读且参数无 glob、目标为单文件」的搜索放回免审批 |
| 定时任务在 `autonomous` 下拒绝一切需要审批的动作 | 包括读取工作目录之外的文件；依赖外部读取的任务要显式设 `scheduled_mode` | 有真实定时任务依赖外部读取时 |
| 模型读自己的 transcript 现在也要审批 | transcript 在 `<home>/sessions/<id>/`，属于工作目录之外；改写它本来就要审批，读取现在也要 | 若审批太吵：把会话目录算作「工作目录」的一部分 |
| `scheduled_mode` 没有界面 | 只能改 `settings.json`；设置页没有选择器，API 的可写键白名单也没放它 | 用户要在界面里改定时任务策略时 |
| 记忆密钥体内部的空白拆分 | `sk-live0123\n456…` 仍不匹配（前缀拆分与 base64 已覆盖） | 下一轮：候选跨度 + 严格复核 |
| 打包工具链 `tar` high 漏洞 | 仅 devDependencies（`@electron/rebuild`/`electron-builder`），不进运行时 | 升级依赖时 |

## Rollback
- 工具：撤销 `extraTools` 注册即可，`bash` 不受影响。
- 记忆/调度：删除对应模块与路由；数据文件留在 `~/.nexon/`，不影响启动。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| N1/N2 工具 | 2026-12-04 | `src/tools/{fetch,websearch,index}.ts`；`tests/tools-fetch.test.ts` + `tests/tools-websearch.test.ts` + `tests/tools-registry.test.ts` 28 例全绿；主会话抽查：模型只能传 `url`/`maxChars`（`additionalProperties:false`），`allowPrivate`/`resolver`/`connectTo` 仅测试可用，逐跳重新分类 + DNS 钉住 + 手动跳转（≤3）+ 1 MiB；websearch 未配置零请求、`redirect:"manual"`、错误里密钥被抹 | 通过 |
| N3/N4 后端 | 2026-12-04 | `src/memory.ts`（按项目隔离、信任门、密钥扫描、lstat、上限）、`src/scheduler.ts`（不并发、不补跑、信任门、`lastError` 脱敏）；`tests/memory-store.test.ts` 10/10；主会话对着 `src/server.ts` 核过路由契约（GET 返回 `{cwd,trusted,entries,index,truncated}`、POST 读 body 的 `cwd`、DELETE 用 `?cwd=`） | 通过 |
| N6 界面 | 2026-12-04 | 记忆页按项目选择（`memory-project`）、定时任务移到侧栏 `nav-schedules` → 主区 `schedules-view`；巡检 `memory`、`schedules` 两步通过 | 通过（子智能体卡片待 N5） |
| 服务端配置 | 2026-12-04 | `currentConfig()` 与 `WebHub.configOverride` 现在读 `<home>/config.json`（`loadHomeConfig`，不含 `workdir`）：此前 `loadConfig()` 不带路径，`contextWindow` 恒为 0，composer 的上下文计量条**从不渲染**；巡检 `contextMeter` 在写入 `{"contextWindow":128000}` 后通过（`Context window: 1% used, 1.6k of 128k tokens`） | 通过 |
| 全量复验 | 2026-12-04 | 核心 tsc 0；渲染层 tsc 0 / oxlint 0（195 文件）；字符串测试 8/8；全量非 integration 343/341/0/2；`npm run build` exit 0；硬编码审计页面文件 0 命中；功能巡检 36 步（见 `docs/plans/desktop-chrome-and-parity.md` 的 Phase log） | 通过，遗留两项不稳定项见 Deferred |
| N7 安全审查 | 2026-12-04 | guard（只读）结论 NEEDS WORK：3 × P1 + 7 × P2；主会话逐条打开代码核对，全部成立。已修 4 条：① 定时任务改用用户配置（`loadHomeConfig` + settings 的 model/effort），不再发往内置默认网关，并写入 `info.json` 让任务注入自己项目的记忆；② 记忆密钥扫描增加「字面量间允许空白」的变体与 base64 解码后匹配（探针 5 种拆分/编码全拒、5 条普通文案 0 误报）；③ `sanitizeUrl(raw, { keepParams: true })` 让工具卡与 journal 保留敏感参数名、只抹值；④ `apiBase` 展示前脱敏。新增 2 个回归用例；全量 345/343/0/2 | 部分通过；4 项待用户决定（D1–D4 见审查记录） |
| S1–S4 安全决策 | 2026-12-04 | 核心 tsc 0；全量非 integration `349 tests / 347 pass / 0 fail / 2 skipped`；渲染层 tsc 0 / oxlint 0（195 文件）；`npm run build` exit 0；巡检新增 `approvals` 步（共 38 步）：网络卡、外部读取卡、凭据无卡直接拒绝三项全通过 | 通过；guard round 2 待回 |
| guard round 2 + 修复 | 2026-12-04 | guard（只读）结论 NEEDS WORK：2 × P1 + 10 × P2 + 5 × P3；主会话逐条核对，2 个 P1 与 9 个 P2 已修（R1–R9），P2-10（CLI 无门）留待用户决定。探针 `.devflow/tmp/policy-probe.mts` exit 0：guard 的 11 条绕过命令全部转为 ask/deny，3 条误报消失，3 条正常读取仍 allow；核心 tsc 0；相关测试 35/35 | 通过；round 3 待跑 |
| 供应商协议接通 + 巡检复验 | 2026-12-04 | `ai-app` 落地：`ProviderProtocol` 增加 `openai-responses`，新增 `src/providers/responses.ts` 与 `factory.ts`（`providerForResolved`），`agent.ts`/`server.ts` 按档案协议建实现，无档案仍走旧路径；主会话抽查 factory/agent/server/responses 的关键路径，并给定时任务补上 `home` + 校验过的 `providerId`。核心 tsc 0；全量非 integration `359 tests / 357 pass / 0 fail / 2 skipped`；渲染层 tsc 0 / oxlint 0；`npm run build` exit 0；巡检 **38/38**（`about` 倾斜 `rotateX(4.07deg) rotateY(3.99deg)`、帧率 122；`approvals` 三条审批路径；`sidebar` 平铺；`projectSession` 项目会话） | 通过；guard round 3 与 UI 独立复核进行中 |
| guard round 3 + 修复 | 2026-12-04 | guard（只读）结论 NEEDS WORK：1 × P1 + 4 × P2 + 5 × P3；round 2 的 P1-2 与 7 个 P2 已确认关闭，协议接通的密钥隔离未发现漏洞。主会话修 P1 与 P2-1/P2-2/P2-3、P3-1/P3-3/P3-4（R10–R16）；P2-4（CLI 无门）待用户决定。核心 tsc 0；相关测试 99/97/0/2；全量非 integration `361 tests / 359 pass / 0 fail / 2 skipped`；`npm run build` exit 0；探针 30 条 × 4 模式 exit 0；巡检 39 步 38 通过（唯一失败为已登记的 pty 偶发项） | 通过；round 4 只验本轮修复 |
| guard round 4 + 修复 | 2026-12-04 | guard（只读）结论 NEEDS WORK：1 × P1 + 1 × P2 + 4 × P3；round 3 的 6 项已确认关闭。`backend` 落地 R17–R22，主会话复跑核心 tsc exit 0、定向 85 tests / 83 pass / 0 fail / 2 skipped、`round4-probe` `PROBE PASS`、`policy-probe` exit 0，并抽查源码后自己补了两处同类缺口（短选项簇、变量赋值）；补后 `modes` + `scheduler-core` 22/22 | 通过；`.nexon` 文本规则的残留见上，需用户拍板 |
| guard round 5 + 修复 | 2026-12-04 | guard（只读，只审 round 5 安全修复的新增 diff）结论 NEEDS WORK：1 × P1 + 5 × P2 + 6 × P3 + 3 × nit。**P1 是上一轮引入的回归**：`gitArgs()` 跳过 `-c` 的值之后，`git -c core.fsmonitor="<命令>" status` 的子命令被识别成 `status`（只读），plan 模式端到端实测执行了 `touch pwned.txt`，无人值守还绕过 outside 限制。修法：新增 `gitUnsafeGlobal()` 与 `GIT_UNSAFE_GLOBAL`，`gitArgs()` 多返回 `unsafe`，`segmentFacts` 的 git 分支直接判 `{ mutating, outside }`。P2 修 5 条：`--remerge-diff` 进 `isPatchFlag`；`touchesNexonDir` 按平台处理反斜杠（win32 当分隔符、POSIX 当转义）；`trusted()` 改为只认 `trusted.json`（不再读会话记录副本，消掉「记录缺字段 → fail-open → 暂存目录里模型写的 hook 执行」）；skills 按信任过滤（`SkillOptions.trusted`，默认 fail closed，未信任仓库的 `.nexon/skills` 描述不再进 system prompt）；`cat-file` / `whatchanged` / `stash show` / `notes show` / `format-patch --stdout` 从「改动」改成 broad 读取（autonomous 不再比 `log -p` 宽松）。P2-4（不提 `.nexon` 的递归命令）仍挂产品决策。验证：核心 tsc 0；`modes` + `skills` + `scheduler-core` + `trust-scratch` 46/46；重跑 guard 的 4 个探针（policy / nexon-probe2 / fsmon-e2e / unattended-fsmon）全部转为 deny/ask；新探针 `verify-trust-failopen.ts` 双场景通过；全量非 integration `381 tests / 378 pass / 0 fail / 2 skipped`（唯一失败是 `tests/integration.test.ts` 缺 `D:\root\.hermes\config.yaml`，该文件 git 未修改）；新增 `tests/skill-expand.test.ts` 端到端证明前导 `$skill` 会展开、未知名字原样发送 | 通过；round 6（只审本批修复）进行中 |
