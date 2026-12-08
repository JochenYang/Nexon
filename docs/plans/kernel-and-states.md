# 组件状态机、内核加法与界面文案

- Status: draft
- Plan date: 2026-12-05
- Risk: medium

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
三件事：把界面上每个组件在各种会话状态下的表现检查清楚并修到位；给极简内核补上少量真正有用的能力（自动压缩、上下文管理、记忆），做法上延续「把决定权留给模型」而不是堆脚手架；把空白会话页的卡片内容和输入框下方的提示改成 Nexon 自己的表述。开发过程中不写参考项目的名称。

## Scope
- Must-have: 状态机探针与它发现的修复（W1、W2）；上下文快满时提前压缩，且不依赖服务商的报错措辞（W3）；记忆的加法（W4，范围待上游比对后定）；空白页卡片与 footer 文案（W5）；去掉代码与注释里的参考项目名（W6）
- Out of scope: 接线剩余 5 个未使用的组件（语音、图片生成、整页聊天应用、附件拖放区、流式回复块）；多工具；自动替模型总结对话写入记忆

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 给内核加固定工具集、策略规则、计划模板 | 与「把决定权留给模型」相悖；也是这个项目不认同的做法 |
| 由 harness 自动总结每段对话并写入记忆 | 自动写入会把没核实的内容带进之后每一次提示；加法是让模型自己决定记什么、给它写记忆的手段，而不是替它记。已按此实现（见下方「记忆由模型自己决定」一行）；参考实现里「每轮结束后再发一次模型调用做提取」没有做 |
| 压缩摘要必须由模型撰写 | 模型撰写摘要更好但多一次调用、可能失败；保留现有的确定性摘要作为兜底，模型撰写作为可选路径 |
| 删除许可声明里对第三方代码与图标出处的记录 | MIT 与 Apache-2.0 要求保留版权与许可声明；这部分是法律义务，不属于「开发中不写参考项目名」的范围 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 状态机探针：脚本化服务能模拟出错、空回复、中断、原地打转、改文件；逐个驱动会话状态并检查界面表现 | [~] |
| W2 | P1 | 修复探针发现的缺陷：出错与空回复带着给模型看的内部标记；中断时显示空白；一轮开始后无法停止；喊停后仍执行工具；内核提醒模型时用户看不到 | [~] |
| W3 | P0 | 内核：喊停后未执行的工具调用补上结果；模型编辑上下文被拒时回滚；出错时回复以原因开头 | [~] |
| W4 | P1 | 模型能读取项目里的说明文件（`AGENTS.md`、`CLAUDE.md`），按文件夹信任门控 | [~] |
| W5 | P1 | 空白页三条说明；输入框下方改为键位标记；关于弹窗按新文案重排；六种语言 | [~] |
| W6 | P2 | 去掉代码、注释、测试里的参考项目名；桥接对象改名；许可声明与旧偏好键前缀保留 | [~] |
| W7 | P1 | 会话变更卡用组件库的 `FileDiff` 画逐行增删；助手回复接入组件库的回复容器（复制、反馈） | [~] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2 | 条目全 [x]，对应 Test plan 全 PASS |
| 2 | W3, W4 | 条目全 [x]，对应 Test plan 全 PASS |
| 3 | W5, W6 | 条目全 [x]，对应 Test plan 全 PASS |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 压缩只在服务商报超限错误之后发生 | modified | `src/agent.ts:591-627`、`src/compact.ts` |
| 空白会话页只有 logo 和一句话 | modified | `desktop/renderer/src/App.tsx:1241` |
| 输入框下方的快捷键提示 | modified | `desktop/renderer/src/i18n.tsx`（`hint`） |
| 外壳与页面之间的桥接对象名 | modified | `desktop/preload.js`、`desktop/main.js`、`TitleBar.tsx`、`tour.js` |
| 脚本化服务只能走正常流程 | modified | `desktop/scripts/mock-service.mjs` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W2) | 出错 | 模型调用报错 | 线程显示「这一轮没有完成」和去掉内部标记的原因 | 状态探针 `error` | PASS |
| 2 (W2) | 中断 | 流式输出时点停止 | 输出停止，线程显示「已按你的要求停止，回复不完整」 | 状态探针 `interrupt` | PASS |
| 3 (W2) | 空回复 | 模型返回空内容 | 线程显示「这一轮没有完成」和原因，不显示空气泡 | 状态探针 `emptyReply` | PASS |
| 4 (W2) | 原地打转 | 模型重复执行同一条命令 | 内核提醒模型时，线程显示「同样的步骤重复了几次……」 | 状态探针 `stall` | PASS |
| 5 (W2) | 一轮开始后可停止 | 发送消息后立刻读输入区 | 停止按钮已出现（之前要等模型开口） | 状态探针 `interrupt` 的 `buttons` | PASS |
| 6 (W3) | 喊停后不执行工具（反例） | 第一条命令执行中喊停，模型又返回两个调用 | 状态为中断；第二个命令未运行；每个调用都有结果 | `tests/stall.test.ts`「interrupt: tool calls that never ran…」；去掉修复时该用例失败 | PASS |
| 7 (W3) | 喊停后模型正常返回（反例） | 模型回答期间喊停，回答完整返回 | 状态为中断；回答里的工具调用不执行 | `tests/modes.test.ts`「a turn stopped while the model is answering…」；去掉修复时失败 | PASS |
| 8 (W3) | 编辑被拒后回滚 | 模型删掉一条工具结果，服务商拒绝 | 恢复到上一次被接受的对话并重试成功 | `tests/edit-rollback.test.ts`；去掉回滚时失败 | PASS |
| 9 (W3) | 回滚的两个边界（反例） | 首次成功前就被拒；回滚后仍被拒 | 不重试 / 只重试一次后结束，回复带原因 | `tests/edit-rollback.test.ts` 第 3、4 条 | PASS |
| 10 (W4) | 说明文件的信任门控（反例） | 未信任的文件夹里有 `AGENTS.md` | 提示里不列出；信任后列出 | `tests/instructions.test.ts` 6 条，含端到端 | PASS |
| 11 (W5) | 空态与关于弹窗 | 首次启动；打开「关于」 | 三条说明齐全、不提别的项目；大标题最大；落款两行居中 | 真实应用首次启动检查 | PASS |
| 12 (W6) | 参考项目名（反例） | 在已跟踪文件里搜索 | 代码、注释、测试里没有；许可声明、旧偏好键前缀、`README.md`、历史计划保留 | 搜索命令 | PASS |
| 13 (W7) | 变更卡的 diff | 一轮里改了一个文件，展开它 | 逐行增删的代码块（在 Git 仓库里验证过） | 状态探针 `fileDiff`（不在 Git 仓库的文件夹里不显示，见 Deferred） | PASS（有限制） |

## Verification commands
- `cd desktop/renderer && npx tsc -b --pretty false && npx oxlint && cd ../.. && npm run build`
- `npx tsc -p tsconfig.json --noEmit && npx tsx --test tests/*.test.ts`
- 状态机探针与巡检：见 `.devflow/kernel-and-states.md`

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 按上下文用量提前压缩 | 上游比对后判断：这属于「替模型决定什么时候整理上下文」，与本内核把决定权留给模型的做法相悖；现有的「超限后兜底」保留 | 用户明确要求时 |
| 设置页偶尔要按两次 Esc 才能关 | 上一批遗留。本轮巡检又复现，并拿到了事件轨迹（见审查记录），原因仍未定位；真实应用里未复现 | 按审查记录里的线索在处理器里记录状态后复现 |
| 记住的尺寸不按当前窗口裁剪 | 影响小，拖动即恢复 | 用户提出时 |
| 不在 Git 仓库里的文件夹不显示变更 | 变更列表完全靠 Git 计算；补一个不依赖 Git 的比对是新功能 | 待用户决定 |
| 点停止后已输出的文字仍全部显示 | 探针显示停止时有 6 个词、停止行出现时 40 个词；可能只是脚本化服务的产物（它先推完文字再检查中止），需真实模型确认 | 用真实模型复现后 |
| `README.md` 仍以「某个开源项目的重写」定位 | 项目定位由用户决定 | 待用户决定 |
| 关于弹窗的版本号 | 截图写 `v1.0.0`，应用实际版本是 0.2.0，现显示运行中的真实版本 | 待用户决定是否升版本 |
| 外壳里两个从未生效的调用 | `main.js` 关闭前调用的存储刷新对象在页面里从未定义；服务端下发的已保存状态没有读取方。上一批之前就有 | 下一批清理时 |

## Rollback
内核的改动集中在 `src/agent.ts` 的模型调用循环、`src/transcript.ts` 的两个新方法和 `src/controller.ts` 的事件转发；界面文案在 `i18n.tsx`、`App.tsx` 和 `about-modal.tsx`。桥接对象改名涉及外壳与页面两侧，回退需同时还原 `preload.js`、`notice-preload.js`、`TitleBar.tsx`、`tour.js` 和 `server.ts`。`recovery.js` 对旧偏好键前缀保持兼容，回退后已存的偏好不丢。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 实现（W1–W7） | 2026-12-05 | 核心 `tsc --noEmit` 0；渲染层 `tsc -b` 0、`oxlint` 0/0；`npm run build` 0；`tests/*.test.ts` 471 项：467 通过、3 跳过、1 既有失败（`integration.test.ts` 缺外部配置）；巡检 43/43；动效探针 10/10；状态探针 4/4；真实应用首次启动检查全部通过。每条内核修复都确认过「去掉修复时对应的回归测试失败」 | 实现与自测完成 |
| 审查 round 1 | 2026-12-05 | `.devflow/kernel-and-states/review-round1.md`（`reviewer` 与 `guard` 并行） | 两位均无阻塞发现。安全审查者发现说明文件的查找范围超出了用户信任的目录（P1），已修并经其按最终代码复核；正确性审查者的 3 条 P2 已修。修复后重跑：类型、lint、构建通过；核心测试第二次全量 473 项中 469 通过、3 跳过、1 既有失败（第一次全量另有 1 个与本批无关的偶发失败，单独重跑通过）；状态探针 4/4；动效探针 10/10；真实应用首次启动全部通过。**巡检 43 步跑了三次均未全过（40–41 步）**：两次因机器忙，一次因「按一次 Esc 关不掉设置页」这个上一批的未决问题（见审查记录里的新线索） | 工作项保持 `[~]`：巡检未全过 |
| 新建任务：空白页 + 选择项目 | 2026-12-08 | 用户反馈「新建任务为什么不显示初始进入主界面带 logo 的那个界面，而是空会话」，随后指定左上角「新建任务」要像参考图那样先让用户选择在哪个项目下工作或不在项目中工作，任务列表里项目自己的新建按钮则在该项目下新建。实现：侧栏按钮、Ctrl+N 与菜单的「新建任务」打开项目选择器（搜索框、项目列表带当前项目对勾、「创建项目」、「不在项目中工作」），选择后回到带 logo 的空白页，会话在发出第一句话时才创建；未选择时沿用上一个会话的文件夹，其次是应用打开的文件夹；选「不在项目中工作」时由服务建隔离工作区。选择器的搜索框按行高缩小（实测 26px、12px 字），会话标题的重命名输入框同样按行高。真实窗口 `new-task-probe` 10/10：打开即空白页、未选择时在应用文件夹开始、选择器列出项目与另外两条路、搜索框尺寸、选项目后在该项目开始、Ctrl+N 同样询问、选无项目时落在隔离工作区 | 已验证 |
| 侧栏「任务」分类 | 2026-12-08 | 用户要求「不在项目工作中进行任务可以在侧边栏底部生成一个任务分类，比项目低一个等级，固定在项目分类下面」，随后补充「分类和任务都可以折叠」。原来无项目的会话是项目树里的一个文件夹（标题「无项目」），与项目同级。现在侧栏是两个分类：项目树照旧（置顶项目在前），其下固定是「任务」分类，每条任务是独立的一行而不是文件夹的子项，没有任务时不显示这个分类。两个分类的标题都是可点击的折叠按钮（名称在前、三角形在后，折叠时朝右，展开时朝下），搜索时两个分类都展开。六语言新增 `tasksGroup`，旧 `noProject` 键删除（全仓无其它引用）。真实窗口 `new-task-probe` 17/17：标题为任务分类、位于项目分类之后、行是叶子（`aria-level=1`、无 `aria-expanded`）、新开的无项目任务就在其中、两个分类默认展开、折叠任务分类后行数归零而项目行不动、折叠项目分类后项目行归零而任务行不动 | 已验证 |
| 单次回复的输出上限：不再静默压小，并告诉模型 | 2026-12-08 | 用户转述模型对「反复思考、拆成 9 个模块」的解释（单次回复字数有上限、一个文件最多 5MB），并指出这与其他 harness 不一致。核对：该会话的 M4 上限是 262,144 token（来自供应商配置里模型的 `maxOutput`），5000 行约 6–7 万 token，18 分半那次光思考就用了 91,216 token 仍未到上限——「塞不下」不是真因；「5MB」是 Nexon 自己的 write 工具上限（`MAX_WRITE_BYTES`）。但 Nexon 侧确有一处真的字数限制：模型目录缺 `maxOutput` 时 Anthropic 线路静默发 `max_tokens: 8192`（用户 `Little Jochen` 下的 `group/qwen4-max` 就是这种），而 Chat 线路缺省时不发该字段。修复：(1) 缺 `maxOutput` 时取本机模型目录列出的上限（`catalogOutputOf`），仍未知时发 32,000 而不是 8,192；(2) 系统提示新增 `<nexon:limits>` 块，写明「单次回复最多 N token，思考、正文与工具参数共用」与「工具结果超过 M 字符会被中间截断」，数值来自会话实际解析到的模型，切换模型时只替换这个块（模型自己对系统消息的编辑保留）；(3) 服务自己解析供应商时把 `maxOutput` 传给会话（此前注入 provider 时会话拿不到上限）。新测试 `tests/output-limits.test.ts` 4 项，还原修复后 4 项全失败；`tests/provider-extra.test.ts` 里断言旧默认 8192 的一处改为 32,000。`npx tsc --noEmit -p .` 0；`npm run build:core` 成功；`npm test` 844 项 839 过 / 5 跳过 / 0 失败 | 已验证 |
| 折叠的交接：journal 指路、用户原话逐字、摘要口径、非 bash 输出落盘 | 2026-12-08 | 用户要求按借鉴项实现。(1) 折叠后摘要末尾写明 `log/journal.jsonl` 的路径与读法（`Agent.withJournalPointer`，自动折叠、溢出折叠、手动折叠三处都接上；再次折叠只留一条，不叠加）；(2) 机械摘要与模型摘要提示都逐字保留用户原话（头 2,000 + 尾 1,000 字，中间标注省略了多少字，总预算 12,000 字；`[nexon]` 内部行仍走短形式），逐字版不缩小就退回短形式而不是拒绝折叠；(3) 摘要前缀改为「你自己的工作摘要，继续，不要重做它说已完成的事」，并删掉「不要提到被压缩过」；(4) 摘要提示新增「已定决策与未决问题分开」「没跑过没验过的标 unverified」「计划会从活的状态源重新挂上，不要抄」；(5) 非 bash 工具（内置与 MCP）的结果与 bash 同样截断并整份落盘到 `log/outputs/<call id>.txt`（此前只有 bash 有）。新测试 `tests/fold-handoff.test.ts` 5 项，逐项确认去掉修复后失败（撤掉 `agent.ts`/`controller.ts` 改动 3 项失败；关掉逐字分支、关掉退回逻辑各 1 项失败）。前缀变长曾让「21 条短消息」的会话折叠被拒（摘要 316 字 > 被替换的 297 字），前缀缩短到 127 字后恢复；既有 8 条断言旧前缀文案的测试按新前缀更新。`npx tsc --noEmit -p .` 0；`npm run build:core` 成功；`npm test` 858 项 853 过 / 5 跳过 / 0 失败 | 已验证，未提交 |
| 记忆由模型自己决定：memory 工具 + 提示里的记忆规则 | 2026-12-08 | 用户要求「记忆应该有大模型自动根据内容来记忆」，并要求参考实现的做法但不得把参考项目名写进代码、注释、测试与文档。实现：(1) 新增内置工具 `memory`（`save` / `read` / `list` / `remove`），走同一个 `MemoryStore`——信任门控、名字形状、大小上限、凭据扫描、原子写入、索引重建都在；(2) 系统提示在文件夹受信任时加一段记忆规则：记跨会话仍然有用的事（人是谁、怎么协作、给过的纠正、代码里没有的项目事实、外部位置），不记仓库已记录或只对本次会话有意义的事，不确定就不记，先 list 再决定更新还是新增，绝不记凭据；工具列表只在受信任时写 `memory`；(3) 索引文案从「用户要求保留的条目」改为「早前会话保存的条目」，正文仍不进提示；(4) 修掉一个真缺陷：会话构造系统提示时没传自己的 home 与文件夹，提示里的记忆会落到进程 home 而不是会话 home（调用方给了自定义 home 时会读错记忆）。参考实现里「每轮成功结束后再发一次模型调用做提取」当时没有做，见下一行。新测试 `tests/memory-tool.test.ts` 7 项（模型自己保存并在下一个会话的提示里看到、未信任文件夹不给工具也不写、读 / 列 / 删与同名更新、含凭据被拒且不落盘、提示规则、索引不含正文、未信任时不提记忆）；撤掉 `tools/index.ts` / `prompt.ts` / `agent.ts` 的接线后两项端到端用例失败。既有 `unit.test.ts` 的提示长度用例改为指定未信任的 home（否则会随本机 home 是否信任当前目录而变）。`npx tsc --noEmit -p .` 0；`npm run build:core` 成功；`npm test` 865 项 860 过 / 5 跳过 / 0 失败（中途 `shell-prompt`、`web --background` 在负载下各失败一次，单独重跑均通过） | 已验证，未提交 |
| 记忆写入移到一轮之后：后台提取调用 | 2026-12-08 | 用户决定：每轮结束后发一次模型调用做提取可以，要后台异步、不影响前台；并且模型不能在执行过程中调用 `memory save`，读取可以在过程中用。实现：(1) 前台 `memory` 工具只剩 `read` / `list`；模型仍调 `save` / `remove` 时被明确告知「一轮进行中不写，回复里说要留的会在一轮结束时写入」；(2) `SessionController` 在一轮成功结束后调度一次提取（`scheduleMemoryExtraction`）：不带工具、只回 JSON（`{"save":[…],"remove":[…]}`），条目交给同一个 `MemoryStore` 校验落盘；不碰 transcript、失败只在 journal 留一行、同一时间只跑一个、跑的时候又结束一轮则只保留最新一轮；未信任文件夹不调度，一轮失败不调度；(3) 提取提示写明「用户明确要求记住的必须记」「不确定就留空」「已有条目同名更新、错的放进 `remove`」「绝不记凭据」；(4) 系统提示改成：过程中只能读，写在一轮结束后由另一次调用完成。新测试 `tests/memory-extraction.test.ts` 7 项（一轮结束后写入并被下一个会话看到、轮次不等待提取、已有条目可见且可更新 / 删除、失败轮不调度、非 JSON 不写且坏条目不挡好条目、含凭据被拒、未信任不调度、并发只跑一个且不丢最新一轮）；`tests/memory-tool.test.ts` 改为 7 项（过程中 `save` 被拒且不落盘、`read` / `list` 可用、其余同上）。撤掉 `controller.ts` / `tools/index.ts` / `prompt.ts` / `agent.ts` 的接线后 7 项失败。副作用与修复：提取是控制器自己的第二类直接调用（另一类是命名），按调用序号脚本化的测试会被它顶掉一位——`tests/fixtures/naming.ts` 增加 `isMemoryExtractionCall` / `isControllerCall`，`server` / `retract` / `turn-changes` / `instructions` 四个文件的 provider 改为跳过它。`npx tsc --noEmit -p .` 0；`npm run build:core` 成功；`npm test` 872 项 867 过 / 5 跳过 / 0 失败 | 已验证，未提交 |
| 上下文大小与实际一致；长任务的计划与失败可恢复 | 2026-12-08 | 用户要求「上下文压缩管理组件显示的上下文大小要和实际的保持一致」，并要求按最佳实践优化编排。核对三个参考实现的计量口径：pi（`models.ts` 的 `inputTokens = input + cacheRead + cacheWrite`；Chat 线路 `input = prompt_tokens − cacheRead − cacheWrite`；Responses 线路 `input = input_tokens − cached − cacheWrite`）、ZCode（`inputSideTokensFromNormalizedUsage(inputTokens, cacheCreationInputTokens, cacheReadInputTokens)`）、Cindy（`usage.input += input + cached + created`）——三者一致：Anthropic 线路的请求大小是三项之和，Chat / Responses 的 `prompt_tokens` / `input_tokens` 已含缓存。Nexon 原来只取 Anthropic 的 `input_tokens`（那个会话显示 13.6k，而实际请求是 32.2k），且面板的表头用整份记录的估算、分段用另一种估算，两者本来就不相等。修复：(1) Anthropic 的 `promptTokens` 改为整份请求（fresh + cache read + cache write），`cachedPromptTokens` 仍是缓存读；(2) Chat 线路的缓存部分按 `prompt_tokens_details.cached_tokens` / `prompt_cache_hit_tokens`（DeepSeek）/ 顶层 `cached_tokens`（Kimi）/ `cached_prompt_tokens` 依次读取；(3) 显示的上下文大小 = 记录估算 × 上次调用的实际/估算之比（`Agent.contextTokens()`），`state()` 另给 `context_actual`，面板分段缩放到表头数字并写明是「按上次实际校准」还是「尚未调用，估算」；(4) 状态行改为替换上一条并带上计划（`[nexon] plan: [x] … · [~] …`），折叠后重新写入；(5) 调用失败或被中止时写入一条说明（「上一次调用未完成：…上面仍是会话，继续，不要重来」），下一次失败替换它。新测试 `tests/context-accounting.test.ts` 5 项，还原修复后 5 项全失败；`tests/provider-extra.test.ts` 两处 Anthropic 用量断言按新口径更新（10+2→12、7+2→9）。探针 `reply-actions` 8/8（表头 165 = 分段之和 165，`context_actual` 120 与会话记录一致）。同批补完 round 3 的内核 nit 与「推理结论留存」：非流式路径（`parseReply`）的形状拒绝也打 `status = 400`（两个 provider），Responses 的形状集合补 `context_length_exceeded`，字符串形式的 `error` 保留根上的 `request_id` / `trace_id`，失败说明带上这次调用已经想过的最后 1,500 字（否则随调用一起丢失）。`stopped` 标记按审查意见可删但保留无害，未改；「单次思考过久的信号」按用户要求不做（不要限制，模型自己判断）。用户随后指出面板把「累计发送量」（47 万 / 43 次调用）与「上下文占用」（10.1k）并排造成误读，要求删掉下面那段累计文字、保留表格：已删（面板的 `footer` 插槽与六语言的五个文案键一并删除），分段仍按表头数字缩放，行之和等于表头。同时修掉重载丢失测量的问题：调用时把估算写进 journal 的 `model_call`（`estimateTokens`），重开会话时 `SessionController.adoptLastMeasurement()` 找回，否则重载后退回未校准估算、面板还会说「没有任何调用被应答」。`tests/context-accounting.test.ts` 扩到 9 项全过（去掉 `adoptLastMeasurement()` 调用后「重开会话」一项失败）；探针 `reply-actions` 9/9（无累计脚注、表头 165 = 分段之和 165、`context_actual` 120 与记录一致、重载后仍是 120）。`npx tsc --noEmit -p .` 0；`npm run build:core` 成功；渲染层 `tsc -b` 0、`oxlint` 0/0、`vite build` 成功；`npm test` 852 项 846 过 / 5 跳过 / 1 失败——失败的是 `web --background reports whether it started the daemon…`（「a healthy daemon is reused, not started again」在负载下超时），单独重跑 2 项 0 败，与本批改动无关；此前几次全量还出现过 `trust-guard-round7`、`trust-scratch`、`session-concurrency`、`listModels`、`doctor` / `update` / `compact-route` 的整文件或单项失败，单独重跑均通过 | 已验证 |
