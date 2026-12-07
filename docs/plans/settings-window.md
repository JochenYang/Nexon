# 计划：设置窗口重做（对齐 FreeHand 的「侧栏页面 + 卡片行」结构）

分支：`feat/desktop-shell`
日期：2026-12-04
来源：用户要求「设置页面要大改，目前这样设计有局限性，应该像 freehand 那样设计」。
参考：`microsoft/FreeHand` 的 `docs/web-ui.md`（Settings 段）与 `src/freehand/web/app.js`（`TABS`、`SETTINGS_HEADS`、`openSettings`、`card()`）。

## Goal / Why
- 现在是 4 个 pill 标签（General / Model / Advanced / About）的小弹窗：页面一多就放不下，供应商、MCP、Skills、Hooks、数据与健康无处安放。
- FreeHand 的结构：**一个窗口 + 左侧页面栏**；每页有标题和一句说明；设置是**按卡片分组的行**（左名称、右控件）；小窗口用内容上方的分区选择器；已连模型默认打开 General，否则 Models。

## 决策
1. 结构照 FreeHand，内容与品牌是 Nexon 自己的（beUI 组件、Nexon 词汇，不使用 FreeHand 的图标/文案/配色）。
2. 页面清单（Nexon 现有能力能支撑的先做）：
   | 页面 | 内容 | 数据来源 |
   |---|---|---|
   | General | 进度更新、下一个问题、通知、语言 | `/api/settings` |
   | Appearance | 主题、显示思考 | `/api/settings` |
   | Shortcuts | 快捷键只读清单 | 静态 |
   | Models | 默认模型、推理强度、连接信息（端点 / 密钥环境变量名） | `/api/settings`、`/api/models` |
   | Context | 当前会话的上下文用量与窗口 | `state.context_*` |
   | Tools | MCP 服务器、Skills、Hooks（含未信任/被拦截状态与原因） | `/api/sessions/:id/mcp\|skills\|hooks` |
   | Data | 工作区（项目）清单 | `overview.projects` |
   | Nexon | 高级（数据目录/配置/会话路径）、关于（版本、更新） | `/api/settings`、bridge 更新（`/api/workbench/health` 已随「服务健康」面板删除） |
3. **Usage / Trash / 压缩设置**先不做页面：后端没有 `/api/stats`、`/api/gc`、压缩相关设置键；等后端补齐再加（派 `backend`，见下）。
4. 供应商管理页面在 `docs/plans/provider-management.md` 落地后并入 **Models**（同一页的「供应商」卡片）。
5. 文案放独立模块 `desktop/renderer/src/settings/strings.ts`（六语言），沿用 `panels/strings.ts` 的做法与测试（`tests/settings-strings.test.ts` 校验键齐全与非空）。
6. Escape 关闭；只有**展开着**的 listbox、打开的菜单或命令面板才抢 Escape（关闭后的下拉仍挂载，不能用「DOM 里有没有 `[role=option]`」判断）。控件保留 `data-testid` 钩子（`settings-page-<id>`、`model-input`、`language-select`、`effort-select`、`check-updates`、`provider-*`），下拉选项用 `data-listbox-id`（选项上报的 value）定位，巡检因此与界面语言无关。

## Work items
| # | 优先级 | 内容 | 归属 | 状态 |
|---|---|---|---|---|
| W1 | P0 | `desktop/renderer/src/settings/`：外壳（侧栏页面 + 窄窗口 Select + 页头标题/说明 + 关闭）、`Card`/`Row` 基元 | 主智能体（UI） | [x] 8 页侧栏 + 页头标题/说明 + 卡片行；窄窗口用 Select；Escape 关闭（只让**展开着**的 listbox、打开的菜单与命令面板抢键） |
| W2 | P0 | 页面：General、Appearance、Shortcuts、Models | 主智能体（UI） | [x] 模型输入沿用 Enter/失焦提交并保留 `data-testid=model-input`；推理强度同时写入默认与当前会话 |
| W3 | P1 | 页面：Context、Tools、Data、Nexon | 主智能体（UI） | [x] Tools 读 MCP/Skills/Hooks（含未信任拦截原因与来源）；Nexon 页含高级路径、关于（含 FreeHand MIT 署名）、更新检查、服务健康（后两项已于 2026-12-04 按用户要求移除：服务健康见 `desktop-chrome-and-parity.md` 的 W24，署名见同轮关于弹窗改动） |
| W4 | P0 | `settings/strings.ts` 六语言 + `use-settings-strings.ts` + `tests/settings-strings.test.ts` | 主智能体（UI） | [x] 5/5 通过（键集合、占位符、非空、回落） |
| W5 | P0 | 接线：`App.tsx` 用 `SettingsWindow` 替换 `SettingsDialog`；探针与巡检步骤改为页面栏（`settings-page-*`） | 主智能体（UI） | [x] 已接线并删除旧对话框与 `Field`/`Path`；探针点 `settings-page-models` 并在收尾关掉设置窗口；巡检按 `data-testid` / `data-listbox-id` 定位（与界面语言无关），`settingsPages` 逐页点开校验 |
| W6 | P2 | 后端补 `/api/stats`（用量）、`/api/gc`（回收站列表与清空）、压缩相关设置键，之后加 Usage / Trash / Context 设置行 | backend | [ ] |
| W7 | P0 | 验证：渲染层 tsc/lint/build、页面文件硬编码 0 命中、i18n 测试、巡检（设置页步骤） | 主智能体 | [x] 渲染层 tsc 0 / oxlint 0 / build OK；字符串测试 13/13；页面文件硬编码 0 命中（187 文件 / 122 命中全在 `index.css` 与 beUI 组件）；功能巡检 **31/31** |

## 契约
- 页面 id（2026-12-07 与实现对齐）：`general | appearance | shortcuts | terminal | models | memory | tools | extensions | data`，另有供应商页 `providers`（它是一块自己的工作区，铺满面板并在内部滚动）。
  计划里的 `context` 与 `nexon` 两页没有落地：上下文用量在会话页的计量条里，版本与更新在 General 的「更新」卡片、关于弹窗里，高级路径在 Data 页。
- `extensions` 页在 2026-12-07 随 MCP 与插件一批加入（`docs/plans/mcp-and-plugins.md`）。
- 导航按钮：`data-testid="settings-page-<id>"`，当前页 `aria-current="page"`。
- 每页：`<h2>` 标题 + 一句说明；内容是若干 `Card`，`Card` 内是 `Row`（左：名称 + 可选说明；右：控件）。
- 所有文案走 `useSettingsStrings().t`；页面文件不允许硬编码颜色/尺寸（Tailwind 语义类 + 设计令牌）。

## Ruled out
| 项 | 原因 |
|---|---|
| 快捷键自定义绑定 | FreeHand 支持，Nexon 内核没有绑定表；先只读展示 |
| 在设置里编辑 MCP/Skills/Hooks | 写配置文件属于信任边界与文件格式问题；先只读展示并指向配置文件 |
| 直接复制 FreeHand 的样式与文案 | 品牌独立（见项目记忆），只借结构 |

## Test plan
| # | 用例 | 预期 | 验证方式 |
|---|---|---|---|
| 1 | 六语言键齐全 | 每个语言与英文键集合一致、无空值、占位符一致 | `tests/settings-strings.test.ts` |
| 2 | 页面栏 | 8 个页面可切换；当前页有 `aria-current` | 巡检 `settingsPages` |
| 3 | Models 页保存 | 输入模型名后 Enter/失焦落盘（沿用本轮三阶段验证） | 探针 `chrome.model` |
| 4 | Escape | 关闭设置；select 展开时不关 | 巡检 `updates.closed` |
| 5 | 视觉 | 页面文件硬编码 0 命中；截图核对 | `audit_hardcoded.py` + 截图 |

## Verification commands
- `cd desktop/renderer && npx tsc -b --force && npm run lint && npm run build`
- `npx tsx --test tests/settings-strings.test.ts tests/i18n.test.ts tests/panel-strings.test.ts`
- `python <design-system-engineer>/scripts/audit_hardcoded.py desktop/renderer/src`
- `NEXON_BIN=…/mock-service.mjs NEXON_DESKTOP_MOCK=1 NEXON_DESKTOP_SHOW=1 NEXON_DESKTOP_PROBE=1 NEXON_DESKTOP_TOUR=1 node desktop/scripts/smoke.js`

## Deferred
| 项 | 为什么本轮不做 |
|---|---|
| Usage / Trash 页面 | 需要后端 `/api/stats`、`/api/gc`（W6） |
| 压缩设置 | 设置接口白名单里没有压缩键（W6） |
| 设置项搜索 | 页面数到 8 个，暂不需要 |

## Rollback
- 界面：把 `App.tsx` 的 `SettingsWindow` 换回 `SettingsDialog`（保留旧组件一个提交周期），并删除 `settings/` 目录与对应测试。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 实现 | 2026-12-04 | 8 页 + 卡片行 + 六语言；`tests/settings-strings.test.ts` 5/5 | 完成 |
| 巡检首跑 | 2026-12-04 | 31 步 / 23 通过；失败集中在按英文文案找控件的步骤 | 巡检脚本依赖英文文案，而界面跟随系统语言（中文）→ 改为按 `data-testid` / `data-listbox-id` 定位 |
| 缺陷修复 | 2026-12-04 | 复跑暴露两个真缺陷：① Escape 守卫用 `document.querySelector('[role="option"]')`，而关闭后的下拉仍挂载选项 → 守卫永远命中，**Escape 从重做起就没生效**；② `SelectTrigger` 只收 `className`/`children`，把 `aria-label` 与 `data-testid` 丢掉（设置页每个下拉因此没有可访问名称），`DropdownMenuItem` 同样丢 `data-testid`——TS 不检查带连字符的 JSX 属性，所以类型检查一直是绿的 | 三处均已修：守卫只看 `aria-hidden !== "true"` 的 listbox + 打开的菜单/命令面板；两个组件显式转发这些属性 |
| 复验 | 2026-12-04 | 渲染层 tsc 0 / oxlint 0 / build OK；字符串测试 13/13；`audit_hardcoded.py` 页面文件 0 命中；功能巡检 **31/31**（`language` 双向切换并落盘、`settingsPages` 逐页、`providers` 16 项断言、`updates.closed`、`chrome.model.closedAfter`）；普通冒烟 exit 0 且无 `web --daemon` 残留 | 通过 |
