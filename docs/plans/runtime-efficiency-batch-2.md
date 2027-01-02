# 运行时效率优化（第二批：大输出、上下文计数、资源回收、SSE 背压与状态轮询）

- Status: done
- Plan date: 2027-01-02
- Risk: medium（涉及工具输出、会话状态推送、后台资源回收与性能门禁；不改权限、凭据与数据格式）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why

在第一批已消除 Git 探测、持久化写放大、上下文前缀失效与旁路全历史的基础上，继续压低峰值内存、长会话/状态重复计算与后台资源留存，并补齐能跨版本比较的性能基准；成功标准为行为不变、现有全量测试通过，且新增定向测试证明各优化生效、失败路径安全。

## Scope

- Must-have（P0）：
  - W1：本地 Bash 大输出有界化——超过内联阈值后流式写入输出文件，内存只保留有界头尾预览，再由文件生成 artifact 回执（保留 legacy `log/outputs` 与超限/写失败降级）。
  - W2：上下文六组件统计复用单消息 token 缓存与稳定工具定义缓存；共享 Transcript 的单消息计数缓存，避免每次重复遍历全部字符。
  - W3：旧 MCP registry / 插件 runtime 在无活动会话后自动回收，`WebHub.close()` 只作兜底；保留忙碌期间的延迟释放语义。
  - W4：会话 SSE 慢消费者背压——写缓冲满时暂停并按序排队，drain 后补齐；队列超上限关闭连接让客户端重连重读，不丢事件/不越界增长。
  - W5：`/api/state`（overview）轮询合并——在途请求复用并做一次尾随刷新，保留跨窗口变化与状态时效。
- P1：
  - W6：`perf-gate` 新增 `session-open`、`stream-long-session`、`context-long`、`tool-output`、`overview-scale`、`worker-lifecycle` 路径，并输出可选内存指标；同步开发文档与门禁测试。
- Out of scope：
  - 历史分页/渲染行级虚拟化（先补测量再决定）。
  - 模型推理档位默认值、上下文折叠策略、图片低水位。
  - journal/transcript 存储格式或数据库迁移、Electron 架构调整。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 用压缩或数据库降低 transcript/journal 体积 | 当前 CPU 与恢复复杂度成本高于收益，且第一批已把图片外置 |
| 对所有缓存统一缩短 TTL 或关闭缓存 | 会把成本转移到重新解析与重新拉起子进程 |
| 超过 SSE 上限时静默丢弃事件 | 会破坏序号与对话一致性；应断开让客户端通过重连 read 恢复 |
| 首屏改成服务端分页而不先测长会话回放 | 接口/状态/滚动锚点风险高，先以基准决定 |
| 为省本地内存缩短模型上下文/破坏前缀缓存 | 远端缓存命中与 token 成本远大于本地收益 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | Bash 输出流式落盘与有界预览：`runBash` 增加 spill 选项（超过阈值写入指定文件，内存只保留头尾与总长度，统计字节/字符上限并停止溢出写入）；`artifacts.ts` 支持从文件流式写 artifact（分块 hash、大小上限）；`agent.ts` Bash 分支用 spill 结果生成 artifact 回执/失败预览；保留 `log/outputs/<callId>.txt` 与现有 `BashResult` 小输出行为 | [x] |
| W2 | P0 | 上下文统计缓存复用：`context-usage.ts` 为 `ChatMessage` 对象维护单消息 quarter 缓存（与 `Transcript.estimateTokens` 共用）、稳定工具对象缓存与有界文本估算缓存；各组件结果与旧实现逐项一致（含取整、图片排除、工具对象、空值） | [x] |
| W3 | P0 | 回收旧 MCP/插件运行时：在周期清理或可复用清理入口中，当没有 controller `hasActiveWork()`（覆盖 busy/队列/审批/子代理等）时关闭 `retired` / `retiredRuntimes` 并清空；关闭异常只记录不崩；`busy()` 期间继续保留 | [x] |
| W4 | P0 | 会话 SSE 慢消费者背压：`sse` 处理 `res.write` 返回 false、监听 `drain`、按序队列与字节上限；溢出时关闭订阅并结束响应，保留 `close()` 清理与 ping；终端 SSE 不动 | [x] |
| W5 | P0 | Overview 轮询合并：新增可测试的 coalesced runner（在途复用 + 一次尾随刷新），App 的 `loadOverview` 接入；事件/焦点/定时器调用的行为与最新快照保护保持不变 | [x] |
| W6 | P1 | 性能门禁扩展：新增六个基准路径（固定种子、独立子进程、checksum 可比），可选输出 heap/RSS 指标；更新 `docs/development.md` 与 `tests/harness-gates.test.ts` | [x] |
| W7 | P1 | 验证与收口：定向测试、全量测试、双端构建、`lint:rules`、独立 reviewer 审查并回填计划 | [x] |

类目：P0 不做就走不通 · P1 静默失败或数据风险 · P2 清理与一致性 · OPT 可选。

状态流转（就地更新，不得跳级）：
- `[ ]` 待办 → `[~]` 已改未审 → `[x]` 审查通过
- `[?]` 审查不通过，已回退或待重做；`[–]` 本轮不做（写明理由）；`[!]` 待用户决定，阻塞当前阶段直到裁决后转 `[x]` / `[?]` / `[–]`

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 内存与计算热路径 | W1, W2 | 条目全 `[x]`，T1–T4 PASS |
| 2 服务端生命周期与推送 | W3, W4 | 条目全 `[x]`，T5–T7 PASS |
| 3 状态轮询与性能门禁 | W5, W6 | 条目全 `[x]`，T8–T10 PASS，全量测试通过 |
| 4 收口 | W7 | 独立审查无阻塞，双端构建/lint/全量通过，文档同步 |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| Bash 超过内联阈值时流式写入输出文件并以 artifact 回执返回有界预览 | modified | `src/bash.ts`、`src/artifacts.ts`、`src/agent.ts` |
| 上下文六组件统计复用消息/工具/文本 token 计数 | modified | `src/context-usage.ts`、`src/transcript.ts` |
| 旧 MCP/插件运行时空闲后回收 | modified | `src/server.ts` |
| 会话 SSE 慢客户端暂停/排队/溢出断开 | modified | `src/server.ts` |
| Overview 轮询在途合并与尾随刷新 | modified | `desktop/renderer/src/App.tsx`、`desktop/renderer/src/lib/coalesced-runner.ts` |
| 性能门禁新增六个基准路径与内存指标 | added | `scripts/perf-gate.mjs`、`tests/harness-gates.test.ts`、`docs/development.md` |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| T1 (W1) | Bash 大输出 spill | `runBash` 输出超过阈值且指定 spill 文件 | `output` 为有界头尾预览、`spilled=true`、总字符数正确、文件含完整输出；小输出不写文件且行为不变 | `tests/bash-spill.test.ts` | PASS |
| T2 (W1) | Bash artifact 与失败降级 | Agent 运行产生大输出的 bash；以及写入不可用/超过 artifact 上限 | 生成 artifact 回执与 legacy `log/outputs` 完整文件；超限/写失败给有界预览与失败说明，不抛异常、不丢失退出码 | `tests/bash-spill.test.ts` + 既有 `tests/output-limits.test.ts` | PASS |
| T3 (W2) | 上下文统计一致性与缓存复用 | 固定消息/工具/文本多次调用新旧路径对比；修改某条消息后新对象重算 | 六组件与总量逐项相等；稳定对象不重复遍历（spy/计数）；图片字段被排除 | `tests/context-usage-cache.test.ts` | PASS |
| T4 (W2) | Transcript 与上下文共用单消息缓存 | 同一消息先 `estimateTokens` 再 `estimateContextUsage` | 单消息只计一次；结果与独立计算一致 | `tests/context-usage-cache.test.ts` | PASS |
| T5 (W3) | 旧运行时忙碌保留、空闲回收 | 模拟 busy 触发替换后保持旧实例；清空活动后执行清理 | 忙碌期间不关闭；空闲后 close 恰好一次、数组清空；close 抛错不影响其他项 | `tests/retired-runtime-reclaim.test.ts` | PASS |
| T6 (W4) | SSE 背压与溢出 | 模拟 `write` 返回 false 与 drain；队列超上限 | 暂停期间按序排队、drain 补齐；溢出关闭连接与订阅且无重复/越界缓冲 | `tests/sse-backpressure.test.ts` | PASS |
| T7 (W4) | SSE 正常与断开清理 | 正常写、客户端关闭、ping | 原有事件与 hello 不变；监听器/定时器/队列清理 | `tests/sse-backpressure.test.ts` + 既有 server 测试 | PASS |
| T8 (W5) | Overview 合并与尾随刷新 | 并发多次 trigger、在一次在途期间多次调用 | 只发一次请求，结束后补发一次尾随；所有调用方在尾随完成后 resolve；失败不阻断后续 | `tests/coalesced-runner.test.ts` + UI 静态断言 | PASS |
| T9 (W6) | 新增 perf-gate 路径 | `--list` 与全量运行 | 9 个路径列出并各自子进程产出有效记录、稳定 checksum、可选内存字段 | `tests/harness-gates.test.ts` + `node scripts/perf-gate.mjs` | PASS |
| T10 (All) | 回归、构建与审查 | 定向 + 全量 + build + lint + reviewer | 全部通过，无阻塞审查发现 | Verification commands | PASS |

## Verification commands

- `npx tsc --noEmit -p tsconfig.json`
- `npx tsc -b desktop/renderer --force`
- `npm run build:core`
- `npm run build:renderer`
- `npm run lint:rules`
- `node --import tsx --import ./tests/fixtures/loopback-port.ts --import ./tests/fixtures/test-isolation.ts --test --test-force-exit --test-concurrency=3 tests/bash-spill.test.ts tests/context-usage-cache.test.ts tests/retired-runtime-reclaim.test.ts tests/sse-backpressure.test.ts tests/coalesced-runner.test.ts tests/harness-gates.test.ts tests/bash*.test.ts tests/output-limits.test.ts tests/context-*.test.ts tests/server*.test.ts`
- `node scripts/perf-gate.mjs`
- 全量测试由主会话执行

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| 新增验收测试 `tests/bash-spill.test.ts`、`tests/context-usage-cache.test.ts`、`tests/retired-runtime-reclaim.test.ts`、`tests/sse-backpressure.test.ts`、`tests/coalesced-runner.test.ts` | 本次新增验收测试；实现阶段不得修改断言 |
| 既有 `tests/bash*.test.ts`、`tests/output-limits.test.ts`、`tests/context-*.test.ts`、`tests/runtime-efficiency.test.ts` | 兼容契约；不得削弱既有断言 |

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 服务端历史分页与首屏按轮次取回 | 需先以 `session-open`/真实窗口基线确认传输或回放为瓶颈 | T9 基准建立后首屏或长会话仍偏高时 |
| 渲染层 `reduceEvent` 批处理/增量状态改造 | 已有按帧合并与轮次复用，先量测长会话回放 CPU | `stream-long-session` 基准与真实窗口显示回放为热点时 |
| Code index / CodeMode worker 按内存压力收缩 | 需实际多项目 RSS 与重启成本数据 | 补 worker 生命周期与真实窗口采样后 |

## Rollback

- W1 spill 为 `runBash` 可选参数，默认关闭；移除选项与 agent 分支即恢复旧路径，不涉及磁盘格式变更（保留同路径 legacy 文件）。
- W2/W3/W4/W5 均为进程内行为；回滚对应模块即可，无持久化数据迁移。
- W6 基准仅脚本与文档；回滚不影响运行时。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|---|---|---|---|
| 1 内存与计算热路径 | 2027-01-02 | W1、W2 完成；T1–T4 PASS（`bash-spill`、`context-usage-cache` 与既有 bash/context 测试）；reviewer 三轮、advisor 两轮审查修复 B1–B4（首秒 pending 缓冲有界且延迟后发送、并行重复 call id 独占 spill 文件、背压后写错误恢复读取）后全部 APPROVE | 通过 |
| 2 服务端生命周期与推送 | 2027-01-02 | W3、W4 完成；T5–T7 PASS（旧运行时按 `hasActiveWork()` 回收、并发双 close 只关一次；SSE 背压排队/溢出断开与 4 类写入异常清理测试）；advisor B3 修复后 APPROVE | 通过 |
| 3 状态轮询与性能门禁 | 2027-01-02 | W5、W6 完成；T8–T10 PASS（coalesced-runner 在途合并/单次尾随/尾随期间触发排队新周期测试；perf-gate 扩展为 9 路径，`node scripts/perf-gate.mjs` exit 0，checksum 稳定） | 通过 |
| 4 收口 | 2027-01-02 | 全量测试 3546 项（3536 pass / 0 fail / 10 skipped，exit 0，日志 `.devflow/runtime-batch2-full-b45.log`）；`build:core`、`build:renderer`、`lint:rules` 通过；reviewer APPROVE + advisor APPROVE（`.devflow/runtime-efficiency-batch-2/review-round*.md`）；真实 Electron 隔离窗口探针通过（`.devflow/runtime-efficiency-batch-2/real-perf-report.json`） | 通过 |
