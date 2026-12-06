# 推理等级与模型能力取自供应商自己的模型列表

- Status: done
- Plan date: 2026-12-06
- Risk: medium（改服务端路由的返回形状与 `efforts` 的语义）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目。`[~]` 表示已改未审，`[x]` 表示已验证并通过审查。

## Goal / Why
用户 2026-12-06 反馈：模型的推理等级适配不对（HY3、HY4 只支持一个等级；DeepSeek 4.1 Flash 只支持 low/high/max），并且问 composer 的模型选择为什么和供应商管理对不上。

查到的事实：
- 供应商自己的 `/models` 已经返回每个模型的能力：`reasoning`、`reasoning_levels`、`supported_reasoning_levels`、`context_window`、`context_length`、`max_output_tokens`、`modalities.input`；`auto/hy4flash-free` 是 `["high"]`，`auto/hy3` 是 `["none","low","high"]`，`auto/deepseek-v4.1-flash` 是 `["none","low","high","max"]`。
- `src/providers/discovery.ts` 只保留模型 id，上面这些字段全被丢掉，所以档案里的模型没有任何等级，composer 的推理轨道对所有模型都给全部等级。
- `none` 是「不推理」，不是等级；Nexon 的轨道本来就有「模型默认」（不发送 `reasoning_effort`）表示不推理。
- models.dev 同一模型在不同供应商下给的等级互相矛盾，只能当兜底。
- 服务端已经做到「模型没声明的等级不发送」（`src/provider.ts`），只是「空数组」现在被当成「全部等级」。

用户 2026-12-06 的四个选择：等级/上下文/最大输出/输入类型先取供应商、models.dev 兜底；同步时只补空字段；不支持推理的模型不显示推理轨道；composer 菜单里选中的模型写回该供应商档案的默认模型。

## Scope
- Must-have: 供应商模型列表保留能力字段并映射成 Nexon 的取值（W1）；`efforts` 空数组表示「没有等级」（W2）；models.dev 兜底也返回等级（W3）；同步只补空字段（W4）；composer 轨道按模型等级显示、没有等级时不显示（W5）；composer 选中的模型写回档案默认（W6）
- Out of scope: 供应商页顶部结构；模型行与弹窗的字段布局；`/api/models`（旧配置路径）的返回形状；工具调用能力、价格等不存进档案的字段

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 只用 models.dev | 同一模型在不同供应商下等级互相矛盾；用户的网关模型名（`auto/hy3`）也只在部分条目里出现 |
| 把供应商没列的等级也补上 | 用户明确说「DeepSeek 4.1 Flash 只支持 low high max」，补等级就是错的 |
| 把 `none` 当成一个等级 | `none` 是不推理；Nexon 已有「模型默认」表示它 |
| 同步时覆盖已有值 | 用户选了只补空字段 |
| 保持「空数组 = 全部等级」 | 这样没法表达「模型不支持推理」，用户选了不显示轨道 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 服务端：`providerModels` 之外新增带能力的解析，`GET /api/providers/:id/models` 返回 `{ models: [{ id, efforts?, contextWindow?, maxOutput?, inputs? }] }`；等级去掉 `none`、只留 `REASONING_EFFORTS` 里的值；数值接受数字或数字字符串；越界或畸形值省略；保留现有的条数上限、id 长度上限、响应体上限、错误里不带密钥与响应体 | [x] |
| W2 | P0 | 服务端：`efforts` 语义改为「缺省 = 未知（全部可选），空数组 = 没有等级（不发送 `reasoning_effort`）」；改 `resolve.ts`、`controller.ts`、`provider.ts`、`store.ts` 的注释 | [x] |
| W3 | P1 | 服务端：models.dev 兜底也返回 `efforts`（`reasoning_options` 里 `effort` 型的值去掉 `none`；`reasoning: false` → `[]`；只有 `toggle`/`budget_tokens` → 不填），`/api/model-catalog` 带上；旧缓存没有该字段时照常可用 | [x] |
| W4 | P0 | 渲染层：获取模型列表、模型弹窗的自动填充都先问供应商、再问 models.dev；档案里已有的 `efforts`/`contextWindow`/`maxOutput`/`inputs` 一律不动 | [x] |
| W5 | P0 | 渲染层：composer 菜单只列模型声明的等级；等级是空数组时不显示推理轨道 | [x] |
| W6 | P0 | 渲染层：composer 菜单里选中的模型同时写回该供应商档案的 `defaultModel`，按钮显示服务端解析出的模型 | [x] |
| W7 | P1 | 测试与验证：服务端单测、核心全量测试、渲染层检查、真实窗口走查 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3 | 服务端类型检查与全量测试通过，新测试在改前会失败 |
| 2 | W4, W5, W6 | 渲染层 tsc/oxlint/build 通过，真实窗口走查通过 |
| 3 | W7 | 一轮独立审查（只审本批 diff）通过 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 供应商模型列表只返回 id | modified | `src/providers/discovery.ts`、`src/server.ts` |
| `efforts: []` 被当成「全部等级」 | modified | `src/providers/resolve.ts`、`src/controller.ts`、`src/provider.ts`、`src/providers/store.ts` |
| models.dev 兜底不返回等级 | modified | `src/providers/model-catalog.ts`、`src/server.ts` |
| 同步模型时不带能力字段 | modified | `desktop/renderer/src/api.ts`、`settings/pages/providers.tsx`、`settings/provider-view.tsx` |
| 推理轨道对所有模型给全部等级 | modified | `desktop/renderer/src/components/model-picker.tsx` |
| 菜单里选的模型不写回档案默认 | modified | `desktop/renderer/src/App.tsx` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|---------|------|----------|------|
| 1 (W1) | 等级映射 | `reasoning_levels: ["none","low","high","max"]` | `efforts: ["low","high","max"]` | 单测 | 通过（`tests/provider-api.test.ts`） |
| 2 (W1) | 只有 none | `reasoning_levels: ["none"]` | `efforts: []` | 单测 | 通过 |
| 3 (W1) | 不支持推理 | `reasoning: false` | `efforts: []` | 单测 | 通过 |
| 4 (W1) | 供应商没说 | 没有 `reasoning` 与等级字段 | 不带 `efforts` | 单测 | 通过 |
| 5 (W1) | 数值是字符串 | `context_window: "192000"`、`max_output_tokens: "65536"` | 解析成整数 | 单测 | 通过 |
| 6 (W2) | 空数组不发送等级 | 档案模型 `efforts: []`，会话等级 `high` | 请求体不带 `reasoning_effort` | 单测 | 通过（`tests/session-model.test.ts`） |
| 7 (W3) | 目录兜底 | `reasoning_options: [{type:"effort",values:["none","high"]}]` | `efforts: ["high"]` | 单测 | 通过（`tests/model-catalog.test.ts`） |
| 8 (W4) | 只补空字段 | 档案里 `contextWindow` 已有值，网关给另一个值 | 已有值不变 | 真实窗口走查 | 通过：`auto/deepseek-v4.1-flash` 保持 1048576 / 8192 |
| 9 (W5) | 轨道 | `auto/hy4flash-free` 同步后打开 composer 菜单 | 只显示「高」 | 真实窗口走查 | 通过：`data-levels="high"` |
| 10 (W5) | 无等级 | 不支持推理的模型 | 不显示推理轨道 | 真实窗口走查 | 通过：`cursor/composer-2.5` 无轨道 |
| 11 (W6) | 写回默认 | 菜单里选一个模型，再看供应商管理 | 默认模型变成选中的那个，按钮显示它 | 真实窗口走查 | 通过 |

补充验证：核心类型检查退出码 0；全量测试 551 条（547 过、0 败、4 跳过）；渲染层 tsc / oxlint / build 通过；状态探针 13 步通过；上一批（`provider-page-fill.md`）的真实窗口走查 10 项通过。

## Verification commands
- `npx tsc -p tsconfig.json --noEmit && npx tsx --test tests/*.test.ts`
- `cd desktop/renderer && npx tsc -b --pretty false && npx oxlint && cd ../.. && npm run build`
- 状态探针：`NEXON_DESKTOP_STATES=1 NEXON_DESKTOP_MOCK=1 NEXON_DESKTOP_SHOW=1 NEXON_BIN=…/mock-service.mjs NEXON_HOME=<仓库外临时目录> node desktop/scripts/smoke.js`

## Rollback
服务端：把 `discovery.ts` 的能力解析与路由返回形状还原，`efforts` 的空数组语义还原（`resolve.ts`、`controller.ts`、`provider.ts` 各一处条件）。渲染层：同步与轨道按模型等级的分支还原。没有数据结构迁移；已存进档案的 `efforts` 在旧语义下会被当成「全部等级」。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1 | 2026-12-06 | 供应商 `/models` 实测返回（39 个模型，全部带 `reasoning_levels` 等字段）；`discovery.ts` 只保留 id | 开工 |
| 1 | 2026-12-06 | 服务端 W1–W3 完成；核心 tsc 退出码 0；全量测试 547 条（543 过、0 败、4 跳过）；新测试在改前会失败（子智能体临时还原源码验证，已恢复） | 已改未审 |
| 2 | 2026-12-06 | 渲染层 W4–W6 完成；tsc / oxlint / build 通过；真实窗口走查 13 项通过；上一批走查 10 项通过；状态探针 13 步通过 | 已改未审 |
| 3 | 2026-12-06 | reviewer 与 guard 并行审查批次 C/D 的新 diff | 进行中 |
| 3 | 2026-12-06 | 第 1 轮结论：reviewer 2 条 P2 + 若干 P3，guard 1 条 P2 + 3 条 P3；全部修复（服务端由后端子智能体改、我抽查并重跑；渲染层由我改） | 已修 |
| 3 | 2026-12-06 | 修复后复验：核心 tsc 退出码 0、551 条测试（547 过、0 败、4 跳过）；渲染层 tsc / oxlint / build；真实窗口 13 + 8 + 10 项；状态探针 13 步；含「默认 DeepSeek 三档 → 选 hy4 → 轨道只剩高」 | 已验证 |
| 3 | 2026-12-06 | 第 2 轮只审修复的新 diff（同一批 reviewer 与 guard） | 通过 |
| 3 | 2026-12-06 | 第 2 轮结论：reviewer APPROVE（全部关闭、无新缺陷）；guard PASS（1 条 P3 nit：报错文案回显两个完整 endpoint，建议只说 origin） | 已按建议改 |
| 3 | 2026-12-06 | 文案改完后复验：核心 tsc 退出码 0、551 条测试（547 过、0 败、4 跳过） | 已验证 |
