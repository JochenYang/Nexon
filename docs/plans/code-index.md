# 代码索引（内置项目代码图谱）

- Status: active
- Plan date: 2026-12-29
- Risk: high（新增后台索引、权限边界、读写磁盘与打包资源；默认关闭，开启后模型可读源码）

## Goal / Why

把个人索引插件的索引与查询引擎作为 Nexon 内置能力落地：进程内按项目共享一个索引管理器与执行环境，模型通过三个只读内置工具（`code_index_lookup`、`code_index_map`、`code_index_status`）按 `file:line` 定位符号与关系，设置页「代码索引」提供开关、状态、刷新/重建、存储列表与清理，输入框状态位显示当前项目索引状态。默认关闭，用户在设置页手动开启。不做左侧栏入口。

## Scope

- Must-have:
  - 复用 codegraph 引擎（`.mjs` + `languages/` + `grammars/` + `schema.sql`）作为打包资源，保留其算法与语言覆盖（35 行语言），去掉旧宿主路径/配置/钩子/MCP transport/扩展 UI。
  - 进程内 `CodeIndexManager`（每服务一个，归属 `WebHub`）：按规范化授权工作目录建 key，同项目共享一个执行环境（worker 线程）与一个索引；构建、查询、增量同步、关闭全部走后端隔离，不阻塞服务主线程。
  - 三个只读内置工具接入注册表、权限门控、只读判定、工具禁用、延迟加载、子智能体上限、`code_only`、`tool_search`。
  - 设置项（默认 `code_index_enabled=false`）与独立设置页「代码索引」（能力分区）：开关、当前项目状态、刷新/重建、存储位置、全部索引列表、清理策略、两步确认删除。
  - 输入框状态位：就绪文件数 / 构建中百分比 / 出错 / 未开启，点击打开代码索引设置页；不加入左侧栏入口。
  - 能力检测：Node/Electron 运行时缺 `node:sqlite`、FTS5 或资源时禁用能力并说明原因，Nexon 其他功能不受影响。
  - 测试、打包资源断言、`docs/architecture.md` 与计划索引更新。
- Out of scope:
  - 左侧栏入口、右侧关系浏览面板；远程 SSH 项目索引；默认开启。
  - 向模型暴露 `storage` / `clean` / 删除其他项目索引的能力。
  - 语法包按需下载、跨机器同步。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 保留 codegraph 为独立 MCP server 随包分发 | MCP 上下文按进程 cwd/环境变量定位项目，多项目会话会串索引；权限、设置、清理、状态仍需额外桥接 |
| 把 8700 行 `.mjs` 重写为 TypeScript | 迁移面大、提取/解析/SQLite 行为易回退；保留 `.mjs` 引擎 + TS 适配层更稳 |
| 引入 SQLite npm 依赖 | 项目规则不新增运行时依赖；`node:sqlite` 在 Node 26.13.1 与 Electron 39.8.10（Node 22.22.1，ELECTRON_RUN_AS_NODE）实测可用，FTS5 与嵌套 worker 已验证 |
| 索引建在服务主线程 | `DatabaseSync` 同步调用会阻塞事件循环，构建与查询会拖慢所有会话 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 引擎入库：复制/精简 codegraph 引擎到 `resources/code-index/`（engine `.mjs`、`languages/`、`grammars/`、`schema.sql`、许可证）；清理旧宿主名称与 `.zcode` 路径，数据目录由宿主传入，项目根严格取授权目录（不向上找 `.git` 根） | [x] |
| W2 | P0 | 能力检测与打包：`src/code-index/capability.ts`（node:sqlite + FTS5 + worker + wasm 冒烟，结果缓存）；`electron-builder.yml` 增加 `resources/code-index` → `code-index` extraResources；开发/打包资源路径解析（`resourcesPath` / 仓库目录 / 环境变量覆盖） | [x] |
| W3 | P0 | 管理器与执行环境：`src/code-index/manager.ts`、`worker.ts`（每项目一个 worker 线程持有 Indexer/DB/查询上下文；请求取消、重连、崩溃恢复、全局并发构建上限 1、关闭排空）；项目范围判定（信任、本地、非家目录/盘根/临时工作区/Nexon 数据目录）；凭据与忽略文件过滤；`markDirty` 与增量刷新 | [x] |
| W4 | P0 | 工具接入：`src/tools/code-index.ts` 定义与执行（`code_index_lookup` 八种 operation、`code_index_map`、`code_index_status` 仅当前项目只读状态）；注册到 `builtinToolDefinitions`/`isBuiltinTool`/`runBuiltinTool`/`builtinToolSummaries`；`policy.ts` 只读判定、`NO_POLICY_TOOL_NAMES`、延迟工具集合、`subagents.ts` 只读上限、`agent.ts` 传 manager 与 SSH 场景隐藏（本地文件工具走远端时不提供） | [x] |
| W5 | P1 | 模型指引：工具描述写清适用场景与关系置信标记（`=`/`~`/`?`）；每会话在索引就绪/构建完成时经请求尾部附一次 ≤120 token 状态（不常驻系统提示，不重复字节数/时间戳） | [x] |
| W6 | P1 | 设置与服务 API：`settings-schema.ts` 增加 `code_index_enabled`（全局，默认 false）、`code_index_auto_index`、`code_index_min_files`、`code_index_max_files`、`code_index_max_idle_days`、`code_index_max_total_mb`（全局，项目仅可收紧 `exclude` 等经项目文件实现暂不做）；服务路由：状态、存储列表、刷新、重建、清理预览/确认；设置页读写走现有 settings 通道 | [x] |
| W7 | P0 | 桌面 UI（主智能体亲自做）：设置页 `desktop/renderer/src/settings/pages/code-index.tsx` 及 entries/strings 六语言注册、页面分发；输入框状态位（App.tsx 现有的 status chip 旁，轮询 1–2 秒仅构建中）；`api.ts` 类型；只用 beUI 与 design.md Token | [x] |
| W8 | P0 | 验收测试 `tests/code-index.test.ts` 与打包断言（见 Test plan）；`tests/packaging.test.ts` 增加 code-index 资源映射断言 | [x] |
| W9 | P2 | 文档：`docs/architecture.md` 新增代码索引模块与权限/存储边界；`docs/plans/README.md` 登记本计划；`CHANGELOG.md` 条目（实现完成后） | [x] |
| W10 | P0 | 独立审查：`reviewer` 全量审查 + `guard` 安全审查（读取范围、凭据过滤、路径边界、清理删除）；修复阻塞发现 | [x] |

## Phases

| 阶段 | 包含条目 | Gate |
|---|---|---|
| 0 引擎与运行时 | W1, W2 | 引擎可在 Node 与 Electron 运行时跑通 FTS5 + TS wasm 提取与查询；打包资源映射断言通过 |
| 1 管理器与工具 | W3, W4, W5 | 隔离/共享/权限/增量/关闭测试通过；工具在脚本化会话中可调用且受门控约束 |
| 2 设置与界面 | W6, W7 | 设置页与状态位在真实窗口可用（默认关闭、开启后建索引、可刷新/清理） |
| 3 测试与文档与审查 | W8, W9, W10 | 全部验证命令通过；独立审查无阻塞发现 |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| 内置工具定义与执行 | added | `src/tools/index.ts`、`src/tools/code-index.ts` |
| 工具只读判定与策略名单 | modified | `src/policy.ts`、`src/tool-policies.ts` |
| 子智能体工具上限 | modified | `src/subagents.ts` |
| Agent 工具装配与模型提示 | modified | `src/agent.ts`、`src/prompt.ts` |
| 服务生命周期与 API | modified | `src/server.ts`（`WebHub`）、`src/cli.ts`、`src/tui.ts` |
| 设置 schema | modified | `src/settings-schema.ts` |
| 设置页与输入框状态位 | added | `desktop/renderer/src/settings/`、`desktop/renderer/src/App.tsx`、`desktop/renderer/src/api.ts` |
| 打包资源 | modified | `electron-builder.yml` |
| 代码索引引擎 | added | `resources/code-index/`、`src/code-index/` |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W3) | 未信任/临时/家目录/盘根不索引 | 管理器请求这些目录的状态与查询 | 不建索引目录、不读取源码，返回明确原因 | `tests/code-index.test.ts` | PASS |
| 2 (W3) | 授权根不上溯 | 信任仓库子包目录，查询兄弟包专属符号 | 不返回兄弟包符号与正文 | `tests/code-index.test.ts` | PASS |
| 3 (W3) | 同项目共享与跨项目隔离 | 两个会话打开同一临时项目、另一个项目 | 同项目一个 worker/一次构建；不同项目结果互不可见 | `tests/code-index.test.ts` | PASS |
| 4 (W1) | 增量更新 | 建索引后修改/新增 TS 文件并 markDirty/ensureFresh 或查询 | 新符号可见，删除文件消失 | `tests/code-index.test.ts` | PASS |
| 5 (W4) | 工具定义与门控 | 检查 builtinToolDefinitions、isBuiltinTool、isReadOnlyToolCall、NO_POLICY、tool_search、子智能体 explore 上限、disabled_tools、code_only | 工具出现且只读、可延迟加载、禁用后不可调用、SSH 远程会话隐藏 | `tests/code-index.test.ts`、`tests/tools-registry.test.ts` | PASS |
| 6 (W4) | 工具查询闭环 | 临时 TypeScript 项目运行 lookup(search/symbol/callers/callees/impact/outline/cycles/affected)、map、status | 输出含精确 file:line；body=true 只读项目内非凭据文件；status 无删除/存储参数 | `tests/code-index.test.ts` | PASS |
| 7 (W3) | 清理与活跃保护 | 列表、清理到期/全部、删除当前项目索引 | 活跃/构建中的索引不被删除；删除后句柄释放、可重建 | `tests/code-index.test.ts`、`tests/code-index-lifecycle.test.ts` | PASS |
| 8 (W2) | 能力检测 | 模拟 node:sqlite 不可用（注入能力结果）与正常运行时 | 不可用时工具不提供、状态显示原因、其余工具正常；正常时 FTS5+wasm 冒烟通过 | `tests/code-index.test.ts`、Electron 运行时命令 | PASS |
| 9 (W2) | 打包资源 | `packaging.test.ts` 断言 extraResources 与许可证；`npm run pack:dir` 后在打包目录执行索引查询 | 资源齐全，打包目录可真实索引与查询 | `npx tsx --test tests/packaging.test.ts`、打包后探针 | pending（资源断言 PASS；`pack:dir` 打包目录实测未跑，见 Deferred） |
| 10 (W6) | 设置项 | 读取 schema 默认值与校验范围；设置页条目与字符串六语言一致性 | `code_index_enabled` 默认 false 且仅全局；既有 settings 测试通过 | `tests/settings-entries.test.ts`、`tests/settings-strings.test.ts`、`tests/code-index.test.ts` | PASS |
| 11 (W7) | 设置页与状态位真实窗口 | 真实桌面窗口：默认关闭显示未开启；开启后项目建索引，状态位显示百分比→文件数；设置页刷新、清理两步确认、删除当前索引 | 行为与文案正确，多窗口/切换项目不串状态 | 真实窗口手工/脚本探针（主智能体） | PASS（空页/无项目真实窗口已跑：默认关闭、开启后状态文案与持久化；带项目页的构建/删除与状态位由 HTTP 路由冒烟覆盖，桌面多窗口切换未逐一覆盖） |
| 12 (W3) | 构建期响应与关闭 | 大项目构建中调用 `/api/ping` 与只读工具；关闭服务 | 服务保持响应；关闭等待 worker/DB 退出且无残留进程 | `tests/code-index.test.ts` | PASS（关闭等待与进程退出：`tests/code-index-lifecycle.test.ts`、exit 探针；构建期 `/api/ping` 未单独压测） |

## Verification commands

- `npx tsx --test tests/code-index.test.ts`
- `npx tsx --test tests/tools-registry.test.ts tests/settings-entries.test.ts tests/settings-strings.test.ts tests/packaging.test.ts`
- `npm run lint:rules`
- `npm run build:core && npm run build:renderer`
- 打包：`npm run pack:dir` 后在 `release/win-unpacked` 验证索引与查询
- 全量由主会话执行：`npm test`

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| `tests/code-index.test.ts` | 验收测试；实现阶段不得修改，发现检查本身有问题先停下报告 |
| `tests/packaging.test.ts` | 既有资源映射断言，只允许新增 code-index 断言 |

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 右侧关系浏览面板 | 首版以工具与设置页为主，避免重复管理功能 | 用户实际使用后提出浏览需求 |
| 项目级 `.nexon` 收紧配置（exclude/关闭） | 首版全局设置即可满足 | 需要按仓库定制索引范围时 |
| `npm run pack:dir` 打包目录内实测索引与查询 | 本轮未执行打包（electron-builder 产物构建与磁盘占用较大）；资源映射由 `tests/packaging.test.ts` 断言覆盖，Electron 39.8.10 运行时以 `ELECTRON_RUN_AS_NODE` 对 `dist/code-index` 冒烟通过 | 发布前或首次打包时 |
| 桌面真实窗口带项目页的构建/删除/清理与状态位百分比全流程 | 真实窗口已验证空页默认关闭、开启后状态与持久化；带项目页的构建/删除由 HTTP 路由冒烟与单元测试覆盖，多窗口切换未逐一走查 | 发布前人工/脚本走查一次 |
| 同进程同 home 多 manager 实例的锁归属细分（worker 世代 id） | 生产由 `codeIndexManager(home)` 单例保证；测试用不同临时 home | 去掉单例或新增同 home 多 manager 场景时 |
| propertyReads 预热与 p50/p95 基准 | 已做 search 完整命中复用（避免重复 `searchSymbolsDetailed`）；预热会增常驻开销，未做；DB 171–175MB（约21KB/文件）量级可接受，先不压结构 | 有搜索延迟或磁盘反馈时 |
| 多项目并发实测（3 项目 RSS/线程/`/api/ping` 延迟） | 已实现构建许可串行、空闲回收（10 分钟/上限 3）、配置变更换 worker、`lite=1` 状态轮询与 store 5s 缓存；常驻 RSS 与并发压测未做 | 扩大使用范围前 |
| git 不可用时回退 `walkFs` 不应用 `.gitignore` | 保留可用性；目录仍受内置忽略目录、凭据过滤与排除规则约束 | 需要严格忽略语义时让回退改为保守拒绝 |
| 超过 20000 文件的 statSweep 上限修复 | 原有引擎限制，需单独设计 | 大仓库增量失真复现时 |
| 文件监听（fs.watch）与编辑器外部修改 | 首版靠查询前 mtime 扫描与写入后 markDirty | 外部编辑延迟成问题时 |

## Rollback

- 关闭开关即停用：`code_index_enabled=false` 后不启动新构建、不提供工具；已建索引可用设置页清理或手动删除 `<NEXON_HOME>/code-index/`。
- 移除打包资源与 `src/code-index/` 后代码回到无该能力状态；不涉及数据库迁移与既有数据格式变更。
- 默认关闭，升级不会影响既有用户。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|---|---|---|---|
| 0–3 实现与验证 | 2026-12-29 | `npm run build:core` exit 0；`npm run build:renderer` exit 0；`npm run lint:rules` 通过；`npx tsx --import ./tests/fixtures/test-isolation.ts --test tests/code-index.test.ts tests/code-index-lifecycle.test.ts tests/code-index-security.test.ts tests/packaging.test.ts tests/settings-entries.test.ts tests/settings-strings.test.ts tests/i18n.test.ts tests/tools-registry.test.ts` 40/40 pass；Electron 39.8.10（Node 22.22.1）运行时 capability+ensureFresh+search 冒烟通过；真实窗口探针 `node .devflow/code-index/ui-probe.cjs` 验证默认关闭→开启状态文案；HTTP 路由冒烟 rebuild/remove/refuse 通过；exit 探针进程自然退出 0；race 探针 close/remove 无残留无重建。reviewer 复审 APPROVE_WITH_COMMENTS（P1-1/2/3 修复复测）；guard 复审 APPROVE_WITH_COMMENTS（fsmonitor RCE 与 junction 逃逸修复复测，P2 凭据转义与删除 untrusted/orphan 已补）；记录见 `.devflow/code-index/review-round1.md` | Gate 通过（除 Deferred 列出的 `pack:dir` 实测、多窗口全流程走查、全局自动构建并发上限） |
