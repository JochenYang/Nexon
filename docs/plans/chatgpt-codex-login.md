# ChatGPT（Codex）账号登录

- Status: done
- Plan date: 2026-12-22
- Risk: high（OAuth 登录、凭据落盘、账号切换与外部请求）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
让用户可以通过 ChatGPT（OpenAI 订阅）账号登录使用 Codex 订阅，而不仅限于 API Key。成功标准：设备码登录可完成、令牌与账号标识安全存储、请求带 Codex 所需协议头与流式/不落库语义、刷新与退出正确、模板与界面可用。

## Scope
- Must-have: `openai-codex` OAuth 契约（device code + Codex 设备授权协议）、id_token/账号标识存储与刷新、Codex 请求头与请求体、模板与模型发现地址、测试与真实窗口验证。
- Out of scope: Gemini / Claude 订阅账号登录（需要新的 Google/Anthropic 私有协议适配器或 CLI 依赖，见 Deferred）；自定义 OAuth 描述编辑 UI。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 依赖外部 Codex CLI 登录并读取 `~/.codex/auth.json` | Nexon 需要独立可用的账号登录；不引入外部 CLI 依赖 |
| 用通用 device-code 流程直连 OpenAI | Codex 设备授权是 JSON 两段协议，且校验 `code_verifier` 后换取令牌，不能复用通用表单轮询 |
| 直接发送普通 OpenAI Responses 请求 | Codex 后端要求 `store:false`、流式响应、推理加密内容与账号/客户端身份头 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | OAuth 契约：新增 `openai-codex` 设备码协议（JSON 设备授权/轮询、`code_verifier` 交换、`auth.openai.com` 端点白名单、账号/邮箱提取与 id_token 存储） | [x] |
| W2 | P0 | 请求链路：Codex 请求头（`chatgpt-account-id`、`OpenAI-Beta`、`originator` 等）、Responses `store:false` + 强制流式 + `include: reasoning.encrypted_content`；模型发现使用 descriptor 的 `modelsDiscoveryUrl` | [x] |
| W3 | P0 | 模板与验证：ChatGPT 账号预设（模型、图标、登录配置）、OAuth/模板/请求路径测试、真实窗口探针、reviewer + guard 复核 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3 | 条目全 [x]，测试全 PASS，审查无阻塞项 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| ChatGPT 账号登录模板与 `openai-codex` 契约 | added | `src/providers/templates.ts`、`src/providers/oauth-types.ts`、`src/providers/oauth.ts` |
| ChatGPT 令牌 blob 的 idToken/accountId 与账号标签 | modified | `src/providers/store.ts`、`src/providers/oauth.ts` |
| Codex Responses 请求头与请求体 | added | `src/providers/factory.ts`、`src/providers/responses.ts` |
| OAuth 模型发现使用描述符地址 | modified | `src/providers/discovery.ts`、`src/server.ts` |
| 首次选择预设不再整体变暗/禁用 | modified | `desktop/renderer/src/settings/provider-view.tsx` |
| providers.json 写入不再执行 Windows 目录 ACL 重置 | modified | `src/providers/store.ts`（`writeProviders`/`withFileLock`；凭据写入仍保留 ACL） |
| 会话内模型选择器优先显示会话自己的供应商 | modified | `desktop/renderer/src/components/model-picker.tsx`、`lib/model-picker-choice.ts` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 契约校验 | 构造 `openai-codex` 描述符，替换 `tokenUrl`/`deviceAuthorizationUrl` 为外部主机 | 合法通过；外部主机被拒 | `npx tsx --test tests/provider-oauth.test.ts` | PASS |
| 2 (W1) | ChatGPT 设备码登录 | 模拟设备授权、403 pending、成功返回代码与 verifier、换 token | 显示设备码与 `auth.openai.com/codex/device`；存储 accountId/email/idToken/expiresAt；换 token 表单正确 | 同上 | PASS |
| 3 (W1) | ChatGPT 刷新 | 旧令牌含 accountId/idToken，刷新响应不含 id_token | 刷新请求为 refresh_token 表单；保留 accountId/account/email/idToken | 同上 | PASS |
| 4 (W2) | Codex 请求链路 | 本地 SSE 端点 + OAuth 档案请求 | 发送 `chatgpt-account-id` 等头；`store:false`、`stream:true`、`include:["reasoning.encrypted_content"]`；非事件调用也能读流 | 同上 | PASS |
| 5 (W3) | 模板与界面 | 模板列表、真实窗口打开 ChatGPT 预设 | 69 条模板合法；预设创建出 OAuth 档案并显示登录按钮、无 API Key 输入 | `tests/provider-extra.test.ts` + 窗口探针 | PASS |
| 6 (W3) | 首次添加无加载态 | 首次空 home 打开供应商选择并点击预设 | 卡片保持 opacity 1/disabled false，约 50–100ms 内直接进入配置页；providers.json 写入不再触发 Windows ACL 进程 | `.devflow/provider-oauth-and-settings/first-add-probe.mjs` | PASS |
| 7 (W3) | 会话模型选择器供应商 | 保存默认供应商为 A，在供应商 B 的会话中打开 composer 模型菜单 | 菜单头显示会话的供应商 B 与当前模型，而非默认 A | `.devflow/provider-oauth-and-settings/model-picker-probe.mjs` + `tests/settings-ui-helpers.test.ts` | PASS |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit`
- `npx tsx --test tests/provider-oauth.test.ts tests/provider-extra.test.ts tests/provider-favicon.test.ts tests/provider-store.test.ts tests/provider-resolve.test.ts tests/provider-api.test.ts tests/credential-store.test.ts tests/settings-strings.test.ts`
- `npm run build:core` / `npm run build:renderer`
- `node scripts/run-gates.mjs`
- `node .devflow/provider-oauth-and-settings/first-add-probe.mjs`
- `node .devflow/provider-oauth-and-settings/ui-probe.mjs`

## Frozen checks
| 路径 | 为什么冻结 |
|---|---|
| `tests/provider-oauth.test.ts`、`tests/provider-extra.test.ts` 本文新增断言 | 验收测试，实现阶段不得弱化 |

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| Gemini 账号登录 | Google 账号登录最终调用 Cloud Code Assist/Antigravity 私有协议与 Google OAuth（DPoP/项目发现），Nexon 目前只有三种 API 协议，需要独立协议适配器；API Key 方式已提供 | 单独评估并设计 Gemini 协议适配器时 |
| Claude 订阅账号登录 | 依赖 Claude.ai OAuth/Claude Code CLI 凭据与专用协议语义 | 用户确认要接入 Claude 订阅时单独立项 |

## Rollback
移除 `templates.ts` 中的 `chatgpt-codex` 模板与 `oauth.ts` 的 `openai-codex` 分支；凭据字段 `accountId`/`idToken` 可选且旧 blob 兼容，无需迁移；其他 provider 不受影响。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 实现与测试 | 2026-12-22 | core/renderer tsc exit=0；`npm run build:core`/`build:renderer` exit=0；定向测试 147 tests / 142 pass / 0 fail / 5 skipped；`node scripts/run-gates.mjs` 6/6 PASS；`first-add-probe` opacity=1/disabled=false→约 84ms 直达配置；`ui-probe.mjs` 9/9 PASS（含 ChatGPT 预设登录页检查） | 实现完成，待独立审查 |
| 审查与收尾 | 2026-12-22 | reviewer APPROVE_WITH_COMMENTS（无阻塞；已补 reasoning native 回传、renderer contract 类型、id_token/blob 上界、SECRET_FIELDS 加 idToken）；guard PASS（无 P0/P1；已补 Codex apiBase 绑定 chatgpt.com/backend-api、favicon 路由改为按 provider id 取 endpoint、accountId 控制字符校验）；复跑定向测试 147/142/0/5、gates 6/6、ui-probe 9/9、first-add-probe 通过 | 计划完成 |
| 后续两项优化 | 2026-12-22 | 首次添加耗时：providers.json 写路径去掉 Windows 目录 ACL 准备（凭据写仍保留），first-add-probe 从 84ms 降至 47ms；模型选择器：会话优先于保存默认，model-picker-probe 返回 `provider: ChatGPT\nResponses` / `gpt-6-luna`，`settings-ui-helpers` 5/5 通过；renderer/core tsc 与 build exit=0 | 两项优化完成 |
