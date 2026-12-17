# 本地服务与守护进程：两处加固

- Status: done（W1–W3 已实现，通过定向测试、真实窗口冷启动走查与独立安全审查）
- Plan date: 2026-12-06
- Risk: medium（改本地服务的启动方式与请求校验；外壳与 CLI 的连接方式）

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目。`[~]` 表示已改未审，`[x]` 表示已验证并通过审查。

## Goal / Why
用户 2026-12-06 问「最佳方式是当前实现的还是有更好的方式」，协调者的结论是架构不换，补两处：

1. **守护进程的生命周期**。外壳启动的守护进程现在只靠记 pid、退出时按 pid 停（`desktop/main.js`）。窗口被强杀时会留下占着端口的进程；更麻烦的是旧守护进程会让新代码不生效（冷启动才证明修复）。
2. **本地服务的请求校验**。这一条协调者最初说重了：服务端已经有随机令牌、`HttpOnly; SameSite=Strict` 的 cookie、只监听 `127.0.0.1`，`~/.nexon/web.json`（带令牌）也按受限 ACL 写入，**每个请求都要令牌**（`src/server.ts:751`）。真实缺口只是没有 `Host` 头与 `Origin` 校验，属于纵深防御，不是可利用的漏洞。

## Scope
- Must-have:
  - W1 外壳启动的守护进程随外壳一起退出：桌面启动时传一个「随父进程退出」的开关，守护进程监听父进程持有的管道，管道关闭即退出；CLI 自己起的守护进程行为不变（「用户自己起的服务不去动它」）
  - W2 纵深防御：校验 `Host` 头（只接受 `127.0.0.1[:port]` 与 `localhost[:port]`），写请求（POST/PUT/PATCH/DELETE）校验 `Origin`：外站 `Origin` 一律 403；cookie 认证的写请求必须带同源 `Origin`；Bearer token（脚本、桌面主进程）允许无 `Origin`；令牌机制不变
  - W3 测试与验证
- Out of scope: 把 runtime 搬进 Electron 主进程；改令牌机制；`web.json` 的格式

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 换成 `utilityProcess` | 能拿到生命周期，但 runtime 就只能跑在 Electron 里；管道方案让 CLI 与外壳共用同一个入口，行为一致 |
| 让所有守护进程都随父进程退出 | `nexon web --background` 在终端里跑完就返回，父进程立刻退出；只有桌面启动的那一个才该随外壳退出 |
| 每次启动都杀掉旧守护进程 | 会打断用户自己起的服务与正在打开的浏览器页面 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | `nexon web --background --exit-with-parent`：守护进程把 stdin 当作父进程管道，`end`/`close` 即优雅退出并清掉 `web.json`；桌面端 spawn 时传该开关并保持管道打开；外壳正常退出时仍按现在的流程停服务；CLI 路径不变 | [x] |
| W2 | P1 | `Host` 头白名单与写请求的 `Origin` 校验；拒绝时返回 403 且不泄露令牌；浏览器页面与桌面外壳的正常请求不受影响 | [x] |
| W3 | P1 | 测试：守护进程在父管道关闭后退出、CLI 起的守护进程不受影响、`Host`/`Origin` 的正反例；真实窗口冷启动验证（旧守护进程不再残留） | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2 | 核心类型检查与全量测试通过；新测试在改前会失败 |
| 2 | W3 | 冷启动走查通过；一轮独立审查（reviewer + guard）通过 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 外壳被强杀后守护进程继续跑 | modified | `src/web.ts`、`desktop/main.js` |
| 请求不校验 `Host` / `Origin` | modified | `src/server.ts` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|---------|------|----------|------|
| 1 (W1) | 父管道关闭 | 带 `--exit-with-parent` 起守护进程，关闭父端管道 | 守护进程退出，`web.json` 被清掉 | 单测 | PASS：`tests/runtime-hardening.test.ts`；另用 Electron 作为 Node 跑 `dist/cli.js`，关 stdin 后退出 0，web.json 删除 |
| 2 (W1) | CLI 路径 | 不带开关起守护进程，父进程退出 | 守护进程继续服务 | 单测 | PASS：`tests/web-background.test.ts` 既有用例 |
| 3 (W2) | Host | `Host: evil.example` 带正确令牌 | 403 | 单测 | PASS：`tests/runtime-hardening.test.ts`，且响应不回显令牌；`localhost:port` 200 |
| 4 (W2) | Origin | 写请求带外站 `Origin`、cookie 写请求缺 `Origin`、不同端口 `Origin` | 403；Bearer 无 `Origin` 放行 | 单测 | PASS：`tests/runtime-hardening.test.ts` 覆盖 cookie/Bearer 跨站、cookie 无 Origin、错端口；Bearer 无 Origin 200 |
| 5 (W2) | 正常流量 | 页面与外壳的请求 | 全部照常 | 单测 + 走查 | PASS：`tests/server.test.ts`、`tests/web-background.test.ts`、`tests/web-record.test.ts` 及冷启动探针；页面 cookie 同源写请求在单测中验证 |
| 6 (W3) | 冷启动 | 强杀窗口后重新启动 | 不残留旧守护进程，新代码生效 | 走查 | PASS：隔离 home/user-data 的 Electron 冷启动探针 6/6；强杀主进程后旧服务退出且不再应答，重启拉起的 pid 不同且 `/api/ping` 200 |

## Verification commands
- `npx tsc -p tsconfig.json --noEmit && npx tsx --test tests/*.test.ts`
- 真实窗口冷启动走查（启动前先说明会在屏幕上看到什么；按 PID 结束自己启动的进程）

## Rollback
W1：桌面端不再传开关即可回到现在行为。W2：去掉 `handle` 里的两处校验。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 计划 | 2026-12-06 | 读 `src/server.ts:737-776`、`src/web.ts:140-262`、`desktop/main.js` 的服务启停；协调者先前关于「任何本机进程都能打接口」的说法已按代码更正 | 待第 4 批开工 |
| 实现 | 2026-12-17 | W1：`src/web.ts` 新增 `keepServing`/`removeWebRecord`/`existingBackground`，`--exit-with-parent` 直接在前台服务并监听 stdin；`src/cli.ts` 该开关下不自动退出；`desktop/app-main.js` 传开关且保持 stdin 管道。W2：`src/server.ts` 校验 Host 与写请求 Origin（cookie 必须同源，Bearer 无 Origin 放行）。验证：`tests/runtime-hardening.test.ts` 2/2、`tests/web-background.test.ts` + `web-record.test.ts` + `server.test.ts` 29/29、`tsc --noEmit` 0、`tsc -b desktop/renderer` 0；Electron 冷启动探针 6/6 | 待独立审查（reviewer + guard）后标 `[x]` |
| 审查 | 2026-12-17 | 独立 reviewer APPROVE_WITH_COMMENTS、guard 复核 PASS（P0/P1/P2 均已关闭）。审查发现并修复：`/api/shutdown` 使 `WebHub.close`/`Controller.close` 执行两次（两处加幂等；`tests/harness-polish.test.ts` 校验 SessionEnd 只触发一次）；`--exit-with-parent` 复用已有服务分支提前安装管道 close 处理器；`tests/runtime-hardening.test.ts` 补齐非法/缺失 Host、`Origin: null`、PUT/PATCH/DELETE 正反例 | 无阻塞项；残余：带副作用 GET 的跨源 Origin 属既有问题，另记后续 |
