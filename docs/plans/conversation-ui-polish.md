# 主会话展示与 UI 规范一致性打磨（两批）

- Status: done
- Plan date: 2026-12-25
- Risk: low（纯渲染层样式、语义 Token 与主会话展示逻辑，不涉及内核、持久化、网络或权限边界）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该条目。

## Goal / Why

在现有暖白纸墨设计系统基础上，修复审计发现的未定义样式工具类、跨主题状态色对比度漂移、档外字号、无语言代码块缺复制按钮、图片预览去向不一致，以及主会话中已完成回合吞掉用户插话、步骤组完成后丢失耗时与 `!N` 角标缺提示等体验问题，使主会话与多主题展示更清晰一致。

## Scope

- **Batch 1（Token 修复与视觉一致性）**：
  - 将 `--color-pen-pink/blue/orange/purple/green` 改为引用语义变量 `var(--pen-*)`，在 `:root` 保持原亮色值，并在 `.dark` 及 `frost` / `moss` / `dusk` 主题中按明暗对比度校准。
  - 修复未定义的 `text-body-s`（`ChangesCard` 标题）与 `text-quaternary`（`TurnFooter` 分隔点），并修复 `provider-view.tsx` 中未定义的 `text-pen-amber`。
  - 统一 `StepRow`、`ChangesCard`、`ChangedFile` 的 diff 增删行颜色为 `text-pen-green` / `text-pen-pink`。
  - 将 `App.tsx`、`thread-steps.tsx`、`provider-view.tsx` 中的档外 `text-[11px]` 统一收敛到 `text-caption`（12px），`StepGroup` 吸顶层改用 `z-(--z-raised)`。
  - 统一图片点击行为：会话区图片（正文 / 用户消息 / 工具输出缩略图）统一打开**居中灯箱**（`"lightbox"`）；右侧图片面板专注**会话全部图片管理（画廊）**，点击条目同样打开居中灯箱。
  - 无语言围栏代码块（目录树 / ASCII / 纯日志）补充轻量悬停复制按钮，不渲染 `TEXT` 语言标签且不嵌套 `<pre>`。
  - 更新 `design.md` 登记 `frost` / `moss` / `dusk` 主题、`--pen-*` 暗色重校与图片预览统一规则。
- **Batch 2（主会话展示体验）**：
  - 新增 `turnProcessFolds()`（保留原 `turnProcessFold()` 兼容既有契约）：已完成回合折叠过程时，将运行中插话（`user`）保留在主时间线上，仅折叠插话之间与最终回复前的过程段。
  - `StepGroup` 完成后保留大于 0 秒的总耗时（弱化显示，`tabular-nums`）；运行中标题由整行 `animate-pulse` 改为克制的单向扫光（复用 `lib/text-shimmer.ts`，遵循 `prefers-reduced-motion`）。
  - `TurnFooter` 诊断胶囊中的 `!N` 增加 `Tooltip` 说明（`turnPrefixChanged`）。
- **Out of scope**：
  - 不改动内核 `src/`、持久化格式或权限策略。
  - 不触碰暂存区中已有的 `runtime-efficiency-optimization` 改动，不执行 commit / push。

## Work items

| # | 批次 | 内容 | 状态 |
|---|---|---|---|
| B1-1 | Batch 1 | `index.css`：`--color-pen-*` 接入主题变量，`.dark` 与 `frost`/`moss`/`dusk` 校准 | [x] |
| B1-2 | Batch 1 | `App.tsx` / `thread-steps.tsx` / `provider-view.tsx`：修复 `text-body-s`、`text-quaternary`、`text-pen-amber`、统一 diff 增删色与 `text-caption`、`z-(--z-raised)` | [x] |
| B1-3 | Batch 1 | `thread-steps.tsx`：`PreviewImage` 与 `ReadImageFallback` 统一打开 `"lightbox"` | [x] |
| B1-4 | Batch 1 | `lib/markdown.tsx`：无语言围栏代码块补悬停复制按钮（保留单 `<pre>` 与无 `TEXT` 标签契约） | [x] |
| B1-5 | Batch 1 | `design.md`：同步多主题、`--pen-*` 与图片灯箱/画廊分工规范 | [x] |
| B2-1 | Batch 2 | `lib/thread-rows.ts` + `App.tsx`：新增 `turnProcessFolds()`，保留插话在主时间线上 | [x] |
| B2-2 | Batch 2 | `thread-steps.tsx`：`StepGroup` 完成后保留耗时，运行中改用 `text-shimmer` | [x] |
| B2-3 | Batch 2 | `App.tsx`：`TurnFooter` 的 `!N` 补 `Tooltip` 说明 | [x] |
| V1 | Verify | 补确定性测试（`tests/thread-rows.test.ts` + `tests/ui-conversation-polish.test.ts`），跑定向测试、`npm run build:renderer` 与 `npm run desktop:smoke` | [x] |

## Test plan

| # | 用例 | 预期 | 验证方式 |
|---|---|---|---|
| 1 | `turnProcessFolds` 保留插话 | 插话消息位于折叠区间之外，其余过程段按连续区间折叠；无插话时与 `turnProcessFold` 等价 | `tests/thread-rows.test.ts` |
| 2 | `markdown` 高亮与无语言复制 | `ts` 块仍输出 `TYPESCRIPT`；无语言块单 `<pre>`、无 `TEXT` 标签、含复制按钮 | `tests/markdown-highlight.test.ts` + `tests/ui-conversation-polish.test.ts` |
| 3 | Token / 图片 / 耗时 / `!N` 契约 | 不再有 `text-body-s`/`text-quaternary`/`text-pen-amber`/`text-[11px]`（三目标文件）；`--color-pen-*` 绑定主题变量；`PreviewImage` 统一 `"lightbox"`；`StepGroup` 完成后保留耗时且不用 `animate-pulse`；`!N` 含 `Tooltip` | `tests/ui-conversation-polish.test.ts` |
| 4 | 构建与冒烟 | `npm run build:renderer` 退出码 0；`npm run desktop:smoke` 返回 `ready: true` | 命令实测 |

## Phase log

| 日期 | 证据 | 结论 |
|---|---|---|
| 2026-12-25 | `npm run build:renderer` 通过（744ms）；`thread-rows` + `ui-conversation-polish` + `markdown-highlight` + `changes-open` + `file-opener` 全过；隔离 Electron 窗口实测截图验证 `warm light`、`warm dark`、`dusk dark`、插话保留主时间线、折叠组保留耗时（`6 秒` / `5 秒`）、无语言代码块复制按钮、无嵌套 `<pre>`、`!2` 胶囊及工具图片点击打开居中灯箱（实测中顺手发现并修复了 `ImageLightbox` 亮色 `bg-background/80` 发白雾的问题，改为 `bg-scrim backdrop-blur-sm`）。 | done |
