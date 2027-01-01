# computer 历史帧与 stall 反馈

- Status: done
- Plan date: 2027-01-01
- Risk: medium

## Goal / Why

让 `computer` 工具结果附带本会话最近 2 张历史截图，并对"同一动作连续两次无可见变化 / 同一元素连续两次 `stale_target`"给出显式 stall 提示与结构化字段，提升多步 GUI 任务的定位准确率与纠错效率。成功标准：验收测试、既有 computer 测试、类型检查与 `build:core` 通过，不改变审批与安全边界。

## Scope

- Must-have: W1 历史帧、W2 stall 判定与反馈、W3 工具描述、W4 验收测试。
- Out of scope: 接入外部视觉模型、截图坐标网格/标注、跨会话持久化历史帧、Linux helper 的 `changed`/`settled` 检测、历史帧数量配置项。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 把历史帧放进 helper 协议 | 重复传输 base64、Windows/Linux 两个 helper 都要改；在 `computer.ts` 按会话作用域保存即可覆盖两个平台 |
| 截图叠加 set-of-marks 标注 | 需要图像渲染栈，范围大，与本次目标无关 |
| 用外部视觉动作模型替换/辅助决策 | 需要本地 GPU 与独立模型服务，与主模型网关体系冲突，且绕过现有 UIA 安全边界 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 历史帧：`ComputerScopeState` 保存最近 2 张成功批次截图（含来源动作摘要与批次序号）；结果附带 `history`（最新在前、与当前图及彼此相同 base64 去重；文本按真实批次距离标注 age），工具结果 parts 顺序为 text → 历史帧（最旧在前）→ 当前图，使 transcript/压缩/图片裁剪按“末尾最新”优先保留当前图；清空/回退/关闭会话清理 frames/stall/recent；附图预算不足或历史帧超限时先丢弃最旧历史帧，必要时再次裁剪旧 transcript，当前图仍可容纳则保留当前图，仅当前图自身超限时整组降级 | [x] |
| W2 | P0 | stall 反馈：状态按 `kind: nochange \| stale` 分开；nochange 身份取 `lastMutating`（与 helper settle baseline 一致；若最后动作是 `invoke get_text` 则跳过提示与计数并清空）的完整参数；stale 身份取 helper `ran` 索引处失败动作的 `element_id`（`ran` 缺失/越界不计数）；同一 kind+身份连续两次时文本追加 `stalled` 提示与改换策略指引，`structured` 带 `stalled`/`stallCount`；可见变化、只读/launch/普通失败、helper 传输失败（sent）等其它批次清空计数 | [x] |
| W3 | P1 | 工具描述补充历史帧与 stall 行为说明 | [x] |
| W4 | P0 | 新增 `tests/computer-frames-stall.test.ts` 并先确认在实现前失败；第 1 轮审查后补充混合/间断/partway/`ran` 缺失/参数身份/去重 age/清空/裁剪顺序用例 | [x] |

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3, W4 | 条目全 [x]，对应 Test plan 全 PASS，审查无阻塞发现 |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| `computer` 结果附带历史截图帧与说明 | added | `src/computer.ts`、`src/tools/index.ts` |
| `computer` 连续无变化 / 连续 stale 目标时给出 stall 提示与结构化字段 | added | `src/computer.ts` |
| `computer` 工具描述说明历史帧与 stall | modified | `src/computer.ts` |
| 清空/回退/关闭会话清理 computer 历史帧与 stall 状态 | added | `src/computer.ts`、`src/agent.ts`、`src/controller.ts` |
| computer 卡片预览取当前截图（最后一张图） | modified | `src/agent.ts` |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 连续两批历史帧 | 假 helper 先后返回不同 png；同 scope 调两次 `runComputerBatch` | 首批无 `history`；第二批 `history[0].base64` 为第一批 png，文本提及 earlier screenshot；相同 png 不重复附带 | `npx tsx --test tests/computer-frames-stall.test.ts` | PASS |
| 2 (W1) | 历史上限与作用域隔离 | 连续 4 批不同 png；另起 scope 调一次 | 第 4 批只带最近 2 帧（最新在前）；另一 scope 无历史帧 | 同上 | PASS |
| 3 (W1) | 工具结果 parts 顺序 | `runBuiltinTool("computer")` 在已有历史帧后调用 | parts 依次为 text、历史图（最旧在前）、当前图，文本含历史帧说明 | 同上 | PASS |
| 4 (W2) | 无变化 stall | 假 helper 连续返回 `changed:false` 同一动作三次，随后一次 `changed:true`，再不同动作一次 | 第 1 次无 stall；第 2 次 `stalled` 文本与 `structured.stalled=true`、`stallCount=2`；第 3 次 `stallCount=3`；`changed:true` 后清除；不同动作不触发 | 同上 | PASS |
| 5 (W2) | stale_target stall | 假 helper 对同一 `element_id` 连续返回 `{ok:false,error:"stale_target: ..."}` 两次，再换另一 id 失败一次 | 第 2 次失败文本含 stalled、element 与重读指引，`structured.stalled=true`；换 id 后重置 | 同上 | PASS |
| 6 (W3) | 工具描述 | 读取 `COMPUTER_TOOL` 描述 | 提及 earlier screenshots / stalled 行为 | 同上 | PASS |
| 7 | 回归面 | 既有 computer 测试、类型检查、构建 | 全部通过 | 见 Verification commands | PASS |
| 8 (W1) | 去重后的 age 标签 | 连续 `A→B→B→C` | 第 3 批 `A` 标注 2 batches ago；第 4 批两个 B 合并为一个并标注 1 batch ago | 同上 | PASS |
| 9 (W1) | 清空/关闭/撤回清理 | 同 scope 存帧后 `clearComputerConversation` 或 `Agent.dispose()`；读取 controller 撤回路径 | 下一批无历史帧；retract 调用 `clearComputerHistory()` | 同上 | PASS |
| 10 (W1) | 图片裁剪优先保留当前图 | `[text, A, B, C]` 经 `replaceOldestImages(…, 1)` | 丢弃最旧 A，B 与 C 保留（C 在末尾） | 同上 | PASS |
| 11 (W2) | 混合信号与间断重置 | 无变化与 stale 交替、中间插入截图成功、launch 批次 | 不同 kind 不累计；截图/launch 清空连续计数 | 同上 | PASS |
| 12 (W2) | stale 身份与失败位置 | partway 批次分别失败在不同元素；`ran` 缺失/越界；同一元素不同后续动作 | 只按失败元素的 `element_id` 计数；不同元素/缺失 `ran` 不报 stalled；同元素不同后续动作仍累计 | 同上 | PASS |
| 13 (W2) | 动作身份细节 | 同坐标左右键、不同等长文本、`invoke get_text` 批次（含末尾 get_text 的混合批次） | 不同按键/文本不累计；`get_text` 不进入无变化计数且中断连续 | 同上 | PASS |
| 14 (W1) | 字节预算优先保留当前图 | 真实 Agent 小 `imageBudgetBytes` 下 `attachToolImages` 处理 [历史图, 当前图]；预置可裁剪 transcript 图片时二次裁剪；当前图自身也超预算 | 历史图被丢弃并提示 left out（`media_degraded` 事件 omitted 为实际丢弃数），当前图保留；预置 transcript 图片在丢弃历史图后再裁剪旧图让位；当前图也放不下时降级为纯文本 | 同上 | PASS |

## Verification commands

- `npx tsx --test tests/computer-frames-stall.test.ts`
- `npx tsx --test tests/computer.test.ts tests/computer-enhancements.test.ts tests/computer-hardening.test.ts tests/computer-p2-hardening.test.ts tests/computer-helper.test.ts tests/computer-app-auth.test.ts tests/computer-helper-hardening2.test.ts tests/cua-code-polish-hardening.test.ts tests/tool-consistency-hardening.test.ts`
- `npx tsx --test tests/retract.test.ts tests/media-transcript-limit.test.ts tests/image-limit.test.ts tests/compact.test.ts`
- `npx tsc --noEmit -p tsconfig.json`
- `npm run build:core`

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| `tests/computer-frames-stall.test.ts` | 本计划验收测试；实现阶段只允许新增测试不改断言，若检查有问题先停下报告 |

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| Linux helper `changed`/`settled` 检测 | 需要在 Linux helper 增加像素差采样；当前仅 Windows 上报 `changed`，stall 只在该信号可用时生效 | 有 Linux 桌面操控准确率需求时 |
| 历史帧数量/开关配置 | 先以固定 2 帧验证收益，避免增加设置面 | 有实测 token 成本或用户反馈时 |
| 截图 SoM 标注 | 需图像绘制与字体渲染，改动面大 | 元素表覆盖不到的 canvas/游戏场景成为瓶颈时 |
| `code` 失败结果消费 structured | 现有工具失败约定不把 structured 暴露给程序 `.json()`/`.safe()`，改动面影响所有工具 | 需要脚本可靠消费 stale 失败元数据时 |
| 多帧的实际准确率与 token 成本实测 | 需要真实多步 GUI 任务与多轮模型调用；本轮仅验证拼装与裁剪顺序正确 | 上线后对比连续多步任务的请求图片数、裁剪次数与纠错成功率 |

## Rollback

- 回滚 `src/computer.ts` 中 `frames` / `stall` 状态与结果拼装，以及 `src/tools/index.ts` 中历史帧 parts 拼装即可恢复旧行为；无持久化数据变化。
- 已知 flaky：Windows 文件锁偶发 `EPERM` 与并行测试超时；测试使用 `closeComputerHelper()` 清理常驻 helper 与 scope 状态。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1（实现与初验） | 2027-01-01 | `npx tsx --test tests/computer-frames-stall.test.ts`（实现前 6 项失败，实现后 6/6 PASS）；既有 computer 相关 76/76 PASS；`tsc --noEmit` exit 0；`npm run build:core` exit 0；真实 Windows helper 探针两次 screenshot：首批 history 0，次批 history 1、label "screenshot"、structured.history=["screenshot"] | 初版实现完成，进入独立审查 |
| 1（第 1 轮审查修复） | 2027-01-01 | reviewer APPROVE_WITH_COMMENTS（无阻塞）；advisor 需修改：清空会话串帧、图片裁剪顺序丢当前图、stall 混用/错误归因、age、身份摘要等。修复后：验收 14/14 PASS；既有 computer 9 文件 91/91 PASS；retract/media/compact 51/51 PASS；`tsc` 与 `build:core` exit 0。证据与记录：`.devflow/computer-frames-stall/review-1.md` | P1/P2 修复完成，进入第 2 轮复核 |
| 1（第 2 轮复核修复） | 2027-01-01 | reviewer 第 2 轮 APPROVE；advisor 剩图片字节预算 P1 + 末尾 get_text/helper 传输失败 P2。修复后：验收 16/16 PASS；扩展回归（computer 9 文件 + retract/media/image/compact/cache/session-images）140/140 PASS；`tsc` 与 `build:core` exit 0 | 进入第 3 轮复核 |
| 1（第 3 轮复核修复与收尾） | 2027-01-01 | advisor 剩二次裁剪 P1 + omitted P3；修复后新增回归测试实测「去掉二次裁剪 fail 1、恢复 PASS」。最终验证：`npx tsx --test tests/computer-frames-stall.test.ts` 16/16 PASS；扩展回归 140/140 PASS；`npx tsc --noEmit -p tsconfig.json` exit 0；`npm run build:core` exit 0；最终 reviewer APPROVE 无阻塞，advisor 已解决无阻塞。记录：`.devflow/computer-frames-stall/review-1.md`。check-level: test + lint/tsc | Gate 通过：W1–W4 全 [x]，T1–T14 PASS，审查无阻塞，计划完成。五问：主张复核见上；最小性每个改动可回指 W1–W4/审查发现；新风险（多帧 token 成本、code 失败 structured、Linux changed）已列 Deferred；反例覆盖混合/间断/partway/ran 缺失/预算不足等；可检查性=验收测试+既有回归。 |
