# 供应商 OAuth 登录、默认目录与设置页交互打磨

- Status: done
- Plan date: 2026-12-22
- Risk: high（OAuth 令牌、凭据存储与请求鉴权属于安全面；同时包含设置页交互改动）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
让供应商管理具备账号登录（OAuth / 订阅）能力、更完整的默认预设与图标，并修掉添加/删除/模型列表上的交互缺陷。成功标准：OAuth 预设可完成登录并用于对话、令牌安全落盘与刷新、默认目录覆盖常用供应商、缺失图标与自定义 favicon 可用、设置页 5 项交互问题修复，并有定向测试与真实窗口验证。

## Scope
- Must-have: W1–W8（OAuth 数据与凭据、OAuth 引擎、请求链路与服务端路由、OAuth 与默认预设扩充、内置图标与 favicon 抓取、设置页交互修复、OAuth 界面、验证与审查）。
- Out of scope: Claude / ChatGPT 订阅账号登录（依赖官方 CLI 或私有客户端，见 Deferred）；自定义供应商 OAuth 描述编辑；Bedrock / Vertex / Gemini 原生等新 wire protocol；修改已有 API Key 凭据格式。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 渲染层直接加载远程 favicon URL | CSP `img-src` 不允许任意外部图片，且绕过服务端地址校验 |
| 把 OAuth 令牌写进 providers.json | 令牌是凭据，必须留在 0600/受限 ACL 的 credentials.json |
| 预设卡片保留加载/成功态翻转动画 | 与「点击后直接进入配置」的诉求冲突 |
| 模型删除确认使用全局居中弹窗 | 用户要求锚定在删除按钮上方，不打断行内操作 |
| 首次登录自动打开浏览器 | 需要用户明确点击「登录」后再打开，避免意外弹窗 |
| 用独立文件存 OAuth 令牌 | 复用现有凭据文件的权限、锁与原子写入，减少第二套安全路径 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 供应商数据与凭据：`ProviderProfile` 支持 `auth: "oauth"` + `oauth` 描述符（校验、保存、导入导出、删除联动）；OAuth 令牌 blob 存于 credentials.json 保留条目 `:oauth:<id>`，提供读写删与状态描述；`describeKey`/导出不泄露令牌 | [x] |
| W2 | P0 | OAuth 引擎：device-code 与 authorization-code(PKCE) 流程、本地回调服务（127.0.0.1 随机端口/固定端口、state 校验、静态结果页）、超时/取消/单飞刷新、各供应商契约（openrouter / minimax / nous / copilot / generic-xai）、令牌过期判断与刷新、错误脱敏 | [x] |
| W3 | P0 | 请求链路与服务端：OAuth 档案在 factory 中按请求取新鲜令牌（Bearer 鉴权，Anthropic 支持 bearer；Copilot 账户 URL 与推理头）；resolve/probe/model-probe/模型发现支持 OAuth；`POST/GET /api/providers/:id/oauth/login|status|cancel|logout`；providerRow 返回 oauth 状态 | [x] |
| W4 | P0 | 默认目录扩充：新增 OAuth/订阅预设（OpenRouter、MiniMax 中国/国际、Kimi Code、Nous、GitHub Copilot、xAI 订阅）与 API Key/本地无 Key 预设（LongCat、Kimi 国际、MiniMax 国际、硅基流动国际、阿里百炼 Token Plan 个人版、Vercel AI Gateway、Ollama Cloud、LiteLLM、LM Studio、llama.cpp、vLLM、讯飞 MaaS、OpenHubs、Hinoki、Agnes、Open Design、Command Code、Token Rhythm、Magpie）；模板接口投影 `auth`/`oauth` | [x] |
| W5 | P0 | 内置图标与自定义 favicon：补齐缺失内置 logo 资源并更新 NOTICE；新增服务端 favicon 抓取（仅 http/https、禁凭据、DNS 固定、禁重定向、禁 link-local/元数据、超时/大小/图片类型限制、缓存）与渲染层回退（无内置图标时按 apiBase 取 favicon，失败回退首字母） | [x] |
| W6 | P0 | 设置页交互修复：添加供应商按钮移到卡片标题栏右上角并上提添加/目录状态；预设选择改普通按钮并直接创建进入配置（去掉状态按钮微动效）；删除供应商改为居中弹窗（可勾选同时删密钥）；模型删除确认改为锚定在删除按钮上方的弹层；模型列表默认约 8 行高度后内部滚动并保持拖拽可用；六语言词条同步 | [x] |
| W7 | P0 | OAuth 界面：OAuth 档案详情显示账号状态、登录/退出按钮、设备码卡片（用户码、验证链接、过期时间、取消）、浏览器授权等待态与错误提示；轮询状态；OAuth 档案隐藏 API Key 输入 | [x] |
| W8 | P0 | 验证与审查：核心/服务端/模板/favicon 定向测试、真实窗口探针（6 项交互 + OAuth 流程模拟/真实校验）、`build:core`/`build:renderer`、独立 reviewer + guard（安全面）审查并处理阻塞项 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3 | 条目全 [x]，对应 Test plan 全 PASS |
| 2 | W4, W5, W6, W7 | 条目全 [x]，对应 Test plan 全 PASS |
| 3 | W8 | 条目全 [x]，对应 Test plan 全 PASS，审查无阻塞项 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 供应商档案仅支持 API Key | modified | `src/providers/store.ts`、`src/providers/resolve.ts` |
| OAuth 令牌存储与刷新 | added | `src/providers/oauth.ts`、`src/providers/store.ts` |
| OAuth 登录/状态/取消/退出接口 | added | `src/server.ts`、`desktop/renderer/src/api.ts` |
| OAuth 请求鉴权（Bearer/Copilot 头） | added | `src/providers/factory.ts`、`src/providers/anthropic.ts`、`src/provider.ts`、`src/providers/responses.ts` |
| 默认供应商模板与数量 | modified | `src/providers/templates.ts`、`tests/provider-extra.test.ts` |
| 内置图标与自定义 favicon | added | `desktop/renderer/src/assets/provider-icons/`、`src/providers/favicon.ts`、`desktop/renderer/src/settings/provider-logo.tsx` |
| 添加供应商按钮位置与预设点击行为 | modified | `desktop/renderer/src/settings/provider-view.tsx`、`settings/pages/providers.tsx` |
| 删除供应商确认方式 | modified | `desktop/renderer/src/settings/provider-view.tsx` |
| 模型删除确认位置与模型列表高度 | modified | `desktop/renderer/src/settings/provider-view.tsx` |
| OAuth 登录界面 | added | `desktop/renderer/src/settings/provider-view.tsx`、`settings/pages/providers.tsx`、`settings/strings.ts` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | OAuth 档案存取 | 保存 auth=oauth 档案、导入导出、删除 | 描述符校验通过/非法被拒；令牌在 `:oauth:` 条目且不进入 providers.json/导出；删除（含默认不 dropKey）清理令牌；孤儿令牌不可被新建/导入接管 | `npx tsx --test tests/provider-oauth.test.ts` | PASS |
| 2 (W1) | 凭据权限与脱敏 | 写 OAuth 令牌后检查凭据文件权限与错误信息 | 权限保持 0600/DACL；错误与日志不含令牌 | 定向测试 + `tests/credential-store.test.ts` | PASS |
| 3 (W2) | device-code 登录 | 模拟 device authorization + pending → 成功 | 返回用户码/验证地址，轮询成功后写入令牌；退出/删除/新登录后在途刷新与轮询不复活凭据 | `npx tsx --test tests/provider-oauth.test.ts` | PASS |
| 4 (W2) | authorization-code(PKCE) 登录 | OpenRouter 模拟回调 + 换取 key | state 校验、PKCE、JSON 换 key、取消/超时正确 | 同上 | PASS |
| 5 (W2) | 令牌刷新与 Copilot 契约 | 过期令牌 + refresh；Copilot github token → copilot token | 单飞刷新、保存新过期时间、Copilot 推理头/账户 URL 白名单 | 同上 | PASS |
| 6 (W3) | OAuth 请求链路 | OAuth 档案经 factory 发请求、模型探测/发现 | 使用 Bearer 令牌（Anthropic 不带 x-api-key）、Copilot 头正确、无令牌时安全失败 | `tests/provider-oauth.test.ts` + `tests/provider-resolve.test.ts` | PASS |
| 7 (W3) | 服务端 OAuth 路由 | 调用 login/status/cancel/logout；删除中登录 | 状态流转正确，不存在的 provider 返回 404，错误脱敏；删除前取消在途登录 | 定向测试 | PASS |
| 8 (W4) | 模板目录与校验 | 列出模板、从预设创建（API Key 与 OAuth） | 68 条模板字段完整、协议在支持集内、OAuth 描述符合法、参数不含凭据形状 | `tests/provider-extra.test.ts` | PASS |
| 9 (W5) | favicon 安全与回退 | 请求 favicon：合法图片、HTML、重定向、私有/元数据地址、超限 | 仅返回允许的图片；危险目标被拒；超时覆盖 DNS；失败回退首字母 | `tests/provider-favicon.test.ts` | PASS |
| 10 (W6) | 设置页交互 | 真实窗口检查添加按钮位置、预设点击、删除供应商弹窗、模型删除弹层、模型列表 8 行滚动 | 全部符合预期且无重叠、无入场微动效 | 窗口探针 `.devflow/provider-oauth-and-settings/ui-probe.mjs` | PASS |
| 11 (W7) | OAuth 登录界面 | 真实窗口用模拟 OAuth 预设走设备码/取消/登录/退出 | 显示用户码/链接/取消/错误；登录成功后状态变为已登录 | 窗口探针 | PASS |
| 12 (W8) | 构建与回归 | 定向测试、`build:core`、`build:renderer`、门禁脚本、独立审查 | 全部通过；reviewer APPROVED，guard PASS | 命令输出 + `.devflow/provider-oauth-and-settings/review-round1.md` | PASS |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `npx tsx --test tests/provider-oauth.test.ts tests/provider-favicon.test.ts tests/provider-extra.test.ts tests/provider-resolve.test.ts tests/provider-store.test.ts tests/credential-store.test.ts`
- `cd desktop/renderer && npx tsc -b --pretty false && npx oxlint && cd ../.. && npm run build:renderer`
- `npm run build:core`
- `node scripts/run-gates.mjs`
- 真实窗口探针：`node .devflow/provider-oauth-and-settings/ui-probe.mjs`（隔离 NEXON_HOME 与 user-data-dir）

## Frozen checks
| 路径 | 为什么冻结 |
|---|---|
| `tests/provider-store.test.ts`、`tests/credential-store.test.ts`、`tests/provider-resolve.test.ts` 既有安全断言 | 凭据与解析安全基线；只增不改弱 |
| `tests/settings-strings.test.ts` 六语言一致性断言 | 防止文案缺键或占位符漂移 |
| `tests/provider-oauth.test.ts`、`tests/provider-favicon.test.ts`（新增后） | 本批验收测试，实现阶段不得改弱 |

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| Claude / Gemini 订阅账号登录 | Claude 依赖 Claude.ai OAuth/Claude Code CLI；Gemini 订阅需要 Google OAuth + Cloud Code Assist 协议适配器；ChatGPT Codex 账号登录已在 [chatgpt-codex-login.md](chatgpt-codex-login.md) 完成 | 用户确认要接入 Claude/Gemini 订阅账号时单独立项 |
| 自定义供应商 OAuth 描述编辑界面 | 先覆盖内置 OAuth 预设；自定义 OAuth 需要完整表单与校验设计 | 有自定义 OAuth 需求时 |
| Bedrock / Vertex / Azure / Gemini 原生协议 | Nexon 当前只支持三种 wire protocol | 新增协议适配器时 |
| 模型注册表式的远程模型元数据更新 | 与本次交互/登录无关 | 需要动态目录时 |

## Rollback
- 核心：`src/providers/oauth.ts`、`src/providers/oauth-types.ts`、`src/providers/favicon.ts` 可整体移除；`store.ts` 的 `auth`/`oauth` 字段向后兼容（缺省为 API Key），旧档案无需迁移；OAuth 凭据位于 `:oauth:<id>` 条目，删除不影响普通 key。
- 服务端路由与渲染层改动按文件回退；新增模板可单独从 `templates.ts` 移除并同步测试。
- 风险与注意：不要打印令牌；OAuth 回调端口仅监听 `127.0.0.1`；不要修改既有凭据文件权限逻辑；模型列表加滚动后需验证拖拽排序与键盘排序仍工作。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1–3 | 2026-12-22 | `npx tsc -p tsconfig.json --noEmit` exit=0；`npx tsc -b`（renderer）exit=0；`npx oxlint` 0 errors（7 warnings）；`npm run build:core` / `npm run build:renderer` exit=0；定向测试 `tests/provider-oauth.test.ts`（28 pass）、`provider-favicon`、`provider-extra`、`provider-store`、`provider-resolve`、`provider-api`、`credential-store`、`settings-strings` 共 143 tests / 138 pass / 0 fail / 5 skipped；`node scripts/run-gates.mjs` 6/6 PASS；真实窗口探针 `.devflow/provider-oauth-and-settings/ui-probe.mjs` 8/8 PASS；reviewer 首轮 2 条 P1 修复后 APPROVE_WITH_COMMENTS；guard 首轮 3 条 P1 + 复核 1 条两步绕过 P1 修复后 PASS（记录 `.devflow/provider-oauth-and-settings/review-round1.md`） | 全部 W 条目完成，无阻塞项 |
