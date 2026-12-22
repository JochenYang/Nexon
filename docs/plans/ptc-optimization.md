# Code mode（PTC）并发、状态与引导优化

- Status: in-review
- Plan date: 2026-12-21
- Risk: medium

## Goal / Why
吸收成熟 PTC 实现中的关键工程约束，让 `code` 工具在安全边界不变的前提下更适合多步批处理：内层调用有界并发且写操作串行，审批/钩子等待不计入程序超时，同一会话可在程序之间保存并读取 JSON 状态，工具描述明确引导模型在批量读取/搜索/过滤时使用 `code`。

## Scope
- Must-have:
  - W1：内层读/搜索最多 4 路并行；write/edit 串行执行并阻塞后续调用直到结束。
  - W2：内层 pre-tool hook 与权限审批等待期间暂停程序墙钟计时，恢复后继续剩余时间。
  - W3：会话级 `store` / `load`，只接受 JSON 值并限制键名、值与数量；程序正常返回或抛错时提交，超时/中止时不提交。
  - W4：`code` 工具描述说明批量场景、并发与串行语义以及 `store`/`load` 用法，正文不超过现有工具描述规模约束。
- Out of scope:
  - 不引入新的运行时依赖，不替换当前 Node 权限模型沙盒。
  - 不实现跨重启状态、脚本文件保存/导入或三层工具面改造（记入 Deferred）。
  - 不改变外层 `code` 的权限策略、hooks、路径规则与 artifact 行为。

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 子调用调度器：读并发上限 4，写/编辑串行并阻断后续并行调用，停止时取消队列与在途调用 | [x] |
| W2 | P0 | 程序计时器支持暂停/恢复，Agent 内层 hooks 与 gate 期间暂停 | [x] |
| W3 | P1 | 会话级 `store`/`load`，JSON 校验、容量上限、结果时提交、超时丢弃 | [x] |
| W4 | P1 | 代码工具描述补充批量引导、并发语义与状态 API | [x] |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 | 并发与写串行 | `Promise.all` 同时发起 6 个 read、2 个 write、1 个 read | 读并发 ≥2 且 ≤4；写并发恒为 1；写完成前后续读不启动 | `tests/code-tool.test.ts` | PASS |
| 2 | 审批等待不计时 | 程序超时 1s，内层调用暂停并等待 1.5s 后恢复 | 程序不超时并返回结果 | `tests/code-tool.test.ts` | PASS |
| 3 | 会话状态 | 第一次调用 store 对象，第二次 load；缺失键返回 undefined；超时运行不提交；超大值被拒 | 值跨调用保留，停止/超时不提交，超限可捕获错误 | `tests/code-tool.test.ts` | PASS |
| 4 | 既有边界 | realm 逃逸、策略、gate、禁用工具、artifact、B3 完成清单 | 既有行为不变 | `tests/code-tool.test.ts`、`tests/borrowings-3-phase4-b3.test.ts` | PASS |

## Verification commands
- `npx tsx --import ./tests/fixtures/loopback-port.ts --test tests/code-tool.test.ts tests/borrowings-3-phase4-b3.test.ts`
- `npx tsc --noEmit -p tsconfig.json`
- `npm run build:core`

## 实施与验证记录（2026-12-21）
- `tests/code-tool.test.ts`：17/17 通过；`tests/borrowings-3-phase4-b3.test.ts`：3/3 通过；两项合计 20/20，exit 0。
- `npx tsc --noEmit -p tsconfig.json` exit 0；`npm run build:core` exit 0。
- 新增测试去掉对应实现时按预期失败（一次临时关闭并行调度、计时暂停与 store 提交后运行 `tests/code-tool.test.ts`：13 pass / 4 fail，失败项即并发、审批暂停与两项 store/load 用例；恢复后 17/17 通过）。

## 后续优化（2026-12-22，对照本机参考实现源码）
- 程序内子调用不再受“面向模型的窄截断”限制：`read` 在程序内可读整文件至 3 MiB / 100,000 行（普通调用仍为 100 KB / 2000 行），内层结果在程序 bridge 预算内不经 artifact 裁剪，避免把一次大读取拆成多次往返。
- `tools.<name>.safe(args)` 返回 `{ ok, text, facts }` 而不抛错；原有抛错调用保持兼容，一个循环中的失败不再终止整个程序。
- 参考实现明确在程序中删除 `setTimeout`/`setInterval`、不提供 `sleep`，等待通过返回后在新的 `run_code` 调用中进行，因此不添加计时器；参考实现以 QuickJS 的 1000 ms 纯计算预算限制死循环，Nexon 当前 Node vm 无法准确拦截 await 之后的纯计算，保留墙钟超时与 256 MB 堆上限，待引入独立沙箱运行时再评估。
- 验证：`tests/code-tool.test.ts` 新增 `safe` 与 300 KB 宽读用例，反向移除宽读预算时该用例失败；定向测试 166 tests / 161 pass / 0 fail / 5 skipped；`npx tsc -p tsconfig.json --noEmit` exit 0。

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 更轻量的 QuickJS 沙盒运行时 | 会引入新依赖并改变打包链路 | 需要显著降低每次程序启动成本时 |
| 保存/导入可复用脚本文件（`path` 调用） | 需要完整的路径白名单、符号链接与覆盖保护设计 | 需要长期复用脚本时 |
| 三层工具面与固定 PTC 会话模式 | 涉及顶层工具裁剪、提示词/缓存前缀与会话迁移，范围较大 | 有真实 PTC 使用数据后 |
| 顶层直接调用纠偏提醒 | 当前顶层文件工具仍然可见且可用，提醒语义需另行设计 | 启用固定 PTC 模式时 |
