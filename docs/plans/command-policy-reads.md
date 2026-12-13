# 命令策略：重定向、只读的 git config、关键字后面的命令

- Status: active
- Plan date: 2026-12-13
- Risk: high

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
命令策略把一些只读命令判成了「修改工作文件夹之外的东西」而在任何模式下直接拒绝。用户截图（2026-12-12）：不绑项目的助手在自己的工作区里查看用户的仓库，`git -C <仓库> remote -v 2>&1`、`git -C <仓库> branch --show-current 2>&1`、`git config --list` 都被拒，拒绝语里还写着「文件夹之外仍可读取」。成功标准：这些读与不带重定向、不写 `git config` 时得到同样的判定；写到外面的每一种写法仍然被拒绝；关键字的后面不再藏得住大范围读取与未列入白名单的主机；安全审查结论「可提交」。

## Scope
- Must-have: 重定向不是参数（写在命令前后都一样）；丢弃输出不是写也不是离开文件夹，`<` 的输入目标同样处理；只打印的 `git config` 是读，没限定范围时算作离开文件夹的读；`{ …; }` 与控制关键字后面的命令按真正的命令判，按命令名判断的检查看的是它。
- Out of scope: 子 shell `( … )`；引号里的 `<` `>` 仍被目标扫描当成重定向；`cd` 到别的文件夹之后运行文本无法定位其写入位置的程序；`read` 工具拒绝绝对路径。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 只在 git 分支里把重定向从参数中滤掉 | `words()` 已经去掉了引号，分不清 `2>&1` 与 `'>x'`：带引号的 `>` 是分支名，滤掉就把「新建分支」误判成读 |
| 让目标扫描也看引号 | `bash -c 'echo x > "/外面/f"'` 的重定向在引号里，必须被找到；那条规则靠的正是对原文不看引号的扫描 |
| 改 `words()` 本身 | 它还有三个调用方只找 `NAME=value` 与子代理参数，不需要也不应该受重定向影响 |
| `nul` 只在 Windows 上当丢弃设备（安全审查第一轮的建议） | 工具的 shell 是 bash，Windows 上也是：本机实测 `echo hi > nul` 写出 3 字节的文件 `nul`，`> NUL`、`> sub/NUL.txt` 同样是文件。任何平台都不该把 `nul` 当设备 |
| 比较丢弃目标时小写化、把反斜杠换成分隔符 | bash 里反斜杠是转义：`\dev\null` 是名为 `devnull` 的文件；`/DEV/NULL` 不是设备 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 切词时把重定向连同目标一起去掉（`withoutRedirections`），只决定拿掉什么，其余仍交给 `words()`；写在命令前面的重定向不再被当成命令名 | [x] |
| W2 | P0 | 丢弃目标不再让命令成为「修改」或「离开文件夹」；丢弃目标只认 `/dev/null`、`/dev/stdout`、`/dev/stderr` 三个精确拼写（`nul` 是文件）；`<` 的输入目标同样处理 | [x] |
| W3 | P0 | `git config` 只打印的形式是读（`gitConfigRead`）：不认识的选项一律当写；没被限定在仓库、工作树或指定文件内的，或者显式写了 `--includes` 的，算作离开文件夹的读 | [x] |
| W4 | P0 | `{` 进关键字前缀，关键字与命令之间的环境赋值被跳过；`hostsInSegment`、`gitOutboundWithoutHost`、`isNetworkSegment`、`isBroadSegment` 看关键字后面的有效命令 | [x] |
| W5 | P1 | 测试：四条对抗用例、一条端到端；旧策略上全部失败；基线对比；全量 | [x] |
| W6 | P1 | 安全审查独立复核（写边界）：第一轮「不可提交」（P1 `nul`、P2 全局配置），修正后第二轮「可提交」，`--includes` 增量第三轮「可提交」 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1–W5 | 条目全 [x]，对应 Test plan 全 PASS |
| 2 | W6 | 安全审查结论「可提交」；有阻塞项则修复后回到阶段 1 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 带丢弃重定向的只读命令与不带时判定一致 | modified | `src/policy.ts` `withoutRedirections`、`commandWords`、`inspectCommand` |
| 写在命令前面的重定向不再藏住命令：`>/dev/null rm -rf <外面>` 由「问一下」变为拒绝 | modified | `src/policy.ts` `commandWords` |
| 丢弃目标只认三个精确拼写；`>nul` 是写文件 | modified | `src/policy.ts` `isDiscardTarget` |
| 只打印的 `git config` 是读：限定范围的直接允许，没限定的在非完全访问模式下问一下；修改它的每种形式在任何模式下仍是写 | modified | `src/policy.ts` `gitConfigRead` |
| `{ …; }` 与关键字后面的命令（中间可有环境赋值）按真正的命令判；大范围读取与网络白名单对它们生效 | modified | `src/policy.ts` `KEYWORD_PREFIX`、`effectiveCommand`、`segmentFacts` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1, W2) | 丢弃输出不改判定 | 12 条只读命令（另一个仓库的 `remote -v`、`branch --show-current`、`branch -a`、`branch -vv`、`status`、`log`、`rev-parse`；`cat`、`sort -u`、`uniq -c`、`ls`），各加 `2>&1`、`2>/dev/null`、`>/dev/null`、`&>/dev/null`，以及把 `2>/dev/null` 放在最前面 | 四种模式下与不带时完全一致；完全访问下都允许 | `tests/sandbox.test.ts` | PASS |
| 2 (W2) | 丢弃输出不是写，也不算离开文件夹 | `echo hi >/dev/null`、`echo hi 2>/dev/null`、`echo hi >/dev/null 2>&1`、`git status 2>/dev/null`；`cat notes.txt </dev/null` | 四种模式都允许（改前计划模式拒绝、确认模式询问） | `tests/sandbox.test.ts` | PASS |
| 3 (W1, W2) | 写法不被重定向藏住 | 32 条写到别的文件夹的命令：`remote add` / `set-url` / `remove`、新建 / 删除 / 改名分支、带引号与转义的操作符当名字、重定向在命令前面、`>` `>>` `&>` `&>>` `<>` `>\|`、`tee`、`cd <别处>` 之后的 `>nul`；另有文件夹内的写（含 `> nul`、`2>nul`、`> sub/../NUL`）、无法定位的程序、凭据读取、进程替换 | 四种模式都拒绝（sandbox，说明含「outside the working folder」）；文件夹内的写保持各模式自己的规则；程序仍然问（opaque）；凭据读取仍然拒；进程替换仍然问 | `tests/sandbox.test.ts` | PASS |
| 4 (W3) | `git config` 打印与修改 | 12 条限定范围（`--local`、`--worktree`、`-f`、`--file`、`--blob`，含带 `--no-includes` 的）；25 条没限定范围；4 条限定范围但显式 `--includes`；别的仓库里的 4 条；29 条修改（名字带值、`--add`、`--unset`、`--remove-section`、`--rename-section`、`-e`、`--comment`、不认识的选项、`--list` 后面带操作数、三个操作数） | 限定范围：四种模式允许；没限定的与显式 `--includes` 的：完全访问允许，其余三种模式恰好是「问一下（离开文件夹）」；修改：四种模式拒绝 | `tests/sandbox.test.ts` | PASS |
| 5 (W4) | 关键字与 `{` 后面的命令 | 21 对「裸命令 / 写在 `if … then`、`while … do`、`{ …; }`、`cd <别处> && { …; }` 里」，含读、带环境赋值的读、`printenv`、`git show`、`npm run`、`rm -rf /tmp/x`、`PATH=… git status`、`curl` | 每一对在四种模式下判定一致；大范围读取仍然问；写到外面仍然拒 | `tests/sandbox.test.ts` | PASS |
| 6 (W4) | 关键字过不了网络白名单 | 白名单设为一个主机；`curl`、`git push`、`git fetch` 写在关键字后面 | 未列出的主机仍然拒（network）；远端只在仓库配置里时仍然问（opaque） | `tests/sandbox.test.ts` | PASS |
| 7 (W5) | 端到端：原场景 | 隔离 home、临时仓库；脚本化模型在完全访问下调用 `git -C <别的仓库> remote -v 2>&1 \| head -4; …; git -C … config --list 2>&1 \| head -3` | 没有审批请求；`tool_end` 不是 denied；输出跑到最后一行。已提交的策略上这一条是 denied | `tests/modes.test.ts`；`git stash push -- src/policy.ts` 后重跑确认失败再恢复 | PASS |
| 8 (W5) | 新用例在旧策略上失败 | `git stash` 换回已提交的 `src/policy.ts` 跑五个新用例 | 5 条全部失败；恢复后全部通过 | 同上 | PASS |
| 9 (W5) | 审查提出的漏洞被用例守住 | 把有漏洞的丢弃规则（含 `nul`）临时改回去跑沙箱测试 | 正好在 `cd <别处> && echo x >nul`（计划模式：问一下 对 拒绝）上失败；恢复后通过 | 手工改回、跑、恢复 | PASS |
| 10 (W5) | 其余判定没有移动 | 改动前后对 47 条带重定向的命令在四种模式下记下判定并逐条比较 | 38 条不变；9 条变化且都是「丢弃输出后与不丢弃时一致」；写到外面的全部不变地拒绝 | `.devflow/tmp/policy-baseline.ts` | PASS |
| 11 (W5) | 全量测试 | 一次前台运行 | 0 失败 | `npm test`：1340 项、1334 通过、0 失败、6 跳过，退出码 0 | PASS |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `npx tsx --test tests/sandbox.test.ts tests/modes.test.ts tests/scheduler-hardening.test.ts tests/trust-guard-round7.test.ts`
- `npm test`
- `npm run build:core`（服务从 `dist/` 启动，改完要重建；正在运行的服务要重启才用上新策略）

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| `cd` 到别的文件夹之后运行文本无法定位其写入位置的程序（如 `gh api …`） | 仍被拒绝为「修改工作文件夹之外」，同一个程序不带 `cd` 时是问一下。规则是有意的（文件夹变更之后的相对写入落在外面），但拒绝语对这种情形不准 | 用户要求助手在别的仓库里直接运行这类程序时；需要先定「带 `cd` 的 opaque 该问还是该拒」 |
| 子 shell `( … )` | 与 `{ …; }` 同一类：括号没被当成操作符，`(curl …)` 被读成未知程序而询问，`cd <别处> && ( … )` 被拒。要在切词处把括号当操作符，改动比 `{` 大 | 用户遇到时 |
| 引号里的 `<` `>` 仍被目标扫描当成重定向 | `sed 's/>/X/' file` 被拒为写、`echo "a>b"` 在确认模式被问。目标扫描不看引号是有意的（引号里的脚本也可能真的写外面） | 能区分「引号里的是代码」与「引号里的是数据」时 |
| `echo x 2>\dev\null` 被拒为写在外面 | bash 里它是文件夹内的文件 `devnull`；`pathIsOutside` 把开头的反斜杠读成绝对路径。偏保守，改前也这样 | 与上一条一起看 |
| `$'…'` 里的转义引号 | `words()`/`segments()` 原有的读法：`\'` 被当作结束引号，后面的 `>` 被当成重定向；只会多拒或多问 | 重写引号读法时 |
| `git config` 的范围选项连用（`--global --local --list`） | 被判成限定范围而允许，但真实 git 报 `only one config file at a time` 退出，不产生读取（安全审查第二轮的 P3） | 让 `gitConfigRead` 对连用直接当修改时 |
| `read` 工具拒绝绝对路径 | 规则如此；模型随后改用 `cat` 读到了 | 模型反复撞上时考虑给一句更明确的提示 |

## Rollback
- 改动只在 `src/policy.ts` 一处；回滚后判定回到原来的样子（误拒回来，关键字后面的命令回到允许），没有数据格式变化。
- 测试文件里的新用例在回滚后会失败，回滚时一并撤掉。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| W1–W5 | 2026-12-13 | 用户：「为什么会出现这种情况？」→ 我读会话记录（只读）并用 `decide()` 复现 → 用户：「修」。`tests/sandbox.test.ts` 21 项、策略相关 9 个文件 100 项 0 失败；端到端在旧策略上 denied、新策略上跑完；全量 1340 项 0 失败 | 根因三处同源：重定向被留在参数里（`git remote -v 2>&1` 读成 `remote add`，命令前的重定向被读成命令名）；丢弃目标被当成写；`git config` 不分读写。查第三条被拒命令时又发现 `{ …; }` 被读成未知程序，以及按命令名判断的检查看不到关键字后面的命令（`if true; then printenv; fi` 直接允许；设了白名单时关键字后面的 `curl` 与 `git push` 绕过白名单）——一并修 |
| W6 第一轮 | 2026-12-13 | 安全审查：「不可提交」。P1：`nul` 与反斜杠归一化在去掉 `redirects.length` 兜底后成了写边界漏洞（`cd /tmp && echo x >nul` 在完全访问下无审批写到外面）；P2：`git config --list` 读全局与系统配置（可含令牌）却被判成文件夹内的读。另两条 P3：`<` 的输入目标没跟着过滤；`{ FOO=1 git status; }` 被判 opaque | 都成立，已修。P1 的修法比建议更严：本机实测工具的 shell（`bash -lc`）里 `> nul` 真的写出文件，所以 `nul` 在任何平台都不算设备，比较时也不小写化、不换反斜杠。P2：`gitConfigRead` 同时回答「是否只打印」与「是否被限定范围」，没限定的算离开文件夹的读。两条 P3 一并修。修正后全量 1340 项 0 失败，已交复核 |
| W6 第二轮 | 2026-12-13 | 安全审查：「可提交」，无 P0/P1。P2 残余：认为 `-f` / `--local` 默认跟随 `include`，能读到外面的文件——我用真实 git 实测：指定文件时默认不跟随，给了 `--includes` 才跟随。按实测加了规则：显式 `--includes` 不算限定范围（更严的方向）。全量 1340 项 0 失败；这一处增量已交第三轮确认 | P3（范围选项连用被允许但 git 会报错）记入 Deferred |
| W6 第三轮 | 2026-12-13 | 安全审查只看这一处增量：「可提交」（`--includes` 只按精确名记录，`--no-includes` 不受影响，只收紧不放松） | 阶段 2 的 Gate 通过；用户授权「审核完成没问题就可以提交」 |
