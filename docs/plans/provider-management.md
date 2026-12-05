# 计划：供应商管理（对齐 DSH-APP models-advanced）

分支：`feat/desktop-shell`
日期：2026-12-04
来源：用户要求「启动软件测试所有功能，包括模型配置、供应商管理；供应商管理设计可以参考我的 dsh-app」，并拍板「密钥存本地文件（权限 0600）」。
参考：`D:\codes\DSH-APP\dsh-app\plugins\plugin-client-ui\src\client\models-advanced\`（`store.ts`、`fields.ts`、`provider-list.tsx`、`create-provider.tsx`、`entry-editor.tsx`、`template-picker.tsx`、`provider-discovery.tsx`、`import-dialog.tsx`、`probe.ts`、`models-dev.ts`、`pins.ts`、`templates\curated.ts`）。

## Goal / Why
- 一个会话可以选**多家供应商**（OpenAI 兼容 / Anthropic），每家有自己的 `apiBase`、密钥与模型列表；当前只有 `src/config.ts` 里的单值 `model` / `apiBase` / `apiKeyEnv`。
- 密钥**永不进配置文件**：配置只存引用（`keyRef`），真值在 `~/.nexon/credentials.json`（0600 文件 / 0700 目录）。
- 界面能新增、编辑、探测、发现模型、置顶、删除供应商，并且**任何接口都不回显密钥**。

## 决策（已确认）
1. 密钥存储：**本地文件** `~/.nexon/credentials.json`，文件 0600、目录 0700，原子写（tmp + rename）；读取时若权限过宽则拒绝并提示修复。
2. 配置里只写引用：`keyRef = "store:<id>"`（凭据文件里的条目）或 `"env:NAME"`（沿用现有 `apiKeyEnv` 语义，调用时读环境变量）。
3. 供应商档案放 `~/.nexon/providers.json`（**不含密钥**）：`{ id, name, protocol: "openai-chat" | "anthropic", apiBase, keyRef?, models?: string[], defaultModel?, pinned?: boolean, createdAt, updatedAt }`。
4. `describe()` 只返回 `{ configured, source: "store" | "env" | "none", writable, masked? }`；`masked` 最多前 4 后 4，中间省略。
5. 探测：`POST /api/providers/:id/probe` 用档案里的 `apiBase` 发一个最小请求，`redirect: "manual"`、**不读响应体**，只报状态码与耗时；不得跟随跳转到内网地址。
6. 删除供应商默认**保留密钥**（`?dropKey=1` 才一起删），避免误删后无法恢复。
7. 内核侧新增 `resolveProvider()`：把「当前供应商 + 模型」解析成 `{ protocol, apiBase, apiKey, model }`，供 `src/provider.ts` / `src/providers/*` 使用；未配置供应商时回落到现有 `config.ts` 行为（向后兼容）。

## Work items
| # | 优先级 | 内容 | 归属 | 状态 |
|---|---|---|---|---|
| P1 | P0 | `src/providers/store.ts`：档案与凭据的读写（原子写、0600/0700、权限校验）、`describe()`、`keyRef` 解析 | backend | [x] 已复核并按 guard 第 1 轮清单修完：原子写、0600/0700、Windows DACL（`icacls` 去继承 + 读前 `Get-Acl` 校验）、掩码（<20 位全遮）、`store:` 引用只能是自身 id、导入丢弃 `env:`/跨 id 引用、已有密钥时拒绝改端点/协议、损坏 `providers.json` 不再被当空覆盖、读不出的条目存在时拒绝写入、删除先删密钥；`tests/provider-store.test.ts` 15 项（13 通过 / 2 项 POSIX 专用跳过） |
| P2 | P0 | `src/server.ts`：`GET/POST/DELETE /api/providers`、`POST/DELETE /api/providers/:id/key`、`POST/api/providers/:id/probe`、`GET /api/providers/:id/models`；响应体一律不含密钥 | backend | [x] 已完成并复验：`tests/provider-api.test.ts` 8/8（含响应体密钥扫描）；全量非 integration 287 项 / 285 通过 / 0 失败 / 2 跳过；`GET /api/providers` 行形状与界面一致 |
| P3 | P0 | `resolveProvider()` + `src/provider.ts` 按 `protocol` 选适配器；默认供应商/模型写进设置 | backend | [~] `resolveProvider()` 已实现并测（6 通过，无供应商时等价旧配置；显式未知 id 返回 `providerId: null`）；**会话按供应商切换协议未做**（另开一轮） |
| P4 | P1 | 模板（curated 列表）与导入/导出（导出不含密钥） | backend | [x] `src/providers/templates.ts`（静态、无密钥、无网络）；导出/导入在 store 内，路由随 P2 |
| P5 | P0 | 测试：往返、权限位、掩码、删除保留密钥、探测不跟随跳转且不读 body、`env:` 解析、**响应体不含密钥**（对每个接口做密钥扫描） | tester/backend | [x] 存储层 15 项 + 解析 6 项 + 路由 8 项；POSIX 权限位与符号链接用例在 Windows 跳过 |
| P6 | P0 | 设置界面：供应商列表（状态徽标：已配置 / 来自环境变量 / 缺失）、新增/编辑、密钥输入、探测、模型发现、置顶、删除确认、模板选择；默认供应商与模型选择联动 composer 模型选择器 | **主智能体（UI）** | [~] Models 页「供应商」卡片已完成并联调通过：巡检 `providers` 步骤全过（新增 → 填表 → 保存 → 列表 → 菜单 → 写密钥 → 行状态变化且服务侧 `configured` → 探测返回可读原因 → **发现模型失败给出可读错误** → 删除确认 → 连密钥删除 → 行消失）；**composer 模型选择器联动未做**（另开一轮） |
| P7 | P0 | 独立安全审查（`guard`）：凭据存储、掩码、SSRF、日志与 trace 脱敏 | guard | [x] 四轮完成：第 1 轮 NEEDS WORK（2 条 P1）→ 第 2 轮 APPROVE_WITH_COMMENTS（两条 P1 与 G2-1…G2-7 全部关闭）→ 第 3 轮 APPROVE_WITH_COMMENTS（8 条修复关闭；rebinding 明确可登记后续项；新 P2 = 分类器被 IPv4-mapped IPv6 绕过）→ 第 4 轮 **APPROVE_WITH_COMMENTS、无 P0/P1/P2**（本批 4 项修复 + 4 类补测全部经执行验证）。记录：`review-guard-round{1,2,3,4}.md`；后续项见 Deferred |
| P8 | P1 | 模型条目带属性（`{ id, contextWindow?, vision?, enabled? }`，旧 `string[]` 读入归一化）、档案 `enabled` 开关（默认选择跳过、显式停用 id 抛错、全部停用不回退 legacy）、模板补 `group`/`keyUrl` 并按协议推导模型列表地址、会话上下文窗口取模型的值 | backend | [x] 已实现并复核：store 归一化与校验、resolve 三条停用路径、`modelsUrl()`（anthropic 非 `/v1` 结尾补 `/v1/models`）、`ResolvedProvider.contextWindow` → `configOverride`、模板 29 条（cn/intl/local，其中 26 条带官方核实过的取 Key 链接）。`npx tsc --noEmit` exit 0；provider 相关 78 项 76 通过 0 失败 2 跳过；密钥面经 guard round 1–8 复核无新增发现 |
| P9 | P1 | 供应商页改两栏：左侧档案列表，右侧「添加」时的内置预设目录（分组 + monogram 图标位 + 自定义入口）或选中档案的设置（Base URL、API 格式、API Key 含获取链接/显隐/离焦保存、模型列表含获取模型/添加模型/上下文窗口/视觉/启用、测试连接、启用开关、设为默认、删除保留或连带密钥） | **主智能体（UI）** | [x] 已接线并复核：`settings/pages/providers.tsx`（数据与回调、串行保存队列）、`settings/provider-view.tsx`（视图、密钥落盘竞态）、`api.ts` 类型、`strings.ts` 分组键 ×6 语言；渲染层 tsc 0 / oxlint 0（197 文件）；reviewer round 5 的 3 × P2 + 6 × P3 已修；真实应用巡检 `providers` 步通过（30 张预设卡、3 个分组、写密钥、测试连接、获取模型报错、停用开关、手工加模型 128K、删除） |
| P10 | P1 | 内置预设目录换成 **ZCode 接入的 34 条模板**（已核实：`D:\codes\ZCode\config\provider\zcode-builtin.json` → `config.providerConfigRules.templateRules`，34 条；字段在条目的 `config` 下：`access.{type,apiKeyManagementUrl}`、`api.{type,baseUrl}`、`builtinModelIds`、`logo.key`，外层 `templateId` + `templateNameMap.{zh-CN,en-US}`；协议分布 `anthropic-messages` 18 / `openai-chat-completions` 12 / `openai-responses` 4；`access.type` 为 `api-key` 32 条 + `zhipu-coding-plan-api-key` 2 条；**34 条全部带取 Key 链接**，模板用到的 `logo.key` 共 16 个）。映射到 Nexon 的 `ProviderProtocol`（`anthropic-messages`→`anthropic`、`openai-chat-completions`→`openai-chat`、`openai-responses`→`openai-responses`）；10 条账号型 `providerRules`（`zhipu-account`，靠 ZCode 登录权益）**不纳入**；`builtinModelIds` 可作为从模板建档案时的预填模型（可选增强）；同步 `tests/provider-extra.test.ts` 与巡检 `providers` 步的卡片数 / 分组断言 | backend + 主智能体（UI 联动） | [~] 已改未审：`backend` 落地 34 条（顺序、字段、`group` 两值、`nameEn`/`logoKey`/`models`），`src/server.ts` 的 `/api/providers/templates` 改显式投影；主会话抽查：34 条、official 恰为 4 条、字段齐全；`tests/provider-extra.test.ts` 重写并通过 |
| P11 | P1 | 供应商图标改用 **ZCode 的图标资产**：素材目录 `D:\codes\ZCode\packages\ui\src\assets\provider-icons\`（26 个文件），key→文件映射在 `packages/ui/src/settings/model-provider-section/ProviderLogo.tsx` 的 `BUILTIN_PROVIDER_LOGO_ASSETS`，来源清单 `model-provider-logo-sources.json`（17 条，每条含 `brand` / `file` / `darkFile` / `providerIds` / `sourceUrl` / `sourceOwner` / `normalization`）。**是彩色位图/矢量，不是 currentColor**，UI 必须用 1:1 方形容器 + `object-contain`（禁横向字标）；openrouter / opencode 有 light/dark 两版，其余两主题共用一张。替换 `settings/pages/providers.tsx` 的 `BRANDS` monogram | **主智能体（UI）** | [~] 已改未审：18 个资产复制到 `desktop/renderer/src/assets/provider-icons/`，新增 `settings/provider-logo.tsx`（按 `logoKey` 取图，openrouter / opencode 明暗两版，其余共用），`provider-view.tsx` 用 `ProviderLogo` 取代 monogram |
| P12 | P2 | 图标授权落地：`desktop/NOTICE.md` 增加「第三方供应商标识」一节，按 `model-provider-logo-sources.json` 的 `sourceOwner` / `sourceUrl` 逐条列出。已核实 ZCode 仓库的 `LICENSE` 是 Apache-2.0 且只覆盖其代码，`NOTICE.md` 与 `THIRD-PARTY-NOTICES.md` **均未收录任何 logo 授权**（第三方商标，版权归各所有者） | 主智能体 | [~] 已改未审：`desktop/NOTICE.md` 新增「Third-party provider marks」，按来源清单逐条列 17 条 brand / owner / source |

## 待决（P10 / P11 开工前确认；不阻塞按建议先做）
| # | 问题 | 建议 | 影响 |
|---|---|---|---|
| 1 | 预设目录的分组：ZCode 的选择页只有两组——官方 4 条（`OFFICIAL_PROVIDER_TEMPLATE_IDS` = `bigmodel-api` / `zai-api` / `bigmodel-standard-api` / `zai-standard-api`）与其余 30 条；Nexon 现在是 cn / intl / local 三组 | 照 ZCode 的两组（官方 / 其他），并删掉不再使用的 `providersGroupCn/Intl/Local` 键 | 界面分组、字符串键、巡检断言 |
| 2 | 清单版本：ZCode 会从 `https://zcode.z.ai/api/v1/client/configs` 热更新内置清单；仓库 rev44 与随包 rev47 在 id / 名称 / api / access / logo 上一致（仅模型条数不同） | Nexon 取一份静态快照（建议随包 rev47），不接远端刷新；需要时人工同步 | 预设会随 ZCode 线上更新而变旧 |

## 契约
- `GET /api/providers` → `{ providers: { id, name, protocol, apiBase, keyRef, models: { id, contextWindow?, vision?, enabled? }[], defaultModel, pinned, enabled, key: { configured, source, writable, masked? } }[], default: string }`
- `POST /api/providers` → `{ provider }`（回显同样不含密钥）；`models` 接受字符串或对象混合输入，读入时归一化为对象
- `POST /api/providers/:id/key { key }` → `{ key: { configured, source, writable, masked } }`；`DELETE` 同形
- `POST /api/providers/:id/probe` → `{ ok, status, ms, error? }`
- `GET /api/providers/:id/models` → `{ models: string[] }`（只读发现，不写库；界面合并后自己保存）
- `GET /api/providers/templates` → `{ templates: { id, name, protocol, apiBase, docs, group: "cn" | "intl" | "local", keyUrl?, note? }[] }`
- 模型列表地址：`modelsUrl(apiBase, protocol)` —— openai-chat / openai-responses 取 `{base}/models`；anthropic 在 base 不以 `/v1` 结尾时取 `{base}/v1/models`
- 停用语义：默认选择跳过 `enabled === false`；显式停用 id 抛错且不回退；全部停用抛错且**不回退 legacy 网关**；显式 model 命中停用条目抛错
- 密钥只出现在请求体里（`POST .../key`），永不出现在任何响应、日志、trace、错误信息里。

## Ruled out
| 项 | 原因 |
|---|---|
| 系统钥匙串（keytar） | 需要原生模块与额外授权；用户已选本地文件 |
| 把密钥写进 `providers.json` | 配置文件会被导出/进版本库；只存引用 |
| 探测时读取响应体 | 响应可能很大或含敏感内容；只需要状态与耗时 |

## Test plan
| # | 用例 | 预期 | 验证方式 |
|---|---|---|---|
| 1 | 档案 + 凭据往返 | 写入后读回一致；文件 0600、目录 0700 | 单元测试（临时 home） |
| 2 | `describe()` | 只有四个字段；`masked` 不含完整密钥 | 单元测试 |
| 3 | 删除供应商 | 默认保留凭据；`dropKey=1` 才删 | 单元测试 |
| 4 | 探测 | 不跟随 30x、不读 body；内网/回环目标被拒 | 单元测试（本地 http server） |
| 5 | 接口响应扫描 | 每个供应商接口的响应体里都搜不到写入的密钥 | 单元测试 |
| 6 | `env:NAME` | 运行时读环境变量；未设置时 `configured: false` | 单元测试 |
| 7 | 界面 | 列表/新增/探测/发现/删除可用；密钥框只写不读 | 桌面巡检（新增 `providers` 步骤） |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `npx tsx --test tests/provider*.test.ts tests/wiring.test.ts`
- `cd desktop/renderer && npx tsc -b --force && npm run lint`
- `NEXON_DESKTOP_PROBE=1 NEXON_DESKTOP_TOUR=1 node desktop/scripts/smoke.js`

## Deferred
| 项 | 为什么本轮不做 |
|---|---|
| 供应商级速率限制/配额 | 需要调用计数与持久化，超出本轮 |
| 多供应商故障转移 | 先把单供应商切换做对 |
| **discovery 的地址 pinning（DNS rebinding TOCTOU）** | guard 第 3 轮明确可登记后续项：导入不能给新档案带密钥、不能移动既有 id 的端点、env 引用不采纳，所以攻击者域名只能挂在无密钥档案上；响应体已不回显；请求是 GET 且需用户点击。**触发条件（出现任一条必须立刻修）**：`resolveProvider` 接入并自动使用供应商 / UI 在导入或探测后自动触发 discovery / 错误文本再次包含响应体 / 允许导入档案携带密钥或移动已有密钥档案的端点 / discovery 结果被用于决策而非展示。最小方案：`providerModels` 换 `http(s).request` + 自定义 Agent + 导出复用 `pinnedLookup`，响应流按 512KB 上限读，不跟随重定向（无需新依赖；pinning 可用 `resolver` 注入确定性测试） |
| 自备 `NEXON_HOME` 的属主/mode 校验（P3-2） | 需要先决定「用户自备 home」时该不该改它的 ACL；连带 P3-new-1（临时文件空句柄竞态）一起处理 |
| probe/discovery 无速率与并发限制（P3-9） | 需要调用计数与冷却；与「供应商级速率限制」同批 |
| `resolveProvider` 接入时的重定向（P3-11） | `provider.ts` / `providers/anthropic.ts` 的 `fetch` 未设 `redirect: "manual"`，`x-api-key` 会跟跳转；P3（会话按供应商切换）那一轮处理 |
| 旧版本写入的字段超出新上限（P3-new-6，第 4 轮扩大） | 读取时 `name` > 200、`apiBase` > 2048、`env:` 名 > 128 的旧行被整行静默丢弃，`defaultModel` > 200 被静默清空；概率极低，迁移时截断/保留原值并记录，补一条迁移用例 |
| `saveProvider` 仍可创建仅大小写不同的 id（P3-new-A，第 4 轮） | 会让自身导出包无法回导（fail-closed、无数据丢失）；修法：源头拒绝创建仅大小写不同的 id，或把导入的大小写检查限定在「新 id」分支 |
| `MAX_MODEL_ID_CHARS` 在 `discovery.ts` 与 `store.ts` 各定义一份 | 靠注释同步，易漂移；改为 store 导出或集中到共享模块 |
| `DiscoveryOptions.resolver` 必须保持测试专用 | 一旦把请求体展开进 `providerModels` 的 opts，它就是 SSRF 绕过入口；接线时保持显式字段传参 |
| 畸形 Cookie 触发 `decodeURIComponent` 抛错 → 500 而非 403、错误信息带绝对路径、devDeps `tar@7.5.24` 公告（P3-12） | 前两项是既有小 nit；`npm audit --omit=dev` 为 0，公告只在构建工具链 |
| POSIX 专用用例（0600/0700/属主/符号链接、`setKey` 回滚的 POSIX 分支） | Windows 主机 skip，需 Linux CI 才算跑过 |
| ~~Kimi Code（国内/国际）没有公开端点~~ | 已被 P10 解决：ZCode 清单里有 `kimi-code-cn`（`https://api.kimi.com/coding/v1`）与 `kimi-code-intl`（`https://api.kimi.ai/coding/v1`），取 Key 链接 `https://www.kimi.com/code/console` | 已并入 P10 |
| ~~供应商图标用 monogram 磁贴而非真实品牌标识~~ | 已被 2026-12-05 的用户决定取代：供应商清单与图标都改用 ZCode 接入的那批 | 已转为 P10 / P11；monogram `BRANDS` 作为资产未到位时的兜底保留 |
| ~~三个旧模板 id 被去重（`alibaba-cn` / `zai` / `moonshotai`）~~ | P10 整体换清单后作废：现有 29 条预设整批被 ZCode 的 34 条取代 | 已并入 P10；用户已建的档案不受影响（档案不引用模板 id） |

## Rollback
- 后端：`src/providers/store.ts`、新增路由、`resolveProvider()` 可整体 revert；`config.ts` 的单供应商路径保持可用。
- 界面：设置里的供应商区块可整体移除。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 存储层 | 2026-12-04 | `tests/provider-store.test.ts` 13 通过 / 1 跳过（POSIX 权限位） | 完成 |
| 路由 + 探测 + 发现 | 2026-12-04 | `tests/provider-api.test.ts` 8/8（含响应体密钥扫描）；全量 287 项 / 285 通过 / 0 失败 / 2 跳过 | 完成 |
| 界面联调 | 2026-12-04 | 功能巡检 `providers` 步骤全过（写密钥后行状态变化且服务侧 `configured: true`；探测返回可读原因；发现模型失败给出 `Model discovery target is not allowed: …`，不回显上游内容；删除连密钥一起清掉） | 完成。巡检新断言顺带抓出界面缺陷：动作失败后的错误行会被紧随的 `reload()` 清掉（`reload` 成功时 `setError("")`），已改为「先 reload、再写动作结果」 |
| 安全审查第 1 轮 | 2026-12-04 | `.devflow/provider-management/review-guard-round1.md`：NEEDS WORK，2 条 P1（导入改绑密钥、Windows ACL 未实施未校验）均有 PoC | 派回存储层修复 |
| 安全审查第 2 轮 | 2026-12-04 | `.devflow/provider-management/review-guard-round2.md`：APPROVE_WITH_COMMENTS；G1-1/G1-2/G2-1…G2-7 全部关闭；新增 P2-1（discovery 无地址分类且回显响应片段）、P2-2（Windows 临时文件先写明文后加 ACL）、P3-1（ACL 掩码缺 WDAC/WO/GR）等 12 条 P3；主智能体逐条打开代码复核属实 | 凭据面问题本轮修掉，不登记为后续项 |
| 安全审查第 3 轮 | 2026-12-04 | `.devflow/provider-management/review-guard-round3.md`：APPROVE_WITH_COMMENTS，**P7 可标 `[x]`**；8 条修复已关闭；rebinding 明确可登记后续项（附 5 条触发条件与最小方案）；新 P2 = `isForbiddenTarget` 被 IPv4-mapped IPv6 绕过（`[::ffff:169.254.169.254]`），另有 5 条 P3 | P2-new-1 + 4 条小项派修；P3-new-3（`providers_error` 无 UI 消费方）由主智能体已修 |
| 安全审查第 4 轮 | 2026-12-04 | `.devflow/provider-management/review-guard-round4.md`：APPROVE_WITH_COMMENTS、**无 P0/P1/P2**；分类矩阵 15 allowed + 13 blocked 全对、`[::ffff:127.0.0.1]` 端到端仍可发现模型；三条超时路径 122/303/5ms；7 种 id 变体整批拒绝且文件未变；三个上限在读/导入/保存三处边界全生效 | **P7 标 `[x]`**；新增/扩大的非阻塞项进 Deferred |
| 提交前清理 | 2026-12-04 | 删除 `desktop/renderer/src/assets/` 三个无引用的 Vite 脚手架残留（`hero.png`、`react.svg`、`vite.svg`，含第三方标识）；密钥扫描仅命中 `tests/provider-store.test.ts` 的夹具密钥；`dist/`、`node_modules/`、`release/`、`.devflow/` 均不入提交 | 完成 |
| 预设换成 ZCode 的 34 条 + 图标 + NOTICE | 2026-12-05 | P10–P12。`backend`：34 条模板（`group` 改 `official`/`other`、`nameEn`/`logoKey`/`models`、34 条全带取 Key 链接）、`/api/providers/templates` 显式投影、`tests/provider-extra.test.ts` 重写、`desktop/NOTICE.md` 第三方标识一节；一次性核对脚本比对源文件 `mismatches=0`。主会话：18 个图标资产入仓、`settings/provider-logo.tsx`、`provider-view.tsx` 用真实图标取代 monogram、`api.ts` 类型、`strings.ts` 分组键 ×6 语言、`providers.tsx` 按语言取名与建档预填模型、「停用/启用」开关乐观更新（修掉连点两次的竞态）。验证：核心 tsc 0；渲染层 tsc 0 / oxlint 0（201 文件）；provider 相关 79 项 77 通过 0 失败 2 跳过；`npm run build` exit 0；真实应用巡检 `providers` 步通过（35 张卡含自定义、2 个分组、写密钥、测试连接、获取模型报错、停用再启用、手工加模型 128K、删除） | 已改未审：等统一独立审查 |
| 独立审查 round 6 | 2026-12-05 | `reviewer`：`ProviderTemplate.docs` 34 条全空且无人读取；`guard`：密钥面无新问题（34 条 `keyUrl` 全 https、无 userinfo、无密钥形状；`/api/providers/templates` 是显式投影），唯一相邻项是 `desktop/NOTICE.md:47` 的「Start Plan」图标来源为 `user-provided:icon_512.png`、无公开出处 | `docs` 字段：渲染层 `api.ts` 已删，后端 `templates.ts` / `server.ts` 交 `backend`；图标授权需用户确认后再分发 |
| 供应商页去 ZCode 化（round 8） | 2026-12-05 | 用户：「模型与供应商的这个设计完全照搬了zcode 我们没有官方分类啊」「顶部这个模型设定应该是在点击添加后的供应商显示啊，所以图2这个要移除」。主会话：顶部「模型」「连接」两张卡移除，默认模型成为供应商的设置（`provider-default-model`），目录去掉「官方 / 其他」改为平铺 + 搜索（`desktop-chrome-and-parity.md` W48 / W49）。`backend`：新会话的模型改为供应商的 `defaultModel` 优先（此前 `settings.model` 非空时永远盖过它，桌面路径上 `defaultModel` 到不了请求；`resolveProvider` 新增 `preferDefaultModel`，选中的模型写进会话 override，`cfg.model` / `overview.model` / 会话 state / trace 标签一致）；`saveProvider` 的 `defaultModel: null` 表示清除；模板与 `/api/providers/templates` 删掉 `group` 字段。验证：`tests/session-model.test.ts` 4/4；核心 tsc 0；巡检 `providers` 步通过 | 已验证：等 round 8 复审后转 `[x]`。已知不一致：定时任务仍让 `settings.model` 排在供应商默认模型之前（行为未变，待用户裁决是否对齐） |
| 独立审查 round 8 | 2026-12-05 | `guard`：APPROVE_WITH_COMMENTS——被停用的 `defaultModel` 仍会被请求（无显式 model 时末段又取回禁用的默认值，探针复现）；密钥面无新问题（显式未知 `providerId` 抛错而不借默认密钥、`keyRef` 只允许本供应商自己的条目）。`reviewer`：`explicitModel` 把配置文件 `model` 视为显式请求后行为合理，但没有任何用例同时给 `configPath` 与供应商 profile；已有会话重启后被供应商默认值覆盖（`info.json.model` 全仓无人读取，目前也无人写入） | 停用的默认模型交 `backend`（round 9）；定时任务优先级与已有会话模型恢复待裁决 / 留给 composer 模型切换任务 |
| round 9 修复 | 2026-12-05 | `modelOf` 引入 `usableDefault`：被标 `enabled:false` 的默认模型在任何分支都不再取用，改用第一个未停用的模型；显式请求被停用的模型仍然抛错。`tests/provider-resolve.test.ts` 新增用例（`preferDefaultModel` 为 true / false 各一次）。验证（跑出来的）：核心 tsc 0；`provider-resolve` 等定向测试通过 | 等 round 9 复审后转 `[x]` |
| 独立审查 round 9 | 2026-12-05 | `reviewer`：`usableDefault` 逻辑成立（被停用的默认模型在三个分支都不会被返回，显式请求仍抛错；探针 4 种组合）。`guard`：已闭合（`tests/provider-resolve.test.ts:340` 的用例跑过）。`guard` 另提一条 nit：profile 的模型全部被停用且没有显式模型时，会静默回落到配置文件里的模型并继续用该供应商的端点 | 通过；该 nit 记录为后续项 |
