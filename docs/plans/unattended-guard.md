# 计划：无人值守运行的授权门（CLI 一次性任务 + `.nexon` 指纹）

- Status: draft
- Plan date: 2026-12-05
- Risk: high（认证与授权、命令执行）

## Goal / Why
`nexon "任务"` 这条一次性 CLI 路径今天**没有任何授权**：它直接 `new Agent(...)`，不设 gate、不接 hooks（`src/agent.ts:209`、`src/agent.ts:265` 的默认值），所以模型可以在任意目录执行任意命令。定时任务那条路已有 `isTrusted` + `unattendedVerdict`（`src/scheduler.ts:580`、`src/scheduler.ts:368`），交互式 TUI 与桌面会话也各有 gate（`src/tui.ts:281`、`src/controller.ts:207`）——只有一次性 CLI 是裸的。

同时，无人值守运行保护自身守卫（项目 `.nexon/`）只靠「命令文本里出现 `.nexon`」判断，`find . -name hooks.json -delete`、`git clean -fdx`、`printf … | tar -x` 这类不提 `.nexon` 的命令可以绕过。

目标：一次性 CLI 与定时任务共用同一套门——**目录信任门 + 无人值守策略**，并把 `.nexon` 保护从「看命令文本」换成「运行前记录指纹、每次执行 hook 前校验」。

## Scope
- Must-have:
  - 一次性 CLI 在未信任目录拒绝运行；`--trust` 或 TTY 交互确认后放行；放行后按无人值守策略执行（`scheduled_mode`，默认 autonomous）。
  - 无人值守运行开始时递归记录项目 `.nexon/` 指纹；每次执行 hook 前重新比对；被改 / 被删 / 新增即终止整次运行并记录原因。
  - 定时任务与一次性 CLI 复用同一份实现（`src/unattended.ts`），行为不倒退。
- Out of scope:
  - 一次性 CLI 的交互式审批（`--mode`、审批卡）；用户已选「无人值守策略」而非完整权限门。
  - MCP / skills / commands 在一次性 CLI 里的接线（今天也没有）。
  - 桌面会话与 TUI 的 pin（有人在屏幕前，不属无人值守）。
  - 保护 `.nexon` 之外的 hook 脚本（见 Deferred）。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 只给 CLI 加 `unattendedVerdict`，不动 `.nexon` 规则 | 文本规则已知可绕；用户已拍板根治 |
| pin 只覆盖 `hooks.json` | hook 命令调用的脚本同样在 `.nexon/` 下，只 pin 配置等于没 pin |
| 用 mtime+size 判等（省掉哈希） | `touch -d` / `cp -p` / 写回原 mtime 可伪造；用户已选 sha256 |
| mtime 参与判等 | 良性 `touch` 会误判整次运行；mtime 只作诊断 |
| 跟随符号链接遍历 | 链接目标在树外，其内容变化 pin 看不到；改为树内出现符号链接即拒绝运行 |
| 篡改后只拒绝当次 hook、继续跑 | 守卫已被换掉，后续工具调用不再受原 hook 约束；必须终止整次运行 |
| pin 结果落盘复用 | 跨运行复用等于给攻击者一次改写窗口；每次运行重新记录 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|---|---|---|
| W1 | P0 | `src/unattended.ts`：`pinNexonDir(cwd)` / `verifyNexonDir(cwd, pin)`（lstat 遍历、不跟随链接、条目与字节上限、sha256、Windows 路径大小写折叠）、`unattendedHooks({ cwd, home, specs, pin, onTamper })`（冻结 specs、每次 `runHooks` 前校验、篡改则不执行 hook 并回调）、`resolveUnattendedTrust({ cwd, home, trust, confirm })`（scratch / 已信任 / `--trust` / TTY 确认 / 拒绝） | [~] |
| W2 | P0 | `src/scheduler.ts` 的 `runWithAgent` 改用 W1：开始时 pin（失败则不启动并写入 lastError）、hooks 走 `unattendedHooks`、篡改则 `agent.interrupt()` + gate 全拒 + 结束后抛出可读原因（`trigger` 已把它记成 lastError） | [~] |
| W3 | P0 | `src/cli.ts` 的 `runTask`：先算**生效 workdir**（`{...loadConfig(cfgPath), ...override}` 的 workdir，与 `Agent` 一致）再过信任门；拒绝时 exit 3、不创建会话目录；放行后 `setGate(unattendedVerdict)` + `unattendedHooks`；`usage()` 补 `--trust`、退出码与「无人值守运行期间 `.nexon` 只读」 | [~] |
| W4 | P1 | 测试：`tests/unattended-pin.test.ts`（pin/verify 全分支 + hooks 包装）与一次性 CLI 的拒绝 / `--trust` 用例（`npx tsx src/cli.ts`，不联网） | [~] |
| W5 | P2 | `README.md` / `docs/` 中「一次性任务」与定时任务的授权说明同步 | [~] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1–W5 | 条目全 `[x]`；Test plan 全 PASS；`reviewer` + `guard` 独立审查无阻塞发现（记录落 `.devflow/unattended-guard/`） |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 一次性 CLI 在未信任目录拒绝运行（exit 3） | added | `src/cli.ts:166` |
| 一次性 CLI 放行后按 `scheduled_mode` 的无人值守策略审批命令 | added | `src/cli.ts:166` |
| 一次性 CLI 执行用户/项目 hook（冻结 specs） | added | `src/cli.ts:166` |
| 无人值守运行开始时记录 `.nexon` 指纹、每次执行 hook 前校验、篡改即终止 | added | `src/unattended.ts`、`src/scheduler.ts:317` |
| 定时任务的 hook 调用改为经 pin 校验 | modified | `src/scheduler.ts:355` |
| `unattendedVerdict` 的 `.nexon` 文本规则 | 不变（保留作纵深防御） | `src/scheduler.ts:297` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 树未变 | pin 后不改任何文件 | verify ok | `npx tsx --test tests/unattended-pin.test.ts` | PASS（定向 60/60，主会话复跑 `npx tsx --test tests/unattended-pin.test.ts tests/scheduler-core.test.ts tests/modes.test.ts tests/cli-extras.test.ts tests/session-title.test.ts`） |
| 2 (W1) | 内容被改 | 改写 `.nexon/hooks.json` 一个字节 | verify 报 changed | 同上 | PASS（定向 60/60，主会话复跑 `npx tsx --test tests/unattended-pin.test.ts tests/scheduler-core.test.ts tests/modes.test.ts tests/cli-extras.test.ts tests/session-title.test.ts`） |
| 3 (W1) | 被删 / 新增 / 整体删除后重建 | 删文件、加文件、删整个 `.nexon` | 分别报 removed / added / 篡改 | 同上 | PASS（定向 60/60，主会话复跑 `npx tsx --test tests/unattended-pin.test.ts tests/scheduler-core.test.ts tests/modes.test.ts tests/cli-extras.test.ts tests/session-title.test.ts`） |
| 4 (W1) | 运行前不存在、运行中创建 | pin 时无 `.nexon`，之后创建 | verify 报篡改 | 同上 | PASS（定向 60/60，主会话复跑 `npx tsx --test tests/unattended-pin.test.ts tests/scheduler-core.test.ts tests/modes.test.ts tests/cli-extras.test.ts tests/session-title.test.ts`） |
| 5 (W1) | 只改 mtime | `fs.utimesSync` 不改内容 | verify ok（不误判） | 同上 | PASS（定向 60/60，主会话复跑 `npx tsx --test tests/unattended-pin.test.ts tests/scheduler-core.test.ts tests/modes.test.ts tests/cli-extras.test.ts tests/session-title.test.ts`） |
| 6 (W1) | 树内有符号链接 / `.nexon` 本身是链接 | 建 symlink | pin 抛错、运行不启动 | 同上 | PASS（定向 60/60，主会话复跑 `npx tsx --test tests/unattended-pin.test.ts tests/scheduler-core.test.ts tests/modes.test.ts tests/cli-extras.test.ts tests/session-title.test.ts`） |
| 7 (W1) | 超上限 | 条目数或字节数超限 | pin 抛错、运行不启动 | 同上 | PASS（定向 60/60，主会话复跑 `npx tsx --test tests/unattended-pin.test.ts tests/scheduler-core.test.ts tests/modes.test.ts tests/cli-extras.test.ts tests/session-title.test.ts`） |
| 8 (W1) | hooks 包装 | pin 失效后调用 `unattendedHooks().preTool` | 不调用 `runHooks`、回调 `onTamper`、返回 blocked | 同上 | PASS（定向 60/60，主会话复跑 `npx tsx --test tests/unattended-pin.test.ts tests/scheduler-core.test.ts tests/modes.test.ts tests/cli-extras.test.ts tests/session-title.test.ts`） |
| 9 (W2) | 定时任务篡改 | 冻结 specs + pin，跑到一半改 `.nexon` | 运行终止、lastError 写明原因、后续命令全拒 | `npx tsx --test tests/scheduler-core.test.ts` | PASS（定向 60/60，主会话复跑 `npx tsx --test tests/unattended-pin.test.ts tests/scheduler-core.test.ts tests/modes.test.ts tests/cli-extras.test.ts tests/session-title.test.ts`） |
| 10 (W3) | 一次性 CLI 未信任 | 未信任目录、无 TTY、无 `--trust` | exit 3、stderr 说明、不创建 `.nexon-session` | `npx tsx --test tests/unattended-pin.test.ts`（或 CLI 用例） | PASS（定向 60/60，主会话复跑 `npx tsx --test tests/unattended-pin.test.ts tests/scheduler-core.test.ts tests/modes.test.ts tests/cli-extras.test.ts tests/session-title.test.ts`） |
| 11 (W3) | `--trust` 放行 | 同上 + `--trust` | `trusted.json` 写入该目录、退出码不是 3 | 同上 | PASS（定向 60/60，主会话复跑 `npx tsx --test tests/unattended-pin.test.ts tests/scheduler-core.test.ts tests/modes.test.ts tests/cli-extras.test.ts tests/session-title.test.ts`） |
| 12 (W3) | 生效 workdir | `--config` 里 `workdir` 指向别处 | 信任门按 config 的 workdir 判定，不是 `process.cwd()` | 同上 | PASS（定向 60/60，主会话复跑 `npx tsx --test tests/unattended-pin.test.ts tests/scheduler-core.test.ts tests/modes.test.ts tests/cli-extras.test.ts tests/session-title.test.ts`） |
| 13 (W3) | 放行后策略 | 已信任目录跑一次性任务 | 写文件的命令被无人值守策略拒绝 | 同上 | PASS（定向 60/60，主会话复跑 `npx tsx --test tests/unattended-pin.test.ts tests/scheduler-core.test.ts tests/modes.test.ts tests/cli-extras.test.ts tests/session-title.test.ts`） |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `npx tsx --test tests/unattended-pin.test.ts tests/scheduler-core.test.ts tests/modes.test.ts tests/cli-extras.test.ts`
- `npm test`（已知：`tests/integration.test.ts` 在本机缺 `D:\root\.hermes\config.yaml` 而失败，属既有问题）
- `npm run build`

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| `.nexon` 之外的 hook 脚本（含 `~/.nexon` 用户级脚本）不参与 pin | 用户拍板范围是项目 `.nexon/`；命令字符串已冻结，剩余面是脚本内容 | 出现真实项目把 hook 脚本放在 `.nexon` 之外时：把 pin 扩到 specs 里出现的脚本路径 |
| 一次性 CLI 的 `--mode` 覆盖 | 用户选的是「无人值守策略」，不是完整权限门 | 用户要在一次性任务里用 confirm/plan 时 |
| 树内符号链接一律拒绝，可能挡住把 `.nexon/skills` 链到共享目录的仓库 | fail-closed 比漏检好；白名单需要产品决策 | 出现真实被挡的仓库时：加显式允许清单 |
| 桌面会话 / TUI 不做 pin | 有人在屏幕前，且可审批 | 无 |

## Rollback
- 删 `src/unattended.ts`，还原 `src/scheduler.ts` 的 `runWithAgent` 与 `src/cli.ts` 的 `runTask` 两处调用点即可；`unattendedVerdict` 的文本规则始终保留，回滚不会让 `.nexon` 保护归零。
- 已知坑：`tests/integration.test.ts` 在本机必然失败（模块加载阶段读 `D:\root\.hermes\config.yaml`），与本计划无关。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 实现 + 复跑 | 2026-12-05 | `backend` 子智能体实现 W1–W5；主会话抽查：`src/unattended.ts` 逐条对照规格（只 lstat、符号链接即拒、2000 条目 / 4 MiB 单文件 / 16 MiB 总量、sha256 判等、mtime 仅诊断、每次 hook 前校验、篡改只回调一次并阻断）；`src/cli.ts` 与 `src/scheduler.ts` 接线核对（先 pin 再 `listHooks`；篡改 → `interrupt()` + gate 全拒 + 抛错记 `lastError`）。`npx tsc -p tsconfig.json --noEmit` exit 0；定向 60/60；全量 402 项 399 通过 / 2 跳过 / 1 失败（既有 `tests/integration.test.ts`）；`npm run build` exit 0 | 已改未审：等统一独立审查（`reviewer` + `guard`）后转 `[x]` |
| 偏差（已接受） | 2026-12-05 | CLI 的 hook 信任来源用 `trusted: trust.trusted`，scratch 目录过滤掉 project-scope specs（scratch 里的 `.nexon/` 可能由上一轮模型写入，`tests/trust-scratch.test.ts` 已确立该不变量） | 采纳；trusted 目录与 `--trust` 路径行为不变 |
| 独立审查 round 6 | 2026-12-05 | `guard`：NEEDS WORK，**1 × P1**——篡改只终止本次运行，篡改留在磁盘上，下一次运行把被改的树当新基线并以 `trusted:true` 执行模型植入的 hook（已实测复现：`find … -exec cp evil.json {}/hooks.json ';'` 在 autonomous 下 allow，postTool 才发现；重新 pin 后 `preTool` 返回 `{"blocked":false}` 且 hook 真的跑了）；4 × P2（信任按路径字符串匹配，换 junction 仍受信；`NEXON_HOME` 落在 workdir 内时模型可改写 `trusted.json` / `hooks.json` / `settings.json`；CLI session 目录相对进程 cwd；pin 的 `lstat`→按路径读 TOCTOU）；P3（`--trust` 早于 pin、`verifyNexonDir` 忽略 `pin.root`、CLI stderr 未剥离控制字符、标题未剥离 C0/C1/bidi）。`reviewer`：T9 / T13 两条测试缺口、pin 失败退出码与 `usage()` 不一致、`$skill` 标题前缀 | 后端修复中（`backend`）：篡改即撤销信任 / 隔离 + 停用命中的定时任务 + 补「第二次运行必须拒绝」的测试；信任存 / 比 `realpath` 并提供撤销入口；home 在 workdir 内拒绝（exit 3）；session 目录相对生效 workdir；`O_NOFOLLOW` + `fstat` + 有界读 |
| 独立审查 round 7 | 2026-12-05 | `reviewer`：无阻塞（2 × P2：篡改写失败路径 fail-open、定时任务缺 home 重叠检查；若干 P3）；`guard`：NEEDS WORK，**1 × P1**（篡改写失败时隔离记录完全丢失）+ 4 × P2（`trusted.json` / `quarantine.json` 固定 `.tmp` 且无锁，实测 20 轮丢 19 轮；隔离表读失败被当成空表；定时任务缺 `NEXON_HOME` 重叠检查；`web.json` 先写 token 再收紧 ACL）+ P3（`\\?\` / 8.3 写法、junction 绕过 `homeInsideWorkdir`、scratch 反向包含、`oneLine`、pin 键大小写折叠、`totalBytes` 重复计） | 交 `backend`（round 8） |
| round 8 修复 + 验证 | 2026-12-05 | `backend` 交回全部 P1 / P2 / P3（明细见 `desktop-chrome-and-parity.md` 的「round 8 后端回报后的验证」一行）；主会话抽查 `recordTamper` 的两次独立写入、CLI 退出码 3 / 4、scheduler 的 `ScheduleTamperError`，并追加 `isQuarantined` 的原样路径比对（巡检抓到的漏判）。新增测试：`tests/trust-guard-round7.test.ts`（11 项 10 通过 1 跳过）、`tests/session-concurrency.test.ts`、`tests/web-record.test.ts`。核心 `npx tsc -p tsconfig.json --noEmit` exit 0；全量 442 项 438 通过 / 3 跳过 / 1 失败（既有 `tests/integration.test.ts`）；`npm run build` exit 0 | 已验证：等 round 8 复审（`reviewer` + `guard`）后转 `[x]` |
| 独立审查 round 8 | 2026-12-05 | `reviewer`：APPROVE_WITH_COMMENTS——round 7 的 4 × P2 机制上闭合（真并发探针 48/48 无丢失）；P2：`recordTamper` 的兜底删除不持锁，可被持锁写者回滚并谎报成功（已复现）、`SessionStore.patch` 读在锁外（跨进程丢更新，8/8 轮复现）、并发测试实际串行、大小写用例在 POSIX 必败。`guard`：APPROVE_WITH_COMMENTS——round 7 的 P1 与 4 × P2 实测闭合；P2：无人值守策略只靠文本，`npm` / `cargo` 等会执行模型写进项目的脚本、子进程可间接改写 `NEXON_HOME`，本轮的 scratch 豁免又让工作目录落在 home 内（需产品裁决）；P3：锁的陈旧判定与同步阻塞、损坏的隔离表被静默清空、调度器落盘失败、POSIX 默认 umask。明细见 `.devflow/desktop-chrome-and-parity/review-round8.md` | 修复交 `backend`（round 9）；scratch 与 `NEXON_HOME` 的关系待用户裁决 |
| round 9 修复 + 验证 | 2026-12-05 | `backend`：兜底删除放进锁内（锁拿不到即 `failure`，CLI 退出码 4 / 调度器停用）；`SessionStore.patch` / `updateProjects` / `updateUiState` 的读移进锁；并发测试改 `spawn` + `Promise.all` 并断言 worker 重叠；大小写用例在非 win32 断言 pin 接受两个条目；损坏的隔离表先 rename 保留现场；`notifyTamper` 改用 `sameFolder`。主会话：兜底只在撤销信任失败时执行（隔离写失败但信任已撤销时，不再清空其它目录的信任）。新增测试：`trust-guard-round7` 的兜底锁失败、`.broken-` 保留、`sameFolder` 用例；`session-concurrency` 的 `patch` 跨进程用例。验证（跑出来的）：核心 tsc 0；定向 54 项 53 通过 / 1 跳过；全量 448 项 444 通过 / 3 跳过 / 1 既有失败；`npm run build` exit 0 | 等 round 9 复审后转 `[x]` |
| 独立审查 round 9 | 2026-12-05 | `reviewer`：APPROVE_WITH_COMMENTS——round 8 的 P2-1 至 P2-5 全部闭合并有运行证据（兜底在持锁者落盘之后才删除、`patch` 跨进程 8 轮丢更新 0）；兜底只在撤销信任失败时执行被判为正确；P3：`recordTamper` 最坏同步阻塞由 10 秒增到 15 秒。`guard`：APPROVE_WITH_COMMENTS——round 8 的 6 条处置逐条闭合；「原样路径」单向比对不改的理由被接受；P3：损坏的隔离表在信任写盘成功之前就被移走（信任写失败时全局「全部隔离」的保护已经消失）→ 已改为表损坏时先写信任、成功后才替换。明细见 `.devflow/desktop-chrome-and-parity/review-round9.md` | 等 round 10 确认后转 `[x]` |
