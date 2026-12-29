# browser 与 computer 工具加固（目标绑定、写保护与跨后端一致性）

- Status: active
- Plan date: 2026-12-29
- Risk: high

## Goal / Why

按独立审查（advisor，2026-12-29）修掉 `browser` 与 `computer` 两个工具及桌面桥接/辅助进程中的全部实质问题：审批时判定的目标与执行时实际操作的目标一致、已写好的写账本/页面探测/快照校验真正接入生产路径、扩展与内置浏览器网络限制一致、Linux helper 接口与能力边界正确、结果通道不泄漏被替换的原文。成功标准：每条 finding 有对应 work item 与可失败的确定性测试（平台相关项以源码/协议测试覆盖，标出未实机验证项），现有 browser/computer 测试全绿。

## Scope

- Must-have: B1–B14、C1–C13、S1–S4 全部落地或登记明确的最小替代与理由；分五阶段推进，先完成"浏览器写保护 + 结果一致性"（阶段 1）与"computer 目标绑定"（阶段 2），验收后再扩展阶段 3–5。
- Out of scope: macOS computer 执行器（项目本就未实现）；扩展商店上架；新增运行时依赖；H5 触摸手势算法重写；与审查无关的功能改动。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 把 helper 改成每请求起新进程来隔离作用域 | 每次启动 + UIA 编译开销大，且破坏常驻 ready 协议；改用作用域切换失效 + 快照号校验即可 |
| 写账本持久化到磁盘 | 账本是"结果不确定"的短期状态，落盘会跨重启误拦；按会话内存 + 成功 read 清除即可 |
| 用 process.execPath 检查或杀进程来做扩展配对 | 无法证明远端是本人安装的扩展；用随机 token + 配对确认（阶段 3） |
| 删除 Linux 支持 | 已有 X11 路径与文档承诺；修接口与能力边界，未实现能力明确拒绝 |
| 浏览器网络规则只在服务层拦截 | 扩展导航不经过服务层；必须落到扩展与内置浏览器的导航事件（阶段 3） |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 冻结验收测试先行：`tests/browser-hardening.test.ts`（生产接线：不确定写被拦、成功后可重复、成功 read 清账本、page_probe 阻断、替换文本不泄漏原文）与 `tests/browser-touch.test.ts` Enter 取消用例；先确认失败 | [x] |
| W2 | P0 | B1 写账本接入生产：Agent 持有 `BrowserWriteLedger` 并传入 browser 工具；只有 `uncertain` 阻止重复写（`succeeded`/`refused` 可重试）；成功 `read` 清除不确定记录；失败文案指向 read 复查 | [x] |
| W3 | P0 | B1 页面探测接入生产：内置浏览器与扩展支持 `page_state`（loading/dialog）；Agent 以当前 bridge 构造 `pageProbe`，写操作前阻断 loading/dialog，探测失败保守拒绝 | [x] |
| W4 | P0 | B14 bridge 动态读取：Agent/Controller 用 `resolveBridge` 读取 hub 当前 bridge，注册后已有会话也拿到 | [x] |
| W5 | P1 | B5 扩展 `pressPage` 的 Enter 提交/按钮点击遵守 keydown 取消结果 | [x] |
| W6 | P1 | S1 PostToolUse 替换文本后同步改写 `parts` 文本并丢弃旧 `structured`，再走一次输出限长 | [x] |
| W7 | P0 | C1 作用域与快照版本：computer 请求带 scope；helper 切换 scope 清空旧定位/树缓存；UIA worker 为 table/tree 分配递增快照号，元素动作携带快照号校验，跨会话旧 id 一律 `stale_target` | [x] |
| W8 | P0 | C2 重定位后重新绑定目标身份：`launch`/`activate`/`tree window` 后重绑新目标 app key，`activate` 核验实际前台句柄，无法确认身份则结束批次 | [x] |
| W9 | P0 | C3 风险判断与执行同一键语义：`normalizeKeyChord` 统一键别名；树 runtime id 可参与风险判断；批次内焦点变化由执行前实时焦点判断 | [x] |
| W10 | P0 | C4 敏感输入保护：`type`（无 element_id）与 `key` 发送前查询当前聚焦控件是否密码框，是则拒绝；锁屏检查覆盖 UIA 动作；工具描述与实现一致 | [x] |
| W11 | P1 | 阶段 2 冻结测试：helper scope/快照号、重定位重绑、activate 前台核验、按键别名风险、聚焦密码拒绝 | [x] |
| W12 | P0 | B2 网络限制到请求边界：扩展侧导航守卫（webNavigation/onBeforeRequest 拒绝内网/元数据/非 http(s) 与 allowlist），内置浏览器补充与扩展一致的失败行为；DNS 结果与导航绑定说明 | [x] |
| W13 | P0 | B3 扩展桥接配对：首次连接需用户在桌面确认配对（一次性码/弹窗），配对后绑定扩展实例与 token；拒绝未配对连接与超大消息 | [x] |
| W14 | P0 | B4 标签页/截图目标绑定：命令按标签串行化，截图前后核验活动标签与文档 id，变化即丢弃结果；连接与标签归属会话 | [x] |
| W15 | P1 | C5 Linux helper 原生接口：`XImage` 补 `bitmap_bit_order`、核对 `XTestFakeRelativeMotionEvent` 签名、绝对坐标按截图缩放还原 | [x] |
| W16 | P1 | C6 Linux 能力边界：拒绝 `element_id` 动作；实现指针/Esc 接管检测与锁屏（XQueryKeymap/XQueryPointer），不能保障的能力明确拒绝；launch 失败上报 | [x] |
| W17 | P1 | B6 browser 参数按 action 严格校验（url/text/label 与多余字段、类型、长度） | [x] |
| W18 | P1 | B7 账本 key 含页面/文档/目标后端身份，检查到发送期间占位，条目按会话隔离 | [x] |
| W19 | P1 | B8 后端返回执行阶段与明确 `uncertain`，不再靠英文正则判不确定；响应缺字段按不确定 | [x] |
| W20 | P1 | B9 统一截止时间与取消：传递截止时间，扩展 stop() 结算 pending，失联立即结算 | [x] |
| W21 | P1 | B10 扩展注册/就绪/失联三态，固定单次请求的实际后端，心跳失活截止 | [x] |
| W22 | P1 | B11 read 列出的控件与 type 可写控件一致；重名/多候选要求消歧，无焦点时明确拒绝 | [x] |
| W23 | P2 | B12 snapshot 明确为内部预留或接入后端 documentId/revision；异常 dialog 数据阻塞 | [x] |
| W24 | P2 | B13 扩展注入隔离执行（isolated world）并把"已发送/已提交/已观察"分开报告 | [x] |
| W25 | P1 | C7 部分执行汇报：helper 记录当前动作 started/uncertain，服务区分已完成/可能生效/未开始 | [x] |
| W26 | P2 | C9 树截断边界与空树 diff、缓存键含 scope/app/hwnd | [x] |
| W27 | P2 | C10 launch 解析后复核禁止清单；activate 多窗口匹配歧义停止并验证前台句柄 | [x] |
| W28 | P2 | C11 Windows 非 BMP 按 UTF-16 码元发送；Linux 发送前整段预检可输入性 | [x] |
| W29 | P2 | C12 helper 消费 deadlineMs；UIA 回调按进程实例隔离；强杀前协作停止 | [x] |
| W30 | P2 | C13 流式 UTF-8 解码；限制 get_text、截图、协议帧大小 | [x] |
| W31 | P2 | S2 审批摘要补齐 target/swipe 方向/activate 窗口/键/元素/background | [x] |
| W32 | P2 | S3 computer 结果标注不可信外部内容，overlay 只转发绘制字段；browser 失败结果同样警示 | [x] |
| W33 | P2 | S4 HUD 事件统一通道带会话/批次/序号，忽略过期与后台批次 | [x] |
| W34 | P2 | C8 文档与 autonomous 重定位规则对齐（重定位纳入询问或改文档） | [x] |

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 浏览器写保护与结果一致性 | W1, W2, W3, W4, W5, W6 | 条目全 [x]，Test plan 1–8 PASS，评审无阻塞 |
| 2 computer 目标绑定 | W7, W8, W9, W10, W11 | 条目全 [x]，Test plan 9–15 PASS，评审无阻塞 |
| 3 浏览器网络与扩展桥 | W12, W13, W14 | 条目全 [x]，Test plan 16–19 PASS |
| 4 Linux helper | W15, W16 | 条目全 [x]，Test plan 20–23 PASS |
| 5 其余 P2 与一致性 | W17–W34 | 条目全 [x]，Test plan 24–35 PASS |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| browser 写后不确定自动拦截 | modified | `src/agent.ts`、`src/tools/index.ts`、`src/tools/browser.ts`、`src/browser-write-ledger.ts` |
| browser 写前页面状态探测 | added | `src/agent.ts`、`desktop/app-main.js`、`desktop/extension/background.js` |
| browser bridge 动态发现 | modified | `src/server.ts`、`src/controller.ts`、`src/agent.ts` |
| computer 作用域/快照校验 | added | `src/computer.ts`、`src/computer-helper.mjs`、`src/computer-uia.cs` |
| computer 重定位身份重绑与敏感输入拒绝 | modified | `src/computer-helper.mjs`、`src/computer-uia.cs` |
| 结果替换后一致性 | modified | `src/agent.ts` |
| 扩展 Enter 取消语义 | modified | `desktop/extension/touch.js` |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 生产接线：不确定写被拦 | Agent + 假 bridge 返回超时/断连后再发同 action | 第二次不发给 bridge，返回"may already have happened" | `tests/browser-hardening.test.ts` | PASS |
| 2 (W1) | 成功后同 action 可重复 | 假 bridge 连续两次成功 click | 两次都发到 bridge | `tests/browser-hardening.test.ts` | PASS |
| 3 (W1) | 成功 read 清除不确定记录 | 不确定写 → read 成功 → 同写 | read 后写可以发出 | `tests/browser-hardening.test.ts` | PASS |
| 4 (W1) | page_probe 阻断 | 假 bridge `page_state` 返回 loading | 写 action 未发送且结果说明被阻断 | `tests/browser-hardening.test.ts` | PASS |
| 5 (W1) | 替换文本不泄漏原文 | 带 image part 的工具结果被 PostToolUse 替换 | 返回消息 text/parts 均为替换后文本，structured 被清除 | `tests/browser-hardening.test.ts` | PASS |
| 6 (W1) | 扩展 Enter 取消不提交 | fake DOM keydown preventDefault + INPUT/BUTTON | 不调用 requestSubmit/click | `tests/browser-touch.test.ts` | PASS |
| 7 (W2) | 注册后旧会话拿到新 bridge | 先创建 controller 再 POST /api/browser/bridge | 该会话 browser 工具使用新 bridge | `tests/browser-hardening.test.ts` | PASS |
| 8 (W3) | 页面探测失败保守拒绝 | `page_state` 请求抛错 | 写被拒并说明无法确认页面状态 | `tests/browser-hardening.test.ts` | PASS |
| 9 (W7) | 跨会话元素 id 失效 | 两个 scope 交替读取同一应用表格后用旧 id | 旧 id 返回 stale_target | helper 协议测试 + `tests/computer-hardening.test.ts` | PASS |
| 10 (W7) | 快照号校验 | 同 scope 但被另一 scope 覆盖表后使用旧 id | 拒绝并提示重新读屏 | `tests/computer-hardening.test.ts` | PASS |
| 11 (W8) | 重定位后仍校验身份 | 批次 activate 后点击别的窗口 | 拒绝而不是放行 | `tests/computer-hardening.test.ts` | PASS |
| 12 (W8) | activate 前台核验 | 焦点未切到目标窗口 | 返回错误并结束批次 | `tests/computer-hardening.test.ts` | PASS |
| 13 (W9) | 键别名风险 | `control+w`、`cmd+q`、`alt+F4` 等别名 | 与 `ctrl+w` 一样判为 risky | `tests/computer-hardening.test.ts` | PASS |
| 14 (W10) | 聚焦密码框拒绝输入 | helper 报告焦点为密码控件后 type/key | 拒绝且不发送输入 | `tests/computer-hardening.test.ts` | PASS |
| 15 (W10) | 树控件风险 | tree runtime id 命中"删除/发送"名称 | 判为 risky | `tests/computer-hardening.test.ts` | PASS |
| 16 (W12) | 扩展导航守卫 | 模拟扩展 tabs/scripting 导航到内网/元数据 | 导航被拒绝 | `tests/browser-network-guard.test.ts` | PASS |
| 17 (W13) | 未配对扩展被拒 | 无配对码 hello | 403 | `tests/browser-network-guard.test.ts`、`tests/browser-extension.test.ts` | PASS |
| 18 (W14) | 截图目标竞态 | 截图期间活动标签被切换 | 结果丢弃并报告目标变化 | `tests/browser-network-guard.test.ts` | PASS |
| 19 (W14) | 命令串行 | 两连接交替发 click/read | 按标签串行，不串页 | `tests/browser-network-guard.test.ts` | PASS |
| 20 (W15) | XImage 字段与坐标缩放 | 读取 helper 源码结构定义；toScreen 输入截图坐标 | 含 bitmap_bit_order；坐标乘 1/scale | `tests/computer-linux-hardening.test.ts`（源码/协议） | PASS |
| 21 (W15) | 相对移动签名 | 检查声明与调用参数个数 | 与 XTest 头文件一致 | `tests/computer-linux-hardening.test.ts` | PASS |
| 22 (W16) | Linux 拒绝 element_id | 传 element_id 的 click | 明确拒绝 | `tests/computer-linux-hardening.test.ts` | PASS |
| 23 (W16) | Linux 接管 | Esc/指针跳变 | 中途停止并报告 takeover | `tests/computer-linux-hardening.test.ts` | PASS |
| 24 (W17) | browser 参数严格校验 | 多余字段/错类型 | 拒绝并说明 | `tests/browser-p2-hardening.test.ts` | PASS |
| 25 (W18) | 账本按页面/目标区分 | 同 action 不同 URL/document | 不互相阻塞 | `tests/browser-p2-hardening.test.ts` | PASS |
| 26 (W19) | 后端 uncertain 字段 | ok:false + uncertain:true | 记 uncertain 不靠正则 | `tests/browser-p2-hardening.test.ts` | PASS |
| 27 (W20) | 取消结算 pending | 扩展 stop() 时有 pending | Promise 立即 settle | `tests/browser-p2-hardening.test.ts` | PASS |
| 28 (W21) | 三态连接 | 注册但未 ws / 心跳超时 | 不算可用、超时移除 | `tests/browser-p2-hardening.test.ts` | PASS |
| 29 (W22) | 控件一致性 | read 列表与 type 名称/多候选 | 同一规则、多候选要求消歧 | `tests/browser-p2-hardening.test.ts` | PASS |
| 30 (W23) | snapshot 版本 | createBrowserSnapshot 默认值 | 接入后端或标为内部 | `tests/browser-p2-hardening.test.ts` | PASS |
| 31 (W24) | 隔离注入 | 扩展 executeScript world | 使用 ISOLATED world | `tests/browser-p2-hardening.test.ts` | PASS |
| 32 (W25) | 部分执行汇报 | helper 中途失败带 started | 区分可能生效/未开始 | `tests/computer-p2-hardening.test.ts` | PASS |
| 33 (W26) | 树截断与空树 diff | 边界数量与空树 | 标截断、返回删除差异 | `tests/computer-p2-hardening.test.ts` | PASS |
| 34 (W27) | launch 解析后复核 | 快捷方式指向 cmd.exe | 拒绝 | `tests/computer-p2-hardening.test.ts` | PASS |
| 35 (W28–W34) | 其余 P2 | 见各 finding | 各条预期 | `tests/computer-p2-hardening.test.ts`、`tests/tool-consistency-hardening.test.ts` | PASS |

## Verification commands

- `node ./node_modules/typescript/bin/tsc --noEmit`
- `node --import tsx --import ./tests/fixtures/test-isolation.ts --test --test-force-exit tests/browser-core.test.ts tests/browser-tool.test.ts tests/browser-touch.test.ts tests/browser-guard.test.ts tests/browser-extension.test.ts tests/browser-hardening.test.ts tests/browser-network-guard.test.ts tests/browser-p2-hardening.test.ts`
- `node --import tsx --import ./tests/fixtures/test-isolation.ts --test --test-force-exit tests/computer.test.ts tests/computer-app-auth.test.ts tests/computer-enhancements.test.ts tests/computer-helper.test.ts tests/computer-hardening.test.ts tests/computer-linux-hardening.test.ts tests/computer-p2-hardening.test.ts tests/tool-consistency-hardening.test.ts`
- `npm run build:core`

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| `tests/browser-hardening.test.ts` | 阶段 1 验收测试 |
| `tests/computer-hardening.test.ts` | 阶段 2 验收测试 |
| `tests/browser-touch.test.ts` 中新增 Enter 取消用例 | 阶段 1 验收测试 |
| `tests/browser-bridge-hardening2.test.ts`、`tests/browser-bridge-hardening3.test.ts` | 阶段 3/桥接加固验收测试 |
| `tests/browser-p2-hardening.test.ts`、`tests/browser-network-guard.test.ts` | 阶段 5 浏览器 P2 与网络守卫验收测试 |
| `tests/computer-helper-hardening2.test.ts`、`tests/computer-p2-hardening.test.ts`、`tests/computer-linux-hardening.test.ts` | 阶段 4/5 computer 与 Linux 验收测试 |
| `tests/tool-consistency-hardening.test.ts`、`tests/security-hardening.test.ts` | 审批摘要/结果一致性/安全加固验收测试 |

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| macOS computer 执行器 | 平台未实现，不在审查范围 | 需要 macOS 支持时 |
| Linux X11 实机验证 | 当前主机为 Windows，无 X11 环境；以源码/协议测试覆盖 | 有 Linux 环境时 |
| 全屏保护的专门规则 | 属产品决策（锁屏/安全桌面/全屏应用分别如何） | 用户提出明确要求时 |
| DNS 解析到内网（DNS rebinding / 通配 DNS 服务） | 扩展 Service Worker 与内置浏览器导航事件看不到解析后的地址；已在服务层 `blockedNavigation`/`hostReachesPrivate` 做请求前解析校验并在代码注释登记，彻底关闭需请求层本地代理或 DNS pinning | 引入本地代理或请求拦截时 |
| 扩展 MV3 无阻塞式 webRequest | 用户/页面触发的导航只能在 webNavigation 事件层跳空白页，模型驱动的 open/execute 已同步前置拦截；事件层竞态是已知残余 | 平台提供 blocking 请求拦截或换用本地代理时 |
| 真实浏览器/Windows UIA 实机验证（弹窗、配对确认、ISOLATED 注入、UIA 编译与焦点） | 本轮只跑 Node 协议测试、源码结构与纯函数测试，按约束不启动真实窗口/浏览器 | 有可用桌面环境做手工冒烟时 |
| X11 锁屏检测与键盘布局 | 依赖 libXss 扩展，缺失时保守拒绝输入；输入预检按美式布局假设并在错误信息声明；无 X11 环境未实机验证 | 有 Linux X11 实机环境时 |
| 扩展网络白名单与桌面环境变量不同步 | 扩展守卫读 `chrome.storage.local.navigationAllowlist`，与桌面进程 `NEXON_NETWORK_ALLOWLIST` 无自动同步 | 需要统一配置来源时 |
| 内置 webview 无法观察 JS dialog / 无 documentId | `page_state` 固定 `dialogSupported:false`，src 只按 loading 阻断且异常 dialog 形状仍保守阻塞；内置截图只按 URL 判目标变化 | Electron 提供 dialog/documentId 能力时 |

## Rollback

各阶段独立可回滚：每阶段只动本阶段文件集合，`git revert` 单提交即可；无数据格式变更（账本、快照号、作用域均为内存态，重启即清）；无持久化迁移。桌面端配对状态写到 `userData/extension-pairing.json`（权限 0600），回滚到旧版后该文件被忽略，可直接删除；扩展新增 `desktop/extension/guard.js`（已由 `desktop/extension/**` 打包白名单覆盖）。注意 `tests/browser-core.test.ts` 现有 `nextRetryDecision(succeeded)` 断言随 W2 语义变化更新。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1 浏览器写保护与结果一致性 | 2026-12-29 | tsc 0；browser 64/64（阶段 1 时点）；build:core 0 | PASS |
| 2 computer 目标绑定 | 2026-12-29 | tsc 0；computer-hardening 5/5；computer 全套 51/51；build:core 0 | PASS（待复审） |
| 3 浏览器网络与扩展桥 | 2026-12-29 | browser-network-guard + browser-extension 等 73/73；tsc 0 | 实现完成，待复审 |
| 4 Linux helper | 2026-12-29 | computer-linux-hardening 15 项（含 enhancements）；tsc 0 | 实现完成，仅源码/协议测试，无 X11 实机 |
| 5 其余 P2 | 2026-12-29 | browser 全套 83/83；computer 全套 63/63（含 tool-consistency-hardening 5/5）；tsc 0；build:core 0 | 实现完成，待复审 |
| 终审后修复 | 2026-12-29 | advisor 终审列阻断 10 项/应修 14 项已逐条修复；browser 95/95、computer 74/74（含 browser-bridge-hardening2、computer-helper-hardening2、tool-consistency-hardening 9 项）；tsc 0；build:core 0 | 修复完成，待 advisor 复审 |
| 第二轮修复（advisor + reviewer） | 2026-12-29 | 第二轮 advisor 阻断 7/应修 8 与 reviewer P1×3/P2×4 修复；browser 108/108、computer 77/77（含 browser-bridge-hardening3、computer-helper-hardening2、tool-consistency-hardening 10 项）；tsc 0；build:core 0 | 修复完成，待 guard 复审 |
| 第三轮修复（guard 安全审查） | 2026-12-29 | guard 阻断 1（launch 尾点/解释器绕过）、应修 4（配对码改扩展生成且不回传/限速/上限、修饰键 Enter 风险、扩展子框架守卫、锁屏桌面名）与可留项修复；新增 `tests/security-hardening.test.ts`；全量定向 194/194；tsc 0；build:core 0 | 修复完成，待复审 |
| 收尾 | 2026-12-29 | 计划状态全部回填 `[x]`；已知越界改动：工作区另含 structure gate（`scripts/check-structure.mjs`、`scripts/run-gates.mjs`、`package.json`、`tests/structure-rules.test.ts`、`tests/harness-gates.test.ts`、`AGENTS.md`、`docs/development.md`）与 5 个 panel 的 beUI 改造，与本批无关，提交时应拆开 | 待用户授权提交 |
