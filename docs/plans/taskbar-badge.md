# 任务栏图标的状态点

- Status: done
- Plan date: 2026-12-26
- Risk: low

## Goal / Why

Nexon 在 Windows 任务栏上的按钮图标带一个状态点：有会话等你处理是橙色，有会话出错未看是错误色，有会话回复未看是绿色；前台后台都显示；打开那个会话即清除「未看」，「等你处理」回答后才消失。用户 2026-12-26 提出，并用结构化提问定下配色、清除规则、菜单不动、不加开关。

## Scope

- Must-have: W1–W3。
- Out of scope: 托盘图标与菜单；macOS Dock 与 Linux；定时/自动化任务结束；开关设置。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 把点画在托盘图标上 | 用户指的是任务栏按钮；托盘改动已全部回退 |
| 64 像素大画布交给系统缩放 | 点占比过大，用户当场否掉；改为 16 点原生画布 |
| 主进程自己轮询服务 | 页面已掌握会话状态，再开一条读取路径会让两个来源打架 |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | `desktop/taskbar-badge.js`：画点、报告归一化、窗口叠加图标接线；主进程 IPC 与 preload；打包白名单 | [x] |
| W2 | P0 | 页面账本 `lib/taskbar-badge.ts`：未看会话的结算、清除与计数；隐藏时保持概览刷新；六语言描述 | [x] |
| W3 | P1 | 验证：单元测试与真实窗口探针 | [x] |

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3 | 条目全 [x]，Test plan 全 PASS |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| 任务栏按钮的状态点 | added | `desktop/taskbar-badge.js`、`desktop/app-main.js`、`desktop/preload.js`、`electron-builder.yml` |
| 页面对未看会话的记账与推送 | added | `desktop/renderer/src/lib/taskbar-badge.ts`、`desktop/renderer/src/App.tsx`、`desktop/renderer/src/TitleBar.tsx`、`desktop/renderer/src/i18n.tsx` |
| 页面隐藏时的概览刷新 | modified | `desktop/renderer/src/App.tsx` |

## Test plan

| # | 用例 | 输入 / 操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 画点尺寸与颜色 | 渲染三种状态的 1 倍与 2 倍叠加图 | 16 点画布、半径 3.5；圆心为状态色，边缘同色渐隐，其余透明；Windows 10 布局靠右下 | `tests/taskbar-badge.test.ts` | PASS |
| 2 (W1) | 报告归一化 | 空报告、坏计数、多状态并存、超长描述 | 只留三个计数与一行描述；最紧急的状态胜出；坏报告等于清除 | `tests/taskbar-badge.test.ts` | PASS |
| 3 (W1) | 窗口接线 | 页面报告、同报告重发、清除、无窗口、非 Windows | 设置带描述的叠加图；同报告不重画；清除传 null；其余情况不报错 | `tests/taskbar-badge.test.ts` | PASS |
| 4 (W2) | 账本 | 会话由运行转结束、在看的会话、隐藏时结束、再次运行、打开后清除 | 未看会话按结束方式计数；在看的与打开过的清除；概览里待审批每个会话只计一次 | `tests/taskbar-badge.test.ts` | PASS |
| 5 (W3) | 真实窗口 | 隔离主目录启动；页面直接报告；窗口隐藏后发消息让回合结束；回到会话 | 主进程收到 16 点叠加图与描述；回合结束出点；回到会话清除；页面无异常 | `.devflow/tmp/harness-chain-gaps-probe.cjs` | PASS |

## Verification commands

- `npx tsx --test --test-timeout=120000 tests/taskbar-badge.test.ts tests/desktop-tray-close.test.ts tests/packaging.test.ts`
- `cd desktop/renderer && npx tsc -b --pretty false`
- `node .devflow/tmp/harness-chain-gaps-probe.cjs`

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| `tests/taskbar-badge.test.ts` | 验收测试 |
| `.devflow/tmp/harness-chain-gaps-probe.cjs` | 真实窗口验收探针 |

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| 定时/自动化任务结束也进状态点 | 它们已有自己的通知；账本按会话计，需要另立记法 | 用户提出时 |
| macOS Dock 与 Linux | 用户在 Windows；两平台的角标机制不同 | 需要支持这两平台时 |

## Rollback

三个内核无关的改动点各自独立；删除 `desktop/taskbar-badge.js` 时同步去掉白名单一行。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1 | 2026-12-26 | 独立审查通过。清除调用补齐描述参数，测试校验参数个数。真实窗口探针原样转发参数，在原生调用返回后记账。首轮直接向壳报告的模拟未读在页面刷新时消失，改用真实后台回合后 13/13 通过，含跨会话保留与打开目标会话清除。 | PASS |
