# 供应商管理页铺满右侧面板，模型编辑后只留已保存的标记

- Status: in-review
- Plan date: 2026-12-06
- Risk: low

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目。`[~]` 表示已改未审，`[x]` 表示已验证并通过审查。

## Goal / Why
用户 2026-12-06 反馈：供应商管理被写死了宽高（设置页所有页面限制在 768px 居中、整页滚动，供应商页内又是固定两栏），很多状态展示被折叠；并要求模型编辑后行上只显示当前已保存的状态。用户的选择：宽度和高度都铺满右侧面板；编辑保存后清掉测试结果，只留已保存的标记。

## Scope
- Must-have: 供应商页铺满右侧面板的宽度与高度，详情在卡片内滚动（W1）；模型编辑保存后清掉该模型的测试结果（W2）；上一轮审查里几条便宜的意见（W3）
- Out of scope: 供应商页顶部结构；模型行的字段与弹窗（上一批已完成）

## Ruled out
| 方案 | 为什么排除 |
|---|---|
| 只铺满宽度，高度随内容 | 用户选了宽度和高度都铺满 |
| 保留居中卡片、只放宽最大宽度 | 同上 |
| 测试结果保留到下一次测试 | 用户选了编辑保存后清掉 |
| 弹窗里不预填目录值 | 用户选的是行上只留已保存标记；弹窗预填不变 |

## Work items
| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 供应商页占满右侧面板：去掉 768px 限制，卡片填满剩余高度，左侧列表固定一栏，右侧详情自己滚动；窄窗口回退为整页滚动 | [~] |
| W2 | P0 | 模型编辑保存后清掉该模型的测试结果，行上只留已保存的标记 | [~] |
| W3 | P1 | 上一轮审查的便宜意见：目录失败日志去控制字符、重试后复位技能加载、确认弹窗文案改为「现有密钥」 | [~] |

## Phases
| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1, W2, W3 | 条目全 [x]，渲染层检查通过，真实窗口走查通过，一轮独立审查 |

## Affected behaviors
| 行为 | 类型 | 位置 |
|---|---|---|
| 供应商页被限制在 768px 居中、整页滚动 | modified | `desktop/renderer/src/settings/index.tsx`、`settings/shared.tsx`、`settings/pages/providers.tsx`、`settings/provider-view.tsx` |
| 模型编辑保存后仍显示旧的测试结果 | modified | `desktop/renderer/src/settings/provider-view.tsx` |
| 目录下载失败的日志可带控制字符 | modified | `src/providers/model-catalog.ts` |
| 重试成功后 `/` 面板不再加载技能 | modified | `desktop/renderer/src/App.tsx` |
| 确认弹窗写「已保存的密钥」 | modified | `desktop/renderer/src/settings/strings.ts` |

## Test plan
| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|---------|------|----------|------|
| 1 (W1) | 铺满 | 打开供应商页，量面板、卡片、左右两栏的盒与滚动 | 卡片与面板同宽；页面不滚动；详情在卡片内滚动；左栏 224px | 真实窗口测量 | 通过：1016 / 1056；745/745；1056/467；224 |
| 2 (W1) | 窄窗口 | 把窗口设为 640px 宽 | 回退为整页滚动，详情不单独滚动 | 真实窗口测量 | 通过 |
| 3 (W2) | 清测试结果 | 测试一个模型，编辑并保存 | 结果行消失 | 真实应用走查 | 通过 |
| 4 | 回归 | 上一批的 31 项断言与连续删除两个模型 | 全部仍通过 | 真实窗口走查 | 通过 |
| 5 (W3) | 目录测试 | `tests/model-catalog.test.ts` | 14 条通过 | 自动测试 | 通过 |

## Verification commands
- `cd desktop/renderer && npx tsc -b --pretty false && npx oxlint && cd ../.. && npm run build`
- `npx tsc -p tsconfig.json --noEmit && npx tsx --test tests/*.test.ts`
- 状态探针：`NEXON_DESKTOP_STATES=1 NEXON_DESKTOP_MOCK=1 NEXON_DESKTOP_SHOW=1 NEXON_BIN=…/mock-service.mjs NEXON_HOME=<仓库外临时目录> node desktop/scripts/smoke.js`

## Rollback
全部是页面与服务端的小改动，可逐项还原；没有数据结构变化。

## Phase log
| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
| 1 | 2026-12-06 | 真实窗口测量 7 项断言；回归 31 项；全量测试 543 条 0 败；状态探针 13 步 | 实现完成，审查中 |
| 1 | 2026-12-06 | 修正探针里结果行的定位后复跑：真实窗口走查 10 项全过；全量测试 547 条 0 败；状态探针 13 步 | 实现完成，审查并入批次 C/D 的第 1 轮 |
