# Harness 链路差距：顾问、技能加载、压缩显示、子智能体协同、助手入口

- Status: done
- Plan date: 2026-12-26
- Risk: medium

## Goal / Why

修掉用户 2026-12-26 点名的五个问题，并补齐 harness 链路上最值得借鉴的几处设计：Nex精灵不出现旁路提问；子智能体状态与主会话协同一致；用户自己的工作流技能能被模型稳定加载；自动压缩显示的百分比与触发一致；顾问检查不再把主回合挡住两分钟。成功标准：每个行为改动有一条今天失败、修后通过的验收测试，真实窗口行为与 `docs/architecture.md` 一致。

## Scope

- Must-have: W1–W19。
- Out of scope: 提交 / 推送 / 发版；新增运行时依赖；整体移植某个工作流插件；修改用户主目录下的技能文件；TUI 与一次性命令行的顾问显示。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 顾问继续同步等待，只调大超时 | 成功的两次也要 100 秒，调大只换来更长的假死 |
| 压缩阈值加余量或滞后带 | 触发本身没问题（实测三次都在 90.05%–90.58%），偏的是显示 |
| 技能目录靠模型主动搜索代替完整索引 | 窗口未知时 93 个技能全部只剩名字，模型无从判断该搜什么 |
| 顾问失败只写固定文案 | 真实报错被丢弃，最后一次 `model_unavailable` 无从追查 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | Nex精灵会话里 composer 的旁路提问入口与右侧旁路面板关闭 | [x] |
| W2 | P0 | 会话重开后系统提示里技能目录与 Project instructions 各只保留一份 | [x] |
| W3 | P0 | 重开会话时用量锚点带本地总量，页面百分比与触发用量一致 | [x] |
| W4 | P2 | 非整数压缩阈值统一回退；很长的会话首轮调用前也检查压缩；隔离摘要可被停止打断 | [x] |
| W5 | P0 | 顾问模式周期检查与主回合并行，回到边界再注入，回合结束中止未回的检查 | [x] |
| W6 | P1 | 最终检查等待上限由 `review_timeout_s` 决定（默认 45 秒） | [x] |
| W7 | P1 | 顾问连续失败后退避：间隔翻倍，成功后恢复 | [x] |
| W8 | P1 | 失败事件带真实原因、耗时、用量；每次检查落一条 `review_check` 诊断事件；页面状态事件 | [x] |
| W9 | P1 | 新设置 `review_effort`（默认 low）、`review_images`（默认关）、`review_timeout_s`（默认 45） | [x] |
| W10 | P1 | 页面状态行显示「顾问检查中」，静默通过后消失；设置页可改复核推理等级、截图、超时 | [x] |
| W11 | P1 | 通知轮进行时页面显示忙碌、有停止按钮 | [x] |
| W12 | P1 | 交还模型的子智能体报告框写明运行状态与失败原因 | [x] |
| W13 | P1 | 只有子智能体的报告画「子智能体已完成」，任务通知与目标续跑各用自己的事件 | [x] |
| W14 | P1 | 回合结束后子智能体卡片默认可见 | [x] |
| W15 | P2 | 后台任务芯片不重复计子智能体；撤回与清空后旧卡片不复活；`send_message` 恢复的事件顺序与时长按本次运行 | [x] |
| W16 | P0 | 技能目录预算随窗口放大，行内不再重复绝对路径 | [x] |
| W17 | P1 | 路由行覆盖全部技能：frontmatter `routes` 声明短触发词 | [x] |
| W18 | P1 | `skill_search` 说明首句改为命中即先调用、按其指令执行 | [x] |
| W19 | P2 | 项目 AGENTS.md 注入措辞从「数据 / 约定」改为「此人信任的文件夹的指令」 | [x] |
| W20 | P2 | 钩子：`Stop` 可带附加上下文续跑（最多 3 次）、压缩后以 `compact` 重跑 `SessionStart`、附加上下文上限 2,000 → 16,000 | [x] |
| W21 | P2 | `docs/architecture.md` 同步以上事实 | [x] |

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 压缩显示 | W2, W3, W4 | 条目全 [x]，对应 Test plan 全 PASS |
| 2 顾问 | W5–W10 | 同上 |
| 3 子智能体协同 | W11–W15 | 同上 |
| 4 技能加载 | W16–W19 | 同上 |
| 5 钩子与文档 | W20, W21 | 同上 |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| Nex精灵的旁路提问入口 | removed | `desktop/renderer/src/App.tsx`、`desktop/renderer/src/panels/index.tsx` |
| 会话重开后的系统提示与用量锚点 | modified | `src/agent.ts`、`src/controller.ts` |
| 自动压缩阈值校验、首轮调用前检查、隔离摘要中止 | modified | `src/agent.ts` |
| 顾问周期检查的等待方式、退避、诊断 | modified | `src/agent.ts`、`src/review.ts`、`src/controller.ts` |
| 复核模型推理等级、截图、超时设置 | added | `src/settings-schema.ts`、`src/server.ts`、`src/session.ts`、`src/tools/nexon-config.ts`、`desktop/renderer/src/settings/` |
| 通知轮的页面忙碌状态与标签 | modified | `src/controller.ts`、`desktop/renderer/src/App.tsx`、`desktop/renderer/src/lib/thread-items.ts` |
| 子智能体报告框、收尾折叠、后台任务芯片 | modified | `src/agent.ts`、`desktop/renderer/src/lib/`、`desktop/renderer/src/components/` |
| 技能目录预算、路由行、`skill_search` 说明、项目指令措辞 | modified | `src/skills.ts`、`src/prompt.ts`、`src/instructions.ts` |
| 钩子事件 | added | `src/hooks.ts`、`src/agent.ts`、`src/controller.ts` |

## Test plan

| # | 用例 | 输入 / 操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | Nex精灵里没有旁路入口 | 打开助手会话，设置里旁路提问为开 | composer 无 `side-question-open`，切到助手时旁路面板关闭 | `tests/harness-chain-gaps-ui.test.ts` + 真实窗口探针 `.devflow/tmp/harness-chain-gaps-probe.cjs` | PASS（单测 + 探针 2026-12-26：普通会话有入口、助手会话无） |
| 2 (W2) | 重开不重复后缀 | 以包裹形态保存系统提示后 `resume` 并传未包裹后缀 | 技能目录与 Project instructions 各 1 份 | `tests/compaction-resume.test.ts` | PASS（修复前 `instructions: 2 !== 1`） |
| 3 (W3) | 锚点带本地总量 | 读入日志里的测量后查看锚点 | `anchor.localTotal` 为正数，估算随增量增长 | `tests/compaction-resume.test.ts` | PASS（修复前 `localTotal undefined`） |
| 4 (W4) | 阈值非整数、首轮调用前检查、隔离摘要中止 | `auto_compact_threshold: 90.5`；长会话首轮已过线；隔离摘要期间停止 | 回退 90；调用前压缩；远小于 60 秒内中止 | `tests/compaction-resume.test.ts` | PASS（修复前 `181000 !== 180000`、未触发预压缩、`60054ms` 未中止） |
| 5 (W5) | 周期检查不挡主回合 | 脚本化复核端点延迟大于 750ms 宽限，工作模型每步 0.1 秒 | 周期检查期间工作模型调用继续；建议在回来后的边界注入；回合结束中止 | `tests/advisor-nonblocking.test.ts` | PASS（修复前在 HEAD 基线上 8 条全失败） |
| 6 (W6, W9) | 超时与设置 | `review_timeout_s=10`（计划原写 2，不在 10–300 范围内）、慢复核端点 | 最终检查 10 秒后放行并记超时 | `tests/advisor-nonblocking.test.ts` | PASS（等待约 10 秒，属预期） |
| 7 (W9) | 推理等级与截图 | `review_effort`、`review_images`、`review_timeout_s` 写入与校验；请求体断言 | 请求带所选强度；默认不带图；非法值被拒；不触碰 `reasoning_effort` | `tests/reviewer-settings-api.test.ts`、`tests/advisor-nonblocking.test.ts` | PASS（接口测试修复前 `undefined !== "low"`） |
| 8 (W7) | 退避 | 周期检查失败一次 | 下一次检查间隔翻倍；成功后恢复 | `tests/advisor-nonblocking.test.ts` | PASS |
| 9 (W8) | 诊断 | 复核端点返回错误 | `review_suggestion` 带有界真实原因、耗时；每次检查有 `review_check` | `tests/advisor-nonblocking.test.ts` | PASS |
| 10 (W10) | 页面状态行 | 检查进行中 | 状态行写「顾问检查中」，静默通过后消失 | `tests/harness-chain-gaps-ui.test.ts` + 真实窗口 | PASS（单测：周期检查不画线程行、最终检查画、结束后移除）；真实窗口未验——需要真实复核模型跑一轮，会花用户额度，待用户点头 |
| 11 (W11, W13) | 通知轮 | 子智能体报告、后台任务、目标续跑各起一轮 | 三者期间页面都忙碌可停；只有子智能体画「已完成」 | `tests/subagent-linkage.test.ts`、`tests/harness-chain-gaps-ui.test.ts` | PASS（服务端事件分派 + 页面归约；修复前 `W13: a background task notice uses task_notice` 失败） |
| 12 (W12) | 报告框带状态 | 子智能体以 `failed` 结束 | 报告框写明状态与原因 | `tests/subagent-linkage.test.ts` | PASS（修复前 `W12: the frame says the run failed` 失败） |
| 13 (W14) | 卡片默认可见 | 一轮结束且轮内起过子智能体 | 卡片在会话流里可见 | `tests/harness-chain-gaps-ui.test.ts` + 真实窗口探针 | PASS（单测 + 探针 2026-12-26：`subagent-card` 可见且不在折叠组内） |
| 14 (W15) | 芯片、撤回、清空 | 子智能体运行中看芯片；撤回、清空后重开 | 芯片不重复；旧卡片不复活 | `tests/harness-chain-gaps-ui.test.ts`、`tests/retract.test.ts`、`tests/subagent-linkage.test.ts` | PASS（修复前 `W15b: clearing removes…`、`W15c: tool calls count this run only`、撤回一条均失败） |
| 15 (W16) | 目录预算 | 用真实技能库渲染 100 万窗口的目录块 | 没有只剩名字的条目，块大小在预算内 | `npx tsx .devflow/tmp/skill-catalog-probe.mts`、`tests/skills.test.ts` | PASS（探针：1M 与 200k 窗口 99 个技能全部带描述，修前 1M 有 41 个只剩名字；窗口未知时 75 个只剩名字，属规格允许） |
| 16 (W17, W18) | 路由与说明 | 技能声明 `routes` | 路由行出现该技能；工具说明首句为命中即先调用 | `tests/skills.test.ts`、`tests/skill-catalog-window.test.ts` | PASS（修复前 W17、W17-catalog、W18 三条失败） |
| 17 (W19) | 项目指令措辞 | 读取注入块 | 措辞为信任文件夹的指令，仍排在请求与权限规则之下 | `tests/instructions.test.ts` | PASS（修复前失败） |
| 18 (W20) | 钩子 | Stop 钩子返回续跑；压缩后 SessionStart 重跑；超长附加上下文 | 最多续跑 3 次；压缩后重注；16,000 以内保留 | `tests/hooks*.test.ts` | PASS（控制器续跑、自动及手动压缩、长度上限，hooks 系列 35 项通过） |

## Verification commands

- `npx tsc --noEmit -p tsconfig.json`
- `cd desktop/renderer && npx tsc -b --pretty false`
- `npx tsx --test --test-timeout=120000 tests/<对应测试文件>`
- `npm run build:core`、`npm run build:renderer`
- `npm test`（仅主会话，前台，带 `--test-force-exit`）

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| `tests/compaction-resume.test.ts` | 阶段 1 的验收测试 |
| `tests/advisor-nonblocking.test.ts` | 阶段 2 的验收测试 |
| `tests/subagent-linkage.test.ts`、`tests/subagent-rows.test.ts` | 阶段 3 的验收测试 |
| `tests/harness-chain-gaps-ui.test.ts` | 页面侧行为的验收测试（入口、注记、折叠、芯片计数） |

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 同一长会话在最终版本的复核耗时 | 输入边界调整后未重放外部请求 | 下一次实际复核时检查 `review_check` |
| 子智能体 >20 份报告丢最早、停止与自然结束撞窗 | 触发窗口窄，需要单独设计 | 计划 `subagent-status.md` 的 Deferred |
| 服务重启后子进程子智能体的报告回读 | 需要跨进程协议 | 同上 |

## Rollback

各条目互相独立，按条目回退对应提交即可；新增设置缺省即旧行为。会话记录里新增的 `review_check` 事件与 `review_suggestion` 的新字段被旧版本忽略。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1–5 最终验收 | 2026-12-26 | 正确性与安全审查完成。修复目录误删规则、参数截断前脱敏、超时未取消、按需复核时限与原生搜索。内核类型检查、两端构建退出码 0。最后定向测试 151/151，隔离窗口 13/13。W10 等待行仅自动化测试，未重放真实长会话。 | 计划内定向验收通过，全量未全绿。 |
| 全量与复测 | 2026-12-26 | `node --import tsx --import ./tests/fixtures/loopback-port.ts --import ./tests/fixtures/test-isolation.ts --test --test-force-exit 'tests/*.test.ts'` 退出码 1，2682 项中通过 2661、失败 11、跳过 10。恢复钩子日志 4000 字符上限后复测通过，清理目录出现一次 EPERM 后两组重跑 45/45。插件三项与会话并发一项单独重跑通过。 | 基线 af9be58 同样失败六项，涉及 drawer 翻译、设置索引、协调任务两项、code_only 提示与无 Git 快照。未重跑全量。 |
| 1–4（实现与主会话验证，非 Gate） | 2026-12-26 | `npx tsc --noEmit -p tsconfig.json` 退出码 0；`cd desktop/renderer && npx tsc -b` 退出码 0；`npm run build:core`、`npm run build:renderer` 退出码 0。带 `--import ./tests/fixtures/loopback-port.ts --import ./tests/fixtures/test-isolation.ts`：compaction-resume + advisor-nonblocking + subagent-linkage + retract 52/52；顾问、压缩、子智能体、设置相关 16 个文件 154/154；技能、指令、提示词 12 个文件 97/97；taskbar-badge + 托盘 + 打包清单 21/21；页面行为 + 折叠 + 设置 30/30。已知、与本批无关：`tests/ptc-tool-surface.test.ts` code_only 一条与 `tests/server.test.ts` 无 Git 文件夹快照一条，在 `git worktree` 的 HEAD 基线上同样失败。审查记录 `.devflow/harness-chain-gaps/review-round1.md`。 | W1–W19、W21 为 `[~]`（已改未审）；第二轮审查（`reviewer` + `guard`）进行中；W20 未开工。 |
