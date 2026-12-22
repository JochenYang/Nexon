# 内置技能自动触发与插件创建器

- Status: done
- Plan date: 2026-12-22
- Risk: medium（系统提示词、内置工具与插件安装路径）

## Goal / Why
让内置技能在用户用中文或英文提出匹配请求时被模型主动加载，而不是等用户手动点名；同时给插件系统补一个内置创建器，让模型能在工作区写草稿、校验、预览并安装 Nexon 插件，安装后默认关闭由用户确认启用。

## Scope
- Must-have:
  - 5 个既有内置技能（`ui-design`、`svg-diagram`、`gui-drawing`、`verify-work`、`simplify`）改为中英双语「何时使用」描述、明确排除边界，并新增内置路由提示行。
  - 新增内置技能 `plugin-creator` 与内置工具 `plugin`（`validate` / `preview` / `install`）；`install` 以预览摘要绑定内容，装好默认关闭，策略上按写操作处理。
  - 「更新已就绪」提示移到标题栏下方并留间距。
- Out of scope:
  - 不做自动启用插件、不提供从 URL 直接安装到工作区之外的入口。
  - 不改技能目录预算与冻结窗口机制。

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 重写 5 个内置技能描述与 whenToUse，中英双语触发词 + 负向边界 | [x] |
| W2 | P0 | 技能提示词头部强化「先 skill_search/read 正文再动手」，加入仅列出在场内置技能的固定路由行 | [x] |
| W3 | P0 | 新增 `plugin-creator` 内置技能与 `plugin` 工具，支持校验、预览、按 digest 安装且默认关闭 | [x] |
| W4 | P0 | `plugin` 工具接入工具注册、策略门（validate/preview 只读，install 按模式）与 Agent 内置工具执行 | [x] |
| W5 | P1 | 更新就绪 toast 位于标题栏下方 `2.25rem + 0.75rem` 处 | [x] |
| W6 | P1 | 单元测试、类型检查、构建、真实窗口探针与文档同步 | [x] |
| W7 | P1 | 六语言 README、AGENTS.md、源码注释与相关文档不再使用「精简/极简」定位词，改为成熟 runtime agent 表述 | [x] |
| W8 | P0 | 审查修复：中文技能名精确查询回归、plugin 预览 agentProblems、技能文档字段与上限、staging digest 复核、测试边界 | [x] |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 | 技能描述与路由 | 列出内置技能并渲染 `skillPrompt` | 描述含中英触发词且 ≤300 字符；路由行指向在场内置技能，空列表无路由行 | `tests/plugin-creator.test.ts` | PASS |
| 2 | 技能检索与预算 | 中文/英文查询、精确技能名、紧预算目录 | 精确名优先命中；catalog 预算内不丢用户技能；D1/D2 既有断言 | `tests/borrowings-3-phase6.test.ts`、`tests/skill-catalog-window.test.ts`、`tests/skill-expand.test.ts` | PASS |
| 3 | 插件工具主流程 | 工作区草稿 validate → preview → 无 digest install → install → 再次 install | 前两步成功；无 digest 拒绝；安装成功且 `enabled === false`；重复安装拒绝 | `tests/plugin-creator.test.ts` | PASS |
| 4 | 路径与 manifest 边界 | `../outside`、绝对路径、穿目录、缺 version、外部链接目录 | 全部拒绝且不安装 | `tests/plugin-creator.test.ts` | PASS |
| 5 | 预览后改动 | preview 后修改草稿再 install | 因内容改变拒绝，不留下插件目录 | `tests/plugin-creator.test.ts` | PASS |
| 6 | 策略与工具注册 | plan/confirm/autonomous 下的 plugin 动作、只读判断、首轮工具清单 | validate/preview 只读允许；install 分别 deny/ask/allow；首轮工具含 plugin | `tests/plugin-creator.test.ts`、`tests/tools-registry.test.ts` | PASS |
| 7 | 相关测试集 | 技能、插件、工具、策略、会话接线 | 全部通过 | `npx tsx --test` 定向 217 项 | PASS |
| 8 | 更新提示位置 | 真实窗口中触发更新就绪 toast 并测量位置 | 标题栏底 36px、toast 层顶 48px、间距 12px，fixed | `.devflow/builtin-skills-and-plugin-creator/toast-probe.mjs` | PASS（gap 12，computedTop 48px） |
| 9 | 插件创建闭环 | 真实窗口发送英文请求，脚本模型依次调用 skill_search/write/plugin validate/preview/install | 首请求含双语路由与 `plugin` 工具；插件安装到 `~/.nexon/plugins`，`enabled: false`，草稿保留 | `.devflow/builtin-skills-and-plugin-creator/plugin-probe.mjs` | PASS（tools: skill_search, write×2, plugin×3） |
| 10 | 中文精确技能名 | `searchSkills` 查询等于中文技能名 | 只返回该技能 | `tests/skill-search.test.ts` | PASS |
| 11 | 跳过 agent 预览 | 草稿含与内置重名的 agent 文件 | 预览列出 skipped agent 行 | `tests/plugin-creator.test.ts` | PASS |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `npm run build:core`
- `npm run build:renderer`
- `npx tsx --test tests/plugin-creator.test.ts tests/builtin-skills.test.ts tests/skill-expand.test.ts tests/borrowings-3-phase6.test.ts tests/skill-catalog-window.test.ts tests/tools-registry.test.ts tests/policy-credential-metadata.test.ts`
- 按用户补充要求，六语言 README、AGENTS.md、源码注释与相关文档移除「精简/极简/small kernel」定位措辞，统一为成熟 runtime agent 表述。
- 真实窗口探针：隔离 `NEXON_HOME` 与 `--user-data-dir`，验证更新提示位置与工作区插件创建流程。
- 定向测试：`npx tsx --test tests/borrowings-3-review-fixes-2.test.ts tests/harness-tuning.test.ts tests/lazy-tools.test.ts tests/memory-tool.test.ts tests/unit.test.ts tests/plugin-creator.test.ts tests/borrowings-3-phase6.test.ts`（69 pass）；全量 `npm test -- --test-force-exit`（2298 tests / 2288 pass / 0 fail / 10 skipped，exit 0）、`npx tsc -p tsconfig.json --noEmit`（exit 0）、`npm run build:core`（exit 0）、`npm run build:renderer`（exit 0）。
- 独立审查修复：补回中文技能名精确查询分支与测试；`plugin` 预览输出被跳过的 agent 文件；技能文档修正 `composerIcon` 与单文件 5 MiB / manifest 1 MiB 限制；`pluginAgentsHook` 抽到 `subagents.ts` 供工具与服务端共用；安装/更新在复制后的 staging 上再校验一次 digest，避免预览后源文件被改动。安全审查代理因超时由主会话停止，未单独产出报告；已自查路径边界、digest 绑定、默认关闭、策略门与只读子代理排除。
