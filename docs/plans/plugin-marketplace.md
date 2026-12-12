# 插件市场：agents 字段、上游适配、更新检测与卡片页

- Status: active
- Plan date: 2026-12-12
- Risk: high

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
扩展页有一个插件市场（默认不安装，点击可装）。条目来自一份公开目录（zip 包来源，按校验和判更新），另外可以从自己的来源安装；为此插件清单新增 `agents` 字段；市场以卡片网格呈现，每个插件一张卡。成功标准：Must-have 全部有通过证据，且真实窗口里从市场读一个插件、安装、开关、检查更新、卸载。

## Scope
- Must-have: `agents` 字段；上游子目录拉取与清单翻译（自己的来源仍可用）；按插件目录的更新检测；原地更新（被中断也不丢插件）；公开目录读取（12 小时缓存，失败回退旧缓存）与 zip 包来源；市场路由（只认目录条目）；扩展页卡片网格、搜索、详情弹层；错误与回显不带凭据。
- Out of scope: hooks 格式翻译、LSP、项目级插件的 agents、镜像源、浏览器、插件界面运行时（目录里带界面的 14 个条目因此不列出）。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 调 GitHub REST 接口取每个目录的最后提交 | 本机 `api.github.com` 返回 403（2026-12-12 实测） |
| 按仓库 HEAD 判断更新 | 第一方插件同住一个仓库的 `plugins/<名字>`，HEAD 一动全部误报 |
| 更新被中断后在列表时把备份目录搬回去 | 列表会动文件，与另一个进程正在进行的换入打架；改为只读地把备份目录当作插件 |
| 复用另一款产品的内置插件 | 浏览器、文档四件套、图片搜索的 MCP 运行的是它自己的主程序或后端，离开宿主跑不起来 |
| 内置 GitHub 上的第一方插件（原 7 条） | 用户 2026-12-12 明确不需要；市场只留公开目录与自己的来源 |
| 列出带界面但装不了的条目（「暂不支持」行、「应用插件」分节） | 用户不要；一行只能说「装不了」是噪音，改为不列出 |
| 在页面里输入自己的来源安装（「个人」分段） | 用户 2026-12-12：「如何安装其他仓库插件 很多不支持啊 设计有问题 这个个人的删除掉吧」。大多数能指过去的来源都不能完整翻译；连同它专用的服务端接口一起删除 |
| 把目录里作者标为另一款产品的条目全部剔除 | 我先这样理解了「zcode 的两个插件」，连 `godot` 也算了进去；用户纠正：指的是描述里写明为那款产品做的两张卡（`mimosa`、`autoresearch`） |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 共享的 front matter 解析模块，技能与 agent 文件共用，技能行为不变；命令保留自己的读取器 | [x] |
| W2 | P0 | 清单 `agents` 字段、`agents` 能力、`agentRoots` 贡献 | [x] |
| W3 | P0 | agent 文件装载：字段、工具名映射、重名规则、并入子代理列表与解析 | [x] |
| W4 | P0 | 插件变更后打开中的会话刷新子代理列表 | [x] |
| W5 | P1 | 扩展页与预览显示 agent 数量与未采用的文件，六语言文案 | [x] |
| W6 | P1 | `docs/plugins.md` 增补 agents 一节与重名规则 | [x] |
| W7 | P0 | 从仓库子目录拉取插件（稀疏部分克隆），保留注入的克隆接缝 | [x] |
| W8 | P0 | 社区插件布局翻译成本宿主清单；hooks、MCP、LSP、根变量按名字拒绝 | [x] |
| W9 | P0 | 状态文件记录安装来源（提交、目录标识、子目录） | [x] |
| W10 | P0 | 更新检测：按仓库分组，一次克隆比较各插件目录；一个目录在上游消失不拖累同组 | [x] |
| W11 | P0 | 原地更新：两步、原子替换、保留启用状态、失败留旧目录、被中断不丢插件 | [x] |
| W12 | P0 | 市场路由（只认目录条目）：列表、预览、安装或更新、检查更新 | [x] |
| W13 | P1 | 内核测试：上游拉取、翻译、更新检测、原地更新、路由 | [x] |
| W14 | P0 | 扩展页：市场卡片网格（搜索、类别分节）、已安装列表、详情弹层里的两步安装 | [x] |
| W15 | P1 | `docs/plugins.md` 市场一节，README 一句 | [x] |
| W16 | P1 | 真实窗口走查：市场装一个带 agent 的插件、启用、在会话里委派 | [x] |
| W17 | P1 | 审查修复：取源错误不带凭据、来源回显脱敏、修订读取改异步、上游名字与条目一致、同名不同来源不算条目、子目录克隆前拒绝、agent 文件读取上限 | [x] |
| W18 | P1 | 仓库卫生：`release-new*/` 加入 `.gitignore` | [x] |
| W19 | P0 | 公开目录与 zip 包来源：12 小时缓存、失败回退、sha256 校验、第二种清单布局、MCP 与钩子翻译 | [x] |
| W20 | P0 | 按用户反馈改版：每个插件一张卡、目录图标、删除 7 个内置仓库插件与「社区」分段、不列出带界面的条目、清掉随之失效的分支与文案、自己的插件用同一种卡、关闭的插件不再显示 0 计数 | [x] |
| W21 | P0 | 按用户反馈（2026-12-12 第二次）：公开目录里为另一款产品的 agent 做的两个条目（`mimosa`、`autoresearch`）不再列出，缓存里读到的同样跳过；删除「个人」分段与「输入来源安装」（页面、渲染层接口函数、服务端 `api/plugins/install`、文案、文档），早先这样装过的插件仍在已安装列表里管理；新增内置精选清单与注入接口（`CURATED_PLUGINS`、`marketplaceCurated`），卡片的来源标签区分「Nexon 精选」与「公开目录」 | [x] |
| W22 | P0 | 第三轮审查修复：换掉有符号链接穿越漏洞的解包库（`src/unpack.ts` 先读完整个包再落盘，名字深度有上限）；包下载只走 https、逐跳分类并固定地址；克隆改用可信路径上的 git 并关闭 `ext` / `file` 协议；精选的来源多带了条目没列的能力就拒绝，预览、安装、更新共用这一道检查；语言参数只认页面的语言；已安装列表显示来源前脱敏；被剔除的条目曾安装过时按校验和判更新。第四轮审查修复：目录包按「名字 + 这是按校验和的包」匹配，新版本换了地址仍是已安装；页面可加载图片的来源收窄到市场图标所在的三个主机 | [x] |
| W23 | P0 | 用户反馈（2026-12-12）：已安装的卡片上开关点不动、点了反而弹出「安装」的详情。根因是卡片那层「打开详情」的覆盖按钮浮在动作区上面，真实的指针到不了安装按钮、更新按钮和开关（脚本点击能到，所以按脚本走的走查一直是绿的）；这也是「安装按钮悬停不明显」的真正原因。动作区改为定位在覆盖层之上；已安装的卡片打开详情时按「更新」而不是「安装」 | [x] |
| W24 | P0 | 用户决定（2026-12-12「装完启用」）：市场里装完的插件直接是打开的——市场的安装一定跟着用户确认过的预览，预览就是同意；不带预览的直接调用 `installPlugin` 仍默认关闭 | [x] |
| W25 | P0 | 用户反馈（2026-12-12「启用了 在composer里面无法/使用 不是热加载吗」）：会话的 `/` 面板每个会话只读一次技能与命令，插件启用后打开着的会话仍是旧列表。扩展页每次改动后通知页面，会话重新读取；修复前复现、修复后通过 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1–W6 | 条目全 [x]，对应 Test plan 全 PASS |
| 2 | W7–W13、W17 | 条目全 [x]，对应 Test plan 全 PASS |
| 3 | W14–W16、W18 | 条目全 [x]，对应 Test plan 全 PASS |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 清单接受 `agents` | added | `src/plugins.ts` `PluginManifest` |
| 子代理列表含启用的用户级插件的 agents | modified | `src/subagents.ts` `listSubagents`、`resolveSubagent` |
| 插件变更后 bash 工具描述里的子代理列表刷新 | modified | `src/controller.ts` `refreshExtensions`、`src/agent.ts` `refreshSubagents` |
| front matter 解析：技能与 agent 文件共用一份 | modified | `src/skills.ts`、`src/frontmatter.ts` |
| 从仓库子目录安装、另一种清单的翻译、更新检测、市场路由 | added | `src/plugins.ts`、`src/plugin-upstream.ts`、`src/marketplace.ts`、`src/server.ts` |
| 启用开关保留来源与检查记录 | modified | `src/plugins.ts` `setPluginEnabled` |
| 更新中断后插件仍可用 | added | `src/plugins.ts` `userPluginDir`、`listScope` |
| 扩展页改为卡片网格，安装预览进弹层 | modified | `desktop/renderer/src/settings/pages/extensions.tsx`、`marketplace-cards.tsx` |
| 目录里带界面的条目不列出，页面没有「暂不支持」行与「应用插件」分节 | modified | `src/marketplace.ts` `normalizeEntry`、`src/server.ts`、`marketplace-cards.tsx`、`settings/strings.ts` |
| 目录条目的图标从它的 https 地址加载；页面只允许应用自己与三个图标主机（目录的主机、仓库主机、它的图片主机）的图片，回复里的图片与引用图标因此不加载（与上次提交相同） | modified | `src/server.ts` 页面的内容安全策略（`PUBLIC_CATALOGUE_HOST`）、`marketplace-cards.tsx` `PluginIcon` |
| 已安装但关闭的插件，列表那一行写「已安装 · 已关闭」而不是一组 0 | modified | `desktop/renderer/src/settings/pages/extensions.tsx` `pluginRow` |
| 目录里的 `mimosa`、`autoresearch` 不列出（缓存里读到的同样跳过） | modified | `src/marketplace.ts` `LEFT_OUT_OF_CATALOGUE`、`normalizeEntry` |
| 「个人」分段、来源输入框与它专用的服务端接口删除；早先这样装过的插件留在已安装列表 | removed | `extensions.tsx`、`api.ts`、`src/server.ts` `installPluginRoute`、`settings/strings.ts` |
| 内置精选清单排在目录前面；卡片的来源标签区分「Nexon 精选」与「公开目录」 | added | `src/marketplace.ts` `CURATED_PLUGINS`、`allMarketplaceEntries`；`src/server.ts` `marketplacePayloadFrom`（`origin`）；`marketplace-cards.tsx` |
| zip 包的解包：整包先判后写，只写普通文件与文件夹 | replaced | `src/unpack.ts` `unpackArchive`（取代 `extract-zip`） |
| zip 包的下载只走 https，重定向逐跳分类并固定地址 | replaced | `src/tools/fetch.ts` `downloadGuarded`；`src/plugins.ts` `downloadArchive` |
| 插件来源的 git 调用：绝对路径上的 git、不继承位置变量、关闭 `ext` 与 `file` 协议 | modified | `src/plugins.ts` `gitInvocation`、`git`、`gitClone`、`gitRevision` |
| 精选的来源多带了条目没列的能力时预览拒绝 | added | `src/server.ts` `surfacesBeyondTheEntry`、`marketplacePreviewRoute` |
| 市场的语言参数只认页面的语言；目录文字只取字符串 | modified | `src/server.ts` `normalizeLocale`；`src/marketplace.ts` `localize` |
| 被剔除的条目留下包的校验和，供更新检查比较 | added | `src/marketplace.ts` `CatalogueLoad.leftOut`、`catalogueArchives`；`src/server.ts` `pluginUpdatesCheck` |
| 目录包按「名字 + 这是按校验和的包」匹配，不按地址；包永远不当仓库克隆 | modified | `src/plugins.ts` `isPackageInstall`、`catalogueChecksum`、`checkPluginUpdates`；`src/server.ts` `marketplacePayloadFrom`、`marketplaceInstallRoute` |
| 条目的规则（名字与精选能力）由预览、安装、更新共用 | added | `src/plugins.ts` `PluginOptions.judge`；`src/server.ts` `judgeEntrySource`、`marketplaceFetchOptions` |
| 已安装列表显示来源前去掉凭据；回复里的图片与大图不带 referrer（图片策略不放开时这是一层多余的保险） | modified | `extensions.tsx` `pluginRow`；`App.tsx` `PreviewImage`、`ImageLightbox` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 技能的 front matter 行为不变 | 缺 front matter、坏 YAML、闭合线后有空行等 15 组输入 | 新旧解析器逐字段相同 | `tests/skills*.test.ts`；`npx tsx .devflow/tmp/frontmatter-diff.ts`（15 组 0 处不同，退出码 0） | PASS |
| 2 (W2) | 清单 `agents` 是合法字段，路径规则与其他字段一致 | `agents: ["agents"]`、`agents: ["../x"]`、`agents: "agents"` | 通过；400；400 | `tests/plugin-agents.test.ts` | PASS |
| 3 (W3) | 启用的插件提供的 agent 出现在列表里 | 插件带 `agents/reviewer.md`，启用 | `listSubagents(home)` 含它，`resolveSubagent` 能按名解析 | `tests/plugin-agents.test.ts` | PASS |
| 4 (W3) | 未启用的插件不提供 agent | 同上，关闭 | 列表不含 | `tests/plugin-agents.test.ts` | PASS |
| 5 (W4) | 已打开的会话看到新 agent | 控制器开着，启用插件，`refreshExtensions()` | bash 工具描述含该名字 | `tests/plugin-agents.test.ts` | PASS |
| 6 (W3) | 重名不覆盖 | 插件 agent 叫 `explore`、与已安装或另一插件同名 | 内置保留；先按插件名排序的那个生效 | `tests/plugin-agents.test.ts` | PASS |
| 7 (W3) | 工具名映射 | `tools: Glob, Read, Task` | 映射为 `find`、`read`；`Task` 丢弃 | `tests/plugin-agents.test.ts` | PASS |
| 8 (W8) | 不能翻译的面按名字拒绝 | 上游清单带 `hooks`、`hooks/hooks.json`、`mcpServers`、`.mcp.json`、`lspServers`、根变量 | 预览与安装都拒绝，原因含该名字，不写出任何目录 | `tests/plugin-upstream.test.ts` | PASS |
| 9 (W7) | 子目录拉取 | 注入的克隆写出 `<dir>/plugins/x`，`subdirectory: "plugins/x"` | 根目录是该子目录，`.git` 不进安装 | `tests/plugin-upstream.test.ts` | PASS |
| 10 (W9) | 旧状态文件仍可读 | `plugins.json` 只有 `enabled` 与 `source` | 照常列出，形状坏的 `upstream` 被忽略 | `tests/plugin-upstream.test.ts`、`tests/plugins.test.ts` | PASS |
| 11 (W10) | 更新检测只看插件自己的目录 | 注入的修订：别的目录变了、自己的没变 | 不报更新；自己变了才报；一个目录消失不拖累同组 | `tests/plugin-upstream.test.ts` | PASS |
| 12 (W11) | 更新保留启用状态、失败留旧目录 | 启用的插件更新成功；新清单名字变了；digest 不匹配 | 仍启用；旧文件原样在；无 `.staging-` 残留 | `tests/plugin-upstream.test.ts` | PASS |
| 13 (W12) | 市场路由只认清单里的条目 | 未知 `id` 的预览与安装；缺 `digest`；同名不同来源 | 404 且克隆 0 次；400；409 | `tests/plugin-marketplace.test.ts` | PASS |
| 14 (W14, W20) | 卡片页：网格、搜索、弹层、安装、开关、检查更新、卸载 | 真实窗口走查 | 两列卡片网格、描述两行、搜索与计数一致、弹层先读后装 | `node .devflow/tmp/marketplace-probe.cjs`（42 项全过，退出码 0） | PASS |
| 15 (W16) | 会话里委派插件 agent | 装并启用 `feature-dev`，脚本化模型委派给 `code-explorer` | 子进程带着该 agent 文件的指令、只拿到文件里列的工具并交回报告 | 改版前同一个探针的委派段通过（49/49）；W20 删除 7 个内置仓库插件后不再有带 agent 的内置条目，该段从探针移除，机制由 `tests/plugin-agents.test.ts`、`tests/subagent-profiles.test.ts`、`tests/subagent-cli.test.ts` 覆盖 | PASS（改版前实测；现由单测覆盖） |
| 16 (W17) | 取源失败的错误不带凭据 | 注入的克隆抛出含 userinfo 与查询串的地址 | 错误文本里用户名、密码、查询串都不出现 | `tests/plugin-upstream.test.ts` | PASS |
| 17 (W17) | 来源回显脱敏 | 状态文件里手写了带凭据的 https 源与一个 `file://` 源 | `unreachable` 只回显去凭据的地址与固定占位，只克隆前者 | `tests/plugin-upstream.test.ts` | PASS |
| 18 (W17) | 更新中断后插件不丢 | 正式目录被移到 `.staging-old-<名字>` | 仍被列出且可用；开关生效；更新把正式目录放回；卸载干净 | `tests/plugin-upstream.test.ts` | PASS |
| 19 (W17) | 尾随点或空格的子目录在克隆前拒绝 | `plugins/x.`、`plugins/x `、`plugins/.. ` | 400，克隆 0 次 | `tests/plugin-upstream.test.ts` | PASS |
| 20 (W17) | 上游改了名字、同名不同来源 | 假上游把清单名改成 `<id>-2`；从别处装了同名插件 | 预览 400 并点名；市场行不算已安装 | `tests/plugin-marketplace.test.ts` | PASS |
| 21 (W17) | agent 文件读取上限 | 200 个坏文件 | 读 64 个并各给一行，再加一行说明其余未读 | `tests/plugin-agents.test.ts` | PASS |
| 22 (W14, W20) | 旧的按来源安装流程不被改版改坏 | 真实窗口走查 | 预览、来源变更被拒、安装、开关、卸载几何、读不了的来源 | `node .devflow/tmp/extensions-probe.cjs`（22 项全过，退出码 0；W20 后重跑，只把「个人」分段从第三个改为最后一个） | PASS（W21 删除了这条流程，脚本随之删除；来源变更被拒、不被二次安装改由 `tests/plugins-api.test.ts` 直接调用底层函数覆盖，见 34） |
| 23 (W7–W13) | 真实网络下的整条链路 | 隔离 home：7 个条目预览安装、检查、原地更新、按名拒绝 | 全部通过 | `npx tsx .devflow/tmp/verify-marketplace.ts`（改版前全部通过，退出码 0） | PASS（对象已被 W20 删除，脚本不再运行） |
| 24 (W14) | 修订读取不冻结服务 | — | 改为异步后 10 毫秒定时器不再被拖到 300 毫秒以后 | 审查者的探针在修复前测得 338 毫秒；修复后未单独计时 | pending |
| 25 (W19) | 公开目录读取、缓存与合成 | 50 条目录、13 个付费条目、非法/非 https 条目、带界面的条目 | 付费、带界面、畸形、非 https 的条目不列出（真实目录 50 条里列出 23 条）；12 小时缓存；失败回退旧缓存且页面不崩 | `tests/plugin-catalogue.test.ts`；探针断言接口不带 `unsupported`、没有带 `ui` 的条目 | PASS |
| 26 (W7–W8) | zip 包来源与第二种布局 | 校验和不一致的包、`.zcode-plugin/plugin.json`、MCP 与钩子翻译、未支持事件拒绝 | 不一致拒绝；清单与 MCP/钩子被翻译；只允许 SessionStart/PreToolUse/PostToolUse | `tests/plugin-upstream.test.ts`、两个新增夹具 zip | PASS |
| 27 (W19) | 真实窗口：公开目录、zip 安装 | 隔离 home：公开条目分组、图标、折叠、搜索、签名包安装、开关、检查更新、卸载 | 42 项全过 | `node .devflow/tmp/marketplace-probe.cjs`（42/42，退出码 0；原 49 项里的社区段与委派段随 W20 删除） | PASS |
| 28 (W17) | 凭据在所有地址变体中都不回显 | git stderr 的「去 userinfo + 末尾 /」、查询串大小写、片段；签名查询串安装后仍算已安装 | token 不出现；卡片算已安装、更新为 current | `tests/plugin-upstream.test.ts`、`tests/plugin-marketplace.test.ts`（定向 93 项，退出码 0） | PASS |
| 29 | 全量测试 | 安静机器，一次前台运行 | 0 失败 | `npm test`。W20 时 1287 项、1281 通过、0 失败、6 跳过，退出码 0（79.1 秒）。W21 后 1304 项、1298 通过、0 失败、6 跳过，退出码 0（83.5 秒）——此前一遍有 1 项失败（`tests/scheduler-core.test.ts`，`fetch failed: bad port`：测试自己的随机端口落进 fetch 的禁用端口表），该文件单独重跑 3 次全过，重跑全量通过。W22 后 1331 项、1325 通过、0 失败、6 跳过，退出码 0（141.8 秒）——第一遍有 1 项失败（`tests/session-concurrency.test.ts`，并发写会话文件时 `rename` 报 EPERM，系统文件占用类），该文件单独重跑 3 遍全过，重跑全量通过。第四轮修复后 1334 项、1328 通过、0 失败、6 跳过，退出码 0（346.5 秒，机器当时处理器占用约 71%）——第一遍有 1 项失败（`tests/provider-retry.test.ts`，按毫秒计时的断言），该文件单独重跑 3 遍全过，重跑全量通过 | PASS（每次都失败过一次、重跑通过） |
| 30 (W20) | 改版后的卡片：几何、图标、分组、自己的插件、关闭时的计数 | 真实窗口：公开段与个人段 | 每张卡是 1px 边、14px 圆角的独立盒子；图标 40px 且已加载（目录没给图标的才是首字母）；描述不超过两行；徽章与动作都在卡内；没有「应用插件」分节；自己的插件用同一种卡且不被整卡点开；关闭时那一行写「已关闭」，打开后数出「1 个技能」 | `node .devflow/tmp/marketplace-probe.cjs`（42/42） | PASS |
| 31 (W21) | 两个条目不再列出，缓存里读到的同样跳过 | 目录里放 `mimosa`、`autoresearch`、`godot` 与一个保留项；第一次读取与之后的缓存读取 | 前两者不列出，`godot` 与保留项照常 | `tests/plugin-catalogue.test.ts` | PASS |
| 32 (W21) | 精选清单排在目录前面，同名让位，可注入 | `[pick, one, pick(目录), two]`、`null`、不传 | 顺序是 pick、one、two；`null` 时只有目录条目；不传时是宿主自己的精选 | `tests/plugin-catalogue.test.ts` | PASS |
| 33 (W21) | 精选条目从仓库目录预览并安装；页面拿不到地址；输入来源的接口不存在 | 注入克隆写出 `.claude-plugin/plugin.json`；`POST /api/plugins/install` | 列表第一项是精选、同名的目录条目让位；预览与安装都从它所在的仓库目录取；安装后行为「已安装」；目录里同名包的地址从未被下载；`/api/plugins/install` 返回 404 且不克隆 | `tests/plugin-marketplace.test.ts` | PASS |
| 34 (W21) | 原先经输入来源接口做的生命周期行为仍由测试看着 | 改为直接调用 `previewPlugin` / `installPlugin` | 预览不落盘；来源变了摘要对不上就拒（409）；已安装的不被二次安装；agent 文件的计数与问题不变 | `tests/plugins-api.test.ts` | PASS |
| 35 (W21) | 真实窗口：只剩公开列表 | 打开扩展页 | 没有分段页签、没有来源输入框；搜索框在自己一行的右侧；两个被剔除的条目不出现（目录 21 条）；每条都带来源标记；卡片的徽章与之一致 | `node .devflow/tmp/marketplace-probe.cjs`（42/42，退出码 0） | PASS |
| 36 (W21) | 早先从自己的来源装过的插件 | 探针启动前把它放进隔离 home（目录加状态文件） | 已安装列表里有它，关闭时写「已关闭」；开关生效；卸载后目录与状态记录都没了；公开列表里没有它的卡 | 同上 | PASS |
| 37 (W21) | 四个精选在真实网络下装得上、装得全 | 隔离 home、空的用户目录：逐个预览、安装、启用、读回、与上游比较、卸载 | 文件夹里的名字与条目一致；只含 commands/agents/skills；它持有的每个技能都加载（1、22、11、4 个）；记录了来源；刚装完没有更新；卸载干净 | `npx tsx .devflow/tmp/verify-picks.ts`（退出码 0） | PASS |
| 38 (W21) | 真实窗口：从页面安装一个精选 | 点第一张精选卡的「安装」，读详情，确认 | 详情读自它的公开仓库（4.8 秒）且不落盘；装好后是关闭状态，来源记为仓库与提交；开关生效，已安装列表数出技能；卸载后卡片回到「安装」 | `marketplace-probe`（49/49，退出码 0） | PASS |
| 39 (W21) | 打包版带着精选清单并能启动 | 重新打包，`node scripts/release-check.cjs`，冒烟启动 | 发布检查全过；包内 `dist/marketplace.js` 含四个仓库地址与剔除名单；打包版冒烟启动退出码 0 | `node .devflow/tmp/pack-smoke.cjs` | PASS |
| 40 (W22) | 解包：整包先判后写 | 逐字节写出的恶意包：符号链接、套接字、管道、设备项；`../`、绝对路径、盘符、UNC、反斜杠、`//`、`.`；Windows 设备名、结尾的点或空格、冒号与控制字符、会隐藏或改序文字的字符；同名、大小写同名、文件与文件夹抢同一路径、文件下面再放条目（两种先后）；超上限；体积谎言；加密与不支持的压缩法；非 UTF-8 名字、超长名字、超过 30 层文件夹的名字；目标里已有文件 | 判定阶段的每一种检查都在写第一个字节之前拒绝，目标文件夹与旁边都没有新文件；普通包原样解开；两个既有夹具包照常解开；已安装链路上带链接项的包被整体拒绝、不装任何东西。唯一的例外是压缩条目谎报解压后的大小：只能在读取时发现，写到它声明的长度为止就失败，由调用方清掉临时目录 | `tests/unpack.test.ts`（13 项）；旧库在同一台机器上对同一个包的实测：`.devflow/tmp/old-extract-probe.cjs` | PASS |
| 41 (W22) | 包下载：只走 https、逐跳分类、固定地址、不截断 | 明文 http；本机回环、私网、链路本地（含云元数据地址）、元数据域名、NAT64；非 https 的重定向；超过 3 跳；无 `Location`；404；超过字节上限；非 URL | 不发请求就拒绝；被拒的那一跳从不被请求、响应正文不出现在错误里；第 5 个地址从不被请求；超限是失败而不是半个文件 | `tests/download-guarded.test.ts`（9 项，本机桩服务器） | PASS |
| 42 (W22) | 插件来源的 git 调用 | 工作目录里放一个真的 `git.exe`（node 的副本）、PATH 只留这个目录；继承的 `GIT_DIR` 指向另一个仓库 | 报「PATH 上工作目录之外找不到 git」，什么都没装；安装记录的是它自己的提交，不是 `GIT_DIR` 指的那个仓库 | `tests/plugin-upstream.test.ts`（2 项）；真实网络上四个精选经加固后的克隆预览、安装（`verify-picks.ts` 退出码 0） | PASS |
| 43 (W22) | 精选的来源多带了条目没列的能力 | 卡片写「只有技能」，来源带钩子、命令、MCP、子代理，或清单声明了没携带的钩子 | 预览 400 并点名多出的那一种，不装；目录包不受这条约束 | `tests/plugin-marketplace.test.ts` | PASS |
| 44 (W22) | 语言参数只认页面的语言 | `locale=__proto__`、`constructor`、`toString`、`hasOwnProperty`、`zh`、`fr-CA`、`en-US`、空串 | 都按英文读目录，名字与描述照常是字符串 | `tests/plugin-marketplace.test.ts`、`tests/plugin-catalogue.test.ts` | PASS |
| 45 (W22) | 被剔除的条目曾安装过 | 状态里有 `mimosa`、校验和与目录一致，之后目录换了校验和 | 更新检查不克隆、不报不可达；先记「已是最新」，换校验和后记「有更新」；它不在市场里有行 | `tests/plugin-marketplace.test.ts`、`tests/plugin-catalogue.test.ts`（`leftOut`、`catalogueArchives`） | PASS |
| 46 (W22) | 真实窗口：来源脱敏、关闭按钮中文、启动器快捷键、悬停、图片策略 | 隔离 home 里放一个来源带用户名密码的插件；中文页面打开详情；打开启动器；浅色与深色各量一遍；读页面的内容安全策略并让页面请求一张其他主机的图片 | 已安装那一行显示去掉凭据的地址，密码在页面上不出现；关闭按钮名与悬停提示都是「关闭」；启动器十行依次 Alt+1…Alt+9、Alt+0，页面没有 Alt+10；178 个控件悬停无弱项；图片只允许应用自己与三个图标主机，其他主机的图片在发出前被拦，目录图标与精选图标照常加载 | `marketplace-probe`（55/55）、`menu-probe`（8/8）、`hover-probe` 浅色与深色（各 178 个、0 弱项） | PASS |
| 47 (W22) | 内置浏览器回归 | 全部既有断言 | 45 项全过 | `browser-probe`（45/45） | PASS |
| 48 (W22) | 目录包的新版本换了自己的地址 | 装上 `…/demo/1.0.0/plugin.zip`；目录改成 `…/demo/1.0.1/plugin.zip`、另一个校验和与另外的字节 | 卡片仍是「已安装」；更新检查报「有更新」且不克隆；再安装是原地更新（`updated: true`），来源记成新地址，之后检查为「已是最新」 | `tests/plugin-marketplace.test.ts` | PASS |
| 49 (W22) | 被剔除的条目曾安装过，地址与现在的不同 | 状态里记的是 `…/mimosa/1.0.4/plugin.zip`，目录给的是 `…/mimosa/1.0.5/plugin.zip` | 按校验和判断；不克隆、不报不可达 | `tests/plugin-marketplace.test.ts` | PASS |
| 50 (W22) | 条目的规则不只预览在用 | 先预览拿到 digest，再让来源多出一个钩子，带着旧 digest 直接安装；装上之后同样地带旧 digest 更新 | 两次都是 400 并点名多出的那一种；没装任何东西；已安装的版本原样不动 | `tests/plugin-marketplace.test.ts` | PASS |
| 51 (W22) | 安装与更新时条目规则看到的 agent 计数与预览同口径 | 精选只列技能；来源声明了 `agents` 且目录在，但里面的文件不成 agent | 预览 200（计数为空），安装也是 200，不再报「offers agents」 | `tests/plugin-marketplace.test.ts` | PASS |
| 52 (W22) | 安装按钮的悬停，对着这个按钮量（用户指出仍未修：此前的整页扫描把它当覆盖按钮排除了） | 浅色与深色各对前三张卡的安装按钮强制 `:hover` | 浅色：底色从透明到比卡片暗 17.2 个 L\* 级（改前 9）、边框 70% 墨色（改前 36%）；深色：亮 19.5 级、边框 60%；整页浅深各 178 个控件仍是 0 弱项 | `node .devflow/tmp/install-hover-probe.cjs [--dark]`、`hover-probe.cjs [--dark]` | PASS |
| 53 (W23) | 卡片上的动作用真实指针操作（强制 `:hover` 与脚本点击都绕过命中测试，看不到这个缺陷） | `elementFromPoint` 看安装按钮、开关、卡片正文各自被谁接住；用 `Input.dispatchMouseEvent` 真实悬停、真实按下 | 安装按钮与开关由自己接住，卡片正文由卡片自己的按钮接住；真实指针停在安装按钮上时按钮变色（`rgb(211, 205, 189)`）；真实按下安装按钮打开详情并装上；真实按下开关把它打开且不弹窗；已安装的卡片打开详情时按钮写「更新」 | `marketplace-probe`（61/61，退出码 0；安装、开关、卡片正文三处都改成了真实指针） | PASS |
| 54 (W23) | 同样的覆盖结构别处有没有 | 搜 `absolute inset-0` 的可点元素 | 只有市场卡片这一处；其余是装饰或控件自身 | 读代码 | PASS |
| 55 (W24) | 装完即启用；不带预览的安装仍关闭 | 市场路由安装一个包与一个精选；直接调用 `installPlugin`（不传 `enabled`） | 市场安装后 `enabled: true`，卡片开关为开；直接调用的仍是 `false`（既有测试不变） | `tests/plugin-marketplace.test.ts`（7 处断言改为开）、`tests/plugins*.test.ts`、`tests/plugin-upstream.test.ts`；`marketplace-probe` 61/61（真实指针：装完开关为开，按一下关、再按一下开） | PASS |
| 56 (W25) | 打开着的会话在插件启用后立刻在 `/` 里提供它的技能 | 隔离 home 预置一个已安装、关闭的插件（技能名唯一）；打开会话读 `/`；到扩展页用真实指针打开开关；回到同一个会话再读 `/` | 关闭时 `/` 没有它；真实按下后状态为开；同一个会话（未重开）的 `/` 里出现这个技能 | `node .devflow/tmp/slash-reload-probe.cjs`（5/5，退出码 0；修复前的构建上复现：启用后仍不出现） | PASS |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `npx --prefix desktop/renderer tsc -b desktop/renderer`
- `npx tsx --test tests/plugin-capabilities.test.ts tests/plugin-agents.test.ts tests/plugins.test.ts tests/plugins-api.test.ts tests/plugin-refresh.test.ts tests/plugin-upstream.test.ts tests/plugin-marketplace.test.ts tests/plugin-catalogue.test.ts tests/unpack.test.ts tests/download-guarded.test.ts tests/trusted-bin.test.ts tests/subagent-profiles.test.ts tests/subagent-cli.test.ts tests/skills.test.ts`
- `npm audit --omit=dev`（W22 后 0 个漏洞；此前 `extract-zip` 有 1 个高危、无可用修复）
- `npx tsx .devflow/tmp/verify-picks.ts`（联网，逐个安装再卸载；在空的 `USERPROFILE` 下跑）
- `node .devflow/tmp/marketplace-probe.cjs`、`node .devflow/tmp/menu-probe.cjs`、`node .devflow/tmp/hover-probe.cjs [--dark]`（真实窗口）
- `npm test`

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| hooks 格式翻译（事件映射、插件根变量、秒转毫秒） | 三个带 hooks 的上游插件还依赖 Python 与对方专有接口，翻译后也跑不对 | 要引入 `security-guidance` 一类插件时 |
| LSP 与 `lspServers` | 宿主没有语言服务器能力 | 内核有 LSP 桥之后 |
| 带 MCP 的上游插件 | 参数里的插件根变量要等安装目录确定后才能替换；预览还应说明 MCP 会继承环境变量（审查 G3） | 接入公开列表里带 MCP 的那 7 个时 |
| 「插件配置项」（`userConfig`：填密钥或地址） | 公开列表里 4 个插件需要；是一块新的宿主能力 | 接入带 MCP 的插件时 |
| 插件界面运行时（在侧栏渲染插件自带的界面） | 公开目录里 14 个插件需要；独立的大功能，单个包 15–49 MB；这 14 个条目目前不列出 | 用户确认要做之后 |
| 已安装列表数出「关闭的插件会带来什么」 | 列表的计数来自此刻实际加载的内容，五个加载器（MCP、技能、命令、钩子、子代理）都只看启用的插件；关闭的插件现在写「已安装 · 已关闭」而不是一组 0 | 用户想在关闭时也看到数量时；需要给五个加载器各加一个包含已关闭的口径 |
| GitHub 不可达地区的镜像源 | 需要确定镜像放哪、谁维护 | 发版前 |
| 项目级插件的 agents | 子进程解析名字时还不知道目录是否可信 | 需要仓库自带 agent 时 |
| 从来源安装的插件的更新入口 | 检查结果已写进状态，但页面只展示市场条目（审查 R4） | 页面改版时一并展示 |
| 安装提交号在页面展示 | `PluginUpstream.ref` 目前只写不读（审查 R6） | 需要排查「装的是哪个版本」时 |
| 子代理描述的全局预算 | 当前总量约 4 KB；每插件 16 个、单个 4000 字符（审查 R9） | 接入更多带 agent 的插件后复核 |
| 根变量检查只扫可执行文件 | 现在扫所有文件，文档里提到也会被拒（审查 R10） | 出现被误拒的插件时 |
| 精选钉到固定提交 | 现在读仓库默认分支的最新提交，预览的 digest 绑定安装那一步；钉死更稳，但更新检测要改成「上游有没有新提交」之外的说法 | 用户要求更强的供应链保证时 |
| 清单里 `skills` 数组每一项被当成技能根目录 | 上游把每个技能目录直接列进去时（`mattpocock/skills` 27 个只加载 1 个）只加载第一个、旁边的参考文件反被列成技能 | 决定收录这类插件时 |
| 插件根上另有一份 `plugin.json` 时被当成原生清单 | 上游给别的宿主放的那份会让 `.claude-plugin/plugin.json` 被忽略，装上但 0 技能；预览能看出来（计数为 0），但会装出空插件 | 出现用户装了空插件反馈时 |
| 单个子代理指令上限 8000 字符 | wshobson/agents 的 `code-reviewer`、`security-auditor`、`tdd-orchestrator` 等都超过；上限是审查为控制上下文定的 | 用户想要这些子代理时再权衡 |
| 冒烟模式每次运行留下一份临时用户数据目录 | `NEXON_DESKTOP_SMOKE` 用 `mkdtemp` 建目录后不删，系统临时目录里已累积二十多份 | 下次改冒烟模式时 |
| 测试里的本地服务可能拿到 fetch 禁用的端口 | `tests/scheduler-core.test.ts` 监听 0 号端口，偶尔落进禁用表就 `fetch failed: bad port` | 下次改这个测试文件时 |
| `plugins.ts` 与 `plugin-upstream.ts` 的循环依赖 | 两种加载顺序都验证正常（审查 R11） | 内核批次 2 拆清单校验模块时 |
| 更新回滚也失败时只剩 `.staging-old-` | 需并发加写失败加文件占用；现在该目录会被当作插件列出，不再「消失」（审查 G7） | 出现实际案例时 |
| git 版本要求写进文档 | 稀疏部分克隆需要 git ≥ 2.25（审查 R13） | 下次改 `docs/plugins.md` |
| POST 无 Origin / Host 校验 | Pre-existing，超出本批（审查 G10） | 单独立项 |
| 回复里的远程图片与引用来源的图标不加载 | 第四轮审查纠正了我上一轮的判断：上次提交时它们本来就被策略挡着（当时只放行应用自己与两个已无人使用的谷歌主机），是这一批为了市场图标放开 `img-src https:` 才顺带能加载的，所以收窄到三个图标主机相对已提交的版本没有功能损失，而放开会让被诱导的回复向任意地址发请求。现状是策略只放行应用自己与这三个主机。要支持远程图片需要产品决定：图片经服务转发并分类地址，或点击后加载 | 用户想要回复里的远程图片时 |
| 插件克隆不去掉环境里的 `GIT_SSL_NO_VERIFY` | 安全审查第四轮的 P3：它是用户自己环境里的设置，去掉会让走自签名证书代理的用户装不了精选；父进程环境不受仓库控制，风险低，也没有可负担的测试手段（要起一个带自签名证书的 https git 服务） | 用户要求更强的供应链保证时 |
| 包下载不受模型的网络白名单约束 | `NEXON_NETWORK_ALLOWLIST` 约束的是模型的工具；包是因为用户点了安装才取的，地址由目录给。旧实现同样不经过白名单。已在 `downloadGuarded` 的注释里写明（安全审查第四轮的 P3，Pre-existing） | 用户把白名单当成全应用的出站边界时 |
| 目录 JSON 的读取仍用全局 `fetch` | 只校验初始地址是 https、默认跟随跳转、不做逐跳地址分类（安全审查第四轮的非阻塞备注，Pre-existing） | 下次改 `fetchCatalogue` 时 |
| 开发依赖树里仍有 `extract-zip` | 它是 `electron` 自己的安装脚本的依赖，不在打包产物里，`npm audit --omit=dev` 是 0（正确性审查第四轮的备注） | 升级 Electron 时 |

## Rollback
- 内核与页面改动都是新增字段、新增路由与页面重排；回滚代码后，状态文件里多出的 `upstream`、`update` 字段被旧版本忽略，已安装的插件目录照常列出。
- 回滚后通过市场装进来的插件仍在 `~/.nexon/plugins/` 下，可在扩展页卸载。
- 上游翻译出的 `plugin.json` 是普通清单，旧版本也读得懂：清单里的 `agents` 字段被旧版本忽略，只有同时写了 `capabilities: ["agents", …]` 的才会被旧版本以「宿主不提供 agents」整体拦下并写明原因。
- 若回滚时留有 `.staging-old-<名字>` 目录，旧版本会把它当作安装中的暂存目录跳过。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| W19 公开目录 | 2026-12-12 | `tests/plugin-catalogue.test.ts`、`tests/plugin-upstream.test.ts`；探针 49/49 | 采纳公开目录与 zip 包来源；当时还保留 7 个内置仓库插件与「社区」分段 |
| W20 改版 | 2026-12-12 | 用户：「侧面浏览器样式…扩展页面你还是照抄了…可以看 cindy 的…插件缺少 logo…Claude code 的插件我不需要内置」「应用插件那几个不需要」；`marketplace-probe` 42/42、`extensions-probe` 22/22、全量 1287 项 0 失败 | 每个插件一张卡；图标用目录自带的图片；删除 7 个内置仓库插件、「社区」分段、「暂不支持」行与「应用插件」分节（连带服务端的 `unsupported` 字段与两个 409 分支）；自己的插件用同一种卡；关闭的插件不再显示 0 计数 |
| W21 机制与删除 | 2026-12-12 | 用户：「插件市场里面 zcode 的两个插件移除掉，然后你找一些好用的公开插件替换它的位置」「我说的是这两个插件移除 跟 godot 有啥关系啊？另外就是个人里面如何安装其他仓库插件 很多不支持啊 设计有问题 这个个人的删除掉吧」（附两张卡的截图：代码安全防护、autoresearch）；`tests/plugin-catalogue.test.ts`、`tests/plugin-marketplace.test.ts`、`tests/plugins-api.test.ts` 等 112 项 0 失败；`marketplace-probe` 42/42 | 我先按作者字段把 `zcode-mcp-app-dev` 与 `godot` 当成了那两个，用户纠正后改为 `mimosa` 与 `autoresearch`（按 id 剔除）。「个人」分段连同它专用的服务端接口一起删除；`extensions-probe.cjs` 只走这条已删除的流程，随之删除 |
| W21 精选清单 | 2026-12-12 | 研究代理用 `previewPlugin()` 实跑约 70 个候选；我把要收的四个亲自读了内容，并用 `inspect-pick.ts` 装进隔离 home 核对「仓库里有的 = 实际加载的」；`verify-picks.ts` 退出码 0；`marketplace-probe` 49/49；重新打包后发布检查全过、冒烟启动退出码 0 | 定了四个：`andrej-karpathy-skills`（multica-ai，约 24 万 star；仓库已从 forrestchang 迁走）、`emil`（emilkowalski/skills，约 6.5 万）、`developer-essentials` 与 `javascript-typescript`（wshobson/agents，约 4.3 万）。都是社区作者、MIT、只含技能/命令/子代理、没有脚本。没收的：superpowers、ECC、gstack、impeccable 等（根变量、`userConfig`、安装脚本）；wshobson 的 `comprehensive-review`、`security-scanning`、`tdd-workflows`、`git-pr-workflows`（会丢子代理——指令超过 8000 字符，命令照另一款宿主的工具名写）；带符号链接的与根目录另有 `plugin.json` 的仓库（在这台机器上被拒 / 装成 0 技能）。emil 在这台机器上只显示 19 个技能，因为用户自己在 `~/.agents/skills` 装过其中 3 个同名的，按规则盖住了插件里的；换空的用户目录是 22 个 |
| W21 精选清单（复核） | 2026-12-12 | 在空的用户目录下重跑 `verify-picks.ts`：四个精选逐个预览（5–8.7 秒）、安装、读回全部技能、卸载，退出码 0；`marketplace-probe` 53/53 | 精选清单成立。上两行的 42/42 与 49/49 是当时的探针项数，探针此后补了断言，现在是 53 项 |
| W22 第三轮审查修复 | 2026-12-12 | 用户：「审核通过就可以提交」。`tests/unpack.test.ts` 12 项、`tests/download-guarded.test.ts` 9 项、`tests/plugin-upstream.test.ts` 新增 2 项、`tests/plugin-marketplace.test.ts` 新增 3 项；`npm audit --omit=dev` 0 个漏洞；全量 1331 项 0 失败（第一遍 1 项会话并发写的 EPERM，单独重跑与重跑全量都过） | 安全审查的 P1：`extract-zip` 2.0.1 换成它底层的 `yauzl` 3.4.0 加自写的 `src/unpack.ts`——先把整个中央目录读完、逐条判定，全部通过才写第一个字节；只写普通文件与文件夹，文件只新建不覆盖。在这台机器上实测旧库：同一个带链接项的包，旧库把 `demo\link` 写成了真实的符号链接（目标 `..\..`）；紧接着经链接写出去的那一步被它自己的越界检查拦下，公告所说的绕过没有复现。新代码在判定阶段就拒绝链接项，写都不写。写解包模块时测试抓到我自己的两个错：文件夹重复声明会误拒真实压缩包（先写文件后补目录项的包很常见），「文件下面再放条目」没在写之前拦住；都已修 |
| W22 第四轮审查修复 | 2026-12-12 | 两位审查者第四轮都「可放行」，各带 P2/P3：`tests/plugin-marketplace.test.ts` 改成换版本地址并新增两项（22 项）、`tests/unpack.test.ts` 新增深度与隐藏字符用例（13 项）；五个插件测试文件 92 项；全量 1334 项 0 失败（第一遍 1 项毫秒计时断言，机器当时占用约 71%，单独重跑与重跑全量都过）；真实窗口 `marketplace-probe` 55/55，其中图片策略只列应用自己与三个图标主机、其他主机的图片被拦、图标照常 | 正确性审查的 P2：目录每个版本的包地址不同，按「名字 + 地址」匹配会让卡片退回「安装」、更新检查把包地址当仓库克隆——改为 `isPackageInstall` 识别包安装后按名字匹配，包永远不当仓库克隆。我更正了一个判断：第三轮后说「收窄图片来源会弄坏回复图片」是错的，上次提交时它们本来就不加载，已按安全审查原建议收窄。两位审查者的 P3（条目规则只在预览）改为 `PluginOptions.judge`，预览、安装、更新共用。解包加 32 段的深度上限，祖先检查不再逐级存前缀 |
