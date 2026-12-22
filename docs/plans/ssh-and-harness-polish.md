# SSH 配置补全、选择框与上下文动画、Harness 工程提优

- Status: active
- Plan date: 2026-12-20
- Risk: high

## Goal / Why

补齐 SSH 连接配置（远端 shell 可选、默认 POSIX）、新会话 SSH 草稿预选、composer 选择框只显示服务器名称、上下文占用数值锚定不动，并按成本分批落地适合本内核的工程提优项。成功标准：每条都有可失败的验收测试；存量 POSIX 连接行为不变；新会话选 SSH 无报错且建会话后生效；选择框与上下文动画在真实窗口无溢出与数值漂移。

## Scope

- Must-have: SSH `shell` 字段（`posix | cmd | powershell`，默认 `posix`）只在设置页新建/编辑中修改，composer 只选连接；新会话草稿预选，建会话时落盘；选择框可见文案只显示服务器名称；上下文胶囊数值全程不动；工程提优小成本项与中成本项按阶段落地。
- Out of scope: 宿主密钥自动信任（保留显式确认）；连接文件保存密码明文；composer 内修改连接属性；整页视觉改版；与本批无关的功能。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| composer 内编辑 shell 等连接属性 | 连接属性是长期配置，应在设置页维护；选择面改成表单会增加误改与重定向风险 |
| 无会话时禁用 SSH 按钮 | 多一步操作，且仍要处理空状态文案，不如草稿预选顺手 |
| 上下文面板与胶囊共享元素 morph | 共享缩放加回弹正是数值漂移的来源 |
| 全量插件化重写 | 与内核边界定位冲突，只借注册可逆的小原则 |
| 会话格式代际迁移链、全文件覆盖率硬门 | 维护成本过高，本轮不做 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 冻结验收测试先行：`tests/ssh-shell-draft.test.ts`、`tests/harness-pipeline.test.ts` 先写并确认失败 | [x] |
| W2 | P0 | SSH 连接新增 `shell` 字段：存储校验、默认 `posix`、改 shell 视为换目标并回到未确认 | [x] |
| W3 | P0 | 传输层按 shell 构造命令、探针与读写命令；环境提示随 shell 变化 | [x] |
| W4 | P0 | 设置页新建/编辑提供 shell 选择（互斥可见），composer 只选连接不改配置 | [x] |
| W5 | P1 | 新会话 SSH 草稿预选，建会话时把连接 id 一并落盘；删除硬编码无会话返回 | [x] |
| W6 | P1 | composer 选择框只显示服务器名称，地址与目录退到第二行小字或无障碍标签 | [x] |
| W7 | P1 | 上下文胶囊常驻不动，面板改为独立弹层小幅展开/收回，无共享 morph、无回弹 | [x] |
| W8 | P1 | 测试结果持久化到连接记录并在列表展示 | [x] |
| W9 | P1 | 连接详情临时命令控制台（复用已有远端执行入口） | [x] |
| W10 | P1 | 删除连接二次确认、字段级错误定位 | [x] |
| W11 | P2 | 连接列表搜索、分组/标签/备注 | [x] |
| W12 | P2 | 会话级工作目录覆盖（绑定时可带，执行时可覆盖） | [x] |
| W13 | P2 | 每会话多主机绑定：默认主机、单台解绑、全部解绑，系统提示逐条列出绑定 | [x] |
| W14 | P2 | 远端专用读写工具（执行/读/写，带主机参数与默认主机回退） | [x] |
| W15 | P1 | 工具执行管道分段：预检（可变换）→ 不可重排的单调守卫 → 执行（超时/重试包裹）→ 后处理 → 内容不变量收尾 | [x] |
| W16 | P1 | 审批结果闭合四值与默认拒绝；审批策略与模式正交；审批审计对只写日志 | [x] |
| W17 | P1 | 统一结构化错误码，工具结果与重试/界面/回放按码路由 | [x] |
| W18 | P1 | 会话事件分两类：进上下文的事件与仅写日志的事件，历史只由前者派生 | [x] |
| W19 | P1 | 技能目录摘要判定：未变不重发，清空时发空目录退役旧名 | [~] |
| W20 | P1 | 预算型截断统一：保留头尾、通知全文路径、估算走统一入口 | [~] |
| W21 | P2 | 持久化显式落盘屏障与崩溃补尾，请求快照可重建 | [x] |
| W22 | P2 | 分叉边界标记与父写者排空，区分继承历史与直播工作 | [x] |
| W23 | P2 | 模型适配契约收紧：统一失败码、按路由冻结重试、空闲超时、调用配置固化 | [~] |
| W24 | P2 | 配置加载即校验并生成目录，默认值显式解析 | [x] |
| W25 | P2 | 工具按需加载与重连退避，重连后重新注册 | [~] |
| W26 | P2 | 钩子失败隔离与仅日志事件对，插件注册可逆、卸载自动撤销 | [x] |
| W27 | P2 | 聚合质量门入口与少量高价值静态不变量检查 | [x] |
| W28 | P2 | 按用户路径组织的性能门（合成输入、独立子进程计时） | [x] |

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3, W4 | 条目全 `[x]`，SSH shell 三种取值与存量兼容用例 PASS |
| 2 | W5, W6, W7 | 条目全 `[x]`，新会话预选、选择框、上下文动画用例与真实窗口检查 PASS |
| 3 | W8, W9, W10, W11, W12, W13, W14 | 条目全 `[x]`，配置面与多主机/远端工具用例 PASS |
| 4 | W15, W16, W17, W18, W19, W20 | 条目全 `[x]`，管道、审批、错误码、事件分类用例 PASS 且既有拒绝语义不变 |
| 5 | W21, W22, W23, W24, W25, W26, W27, W28 | 条目全 `[x]`，契约、校验、按需加载与门禁脚本 PASS |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| 远端命令的 shell 选择与启动方式 | added | `src/ssh-transport.ts:150` |
| 连接记录新增可选 shell 字段，缺省按 posix | added | `src/ssh-connections.ts:20` |
| 设置页新建/编辑新增 shell 互斥选择 | added | `desktop/renderer/src/settings/pages/remote.tsx` |
| 新会话可预选 SSH 并在建会话时生效 | added | `desktop/renderer/src/App.tsx:3997`、`src/server.ts:3031` |
| composer 选择框可见文案只显示服务器名称 | modified | `desktop/renderer/src/components/agents/ssh-picker.tsx:80` |
| 上下文胶囊与面板的开合动画 | modified | `desktop/renderer/src/components/agents/context-meter.tsx` |
| 无会话选 SSH 时的硬编码英文返回 | removed | `desktop/renderer/src/App.tsx:3998` |
| 工具调用前中后的处理分段与审批审计 | added | `src/agent.ts` 工具分发处 |
| 工具与模型错误的结构化错误码 | added | `src/provider.ts`、`src/providers/*.ts` |
| 进上下文事件与仅日志事件的分类 | added | `src/transcript.ts`、会话事件类型 |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 验收测试先行 | 运行新增冻结测试 | 改造前失败 | `npx tsx --test tests/ssh-shell-draft.test.ts tests/harness-pipeline.test.ts` | PASS |
| 2 (W2) | 存量连接兼容 | 读取无 shell 字段的连接 | 等价于 posix，命令与探针不变 | `npx tsx --test tests/ssh-shell-draft.test.ts` | PASS |
| 3 (W3) | 三种 shell 命令构造 | posix/cmd/powershell 各一条命令 | 目录前缀与启动方式正确，cmd 与 powershell 不拼 bash | 同上 | PASS |
| 4 (W4) | 改 shell 重置确认 | 编辑已有连接改 shell 并保存 | 连接回到未确认，保存载荷只在设置页发出 | 同上 | PASS |
| 5 (W5) | 新会话草稿预选 | 空会话页选远端主机后发送首条消息 | 无报错，建会话后绑定已生效；选本机回到本地 | `npx tsx --test tests/ssh-session.test.ts` + 真实窗口 | PASS |
| 6 (W6) | 选择框只显示名称 | 长名称连接加入列表 | 触发按钮与下拉首行只有名称，不溢出 | 真实窗口走查 + 截图 | PASS |
| 7 (W7) | 上下文数值锚定 | 展开/收回上下文面板多次 | 百分比中心位移 < 2px，无第二处数值闪现 | 真实窗口录屏逐帧核对 | PASS |
| 8 (W8–W10) | 结果持久化与临时命令 | 测一次连接、跑一条临时命令、删一条连接 | 结果留在记录、命令在详情页可执行、删除需确认 | `npx tsx --test tests/ssh-shell-draft.test.ts` + 真实窗口 | PASS |
| 9 (W11–W14) | 搜索、多主机与远端工具 | 绑两台主机后读写与执行 | 默认主机与指定主机正确，解绑单台/全部生效 | `npx tsx --test tests/ssh-session.test.ts` | PASS |
| 10 (W15) | 工具管道分段 | 守卫拒绝、后处理替换各一例 | 拒绝不执行、替换结果被接受、内容不变量成立 | `npx tsx --test tests/harness-pipeline.test.ts` | PASS |
| 11 (W16) | 审批四值与审计 | 无回答者、超时、拒绝各一例 | 一律拒绝且有审计对，审计不进模型上下文 | 同上 | PASS |
| 12 (W17) | 统一错误码 | 触发已知失败两类 | 结果带稳定码，UI 按码显示，不解析文案 | 同上 | PASS |
| 13 (W18) | 事件分类 | 产生审计事件后看下一轮请求 | 审计不进上下文，事实事件进上下文 | 同上 | PASS |
| 14 (W19) | 技能目录摘要 | 目录不变/清空各一轮 | 未变不重发，清空发空目录 | `npx tsx --test tests/skills.test.ts` | PASS（helper；主提示链路待接） |
| 15 (W20) | 预算截断 | 超预算文本与图片各一例 | 留头尾且给出全文路径，估算入口唯一 | `npx tsx --test tests/harness-pipeline.test.ts` | PASS（helper） |
| 16 (W21–W22) | 落盘屏障与分叉边界 | 崩溃半截轮次恢复、分叉后继续 | 补合成收尾不截断，继承与直播可区分 | 同上 | PASS |
| 17 (W23) | 适配契约 | 空响应、溢出、重试冻结各一例 | 失败码稳定，重试策略不随中途变化 | `npx tsx --test tests/provider-extra.test.ts` | PASS（helper/错误码接线） |
| 18 (W24) | 配置校验 | 未知字段与非法值各一例 | 加载即失败或拒绝并给出字段名 | `npx tsx --test tests/config-validation.test.ts` | PASS |
| 19 (W25) | 按需加载 | 大目录下按需加载与重连 | 未加载不进常驻提示，重连后重新注册 | `npx tsx --test tests/tool-loading.test.ts` | PASS（helper；服务重连接线待接） |
| 20 (W26) | 钩子失败隔离 | 钩子抛错一例 | 主循环不受影响，事件对落日志，卸载后钩子消失 | `npx tsx --test tests/hooks-isolation.test.ts` | PASS |
| 21 (W27–W28) | 聚合门与性能门 | 跑门禁脚本与路径基准 | 按名聚合、失败快停，基准数字落盘可比 | `node scripts/run-gates.mjs` + `node scripts/perf-gate.mjs` | PASS |

## Verification commands

- `npx tsx --test tests/ssh-shell-draft.test.ts tests/ssh-transport.test.ts tests/ssh-session.test.ts`
- `npx tsx --test tests/harness-pipeline.test.ts tests/reasoning-off.test.ts tests/session-model.test.ts tests/wiring.test.ts`
- `npm run build:core`
- `npm run build:renderer`
- `npm run desktop:smoke`

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| `tests/ssh-shell-draft.test.ts` | W1 验收测试，从外部验证三点完成定义；实现阶段不得修改 |
| `tests/harness-pipeline.test.ts` | W15–W20 验收测试；实现阶段不得修改 |

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 全量插件化重写（每件事皆插件） | 与内核边界定位冲突；本轮只借注册可逆原则 | 内核边界被明确重定后 |
| 会话格式代际迁移链与全覆盖率硬门 | 维护成本过高 | 会话格式再次大改时 |
| 完整远程管理与凭据模板体系 | 超出本轮 SSH 配置补全范围 | 多主机与工具面稳定后 |
| 宿主密钥自动信任 | 显式确认更安全 | 永不（除非产品策略变更） |

## Rollback

- 每阶段一个提交；出问题按阶段 `git revert` 该提交即可。
- `shell` 字段为新增可选，缺省等价 posix，回滚后存量与旧版行为一致；多主机绑定同理走增量字段，不改写既有单绑定记录的语义。
- 已落盘的新字段在回滚后被旧代码忽略，不丢连接。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1 | 2026-12-20 | `npx tsx --test tests/ssh-shell-draft.test.ts tests/ssh-transport.test.ts tests/ssh-session.test.ts` 26/26 通过；build:core/renderer 通过 | PASS |
| 2 | 2026-12-20 | 隔离真实窗口 `NEXON_STATES_STEPS=sshDraft,contextAnchor`：sshDraft ok（触发只显示名称、建会话绑定生效），contextAnchor ok（3 次开合 maxDrift 0px） | PASS |
| 3 | 2026-12-20 | `npx tsx --test tests/ssh-stage3.test.ts` 4/4 通过；相关 SSH/文案测试 37/37 通过；build:core/renderer 通过 | PASS |
| 4 | 2026-12-20 | `tests/harness-pipeline.test.ts` 6/6；审批四值单次 emit、工具管道/错误码/技能摘要/截断 helper 与 agent 接线；providerFailureCode 接入 error 事件 | PARTIAL：W15–W20 已接线骨架，W19/W20 仍以 helper 为主 |
| 5 | 2026-12-20 | `tests/session-durability.test.ts tests/fork-boundary.test.ts` 9/9；`tests/config-validation.test.ts tests/harness-gates.test.ts` 9/9；`tests/hooks-isolation.test.ts tests/tool-loading.test.ts` 15/15；`tests/git-graph.test.ts` 1/1；`run-gates` 4 gates PASS；`build:core`、`build:renderer`、`desktop:smoke` 通过 | PASS（W19/W20/W23/W25 仅 helper 覆盖，主链路后续接入） |
| 收尾 | 2026-12-21 | 定向测试 165/165（SSH、harness、durability、fork、hooks、tool-loading、prompt-cache、provider、review、git、settings、release/versioning）；`node scripts/run-gates.mjs` 4/4 PASS；`node scripts/perf-gate.mjs` 3 路径 PASS；`npm run build:core`、`npm run build:renderer` PASS | 可发布；W19/W20/W23/W25 保持 `[~]` |

## 内核工程约束

以下约束同步写入 `docs/development.md` 的 “Harness engineering rules”。逐条对应到 W15–W28：

- **事件与重放（W18/W21/W22）**：模型可见 ⟺ 已记录；事件分 surface（进入模型历史与重放）与 log-only（审计、尝试、诊断）两类，历史只由前者派生；流式 chunk 不落历史，失败步骤显式补工具结果；分叉切在显式边界并排空父写者；已提交的持久化文件不可变，只修复有界未封尾。
- **工具执行管道（W15/W16/W17）**：预检（可变换）→ 单调守卫（凭据/沙箱/路径/权限，不可重排）→ 执行（超时与取消包裹）→ 后处理（策略替换）→ 收尾（内容不变量，失败路径同样经过）；模型 schema 与宿主元数据用显式白名单隔离；工具超时必须协作转发取消信号；UI 呈现只依赖参数与持久化结果，重放一致；预期失败带稳定错误码，界面与重试按码路由。
- **审批与策略（W16）**：审批结果闭合为 allow-once / allow-scope / deny / no-answer（超时或窗口关闭），非显式允许一律拒绝；策略规则与权限模式正交，先各自判定再组合；每次审批与拒绝写审计对且只进日志；拒绝文案给出规则与可执行替代。
- **配置、状态与生命周期（W23/W24/W25/W26）**：一个事实一个来源，派生值计算而非镜像；类型边界外做运行时校验，进程内信任类型；配置错误在加载或最早可解析点显式失败并指出字段，默认值集中解析；注册皆可逆（返回 disposer，卸载即撤销），单个钩子失败隔离且记录；按需加载的工具在重连后重新注册，提示词与实际提供工具保持一致。
- **测试与性能证据（W27/W28）**：验证真实世界而非自述（重读文件、重跑命令、检查落盘状态）；优先走真实入口，仅模拟昂贵或非确定边界（模型、网络、时钟）；回归测试去修复必失败，能恒过的守卫不算守卫；测试自持资源并在 teardown 释放；性能按用户路径用合成输入与固定种子在独立进程计时并落盘可比；布局与动画优先 CSS/浏览器机制，数值锚定节点常驻不动、只动画独立层。
