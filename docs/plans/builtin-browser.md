# 内置浏览器：右侧面板、登录态与模型工具

- Status: active
- Plan date: 2026-12-12
- Risk: high

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目。

## Goal / Why
桌面应用里有一个真正的浏览器（右侧面板），登录态持久；模型通过 `browser` 工具打开、读取、点击、输入这个页面。用户 2026-12-12 要求面板与工具两者。

## Scope
- Must-have: 右侧「浏览器」面板（一行工具栏：后退/前进/刷新或停止、胶囊地址栏、在系统浏览器打开）；Chromium webview + 独立持久 partition；`browser` 工具（open/read/click/type/back/forward/reload/stop）；面板未打开时自动打开；http/https 限制、弹窗拦截、权限拒绝、webview 收紧；公网页面不能把浏览器带进本机、内网或云元数据地址。
- 未兑现（必须知道）: 上一条的最后半句只做到导航事件这一层。公网名字解析到私有地址（nip.io 类）的页面内跳转、页面子资源请求（`fetch`/XHR/WebSocket）、DNS 重绑定三项要请求层拦截，本批次不做（见 Deferred）。在此之前是否暂不把 `browser` 工具提供给模型，待用户决定。
- Out of scope: 多标签、下载管理、书签、密码管理器、与系统浏览器共享登录态、插件界面运行时、请求层拦截（见 Deferred）。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| WebContentsView 原生覆盖层 | 永远画在页面之上，会盖住弹层与设置页；webview 随布局裁剪 |
| 读用户 Chrome/Edge 的 Cookie 文件 | Chrome 127 起 ABE 使其他程序无法解密，且默认 profile 忽略调试端口 |
| 让服务进程自己起无头浏览器 | 用户要的是看得见、能登录的页面；无头浏览器没有登录态 |
| 页面里用 iframe 直接嵌任意站点 | 绝大多数站点 `X-Frame-Options`/CSP 拒绝，且没有导航控制 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 渲染层浏览器面板与六语言文案 | [x] |
| W2 | P0 | 桌面壳：webview 收紧、导航/弹窗/权限限制 | [x] |
| W3 | P0 | 桌面壳：本机控制端点与桥注册 | [x] |
| W4 | P0 | 内核：`browser` 工具与桥路由 | [x] |
| W5 | P1 | 审批：click/type 在 plan 拒绝、confirm 询问 | [x] |
| W6 | P1 | 真实窗口探针：面板、导航、登录态、工具链路 | [x] |
| W7 | P1 | 全量测试与计划回填 | [x] |
| W8 | P1 | 按用户反馈重做面板：一行 48px 的工具栏，没有底色与分隔线；裸的圆形图标按钮，图标用文字色；胶囊地址栏；页面铺满，外面不套卡片；空态是大号淡色地球加标题 | [x] |
| W9 | P0 | 导航规则：覆盖所有框架与重定向（`will-navigate` 换成 `will-frame-navigate` 与 `will-redirect`）；地址分类改为按 16 字节判断；服务端与桌面端共用一张地址表。当时同时把规则改成「按来源页判断」，这一半当天经审查撤回（W11） | [x] |
| W10 | P1 | 导航规则的独立审查：四轮。第一轮改派通用代理；第三轮 `reviewer` + `guard`；第四轮同两位复核新增改动，结论均为本轮改动可放行；整个 Must-have 仍差请求层三项（见 Scope 的「未兑现」） | [x] |
| W11 | P0 | 审查后的修复：页面自己的导航（链接、脚本、重定向、iframe）目标是本机/内网/云元数据或非 http(s) 一律拦，不读来源；模型的后退/前进先查要落到的那一页；名字解析失败即拒；页面开窗一律拒绝、不转交系统浏览器；分类器补 IPv4 转换地址与 6to4；被拒的 `open` 在判定层直接拒、不先弹审批卡 | [x] |
| W12 | P2 | 工具结果去掉与桌面返回值重复的文案（`reloaded reloaded` 这类） | [x] |
| W13 | P0 | 打包清单补上 `desktop/browser-guard.js`（清单是逐个文件的白名单，漏了它发布版启动即崩）；加一条确定性检查：沿启动链追 require，逐个核对是否在清单里 | [x] |
| W14 | P0 | 第三轮审查后的修复：历史条目读不出来时拒绝（原先跳过检查）；后退/前进落地后核对地址；子框架允许加载 `about:`/`data:`/`blob:`/`javascript:`（原先被拦，站点的这类框架全空白）；NAT64 与 `fec0::/10` 两层一致；主机名去掉所有尾点；非 http(s) 的 `open` 给对理由；`open` 遇到被拦的重定向时说明原因；先查桥再解析名字；成功结果的 note 清洗；token 常数时间比较 | [x] |
| W15 | P1 | 第四轮复核（同两位，只审新增改动）后的修复：NAT64 只对固定的 `64:ff9b::/96` 解出内嵌 IPv4 再判，本地使用段 `64:ff9b:1::/48` 整段拒绝（里面允许更长的子前缀，按 /48 解会判错）；`open` 落地后也核对地址；是否中止按错误码而不是按消息判断；被拦计数只算主框架；后退/前进落到「现在重定向进本机」的条目时返回拒绝而不是成功；历史步骤的判断抽成纯函数；打包链检查测试与发布检查共用一份追链，覆盖单引号与按路径加载的文件 | [x] |
| W16 | P2 | 浏览器的快捷键改为 Alt+0：界面菜单原先按顺序标成 Alt+10（键盘上没有这个键），实际也没有按键处理 | [x] |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 右侧列多一个浏览器面板 | added | `desktop/renderer/src/panels/browser-panel.tsx`、`panels/index.tsx`、`panels/strings.ts` |
| 面板正文可自带布局 | modified | `panels/shared.tsx` `PanelShell` |
| 主窗口允许 webview，且只按浏览器的规则 | modified | `desktop/app-main.js` |
| 模型可操作浏览器 | added | `src/tools/browser.ts`、`src/server.ts`、`src/policy.ts` |
| 浏览器能去哪：地址分类与页面内导航的判断 | added | `desktop/browser-guard.js`（纯函数）、`desktop/app-main.js` `guardPageNavigation` |
| 页面里的框架（iframe）与重定向也按同一条规则 | modified | `desktop/app-main.js`：`will-navigate` 换成 `will-frame-navigate` 与 `will-redirect` |
| 模型的后退/前进先看要落到哪一页 | added | `desktop/app-main.js` `runBrowserAction`（back/forward 分支） |
| 页面开不了窗口，也不转交系统浏览器；外面去的链接只从面板按钮打开 | modified | `desktop/app-main.js`：webview 的 `setWindowOpenHandler` |
| 打开本机/内网/元数据地址的 `open` 不弹审批卡，直接拒并说明 | added | `src/policy.ts` `browserOpenHeld`、`BROWSER_OPEN_HELD` |
| 非 http(s) 的 `open` 同样直接拒，理由是「需要 http(s) 地址」 | added | `src/policy.ts` `BROWSER_OPEN_SCHEME` |
| 模型 `open` 的名字解析不到就拒 | modified | `desktop/app-main.js` `hostReachesPrivate`；`src/tools/browser.ts` `blockedNavigation` |
| 后退/前进与 `open` 落地后：地址变了且被规则拒绝就停下并返回失败；落到重定向被拦的条目返回拒绝 | added | `desktop/browser-guard.js` `historyStepRefused`、`historyStepOutcome`、`openLanded`；`desktop/app-main.js` |
| 页面里的框架可以加载 `about:`、`data:`、`blob:`、`javascript:` | modified | `desktop/browser-guard.js` `pageNavigationRefused(to, inFrame)` |
| NAT64：固定的 `64:ff9b::/96` 按内嵌 IPv4 判，本地使用段整段拒绝，两层一致 | modified | `desktop/browser-guard.js` `nat64Embedded`；`src/providers/probe.ts` `nat64Embedded` |
| `open` 的页面通向被拦的地址时，结果说明原因而不是给错误码 | added | `desktop/browser-guard.js` `openLoadFailed` |
| 打包清单里有启动链上的每个桌面模块 | added | `electron-builder.yml`、`tests/packaging.test.ts`、`scripts/startup-chain.cjs`、`scripts/release-check.cjs` |
| 浏览器的快捷键是 Alt+0；视图菜单、帮助、设置页都这么写 | modified | `desktop/renderer/src/panels/shortcuts.ts`、`App.tsx`、`TitleBar.tsx`、`desktop/app-main.js` 的原生菜单 |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 六语言键与占位符一致 | 全部面板字符串 | 无缺键/空串 | `tests/panel-strings.test.ts` | PASS |
| 2 (W1) | 地址只接受 http/https，裸主机补 https | `example.com`、`javascript:alert(1)`、`file:///x` | 前者 `https://example.com/`；后两者拒绝 | `targetAddress` + 探针（`javascript:` 被拒且页面不动） | PASS |
| 3 (W2) | webview 无 preload、无 node、sandbox、固定 partition | 真实窗口 attach | 参数被强制改写 | 探针读页面：`typeof require === "undefined"`、UA 含 Electron | PASS |
| 4 (W3) | 桥端点只认本机 token | 无 token/错 token 的 POST | 403，不执行动作 | `tests/browser-tool.test.ts`（`isLoopbackBridge`、注册路由、认证头） | PASS |
| 5 (W4) | 工具参数与转发 | 注入 fetch 的单元测试 | URL/头/body 正确；桥缺失给说明 | `tests/browser-tool.test.ts`（17/17） | PASS |
| 6 (W6) | 面板导航与工具链路 | 真实窗口：页面以公网名字提供（`page.probe.test`，只在测试浏览器内解析到本机），工具 read/click/type/back/reload | read 返回页面文本；click 后跳转；type 后字段有值；back 回到上一页 | `node .devflow/tmp/browser-probe.cjs`（45/45，退出码 0） | PASS |
| 7 (W6) | 登录态持久 | 页面写 cookie，关闭面板再打开并重新加载 | cookie 仍在 | 同上（`loginStateSurvivesPanel`） | PASS |
| 8 | 全量 | 安静机器一次前台 | 0 失败 | `npm test`（1294 项、1288 通过、0 失败、6 跳过，75.7 秒，退出码 0） | PASS |
| 9 (W9) | 页面进不了本机、内网与云元数据 | 43 个目标地址（回环、私网、链路本地、映射/转换/6to4/NAT64 IPv6、元数据主机名，含缩写、十六进制、八进制、百分号编码、多尾点、用户信息段写法）与 6 个非地址 | 前者与后者全部拒绝；18 个公网地址放行（含用户信息段、路径、查询串里「看起来像本机」的，以及 NAT64 固定前缀后面的公网 IPv4） | `tests/browser-guard.test.ts`（10/10） | PASS |
| 10 (W11) | 规则不读来源 | 函数只收目标地址（和「是不是子框架」）；从公网、本机、内网页面的目标各问一遍 | 到本机/内网/云元数据一律拒绝，到公网放行 | 同上 | PASS |
| 11 (W11) | 已知代价：本机页面的链接被拦 | 真实窗口：地址栏打开 `127.0.0.1` 的页面，点它自己的链接，再用脚本跳转 | 页面不动；服务器一次都没收到 `/second` | `browser-probe`（`addressBarOpensLocalPage`、`ownLocalPageCannotFollowItsLinks`） | PASS |
| 12 (W9) | 框架与重定向在真实窗口里的行为 | 公网名字的页面里放 iframe：`src="/target"`、`srcdoc` 里相对跳转、`src="/redirect"`、`src` 是字面本机地址、`src="/bounce"`（302 到字面本机地址） | 前三个到达服务器；后两个被拦，服务器没收到目标页，框架停在 `about:blank` | `browser-probe`（`frameFollowsItsPage`、`frameWithoutAnAddressFollowsItsPage`、`frameFollowsARedirect`、`frameToALocalAddressIsHeld`、`frameRedirectToALocalAddressIsHeld`） | PASS |
| 13 (W9) | 服务端与桌面端的地址判断一致 | `tests/fixtures/private-addresses.json`（65 个该拦的、30 个该放的） | 两层的分类器、以及真正做决定的两处（`browserOpenHeld`、`pageNavigationRefused`）对每个地址的答案都与表一致 | `tests/private-addresses.test.ts`（5/5） | PASS |
| 14 (W8) | 面板的几何，空态与已加载两种状态 | 真实窗口：工具栏、四个按钮、地址栏、页面区、空态 | 工具栏 48px 且无底无边框；按钮 28px 圆形、静止无边无底、图标 16px 且是文字色；地址栏 32px 胶囊；页面宽等于卡片宽减 2、贴到卡片底；空态图标 64px，加载后消失；加载前后工具栏不动 | `node .devflow/tmp/look-probe.cjs`（13/13，退出码 0） | PASS |
| 15 (W11) | 页面的链接、脚本、重定向到字面本机地址被拦 | 真实窗口：公网名字的页面上，链接、`onclick` 脚本、302 各指向 `http://127.0.0.1:<端口>/held` | 三者都被拦，服务器没收到 `/held`，页面留在原处；同页面上留在本机之外的链接与重定向照常跟随 | `browser-probe`（`linkToALocalAddressIsHeld`、`scriptToALocalAddressIsHeld`、`redirectToALocalAddressIsHeld`、`pageFollowsItsOwnLinks`、`pageFollowsARedirect`） | PASS |
| 16 (W11) | 模型的后退/前进先看要落到的那一页 | 真实窗口：历史里有一页是字面本机地址；模型 back 落到公网页、forward 落到本机页；再让 back 落到本机页 | 落到公网页的放行；落到本机页的返回拒绝，页面不动 | `browser-probe`（`toolGoesBackFromALocalPage`、`forwardToALocalPageIsRefused`、`backToALocalPageIsRefused`） | PASS |
| 17 (W11) | 页面开不了窗口 | 真实窗口：页面无手势调用 `window.open("https://example.com/", "_blank")` | 返回 null；调试端口里没有新 target | `browser-probe`（`pageCannotOpenAWindow`） | PASS |
| 18 (W11) | 名字解析不到就拒 | 单测注入一个抛错的 `lookup`；真实窗口让模型打开 `nexon-probe.invalid` | 两层都拒绝，文案说明名字解析不到，页面不动 | `tests/browser-tool.test.ts`；`browser-probe`（`unresolvedNameRefused`） | PASS |
| 19 (W11) | 被拒的 `open` 不先弹审批卡 | 四种模式下 `decideBuiltinTool` 对 9 个本机/内网/元数据地址；真实窗口让模型打开 `127.0.0.1` | 一律 `deny`，带拒绝理由与办法，不产生审批事件；公网地址仍按模式询问 | `tests/browser-tool.test.ts`（去掉修复后该用例失败，恢复后通过）；`browser-probe`（`heldOpenIsNotAsked`、`heldOpenReadsCleanly`） | PASS |
| 20 (W12) | 工具结果一句话只说一遍，并说出是哪一页 | 真实窗口：工具 reload 的结果 | `[browser] reloaded http://…/`，不再出现 `reloaded reloaded` | `browser-probe`（`toolResultSaysItOnce`） | PASS |
| 21 (W13) | 打包清单里有启动链上的每个桌面模块 | 读 `electron-builder.yml`，从 `desktop/main.js` 和 `desktop/app-main.js` 沿相对 require 追下去 | 每个被加载的文件都被清单覆盖 | `tests/packaging.test.ts`（1/1；修复前失败并点名 `desktop/browser-guard.js`） | PASS |
| 22 (W13) | 打包版能启动 | 实际打包（`electron-builder --dir`，用本机同版本的 Electron），再用应用自带的冒烟模式启动 | 退出码 0；报告 `page:true`、`ready:true`；asar 列表里有 `desktop\browser-guard.js` | `node .devflow/tmp/pack-smoke.cjs` | PASS |
| 23 (W14) | 子框架可以加载没有网络地址的东西 | 真实窗口：公网名字的页面里 `blob:` 框架、`data:` 框架（后者向父页面回报） | 两个框架都加载；字面本机地址的框架仍被拦 | `browser-probe`（`frameFromABlobLoads`、`frameFromDataLoads`） | PASS |
| 24 (W14) | 页面不能自己走历史回到本机页面 | 真实窗口：地址栏先开本机页、再开公网名字的页，页面脚本调 `history.back()` | 页面不动 | `browser-probe`（`pageCannotWalkBackIntoALocalPage`） | PASS |
| 25 (W14) | 历史条目再以重定向进本机时被拦；被拦的 `open` 说清原因 | 隐藏窗口（挂应用自己的规则）：后退到「现在改成 302 进本机」的条目；`loadURL` 遇到被拦的重定向 | 重定向被拦、页面不动、目标页没被请求；`loadURL` 以 `ERR_FAILED (-2)` 拒绝、停在上一页。`openLoadFailed` 的三种结果各有断言 | `.devflow/tmp/history-event-probe.cjs`；`tests/browser-guard.test.ts`（`openLoadFailed`） | PASS |
| 26 (W14) | 先查桥再解析名字；成功结果的 note 被清洗；空字段名按未给处理 | 注入会抛错的 `lookup` 与记录调用的 fetch；桌面返回带凭据形状参数的超长 note | 没有桥时 `lookup` 不被调用；note 限长且不含凭据；空 `label` 不转发，结果是「typed N characters into the field in focus」 | `tests/browser-tool.test.ts`（19/19） | PASS |
| 27 (W15) | NAT64：固定前缀按内嵌 IPv4 判，本地使用段整段拒绝 | `64:ff9b::7f00:1`（拦）、`64:ff9b::808:808`（放）、`64:ff9b:1:` 开头的各种写法含子前缀与内嵌公网 IPv4 的（都拦）、`64:ff9b:2::1`（放） | 两层分类器与两处决定一致 | `tests/private-addresses.test.ts`、`tests/browser-guard.test.ts`、`tests/browser-tool.test.ts` | PASS |
| 28 (W15) | 历史步骤与落地核对 | 纯函数：读不出的条目、`about:blank`、本机地址、公网地址；步进后「没动且被拦过」「动了且落在被拒地址」「照常落地」；`open` 落地或自己换了导航后落在被拒地址 | 各返回对应的拒绝或结果；错误消息里带 `-3`/`ERR_ABORTED` 字样的失败不会被当成中止 | `tests/browser-guard.test.ts`（`historyStepRefused`、`historyStepOutcome`、`openLanded`、`openLoadFailed`） | PASS |
| 29 (W15) | 打包链检查测试与发布检查共用一份追链 | `scripts/startup-chain.cjs` 被两边加载；链上有按路径加载的 `preload.js`、通知窗口的三个文件与图标 | `tests/packaging.test.ts`（1/1）；`node scripts/release-check.cjs release-new-check/win-unpacked` 全过；对旧包 `release-new4` 这一行失败并点名 `desktop/browser-guard.js` | 同左 | PASS |
| 30 (W16) | 浏览器的快捷键是 Alt+0 | `panelAccelerator` 对 10 个位置给出的键；每个键与位置的互逆；真实窗口里按 Alt+0、打开视图菜单读标签 | 全是键盘上有的键，第 10 个是 Alt+0；Alt+0 打开浏览器面板；视图菜单列 `Browser Alt+0`，没有 `Alt+10`，面板顺序与启动器一致 | `tests/panel-shortcuts.test.ts`（2/2）；`browser-probe`（`altZeroOpensTheBrowser`）；`node .devflow/tmp/menu-probe.cjs`（3/3，退出码 0） | PASS |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `npx --prefix desktop/renderer tsc -b desktop/renderer`
- `npx tsx --test tests/panel-strings.test.ts tests/browser-tool.test.ts tests/browser-guard.test.ts tests/private-addresses.test.ts tests/packaging.test.ts`
- 桌面主进程没有类型检查，改 `desktop/*.js` 后用它找未定义的名字：`npx tsc --noEmit --allowJs --checkJs --target ES2022 --module commonjs --moduleResolution node --skipLibCheck desktop/app-main.js desktop/browser-guard.js desktop/preload.js desktop/main.js 2>&1 | grep TS2304`（无输出即通过；另外约 17 条既有的类型松散问题不在其内）
- `node .devflow/tmp/browser-probe.cjs`、`node .devflow/tmp/look-probe.cjs`、`node .devflow/tmp/menu-probe.cjs`（真实窗口，隔离 home）。之前先 `npm run build:core` 与 `npm run build:renderer`：桌面应用启动的服务跑的是 `dist/`，不重建探针测的是旧代码，而且照样能通过
- `npm test`
- 打包：`npx electron-builder --dir --config electron-builder.yml -c.directories.output=release-new-check -c.electronDist=desktop/node_modules/electron/dist`（`electronDist` 让打包器用本机已装的同版本 Electron；不走网络的话它会在下载上超时）。看打包器自己的退出码，不要接在管道后面。
- 打包版启动检查：`node .devflow/tmp/pack-smoke.cjs`（应用自带的冒烟模式：`NEXON_DESKTOP_SMOKE=1`，自己用临时数据目录，打印一行 JSON 后退出）

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 下载管理 | 默认下载已可用，只是没有界面 | 用户报告下载找不到时 |
| 多标签 | 面板一列一页已够用 | 用户要求多标签时 |
| 与系统浏览器共享登录态 | Chrome 127 起不可行 | 不再考虑 |
| 页面内的开发者工具 | 主进程可开，但入口与权限要设计 | 需要调试页面时 |
| 解析到私有地址的主机名（页面跳转过去，或模型 `open` 的页面重定向过去） | **未兑现的 Must-have。** 导航事件层只看字面地址。模型的 `open` 只解析**起始**地址：之后页面 302 到一个解析到本机/内网的名字时拦不住，页面以那个名字为源加载，模型随后能 `read` 到它。要补需要在请求层（`webRequest.onBeforeRequest`）做带异步解析的拦截，并在 `onResponseStarted` 用实际连到的地址兜底 | 立批次做请求层拦截时；用户遇到具体案例时提前 |
| 页面发出的子资源请求（`fetch`、XHR、WebSocket） | **未兑现的 Must-have。** 不经过导航事件，不过滤；打开的页面因此可以向本机发请求但读不到回应（不同源）。与上一项同一批做 | 同上 |
| DNS 重绑定 | 名字在解析时是公网、连接时是内网；只有请求层拿得到实际连接的地址 | 同上 |
| 本机开发页面在浏览器里能跟随自己的链接 | 取决于上面三项：请求层知道每个请求自己的来源与实际连到的地址，到时可以让本机页面的页面内导航放行 | 请求层拦截之后 |
| 被拦时给一句说明 | 现在被拦是静默的：点了链接没有反应。要在面板上显示「已拦下指向本机的跳转」需要主进程通知渲染层 | 用户反馈「链接点不动」时 |
| 地址失焦时居中显示 | 参照应用在宽地址栏上这样做，但它的面板很窄时会改回左对齐；本面板约 340px，直接用左对齐 | 右列能拖到很宽之后 |
| 「最近访问」列表与「更多」菜单 | 参照应用空态有最近访问、右侧有更多菜单（导出、站点权限、开发者工具）；本轮只做工具栏的结构 | 用户要这些功能时 |

## Rollback
- 删掉 `browser` 面板条目即恢复原启动器；webview 标签不再创建，`webviewTag` 可一并去掉。
- 服务侧 `browser` 工具调用在桥缺失时只返回说明，回滚内核不影响对话。
- 浏览器 partition 数据在用户数据目录的 `Partitions/nexon-browser` 下，可单独删除。
- 导航规则单独可退，但不建议：把 `pageNavigationRefused` 改回「按来源页放行」只需改 `desktop/browser-guard.js` 这一处函数，代价是模型的 `open` 可以经一次重定向到达回环（审查实测）。地址分类的字节级写法与两层共用的地址表不依赖这条规则。
- 被拒的 `open` 不弹审批卡这一条单独可退：删掉 `decideBuiltinTool` 里调用 `browserOpenHeld` 的那一行即恢复「先问人、再由工具拒绝」，工具自己的判断不受影响。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| W1–W6 | 2026-12-12 | `browser-probe` 14/14；`browser-tool` 22/22 | 面板、桌面壳、控制端点、工具、审批走通 |
| 审查修复 | 2026-12-12 | 两轮审查（reviewer + guard）的 P1/P2 | open 审批、read 手势、partition、审批不复用、URL 脱敏、autonomous、allowlist、DNS 预解析、桌面分类器；其中「页面内跳转到私有地址一律拦」在落地后没有重跑探针 |
| 回归 | 2026-12-12 | `browser-probe` 同一处失败两次；日志里 click 成功、导航被拦；`node -e` 实测三个映射地址被判为公网 | 审查修复留下两处：本机开发页面的链接全部失效；`http://[::ffff:127.0.0.1]/` 被当成公网 |
| W9 | 2026-12-12 | `tests/browser-guard.test.ts`、`tests/private-addresses.test.ts`（10 项）；`browser-probe` 24/24；独立脚本 `.devflow/tmp/frame-event-probe.cjs` 量出各导航事件带的字段 | 覆盖所有框架与重定向；分类按 16 字节；两层共用一张地址表。同时把规则改成按来源页判断，这一半当天经审查撤回（见下一行）。过程中我自己删 `require` 漏了一处，探针在模型的 `open` 那一步抓到并修掉 |
| W9 复审 | 2026-12-12 | 独立安全审查（通用代理；`guard` ×2、`reviewer` ×1 因模型通道的服务端错误未能启动）列出 H1、H2、M1、M2、M3、L1、L4；我用纯函数复现，并用 Electron 隐藏窗口实测 H2、M1、L1（`.devflow/tmp/navigation-event-probe.cjs`、`review-repro.ts`） | 「已在本机就放行」机制不成立：`loadURL` 链上重定向时 frame 仍报告上一页，公网页面重定向进本机与本机开发页面分不开。此前我告诉用户「开发页面链接点不动已修」，这个说法已更正 |
| W8 | 2026-12-12 | 用户：「样式像原生组件做的浏览器 按钮样式啥都没有」「看看 zcode 内置浏览器怎么做的」；读了参照实现的工具栏与按钮（抽查过原文）；`look-probe` 13/13 | 工具栏去掉底色、分隔线与按钮外框；地址栏改胶囊；页面铺满；空态换大号淡色地球 |
| W11、W12 | 2026-12-12 | `browser-guard` 5/5、`private-addresses` 4/4、`browser-tool` 17/17；`browser-probe` 41/41；`look-probe` 13/13；`npm test` 1288 项、0 失败，退出码 0 | 撤回到「不读来源、字面是本机一律拦」；后退/前进查历史目标；解析失败即拒；开窗只拒绝；分类器补转换地址与 6to4；被拒的 `open` 在判定层直接拒。探针改用只在测试浏览器内解析到本机的公网名字（`--host-resolver-rules`），页面内导航与字面本机目标分开测。过程中两次把探针自己的预期写错（后退落在哪一页、断言放在哪一轮），都是探针的问题；另有一次在重建服务之前跑了探针，39/40 通过但测的是旧构建——桌面应用启动的服务跑的是 `build:core` 的产物，重建后才是 41/41 |
| 第三轮审查（reviewer + guard） | 2026-12-12 | 两位各自跑的点名单测与类型检查；我在隐藏窗口里补量了四条它们标为未实测的路径（`.devflow/tmp/history-event-probe.cjs`） | 本轮修复机制成立，无新增 P0/P1。reviewer 报 1 条 P0：打包清单是逐个文件的白名单，漏了 `desktop/browser-guard.js`，发布版启动即崩（开发路径与探针都不会暴露）。其余：历史条目读不出来时放行（fail-open）、落地后不核对、服务端分类器缺 NAT64 与 `fec0::/10`、表测试不走做判定的函数、双尾点主机名、非 http(s) 的拒绝理由、被拦重定向的 `open`、先解析后查桥等。补量发现一处功能回归：`data:`/`blob:` 子框架被规则拦了 |
| W13、W14 | 2026-12-12 | `browser-guard` 7/7、`private-addresses` 5/5、`browser-tool` 19/19、`packaging` 1/1（修复前失败并点名缺失文件）；`browser-probe` 44/44；`npm test` 1294 项、0 失败，退出码 0；实际打包后 asar 里有 `desktop\browser-guard.js`，打包版冒烟启动退出码 0 | 逐条处理见工作项。两处取舍：NAT64 没有按审查建议「整体拒绝前缀」，而是两层都解出内嵌 IPv4 再判——整段拒绝会让 DNS64 网络上每个名字都被拒（服务端拿 `isBlockedAddress` 判解析结果）；`-3` 分支「误报成功」经实测不成立（被拦的重定向是 `ERR_FAILED (-2)`），但理由是错误码，改为说明原因。第一次打包因下载超时失败，我把管道末尾的退出码当成了打包器的，更正后用本机 Electron 重打 |
| 第四轮复核（reviewer + guard） | 2026-12-12 | 两位各自跑点名单测与类型检查；`.devflow/tmp/history-event-probe.json`（挂产品规则重量，子框架放宽后 `data:`/`blob:` 框架不再被拦） | 本轮改动可放行，无新增 P0/P1。guard 不同意 NAT64 的处理：本地使用段 `64:ff9b:1::/48` 里允许更长的子前缀，按 /48 解码在这种网络上会把「实际落到本机或元数据」的地址判成公网（它给出了具体输入）——我同意，改回整段拒绝，只对固定的 `64:ff9b::/96` 精确解码。其余：被拦计数把子框架也算进去会说错 `open` 的失败原因；后退落到「现在重定向进本机」的条目时返回成功并空等 2 秒；`about:blank` 作为历史目标时理由不对；`open` 成功路径不核对落地地址；按消息正则判断中止；打包链测试自己复制了一份追链且只认双引号、不覆盖按路径加载的文件；空 label 的结果重复动词 |
| W15、W16 | 2026-12-12 | `browser-guard` 10/10、`private-addresses` 5/5、`browser-tool` 19/19、`packaging` 1/1、`panel-shortcuts` 2/2；`browser-probe` 45/45；`menu-probe` 3/3；`scripts/release-check.cjs` 对新包全过、对旧包点名缺失文件 | 复核意见全部处理。快捷键：用户指出「浏览器的快捷键应该是 Alt+0，哪里有 10 这个选项」——界面菜单按启动器顺序编号，第 10 个成了 Alt+10，而且当时根本没有按键处理；现在是 Alt+0，原生菜单的面板顺序与加速键同步改成与页面一致（原先原生菜单还是旧的编号，页面不处理时同一个键会打开另一个面板） |
