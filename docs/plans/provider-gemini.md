# 供应商三分类与 Gemini 账号 / 原生协议

- Status: done
- Plan date: 2026-12-22
- Risk: high（OAuth 登录、DPoP 凭据落盘、外部请求）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
把添加供应商目录按「全部 / 账号登录 / API Key」分成三类；同时补齐 Gemini 的官方接入：
Gemini API Key 走 Google 原生 `generateContent` / `streamGenerateContent` 协议（工具调用、思考、图片、模型发现），
Google AI Ultra 套餐走 Google 官方 OAuth（PKCE + nonce + DPoP）与 Interactions API，不伪造客户端、不借用他人 OAuth client。

## Scope
- Must-have: 三分类标签页；`google-generative-ai` 与 `google-interactions` 协议适配器；`google-ai-ultra` OAuth 契约（DPoP、ID token 校验、刷新 nonce 重试）；模板、图标与 UI 协议选项；测试与真实窗口探针。
- Out of scope: 额度卡；Antigravity CLI/ACP 引擎；Claude 订阅登录。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 复用 Pi 的 Google OAuth client 或读取 `~/.pi/agent/auth.json` | Google 只批准 Pi 自己的客户端；别的 app 使用属于伪造客户端，违反条款 |
| 代理 Antigravity / 抓取消费者 OAuth 接口 | 官方明确不允第三方客户端复用消费者订阅 OAuth 或代理 Antigravity 端点 |
| 用 Gemini API Key 继续走 OpenAI 兼容层 | 兼容层缺少 Gemini 原生思考签名、工具调用语义；改为官方原生协议 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 添加供应商目录三分类：全部 / 账号登录 / API Key，保留搜索与自定义供应商入口 | [x] |
| W2 | P0 | `google-generative-ai` 原生协议适配器：请求/响应/流式/工具调用/思考签名/用量；模型发现与探针；模板改为原生地址 | [x] |
| W3 | P0 | `google-ai-ultra` OAuth 契约与服务端流程：授权码 + PKCE + nonce + DPoP 密钥与刷新 nonce 重试、id_token 校验、端点与 scope 白名单、凭据 blob 校验 | [x] |
| W4 | P0 | `google-interactions` 协议适配器：`interactions:createPerUserQuota`、`store:false`、步骤回放、错误分类与额度耗尽不重试 | [x] |
| W5 | P0 | 模板、UI 协议选项、图标与测试/探针；reviewer + guard 复核 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1–W5 | 条目全 [x]，测试全 PASS，审查无阻塞项 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 添加供应商三分类标签页 | added | `desktop/renderer/src/settings/provider-view.tsx`、`settings/strings.ts` |
| Gemini 原生 API 协议 | added | `src/providers/google.ts`、`src/providers/factory.ts`、`src/providers/store.ts`、`src/providers/discovery.ts`、`src/providers/probe.ts` |
| Google AI Ultra OAuth 与 Interactions 协议 | added | `src/providers/oauth.ts`、`src/providers/oauth-types.ts`、`src/providers/google-interactions.ts`、`src/providers/store.ts` |
| 默认模板与协议选择 | modified | `src/providers/templates.ts`、`desktop/renderer/src/settings/provider-view.tsx`、`desktop/renderer/src/api.ts`、`components/model-picker.tsx` |
| 文档 | modified | `docs/architecture.md` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 三分类 | 真实窗口打开供应商目录，切换三类 | 全部含账号/API 预设与自定义；账号登录只含 OAuth；API Key 不含 OAuth 且含自定义 | `.devflow/provider-gemini/ui-probe.mjs` | PASS |
| 2 (W2) | Gemini 原生非流式 | 本地 stub 检查请求体与响应 | `x-goog-api-key`、`systemInstruction`、`functionDeclarations`、`functionResponse`、用量映射、工具调用正确 | `npx tsx --test tests/provider-google.test.ts` | PASS |
| 3 (W2) | Gemini 原生流式 | SSE 文本/思考/工具+thoughtSignature | 事件类型与顺序正确，native 保留签名 | 同上 | PASS |
| 4 (W4) | Interactions 流式与回放 | 本地 SSE + 二次请求 | 文本/思考/工具/usage 正确；回放带 signed thought、function_call、function_result | 同上 | PASS |
| 5 (W3) | Ultra 描述校验 | 替换 authorize/token 主机、缺少 quota scope、device flow、坏 env 名 | 全部被拒 | 同上 | PASS |
| 6 (W3) | Ultra 登录 | 设置环境变量，脚本化 token 响应与回调 | 授权 URL 带 PKCE/nonce/client_id；token 请求带 DPoP proof（jti=code 哈希）；存储 dpopKey/nonce/account/idToken | 同上 | PASS |
| 7 (W3) | Ultra 刷新 | 首次 400 `use_dpop_nonce`，第二次成功 | 使用新 nonce 重试，保留 dpopKey 与 refreshToken | 同上 | PASS |
| 8 (W5) | 模板与文档 | `tests/provider-extra.test.ts` 等定向测试 | 70 条模板合法，现有 OAuth/设置测试通过 | 定向测试集 | PASS |
| 9 (W5) | 既有探针 | 首次添加与设置页探针回归 | 首次添加 ~54ms 直达；9/9 通过 | `.devflow/provider-oauth-and-settings/*-probe.mjs` | PASS |
| 10 (W5) | ID token 验签 | 用另一把 RSA 密钥签名、`alg: none`、错误 audience | 全部被拒且不写入凭据 | `npx tsx --test tests/provider-google.test.ts` | PASS |
| 11 (W5) | 端点绑定 | save 与 import 分别指向外部主机/错误协议 | 均被拒；合法绑定可导入 | 同上 | PASS |
| 12 (W5) | 额度与错误 | 429 月度额度、400 模型不在套餐、错误体回显 key | 额度与不在套餐不重试；错误不含 key | 同上 | PASS |
| 13 (W5) | 反向验证 | 临时移除验签与绑定校验 | 用例 10、11 按预期失败，恢复后通过 | 手工对比运行 | PASS |
| 14 (W5) | 预设可见性 | 未配置 OAuth client 环境变量 / 配置后获取模板列表 | 未配置时隐藏 `google-ai-ultra` 预设；配置后出现；API Key 预设始终存在 | `tests/provider-google.test.ts` + `ui-probe.mjs` | PASS |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `cd desktop/renderer && npx tsc -b`
- `npx tsx --test tests/provider-google.test.ts tests/provider-oauth.test.ts tests/provider-extra.test.ts tests/provider-api.test.ts tests/provider-store.test.ts tests/provider-resolve.test.ts tests/credential-store.test.ts tests/settings-strings.test.ts tests/settings-ui-helpers.test.ts`
- `npm run build:core` / `npm run build:renderer`
- `node .devflow/provider-gemini/ui-probe.mjs`
- `node .devflow/provider-oauth-and-settings/first-add-probe.mjs`
- `node .devflow/provider-oauth-and-settings/ui-probe.mjs`

## Frozen checks
| 路径 | 为什么冻结 |
|---|---|
| `tests/provider-google.test.ts` | 验收测试，实现阶段不得弱化 |

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 额度卡 | 用户决定暂不做 | 用户确认要做时 |
| Antigravity CLI/ACP 引擎 | 官方 CLI 用自己的 agent 与工具，不等于 Nexon 的工具链；本轮先做官方协议与套餐 OAuth | 用户明确需要官方 CLI 引擎时 |
| Google Cloud 控制台 OAuth client 申请引导 | 需要 Google 单独审批 Desktop client；当前通过环境变量配置 | 有获批 client 或需要内置引导时 |

## Rollback
移除 `google-generative-ai` / `google-interactions` 协议与 `google-ai-ultra` 契约分支、模板与 UI 第三类；已有 profile 可按旧协议或 API Key 路径工作，凭据字段 `dpopKey`/`dpopNonce` 可选且旧 blob 兼容。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|---|---|---|---|
| 实现与测试 | 2026-12-22 | core/renderer tsc exit=0；定向测试 155 tests / 150 pass / 0 fail / 5 skipped；`npm run build:core`/`build:renderer` exit=0；`provider-gemini/ui-probe.mjs` ok=true；`first-add-probe` 54ms；既有 `ui-probe` 9/9 PASS | 实现完成，待独立审查 |
| 审查修复 | 2026-12-22 | reviewer REQUEST_CHANGES + guard NEEDS WORK（3 个 P1、2 个 P2）。已修：`modelsDiscoveryUrl` 绑定 Google 主机；ID token RS256 + JWKS 验签（可注入）；env 变量名限定为 `NEXON_GOOGLE_AI_ULTRA_CLIENT_ID`/`..._CLIENT_SECRET` 并校验 client id 形状；统一 `oauthBindingFits` 在 save/read/import 三处执行；DPoP 重试抽为 `postGoogleToken`（登录与刷新共用）；Gemini/Interactions 的 native 带 `nativeModel` 隔离；thought-only 不算有效回复；Interactions schema 清洗与错误脱敏；2.5 Pro 不再发 `thinkingBudget:0`、Flash 预算上限。定向测试 162 / 157 pass / 0 fail / 5 skipped；gates 6/6；探针 ok=true | 计划完成 |
| 复核与收尾 | 2026-12-22 | 两份复核指出缺少 `nonce` 声明被放行；改回严格比较并补“无 nonce 被拒”测试（`tests/provider-google.test.ts` 14/14）。普通用户没有获批 OAuth client，因此 `visibleProviderTemplates` 仅在两个环境变量都配置时展示 Google AI Ultra 预设；其余用户只见 Gemini API Key 原生预设。定向测试 103/103；`build:core` exit 0；`ui-probe.mjs` ok=true | 完成，发布版不再暴露普通用户点不通的入口 |
