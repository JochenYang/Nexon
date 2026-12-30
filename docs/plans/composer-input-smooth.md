# 输入框光标平滑与中文组合输入可见

- Status: done
- Plan date: 2026-12-29
- Risk: medium

## Goal / Why
让主输入框在移动光标、连续输入与中文输入法组合阶段保持光标和文字稳定可见：组合态期间输入只停留在 textarea DOM 与本地状态，不触发 `App` 根组件重渲染；组合结束后合并发布一次正文；面板键盘拦截区分组合态；自绘光标以 75ms 滑行 + 420ms 呼吸闪烁跟随光标。

## Scope
- Must-have: `PromptInput` 输入/光标/组合态本地化（非受控 textarea + 外部 `value` 同步）；组合态不向父级发布正文与光标；`compositionend` 合并发布（组合期间到来的外部值延后生效）；`ConversationComposer` 两处 `onKeyDownCapture` 与 `PromptInput` 键盘处理加组合态守卫；普通文本光标移动不再触发父级 `setDraftCaret`；`onScroll` 仅在显示预测时更新状态；平滑光标浮层（镜像测量完整正文、隐藏原生光标、reduced-motion/forced-colors/blur/非折叠选区回落）。
- Out of scope: 不改用 contenteditable/Lexical；不新增依赖；不改斜杠/提及面板语义；不改其他输入框。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 改用 contenteditable/Lexical 重写输入框 | 需新增运行时依赖并重写输入框与光标/选区逻辑，改动面与风险过大 |
| 只改 `PromptInput` 组件内状态 | 每个按键仍经 `setDraft` 重渲染 `App` 根组件，输入手感与目标体验差距明显（用户反馈「输入不流畅」） |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 新增纯函数模块 `desktop/renderer/src/lib/composer-input.ts`（组合态发布合并、光标是否需要上报、chip 前缀光标换算、`smoothCaretRect` 边界）与验收测试 `tests/composer-input.test.ts` | [x] |
| W2 | P0 | `PromptInput` 改为本地状态 + 非受控 textarea，组合态期间不调用父级 `onValueChange` / `onCaretChange`，`compositionend` 发布最终正文；外部 `value` 同步、组合期间外部值延后生效、`selectionRequest` 在组合结束后消费 | [x] |
| W3 | P0 | 键盘组合态守卫：`PromptInput` 的 `handleKeyDown` / chip Backspace，`ConversationComposer` 两处 `onKeyDownCapture` | [x] |
| W4 | P1 | 光标上报收敛：仅文本变化或进入/离开 `/` `@` `$` 词元时调用 `onCaretChange`；`onScroll` 仅在显示预测时更新 | [x] |
| W5 | P0 | 抽出 `ConversationComposer` 子组件持有实时草稿、光标、斜杠/提及/团队面板与键盘捕获；`App` 只保留实时 `draftRef` 与空/非空布尔，外部替换经 `ComposerHandle`，普通打字与光标移动不再重渲染 `App` | [x] |
| W6 | P1 | 提及词元字符集与 `mentions.ts` 对齐（`@[^\s@]*`），补充路径与中文提及的光标上报用例 | [x] |
| W7 | P0 | 平滑光标：镜像完整正文 + 标记测量、75ms 缓动跟随、420ms 后闪烁、`caret-transparent` 隐藏原生光标；越界/非折叠选区/降低动效/强制色/blur 回落原生光标 | [x] |
| W8 | P1 | 外部替换统一同步光标：无 caret 的 `setDraft` 走 DOM 回写并上报光标；`placeDraft` 把完整草稿偏移换算为显示偏移；`fullDraftCaret` 复用同一 chip 前缀判定 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1–W8 | 条目全 [x]，Test plan 全 PASS，`tsc -b` 与 `build:renderer` 通过，advisor 复审与 `reviewer` 终审完成 |
| 2 | 复审修正 | advisor 复审 3 个 P1 风险已修复并复验，`reviewer` 终审 approve |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 组合态输入不发布正文与光标，组合结束合并提交 | added | `desktop/renderer/src/components/agents/prompt-input.tsx` |
| 键盘拦截区分组合态 | modified | `desktop/renderer/src/components/agents/conversation-composer.tsx`、`desktop/renderer/src/components/agents/prompt-input.tsx` |
| 普通文本光标移动不触发父级重渲染 | modified | `desktop/renderer/src/components/agents/prompt-input.tsx` |
| 实时草稿与浮层面板归 composer，打字不重渲染页面根组件 | modified | `desktop/renderer/src/components/agents/conversation-composer.tsx`、`desktop/renderer/src/App.tsx` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 组合态发布合并 | composing=true 连续多次 nextText，再 composing=false | 组合期 publish 全为 null 且 pendingComposition=true；结束后 publish 一次最终文本；普通输入每次发布 | `npx tsx --test tests/composer-input.test.ts` | PASS |
| 2 (W1) | 光标上报判定 | 纯文本、`/`、`@`、`$` 词元前后光标 | 仅词元内或离开词元时需要上报 | 同上 | PASS |
| 3 (W1) | chip 前缀光标换算 | 输入使 `/goal ` 成为 chip 前缀 | 显示光标 = 完整光标 - 前缀长度，且不为负 | 同上 | PASS |
| 4 (W2) | 组合态不调用父级回调 | 读源码断言 `PromptInput` 含 composition 处理且组合态不调用 `onValueChange` | 源码断言通过 | 同上 | PASS |
| 5 (W3) | 键盘守卫 | 读源码断言 `ConversationComposer` 两处捕获与 `PromptInput` 键盘处理在 `isComposing` 时返回 | 源码断言通过 | 同上 | PASS |
| 6 (W4) | 光标上报与滚动收敛 | 读源码断言 `reportCaret` 走词元判定、`onScroll` 仅 `ghost` 时更新 | 源码断言通过 | 同上 | PASS |
| 7 (W1, W6) | 提及词元边界 | `@dir/sub` 中部、`@文档` 中部光标上报 | 均判定为需要上报 | `npx tsx --test tests/composer-input.test.ts` | PASS |
| 8 (W5) | 草稿归属 | 读源码断言 `App` 无 `const [draft, setDraft]`，composer 持有并使用 `onDraftChange` / `useImperativeHandle` | 源码断言通过 | 同上 | PASS |
| 9 (W5) | 打字与方向键不重渲染页面 | 真实窗口渲染计数：稳态输入 20 字、按 10 次左方向键 | 页面根组件渲染次数增量 0（仅空/非空翻转 1 次） | CDP 探针（`.devflow/tmp/composer-probe.mjs`） | PASS |
| 10 (W2, W3, W5) | 真实窗口组合输入与面板 | 输入 `/` 打开面板 → `imeSetComposition("nihao")` → 组合中按 Enter → 提交 `你好`；外部填入；选 `/goal` 显示 chip 后继续输入 | 候选文字可见、父级未发布中间态、组合中 Enter 不选命令、提交后同步、工具栏 slot 正常渲染、chip 正常 | CDP 探针 18/18 | PASS |
| 11 (W7) | 平滑光标 | 聚焦、按左方向键、blur | 聚焦时绘制光标显示并隐藏原生光标（`.caret-transparent` 在构建 CSS 存在）；移动后 transform 变化；blur 恢复原生光标；非折叠选区/降低动效回落 | 探针 + `smoothCaretRect` 单测 | PASS |
| 12 (W2, W8) | 复审 P1 风险 | 组合期间外部填入、软折行镜像、外部填入后光标 | 外部值延后生效、镜像保留完整正文、外部替换同步光标 | 代码修复 + `tsc -b` + 27 项定向测试 + 探针 18/18 | PASS |

## Verification commands
- `npx tsx --test tests/composer-input.test.ts`
- `cd desktop/renderer && npx tsc -b`
- `npm run build:renderer`
- `npm run lint:rules`

## Frozen checks
| 路径 | 为什么冻结 |
|---|---|
| `tests/composer-input.test.ts` | 验收测试；实现阶段不得修改断言以迁就实现 |

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 组件级行为测试（替代源码正则断言） | 需要为 composer 加 DOM 测试环境；当前以纯函数单测 + 可重复 Electron CDP 探针覆盖 | 下次重构 composer 或引入组件测试框架时 |
| 光标镜像样式从 `getComputedStyle(textarea)` 动态同步 | 当前镜像与 textarea 的 `pt-1.5 px-0 text-sm leading-6` 一致，探针实测偏差很小；动态同步可防止未来 className 改动失配 | 给输入框加横向 padding、自定义行高或宽度时 |
| 面板捕获层对 `keyCode === 229` 的兜底 | Chromium 实测 `isComposing: true` 能挡住；极少数 IME 事件 `isComposing=false` 仅理论风险 | 出现非标准 IME 误触报告时 |

## Rollback
仅改 `App.tsx`、`PromptInput`、新增 `ConversationComposer` 与纯函数/测试，可直接 `git revert` 本次提交；无数据与协议变更。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1 | 2026-12-29 | `tsc -b` exit 0；`build:renderer` exit 0；27/27 定向测试；`lint:rules` PASS；CDP 探针 18/18 | 实现完成 |
| 2 | 2026-12-29 | advisor 复审 3 个 P1（组合态覆盖外部草稿、软折行镜像错位、外部替换后父级光标不同步）已修复；`reviewer` 终审 approve（0 阻塞） | 复审修正完成 |
