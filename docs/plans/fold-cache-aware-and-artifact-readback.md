# 折叠缓存感知与折叠文件读回

- Status: done
- Plan date: 2026-12-25
- Risk: high（触及文件工具的路径边界；改变上下文改写时机）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目。

## Goal / Why

让「台阶折叠」真正划算且可找回：折叠只在收益明显大于缓存重建代价时发生（缓存优先、体积兜底），被折叠的原文模型能用 `read`/`grep` 直接分段读回。现状缺陷：折叠一到台阶就执行，不管能省多少、缓存是否正热；`read`/`grep` 拒绝会话目录下的绝对路径，模型只有 `bash` 能读回，而回执提示的 grep / HTTP GET 两条路都走不通。

### 依据

- 本机 journal 实测（`model_call` 的 `promptTokens` / `cachedPromptTokens` / `prefix`）：一个上下文窗口 100 万的长会话里，台阶折叠共执行 3 次、折叠 17 条输出，折叠前后的三次请求只未命中约 1.5 万 token，折叠后的三次请求未命中约 56 万 token，而每次请求只少了约 3.8 万 token（其中一次反而变多），上下文离压缩线（90 万）很远。按命中价约为未命中价的 1/10–1/20 计，这个会话剩下的 90 次请求还不回这次重建。
- 同样会改写历史的另两个机制（本轮未改，见 Deferred）：截图超过单次上限时丢最旧图片，两个长会话共 8 次、未命中约 98 万 token；模型自己精简上下文，一个会话 6 次、未命中约 34 万 token。
- 通行做法：清理旧工具输出一律按「占窗口的比例」或「窗口减固定保留量」触发（50%–85% 不等），窗口未知时跳过；收益不足一次缓存重建时不动历史；读回一律是「写文件 + 回执带路径 + 预览」，用普通 `read` / `grep` 读。

## Scope

- Must-have: 只读根（当前会话 `artifacts/`）对 `read`/`grep` 开放；回执改为模型真实可用的读法；折叠增加「可省量门槛」与「水位条件」，窗口未知时保持台阶策略；对抗性路径测试；端到端读回测试。
- Out of scope: 新增设置开关；改动 `write`/`edit` 的可写范围；provider 缓存 TTL 探测；自动压缩阈值。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 把会话 `artifacts/` 加进「额外可写目录」 | 那是可写根，会让 `write`/`edit` 能改存档，还会出现在系统提示里 |
| 只把回执改成「用 bash 分段读」 | bash 要过权限门，且不如 `read` 自带行数上限与续读提示 |
| 按供应商缓存 TTL 等缓存过期再折 | 各家 TTL 不同且无接口可查；DeepSeek 类缓存可达数小时到数天，等不到 |
| 继续单纯加大台阶 | 只减少次数，不解决「折了却省得很少、白付一次重建」 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W0 | P0 | 验收测试先行并证明基线失败：读回被拒、回执提示不可用、小收益也折叠 | [x] `tests/artifact-readback.test.ts` 基线 3/3 失败；`F1:` 六条基线 5 失败（「收益够才折」这条修复前后都应通过） |
| R1 | P0 | `resolvePath` 增加 `readonlyDirs`，`read`/`grep` 接线，Agent 传当前会话 `artifacts/` | [x] `write`/`edit`/`find` 不传该根；拒绝文案改为同时点名「已添加目录或本会话保存的工具输出」 |
| R2 | P1 | 回执文案改为 `grep`/`read` 的真实用法，去掉模型做不到的 HTTP GET | [x] 路径统一 `/` 分隔（模型会把它贴进 JSON / JavaScript 字符串）；`read` / `grep` 的工具说明同步为与行为一致 |
| F1 | P1 | 折叠策略：先试算可省量，达到门槛才执行；窗口已知时还要到水位才折；窗口未知保持台阶 | [x] 水位 = 压缩线 × 0.8；门槛 = max(16k, 压缩线 × 0.1)，按仪表口径折算；规划阶段只读不写 |
| F2 | P1 | 回合开头也检查一次折叠（基准在构造/恢复时建立） | [x] 每个循环回合都检查（去掉了「非首次调用才检查」的条件）；窗口未知时首次检查只建立基准 |
| V1 | P0 | 对抗性路径测试、端到端读回、定向测试、构建、全量测试（主会话一次） | [x] 隔离检出（HEAD + 仅本改动）上 `build:core`、`build:renderer` 退出码 0；全量 2533 个测试 2518 通过 / 5 失败 / 10 跳过，5 个失败在纯 HEAD 上同样失败 |
| D1 | P2 | 同步 `docs/architecture.md` 与 `CHANGELOG.md` | [x] 另含设置页折叠说明（六语言）与本计划索引行 |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W0) | 基线失败 | 新测试在未修复代码上运行 | 关键断言失败 | `tests/artifact-readback.test.ts` | 基线 3/3 失败（`.devflow/fold-readback-baseline.log`） |
| 2 (R1) | 读回折叠文件 | `read`/`grep` 用绝对路径读会话 `artifacts/` 下文件 | 成功，`read` 支持 offset/limit 续读 | 同上 | 通过 |
| 3 (R1) | 越界负向 | `..`、`~`、指向外部的 junction、别的会话目录、`write`/`edit` 写入 | 全部拒绝 | 同上 | 通过（含大小写变体与 8.3 短名） |
| 4 (R2) | 回执可用 | 折叠后的回执文本 | 含 `read(path=…, offset, limit)` 与 grep 用法，不含 HTTP GET | 同上 | 通过 |
| 5 (F1) | 小收益不折 | 台阶已到但只能省很少 | 不折叠、不发事件 | `tests/runtime-efficiency.test.ts` | 通过（基线失败：折了 13 条） |
| 6 (F1) | 大窗口低水位不折 | 窗口 100 万、上下文 40 万、可省很多 | 不折叠 | 同上 | 通过（基线失败） |
| 7 (F1) | 高水位且收益够才折 | 窗口已知、上下文到水位、可省达标 | 折叠一次 | 同上 | 通过（纯函数边界 + 端到端一次） |
| 8 (F1) | 窗口未知保持台阶 | `contextWindow: 0`、台阶到、可省达标 | 折叠 | 同上 | 通过 |
| 9 (V1) | 构建 | `build:core`、`build:renderer` | 退出码 0 | 命令 | 通过（退出码 0）；全量 2533 个测试 2518 通过 / 5 失败 / 10 跳过，5 个失败在纯 HEAD 上同样失败：`plugin-schema` 3 个（摘要黄金向量不匹配）、`settings-entries` 1 个（`models.tsx` 标签搜索不到）、`ui-conversation-polish` 1 个（渲染层已有的 `text-[11px]`） |

## Verification commands

- `npx tsx --import ./tests/fixtures/test-isolation.ts --test tests/artifact-readback.test.ts tests/runtime-efficiency.test.ts tests/context-accounting.test.ts`
- `npm run build:core`
- 全量 `npm test -- --test-force-exit` 由主会话前台执行一次

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| `tests/artifact-readback.test.ts`、`tests/runtime-efficiency.test.ts` | 验收测试；实现阶段不得放宽断言 |

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 按供应商缓存 TTL 决定时机 | 无统一接口，各家差异大 | 供应商暴露缓存年龄信息时 |
| 折叠门槛做成设置项 | 用户不希望增加操作负担 | 用户主动要求时 |
| 截图上限裁剪加深滞后 | 同样每次整段重建缓存（实测两个会话 8 次约 98 万 token 未命中），但裁得更深意味着更早丢掉可用截图，需要用户权衡 | 用户确认可接受保留更少历史截图时 |

## Rollback

改动均为代码级，回滚即还原相关文件；已折叠的消息保持合法工具配对，不影响后续请求。只读根只扩大 `read`/`grep` 的可读范围到本会话 `artifacts/`，回滚后模型回到只能用 `bash` 读回。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| W0 | 2026-12-25 | `tests/artifact-readback.test.ts` 3/3 失败；`F1:` 六条 5 失败 | 基线缺陷成立 |
| R1 / R2 | 2026-12-25 | 同上 3/3 通过；`build:core` 退出码 0 | `read`/`grep` 可读回，回执可照抄 |
| F1 / F2 | 2026-12-25 | `F1:` 六条与原台阶上报测试 7/7 通过；定向回归 88 + 67 + 318 个测试 0 失败 | 低水位不折、收益够才折、窗口未知保持台阶 |
| V1 | 2026-12-25 | 主工作区当时被另一会话改到一半，改在隔离检出上验证：`git worktree` 检出 HEAD（`7782156`），只叠加本改动（三个与别的会话混合的文件只取本改动的块）。`build:core`、`build:renderer` 退出码 0；全量 `npm test -- --test-force-exit` 2533 个测试 2518 通过 / 5 失败 / 10 跳过，耗时 148 秒；撤掉本改动后在纯 HEAD 上重跑，同样这 5 个失败。日志 `.devflow/full-test-fold-readback.log` | 本次改动没有引入失败；5 个失败来自 HEAD 既有状态，不在本计划范围 |
| E2E | 2026-12-25 | 真实模型端到端（`.devflow/e2e-readback.mts`：隔离 `NEXON_HOME` + 真实 CLI，窗口 100 万）。会话记录带 10 条各约 30 万字符的早期输出，上下文约 79 万 token。第一问：`context_edit`（`source: tool_result_fold`，`foldedCount: 10`）记在第一次模型调用之前，第一次请求只有 19,239 token；模型照回执调用 `read {"offset":4321,"limit":1,"path":"…/artifacts/art_….txt"}`，回答 `BIG-7-LINE-4321`。第二问：模型 `cat` 一个 4 万行随机表（72 万字符）被存为产物，再照回执 `read {"offset":12345,"limit":1}` 读回，回答与产物第 12345 行一致；三次请求均为 `append-only`、缓存命中 19,712 token。18 项断言全部通过 | 折叠、回执、读回三步在真实模型上走通 |
