# 模型设置页重做、模型选择框改成弹出面板、供应商页三处缺陷

- Status: in-progress
- Plan date: 2026-12-06
- Risk: medium

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目。`[~]` 表示已改未审，`[x]` 表示已验证并通过审查。

## Goal / Why
用户 2026-12-06 反馈五件事：`/` 面板底部两个角落出现一块遮罩；输入框上的模型选择框没有按参考图做成从按钮弹出的面板；供应商页的「API 格式」选了不生效、永远显示 `openai-chat`；模型行里的按钮样式会漂移；模型设置页整体设计有问题，并且缺少「最大输出」字段。随后又提出三件事：测试此模型只显示是否连接成功；模型配置要有智能适配（上下文大小与最大输出）；探针在会话不存在时连发六个 404。用户的选择：模型设置页按其自有项目里 models-advanced 模块的做法重做（行内只留模型名、标记和测试/编辑/删除三个图标，编辑用弹窗）；「最大输出」保存后作为请求的输出上限；已有密钥的供应商也允许直接改 API 格式；模型按钮上仍显示当前模型名；智能适配用 models.dev 目录在本地匹配。

## Scope
- Must-have: 遮罩消除（W1）；API 格式可选、显示选项文字、已有密钥可改（W2）；模型行按钮不再漂移（W3）；模型设置页按 models-advanced 的做法重做并加入「最大输出」，请求带上输出上限（W4）；模型选择框改成从模型按钮弹出的面板（W5）；测试此模型只显示连接状态（W6）；会话不存在时只请求一次（W7）；按模型 id 从 models.dev 目录填入上下文窗口与最大输出（W8）；已有密钥的供应商换主机名时先确认（W9）
- Out of scope: 输入类型里的文件、音频、视频真正发给模型（仍只是标记）；供应商页顶部结构与「新会话」卡片；上一批（`provider-models-and-trace.md`）里留作后续的各项

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 模型设置页做成行内可编辑的表格 | 用户选了 models-advanced 的做法（弹窗编辑） |
| 「最大输出」只保存不发送 | 用户选了作为请求上限；没有实际作用的字段不算做完 |
| 已有密钥时继续锁定协议和地址 | 用户选了允许直接修改；这条限制是此前自行加的 |
| 在模型行里保留启用开关 | 用户选的方案里行内只有三个图标按钮，启用状态在弹窗里 |
| 行内的「全选 / 取消全选」 | 它们只为行内开关而设，开关去掉后一并去掉；需要的话再加回 |
| 智能适配用供应商返回的元数据或随应用打包的目录 | 用户选了 models.dev 目录、本地匹配 |
| 导入的档案也允许改地址和协议 | 导入的是外来文件；已存密钥不应被一份文件改道（审查 R5） |
| 有密钥的供应商改地址时不做任何提示 | 用户选了「换主机名时弹确认」（审查 G2） |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 找出 `/` 面板底部角落遮罩的原因并消除（先在真实窗口里量，再改） | [x] |
| W2 | P0 | 选择框显示所选项的文字而不是原始值；服务端允许已有密钥的供应商修改协议和地址；失败时界面说明原因 | [x] |
| W3 | P0 | 找出模型行按钮漂移的原因并修正（先在真实窗口里量每一行按钮的位置，再改） | [x] |
| W4 | P0 | 模型行只留模型名、标记（上下文、图片、推理等级、输出上限）和测试/编辑/删除；编辑与新建用弹窗，字段为模型名、上下文窗口、最大输出、输入类型、推理等级、是否启用；「最大输出」从保存、校验到请求（三种协议）全链路生效 | [x] |
| W5 | P1 | 模型选择框改为从模型按钮上方弹出的小面板：供应商头部（图标、名称、格式标记、切换箭头）、搜索、模型列表（当前项打勾、支持图片的标记）、底部「思考强度 当前值」与推理条 | [x] |
| W6 | P0 | 测试此模型只显示是否连接成功（状态码与耗时；失败时带原因），不再显示模型的回复 | [x] |
| W7 | P0 | 会话不存在时只请求一次：不再请求附件、命令、上下文、技能，不打开会自动重试的事件流；「重试」能重新连接 | [x] |
| W8 | P1 | 本地服务下载并缓存 models.dev 目录，按模型 id 在本地匹配，向页面提供上下文窗口与最大输出；弹窗里只填入仍为空的字段 | [x] |
| W9 | P0 | 已有密钥的供应商换主机名时先确认：服务端要求 `confirmKeyRedirect`，界面弹出「现有密钥将发送到 <主机>」；只改协议或同主机改路径不弹 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3, W6, W7 | 条目全 [x]，核心测试通过，真实窗口复测通过 |
| 2 | W4, W5, W8 | 条目全 [x]，渲染层检查通过，状态探针与真实应用走查通过 |
| 3 | 全部 | 全量测试，一轮独立审查 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| `/` 面板角落出现遮罩 | modified | `desktop/renderer/src/components/agents/agent-disclosure.tsx`（新增 `bleed`）、`App.tsx`（浮层容器留出阴影空间） |
| 选择框显示原始值 | modified | `desktop/renderer/src/components/motion/select.tsx`（`SelectItem` 增加 `label`）、`settings/provider-view.tsx` |
| 已有密钥的供应商不能改协议和地址 | modified | `src/providers/store.ts` |
| 模型行按钮漂移 | modified | `desktop/renderer/src/settings/provider-view.tsx`（行内去掉开关，三个图标靠右对齐） |
| 模型行的编辑方式与字段 | modified | `desktop/renderer/src/settings/provider-view.tsx`、`settings/strings.ts`、`settings/pages/providers.tsx` |
| 模型没有输出上限 | added | `src/providers/store.ts`、`resolve.ts`、`provider.ts`、`providers/anthropic.ts`、`providers/responses.ts`、`providers/factory.ts` |
| 模型测试显示回复内容 | modified | `src/providers/model-probe.ts`（带 HTTP 状态）、`settings/provider-view.tsx`、`settings/strings.ts` |
| 会话不存在时连发多个请求 | modified | `desktop/renderer/src/App.tsx` |
| 模型没有上下文窗口与最大输出的默认值 | added | `src/providers/model-catalog.ts`、`src/server.ts`、`desktop/renderer/src/settings/provider-view.tsx` |
| 模型选择框是整列宽的浮层 | modified | `desktop/renderer/src/components/model-picker.tsx`、`App.tsx` |
| 图标按钮的提示气泡挡住正下方的按钮 | modified | `desktop/renderer/src/components/motion/tooltip.tsx`、`components/tooltip-button.tsx` |
| 有密钥的供应商换主机名不需要确认 | added | `src/providers/store.ts`、`src/server.ts`、`desktop/renderer/src/settings/pages/providers.tsx`、`settings/strings.ts` |
| 设置「最大输出」后 Anthropic 的回答只剩 1 个 token | modified | `src/providers/anthropic.ts` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|---------|------|----------|------|
| 1 (W1) | 遮罩 | 打开 `/` 面板，取面板下方与两个角落的像素 | 角落与面板下方没有硬边的色块 | 真实窗口像素采样（前后对比） | 通过：缺口处比面板正下方更浅，阴影连续 |
| 2 (W2) | 选择框文字 | 协议选项的子元素不是纯文字 | 触发按钮显示选项文字 | 真实应用走查 | 通过：显示 Chat Completions / Anthropic Messages |
| 3 (W2) | 已有密钥改协议 | 供应商存有密钥时改协议和地址 | 保存成功，列表里是新的协议 | `tests/provider-store.test.ts`、真实应用走查 | 通过 |
| 4 (W3) | 按钮对齐 | 打开供应商页，逐行读取三个图标按钮的位置；增删模型后再读 | 各行按钮位置一致，操作后不漂移 | 真实窗口测量 | 通过：11 行都是 981.5 / 1017.5 / 1053.5 |
| 5 (W4) | 输出上限 | 模型设置输出上限后发一轮 | 请求体带上输出上限；未设置时请求体不变 | `tests/provider-extra.test.ts`、`tests/server.test.ts` | 通过（子智能体，去掉实现即失败） |
| 6 (W4) | 模型行与弹窗 | 打开供应商页 | 行内只有模型名、标记和三个图标；弹窗里能改六个字段并保存 | 真实应用走查 | 通过 |
| 7 (W5) | 选择面板 | 点模型按钮 | 面板从按钮上方弹出，含供应商头部、搜索、列表、推理条；点别处或按 Esc 关闭 | 状态探针 + 真实应用走查 | 通过 |
| 8 (W6) | 模型测试 | 点测试此模型 | 只显示连接状态（如「连接成功 200 · 955 毫秒」），不显示回复 | `tests/provider-api.test.ts`、真实应用走查 | 通过 |
| 9 (W7) | 会话不存在 | 打开一个不存在的会话 | 只请求会话本身一次；重试再请求一次 | 真实窗口网络记录 | 通过：1 个请求，重试后共 2 个 |
| 10 (W8) | 目录填充 | 在弹窗里输入目录里有的模型 id | 两个大小被填入并提示来源；已填的字段不被覆盖；清空后不再填回 | `tests/model-catalog.test.ts`、真实应用走查 | 通过：gpt-4o → 128000 / 16384 |
| 11 (W9) | 改地址确认 | 有密钥的供应商把地址换成另一个主机 | 弹出确认；确认后保存，取消则保持原样；只改协议不弹 | `tests/provider-store.test.ts`、`tests/provider-api.test.ts`、真实应用走查 | 通过 |
| 12 | 连续操作 | 连续删除两个模型；点模型按钮收起面板 | 两次删除都生效；按钮能收起面板 | 真实窗口测量 | 通过（提示气泡不再挡住下方按钮） |

## Verification commands
- `cd desktop/renderer && npx tsc -b --pretty false && npx oxlint && cd ../.. && npm run build`
- `npx tsc -p tsconfig.json --noEmit && npx tsx --test tests/*.test.ts`
- 状态探针：`NEXON_DESKTOP_STATES=1 NEXON_DESKTOP_MOCK=1 NEXON_DESKTOP_SHOW=1 NEXON_BIN=…/mock-service.mjs NEXON_HOME=<仓库外临时目录> node desktop/scripts/smoke.js`

## Rollback
W1、W3、W5、W6、W7 只改页面。W2 的一半在服务端（恢复限制即可），一半在选择组件。W4、W8 的新字段可选，旧数据不带它时请求体不变。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 测量 | 2026-12-06 | 真实窗口像素采样；行控件位置采样 | 遮罩来自 `AgentDisclosure` 的 `clip-path` 把阴影裁在边框盒内；行漂移在测试窗口里复现不出（按钮与开关轨道偏差 0，只有开关旋钮做动画） |
| 1–2 | 2026-12-06 | W1–W9 全部实现；两轮审查与修复；全量测试 543 条 0 败；状态探针 13 步；真实窗口走查 31 项断言 | 通过。审查留下两项待用户决定：同主机 `https → http` 降级是否也确认；新建/无密钥档案挂 `env:` 引用并指向任意主机是否也确认 |
