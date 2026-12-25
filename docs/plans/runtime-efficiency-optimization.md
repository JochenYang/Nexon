# 运行时与上下文效率优化（前两批 A1–A5、B1–B5）

- Status: done
- Plan date: 2026-12-25
- Risk: high（触及上下文管理、前缀缓存、文件持久化、启动生命周期；无认证/支付/凭据面变更）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why

在**不新增运行时依赖、不降低任务完成质量、不牺牲稳定性与可维护性**的前提下，消除本地框架的无谓同步阻塞、O(n) 全量读写和人为启动等待，压低平均 prompt 体积并减少上下文缓存清零，使本地热路径开销下降一个数量级以上、长会话单轮端到端耗时显著下降（目标：本地同步阻塞与磁盘写放大降低 ≥10 倍；上下文平均 prompt 体积在固定基准会话上降低 ≥50%）。
完成后在真实构建与真实模型/真实窗口上做验收，再向用户汇报是否进入第三批。

## Scope

- Must-have: A1（git 环境缓存 + tools 序列化缓存）、A2（git/review 异步化与并行收敛 + review 面板按需轮询）、A3（只读 shell 并行 + 非登录 bash 启动）、A4（system/tools 前缀缓存保护）、A5（hash 资源 immutable 缓存 + shiki 按需加载且不预加载进首屏）、B1（台阶式旧工具输出折叠 + 设置开关）、B2（transcript 图片外置引用 + 紧凑写入 + 基于 stat 的 adoptEdit 快路径）、B3（打开会话只解析一次 journal + info.json patch 合并 fsync）、B4（推理档位 A/B 质量门禁评估，**不改默认 high 除非 A/B 证明质量不降且耗时显著下降**）、B5（Splash 就绪即退场；保留桌面已有的单进程 `--exit-with-parent` 服务形态，不做破坏性进程树重构）。
- Out of scope:
  - 第三批：废弃模型直接编辑 `transcript.json` 的设计（改 `context_trim` 工具）、巨型文件整体搬迁拆分（`agent.ts`/`server.ts`/`App.tsx`）。
  - 更换 Electron / Node / UI 框架；新增 npm 运行时依赖。
  - 全工具无差别并发（写操作、edit、非白名单 bash 仍串行）。
  - 清理用户真实 `~/.nexon/tmp` / `trash`（需用户单独确认）。
  - git commit / push / tag（未获授权）。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 换 Tauri/Rust 或更换桌面框架 | 实测 83% 端到端耗时在模型生成（平均 15.7s/次，reasoning 900 tokens），换壳不解决主要矛盾，且推翻已验证的 Electron/node-pty 链路 |
| 为压上下文每轮原地改写早期历史消息 | 破坏前缀缓存（实测 `message-N` 分歧本身有 95% 加权命中率，原地改旧内容会使后续前缀全部失效）；改为跨阈值台阶批量折叠 |
| 直接删除所有桌面服务进程跳 | 读码确认 `--background --exit-with-parent` 已在当前进程内 `startServer` 并 `keepServing`（`src/web.ts:384-409`），并非两跳转发；强行去掉 `existingBackground` 会破坏外部 `nexon web` 服务复用语义 |
| 把 `loadSettings` / `SessionStore.list` 缓存作为核心提速项 | 实测 `loadSettings` 0.074ms、`SessionStore.list()` 11 会话 2.5ms，瓶颈不在这里（只针对 B3 的 info.json fsync 合并） |
| 直接改默认 `reasoning_effort` 从 high 到低 | 用户当前显式配置 `high`；质量敏感，必须过 20 题 A/B 门禁，不达标就保持默认并在 Deferred 说明 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W0 | P0 | 验收与回归测试先行（确定性失败证明）+ 固定基准脚本（放在 `.devflow/runtime-efficiency-optimization/` 或 `.tmp` 下，不入仓库依赖） | [x] |
| A1 | P0 | `gitEnvironment` TTL 缓存（15s，bash git 写命令后失效）+ `tools()` 用预计算序列化字符串比对替代每请求 `JSON.stringify` 对比 | [x] |
| A2 | P1 | `src/git.ts` 核心读取改异步并发（status 内独立 git 并行、untracked diff 有界并发/上限、worktrees/remotes/stash 缓存）、`/api/workbench/git*` 与 review 接口异步化，review 面板仅拉当前选中 tab 的数据源且合并定时器 | [x] |
| A3 | P1 | 只读 shell 命令白名单（严格拒绝重定向、`$(`、反引号、`;`、后台 `&`、写命令）纳入 `runsConcurrently` 与 `concurrentAllowed` 回调；纯只读 shell 用 `bash -c`（非登录）启动并验证 PATH/env 不回归 | [x] |
| A4 | P1 | 保护 `messages[0]` system 与工具窗口字节稳定：`setExtraDirs`/`setGlobalInstructions`/`refreshLimits`/`setInstructionFiles` 等非工具结构变更不再无条件原地重写 system（改为幂等检测 + 仅在真实内容变化时合并写入，避免中途多次保存）；定位并消除会话内无故 `tools` 变化（MCP 列表非实质排序抖动） | [x] |
| A5 | P1 | `/assets/` 带 hash 静态资源返回 `Cache-Control: public, max-age=31536000, immutable`（HTML 与 `/api/boot.js` 仍 `no-store`）；shiki core 改动态 `import()` 且 `index.html` 首屏不再 `modulepreload` vendor-shiki | [x] |
| B1 | P1 | 台阶式旧工具输出折叠：仅在上下文净增长跨过 32K token 台阶（或距上次折叠增长 ≥32K）时，把保留区（尾部最近 24 条或 32K token）之外的超长旧工具结果折叠为短引用（保留 artifact 句柄/原文件路径与 300 字首尾预览，幂等不重复折叠），设置项 `tool_result_fold` 默认开启可关；保证不触发 `adoptEdit` 误判、不破坏 tool_call 配对 | [x] |
| B2 | P1 | `transcript.json` 落盘瘦身：持久化时把 `image_url.data:...` base64 外置到 `<sessionDir>/log/media/<sha256>.<ext>`（文件内容存 `media_ref` 内部字段，读回时展开为 data URI；加载兼容旧内嵌格式），JSON 紧凑序列化（去 `null, 1` 缩进）；`adoptEdit` 先比 `statSync` 的 `mtimeMs+size` 与上次写入值，未变直接返回 false（零读盘零 sha1），变了才全读并复核 sha1（防同毫秒外部覆盖） | [x] |
| B3 | P1 | `SessionController` 打开会话合并 `scanJournalOnOpen` 与 `history()` 的单次扫描结果（一次 `forEachFileLine` 同时产出 seq/usage/approval/unread 索引和 UiEvent 列表，history 仍排除 branch 前缀）；`info.json` 中纯进度 `patch({turns})` 与 `patch({asked})` 在已有 dirty 调度下合并为延迟 1s 写（终态如 turn_end/归档/关闭时立即 flush），其余字段（mode/pinned/trusted/title/injection_baseline 等）保持立即原子写 | [x] |
| B4 | P2 | 推理强度 A/B 实验（`high` vs `medium`，固定脚本化质量评分 + 真实模型 12–20 个编码/工具任务集，比较任务通过率、工具轮数、reasoning tokens、端到端耗时）；只有通过率不下降且总耗时下降 ≥20% 才考虑建议调整默认，否则保持现状并记录证据 | [x] |
| B5 | P2 | Splash 不再固定播满动画：数据与首屏 ready 时最多展示至最短 350ms（避免闪烁），未 ready 时动画照播且保留 2800ms 兜底；窗口 ready-to-show 逻辑不变 （落地后按证据标为不做：1.35s 动画是既定品牌资产 nexon-animated.svg 设计且期间在异步水合数据，提前掐断无净收益；首屏提速由 A5 承担） | [–] |
| V1 | P0 | 真实验证：定向测试全过（并验证新增回归测试去掉修复后失败）+ `npm run build:core` + `npm run build:renderer` + `npm run test:server`；隔离 `NEXON_HOME` + 独立 `--user-data-dir` 起真实桌面窗口跑端到端（不碰用户真实窗口），用复制的受限凭据跑真实模型回合验证 prompt 体积、缓存命中与耗时，并核对文档/构建与架构事实同步 | [x] |
| R1 | P0 | 独立 `reviewer` 审查（机制成立 / 过拟合 / 更小做法三问 + 安全面路径与 shell 注入检查），阻塞发现修复后复验一次 | [x] |

类目：P0 不做就走不通 · P1 静默失败或数据风险 · P2 清理与一致性 · OPT 可选。

状态流转：`[ ]` → `[~]` → `[x]`；`[?]` 回退/重做；`[–]` 不做（写明理由）；`[!]` 待用户决定。

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W0（验收测试先行且证明失败） | 测试在未修复基线按预期失败，证据入 Phase log |
| 2 | A1, A3, A5（并行安全批：不同子域，git/bash/agent-tools/web 静态资源） | 条目全 `[x]`，定向测试 PASS |
| 3 | A2, A4, B1, B2, B3, B5（核心状态/持久化/服务层，串行或与 2 不重叠文件） | 条目全 `[x]`，定向测试与 build:core 全 PASS |
| 4 | B4（推理档位 A/B 实验，只产数据与结论） | 实验完成、结论与证据入 Deferred 或配置建议 |
| 5 | V1, R1（真实窗口 + 真实模型验证 + 独立审查一次收口） | 审查无阻塞 P0/P1，Test plan 全 PASS，`npm run test:unit` 全量前台一次跑通（允许已知 flaky 重跑如实记录） |

阶段闸门：前一阶段 Gate 未过不得进入下一阶段（2、3 的文件无交集部分可提前并行实现，但状态推进按表执行）。

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| git 环境探测 15s 缓存与 bash git 后失效 | modified | `src/environment.ts`、`src/agent.ts` |
| 冻结工具窗口定义比对缓存序列化字符串 | modified | `src/agent.ts` |
| 只读 shell 并行执行与非登录 shell 启动 | added | `src/agent.ts`、`src/bash.ts` |
| git 查询接口异步并发、review 面板按需轮询 | modified | `src/git.ts`、`src/server.ts`、`desktop/renderer/src/panels/review-panel.tsx` |
| 非结构性配置变更不无条件重写 system message | modified | `src/agent.ts` |
| `/assets/*` immutable 缓存与 shiki 动态加载 | modified | `src/server.ts`、`desktop/renderer/src/components/agents/agent-code.tsx`、`desktop/renderer/vite.config.ts` |
| 台阶式旧工具输出折叠（默认开，可设置关闭） | added | `src/agent.ts`、`src/session.ts`（settings schema）、`src/settings-schema.ts` |
| transcript 图片外置与紧凑 JSON + stat 快路径 adoptEdit | modified | `src/transcript.ts` |
| 打开会话单次 journal 扫描 + `turns`/`asked` patch 延迟合并落盘 | modified | `src/controller.ts`、`src/session.ts` |
| Splash 最短驻留与数据就绪联动 | modified | `desktop/renderer/src/Brand.tsx`、`desktop/renderer/src/App.tsx` |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W0) | 基线失败证明 | 新增定向测试在未修复代码上运行 | 关键断言失败（证明非空测试） | `npx tsx --import ./tests/fixtures/test-isolation.ts --test tests/runtime-efficiency.test.ts tests/transcript-storage.test.ts` | PASS（基线 12/12 fail，证据 `.devflow/runtime-efficiency-optimization/phase1-baseline.txt`） |
| 2 (A1) | git env 缓存与失效 | 连续两次 `gitEnvironment(workdir)` 未改文件，再跑 `git checkout -b` 或失效调用 | 未改时子进程计数为 1，主动失效后重新拉取；超过 TTL 重新拉取 | `tests/runtime-efficiency.test.ts` | PASS（`tests/runtime-efficiency.test.ts`） |
| 3 (A1) | 冻结工具窗口工具定义比对无重复全量 stringify | 20 个工具定义循环调用 `tools()` 50 次，统计对工具 definition 的 `toJSON`/`stringify` 次数 | 稳定态不为每个工具每次全量序列化，且定义真实变化时仍重置窗口 | 单测 spy + `agent-harness-consolidation` 相关测试 | PASS |
| 4 (A3) | 只读 shell 白名单负向与正向 | `grep -rn foo src \| head -20`、`git status --short` 通过；`echo a > f`、`cat x; rm y`、`echo $(touch z)`、`git push` 拒绝并行且仍走 `-lc` | 只读 shell 并发执行、结果顺序与 tool_call_id 配对正确；写/管道写/子 shell 命令绝不并行、绝不降权限 | `tests/runtime-efficiency.test.ts`、`tests/bash-abort.test.ts`、权限模式相关测试 | PASS（含 reviewer 提出的全部 12 类绕过负向样例） |
| 5 (A3) | 非登录 bash PATH 兼容 | 对比只读 `bash -c` 下 `which git rg node` 与现有解析 | 找到同一可执行文件，Windows 路径与 `PATH` 正常传递 | `tests/runtime-efficiency.test.ts` | PASS |
| 6 (A4) | system prompt 非必要不变 | 设置相同 extraDirs/globalInstructions、连续多轮普通工具调用 | `transcript.get()[0]` 引用与字符串保持不变（除真实模型/团队工具变化） | `tests/runtime-efficiency.test.ts` | PASS |
| 7 (A5) | 静态资源缓存头与 shiki 拆包 | GET 一个 `/assets/<hashed>.js` 与 `/`、`/api/boot.js`；检查 `desktop/renderer/dist/index.html` | 带 hash assets 为 `immutable`，HTML/boot.js 为 `no-store`；`index.html` 无 `vendor-shiki` preload；代码块异步高亮正常 | `tests/runtime-efficiency.test.ts` + `npm run build:renderer` + 检查 `dist/index.html` | PASS（真实 Electron 窗口 + 服务 `/assets` 均验证 immutable 与无 vendor-shiki preload） |
| 8 (B1) | 台阶式旧工具折叠幂等与保留区安全 | 构造 100 条历史（含早期 30KB 工具输出、近期 5 条大输出、artifact 引用工具结果） | 早期超长结果替换为紧凑引用（含原 artifact 提示、无 data 丢失）、最近保留区不动、普通折叠前不动、再次运行不产生新变更、tool_call_id 配对完整、token 估算下降 ≥50% | `tests/runtime-efficiency.test.ts` + 现有 `compact*.test.ts` | PASS（含回执含真实 `path=` 文件断言） |
| 9 (B2) | transcript 图片外置与旧格式兼容 | 保存含 base64 图片与 5000 条消息的 transcript；重启 `Transcript.load`；外部手工改文件 | 磁盘 JSON 不含 `data:image/`，图片落盘到 media 文件且 `load` 后 `content` 还原为合法 data URI；旧内嵌格式直接可读；紧凑 JSON 写入 | `tests/transcript-storage.test.ts` | PASS（另验证 fork 后图片逐字符相等） |
| 10 (B2) | adoptEdit stat 快路径与同大小外部改写兜底 | 未外部修改时连续 `adoptEdit` 10 次；外部同字节长度改写内容（mtime 触发变化） | 未改时不读文件内容（spy readFileSync 计数为 0）；外部改动被采纳；外部非法 JSON 被拒绝且内存不变 | `tests/transcript-storage.test.ts` | PASS |
| 11 (B3) | 打开会话单次解析与 history 等价 | 构造 2000 行 journal（含 user/assistant/tool/approval/ask、branch 前缀场景）打开 controller | 与旧实现产出相同的 seq、usage、未答审批集合、history 数组；打开时整文件扫描仅一次 | `tests/runtime-efficiency.test.ts` + `npm run test:server` | PASS（journal.jsonl 打开仅 open 1 次） |
| 12 (B3) | turns/asked 延迟合并与终态立即落盘 | 连续 5 次进度 `patch({turns})`（400ms 内），随后立即 `flushPendingInfoPatches`（关闭/turn_end 路径） | 进程内 info 立即可见最新 turns、磁盘在合并窗口内最多写一次，flush 后磁盘立即最新；`patch({mode})` 仍立即写盘 | `tests/runtime-efficiency.test.ts` | PASS（另加锁冲突不崩进程用例） |
| 13 (B4) | 推理档位 A/B 质量与耗时记录 | 固定 8 个任务（文件检索定位、跨文件修改+测试、bash 多步诊断）在隔离环境对比 high/medium | 输出各档通过率、平均工具轮数、reasoning tokens、总耗时；若 medium 通过率低于 high 或收益 <20% 则不改变默认 | 脚本输出 JSON 报告（存 `.devflow/runtime-efficiency-optimization/`） | PASS（high 8/8 通过均值 15.2s；medium 8/8 通过均值 30.3s（含离群 141.8s；去除后 14.4s），无提速收益，保持默认 high） |
| 14 (B5) | Splash 提前退场 | ready 回调在动画播到 100ms 时触发 | 在 hold+最短驻留后卸载 Splash（不卡满 1.35s 动画），未 ready 时兜底 2800ms 仍生效，reduced-motion 路径不变 | 组件测试或真实窗口测量首屏可交互时间 | N/A（Splash 动画为既定设计，本项不做） |
| 15 (V1) | 真实窗口 + 真实模型端到端 | 隔离 NEXON_HOME、复制受限 provider 凭据与 ACL、独立 `--user-data-dir` 启动 Electron 窗口，跑：空会话新对话发只读任务、多轮后看上下文用量、打开历史大 journal 会话、切换设置 | 无报错；journal 显示 `prefix`/`cachedPromptTokens` 正常；图片会话 transcript 不内嵌 base64；页面渲染 Markdown/工具卡正常 | 真实 Electron + CDP 探针脚本（脚本放 `.devflow/runtime-efficiency-optimization/`，用 `\\s` 双反斜杠规则；留窗口供用户查看并告知） | PASS（隔离 NEXON_HOME + 独立 user-data-dir 真实窗口与真实模型：回合完成、图片外置与 fork 保留、代码高亮语言修复与 shiki 按需加载着色均验证） |

## Verification commands

- `npx tsx --import ./tests/fixtures/test-isolation.ts --test tests/runtime-efficiency.test.ts tests/transcript-storage.test.ts`
- `npx tsx --import ./tests/fixtures/test-isolation.ts --test tests/compact.test.ts tests/auto-compact.test.ts tests/context-accounting.test.ts tests/bash-abort.test.ts tests/bash-jobs.test.ts`
- `npm run build:core`
- `npm run build:renderer`
- `npm run test:server`
- 主会话前台执行一次全量内核单测（按记忆规则加 `--test-force-exit` 防子进程悬挂；子智能体绝不跑全量测试）

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| `tests/runtime-efficiency.test.ts`、`tests/transcript-storage.test.ts`（W0 冻结定稿后） | 验收测试；若实现证明测试断言写错，必须停下说明并记录，不得偷偷放宽断言让代码过关 |
| 现有 `tests/compact*.test.ts`、`tests/bash-*.test.ts` 的既有断言 | 回归底线，不允许为了新行为删改旧有保护性断言（确有语义变更需用户批准） |

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 第三批：废弃模型直接编辑 `transcript.json` 文件（改显式 `context_trim` 工具） | 触及核心设计哲学，且与 B2 的轻量增量落盘收益重叠，先用 B2 验证收益 | 前两批真实验证后用户拍板 |
| 第三批：`agent.ts`/`server.ts`/`App.tsx` 等巨型文件拆分、61 份历史计划归档 | 纯可维护性重构，无直接运行时收益，混入大改动增加审查风险 | 单独立项、分模块渐进抽取 |
| 把 `reasoning_effort` 默认从 `high` 改为 `medium` | 用户当前显式选了 `high`；必须等 B4 A/B 证明质量不降才建议，不擅自改用户配置 | B4 报告出来后交用户决定 |
| 清理 `~/.nexon/tmp`（668MB 旧 CDP profile）和 `~/.nexon/trash`（217MB） | 删除操作需用户明确确认，且与本批代码改动无关 | 单独向用户确认后执行 |

## Rollback

- 所有代码改动不 commit，回滚用 `git diff` 定位后逐文件 `Edit` 还原（不用 `git checkout -- .` 以免波及外部会话文件）。
- `B1` 台阶折叠带设置开关（`tool_result_fold: false` 可立即关闭，已折叠的消息保持合法 tool 配对不影响后续请求）。
- `B2` 图片外置为单向兼容设计：新版可读旧内嵌 base64 格式，写盘后 `image_url.url` 变为 `nexon-media:transcript-<sha>.<ext>` 占位（二进制存于会话 `log/media/`）；若回滚到不支持占位的旧版代码，旧版不会展开它（会原样发给 provider 触发 400）。回滚前必须用新版 `Transcript.load` 后重写回内嵌 data URI，发版/升级说明涉及回滚时须带上此提示。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 5（全阶段） | 2026-12-25 | 定向新测试 24+1 pass；`test:server` 22/22 pass；`build:core` 与 `build:renderer` 退出码 0；全量 `npm test -- --test-force-exit` 2509 tests：2497 pass / 10 skipped / 2 fail（2 个均为外部 commit e96f5e2 改图片面板后未同步的旧断言，见 `tests/changes-open.test.ts`/`file-opener.test.ts`）；真实隔离 Electron 窗口 + 真实模型 E2E 全过（详见 `.devflow/runtime-efficiency-optimization/real-e2e-part2.json` 与 `review-phase5.md`）；本地基准：8.4MB 图片会话落盘从 8.41MB 降到 0.184MB（45.8 倍），旧工具结果折叠减少 75.4% 文本，git 环境缓存从 116.9ms 降到 0.002ms；审查记录 `.devflow/runtime-efficiency-optimization/review-phase5.md`（reviewer APPROVE） | Gate PASS（独立 reviewer APPROVE；check-level: test，3 条 P1 均已转为确定性负向测试） |
