# 设置与界面打磨 + 工程基线

- Status: done
- Plan date: 2026-12-21
- Risk: medium（设置页、交互与工程门禁；不改认证、支付、数据删除等高风险面）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
落地设置页/UI 审查中发现的高价值、低成本改进：设置搜索可定位到具体设置、首次无供应商有引导、窄窗口布局恢复、设置页错误可见、可访问性与设计规范一致、设置校验与恢复默认；同时补齐安全边界文档、依赖/版本门禁、测试隔离与离线网络守卫等工程底线。成功标准：每条有可验证行为与测试/探针，真实窗口走查通过，六语言文案一致。

## Scope
- Must-have: W1–W9。
- Out of scope: 设置单一 Schema 与项目级 `.nexon/settings.json`（见 `exec-protocol-and-security.md`）；App.tsx 大拆分（见 Deferred，先测量后单独计划）；原生系统沙盒（见 `product-capabilities-and-long-term.md`）。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 在设置页增加第二套搜索索引 | 已有 `settings/entries.ts` 与测试保证覆盖，复用并补 anchor/定位即可 |
| 为窄窗口新增 react 依赖 | 复用现有 `Select` 即可，与既有计划一致 |
| 用全量视觉重做替代定点修复 | 当前缺陷是行为与状态问题，改样式不能解决搜索定位、深链和错误可见 |
| 一次性拆分 `App.tsx` | 会与设置/内核改动大面积冲突，应先立基线测量与独立计划 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 设置搜索定位：点击搜索结果后滚动到具体设置行并短暂高亮；支持 page+tab/card 深链；覆盖模型页 tab、工具/团队/远程等卡片锚点；搜索项包含页面/卡片上下文 | [x] |
| W2 | P0 | 首次无供应商引导：首页空态与模型选择器在无 provider 时提供「配置模型」入口；修正六语言中指向不存在的「供应商管理」路径；`settingsTarget` 支持 `models` 页的 provider tab | [x] |
| W3 | P0 | 窄窗口设置页：恢复窄窗口分区选择器或可收起侧栏；最小窗口宽度 420px 下设置内容可完整操作 | [x] |
| W4 | P0 | 设置页加载失败可见：provider、技能、工具、团队等页面加载失败显示就地 Alert + 重试，不再静默显示空列表 | [x] |
| W5 | P1 | 可访问性与设计规范：自定义 tablist（models/tools/team/terminal/panel-tabs）补左右方向键、roving tabindex 与 `aria-controls`；panel-tabs 关闭按钮改 beUI 控件；清理页面层原生 `<button>/<input>`（隐藏 file input 记为例外） | [x] |
| W6 | P1 | 设置表单体验：`token_budget`、`compact_model` 等输入非法时不静默回退，显示字段级错误；设置行显示「已修改/恢复默认」入口；输入框错误态使用设计规范状态 | [x] |
| W7 | P1 | 默认模型/复核模型选择改为可搜索 Combobox（长模型列表），复用现有 `FontCombobox` 模式 | [x] |
| W8 | P2 | 设计文档同步：`design.md` 字体栈、设置页状态清单、段落与当前实现一致；新增/变更控件补规范 | [x] |
| W9 | P0 | 工程基线：新增 `SECURITY.md` 信任边界；`scripts/run-gates.mjs` 增依赖声明/精确版本检查；`npm test` 隔离环境（临时 `NEXON_HOME`、敏感环境变量清理、git 全局配置隔离）；测试离线网络守卫 | [x] |
| W10 | P1 | 设置页失败状态与深链测试：搜索定位、无供应商 CTA、窄窗口、页面加载失败、tablist 键盘操作均补回归测试/探针 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3, W4 | 条目全 [x]，对应 Test plan 全 PASS |
| 2 | W5, W6, W7, W8, W10 | 条目全 [x]，对应 Test plan 全 PASS |
| 3 | W9 | 条目全 [x]，对应 Test plan 全 PASS |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 设置搜索只跳转页面 | removed | `desktop/renderer/src/settings/index.tsx:166-173` |
| 设置搜索定位并高亮具体设置 | added | `desktop/renderer/src/settings/index.tsx`、`settings/entries.ts` |
| 无供应商提示指向错误路径 | modified | `desktop/renderer/src/i18n.tsx` 与 `settings/strings.ts` 六语言 |
| 窄窗口设置页无分区选择器 | modified | `desktop/renderer/src/settings/index.tsx`、`desktop/app-main.js` 最小窗口约束 |
| 设置页加载失败静默 | modified | `settings/pages/models.tsx` 等页面 |
| 自定义 tablist 缺键盘操作 | modified | `settings/pages/models.tsx`、`tools.tsx`、`team.tsx`、`panels/column-tabs.tsx`、`panels/terminal-panel.tsx` |
| 设置输入非法静默回退 | modified | `settings/pages/general.tsx` 等 |
| 测试与门禁 | added | `scripts/run-gates.mjs`、`tests/`、`SECURITY.md` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 搜索定位设置 | 打开设置，搜索「自动压缩阈值」，回车选中结果 | 页面切换到「通用」并滚动/高亮对应行 | 窗口探针 + `tests/settings-entries.test.ts` 扩展 | PASS |
| 2 (W1) | 模型页深链 | 从无供应商提示点击「配置模型」 | 打开设置到 `models` 页的 `providers` tab | 窗口探针/路由测试 | PASS |
| 3 (W2) | 无供应商空态 | 清空 providers，加载空态与模型菜单 | 出现配置入口；点击进入模型供应商；六语言文案不指向不存在的页面 | 组件测试 + 六语言字符串测试 | PASS |
| 4 (W3) | 窄窗口设置 | 将窗口缩到最小宽度 420px，逐页检查 | 侧栏换为分区选择器，内容不横向溢出 | 窗口探针 | PASS |
| 5 (W4) | 加载失败可见 | 注入 provider/技能请求失败 | 页面出现错误 Alert 与重试按钮，重试成功后恢复 | 组件/服务测试 | PASS |
| 6 (W5) | tablist 键盘 | 在模型页 tablist 按左右方向键 | 焦点与选中页切换，`aria-selected` 正确 | 组件测试/探针 | PASS |
| 7 (W6) | 输入校验 | 在 token_budget/compact_model 输入非法值并失焦 | 字段显示错误提示，值不被静默写坏 | 组件测试 | PASS |
| 8 (W7) | 模型筛选 | 在默认模型 Combobox 输入关键字 | 模型列表按关键字过滤并可选 | 组件测试/探针 | PASS |
| 9 (W9) | 工程门禁 | 运行 `node scripts/run-gates.mjs` | 依赖声明/精确版本检查通过；测试使用隔离 `NEXON_HOME` 且网络守卫拦截未授权请求 | 命令 + 测试 | PASS |
| 10 (W10) | 回归覆盖 | 运行相关定向测试与窗口探针 | 全部 PASS | 命令输出 | PASS |

## Verification commands
- `cd desktop/renderer && npx tsc -b --pretty false && npx oxlint && cd ../.. && npm run build:renderer`
- `npx tsc -p tsconfig.json --noEmit`
- `node scripts/run-gates.mjs`
- 定向测试：`npx tsx --test tests/settings-entries.test.ts tests/settings-strings.test.ts tests/<本批新增>.test.ts`
- 真实窗口探针：设置搜索、无供应商引导、窄窗口、tablist 键盘；探针脚本存 `.devflow/ui-and-engineering-baseline/`

## Frozen checks
| 路径 | 为什么冻结 |
|---|---|
| `tests/settings-entries.test.ts` 现有覆盖断言 | 防止搜索覆盖回退；新增断言可加，不得放宽旧断言 |
| `tests/settings-strings.test.ts` 六语言一致性断言 | 防止文案缺键或占位符漂移 |

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| `App.tsx`/`sidebar.tsx`/`i18n.tsx`/`settings/strings.ts` 单文件拆分 | 大范围移动会阻塞并行开发；需先测包体与启动 | 单独计划，完成基线测量后 |
| 命令面板与设置搜索统一入口 | 需要动作注册表与整体交互设计 | 与 `product-capabilities-and-long-term.md` 命令目录一起 |
| 设置页信息架构重排（25 页分组与固定/最近页） | 产品偏好未定，且影响面大 | 用户确认新版分组后 |

## Rollback
UI 改动集中在 `settings/`、`App.tsx`、`i18n.tsx`、`strings.ts` 与 `design.md`，可按文件回退；服务端深链目标扩展保持旧参数兼容。工程基线改动独立于运行时代码，`scripts/run-gates.mjs`、`SECURITY.md` 与测试夹具可单独回退，不影响现有构建。

## 已知坑
- 设置六语言词条必须同步更新并在 `tests/settings-strings.test.ts` 通过；中文界面实际页名与英文不同，改文案前先核对 `settings/strings.ts`。
- 窗口探针需使用隔离 `NEXON_HOME` 与 `--user-data-dir`，并遵守 `nexon-probe-*` 既有探针约定。
- `App.tsx` 中部分页面已有 `settingsTarget` 仅用于更新页，扩展时不要破坏托盘打开更新的旧路径。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|---|---|---|---|
| 阶段 1–3（实现） | 2026-12-21 | `npx tsc -b`（renderer）exit 0；`npx tsc -p tsconfig.json --noEmit` exit 0；`npm run build:core` / `npm run build:renderer` exit 0；`node scripts/run-gates.mjs` 6/6 PASS；`npx tsx --import ./tests/fixtures/test-isolation.ts --test tests/settings-entries.test.ts tests/settings-strings.test.ts tests/i18n.test.ts tests/panel-strings.test.ts tests/engineering-baseline.test.ts tests/harness-gates.test.ts tests/settings-schema.test.ts` 全通过 | 实现完成，待独立审查与真实窗口新探针复验 |
| 阶段 3（W10 探针） | 2026-12-21 | 新增 `desktop/scripts/settings-probe.js` 与 `tests/settings-ui-helpers.test.ts`；`node desktop/scripts/settings-probe.js` 6/6 检查通过（无供应商入口→providers tab、tablist 方向键、搜索定位滚动高亮、420px 窄窗口、provider 加载失败重试、页面无异常），无残留 daemon；`npx tsx --import ./tests/fixtures/test-isolation.ts --test tests/settings-ui-helpers.test.ts` 3/3 PASS | W10 完成，待独立审查 |
| 审查与收尾 | 2026-12-21 | `reviewer` 与 `guard` 审查（未打断）后逐项复核：修复项目 `.nexon/settings.json` 不得覆盖权限默认值、TUI 信任/重叠门禁与审批后规则复核、hook 旧式 `[` stdout 兼容、PreToolUse `updatedInput` 覆盖 code/skill/goal/team、能力抑制时禁止按名调用 `code`、profile 仅在 daemon 子进程设置一次、存储迁移并发冲突、`session-storage` 诊断与 `/api/state` 暴露、后台未读数口径、Spaces 草稿保留、工具审核拒绝事件不再带原始参数；补充回归测试。`npx tsc -p tsconfig.json --noEmit` exit 0；`npx tsc -b`（renderer）exit 0；定向测试与全量测试 2195（2186 pass / 0 fail / 9 skipped）exit 0；`npm run build:core` / `npm run build:renderer` exit 0；`node scripts/run-gates.mjs` 6/6 PASS；`npx oxlint` 0 errors；真实窗口探针 6/6 PASS 且无残留 daemon | 审查发现全部处理，计划完成 |
