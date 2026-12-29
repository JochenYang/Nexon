# AGENTS.md

## 项目概述

- 一句话：Nexon 是一个 TypeScript 的 agent harness，外加一层 Electron 桌面壳与本地面板；内核是成熟完整的运行时，把策略交给模型。
- 技术栈与运行时：TypeScript 5.7 / ESM（内核）；Node ≥ 20；Electron 39.8.10；桌面页面 React 19 + Tailwind v4 + beUI（Vite）。
- 主要入口：内核 `src/cli.ts`、本地服务 `src/server.ts` + `src/web.ts`、桌面主进程 `desktop/main.js`、页面 `desktop/renderer/src/App.tsx`。

## 构建与运行

```bash
npm run setup          # 安装根目录与渲染层依赖
npm run build          # build:core + build:renderer
npm run build:core     # tsc -> dist/，并复制 computer helper
npm run build:renderer # vite 构建页面 -> desktop/renderer/dist
npm run start          # tsx src/cli.ts（CLI/TUI）
npm run web            # 本地 web 服务（--no-open）
npm run desktop        # Electron 窗口（读 tests/ 外的 dist 与 renderer dist）
npm run desktop:smoke  # 无头冒烟：加载页面并打印一行 JSON
npm run lint:rules     # 结构规则（AST）检查；--list / --only 见 docs/development.md
npm run pack:dir       # 未打包目录版 -> release/win-unpacked
npm run dist:win       # NSIS + zip（另有 dist:mac / dist:linux）
npm run rebuild:electron
```

## 测试

```bash
npm test                  # 全部测试（含真实模型 integration，需已配置模型端点）
npm run test:unit         # 内核单元测试，无网络
npm run test:server       # 页面 HTTP/SSE 路径，脚本化模型
npm run test:integration  # 真实模型集成
npx tsx --test tests/<name>.test.ts   # 单个测试文件
node scripts/release-check.cjs release/win-unpacked   # 打包产物自检
```

提交前必须通过：改动相关的定向测试 + `npm run build:core`（改 `src/`）与 `npm run build:renderer`（改渲染层）。内核全量测试只由主会话执行；子任务只跑定向测试与 `tsc`。

反复出现或会阻断发版/构建/打包的问题，修完后必须补一条确定性测试（例如发版链路的 `tests/release-pipeline.test.ts`），不要只写进文档或依赖记忆；被修过的行为要在去掉修复时按预期失败。

## 目录结构

- 入口：`src/cli.ts`、`src/server.ts`、`desktop/main.js`
- 业务逻辑：`src/`（agent、tools、providers、session、policy、teams、scheduler 等）
- 界面：`desktop/renderer/src/`（页面、面板、设置页、beUI 组件）
- 文档：`docs/`（索引见 `docs/README.md`）、`design.md`（视觉规范）、`README.md`
- 脚本：`scripts/`
- 测试：`tests/`

## 代码风格

- TypeScript 严格类型；避免 `any`（边界明确除外）；外部输入、请求、环境变量做运行时校验。
- 内核文件用 ESM，桌面壳（`desktop/*.js`）用 CommonJS（`desktop/package.json` 标 `type: commonjs`）。
- 注释解释设计意图、约束与非显然例外，不复述代码；沿用现有中英文语风。
- 界面只用 beUI 组件与 `design.md` 定义的语义 Token；不新增原生控件或原生 title 提示。
- 不在代码、注释、文案、测试或计划文档里写参考项目的名称或「参考/调研/逆向」措辞。
- 禁止用 sed / perl / heredoc / 内联 python / node -e 改写文件；用编辑工具。

## 工作流与红线

- 分支：`main` 为发布基线，开发在 `feat/desktop-shell`。
- 提交：`<type>(<scope>): <subject>`（英文祈使、小写、≤50 字符）；body 每条一行 `-`；最后一行必须是 `Verified: <验证结论>`。
- 未经用户当次授权，不执行 commit / push / tag / merge / 历史重写。
- 改 `src/` 后必须 `npm run build:core`，改渲染层后 `npm run build:renderer`；桌面应用重启后才会加载新构建。
- 发版见 [docs/development.md](docs/development.md#how-to-ship-a-release)：`npm run version:bump -- <version>` 改三处版本，补 `CHANGELOG.md` 双语条目，推送 `v<version>` tag。
- 密钥、令牌、Cookie 不写入代码、日志、文档或测试；必需密钥缺失时安全失败。
- 新增桌面壳模块必须同步 `electron-builder.yml` 的 `files` 白名单。
- 不新增运行时依赖，除非用户明确同意。
- 危险操作（删除、批量改写、发版）先确认。

## 必读文档

| 事实类别 | 入口 | 层级 |
|---|---|---|
| 项目简介 | [README.md](README.md) | 直达 |
| 文档总索引 | [docs/README.md](docs/README.md) | 一级索引 |
| 架构与运行时事实 | [docs/architecture.md](docs/architecture.md) | 直达 |
| 开发、测试、打包与发布 | [docs/development.md](docs/development.md) | 直达 |
| UI 规范与设计系统 | [design.md](design.md) | 直达 |
| 插件与扩展格式 | [docs/plugins.md](docs/plugins.md) | 直达 |
| 任务与计划索引 | [docs/plans/README.md](docs/plans/README.md) | 二级索引 |
| 工作记录（非规范） | `.devflow/` | 历史，只追加 |

## 文档更新规则

- 本文档只做入口与路由，不重复专题细节。
- 一个事实只写一处：架构/运行时事实在 `docs/architecture.md`，命令与流程在 `docs/development.md`，视觉规范在 `design.md`，计划状态在 `docs/plans/`。
- 行为、命令、模块边界变化必须同步更新对应文档与阅读表；工作记录只留在 `.devflow/` 与计划的验证记录里。
