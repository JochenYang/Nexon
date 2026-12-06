# 供应商管理的报错与模型设置、输入框上的浮层、按轮分步的调用轨迹

- Status: in-review
- Plan date: 2026-12-06
- Risk: medium

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目。

## Goal / Why
用户在供应商管理页看到「无法验证凭据文件的权限」的报错。原因是应用从 PowerShell 7 的终端启动时，服务启动的系统 PowerShell 继承了它的模块搜索路径，先找到 PowerShell 7 目录里同名却装不上的那个版本，`Get-Acl` 因此加载失败（已在本机复现：带着该路径启动即失败）。同一页上，模型不能设置自己支持的推理等级和输入类型，输入框的推理条把全部等级列出来再提示「可能不支持」。`/` 菜单和模型菜单展开时把输入框往上顶，压缩会话区，应当贴着输入框浮在会话区之上。调用轨迹只有一张供应商请求表，看不到每一轮里每一步做了什么。

## Scope
- Must-have: 权限检查不再受启动环境影响，报错文字可读（W1）；每个模型可多选支持的推理等级，推理条只显示这些，不在范围内的已存等级不发送（W2）；每个模型可勾选输入类型，图片一项有实际作用（W3）；`/` 菜单与模型菜单浮在输入框上方（W4）；调用轨迹按轮、按步显示（W5）
- Out of scope: 文件、音频、视频真正发给模型（服务现在只能发文本和图片，这三项只作标记）；设置页「新会话」里推理强度下拉的过滤；上一批留作后续的各项（见 `conversation-turns.md`）

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 权限检查改用 `icacls` 读取权限 | `icacls` 的输出是给人看的本地化文本，解析它不可靠；去掉继承来的模块路径后 `Get-Acl` 稳定可用 |
| 把支持等级写成「最高等级」 | 表达不了只有 high 和 max 的模型（用户已选多选） |
| 按模型名自动识别支持的等级 | 新模型会识别错，用户已排除 |
| 调用轨迹显示完整的请求与响应原文 | 要保存整段对话，记录过大（用户已排除） |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 服务启动 Windows PowerShell 时把模块路径固定为它自己的目录（环境里任何拼写的旧值都被替换），并让它用 UTF-8 输出；失败原因取报错的第一行，不再回显整条命令 | [x] |
| W2 | P0 | 模型条目增加「支持的推理等级」；服务端校验；推理条只列该模型支持的等级；已存等级不在范围内时服务端不发送 | [x] |
| W3 | P1 | 模型条目增加「输入类型」（文本、图片、文件、音频、视频）；不支持图片的模型，上传图片时服务端拒绝并说明原因 | [x] |
| W4 | P1 | `/` 菜单与模型菜单浮在输入框上方，不再压缩会话区 | [x] |
| W5 | P1 | 调用轨迹增加按轮分步的时间线：模型调用（耗时、token）、工具调用（命令、耗时、结果）、等待授权；点开看详情；原请求表保留 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3 | 条目全 [x]，核心测试通过，状态探针通过 |
| 2 | W4, W5 | 条目全 [x]，渲染层检查通过，真实应用走查 |
| 3 | 全部 | 全量测试，一轮独立审查 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 从 PowerShell 7 启动时凭据权限检查失败，供应商页报错 | modified | `src/providers/store.ts` |
| 权限检查失败时显示整条命令和乱码 | modified | `src/providers/store.ts` |
| 推理条列出全部等级并提示「可能不支持」 | modified | `desktop/renderer/src/components/model-picker.tsx`、`effort-slider.tsx` |
| 模型不能设置支持的等级和输入类型 | added | `src/providers/store.ts`、`desktop/renderer/src/settings/provider-view.tsx` |
| 已存的推理等级对每个模型都会发送 | modified | `src/controller.ts` |
| 不支持图片的模型也能上传图片 | modified | `src/server.ts`（附件上传） |
| `/` 菜单与模型菜单在页面流里展开，压缩会话区 | modified | `desktop/renderer/src/App.tsx` |
| 调用轨迹只有请求表 | modified | `desktop/renderer/src/panels/trace-panel.tsx`、`src/agent.ts`、`src/controller.ts`（记录每次模型调用的用量与耗时） |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 从 PowerShell 7 启动 | 环境里带上 PowerShell 7 的模块路径 | 权限检查照常通过 | `tests/provider-store.test.ts` | 通过：去掉修正时该用例失败 |
| 2 (W2) | 保存与校验 | 模型带 `efforts`；带未知等级或重复项 | 已知等级原样保存；未知项被拒绝 | `tests/provider-store.test.ts` | 通过：重复项只留一个，未知等级和未知输入类型被拒绝 |
| 3 (W2) | 推理条 | 模型只支持 high、max | 推理条只有两档；未设置的模型仍是全部 | 状态探针 | 通过：`effortLevels`（两个刻度、已存等级在范围内时没有提示） |
| 4 (W2) | 不发送不支持的等级 | 会话存了 xhigh，模型只支持 high | 请求里不带推理等级 | `tests/session-model.test.ts`、`tests/provider-extra.test.ts` | 通过 |
| 5 (W3) | 图片 | 模型未勾选图片时上传图片 | 服务端拒绝，页面说明原因 | `tests/session-model.test.ts` | 通过：被拒绝的上传不留文件；勾选了图片或未说明的模型可以上传 |
| 6 (W4) | 浮层 | 输入 `/` 与打开模型菜单 | 面板浮在输入框上方，会话区高度不变 | 状态探针 | 通过：`slashFloats`（打开前后会话区高度相同，面板在输入框上方，Esc 关闭） |
| 7 (W5) | 时间线 | 一轮里先调用工具、等待授权、再回复 | 该轮按顺序列出模型调用、授权、工具调用、模型调用，点开有详情 | `tests/trace-steps.test.ts` + 状态探针 | 通过：4 条单元测试；`traceTimeline` |

## Verification commands
- `cd desktop/renderer && npx tsc -b --pretty false && npx oxlint && cd ../.. && npm run build`
- `npx tsc -p tsconfig.json --noEmit && npx tsx --test tests/*.test.ts`
- 状态探针：`NEXON_DESKTOP_STATES=1 NEXON_DESKTOP_MOCK=1 NEXON_DESKTOP_SHOW=1 NEXON_BIN=…/mock-service.mjs NEXON_HOME=<仓库外临时目录> node desktop/scripts/smoke.js`

## Rollback
W1 去掉启动 PowerShell 时删除 `PSModulePath` 的两行即回到原状。W2、W3 的字段都是可选项，旧数据不带它们时行为与现在一致。W4 只改两块面板的定位。W5 新增的记录类型 `model_call` 被旧页面忽略。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1 | 2026-12-06 | `.devflow/tmp/psmodule-repro.cjs`：带 PowerShell 7 的模块路径启动，`Get-Acl` 报 `CouldNotAutoloadMatchingModule`（退出码 1）；去掉后通过（退出码 0） | 根因确认，W1 已改 |
| 2 | 2026-12-06 | 状态探针 13 步全过（新增 `traceTimeline`、`effortLevels`、`slashFloats`）；渲染层类型检查、lint、构建退出码 0；全量 `npx tsx --test tests/*.test.ts` 第三次 519 条、515 过、0 败、4 跳过 | W1–W5 完成。前两次全量各遇到一次环境性的偶发失败：多进程抢同一个锁文件时 Windows 返回 EPERM（`tests/session-concurrency.test.ts`），测试服务随机拿到被运行环境拒绝的端口（`tests/server.test.ts`）；两处代码本批未改，单独重跑通过 |
| 3 | 2026-12-06 | 一轮独立审查（正确性 + 安全），两路都无阻塞；发现与处理见 `.devflow/provider-models-and-trace.md`。改完后：渲染层类型检查、lint、构建退出码 0；状态探针 13 步全过；全量 `npx tsx --test tests/*.test.ts` 520 条、516 过、0 败、4 跳过；在 PowerShell 7 的环境下启动服务核对通过 | 本批完成。留作后续的：回合进行中增量读取会话记录；定时任务的等级判断；开发依赖 `tar` 的漏洞通告；矮窗口下浮层的实际观感未验证 |
