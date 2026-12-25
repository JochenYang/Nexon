# 子智能体用户级目录加载器（~/.nexon/agents，设置页直写）

- Status: implemented（已过独立审查并修复其严重发现；未提交，等用户当次授权）
- Plan date: 2026-12-25（修订：目录为唯一用户来源，设置页保存即写目录文件）
- Risk: medium-high（文件写入面 + 旧数据迁移；设置页保存路径走服务端校验后写文件）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
子智能体只有一个用户级来源：`~/.nexon/agents/*.md`，一个文件就是一个子智能体。设置页新增/编辑/删除子智能体，就是对这个文件夹里文件的增删改；手写文件与设置页写入共用同一格式、同一读取规则；新会话即生效，不必打插件包。插件来源保留不变。成功标准：
1. 在 `~/.nexon/agents/` 放一个合法 `.md` 后，新会话里 `agent` 工具描述的 `Available agent types` 出现该名字，`subagent_type` 能调起，`/api/subagents` 返回 `source: "dir"`。
2. 设置页保存后，`~/.nexon/agents/<name>.md` 存在且内容等价于页面表单；删除后文件消失；改名后旧文件消失、新文件出现。
3. 旧 `settings.json` 里的 `subagents` 在首次读到时一次性迁移为目录文件并清除该键，迁移后用户已安装的子智能体不丢、不重。

## 现状与缺口（2026-12-25 读源码确认，修订复核）
当前子智能体只有三个来源，`listSubagents(home)`（`src/subagents.ts:571`）按序取、同名先到先得：

| 顺序 | 来源 | 位置 | 关键约束 |
|---|---|---|---|
| 1 | 内置 `general-purpose`、`explore` | `BUILTIN_SUBAGENTS` `src/subagents.ts:196` | 写死 |
| 2 | 设置页安装（`settings.json` 的 `subagents` 数组） | `readSettings` `:332`、`parseSetting` `:292`、`validateSubagents` `:625` | description ≤ **300** `:19`；instructions ≤ 8000 `:27`；tools ≤ 32、写 Nexon 原生名（含 MCP 名）；支持 `model`/`provider`/`effort`/`inherit_instructions`；**MAX_SUBAGENTS = 20** `:18` |
| 3 | 插件 agent 文件（`plugin.json` 声明 `capabilities:["agents"]` + `agents:["agents"]`） | `src/plugins.ts:2281-2286` → `agentFileSlots` `src/subagents.ts:493` → `readAgentFile` `:428` | description ≤ **4000** `:25`；instructions ≤ 8000；文件 ≤ 256KB `:30`；tools 走别名表 `TOOL_ALIASES` `:49`（表外名字静默丢弃，全丢光则整文件被拒；且原生名 `find`/`fetch`、MCP 名 `mcp__*` 不在表内，会被丢）；不读 `model`/`provider`/`effort`/`inherit`；**MAX_PLUGIN_AGENTS = 16**（每插件）`:35`、**MAX_PLUGIN_AGENT_FILES = 64** `:40` |

- 列表消费方：`AGENT_TOOL(listSubagents(home))`（`src/agent.ts:2264`、`:2828`）→ `src/prompt.ts:597-599` 把 `name — description` 拼进 `agent` 工具描述（**每次请求都带**）；`resolveSubagent` `src/subagents.ts:599`（最后一步 `:618` 只认 `row.plugin !== undefined`）；`controller.ts:1528`（`--subagent` 入口）；`GET /api/subagents` `src/server.ts:3115-3129`（`source: "builtin"|"plugin"|"user"`，不含 tools）；渲染端类型 `desktop/renderer/src/api.ts:1772-1773`；斜杠面板 `App.tsx:1815-1824` 与侧问面板只按名字过滤，不消费 `source` 值；设置页 `settings/pages/subagents.tsx` 编辑「已安装 + 内置覆盖」，读写都走设置键 `subagents`（页面经 `change("subagents", 整表, ...)` 保存，`subagents.tsx:218`、`:228`）；服务端设置载荷在 `server.ts:1862` 用 `installedSubagents(home)` 填充，写路径在 `server.ts:4351-4364` 用 `validateSubagents` 后 `saveSettings`；插件预览的 agent 问题 `server.ts` 经 `pluginAgentsHook`（`src/subagents.ts:556`）。
- 角色与工具天花板：`subagentRoleFor` `:163`；`effectiveSubagentTools` `:171`。目录来源不改变角色判定。
- 列表每会话读一次（`src/subagents.ts:566-570` 注释），改完要新会话生效，此点不变。
- 先例：技能已有目录来源 `src/skills.ts:95-117`（用户根 `~/.nexon/skills` 优先于插件根）；文件写入先例见设置页对 hooks/MCP 文件的直写（`server.ts` 的 `/api/hooks`、`/api/mcp/servers`）。

**缺口**
1. 没有用户级目录加载器：源码里没有 `~/.nexon/agents` 扫描；加一个子智能体只能改 `settings.json`（≤20 个、description ≤300）或打插件包（≤16 个/插件、要 manifest + 安装 + 启用）。原计划把目录做成第四个来源、设置页仍写 `settings.json`，会留下两个用户级来源、两套优先级和「页面与手写文件谁赢」的长期困惑——本修订改为目录即唯一用户来源，设置页是它的编辑器。
2. 设置页表单字段（`model`/`provider`/`effort`/`inherit_instructions`/MCP 工具名）与插件文件格式不对齐：若目录文件不读路由字段、工具走纯别名表，设置页写入会丢字段。故目录读取必须认路由字段、认原生工具名与 `mcp__*` 名；插件读取保持现状（忽略路由字段、别名映射），两来源共用一个核心解析器、由来源决定是否读路由字段与是否放行 MCP 名。
3. 上限是拍脑袋的个数：20 / 16 与真实成本（`AGENT_TOOL` 文本长度）无线性关系；description 上限两来源不一致（300 vs 4000）。但原稿「去掉 64 个文件读上限」会让一个塞满坏文件的插件目录在每次会话启动和每次扩展页列表时被全量读完——读文件数上限是性能护栏，不是提供数上限，两者必须分开：**提供数上限去掉（改文本预算），读文件数上限保留**。
4. 坏条目静默丢弃：当前只有插件预览能看到 problem；目录文件若坏了没人看得见。设置页必须能列出坏文件与原因（只读，用户手改文件修复）。
5. `/api/subagents` 的 `source` 联合类型没有目录取值；且旧 `"user"` 在迁移后不再代表任何来源，应由 `"dir"` 取代。

## Scope
- Must-have:
  - `~/.nexon/agents/*.md` 是唯一用户级来源：frontmatter `name`（可省略，缺省=文件名去后缀）/`description`（必填）/`tools`（逗号或 YAML 列表）/`model`/`provider`/`effort`/`inherit_instructions`（均可选，与设置条目同校验：`provider` 只验形状不验存在性，与旧 `readSettings` 的宽容读一致，运行时发现供应商失效时报错而不是静默回退）；正文 = instructions；名字规则 `/^[a-zA-Z0-9-]{3,50}$/` 且不得与内置同名（不分大小写）；description ≤ 4000、instructions ≤ 8000、tools ≤ 32、文件 ≤ 256KB；只读一层、只认普通文件（符号链接不跟随，`Dirent.isFile()` 天然排除）、目录不存在视为空。
  - 工具名规则分来源：插件文件维持别名表映射（表外丢弃、全丢光拒文件）；目录文件在别名映射之外放行 Nexon 原生名（给别名表补 `find`/`fetch` 等原生名恒等映射）与 `mcp__<server>__<tool>` 名（原样保留大小写），既认得手写文件里的外来名、也不丢设置页写出的原生/MCP 名；声明了工具但映射后为空仍拒文件并记 problem。
  - 加载顺序：内置 → **目录** → 插件。目录名进入 `taken` 集，同名插件文件被拒并记 problem；目录内同名（文件名排序在先者赢）落选者记 problem。`takenSubagentNames` = 内置 + 目录有效名（插件预览据此预判冲突）。`resolveSubagent` 认目录来源；`SubagentProfile` 加 `dir`（布尔）与 `file`（文件名）字段，`source` 派生函数 `subagentSourceOf` 统一产出 `"builtin"|"dir"|"plugin"`，服务端与测试共用。
  - 设置页保存即同步目录：服务端收到整表保存时，先跑迁移、再按「旧有效列表 → 新列表」做文件级 diff——新增/变更的写 `<name>.md`（临时文件 + rename 原子替换，YAML 用 `yaml` 库序列化，不手拼），被删的删其记录文件名；坏文件（不在有效列表里）不删不覆盖，用户手改修复。`<name>.md` 由已校验的名字派生（`NAME_PATTERN` 不含路径分隔符），写入前再做目录前缀核对。页面侧保存/删除调用与内置行不变，只新增 problems 只读区。
  - 一次性迁移：首次在进程内读到某 home 的目录来源时，若 `settings.json` 尚有合法 `subagents` 条目，则逐条写成同名 `.md`（目标文件已存在则以先到文件为准、跳过该条），全部写成功后用 `saveSettings({ subagents: null })` 清除该键（该 API 对 `null` 删键，`src/session.ts:1925`）；写任一条失败则保留键、留待下次进程重试。`settings-schema.ts` 中 `subagents` 键保留（旧文件可读、编辑器补全不报错），但不再被页面写路径使用。`installedSubagents` 改名为 `userSubagents`（读目录有效条目、产出 `SubagentSetting` 形状供设置载荷与 `agent.ts` 供应商预载使用），旧名不保留（仓库内仅两处调用方）。
  - 上限改预算：去掉 `MAX_SUBAGENTS=20` 与 `MAX_PLUGIN_AGENTS=16` 的拒载（含 `validateSubagents` 的整表长度拒收、`agentFileSlots` 的提供数拒收）；统一 description 上限 4000（删 `MAX_FILE_DESCRIPTION`，只留一个常量）。`AGENT_TOOL` 列表段加总长预算 `SUBAGENT_LIST_MAX_CHARS = 6000`（`src/prompt.ts` 导出）：按顺序逐个加入，完整条目（`name — description`）放得下就完整、放不下就只列名字、名字也放不下就跳过该条继续后面的短名（`+N more` 统计跳过条数，放得下时缀上）；已加入部分永不超过预算。读文件数护栏保留：插件每文件夹仍只打开 64 个文件（超出的以一行 problem 概括，现有行为与测试不变）、用户目录打开上限 256 个文件（同样一行概括），护栏只影响「读多少坏文件」，不设提供数天花板。
  - 接口：`/api/subagents` `source` 取值改为 `"builtin"|"dir"|"plugin"`（排序 dir→plugin→builtin，与旧口径「用户自有在先」一致），响应增 `problems`（目录坏文件清单）；设置载荷增 `subagent_problems`；渲染端 `api.ts` 联合类型同步把 `"user"` 换成 `"dir"`。设置页新增 problems 卡（文件名 + 原因 + 去 `~/.nexon/agents` 手改的提示），四语言文案齐全。
  - 测试：新增 `tests/subagent-dir.test.ts` 覆盖目录加载（文件名默认名、别名与原生/MCP 名、路由字段）、目录不存在、坏文件跳过并报 problem、同名优先级（内置>目录>插件）、`resolveSubagent`、迁移（写文件+清键+已有文件优先+幂等）、设置页同步（写/删/改名、坏文件不动、往返等价）、超预算裁剪；同步修订 `tests/subagent-profiles.test.ts` 与 `tests/plugin-agents.test.ts` 中编码旧上限的断言（21 条不再拒、301 字描述合法、4001 字才拒、插件 18 个全提供；64 文件读护栏断言不变）。

- Out of scope: 插件加载路径与 manifest、内置两项、角色天花板（`subagentRoleFor`/`effectiveSubagentTools`）；`~/.agents/agents` 第二根；目录递归；运行中热加载；项目级 agents 目录；插件文件读路由字段（维持忽略，避免外来模型别名被当真）；设置页改名以外的文件重命名 UI（改名即删旧写新，已在同步范围内）；坏文件在页面内的修复/删除操作（只读展示，手改文件）。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 目录做第四来源、设置页继续写 `settings.json`（原稿） | 两个用户级来源并存，用户明确要求设置页添加的就进目录；单来源免去「页面条目与手写文件同名谁赢」的长期规则 |
| 只把现有插件里的 agent 挪进目录、删掉插件加载 | 用户决定：插件加载保留，目录与插件并存 |
| 保留个数上限、只放大数字（如 20→100） | 上限与真实成本（工具描述文本长度）无关；改文本预算 |
| 连 64 个文件读上限一起去掉 | 坏文件全量读放大每次会话启动与扩展页列表的成本；读护栏与提供数上限分开保留/去掉 |
| 目录文件与插件文件用两套 frontmatter 解析 | 共用核心解析（名字/description/tools/instructions 同规则），仅路由字段与 MCP 名放行按来源开关，避免两套校验漂移 |
| 目录文件不读 `model`/`provider`/`effort` | 设置页表单有这些字段，不读即丢数据；与插件文件分开（插件维持不读） |
| 运行中热加载（监听目录） | 列表本就每会话读一次，新文件新会话生效即可 |
| 迁移后保留 `settings.json` 键不动 | 键留着会被手改并误以为生效；清除后唯一事实源就是目录，回滚代价见 Rollback |
| 设置页保存走逐文件 CRUD 接口 | 页面现行整表保存 + 服务端 diff 已能表达增删改，改动面最小；逐文件接口要重写页面状态流，超出本轮 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 验收测试先行：新增 `tests/subagent-dir.test.ts`（目录加载/工具名/路由字段/坏文件/不存在/冲突优先级/resolve/迁移/同步写/预算），并修订 `subagent-profiles`、`plugin-agents` 中旧上限断言；先确认新测试在旧实现下失败 | [x] |
| W2 | P0 | `src/subagents.ts`：核心解析器抽共用（入参文件+`taken`+来源开关）；`dirAgentSlots(home, taken)` 扫 `<home>/agents/*.md`（一层、普通文件、缺目录为空、256 读护栏一行概括）；别名表补原生恒等映射 | [x] |
| W3 | P0 | `src/subagents.ts`：`listSubagents` 改为内置→目录→插件；`SubagentProfile` 加 `dir`/`file`；`takenSubagentNames` 含目录名；`resolveSubagent` 认目录；`subagentSourceOf` 派生来源 | [x] |
| W4 | P0 | 迁移与同步写：`userSubagents`（目录→`SubagentSetting`）、`migrateLegacySubagents`（进程内每 home 一次、写文件后清键）、`syncUserSubagents`（diff 写/删、临时文件+rename、坏文件不动）、`subagentDirProblems`；`validateSubagents` 去掉 20 上限、description 统一 4000 | [x] |
| W5 | P0 | `src/prompt.ts`：`AGENT_TOOL` 列表段 6000 字预算（完整→仅名字→`+N more`），导出预算常量 | [x] |
| W6 | P0 | `src/server.ts`：设置载荷 `subagents` 改目录派生 + `subagent_problems`；写路径整表校验后 `syncUserSubagents` 不再写 `settings.json`；`/api/subagents` 的 `source` 改 `dir` 口径并加 `problems`。`src/agent.ts` 预载改用 `userSubagents`；`desktop/renderer/src/api.ts` 联合类型 `"user"`→`"dir"` | [x] |
| W7 | P0 | 设置页 problems 只读卡 + 六语言文案（`strings.ts`）与搜索条目（`entries.ts`），页面保存流不变 | [x] |
| W8 | P0 | `docs/architecture.md`「Sub-agents」节改写：目录唯一用户来源、优先级、设置页直写、迁移、预算与读护栏 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1–W4 | 条目全 [x]；`npx tsx --test tests/subagent-dir.test.ts tests/subagent-profiles.test.ts tests/plugin-agents.test.ts` 通过；`npx tsc --noEmit -p .` 0 错 |
| 2 | W5–W7 | 条目全 [x]；预算用例与同步用例 PASS；`npm run build:core` 与 `npm run build:renderer` 均通过 |
| 3 | W8 | W8 [x]；`npm run test:unit` 通过；独立审查（reviewer+guard）无未关闭安全 finding |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| `~/.nexon/agents/*.md` 成为唯一用户级子智能体来源 | added | `src/subagents.ts` |
| `listSubagents` 顺序：内置 → 目录 → 插件 | modified | `src/subagents.ts:571` |
| 设置页保存改为同步目录文件，不再写 `settings.json` 的 `subagents` 键 | modified | `src/server.ts:4351-4364`、`src/subagents.ts`（新增同步函数） |
| 旧 `settings.json.subagents` 首次读取时迁移为文件并清键 | added | `src/subagents.ts`（迁移函数）、`src/session.ts:1925`（删键语义） |
| `resolveSubagent` 认目录来源 | modified | `src/subagents.ts:599`、`:618` |
| `takenSubagentNames` 含目录名（同名插件文件被拒） | modified | `src/subagents.ts:543` |
| `/api/subagents` `source` 取值改 `builtin/dir/plugin` 并增 `problems` | modified | `src/server.ts:3115-3129` |
| 设置载荷增 `subagent_problems`，设置页只读展示坏文件 | added | `src/server.ts:1862`、`settings/pages/subagents.tsx`、`settings/strings.ts` |
| 渲染端 `subagentChoices` 类型 `"user"`→`"dir"` | modified | `desktop/renderer/src/api.ts:1773` |
| `agent` 工具描述列表超 6000 字预算时降级为仅名字 | modified | `src/prompt.ts:597-599` |
| 提供数上限（20 / 16）不再拒载 | removed | `src/subagents.ts:18`、`:35`、`:338`、`:514-517`、`:629` |
| description 上限统一 4000 | modified | `src/subagents.ts:19`、`:25`（删后者） |
| 读文件数护栏保留：插件 64/文件夹、目录 256 | retained | `src/subagents.ts:40`、`:520-537`（插件不变），目录为新增同类护栏 |
| `installedSubagents` 更名 `userSubagents`，语义改目录派生 | modified | `src/subagents.ts:383`、`src/agent.ts:2497`、`src/server.ts:1862` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W2) | 目录文件可加载 | 临时 home 的 `agents/` 放 `a.md`（frontmatter name/description/tools + 正文）、`b.md`（无 name 字段） | `listSubagents` 含 a（tools 经别名映射）、b（名=b） | `npx tsx --test tests/subagent-dir.test.ts` | PASS |
| 2 (W2) | 路由字段与原生名 | 目录文件声明 `model`/`provider`/`effort`/`inherit_instructions`、`tools` 含 `find` 与 `mcp__demo__ping` | `resolveSubagent` 返回路由字段与工具名（含 MCP 名）原样 | 同上 | PASS |
| 3 (W2) | 目录不存在 | home 下无 `agents/` | 不报错，视为空 | 同上 | PASS |
| 4 (W2) | 坏文件 | 缺 description / 名字非法 / 与内置同名 / description >4000 / 正文 >8000 / tools 全未知 | 逐个跳过并出现在 problems，其余照常 | 同上 | PASS |
| 5 (W3) | 同名冲突优先级 | 目录文件分别与内置、插件同名 | 内置、目录赢；落选者记 problem；`takenSubagentNames` 含目录名 | 同上 | PASS |
| 6 (W3) | resolveSubagent | `resolveSubagent(home, "myagent")`（目录来源） | 返回目录 profile（`dir: true`） | 同上 | PASS |
| 7 (W4) | 迁移 | `settings.json` 预置两条（含一条与已存在同名文件冲突） | 首次列表后两条文件落盘、键被清除、已有文件内容不被覆盖、再次列表不变 | 同上 | PASS |
| 8 (W4) | 设置页同步 | `syncUserSubagents` 写一条（含 provider/model/effort/tools/instructions/`inherit_instructions: false`），再删一条、改名一条，并预置一个坏文件 | 文件增删改正确；坏文件不被删；`resolveSubagent` 往返等价 | 同上 | PASS |
| 9 (W5) | 超预算裁剪 | 构造 >6000 字的 choices（内置在前、其后多个长描述） | 列表段 ≤ 预算；内置完整、靠后者仅名字出现 | 同上 | PASS |
| 10 (W5) | 提供数上限取消 | 目录放 25 个、插件 18 个 | 全部加载（目录 25 < 256 读护栏） | 同上 + `tests/plugin-agents.test.ts` 修订断言 | PASS |
| 11 (W6) | source 派生 | 目录/插件/内置三 profile 过 `subagentSourceOf` | 分别为 `dir`/`plugin`/`builtin` | 同上（`subagent-dir`） | PASS |

## Verification commands
- `npx tsc --noEmit -p .`
- `npx tsx --test tests/subagent-dir.test.ts tests/subagent-profiles.test.ts tests/plugin-agents.test.ts`
- `npm run build:core`、`npm run build:renderer`
- `npm run test:unit`

## Frozen checks
| 路径 | 为什么冻结 |
|---|---|
| `tests/subagent-dir.test.ts` | 验收测试；实现阶段不得修改，觉得检查有问题就停下来报告 |

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 坏文件在设置页内修复/删除按钮 | 只读展示已能定位文件，手改即可；页面内写坏文件需再套一层文件编辑 | 用户在页面里修不动坏文件时 |
| `~/.agents/agents` 第二根 | 先只做 `~/.nexon/agents` 一根 | 用户有跨工具共享需求时 |
| 运行中热加载 | 列表每会话读一次（`:566-570`） | 用户要求不重开会话生效时 |
| 目录递归子目录 | 一层够用，递归会让坏文件更多 | 用户要按目录分组时 |
| 插件文件读路由字段 | 外来模型别名会被当真，维持现状 | 插件作者要求按文件指定模型时 |

## Rollback
回滚即还原 `src/subagents.ts` / `src/prompt.ts` / `src/server.ts` / `src/agent.ts` / `desktop/renderer/src/api.ts` / 设置页与文案的改动。两点须如实说明：① 迁移已把 `settings.json.subagents` 清键并写为 `~/.nexon/agents/*.md`，回滚后旧版只认设置键、目录文件被忽略——文件还在磁盘上，可按文件名手动迁回，但不会自动恢复；② 预算裁剪会改变 `AGENT_TOOL` 文本，属提示前缀变化（超预算时才触发）。目录文件夹保留不影响未回滚时的旧行为（无目录时目录来源为空，与现状等价于只剩内置+插件，但设置页已安装条目此时来自迁移后的文件）。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| - | 2026-12-25 | 计划修订：原稿「目录为第四来源 + 设置页不变 + 去掉全部个数上限」按用户指示改为「目录唯一用户来源、设置页直写、提供上限去读护栏留、补迁移与同步」 | 已按修订执行 |
| 1 | 2026-12-25 | `npx tsx --test tests/subagent-dir.test.ts tests/subagent-profiles.test.ts tests/plugin-agents.test.ts` 27 pass / 0 fail；`npx tsc --noEmit -p .` 退出 0（新测试在旧实现上先失败：`SUBAGENT_LIST_MAX_CHARS` 未导出） | W1–W4 完成 |
| 2 | 2026-12-25 | `npm run build:core` 与 `npm run build:renderer` 均退出 0；子智能体相关定向集（含 `subagent-list-api`、`subagent-settings-api`）17 pass / 0 fail | W5–W7 完成 |
| 3 | 2026-12-25 | 全量 `tests/*.test.ts` 2562 个：pass 2546、fail 6、skipped 10。其中本次相关 2 个（`subagent-list-api` 旧存储契约与 `source` 取值）已修正并单独复跑通过；`settings-entries`（`models.tsx` 标签缺条目）与 `ui-conversation-polish`（`App.tsx` 的 `text-[11px]`）在 HEAD 基线即失败、与本次无关；`session-concurrency` 与 `stall` 单独复跑通过（全量并行负载抖动） | W8 完成；真实模型 integration 未跑（需端点，本次未触及模型调用面） |
| 审查 | 2026-12-25 | 独立审查（reviewer+guard）：guard 无 P0/P1；reviewer 4 条严重项经新增回归测试证实属实（目录工具白名单丢原生名、迁移按文件名跳过丢条目、同步覆盖坏文件、清键失败后删除可被下一进程迁移复活）。修复：原生工具名放行、迁移按「已提供名」判断并写 `.legacy.md` 旁路且失败不标记、同步写前预检目标占用且未变条目不重写、删除失败只吞 ENOENT、重名大小写不敏感、设置载荷单次扫描；另修 guard 次要项（路径守卫补 `..`、临时文件 `wx`、provider 单行校验、读取 `lstat` 复核）。修复后定向集 40/40、`tests/subagent-*.test.ts`+settings 两文件 98/98 通过，`build:core` 通过；五条新测试在修复前全红 | 审查发现已修复；`settings-entries` 仅剩基线 `models.tsx` 失败 |
| 跟进 | 2026-12-25 | 用户实测：真实 home 的 23 个 agents 文件在新构建探针下全部可读（`LISTED 25`、problems 0），截图空列表是未重启的旧进程；设置页「已安装」卡新增重新加载按钮（`reloadSettings` 经 App→设置窗口→子智能体页，编辑中禁用）；Nex精灵经 `nexon_config` 新增 `subagents_list`/`subagents_set` 调整子智能体（整表校验后由服务端写目录，仍受模式门禁，`tests/nexon-config.test.ts` 18/18） | 重启桌面应用后生效 |
