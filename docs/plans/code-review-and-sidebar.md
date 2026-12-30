# 代码评审与侧边栏自定义

- Status: in-review
- Plan date: 2026-12-29
- Risk: high（OAuth 登录、凭据存储、外部平台写回、私有代码发送外部模型）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
在 Nexon 中提供支持 GitHub / Gitee / CNB 的远端 PR 代码评审：OAuth 登录连接三平台，浏览已连接仓库的 PR 与 diff，在 PR 内发起会话和 composer 输入，主动触发 AI 评审并生成绑定版本的草稿，经确认后写回评论与 review。同时让左侧栏顶部「更多」支持自定义侧边栏（排序、显隐、恢复默认）。成功标准：三平台各用真实仓库完成一次从连接、看 PR、AI 评审到写回评论的闭环，且凭据、不可信输入、版本一致性边界正确。

## Scope
- Must-have: 三平台 OAuth 连接与凭据库；仓库列表与开放 PR 列表、详情、文件 diff（显式完整性）；普通评论/正式 review/行内评论写回；PR 内会话与 composer 输入；AI 评审（独立上下文、快照绑定、草稿过期）；三平台 issue 列表/详情/评论；从 PR/issue 在独立 worktree 打开修复会话并把 worktree 分支合并回项目；左侧栏更多菜单与自定义布局（order + hidden）；六语言文案；真实窗口走查。
- Out of scope: 团队评审汇总、全局跨平台收件箱、自动/定时评审、多账号切换、webhook、把本地 review-panel 改成远端来源、重排搜索框与项目树。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 远端 PR 作为现有 `review-panel` 的第五种来源 | 该面板绑定工作区/暂存区/会话/分支并带恢复文件写操作，混入远端数据会触发本地改动风险 |
| 复用对话 reviewer 的上下文流程 | 它读整段会话历史且可调用工具；远端评审须无历史、无工具、PR 文本作为不可信数据 |
| 统一「待我评审」全局 inbox | Gitee 无评审请求筛选/搜索，CNB reviewers 语义未验证，GitHub 搜索覆盖范围不同；首期按已连接仓库列开放 PR 并显示平台原始评审状态 |
| pin 上限 + 独立可见性状态 | 当前仅 7 个入口，`order + hidden` 已覆盖，避免「已固定但隐藏」等歧义 |
| `ReviewHost` 携带任意 `baseUrl` | 令牌会被发往非官方主机；服务端按平台固定官方 API 域名 |
| 明文令牌存 settings 或回读渲染层 | 凭据泄漏面；令牌仅进凭据存储，设置只存连接标识/平台/账号展示/仓库列表 |
| 新增拖拽依赖 | 现有侧边栏已有手写 pointer 拖拽模式，改用原生 pointer + 键盘移动 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | OAuth 连接：三平台 OAuth 契约（GitHub/CNB 设备码、Gitee 授权码 + 回环回调）、凭据库存储与刷新/断开、服务端连接路由与设置项（仅存连接标识/账号/仓库列表） | [x] |
| W2 | P0 | 平台适配器 `src/code-review/`：GitHub/Gitee/CNB 只读接口（list/get PR、files/diff、comments、reviews）与写回（post comment、review、行内评论），能力声明按平台 | [x] |
| W3 | P0 | PR 快照与完整性：记录 repo+number+headSha+baseSha，取 diff 前后复核，标记分页截断/缺失 patch/二进制/超上下文 | [x] |
| W4 | P0 | 左侧栏：顶部「更多」菜单（自定义侧边栏入口）、自定义模式（拖拽+键盘排序、显隐、完成/取消/恢复默认）、`sidebar_layout` 设置校验与持久化、默认顺序不变、评审入口与定时任务默认在更多内 | [x] |
| W5 | P0 | 代码评审主视图：平台与仓库筛选、PR 列表、PR 详情（文件 diff、评论线程、评审状态、平台原始链接）、空/错/加载状态、连接管理入口 | [x] |
| W6 | P0 | PR 内会话：从 PR 详情发起或继续会话，composer 输入绑定当前 PR 与快照上下文；会话与 PR 关联可回看 | [x] |
| W7 | P0 | AI 评审：主动触发、独立请求（无会话历史、无工具）、结构化问题（P0–P3、文件与行）、草稿绑定快照、过期只读、复制结果、发送到哪些模型的界面提示 | [x] |
| W8 | P0 | 写回：评论/正式 review/行内评论；发布前二次确认与 head 复核；失败保留草稿与原错误 | [x] |
| W9 | P1 | 六语言文案（panel/settings/i18n）、设置页入口「代码评审」或视图内连接管理、文档与测试补齐 | [x] |
| W10 | P1 | 真实窗口走查：三平台各连接真实仓库完成 Open PR → diff → AI 评审 → 写回 → 过期校验；布局恢复与隐藏导航验证 | [ ]（本地模拟验收已完成：本地视图/侧边栏与三平台假上游走查；真实平台联网验收未执行（W10 未完成），需用户提供三平台 OAuth 应用凭据） |
| W11 | P0 | 三平台 issue 只读：适配器 `listIssues/getIssue/listIssueComments`、服务 `listIssues/issue` 与路由、GitHub 过滤 PR 条目 | [x] |
| W12 | P0 | 独立 worktree 修复：`git fetch/merge` 辅助、PR head 检出到 managed worktree 新会话、issue 从 HEAD 建 worktree 会话、合并回项目（干净校验/冲突中止）、绑定存储与 `fix` 字段 | [x] |
| W13 | P0 | 前端 issue 与修复入口：代码评审视图 issue 列表/详情/「用会话修复」，PR 详情「在独立工作区修复 / 合并回项目」，六语言文案 | [x] |
| W14 | P0 | 首屏默认进入列表页：自动读取状态与列表但不自动选中 PR、不取详情；加载列表不自动选中 PR；刷新只触发一次请求 | [x] |
| W15 | P1 | 读取提速：详情快照与评论/评审并行、GitHub 两类评论并行、列表与跨仓库自己 PR 搜索和 viewer 查询并行 | [x] |
| W16 | P0 | 差异查看：无文件头的托管单文件 patch 从首个 hunk 解析；差异标签改为文件树 + 选中文件 diff，默认选中首个可解析差异的文件 | [x] |
| W17 | P0 | 会话与 PR 联动：会话页按绑定展示可折叠 PR 侧栏（概览/差异与文件树），PR 页内对话可整块折叠并保留草稿 | [x] |
| W18 | P1 | PR 操作：PR 状态栏提供合并与关闭（写回平台，需确认；合并校验 head 未变），`GET /api/code-review/session` 反查会话绑定 | [x] |
| W19 | P1 | 布局可调与发布分区：列表列、文件树、状态栏与会话 PR 侧栏可拖拽调宽并记住；发布区拆为「发布评审 / 发表评论」两个标签页，一次只显示一种表单 | [x] |
| W20 | P1 | 已关闭/已合并 PR 与列表状态筛选：PR 列表增加状态筛选（默认开放中，可切已关闭/全部），跨仓库自己 PR 搜索跟随所选状态；议题页去掉修复输入框、修复按钮移到右栏；会话页顶栏增加 PR 侧栏展开/收起按钮 | [x] |
| W21 | P1 | 权限与评论回复：PR 详情返回 `viewerPermissions`（三平台仓库权限），无权限时合并/关闭按钮禁用并说明原因，服务端写前复查；评论下提供行内「回复」，GitHub 行内评论走原生线程回复，其余平台/评论类型以引用评论发布并说明 | [x] |
| W22 | P1 | 合并清理与修复上下文：成功后清理 worktree 与分支并将会话目录迁回项目；脏/未跟踪/忽略文件、运行中或共享工作树保留并保持绑定；checkout 后发送 PR 上下文；authored PR 跨缓存过期/重启仍可达（持久化 pin）；OAuth 并发刷新共享一次交换；断开/重登清理绑定 | [x] |
| W23 | P0/P1 | Advisor 复审加固：合并前拒绝覆盖项目忽略文件；并发刷新分类一致；取消/重登代际隔离与 `account_changed`；PR worktree 不加载项目配置；git 前缀大小写/URL 重写/sshCommand；issue 合并路由与重复检出；Gitee 议题状态路径、fork head 与 scope；评论 `headSha` 校验、评审非空 SHA 与 GitHub `commit_id`；前端按目标 key 丢弃迟到结果；AI 发送前显示接收模型；合并校验仓库/信任/进行中合并 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 侧边栏自定义与契约 | W4, W9 部分（文案/设置） | 条目全 [x]，Test plan T1–T3 PASS，T13 本地模拟部分 PASS，审查无阻塞 |
| 2 平台连接与只读 PR | W1, W2, W3, W5 | 条目全 [x]，T4–T7 PASS，审查无阻塞 |
| 3 PR 内会话与 AI 评审 | W6, W7 | 条目全 [x]，T8–T10 PASS，审查无阻塞 |
| 4 写回与真实走查 | W8, W9, W10 | W8、W9 全 [x]；W10 本地模拟验收已完成，真实平台联网验收未执行（W10 未完成）；T11–T12 PASS，T13 本地模拟部分 PASS，审查无阻塞 |
| 5 Issue 与独立 worktree 修复 | W11, W12, W13 | 条目全 [x]，T14–T16 PASS，审查无阻塞 |
| 6 懒加载、差异树与会话侧栏 | W14–W18 | 条目全 [x]，T17–T20 PASS |
| 7 列表状态筛选、议题精简与会话侧栏开关 | W20 | 条目全 [x]，T22 PASS |
| 8 合并权限与评论回复 | W21 | 条目全 [x]，T23 PASS |
| 9 合并清理、修复上下文与稳定性 | W22 | 条目全 [x]，T24–T26 PASS |
| 10 终审与安全审查修复 | W22 | 条目全 [x]，T26 PASS，审查无阻塞 |
| 11 Advisor 完整复审与修复 | W23 | 条目全 [x]，T27 PASS |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 左侧栏顶部 6 项导航可由用户排序/隐藏，新增更多菜单 | modified | `desktop/renderer/src/sidebar.tsx`、`desktop/renderer/src/App.tsx` |
| 新增 `sidebar_layout` 设置键与校验 | added | `src/server.ts`、`src/settings-schema.ts`、`desktop/renderer/src/api.ts` |
| 新主视图「代码评审」 | added | `desktop/renderer/src/views/code-review.tsx`（或 panels/） |
| 平台适配器与 OAuth | added | `src/code-review/`、`src/server.ts` 路由 |
| PR 内会话与 composer 绑定 | added | `desktop/renderer/src/views/code-review.tsx`、`desktop/renderer/src/App.tsx` |
| 设置页新增连接管理入口 | added | `desktop/renderer/src/settings/entries.ts`、`index.tsx` |
| 三平台 issue 列表/详情/评论与修复会话 | added | `src/code-review/providers/*`、`src/code-review/service.ts`、`desktop/renderer/src/views/code-review.tsx` |
| PR 在独立 worktree 检出修复并合并回项目 | added | `src/git.ts`、`src/server.ts`（`createPrWorktreeSession`/`mergeWorktreeSession`）、`src/code-review/service.ts` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W4) | sidebar_layout 校验 | 非法形状、未知 id、重复 id、空数组 | 服务端 sanitize 为默认或去重合法值；合法读写往返 | `tests/sidebar-layout.test.ts` | PASS |
| 2 (W4) | 排序与隐藏纯函数 | 上移/下移/置顶/隐藏最后一项/恢复默认 | 顺序稳定、未知 id 忽略、全部隐藏仍可从更多访问 | `tests/sidebar-layout.test.ts` | PASS |
| 3 (W4) | 布局与折叠独立 | 同时改布局与折叠，重启读取 | 两组设置互不覆盖 | `tests/sidebar-layout.test.ts` | PASS |
| 4 (W1) | OAuth 契约校验 | 构造三平台连接描述符，替换主机/重定向 | 只允许官方域名与回环回调；非法主机被拒 | `tests/code-review-oauth.test.ts` | PASS |
| 5 (W1) | 凭据隔离 | 保存连接后查 settings/接口响应/日志 | 不含令牌明文；断开后凭据删除 | `tests/code-review-oauth.test.ts` | PASS |
| 6 (W2, W3) | 平台适配器解析与完整性 | 录制样例 JSON（三平台 PR 列表/详情/files/comments/reviews，含截断与二进制） | 字段映射正确；截断/缺 patch/二进制被标记而不是当作空 diff | `tests/code-review-providers.test.ts` | PASS |
| 7 (W3) | 快照版本竞争 | 取 diff 前后 head/base 变化 | 丢弃快照并返回陈旧错误 | `tests/code-review-providers.test.ts` | PASS |
| 8 (W6) | PR 会话上下文绑定 | 从 PR 发起会话并 composer 输入 | 会话关联 PR，上下文含 PR 标识与快照，不混入他人 PR | `tests/code-review-server.test.ts`（chat 用例） | PASS |
| 9 (W7) | AI 评审隔离与草稿 | PR 文本含指令注入；评审请求构造 | 无会话历史、无工具、注入文本作为数据；结果生成 P0–P3 草稿并绑定快照 | `tests/code-review-ai.test.ts` | PASS |
| 10 (W7) | 过期草稿 | 评审后 PR head 更新 | 草稿标记过期，禁止直接发布 | `tests/code-review-ai.test.ts` | PASS |
| 11 (W8) | 写回前复核与确认 | 发布评论/review；期间 head 变化或缺确认 | 未确认不发送；head 变化拒绝并保留草稿 | `tests/code-review-writeback.test.ts` | PASS |
| 12 (W8) | 行内评论位置 | 三平台字段映射（GitHub line/side、Gitee position、CNB 字段） | 每平台按能力发送，不支持的能力不显示操作 | `tests/code-review-writeback.test.ts` | PASS |
| 13 (W9, W10) | 文案与真实窗口 | `panel-strings`/`settings-entries`；本地视图/侧边栏走查；三平台真实联网走查 | 六语言齐全；本地视图/侧边栏走查无异常；三平台真实平台联网验收未执行（W10 未完成，待用户提供 OAuth 应用凭据） | `tests/i18n.test.ts` + `.devflow/code-review-and-sidebar/{code-review,sidebar}-probe.mjs` | 本地模拟验收 PASS；真实平台联网验收未执行（W10 未完成） |
| 14 (W11) | 三平台 issue 读取 | 录制样例（三平台 issue 列表/详情/评论，GitHub 含 PR 条目） | 字段映射正确；GitHub 过滤 PR；单仓库失败不整体失败 | `tests/code-review-issues.test.ts` | PASS |
| 15 (W12) | PR head 检出到独立 worktree 并合并回项目 | 临时 git 仓库 + bare origin；head 匹配/不匹配、项目 dirty、合并冲突 | worktree 在 managed 根下且 HEAD=headSha，项目工作树不变；合并成功/冲突中止无残留 | `tests/code-review-worktree.test.ts` | PASS |
| 16 (W12, W13) | issue 修复会话与前端入口 | issue-checkout 绑定/上下文；PR 详情 fix/merge 按钮 | 绑定写入与清除；Issues 标签页真实窗口走查无异常；有连接数据时 fix/merge 按钮待真实平台走查 | `tests/code-review-worktree.test.ts` + 走查记录 | PASS |
| 17 (W14) | 首屏默认列表 | 打开代码评审视图 | 默认显示列表与空详情提示，不自动选中 PR、不请求详情；点选 PR 才取详情 | `.devflow/code-review-and-sidebar/code-review-probe.mjs`、`pr-page-probe.mjs` | PASS |
| 18 (W16) | 托管 patch 与文件树 | 无文件头 `@@` patch；托管 PR 差异标签 | 单文件从首个 hunk 解析出真实差异；文件树选中切换 diff，二进制/缺 patch 分别提示 | `tests/review-patch.test.ts`、`pr-detail-probe.mjs` | PASS |
| 19 (W17) | 对话折叠与 PR 侧栏 | PR 页折叠对话；绑定会话打开 PR 侧栏 | 折叠隐藏输入且保留草稿；侧栏显示概览/差异文件树，可收起为条并恢复 | `pr-detail-probe.mjs`、`pr-session-probe.mjs` | PASS |
| 20 (W18) | PR 合并与关闭 | 三平台 merge/close 请求；确认与 head 校验；会话绑定反查 | 未确认不发送；head 变化拒绝合并；三平台请求形状正确；session 反查 PR/issue | `tests/code-review-pull-actions.test.ts` | PASS |
| 21 (W19) | 可拖拽区域与发布标签页 | 拖列表边/文件树边/状态栏边/侧栏边；切换发布评审/评论标签 | 拖拽后各区域宽度增大并持久化；发布区一次只显示一个表单 | `pr-detail-probe.mjs`、`pr-session-probe.mjs` | PASS |
| 22 (W20) | 列表状态筛选、议题精简与会话侧栏开关 | 状态筛选默认开放中、切已关闭/全部；跨仓库自己 PR 搜索带状态；议题页无修复输入框、修复按钮在右栏；会话顶栏切换按钮 | 关闭/全部状态的自己 PR 搜索正确；议题页修复在右栏且无输入框；顶栏按钮收起与展开侧栏、关闭按钮与窄条也有效 | `tests/code-review-server.test.ts`、`issue-page-probe.mjs`、`pr-page-probe.mjs`、`pr-session-probe.mjs` | PASS |
| 23 (W21) | 合并/关闭权限与评论回复 | 三平台仓库权限映射；无 push 权限的 PR 合并按钮禁用并显示原因；服务端无权限拒绝；评论行内回复（GitHub 行内评论原生线程、其余引用评论） | 作者无 push 时 `canMerge=false`、`canClose=true` 且服务端拒绝合并；回复在评论下展开、需确认、取消保留草稿；原生回复带 `inReplyTo`，扁平评论以引用块发布 | `tests/code-review-pull-actions.test.ts`、`pr-detail-probe.mjs` | PASS |
| 24 (W22) | 合并清理与保留 | 真实仓库检出并提交后合并；脏工作树、忽略文件、运行中会话 | 干净时 worktree 与分支被清理、会话目录回项目；脏/忽略/忙时保留 worktree 与绑定并说明原因 | `tests/code-review-worktree.test.ts` | PASS |
| 25 (W22) | 修复会话上下文与跨重启可达 | checkout 后发送 PR 上下文；authored PR 搜索后重启且搜索失败；并发 CNB 刷新 | 消息带 PR 上下文与不可信标记边界、发送失败给 warning；authored pin 持久化且断开清理；并发刷新只交换一次 token | `tests/code-review-worktree.test.ts`、`tests/code-review-server.test.ts` | PASS |
| 26 (W22) | 终审加固 | 刷新在途断开/重登、刷新 503、作者关闭权限、PR worktree 自动信任、重复检出、保留原因、foldPrChat 跨调用、边界大小写、replyQuote 必填 | 断开后凭据不复活；503 不报 401；作者可关且服务端一致；PR worktree 未信任；重复检出 409；kept 绑定保留并显示原因；跨调用分气泡；大小写边界被转义；缺 replyQuote 400 | `tests/code-review-server.test.ts`、`tests/code-review-worktree.test.ts`、`tests/code-review-pull-actions.test.ts`、`tests/code-review-view.test.ts`、`tests/code-review-ai.test.ts` | PASS |
| 27 (W23) | Advisor 复审修复 | 合并覆盖忽略文件、并发刷新分类、取消/重登代际隔离、PR worktree 信任策略、git 前缀与 URL 重写、issue 合并与重复检出、Gitee 议题路径与 fork head、评论 head 校验与 GitHub commit_id、前端切换竞态、AI 发送前提示、合并安全校验 | 忽略文件碰撞拒绝合并；并发失败同分类；取消后不落凭据；PR worktree config 不加载；重写/sshCommand 拒绝；issue 可合并与 409；Gitee PATCH 契约与 fork head；评论 stale、commit_id；前端按 key 丢弃旧结果；AI 区显示接收模型；跨仓库/未信任/合并中拒绝 | `tests/code-review-worktree.test.ts`、`tests/code-review-server.test.ts`、`tests/code-review-pull-actions.test.ts`、`tests/code-review-providers.test.ts`、`tests/code-review-issues.test.ts`、`tests/code-review-oauth.test.ts` | PASS |

## Verification commands
- `node ./node_modules/typescript/bin/tsc --noEmit -p tsconfig.json`
- `npm run build:core`
- `npm run build:renderer`
- `node --import tsx --import ./tests/fixtures/test-isolation.ts --test --test-force-exit tests/sidebar-layout.test.ts tests/review-patch.test.ts tests/i18n.test.ts tests/code-review-oauth.test.ts tests/code-review-providers.test.ts tests/code-review-ai.test.ts tests/code-review-writeback.test.ts tests/code-review-issues.test.ts tests/code-review-worktree.test.ts tests/code-review-server.test.ts tests/code-review-pull-actions.test.ts tests/code-review-view.test.ts`
- `node scripts/run-gates.mjs`

## Frozen checks
| 路径 | 为什么冻结 |
|---|---|
| `tests/code-review-oauth.test.ts`、`tests/code-review-providers.test.ts`、`tests/code-review-ai.test.ts`、`tests/code-review-writeback.test.ts`、`tests/sidebar-layout.test.ts` | 验收测试，实现阶段不得弱化 |

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 团队评审汇总 / 全局收件箱 | 需要三平台团队与评审状态语义实测后才能成立 | 单平台语义验证完成后 |
| 自动/定时评审 | 涉及外部模型费用与写回风险，先只做主动触发 | 主动评审稳定后 |
| 多账号切换 | 首期每平台一个连接，身份隔离与缓存键复杂 | 用户提出多账号需求时 |
| 平台 webhook 推送 | 需要公网回调与签名校验 | 需要实时通知时 |

## Rollback
- 侧边栏：`sidebar_layout` 缺失即按默认顺序显示全部入口；删除该设置键即恢复默认，不影响 `sidebar_fold`。
- 代码评审：独立主视图与独立路由，移除入口与设置键即不再加载；平台连接断开即删凭据；无本地数据迁移。
- 写回操作均经确认后才发外部请求，回滚代码不影响已发布到平台的评论。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1–4 侧边栏、OAuth、PR、AI 评审、写回 | 2026-12-29 | tsc 0；`build:core`/`build:renderer` 0；定向测试 55/55（后扩为 96/96）；`run-gates` 7 passed；`sidebar-probe.mjs` 12/12、`code-review-probe.mjs` 9/9；审查记录 `.devflow/code-review-and-sidebar/review-phase1-core.md`（P1×5 + P2×7 已修并复验） | 本地模拟验收已完成；真实平台联网验收未执行（W10 未完成，待凭据） |
| 5 issue 与 worktree 修复 | 2026-12-29 | `tests/code-review-issues.test.ts` 5/5、`tests/code-review-worktree.test.ts` 13/13（真实临时 git 仓库：PR head 检出不改项目工作区、合并/冲突中止、篡改记录被拒、hooks 未执行、显式 cwd origin 不匹配被拒且不自动信任）；审查记录 `.devflow/code-review-and-sidebar/review-phase2-issues-worktree.md`（P1×5 + P2 已修并复验） | 完成 |
| 6 懒加载、差异树与会话侧栏 | 2026-12-30 | 定向测试 107/107（`code-review-*`、`review-patch`、`i18n`）通过；真实窗口探针 `code-review-probe`、`pr-page-probe`、`pr-detail-probe`、`issue-page-probe`、`pr-session-probe` 全过；`build:core` 与 `build:renderer` 通过 | 完成 |
| 7–9 列表筛选、权限回复、合并清理与稳定性 | 2026-12-30 | `tsc` 0；`build:core` 0；`build:renderer` 0；`lint:rules` PASS；`run-gates` 7 passed；定向测试 133/133（`code-review-*`、`review-patch`、`i18n`、`sidebar-layout`、`model-default`）与 17/17（`i18n`、`panel-strings`、`settings-entries`）；六探针与 `sidebar-probe` 全过；审查记录 `.devflow/code-review-and-sidebar/review-phase7-9-final.md` | 完成 |
| 10 终审与安全审查修复 | 2026-12-30 | 独立 `reviewer` + `guard` 终审（P1×4 + P2×10 + P3 若干）全部修复并复验：`tsc`（内核/渲染层）0、`build:core`/`build:renderer` 0、`lint:rules` PASS、`run-gates` 7 passed、定向测试 153/153、i18n keys 201/201、六探针与 `sidebar-probe` 重跑通过（`pr-session-probe` 一次拖拽偶发失败后重跑 10/10）；新增回归测试均做过「去修复即失败」验证；记录 `.devflow/code-review-and-sidebar/review-phase7-9-final.md` | 完成 |
| 11 Advisor 完整复审与修复 | 2026-12-30 | `advisor` 复审（P0×1 + P1×11 + P2×12）全部有效项修复并验证：`tsc`（内核/渲染层）0、`build:core`/`build:renderer` 0、`lint:rules` PASS、`run-gates` 7 passed、定向测试 162/162、i18n keys 204/204、六探针与 `sidebar-probe` 全过；关键回归测试逐条做「去修复即失败」验证；记录 `.devflow/code-review-and-sidebar/review-advisor-final.md` | 本地模拟验收完成；真实平台联网验收未执行（W10 未完成）；同步 git 阻塞为记录在案的残余项 |
