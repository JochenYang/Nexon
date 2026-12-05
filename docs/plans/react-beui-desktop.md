# React + beUI 桌面端、六语言与权限模式

- Status: done
- Plan date: 2026-12-04
- Risk: medium

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why
用 React + beUI 重写 Nexon 桌面端并直接替换旧页面；设置支持六种语言且默认跟随系统；composer 提供四种权限模式，默认“变更前确认”。成功标准：聊天主路径与旧页面等价，语言与模式行为可测试。

## Scope
- Must-have: React/Vite/Tailwind/beUI 页面；聊天主路径；六语言；四模式；独立品牌配色。
- Out of scope: MCP、rewind、Git 写操作、PTY、打包签名。

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 保留旧页面并行 | 双份维护，用户确认直接替换 |
| Web Components 版 beUI | beUI 是 React 源码组件 |
| 沿用 FreeHand 渐变 | 品牌需独立 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | renderer 脚手架（Vite/React/Tailwind/shadcn/beUI chat-app），构建产物由 `nexon web` 托管 | [x] |
| W2 | P0 | 主题令牌（暖白纸/墨色/荧光笔黄）与独立品牌资产（logo、splash、favicon、图标） | [x] |
| W3 | P0 | API 客户端与 SSE hook（state、sessions、events、settings、workbench） | [x] |
| W4 | P0 | 应用外壳：会话侧栏、消息流、composer（模型选择）、设置对话框 | [x] |
| W5 | P0 | 工作台面板：文件、Git（只读）、终端、上下文、变更 | [x] |
| W6 | P0 | 六语言资源与 LocaleProvider（应用 + beUI 命名空间） | [x] |
| W7 | P0 | 语言设置项、默认跟随系统、持久化 | [x] |
| W8 | P0 | 后端策略引擎：命令分类、workdir 边界、模式状态 | [x] |
| W9 | P0 | 审批流：approval_request 事件、/approve 接口、挂起/恢复 | [x] |
| W10 | P0 | composer 模式选择器与审批卡（beUI ToolApproval） | [x] |
| W11 | P0 | 模式与语言测试、端到端冒烟、Gate 证据 | [x] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1–W5 | 聊天主路径 E2E 通过；构建与既有测试通过 |
| 2 | W6–W7 | 六语言切换与系统默认通过；资源完整性测试通过 |
| 3 | W8–W11 | 四模式用例全部 PASS；默认 confirm |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 桌面页面由 React 应用提供 | modified | `src/server.ts`（webDir）、`desktop/renderer/` |
| 会话发送/流式/工具卡/停止 | modified | `desktop/renderer/src/` |
| 语言设置 | added | `src/session.ts`、`desktop/renderer/src/i18n/` |
| composer 模式 | added | `src/controller.ts`、`src/policy.ts`、`desktop/renderer/src/` |
| 命令执行前策略检查 | modified | `src/agent.ts`、`src/controller.ts` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 构建与既有测试 | `npm run build` + 单元/服务测试 | 退出码 0，51/51 | 命令 | PASS |
| 2 (W1–W5) | 新 UI 完整对话 | mock 模型：建会话→发送→工具卡→结束→刷新 | 页面渲染回复与工具卡，历史恢复 | `npm run desktop:smoke`（mock） | PASS |
| 3 (W6–W7) | 语言资源完整性 | 加载六个 locale | key 集合一致，无缺失 | 单元测试 | PASS |
| 4 (W6–W7) | 切换语言 | 设置改为 zh-CN | 全部 chrome 文案变化，`html lang` 更新 | 桌面冒烟 + DOM 断言 | PASS |
| 5 (W6–W7) | 默认跟随系统 | 无语言设置，`navigator.language=ja` | 界面为日文 | 单元测试（locale 解析） | PASS |
| 6 (W8–W10) | plan 模式 | 发送会写文件的命令 | 命令被拦截，文件未创建，提示可读 | 服务测试 | PASS |
| 7 (W8–W10) | confirm 模式 | 发送写文件命令 | 产生 approval_request，未执行；批准后执行 | 服务测试 | PASS |
| 8 (W8–W10) | confirm 拒绝 | 拒绝审批 | 工具结果为 denied，命令未运行 | 服务测试 | PASS |
| 9 (W8–W10) | autonomous | workdir 内写文件 | 直接执行 | 服务测试 | PASS |
| 10 (W8–W10) | full | workdir 外写文件 | 直接执行 | 服务测试 | PASS |
| 11 (W8–W10) | 审批挂起时中断 | 等待审批时 interrupt | turn_end interrupted，命令不执行 | 服务测试 | PASS |
| 12 (W6) | 未知 locale 回退 | locale=xx | 回退英文 | 单元测试 | PASS |

## Verification commands
- `npm run build`
- `npx tsx --test tests/*.test.ts`（排除 integration）
- `npm run desktop:smoke`
- `node desktop/scripts/smoke.js`（设置 `NEXON_DESKTOP_MOCK=1`）

## Deferred
| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| MCP | 独立协议与权限面，需单独设计 | 下一计划 |
| 撤销/rewind | 依赖 git 快照与回滚语义 | 下一计划 |
| Git 写操作/PTY | 需 node-pty 与交互确认设计 | 下一计划 |
| 打包签名 | 需证书与发布流程 | 发布前 |

## Rollback
- 旧页面已删除；回滚本批次需同时还原 `desktop/renderer/`、`src/server.ts` 的 `defaultWebDir()` 与 `desktop/main.js` 的冒烟检查（一次性 revert 本批次提交）。
- 后端模式字段缺省为 confirm，旧客户端不传 mode 时行为不变（除新增审批）。
- 语言设置缺省为 system，不写设置文件也能运行。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1 | 2026-12-04 | `npm run build` 退出码 0；`tsx --test`（不含 integration）60/60；桌面 mock 冒烟 `ready:true`，发送→流式→工具卡→结束→刷新恢复 | 实现完成，待独立审查 |
| 2 | 2026-12-04 | `tests/i18n.test.ts` 3/3（六语言 key 一致、系统语言解析、显式语言优先）；法语设置冒烟显示 “Nouvelle conversation”；无设置时跟随系统显示中文 | 实现完成，待独立审查 |
| 3 | 2026-12-04 | `tests/modes.test.ts` 6/6（plan 拦截、confirm 批准/拒绝、autonomous、full、审批中中断）；桌面 mock 变更冒烟出现审批卡，批准后文件生成 | 实现完成，待独立审查 |
| 4 | 2026-12-04 | 设置页四分区冒烟渲染；模型设置合并进会话配置；文件/健康/活动面板与项目切换；全量 62/62；`npm run build` 退出码 0 | 补齐实现，待第二轮审查 |
| 5 | 2026-12-04 | 第二、三轮审查的 P1 全部修复（`ls &rm`、sed e/w、`cd -P`、sort/uniq/xxd/$flag、`>&`、`--opt=`、`sort --out=`、`fd -xCMD`、`rg --pre=`、粘连路径、api_base 外发通道）；新增策略用例；全量 63/63；构建 0 | 第三轮代码审查 APPROVE_WITH_COMMENTS，无阻塞；安全侧剩余为已接受的同用户限制 |
