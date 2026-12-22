# 运行时与外壳：吸收一批外部做法

- Status: draft
- Plan date: 2026-12-10
- Risk: high

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why

把 2026-12-10 调研到的一批运行时与外壳做法落到 Nexon，共 14 条。动机：内核已经有循环、上下文、记忆和策略，但工具 schema 每次全量进请求、重活跑在主进程、启动没有代码缓存、崩溃没有诊断包、权限批准不会因内容变化失效、外壳只有主窗口。成功标准：每条都有可跑的验证，默认体验不变（队列重排与「立即发送」除外，那是用户 2026-12-10 明确改判要做的）。

## Scope

- Must-have: K1–K4、M1–M3、S1–S3、U1–U5
- Out of scope:
  - 虚拟机沙箱（用户 2026-12-10 选轻量版）
  - 崩溃诊断外发（用户 2026-12-10 选只落盘）
  - SSH 三件套、浏览器 Native Messaging 宿主、artifact 面板、138 个版本的契约目录
  - 消息块渲染与输入区细节（参考应用里没有，聊天界面在其服务端）

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 引入虚拟机做工具沙箱 | 需要管理员权限与镜像，失败会装不上；用户 2026-12-10 选轻量版 |
| 崩溃诊断自动上传 | 属于对外发送数据；用户 2026-12-10 选只落盘 |
| 照搬 138 个版本的契约目录 | 过度设计；只做「版本号 + 能力清单」 |
| 队列重排继续不做 | `docs/plans/steering-queue.md` 曾列为范围外；用户 2026-12-10 改判为要做 |
| 换用外部 agent SDK | 内核自研且保持清晰的边界 |

## Work items

| # | 类目 | 内容 | 负责人 | 状态 |
|---|------|------|--------|------|
| K1 | P1 | 工具按需加载：盘点 `src/agent.ts` / `src/prompt.ts` 的工具注入点，把低频工具（`schedule`、`session_search`、`fetch`、`websearch` 等）改为按需检索，首轮只发高频工具 + 一个检索工具 | ai-app | [x] |
| K2 | P2 | 技能预算按上下文占比：`src/skills.ts:294` 的固定 4000 字符改为上下文占比；技能条目加 `tier`（`always` / `default_false`），`default_false` 默认不列出 | ai-app | [x] |
| K3 | P0 | 轻量沙箱：工作区外路径只读、写入只允许工作区内、网络走域名白名单；落在 `src/policy.ts` + `src/bash.ts`，不引入虚拟机 | ai-app | [x] |
| K4 | P1 | 权限失效重问：批准记录带内容指纹（工作区信任、已批准规则），指纹变化即失效并重新询问；预算耗尽时保守判失效 | ai-app | [x] |
| M1 | P1 | V8 代码缓存：主进程启动用 `vm.Script({cachedData})`，缓存目录、权限与开关明确；渲染层本轮不做（服务端 `no-store` + 每次注入 boot script），进 Deferred | builder | [x] |
| M2 | P1 | 重活进 utility process + 看门狗：`src/pty.ts` 先行，独立进程、`ping/pong` 探活、冷却 refork、优雅退出 | builder | [x] |
| M3 | P1 | 崩溃诊断包：落盘 minidump、崩溃时截取可见窗口、值脱敏、提供「导出诊断包」；不新增任何外发通道 | builder | [x] |
| S1 | P1 | 文件索引：`git ls-files`（禁 hooks、`safe.directory`）+ `ripgrep --json`，索引只在内存，≥2 万条才建索引，超大仓库降级浅列表 | backend | [x] |
| S2 | P2 | 插件能力契约最小版：`src/plugins.ts` 增加版本号 + 能力清单，主机按清单决定可调用面 | backend | [x] |
| S3 | P0 | 队列重排与「立即发送」的内核与服务端 API：`src/controller.ts` + `src/server.ts`，不碰 `src/agent.ts` | backend | [x] |
| S4 | P2 | `enabled_skills` 的设置写入路由与界面开关（K2 的 tier 目前只能手改 `settings.json`） | backend + 主会话 | [x] |
| U1 | P0 | 队列重排与「立即发送」界面：`queued-inputs.tsx` + `App.tsx` | 主会话 | [x] |
| U2 | P1 | 独立权限确认窗：原生模态窗，Allow 默认禁用，按操作类型给不同说明 | 主会话 | [x] |
| U3 | P2 | 快速唤起窗：全局快捷键 + 置顶 + 直接输入 | 主会话 | [x] |
| U4 | P2 | 独立文件查看窗：CSP `default-src 'none'` | 主会话 | [x] |
| U5 | P1 | 权限失效重问的界面提示（与 K4 配套） | 主会话 | [x] |

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | M1、K2、K4、S1、S2、S3 | 条目全 [x]，对应 Test plan 全 PASS，`npm run build:core` 与 `npm test` 通过，一轮独立审查无阻塞 |
| 2 | U1、U5、K1、M2、U2、U3、U4、S4 | 同上，另加 `npm run build:renderer` 通过 |
| 3 | K3、M3 | 同上，另加 `guard` 安全审查无阻塞 |

阶段闸门：任何条目处于 `[~]`、`[?]` 或 `[!]` 时不得开始下一阶段。条目从 `[~]` 转 `[x]` 前必须回答五问——主张复核、最小性、新风险、反例、可检查性。

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| 首轮请求携带的工具集合 | modified | `src/agent.ts`、`src/prompt.ts` |
| 技能清单的注入长度与默认可见性 | modified | `src/skills.ts:294` |
| 工作区外写入与网络访问的判定 | added | `src/policy.ts`、`src/bash.ts` |
| 已授予权限在内容变化后失效 | added | `src/policy.ts`、`src/session.ts` |
| 主进程与渲染层启动路径 | modified | `desktop/main.js`、打包脚本 |
| 终端进程的宿主方式 | modified | `src/pty.ts` |
| 崩溃后的落盘与导出入口 | added | `desktop/main.js`、`desktop/recovery.js` |
| @ 提及与内容搜索的候选来源 | added | `src/server.ts`、新增 `src/file-index.ts`（契约：列表默认 50 条、目录不存在返回 400；内容搜索要求目录已信任，否则 403；cwd 是仓库子目录或 `core.worktree` 被重定向时降级为 `walk` 并带 `note`；旧 `api/files` 分支已删） |
| 插件可调用面 | modified | `src/plugins.ts` |
| 排队消息可重排、可立即发送 | added | `src/controller.ts`、`src/server.ts`、`queued-inputs.tsx` |
| 权限确认的呈现位置 | added | 新窗口 + `tool-approval.tsx` |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (K1) | 低频工具按需加载 | 首轮请求 | 请求体只含高频工具 + 检索工具；检索后第二轮才带目标工具 | `npm test` 新增断言 + 请求体快照 | PASS（`npx tsx --test tests/lazy-tools.test.ts` 12 项全过、exit 0，2026-12-11；三条 wire 的请求体快照都有断言） |
| 2 (K1) | 检索不到的工具仍不可用 | 让模型点名一个未加载工具 | 明确报错，不静默成功 | 单测 | PASS（同上；未知名称、不可用名称与「直接点名未加载工具」各有断言，整次原子失败） |
| 3 (K2) | 技能预算按窗口 | 上下文窗口 200k / 8k / 1k 各跑一次 | 预算 = `min(8000, max(2000, 0.5% × 窗口 × 4 字符/token))`，下限优先：200k → 4000，8k → 2000，1k → 2000 | 单测 | PASS（`tests/skills.test.ts:217` 三档断言。变异验证 2026-12-11：把窗口预算改回固定 4000 → 该用例失败 `4000 !== 2000`、exit 1；恢复后 `npx tsx --test tests/skills.test.ts` 22 项全过、exit 0） |
| 4 (K2) | `default_false` 技能默认不列出 | 放一个 `default_false` 技能 | 提示里没有它，显式开启后出现 | 单测 | PASS（`tests/skills.test.ts:254` + `tests/skill-controller-wiring.test.ts`。变异验证 2026-12-11：让 tier 过滤恒真 → 「a default_false skill is not listed by default」失败、exit 1；恢复后 22 项全过、exit 0） |
| 5 (K3) | 工作区外写入被拒 | 在工作区外写文件 | 拒绝并给出可行动原因 | 单测 + 变异验证 | PASS（`tests/sandbox.test.ts` 14 项：`echo > 绝对路径`、`rm -rf`、`cp`、`ln -s`、`cd outside && touch`、`../outside`、`bash -c` 八种写法四模式全部拒绝；`tests/modes.test.ts` 21 项含服务端全链路。第二轮复核后又补 4 条 P1：命令替换不再提前返回、前置 `PATH=` 等赋值审查、`tar`/`rsync`/`patch` 的执行选项归 opaque、自启动只认原样展开。主会话以审查给出的原始形态独立复验 22 行全 PASS（`eval "$(printf …)"` → ask(opaque)、`dd of=$(…)` → deny(sandbox)、`PATH=./ ls` → ask(opaque)、`tar --to-command` → ask(opaque)、`"./$""NEXON_SELF"` → deny(sandbox)、`eval true; rm -rf /tmp/x` → deny(sandbox)）。变异：撤掉写入判定 → exit 1，恢复后通过） |
| 6 (K3) | 工作区内写入照常 | 在工作区内写文件 | 允许 | 单测 | PASS（`inspectCommand("echo hi > made.txt").writeOutside === false`；plan deny、confirm ask、autonomous / full allow，`runBash` 真写出 `hi`；工作区内 `sub/../made.txt` 先规范化再判，不再误伤。主会话复验：`echo hi > made.txt` 与 `echo hi > sub/../made.txt` 在 full 下均 `allow`） |
| 7 (K3) | 非白名单域名被拒 | 访问未列出的域名 | 拒绝；白名单内域名放行 | 单测 + 变异验证 | PASS（设置 `NEXON_NETWORK_ALLOWLIST` 后：`fetch` / `curl` 到未列出 host 四模式 `deny/network`；`docs.example.test` 精确放行、`*.trusted.test` 覆盖子域；`fetch` 每跳重定向复查；空名单时 `websearch` 不发请求。第二轮补：`env` / `xargs` / `bash -c` 包装的裸 host、`git clone host:path` 均命中白名单判定；`curl --data a/b` 不误报；`websearch` 丢弃未列出的 source 而非整体死锁。主会话复验 22 行中的 5 条网络形态全 PASS。变异：网络判定恒假 → exit 1，恢复后通过） |
| 8 (K4) | 内容变化后批准失效 | 批准一次 → 改内容 → 再执行同类操作 | 重新询问，不再沿用旧批准 | 单测 + 变异验证 | PASS（`tests/approval-fingerprint.test.ts` + `tests/approval-reuse.test.ts`，含失败命令重问、不可解析目标不记账两条反例。变异验证 2026-12-11 主会话复跑：把 `approve()` 里的 `const fingerprint = this.compute(cwd, normalized);`（`src/policy.ts`，行号会随后续改动漂移）改回缓存版 `this.fingerprint(...)` → `tests/approval-fingerprint.test.ts:198` 失败 `'stale' !== 'valid'`、exit 1；恢复后两个文件合计 19 项、18 pass / 1 skip、exit 0，无残留） |
| 9 (K4) | 内容未变时批准仍有效 | 批准一次 → 不改内容 → 再执行 | 不重复询问 | 单测 | PASS（同上） |
| 10 (M1) | 缓存命中与失效 | 二次启动 / 改代码后启动 | 命中走缓存；代码变化后缓存失效 | 启动探针 | PASS |
| 11 (M2) | 看门狗拉起 | 杀掉 pty 宿主进程 | 冷却后 refork，终端可用 | 探针 | PASS（`node desktop/scripts/pty-host-probe.js`，2026-12-11 主会话复跑，25 项全 PASS、exit 0：杀掉宿主 → 冷却 1006 ms → refork 1103 ms → 终端可用；二次崩溃等待 2089 ms；宿主随父进程退出，shell 不残留。第 7 轮把看门狗改成「有 start 在途时暂停 pong 超时」后再次复跑，仍是 25 项全 PASS、exit 0） |
| 12 (M2) | 正常退出不残留 | 关闭窗口 | 宿主进程随之退出 | 冷启动走查 | PASS（2026-12-11 冷启动走查：真实启动应用 → 页面开一个会话与终端 → 记录服务 daemon、pty 宿主、shell 三个 PID → 关窗 → 7 秒后三者全部不存在、没有新出现的服务或宿主进程、应用已退出。服务 pid 取自该临时 home 的 `web.json`，宿主管由服务子进程关系确认） |
| 13 (M3) | 诊断包内容与脱敏 | 触发一次崩溃 | 落盘 minidump + 截图，敏感值已脱敏，无外发请求 | 探针 + 网络断言 | PASS（`tests/diagnostics.test.ts` 45 项；`npm run desktop:diagnostics-probe` 全过、`no network entry point was called [0]`；隔离 home 的真实崩溃检查：记录含 `crash.json` + `screenshot.png` + 脱敏 minidump，原 dump 复制后删除；导出 ZIP 可解、zip 内无 token / 用户名。第二轮补：Stripe / GitLab / Google / SendGrid / npm / xapp / AWS 预签名 / `?key=` / `?code=` 及 `client_secret=` 等 buffer 前缀均被覆盖；超限 dump 记录说明后删除、不再重复导入；窗口隐藏/最小化即清帧并删 `last-frame.png`；导出末次扫描只改文本条目。`crashReporter.start` 的 `uploadToServer:false` 有断言） |
| 23 (K3) | 网络规则的当前状态可见 | 打开 设置 → 扩展；启动服务 | 页面与启动日志都写明是「未限制」还是已列出的域名 | 设置页字段 + 启动日志 + 单测 | PASS（`/api/search-status` 的 `network.allowlist` 三种状态实测：未设置 → `null`、已设置 → 名单、空串 → `[]`；服务启动 stderr 三态各一行，与接口一致；设置页「网络访问」一行读的正是该字段，六种语言齐全，字符串字典测试 10 项通过。页面字段未在真实窗口点开——本轮约定不弹窗，接口与日志是它的数据源） |
| 14 (S1) | 索引来源与降级 | 大仓库 / 非 git 目录 | git 仓库用 `git ls-files`；非 git 降级浅列表并提示 | 单测 | PASS |
| 15 (S2) | 契约不匹配时拒绝 | 插件声明的能力主机不支持 | 拒绝并说明缺哪一项 | 单测 | PASS |
| 16 (S3) | 重排与立即发送 | 排队三条 → 重排 → 立即发送 | 顺序按重排；被提升的那条插到当前轮 | 单测 + 变异验证 | PASS（`tests/queue-reorder.test.ts` 5 项，含「必须恰好列出每一条」「无轮次 / 带附件时拒绝」两条反例。变异验证 2026-12-11 主会话跑：删掉 `src/controller.ts:1974` 的 `this.queue = next;` → 重排后顺序不变，`tests/queue-reorder.test.ts:233` 失败、exit 1；删掉 `:2006` 的 `this.queue.splice(at, 1);` → 被提升的消息留在队列里，`:238` 失败、exit 1；两处恢复后 5 项全过、exit 0，`git diff --stat` 与基线一致） |
| 17 (U1) | 界面与内核一致 | 界面上重排后刷新 | 顺序不跳回 | 真实窗口探针 | PASS（`NEXON_DESKTOP_WINDOWS=1` 窗口探针 2026-12-11，隔离 home + 脚本化服务，12 步全 PASS：拖第一行到末位 → 条内顺序与服务端 `queued_messages` 同序；重载后仍是该顺序；点「立即发送」后该行离开队列并出现在会话里。第 7 轮新增失败路径一步：服务端拒绝重排 → 行回到服务端顺序 → 说明「队列已经变了，新的顺序没有生效。」留在屏幕上，不被它自己触发的回读清掉） |
| 18 (U2) | Allow 默认禁用 | 打开确认窗 | Allow 不可点，直到用户看过说明 | 真实窗口探针 | PASS（同一次探针：审批窗标题 `Nexon`、`allowDisabled=true` 且带提示；点开说明后 `allowDisabled=false`、预览出现；点拒绝后窗口关闭。第 7 轮新增断言：卡片自身不画任何按钮（`cardButtons=0`），只有窗口自己的 Deny / Allow；`answer(true)` 另有 `read` 第二道门） |
| 19 (U3) | 全局快捷键唤起 | 按快捷键 | 窗口置顶出现且可直接输入 | 真实窗口探针 | PASS（窗口行为，2026-12-11 第 7 轮复跑：经 `quickWindow()` 唤起后系统窗口样式带 `WS_EX_TOPMOST`（读的是 Windows 的 `GWL_EXSTYLE`，不再信 Electron 的 `isAlwaysOnTop()`，它在主窗口隐藏时会报 `false`）、输入框已聚焦、输入后回车发到主窗口开着的会话并自动收起；新增一步：主窗口没有会话时连发两条，只落在一个新会话里，提示语随之变化）。**快捷键本身未做真实按键**：只验证了注册（stderr `quick window shortcut: CommandOrControl+Shift+Space`）与回退链，见 Deferred |
| 20 (U4) | 文件查看窗 CSP | 打开含脚本的文件 | 脚本不执行 | 探针 | PASS（窗口探针：注入 `<script>window.__pwned=true;document.title='pwned'</script>` 后 `ran=false`、页面内 `script` 数为 0、正文原样显示、窗口标题仍是 `probe.txt`；`node desktop/scripts/shell-windows-probe.js` 93 项全过，含 `default-src 'none'` 在真实 `Response` 上的响应头） |
| 21 (S4) | `enabled_skills` 的写入与开关 | 在设置页打开一个 `default_false` 技能 → 新会话的提示里出现它；关掉后消失；刷新页面后保持 | 单测（路由写入与校验）+ 真实窗口探针 | PASS（服务端 `tests/enabled-skills-api.test.ts` 3 项；窗口探针：设置 → 工具 → 技能里该行有开关且初始为关，点开后 `/api/settings` 的 `enabled_skills` 含它，重载后开关仍为开） |
| 22 (U5) | 失效重问的界面提示 | 批准一次 → 改内容 → 再执行同类操作 | 卡片写明「内容已变化」而不是首次询问；不带 `stale` 的旧批准照常复用 | 单测（`stale` 标志）+ 真实窗口探针 | PASS（窗口探针：同一条命令批准并执行后再问一次，卡片标题为「再允许一次？」并带「你之前允许过这条命令，但它作用的内容已经变了」；第一次的卡片没有该行。`stale` 标志本身由 `tests/approval-fingerprint.test.ts` 覆盖） |

## Verification commands

- `npm run build:core`
- `npm test`
- `npm run build:renderer`
- `npm run desktop:smoke`

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 虚拟机沙箱 | 需要管理员权限与镜像 | 用户明确要更强隔离时 |
| 崩溃诊断上传 | 属于对外发送数据 | 用户提供接收端与密钥后 |
| artifact 面板 | Nexon 没有 artifact 体系 | 引入 artifact 概念时 |
| SSH 三件套 | 终端是本地 shell | 有远程开发需求时 |
| 渲染层代码缓存 | 服务端对静态响应发 `no-store`，且每次启动注入 boot script，V8 缓存按 URL 键控会一直 miss | 服务端能提供稳定资源 URL 与可缓存响应时 |
| 指纹的盲区 | 工作区级指纹只读元数据（size+mtime），等长改写并固定 mtime 检测不到；`paths` 级才读内容；`.git` / `node_modules` 不参与指纹；缓存有 2 秒 TTL，且终端面板、文件面板保存这类非 agent 写入不触发失效 | 需要对这类内容也失效时 |
| 文件接口的门禁强度 | `readableFolder` 是页面级门禁：持有 token 的调用者先建一个会话或先信任目录即可读取，403 不是授权边界；`/api/workbench/file` 与 `/api/workbench/download` 更是只做 `insideRoot` 检查、没有信任门禁（先前就有，本批未改） | 需要把文件读取变成真正的授权面时（可并入 K3） |
| 凭据名单的持续维护 | 过滤是文件名规则：改名或自定义密钥文件仍会漏出，已补的名字见 `EXTRA_CREDENTIAL`。第 8 轮 guard 复核补列出仍漏的凭据库形态：`~/.config/gh/hosts.yml`、`~/.docker/config.json`、`~/.kube/config`、`%APPDATA%` 下的 token 文件、浏览器 cookie 库；硬链接的内容无法按名字识别；普通命名的配置文件里夹带的 token（如 `appsettings.json`）也不在名单内 | 发现新的凭据文件形态时；或把「不读凭据」从文件名规则升级为「凭据库目录表 + 可配置扩展」时 |
| 代码缓存的 Windows ACL | 缓存目录限在用户 `%LOCALAPPDATA%` 之下；Windows 不校验 ACL，若应用以更高完整性级别运行、或 LocalAppData 被重定向到可写共享/映射盘，则按提权面处理 | 发布形态涉及提权时 |
| 旧的小写缓存目录 | Windows / macOS 大小写不敏感，旧 `%LOCALAPPDATA%\nexon\v8-code-cache` 与当前目录是同一个；只有 Linux 打包版可能残留 ≤4 个约 10 KB 的文件，手工删除即可 | 有明确的跨平台目录迁移策略时 |
| `approvalKey` 的空白折叠 | 正则折叠会把引号内连续空白合并，语义不精确 | 出现因 key 相同而误复用的实际案例时 |
| `%VAR%` 形态的凭据读取（第 5 轮 F1） | **已关闭**（第 6 轮）：`bashExpandedTarget()` 只对 `~` / `$` / 反引号 / `<(` / `>(` / win32 根与 UNC 判「不可解析」，`%NAME%` 按字面路径照常 realpath 复查；`tests/credential-link.test.ts` 7 条用例钉住 | — |
| full 模式下通配隐藏的凭据（第 5 轮 F2，先前就有） | `cat $HOME/.ssh/id_*`：词法匹配不到 `id_*`，`$` 又让 realpath 复查直接返回 false，full 模式放行；confirm / autonomous 仍出卡 | K3 收口时一并处理 |
| realpath 的阻塞边界（第 5 轮 F3） | `resolvesToCredential` 对所有带分隔符的参数同步 realpath 且无超时、`present()` 每条同步 canonical cwd、`withoutLinkedFolders` 不查最终分量；不可达 / UNC / NFS 目标会阻塞事件循环。本地路径实测可接受 | K3 收口时改为按组件 `lstat` / `readlink`，只对确有链接的路径 realpath，目标文本不可达时跳过或 deny |
| 字面 `$` / 反引号 / 词首 `~` 的链接名仍可读凭据（第 6 轮 H1，P2，先前就有） | `a$b -> .aws` 时 `cat 'a$b/credentials'` 的 `credential` 判为 false：confirm 出卡、autonomous 出卡、plan 拒绝，**full 模式 `allow` 且真能读到**。比 `%VAR%` 那条弱一档（只有 full 免确认，且 `outside` 类批准不记账） | K3 收口：与 F3 同一处修——`resolvesToCredential` 改 lstat-first（ENOENT 直接 false；存在则 realpath；`readlink` 目标文本以 `\\` / `//` 开头则跳过或 deny），并补 `a$b -> .aws` 的拒绝用例 |
| full 模式下的目录链接遍历（第 6 轮 H5，P3，先前就有） | `link -> .aws` 时 `grep -r FAKE link`、`cat link/*` 因 realpath 落在 `.aws`、不是凭据文件名而不 deny；非 full 模式是 `ask(broad)` 且不记账。工具侧安全：`listFiles` 返回 `skippedCredentials: 1`、`runGrep(path=link)` 无结果、`runRead` 拒绝 | K3 收口：目录级凭据判定（目录本身是凭据存储时，其下任意读取都算） |
| 全局快捷键的真实按键（U3） | 窗口探针经 `quickWindow()` 唤起，验证的是窗口行为；`CommandOrControl+Shift+Space` 只验证了注册与回退链（`globalShortcut.register` 的返回值、stderr 的 `quick window shortcut:` 行、`shell-windows-probe.js` 的回退与注销断言）。真实按键会打到用户当时聚焦的应用上，探针不做 | 需要在真机上按一次确认；输入法或别的应用占用该键时只能换键 |
| Windows 上停止命令的进程树（`src/bash.ts`） | 用 `taskkill /T /F` 结束整棵树，已覆盖「命令在跑时停止」；第 7 轮补了「shell 已退出就不再按 pid 发信号」的守卫。仍有两条 OS 层窄口：停止恰好落在子进程创建的一瞬间时，新子进程可能漏网（需要 Job Object，Node 未提供）；控制台子进程的 headless `conhost.exe` 可能在树结束后短暂占着工作目录。应用侧无影响，删除目录的测试用重试等待 | 出现「停止后仍有命令在跑」的实际案例，或有无需 Job Object 的可靠替代时 |
| `PtyTerminal` 的对外契约变化（M2，第 7 轮 reviewer P3） | `pid` 构造后是 `null`，要等宿主 `started` 回执；spawn 失败改为异步上报（原先构造期抛错、路由回 400）。仓库内没有生产调用方依赖这个时序，只有探针与测试在等输出后读 `pid` | 出现第二个调用方，或需要让 start 路由等回执再回应时 |
| 终端 `input` / `resize` / `close` 未按会话校验 owner（先前就有，guard P3） | 按随机 id 定位终端，`stream` / `list` 有 owner 校验而这三个没有；同一 token 同一用户，不跨权限 | 终端接口要成为授权面时（可并入 K3） |
| `AgentOptions.lazyTools` / `setLazyTools` 没有生产调用方（K1，第 7 轮 reviewer P3） | 生产开关是 `disabled_tools: ["tool_search"]`（禁用时回退全量）；这两个是给嵌入方与测试用的编程开关，有 12 项单测覆盖 | 要接设置项时；否则在清理公开面时删掉 |
| 打包后 asar 内 `fork(dist/pty.js)` 未验证（M2） | 本轮只验证了源码与 `dist` 两种运行形态；asar 内的路径解析与 `hostExecArgv()` 未在打包产物上跑过 | 第一次打安装包时用冷启动走查确认 |
| 快速窗置顶依赖系统行为（U3，第 7 轮探针发现） | 主窗口隐藏时 Windows 不把窗口的 `WS_EX_TOPMOST` 设上（最小 Electron 窗口同样如此；主窗口可见时正常）。已改为每次唤起重新设置并用 `screen-saver` 级别，窗口探针按系统窗口样式断言 | 出现「快速窗被别的窗口盖住」的实际案例时 |
| bash 写入的词法边界（K3，第 8 轮 guard P2） | 现有判定是词法层：工作区内预先存在的链接（`ln -s /tmp x` 之后 `echo y > x/f`）、硬链接、以及任何「可执行文件自行写盘」的路径都不在判定范围内。文件工具另有一套 `resolvePath` 逐组件 `lstat`，bash 没有。第 8 轮四轮复核的经验：同类绕过是**开放集合**（命令替换、前置赋值、builtin 改变量、执行器选项、git 会执行命令的子命令），每轮都能再找出几条，词法规则只能逐条收口 | 需要真正的边界时：OS 级隔离（受限令牌 / Landlock / Job Object），或把 bash 写入接到文件工具的 `resolvePath` 上；在此之前的定位是「降低误操作与静默越界」，不是安全边界 |
| 解释器与包管理器只到「问一次」（K3，第 8 轮） | `npm` / `make` / `python` / `tar` 等无法从文本判定写入位置的命令，在 confirm / autonomous / full 出确认卡、plan 拒绝、无人值守运行拒绝；批准后仍可写到工作区外（批准本身即边界），且 opaque 不进批准账本、每次都要问 | 需要让定时任务也能跑包管理器时：给无人在场的运行一条显式白名单，或改用更硬的 OS 隔离 |
| 风险变量名在段内任意位置扫描（K3，第 8 轮） | 为覆盖 `time` / `nice` / `!` 包装，`PATH=` 等名字在段内任何位置出现即 opaque，`echo "PATH=/tmp"` 这类纯文本也会出卡 | 误伤多到影响正常使用时，改为只认赋值位置并单独处理包装器 |
| 包装器只解一层（K3，第 8 轮） | `env bash -c 'curl …'` 这类嵌套包装里的裸 host 仍可能看不到；带 scheme 的 URL 仍能被文本扫描到 | 遇到实际绕过时改成递归解包 |
| 仓库配置即代码（K3，第 8 轮 guard P2） | `.git/config` 里的 alias（`[alias] x = !cmd`）、`.git/hooks/*`、`core.fsmonitor` 都能在工作区内写入后再被执行，命令文本看不到；`git -c alias.x='!cmd'` 已拦，持久化配置不在文本层可判。前提是文件夹已被信任——未信任的文件夹根本不跑命令 | 需要把「文件夹已信任」之外的执行面也收住时：执行前校验仓库配置，或在工作区内禁用 hooks/alias |
| GNU 长选项缩写（K3，第 8 轮） | GNU getopt_long 接受唯一前缀（`--to-comm`、`--checkpoint-acti`）；本轮把六个 tar exec 选项改成前缀匹配，其他命令的 `--` 选项缩写仍未统一处理 | 出现别的命令用缩写绕过的案例时，抽一个共用的前缀匹配 |
| `less -o` 能写文件（K3，先前就有） | `less` 在 `READ_ONLY`，`unsafeFlag` 不覆盖 `-o` / `-O`，full 下可写日志到任意路径 | 收紧 `READ_ONLY` 的 flag 表时一并处理 |
| 导出文本条目的截断（M3） | 最终扫描只改 `.json/.md/.txt`，超过 4 MiB 截断并带标记；其他扩展名的二进制原样入包 | 出现更大的文本条目时提高上限或改流式扫描 |
| 网络白名单是文本层（K3，第 8 轮 guard P2） | 只拦命令文本里能看出的目标：脚本或变量算出来的 host、无 scheme 的写法、`/dev/tcp`、以及 provider / MCP / 插件自己的请求都不经过这层。白名单未设置时也不限制（显式开关） | 需要真正的出站隔离时：代理或命名空间，见「虚拟机沙箱」一行 |
| 诊断包里的二进制无法证明完全脱敏（M3，第 8 轮 guard P2） | 文本按键名与前缀脱敏，截图是像素、minidump 是进程内存，只能在已知形态上覆盖；导出前的确认框如实说明，并允许不包含二进制。Nexon 自身不上传 | 需要「包内绝不含二进制」时把导出默认改为不包含 |
| Windows 系统崩溃上报（M3，第 8 轮 guard P3） | `crashReporter.start` 的 `uploadToServer:false` 关闭了 Chromium 侧上传；`ignoreSystemCrashHandler` 在 Windows 上无效，系统 WER 仍按该机器的设置行事，这与 Nexon 的诊断包无关 | 需要连系统上报一并控制时，属于安装器/策略层面 |

## Rollback

每条独立可回滚：K1、K2、K3、K4、S2 都有开关或默认值可退回；M1 删缓存目录即退回；M2 可退回主进程内运行；M3 删诊断包入口即可；S1 关掉索引退回原有列表；S3 与 U1 一起回滚到 `docs/plans/steering-queue.md` 的状态。回滚后必须重跑 `npm run build:core` 与 `npm test`。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1 | 2026-12-11 | `npm run build:core` exit 0；`npm run build:renderer` exit 0；`npm test` 1108 项 / 1102 pass / 0 fail / 6 skip、exit 0、69 秒；`npx tsc -p tsconfig.json --noEmit` exit 0；`npx tsx --test tests/credential-link.test.ts` 7 项全过；`node desktop/scripts/cache-probe.js` 33 项全 PASS，`--launch` 真实启动两次 miss → hit、退出码 0；四条变异验证（K2 预算、K2 tier、K4 失效、S3 重排与提升）均「撤掉即失败、恢复即通过」 | **Gate 通过，可进入阶段 2。** 五问：主张复核——六条都接上主链路，Test plan 第 3、4、8、9、10、14、15、16 行全 PASS；最小性——无新依赖，删掉了 `workspaceApprovalKey`、`listFiles` 与旧 `api/files` 分支；新风险——git 配置执行、任意目录读取、指纹热路径、缓存伪造、junction 与 `%VAR%` 凭据绕过，均已修，残余见 Deferred（F2 / F3 / F4 / H1 / H5 归 K3）；反例——8k 窗口、`rm ~/x`、任意 `cwd`、带 `core.fsmonitor` 的仓库、同长度伪造缓存、junction 隐藏凭据、`%foo%` 链接，均已复现并被拦；可检查性——`check-level: test`（含真实 Electron 启动探针与 HTTP 复现）。审查记录：`.devflow/runtime-and-shell-borrowings/review-1.md`、`review-2.md`、`review-3.md`、`review-4.md`；第 6 轮 `reviewer` = APPROVE_WITH_COMMENTS、`guard` = PASS，均无阻塞 |
| 2 | 2026-12-11 | `npx tsc -p tsconfig.json --noEmit` exit 0；`npm run build:core` exit 0；`npm run build:renderer` exit 0；`npm test` 1124 项 / 1118 pass / 0 fail / 6 skip、exit 0（**失败过一次、重跑通过**：第一次整套跑时 `tests/assistant.test.ts:503`「等待轮次结束」超时失败；该文件单独跑 13 项全过，整套重跑通过）；相关单测 16 个文件 132 项全过；`node desktop/scripts/pty-host-probe.js` 25 项全 PASS、exit 0；窗口探针（隔离 home + 脚本化服务 + 主窗口显示）12 步全 PASS、exit 0；冷启动走查：服务、pty 宿主、shell 三类 PID 在关窗后全部消失 | **Gate 通过，可进入阶段 3。** 五问：主张复核——八条都接上主链路，Test plan 第 1、2、11、12、17–22 行全 PASS，第 7 轮新增三条失败路径的窗口断言（无会话连发、被拒重排的说明、卡片无按钮）；最小性——无新 npm 依赖，K1 的 `lazyTools` / `setLazyTools` 保留为编程开关并记入 Deferred；新风险——loader 被禁用时提示词不许诺、quick 窗目标语义、重排说明存活、`taskkill` 不向已退出进程发信号、pty 看门狗不再在 spawn 期间误杀、拖拽按 id 校验，均已修，残余见 Deferred；反例——主窗口无会话连发两条、服务端拒绝重排、审批窗卡片无 handler、loader 禁用、拖拽中队列被消费，均已复现并被拦；可检查性——`check-level: test + probe`。审查记录：`.devflow/runtime-and-shell-borrowings/review-5.md`；第 7 轮 `reviewer` = APPROVE_WITH_COMMENTS、`guard` = PASS，均无阻塞；12 条发现已修，5 条进 Deferred。过程记录：一次窗口探针漏带隔离参数、用到了真实目录，已在 `review-5.md` 记录并向用户说明 |
| 3 | 2026-12-11 | `npx tsc -p tsconfig.json --noEmit` exit 0；`npm run build:core` exit 0；`npm run build:renderer` exit 0；`npm test` 1200 项 / 1194 pass / 0 fail / 6 skip、exit 0（**失败过一次、重跑通过**：第一次整套跑 2 项「等待轮次结束」超时，两文件单跑 4/4、13/13 通过，重跑整套通过）；`node desktop/scripts/smoke.js`（隔离 home + 脚本化服务）exit 0、页面 ready；`npm run desktop:diagnostics-probe` all checks passed、`networkCalls=0`；`node desktop/scripts/pty-host-probe.js` all checks passed；定向单测 101 项全过；主会话按四轮审查给出的原始形态独立复验 40 行全 PASS | **Gate 通过。** 五问：主张复核——K3 的「工作区外只读、写入限内、网络白名单」与 M3 的「落盘、脱敏、导出、不外发」都接上主链路，Test plan 第 5、6、7、13、23 行 PASS；最小性——无新依赖，沙箱是词法判定 + 显式环境开关（不做虚拟机是用户口径），诊断包复用 crashpad；新风险——四轮审查共 9 条 P1（`%VAR%`、自启动、执行器、命令替换、`PATH=`、执行选项、builtin 改变量、tar 分隔值、git 执行子命令）均已修并由主会话复现验证；残余（词法层是开放集合、网络不是包过滤、二进制无法证明完全脱敏、`websearch` 端点要求）记入 Deferred；反例——命令替换外层、`PATH=./`、`tar --to-command`/`--checkpoint-action`、`git filter-branch`、`printf -v PATH`、`read PATH`、`declare -n`、引号拆分自启动、`eval true; rm`、opaque 批准复用、包装器裸 host、`git push` 无文本 host、`--data a/b` 误报，均已复现并被拦或修正；可检查性——`check-level: test + probe`。审查记录：`.devflow/runtime-and-shell-borrowings/review-6.md`；第 8 轮 `guard` 五轮复核，前三轮共 9 条 P1、第四轮 3 条覆盖缺口、第五轮 1 条（`git grep -O`）全部修复并复验，第五轮原话「补上即可放行」 |
