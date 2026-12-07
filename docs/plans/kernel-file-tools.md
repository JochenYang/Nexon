# 内核补五个文件工具（read / write / edit / grep / find）

- Status: review-done（两轮独立审查完成，审查意见已修；待最终复验与提交）
- Plan date: 2026-12-06
- Risk: medium（改内核的工具面、权限与审批、与快照和变更跟踪的衔接）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目。`[~]` 表示已改未审，`[x]` 表示已验证并通过审查。

## Goal / Why
用户 2026-12-06 问：内核现在只给模型 `bash`、`fetch`、`websearch` 三个工具，搜代码、读文件、改文件都靠 `bash`，要不要补专门的工具。读完本机一份参考实现的工具形态后，建议补五个；用户选了「加五个」，并选 `read` 支持图片。

理由：
- 现在没有安全的写文件方式：模型只能靠 `cat > 文件 <<EOF` 或 `sed -i`，引号与转义最容易出错，一条命令错一处就可能毁掉文件。
- 只读操作可以免审批：`read`/`grep`/`find` 不改任何东西，在「确认」模式下不必逐条问。
- 结果有界：`read` 有 offset/limit，`grep` 有 glob/context/limit 且遵守 `.gitignore`，不会把整棵目录树或几百 MB 灌进上下文。
- 不依赖 bash：没有 POSIX shell 的机器现在完全干不了活。
- 架构上便宜：内置工具已经和 MCP 工具走同一条通道（权限、钩子、审批、追踪）。

## Scope
- Must-have:
  - `read`（path / offset / limit；文本与图片；输出按行数与字节数截断）
  - `write`（path / content；用于新文件或整体重写）
  - `edit`（path + 一次可多处的精确文本替换；旧文本必须在文件里唯一出现，否则拒绝并说明）
  - `grep`（pattern / path / glob / ignoreCase / literal / context / limit；遵守 `.gitignore`）
  - `find`（glob / path / limit；遵守 `.gitignore`）
  - `bash` 保留；只读三个在任何模式下免审批，`write`/`edit` 走现有审批策略
  - 系统提示里每个工具一行说明加至多一条准则（例如「用 read 读文件，不要用 cat 或 sed」）
  - 写与改文件之后，变更卡与快照能看到这些改动；同一文件的写操作排队串行
  - 路径限制：只能读写工作目录以内的路径，越界拒绝
- Out of scope: `ls`、`powershell`；MCP 工具的改动；工具卡的界面改版；图片附件的存储方式（沿用现有附件通道）

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 只加只读三个 | 用户选了五个；写文件靠 bash 的风险没有解决 |
| 加 `ls` | `find` 加 `read` 够用 |
| 加 `powershell` | 有 Git Bash；真需要再加 |
| 继续只用 bash | 写文件易毁文件、只读也要审批、结果无界、依赖 POSIX shell |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 五个工具的定义与 runner：参数、截断、路径解析（限工作目录内）、`edit` 的唯一匹配、忽略规则 | [x] |
| W2 | P0 | 权限与审批：只读三个免审批；`write`/`edit` 按现有策略；与钩子、追踪、工具卡衔接 | [x] |
| W3 | P0 | 系统提示：每个工具一行说明加一条准则 | [x] |
| W4 | P1 | 变更跟踪与快照：写改之后变更卡与快照能看到；同文件写排队 | [x] |
| W5 | P1 | 测试：每个工具的正反例、越界路径、截断、唯一匹配失败、审批模式 | [x] |
| W6 | P1 | 验证：核心全量测试；真实窗口走查（模型实际用这些工具完成一次读—改—写） | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3 | 核心类型检查与全量测试通过；新测试在改前会失败 |
| 2 | W4, W5 | 变更卡与快照走查通过 |
| 3 | W6 | 真实窗口走查通过；一轮独立审查（reviewer + guard）通过 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 模型只能通过 `bash` 读写文件与搜索 | modified | `src/prompt.ts`、`src/tools/`、`src/agent.ts` |
| 只读操作也要走命令审批 | modified | 权限与审批策略（`src/policy.ts` 及工具执行处） |
| 工具卡与追踪 | modified | 工具事件的描述与渲染 |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|---------|------|----------|------|
| 1 | 读文件 | `read` 一个大文件，带 offset/limit | 只返回请求的行，按上限截断 | 单测 | 通过（`tests/file-tools.test.ts`） |
| 2 | 读图片 | `read` 一张 png | 作为附件交给模型 | 单测 + 走查 | 通过（走查：transcript 里是 `data:image/png;base64,` 的图片部件） |
| 3 | 写文件 | `write` 新文件 | 文件写出，变更卡能看到 | 单测 + 走查 | 通过（走查：写出 30 字节，变更卡列出 `out/new.txt`） |
| 4 | 精确替换 | `edit` 一处、多处；旧文本出现两次 | 一次成功；重复时拒绝并说明 | 单测 | 通过 |
| 5 | 搜索 | `grep` 带 glob 与 limit；`find` 带 glob | 遵守 `.gitignore`，结果有上限 | 单测 | 通过（单测覆盖仓库内 `.gitignore` 与非仓库回退；走查的临时文件夹不是仓库，输出注明未按 `.gitignore` 过滤） |
| 6 | 越界 | 路径指向工作目录之外、`..`、符号链接 | 拒绝 | 单测 | 通过（含 `..`、绝对路径、链接、8.3 短名；Windows 上「大小写不同的同级目录」用例跳过并写明原因） |
| 7 | 审批 | 确认模式下 `read`/`grep`/`find` 与 `write`/`edit` | 前者不询问，后者询问 | 单测 + 走查 | 通过（走查：只有 `edit` 与 `write` 弹卡，标签里没有文件内容） |

补充验证：核心类型检查退出码 0；全量测试 580 条（575 过、0 败、5 跳过）；渲染层 tsc / oxlint / build 通过；真实窗口走查 16 项通过；Electron 运行时（`ELECTRON_RUN_AS_NODE`）下 worker 线程可用。

## Verification commands
- `npx tsc -p tsconfig.json --noEmit && npx tsx --test tests/*.test.ts`
- `cd desktop/renderer && npx tsc -b --pretty false && npx oxlint && cd ../.. && npm run build`
- 真实窗口走查（隔离主目录，启动前先说明会在屏幕上看到什么）

## Rollback
五个工具各自独立：删掉对应的定义与 runner，并在系统提示里去掉那一行即可回到只有 `bash`/`fetch`/`websearch` 的状态；审批策略的改动只有「只读工具免审批」一处。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 计划 | 2026-12-06 | 用户 2026-12-06 的选择：加五个、`read` 支持图片；参考实现的工具形态（只读参考） | 待当前这批提交后开工 |
| 1 | 2026-12-06 | 四批改动已提交（`c975ea8`）；读完 `agent.ts` / `policy.ts` / 四个 gate / 三家传输 / 快照时机；实现选择记在 `.devflow/kernel-file-tools.md` | 开工：W1–W3 派后端子智能体实现，协调者不碰 `src/` 与 `tests/` |
| 1 | 2026-12-06 | 子智能体交回 W1–W5；协调者自己重跑：核心 tsc 退出码 0、576 条测试（571 过、0 败、5 跳过）；抽查路径限制、审批矩阵、标签脱敏、图片接线 | 已改未审 |
| 1 | 2026-12-06 | 协调者核对时发现四处要补，发回同一个子智能体：① `grep` 的正则无超时，灾难性回溯会卡住整个进程；② Anthropic 传输的 `toolInput` 把非 bash 工具的参数投影成空（既有问题，MCP 工具与 `fetch` 早就受影响）；③ 凭据名单只看名字，无害名字的链接指向 `.env` 能绕过；④ 图片以 base64 留在 transcript 里没有总量预算 | 修复中 |
| 1 | 2026-12-06 | 四处补充修复交回；协调者重跑：核心 tsc 退出码 0、580 条测试（575 过、0 败、5 跳过）。子智能体第一次全量跑有 1 条 `scheduler-core` 用例失败（`fetch failed`），单独重跑通过，与本批改动无关 | 已改未审 |
| 2 | 2026-12-06 | 真实窗口走查 16 项通过（隔离主目录、脚本化的本机模型端点）：窗口冷启动 1613×908；空白页三张新卡；模型拿到八个工具；一轮里依次读图片、读文本、搜、找、改、写；只有 `edit` 与 `write` 弹审批卡且标签无文件内容；磁盘上的文件与变更卡一致。Electron 运行时下 worker 线程可用 | 已验证 |
| 3 | 2026-12-06 | 派 `reviewer` 与 `guard` 并行审本批 diff（`c975ea8` 之后） | 进行中 |
| 3 | 2026-12-06 | 第 2 轮审查回来（同一对 agent，只审新 diff）：reviewer APPROVE_WITH_COMMENTS，无阻塞；guard「本批 diff 无新增 P0/P1」，阻塞项是一条先前就存在的 P0（`snapshots.ts` / `controller.ts` / `hooks.ts` / `doctor.ts` 仍用裸名字执行 `git`/`bash`）。发现与处理记在 `.devflow/kernel-file-tools.md` | 已修：P0 四处改用 `resolveTrustedBinary`；`grep` 读前复核真实路径；`write`/`edit` 拒绝经链接到达凭据文件；TUI 不再对文件工具「同类放行」；`find` 输出 60 KB 上限、glob 512 字符上限、列举与匹配受整体时限约束；`setModel` 先解析再写配置、切换后同步控制器的 provider；补 5 条测试 |
