# 会话体验优化待办（折叠、长链、来源、设置宽度、斜杠位置）

- Status: done
- Plan date: 2026-12-31
- Risk: medium（涉及轮次折叠、Markdown 链接呈现、子智能体来源语义、设置页布局与输入框命令插入；五项互相独立，可分批落地）

> 状态列是唯一进度源：每项完成后把对应 Work item 改为 `[x]` 并在 `.devflow/session-ux-todo/` 记验证。

## Goal / Why

记录用户在 2026-12-31 提出的 5 个会话体验问题，附定位结论与最小改法，后续按批开工。问题来自真实会话 `mybn7q4n-658a47` 与真实窗口截图。

## Scope

- Must-have: 五项问题各自的根因与最小改法、验收标准，逐项可独立完成
- Out of scope: 一次改完五项；重做折叠/来源的既有架构；引入新依赖

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 后台任务通知后整轮不折叠 | 推理与工具过程仍应折叠，只保留正文 |
| 用第三方短链服务缩短 URL | 外发链接、不可控；本地渲染时缩短显示即可 |
| 只改前端把斜杠命令留在原位 | 服务端只识别行首的 `/name`、`$skill`、`@agent:name`，只改前端会让命令失效 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 后台任务结束后的正文不再被折叠：会话 `mybn7q4n-658a47` 的 `task_notice` 轮次里产生了两条 assistant 正文（选项列表 + 再次询问），`desktop/renderer/src/lib/thread-rows.ts` 的 `turnProcessFolds` 仅保留最后一条 assistant 回复，把前一条含选项的正文当成过程收进折叠块。改法：通知轮次的所有 assistant 正文都留在时间线，只折叠推理与工具过程；补「通知后连续两条回复」回归测试 | [x] |
| W2 | P1 | 超长 URL 的可见文本缩短：`desktop/renderer/src/lib/markdown.tsx` 的组件映射没有 `a`，GFM 自动链接直接把整条 URL 当可见文字（`App.tsx` 的 `ReactMarkdown` 调用于普通与流式回复）。改法：为 Markdown 增加链接渲染器，仅当可见文字等于长 URL（如仅域名以外的部分或总长超过阈值）时缩成域名 + 简短路径，跳转地址与已有 Markdown 链接标题保持不变 | [x] |
| W3 | P1 | 子智能体「来源」只保留外链：主会话 `desktop/renderer/src/lib/turn-sources.ts` 的 `collectTurnSources` 只接受工具事件里的 http(s) 地址；子智能体详情（`App.tsx` 的 `SubagentTrace`）逐行渲染 `ThreadItem`，共享 `ReplyRow` 又通过 `answerCitations` 从正文提取本地文件路径（`App.tsx:290-305`、`6755-6792`）作为 `StreamingResponse.sources` 展示，绕过了轮次级过滤。改法：移除回复级文件引用作为来源的传递，子智能体详情复用 `collectTurnSources`，与主会话一致只展示工具产生的外链（`fetch`、`websearch`） | [x] |
| W4 | P1 | 子智能体设置抽屉不挤压模型名：`desktop/renderer/src/settings/pages/subagents.tsx` 抽屉固定 `w-[640px]`，供应商/模型/推理强度为 `sm:grid-cols-3` 等宽，长模型名（如 `codex/gpt-6.3-astra`）在窄列换行，下拉面板宽度也贴合触发器。改法：模型列优先的非等宽布局（或局部加宽抽屉），下拉菜单按内容宽度展开、选项单行显示，窄容器退回纵向排列 | [x] |
| W5 | P1 | Composer 斜杠命令/技能/子智能体按光标原位插入：`desktop/renderer/src/components/agents/conversation-composer.tsx` 的 `insertSlashToken` 与 `pickSkill` 主动把 token 移到草稿首位，因为服务端 `src/controller.ts` 的 `expand()` 只识别行首的 `/name`、`$skill`、`@agent:name`；普通文件提及（`lib/mentions.ts`）已支持原位替换并恢复光标。改法：编辑阶段统一原位插入并恢复光标；发送阶段把「明确选择的调用」（命令/技能/子智能体）转换为服务端可识别的形式，避免只改前端导致命令失效 | [x] |

## 定位记录

- W1 证据：`~/.nexon/sessions/mybn7q4n-658a47/log/journal.jsonl` 第 49 行 `task_notice`、第 60 行选项列表回复、第 63 行再次询问回复、第 65 行轮末；`thread-rows.ts` 的 `opensNoticeTurn`/`staysOnTimeline` 让通知开新轮，但 `turnProcessFolds` 只留最后一条 assistant。
- W2 证据：`markdown.tsx:73-137` 无 `a` 覆盖；`App.tsx:6764-6782` 使用 `ReactMarkdown` + `remarkGfm`。
- W3 证据：`turn-sources.ts:56-70` 仅 `kind === "tool"` 且 URL 为 http(s)；`App.tsx:5428-5450` 附近 `ReplyRow` 传 `sources={citations}`（`answerCitations` 输出文件引用）。
- W4 证据：`subagents.tsx:529-536`（抽屉宽度）、`683-723`（三列等宽 `sm:grid-cols-3`）。
- W5 证据：`conversation-composer.tsx:439-493`（前置 token 与 `pickSkill`）；`src/controller.ts:1704-1745`（`expand()` 只认行首）。

## Verification commands

- `npm run build:renderer`（W1–W4 渲染层改动）
- `npm run build:core`（W5 服务端展开）
- `npx tsx --import ./tests/fixtures/test-isolation.ts --test tests/thread-rows.test.ts tests/markdown-link-label.test.ts tests/composer-input.test.ts tests/mentions.test.ts tests/skill-expand.test.ts tests/turn-sources.test.ts tests/subagents-ui.test.ts tests/subagent-rows.test.ts`
- 真实窗口探针：`node .devflow/tmp/session-ux-probe.cjs`（真实 `~/.nexon` + 独立 user-data，打开会话 `mybn7q4n-658a47` 验收五项）

## 验收标准

- [x] W1：真实窗口中，后台任务结束后含选项列表的回复完整显示在时间线，不被收进「已完成」折叠块（probe：choices=1、second=2、noticeLine=true）
- [x] W2：会话中长 URL 显示为简短的文本超链接，点击仍打开原始地址（probe：显示 `creator.douyin.com/creator-micro/…`，href 198 字符原地址）
- [x] W3：子智能体详情的「来源」只出现外链查询/调用的链接，不再出现本地文件；主会话行为保持不变（probe：subagent 回复无「条来源」页脚，来源块只含外链；`tests/turn-sources.test.ts` 通过）
- [x] W4：子智能体设置抽屉中长模型名不再换行、下拉可完整阅读（probe：抽屉 720px，模型值高 22px 单行，选项 32px 且 `white-space: nowrap`）
- [x] W5：在已有文本之后选择 `/command`、`$skill` 或 `@agent:name`，插入在光标处且发送后命令仍生效（probe：`让 @agent:advisor ` 原位插入；`tests/skill-expand.test.ts` 覆盖句中 `$skill`、`/command`、`@agent:name` 服务端展开）

## 验证记录

| 时间 | 内容 | 结果 |
|---|---|---|
| 2026-12-31 | 实现 W1–W5：`thread-rows.ts` 通知轮次保留全部 assistant 正文；`lib/link-label.ts` + `markdown.tsx` 的 `a` 渲染；`App.tsx` 移除 `answerCitations` 回复级文件来源、`SubagentTrace` 复用 `collectTurnSources`；`subagents.tsx` 抽屉 720px + 模型列优先 + 下拉按内容展开选项不换行；`lib/composer-input.ts` 新增 `insertPickerToken`，composer 命令/技能/@子智能体原位插入，`mentions.ts` 去掉头插参数，`controller.ts` 增加句中 token 展开与标题清理 | 定向测试 59 pass；`npm run build:core`、`npm run build:renderer`、`npm run lint:rules` 通过；真实窗口探针 8/8 PASS |
| 2026-12-31 | 独立审查（reviewer）REQUEST_CHANGES 后修复：**P1** `src/subagent-runs.ts` `traceToUiEvents` 透传经 `sanitizeUrl`/`sanitizeText` 的 `sources`（原链路丢失，子智能体外链来源永远为空）；**P2** `expandMidSentence` 重做——句中 `/command` 只取 token 之后的文字作参数、token 之前保留在展开结果前、无占位符模板保留 token 之后的文字，跳过页面侧动作命令（`/compact` 内置、`/handoff`、`/worktree`），正则不再吞英文句点并跳过行内/围栏代码，`stripPromptSyntax` 校验子智能体存在且不改写代码段；`insertPickerToken`/`insertMentionToken` 保留多行换行并修正光标；补 `traceToUiEvents → reduceEvent → collectTurnSources`、命令参数/无占位符/页面动作/句点/代码段、多行插入、Markdown 链接渲染级（SSR）测试。另按 advisor 核对更新 `docs/architecture.md` 来源语义（只读文件留在工具步骤、变更归变更卡与 Review 面板） | 定向测试 105 + 25 pass；`tsc --noEmit`、`build:core`、`build:renderer` 通过 |
| 2026-12-31 | 第 2 轮复审（reviewer + advisor）：reviewer APPROVE_WITH_COMMENTS（上一轮 P1/P2 全部关闭；新提未闭合围栏边界 P2 与 mention 空白折叠 nit）；advisor 另提：四反引号/双反引号/未闭合围栏、无效占位符 `${HOME}` 被当参数、行首未知 `@agent:`/`/command` 被清理、换行前选中后候选面板未关闭、`pickSkill` 用过期光标。修复：`codeRanges` 重写为行级围栏扫描（任意长度同字符闭合、未闭合到文末）+ 等长反引号行内扫描；`expandCommandTemplate` 记录 `usedArgs` 取代正则判断；`stripPromptSyntax` 行首校验子智能体/命令已知；composer 增加 `slashDismissed`、mention 选中后按位置关闭、`PromptInput` 新增 `reportPlainCaret` 在添加面板打开时同步真实光标；补未闭合围栏/四反引号/双反引号/`${HOME}`/行首未知名称测试 | `tsc --noEmit`、`build:core`、`build:renderer`、`lint:rules` 通过；定向测试 61 + 25 pass；隔离 home 探针 8/8 PASS |
| 2027-01-01 | 子智能体状态标记经设计 agent 重新设计并定为「纸角」：`SubagentMark` 自绘 16 网格 SVG——右上角折起的纸片 + 两只圆点墨眼（折角 `agent-shade`），按运行实例 `agentId` 分配五种中调色（`agent-coral`/`-amber`/`-teal`/`-iris`/`-slate`，新运行新色且与同会话其他运行不撞色，`send_message` 复用保持原色，`subagentFlavours`）；尺寸由外层决定（列表 24px / 会话卡片 20px / 状态条 16px，SVG `size-full`）；运行中眼睛「左看→右看→回中→眨眼」（4.2s 一轮，眨眼约 0.25s），只动眼睛 `transform`、纸片不动，减动效/应用内减弱动效静止；结束态右下角几何挖槽放徽标（完成绿勾、失败粉 ×、停止中性方块、中断橙暂停条），眼睛回正视；登记 `design.md` §4；设计稿与动效预览在 `.devflow/tmp/icon-concept/design-agent/`（`preview.html`、`direction-b-motion.gif`） | 真实窗口截图核对；`build:renderer`、`lint:rules`、定向测试 10 pass；隔离 home 探针 8/8 PASS |

## 来源语义核对（2026-12-31 用户反馈主会话仍显示文件来源）

- 结论：当前工作区源码与 `desktop/renderer/dist`（检查时为 `index-CV7n7TLt.js`，之后每次构建哈希会变）已无回复级 `answerCitations`；`read` 不产出 sources，`turn-sources` 只收 http(s) 外链，旧 journal 重放也不会重现文件来源。
- 用户截图吻合旧渲染层：`release/win-unpacked/resources/app.asar` 为 2.6.0，其 `desktop/renderer/dist/assets/index-CZEFg-9-.js` 仍从回复正文正则提取 `path:line`（最多 12 条）传给 `StreamingResponse`；已发布的 3.1.1 包也早于本次改动。需要重新构建/打包或从工作区启动才能看到修复。
- 语义：只读查看的文件留在工具步骤；改动的文件在变更卡与 Review 面板；「来源」只放 `fetch`/`websearch` 的外链。`code` 子调用内嵌的外链未汇总属于既有遗漏，列入后续项，不扩大本次范围。
- 事故（2026-12-31）：真实窗口探针曾以真实 `~/.nexon` 启动测试构建，与用户正在运行的已安装版共享同一 home；两边服务 BUILD_ID 不同且空闲时会被对方 `reusable()`/`retireDaemon` 退休，已安装版 `keepServer` 重启后窗口重载到已关闭地址而白屏。已删除探针遗留的 `~/.nexon/web.json`；之后探针改用隔离 home 副本（settings/providers/trusted/projects/agents + 单会话），复验 8/8 PASS。
