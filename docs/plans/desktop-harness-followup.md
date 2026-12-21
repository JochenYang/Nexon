# 桌面体验与 Harness 后续优化

- Status: in-review
- Plan date: 2026-12-21
- Risk: high

## Goal / Why
修复 9 项相互独立但影响面集中的桌面体验与 harness 问题：压缩状态/阈值、本地应用打开方式、内置提示词、更新说明、旁路提问隔离与命名、长会话内存与 CPU、缓存命中、运行会话暴露的 harness 缺陷。成功标准是每项有明确输入/输出、对应测试或真实窗口证据，且不破坏既有权限与安全边界。

## Scope
- Must-have:
  - W1：压缩中状态在顶部/消息区/左下角统一为「正在压缩上下文」，压缩文本字号与 `AgentProgress` 一致。
  - W2：默认自动压缩阈值固定为 90%（未配置时），设置页仍提供 80/85/90/95 自选。
  - W3：默认打开方式支持手动选择本地应用（Windows/macOS），显示应用名并可清除回系统默认。
  - W4：重写内置 system prompt 的 Nexon 身份，不再写“极简框架/极简智能体”，保留行为契约与缓存稳定。
  - W5：用户可见更新说明和插件文档不写上游宿主目录名，改为“上游宿主配置目录”等表述。
  - W6：旁路提问只允许只读工具 `read` / `grep` / `find`；父会话历史仅供模型背景，不在旁路消息区倾倒；关闭不影响主会话。
  - W7：旁路提问在所有界面入口、侧栏、设置卡片/开关和六语言中统一命名（中文「旁路提问」）。
  - W8：长会话渲染性能（内存/CPU）先实测定位，再优化确认的消费热点，覆盖状态、渲染、滚动和资源缓存。
  - W9：缓存尾部注入、缓存标记与命中诊断修正，并验证阈值/压缩与缓存重置关系。
  - W10：复核运行会话暴露的 harness 运行时问题，修复确认缺陷并记录优化项。
  - W11：状态折叠摘要收敛为「查阅 / 命令 / 编辑」三类具体工作，通用工具调用不再单独占一项；耗时只在运行中显示。
- Out of scope:
  - 不新增运行时依赖。
  - 不改变既有权限模式规则本身。
  - 不做与这 9 项无关的大规模 UI 改版。
  - 不在 Nexon 代码、注释、文档、文案、测试中写入外部参考产品名称或「参考/调研/借鉴/逆向」措辞。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 默认保留 auto 公式，仅修改文案 | 用户明确要求默认固定 90%，且 auto 公式在 128k 约 73% 触发会误导与频繁压缩 |
| 旁路完全禁用工具 | 无法读取文件或上下文补全信息，不能更好回答用户问题；采用只读工具白名单 |
| 旁路继续显示父会话历史 | 创建瞬间倾倒整段上下文，用户明确反对 |
| 旁路保留「顺便问一句」与「旁路提问」两套名称 | 各入口不一致，用户要求统一 |
| 渲染层直接传任意可执行路径并 shell 启动 | 注入和越权风险；改为服务端保存路径、校验后参数字符串数组直接启动 |
| 在文档/更新说明列出上游宿主目录名 | 用户要求更新说明只写优化说明，不暴露上游目录细节 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 压缩状态与字号：新增 compacting phase，统一左下角/行内状态，压缩行提升为正文尺寸 | [x] |
| W2 | P0 | 默认压缩阈值：未配置时按 90%，设置页与测试同步，保留自选百分比 | [x] |
| W3 | P0 | 自定义打开方式：设置页选择应用、Electron 原生选择、服务端持久化与校验启动 | [x] |
| W4 | P1 | 内置 system prompt：改为 Nexon 完整工作台身份，保留行为约束和静态缓存前缀 | [x] |
| W5 | P1 | 更新说明/插件文档措辞：去除上游宿主目录名，保留事实描述 | [x] |
| W6 | P0 | 旁路提问隔离：只读工具执行层拦截，父历史不渲染/不返回给页面 | [x] |
| W7 | P1 | 旁路提问命名：中文统一「旁路提问」，六语言同步 | [x] |
| W8 | P0 | 长会话性能：真实隔离窗口实测并修复确认热点（旁路全历史渲染、滚动 rail 全量扫描、高亮缓存上限；状态层全量复制转入 Deferred 观察） | [x] |
| W9 | P0 | 缓存：状态行移出缓存前缀、目标/上下文/状态统一单条尾部并修正计数，验证真实命中率 | [x] |
| W10 | P1 | 运行会话 harness：复核 stale context 修复，确认状态行/输出/记忆提取开销并记录后续项 | [x] |
| W11 | P1 | 状态折叠摘要：只显示查阅/命令/编辑三类，隐藏通用工具计数，耗时只在运行中显示 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W4, W5 | 条目全部 [x]，对应 Test plan 全部 PASS |
| 2 | W3, W6, W7 | 条目全部 [x]，对应 Test plan 全部 PASS |
| 3 | W8, W9, W10 | 完成实测定位，条目全部 [x]，对应 Test plan 全部 PASS |
| 4 | 文档回填与整体验证 | 条目全部 [x]，build/test/真实窗口检查通过 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 压缩中状态与状态行 | modified | `desktop/renderer/src/App.tsx`, `desktop/renderer/src/lib/thread-items.ts`, `desktop/renderer/src/i18n.tsx` |
| 自动压缩默认阈值 | modified | `src/agent.ts`, `src/server.ts`, `desktop/renderer/src/settings/pages/general.tsx` |
| 打开方式选择与启动 | modified | `desktop/renderer/src/lib/file-opener.ts`, `desktop/renderer/src/settings/pages/general.tsx`, `desktop/app-main.js`, `desktop/preload.js`, `src/server.ts` |
| 内置 system prompt | modified | `src/prompt.ts` |
| 更新说明 | modified | `CHANGELOG.md`, `docs/plugins.md` |
| 旁路提问工具与历史展示 | modified | `src/agent.ts`, `src/controller.ts`, `src/fork.ts`, `src/server.ts`, `desktop/renderer/src/panels/side-question-panel.tsx` |
| 旁路提问界面命名 | modified | `desktop/renderer/src/i18n.tsx`, `desktop/renderer/src/settings/strings.ts`, `desktop/renderer/src/settings/entries.ts`, `desktop/renderer/src/panels/strings.ts` |
| 长会话渲染与性能 | modified | `desktop/renderer/src/lib/thread-items.ts`, `desktop/renderer/src/components/message-scroller.tsx`, `desktop/renderer/src/agent-code.tsx`, `desktop/renderer/src/panels/side-question-panel.tsx` |
| 缓存尾部与命中诊断 | modified | `src/agent.ts`（状态行位置、goal/context 尾部计数、prefix 诊断）、`src/providers/anthropic.ts` |
| 运行时会话 harness 行为 | modified | `src/agent.ts`（状态行与上下文刷新）、`src/controller.ts`（评估项） |
| 状态折叠摘要 | modified | `desktop/renderer/src/lib/step-text.ts`, `desktop/renderer/src/components/thread-steps.tsx`, `desktop/renderer/src/i18n.tsx` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 压缩中状态显示 | 会话进入自动/手动压缩 | 消息区、左下角显示「正在压缩上下文」，压缩文字为正文尺寸 | 定向 UI/reducer 测试 + 真实窗口压缩探针 | PASS |
| 2 (W2) | 默认阈值 90% | 设置未保存 `auto_compact_threshold` | `autoCompactThreshold` 返回窗口 90%；设置页默认 90，仍可选 80/85/90/95 | `tests/auto-compact.test.ts` 与设置 API 测试 | PASS |
| 3 (W3) | 自定义打开应用 | 设置选择本地应用并打开工作区文件 | 保存应用路径、显示名称、启动参数严格为文件路径，无 shell 拼接 | `tests/file-opener.test.ts` + 服务端启动测试 + 真实窗口选择器 | PASS |
| 4 (W4) | 提示词身份 | 构造新会话 system prompt | 包含 Nexon 身份，不含 minimal framework/极简智能体，行为契约仍在 | `tests/harness-tuning.test.ts` / prompt 测试 | PASS |
| 5 (W5) | 更新说明用词 | 读取 `CHANGELOG.md` 与 `docs/plugins.md` | 用户可见说明无上游宿主目录名 | 文本核对 | PASS |
| 6 (W6) | 旁路只读与历史隔离 | 新建旁路提问并请求写操作 | 只允许 `read/grep/find`；`bash/write/edit` 被拒绝；父历史不出现在旁路历史/页面 | 服务端/agent 测试 + 真实窗口探针 | PASS |
| 7 (W7) | 命名统一 | 查看 composer、侧栏、设置页六语言文案 | 中文统一「旁路提问」，各入口无混用 | i18n/设置词条测试 | PASS |
| 8 (W8) | 长会话性能 | 真实 Electron 打开长会话并流式输出，采集 heap/CPU/DOM | 记录基线并修复确认热点，优化后指标改善且交互正常 | 隔离窗口 CDP/进程采样 | PASS（旁路全历史热点已消除；状态层复制留下观察项） |
| 9 (W9) | 缓存尾部与诊断 | 含 goal + context + tool 尾部的请求序列 | 尾部消息计数与缓存标记一致，诊断不误报，真实缓存命中数据可解释 | `tests/prompt-cache.test.ts` + `tests/desktop-harness-followup.test.ts` | PASS |
| 10 (W10) | harness 运行时复核 | 读取运行会话日志并复验 stale context 修复 | 确认已修缺陷、补充确认的运行时缺陷修复 | 日志统计 + 既有回归测试 | PASS（额外开销记入 Deferred） |
| 11 (W11) | 状态折叠摘要 | 完成一组含读取、命令、编辑与 MCP 调用的工作 | 摘要只显示查阅/命令/编辑；仅 MCP 时仍显示调用数；耗时只在运行中显示 | `tests/step-text.test.ts` + 渲染层构建 | PASS |

## Verification commands
- `npm run build:core`
- `npm run build:renderer`
- `npx tsx --test tests/auto-compact.test.ts tests/file-opener.test.ts tests/harness-tuning.test.ts tests/step-text.test.ts`
- 后续补充：并发起对应 server/plugin/UI/性能测试。

## Frozen checks
| 路径 | 为什么冻结 |
|---|---|
| 本计划新增的验收测试（实现前先写） | 验收测试先行；实现阶段不得为通过而改写断言 |
| 既有权限/路径/凭据相关测试 | 防止旁路或自定义应用打开绕过安全边界 |

## 第三批定位记录（实测结论）
### 性能（W8）
隔离窗口使用复制的真实会话数据，独立 `NEXON_HOME` 与 `--user-data-dir`，采样 CDP `Performance.getMetrics` 与进程内存：
- `mxvpihcq-4401e6`：初始加载后 JS heap 27.8MB，DOM 4525 节点，thread 49 条消息；空闲 5 秒 CPU 约 0.5%。
- 3MB transcript 的 `mxn7dsik` 副本（`mxlong01`）：首屏只加载最近轮次，JS heap 17MB，DOM 832 节点；说明主对话已有 turn 窗口。
- 打开旁路面板加载 `mxwm0l6v` 分支：API 返回 3.8MB JSON、1226 条事件；旁路 thread DOM 3904 节点，JS heap 65.5MB，渲染进程工作集约 200MB（私有约 128MB）。这是当前最直接的内存放大点，根因是旁路全量加载并渲染父历史。
- 代码仍存在流式期间风险：`thread-items.ts` 每增量复制整个 `items` 数组；`MessageScroller` 对整个内容子树做 MutationObserver 并全量查询/测量 rail 节点；`AgentCode` 的 Shiki token 缓存按条数不按字符量，长会话大量代码块会持续占用；屏幕外内容未做行级虚拟化。
- 库中现有 Web/跨平台限制：未在本次真实采样中复现 1GB 常驻，但根据事件量级与上述路径，旁路全历史 + 大量代码块/长会话流式增量是主要放大来源；优化后需同口径复测。

### 缓存（W9）
- 真实会话 `mxvpihcq`：322 次 model call，prompt 148.7M，cached 137.5M，命中约 92.4%；`mxwm0l6v` 约 92.3%，`mxsy0cjc` 约 94.9%，`mxbtk19a` 约 97.9%；短会话/worker 因冷启动等显著更低。
- 确认根因：`src/agent.ts` 的 `appendStatus()` 每轮删除旧状态行并追加到尾部。状态行在上轮位于前缀尾部，下轮被移走后其后的 assistant/tool 消息整体前移，导致 `requestPrefix` 从该位置起判 `diverged`，provider 前缀缓存也在此截断。日志中几乎每次调用出现 `diverged message N`（N 随每轮增加）与此吻合。
- 次要根因：旧实现把目标/上下文直接追加在最后一条消息后，且尾部条数只按固定假设计算；当最后一条是 user 或缺少上下文时会改写已有消息或错位缓存标记。现在 `requestMessages()` 统一去掉历史状态行，把目标、上下文、状态/计划合并为单条尾部，`cacheTailFor` 与实际追加条数一致。
- 其他因素：6 次 system 变化、2 次工具 window 变化，以及会话冷启动/模型网关缓存策略差异。
- 方案：状态行不进入请求的可缓存前缀（作为每轮尾部动态信息，保留本地持久化/恢复）；goal + context 合并为同一条尾部消息并统一计数；更新测试覆盖。

### 运行会话（W10）
- `mxvpihcq-4401e6` 日志：34 user 事件、33 turn_end、322 model_call、600 tool 事件（bash 484、ssh_exec 35、edit 27、read 19、write 12、memory 12），bash 输出约 1.48MB 单次最大 66KB，compaction 1 次，memory_extraction 31 次。
- stale context 已在 `b869773` 修复（每轮刷新 `contextText` 并有回归测试）；本会话中 106 次 `git status` 属于修复前历史行为。
- 另一个已确认运行时问题即上面的状态行重写导致缓存失效；单轮 125 次 model call / 249 个工具也显示长回合的重复探查放大了消耗。
- 未发现新的权限或数据正确性缺陷。记忆提取每轮额外调用模型与大型工具输出的成本登记为后续优化，暂不扩大本轮范围。

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 服务端历史分页 | 先实测长会话渲染热点，可能不需要改接口 | W8 测出加载/状态为根因时 |
| Anthropic 长 TTL 缓存 | 成本上升且非默认需求 | 真实缓存分析确认 TTL 是主要 miss 原因时 |
| 记忆提取合并/跳过 | 需先确认调用成本与实际收益 | W10 复核后 |
| 状态层 `items` 行级共享 | 真实采样显示主会话初始堆 17–28MB，旁路全历史才是主要放大点；先看修复后长会话是否仍需 | 修复后真实长会话 profile 仍偏高时 |
| 服务端历史分页 | 主对话已有 turn 窗口，旁路过滤后返回量大幅下降 | 首屏 `/api/session` 仍慢时 |

## Rollback
- 压缩默认值、设置默认值可通过恢复配置/回退设置读写逻辑回滚。
- 自定义应用打开是新增可选设置，默认仍为 `system`，回退只需不选择自定义项。
- 旁路只读门控可按分支配置回滚，但不得回滚到允许写代码的路径；历史过滤可单独回退展示层。
- 性能优化按阶段提交/回退，避免同时改动多个层次导致不可定位。

## 实施与验证记录（2026-12-21）
- 内核与渲染层构建：`npm run build:core`（exit 0）、`npm run build:renderer`（exit 0）。
- 测试（均 exit 0）：`tests/prompt-cache.test.ts` 5/5；`tests/harness-tuning.test.ts` 11/11；`tests/auto-compact.test.ts` 20/20；`tests/desktop-harness-followup.test.ts` 5/5；`tests/file-opener.test.ts`、`tests/settings-entries.test.ts`、`tests/settings-strings.test.ts`、`tests/context-accounting.test.ts` 25/25；压缩/派生/旁路相关 74/74；`tests/renderer-perf.test.ts` 4/4；`tests/step-text.test.ts`、`tests/thread-rows.test.ts` 等通过。`tests/component-messages.test.ts` 中 approvalCard 失败为已知基线问题。
- 真实隔离窗口（复制会话 + 独立 `NEXON_HOME` 与 `--user-data-dir`）：
  - 设置页默认压缩阈值显示 `90%`，打开方式下拉含「选择应用…」；服务端 `/api/settings` 返回 `auto_compact_threshold: 90`。
  - 旧旁路分支 `mxwm0l6v` 的 `/api/sessions/<side>` 历史由 1226 条降为 30 条（仅分支本身事件）；真实窗口打开旁路面板文本由约 54k 字符降为约 1k 字符，未出现父会话内容；入口无障碍名为「旁路提问」。
  - 真实 mock 窗口触发自动压缩时，消息区压缩行与左下角状态均显示「正在压缩上下文」，计算字号两者均为 14px；未出现「正在思考」。
- CDP/进程实测基线：`mxvpihcq` 初始 JS heap 27.8MB、DOM 4525 节点、空闲 CPU≈0.5%；3MB transcript 首屏 JS heap 17MB、DOM 832 节点；旁路旧历史 3.8MB/1226 事件时 JS heap 65.5MB、DOM 3904、渲染进程工作集≈200MB。修复后旁路响应降至约几 KB 级（30 条事件），不再渲染全量历史。
- 保留观察项：`thread-items` 全量数组复制、每轮记忆提取调用、超大工具输出、服务端历史分页暂列 Deferred。
- 复审批次补充：
  - 旁路 controller 的全部直连 provider 调用（摘要、命名、记忆提取）统一传 `disableNativeSearch`；旁路跳过命名、记忆提取与自动任务完成回调，controller 级测试确认主回复之外无辅助模型调用。
  - 旁路 `context()` 在 transcript 被折叠/编辑后按首条继承消息对象识别前缀，不再按过期索引切片；`tokens/shown` 只计可见消息，`actual` 返回 null。
  - 自定义应用路径校验拒绝 C1 控制字符、LRM/RLM/ALM 与行分隔符；空路径回退与 editor 分支共用目标路径控制字符检查；旁路边界校验覆盖全部字段。
  - 旧状态行（无 `status` 标记）完整形态识别新增回归测试；跨平台路径断言按宿主平台区分。
- 状态折叠摘要收敛：已完成运行组只列具体工作，`groupSummary` 不再把通用工具调用与查阅/命令/编辑并列（仅当没有具体工作时保留调用数），中文文案去掉重复「已」，`StepGroup` 耗时仅在运行中显示。
- 最终构建与定向测试（exit 0）：`build:core`、`build:renderer`；`desktop-harness-followup`/`step-text`/`prompt-cache` 15/15；`native-search`/设置/国际化/渲染性能/分叉 51/51；类型检查均通过。
- 真实隔离窗口复核状态折叠：打开 `mxvpihcq-4401e6` 后目标运行组显示「查阅 2 项，执行 6 条命令，编辑 1 个文件」，已完成组的 `group-elapsed` 数量为 0；旧会话中仅含通用工具的运行组仍保留「调用 N 个工具」兜底。
- 设置页自动压缩阈值默认项文案改为「默认 · 90%」（六语言同步），`settings-strings`/`settings-entries`/`i18n` 测试 14/14 通过，渲染层类型检查与构建通过。
- 展开的运行输出改为独立样式面板（圆角 14px、1px 边框、浅色底、max-height 256px 独立滚动，命令区与输出区分隔），JSON 输出着色；真实隔离窗口展开命令行确认面板与命令/输出两区渲染，窗口与服务已关闭。
- 运行增长期渲染降耗：长命令输出不再按 bash 做整段语法分词，超过 4 万字符跳过高亮，纯文本/超长输出按单文本节点渲染，`stripAnsi` 结果按输出内容缓存；`renderer-perf` 4/4 与 `step-text` 3/3 通过，渲染层类型检查与构建通过。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
