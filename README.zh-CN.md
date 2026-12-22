<p align="center">
  <img src="desktop/build/nexon-logo.svg" width="320" alt="Nexon" />
</p>

<p align="center">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-23262d?style=flat-square" />
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A520-23262d?style=flat-square" />
  <img alt="Electron" src="https://img.shields.io/badge/electron-39.8.10-23262d?style=flat-square" />
  <img alt="TypeScript" src="https://img.shields.io/badge/typescript-5.7-23262d?style=flat-square" />
  <img alt="Platforms" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-23262d?style=flat-square" />
</p>

<p align="center">
  <a href="README.md">English</a> · <b>简体中文</b> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.fr.md">Français</a> · <a href="README.es.md">Español</a>
</p>

# Nexon

**自主执行，由你掌舵。**

Nexon 是与你并肩工作的个人智能体与桌面工作台。它在你的真实工作空间里理解意图、规划步骤并推进任务；不替模型设僵硬的套路，也不替你做关键的决定，让每一步思考、改动与边界都清晰可见、由你掌控。

它保留的是一段简短的描述性提示词和一份由模型自己管理的上下文；它增加的是键盘前的人用得上的工作台：按项目分组的会话、在输入框上选择的供应商与模型、在命令执行前拦住它的权限模式，以及每一轮改动的记录。

## 理念

主流 harness 内置策略规则、几十个工具、固定超时和自动压缩。对前沿模型来说，这些会变成笼子。Nexon 的规则是：

> 把判断还给模型，把想法落到实处，把决权留给你。

| 决策 | Nexon 的做法 |
|---|---|
| 怎么推进任务 | 纯描述性提示词，**不写规则** |
| 用什么工具 | 完成任务所需的工具：`bash`、`read`、`write`、`edit`、`grep`、`find`、`fetch`、`websearch`、`browser`、`code`、`plugin` 等内置工具，以及按需加载的技能、子智能体和 MCP |
| 命令跑多久 | 模型每次调用自己设 `timeout_s` |
| 上下文里留什么 | 模型自己编辑 `transcript.json`，harness 采纳它的修改 |
| 上下文太长时 | 供应商报错，然后做一次确定性压缩并重试 |

内核是成熟完整的运行时，而不是薄薄的包装：它提供完成真实任务所需的工具、上下文管理、权限边界与扩展点。Nexon 增加的是一个个模型自己做不到的能力：被停下、被告知请求为何被拒绝、读取项目的 `AGENTS.md`、把子任务交给一份全新的上下文，以及把工作流封装成插件。

## 你能得到什么

- **内核** — 一个 ReAct 循环、模型自管的 transcript、独立进程组里运行的真实 bash、终结只读空转的 stall guard，以及上下文溢出时的压缩。
- **桌面应用** — 围绕本地服务的 Electron 窗口：React + beUI 页面，自绘标题栏、会话侧栏、输入框浮层、终端、浏览器与右侧工具。
- **供应商** — Anthropic Messages、Chat Completions、Responses 三种协议合在一份配置里；密钥存在访问受限的独立文件；单模型测试；模型发现。
- **权限模式** — Plan、Confirm changes、Autonomous、Full access，审批以会话内卡片呈现，一次性与定时运行有目录信任门。
- **子智能体与 Agent Teams** — 独立上下文的一次性委派，以及共享 worktree 的持久 Lead/Worker 协作。
- **扩展** — skills、hooks、commands、MCP 服务器与插件可作为一个整体安装；见 [docs/plugins.md](docs/plugins.md)。
- **记忆、定时任务、SSH 与内置浏览器** — 跨会话记忆、定时运行、远程连接，以及由 `browser` 工具驱动、登录态持久的浏览器面板。

## 快速开始

```bash
npm run setup          # 安装根目录与渲染层依赖
npm run build          # 编译 TS -> dist/ 并构建页面 -> desktop/renderer/dist
npm run desktop        # 围绕 nexon web 的 Electron 窗口
npm run desktop:smoke  # 无头检查：加载页面并打印一行 JSON
```

应用会向 `nexon web --background` 请求本地服务：复用健康的守护进程或启动一个，退出时只停止它自己启动的那个。会话保存在 `~/.nexon`（`NEXON_HOME`），每个会话一个目录；同一批目录也能用 `nexon --session DIR --resume` 打开。

`NEXON_HOME` 必须位于能显式应用 Windows ACL 的卷上（NTFS 或 ReFS，不能用 FAT/exFAT 或忽略 `icacls` 的网络共享）：`web.json` 里带着服务令牌，无法限制到当前账户时 Nexon 会拒绝启动服务。

### CLI

```bash
nexon "create a file hello.txt containing hello" --session ./demo-session   # 一次性任务
nexon web --background                                                     # 页面服务
nexon stats [--json]        # 各项目的会话、轮次、token 与花费
nexon doctor [--network]    # 配置、密钥变量、git、磁盘、端点
nexon gc [--older-than N] [--apply]   # 默认 dry-run；--apply 才删除
nexon update [--offline]    # 只报告，不安装
nexon                       # 终端允许时进入交互式 TUI
```

桌面端从 `NEXON_HOME` 下的供应商配置读取端点与密钥。一次性 CLI 与 TUI 读取 JSON 配置（见 `--help`）；API key **从不**写进配置，而是从 `apiKeyEnv` 指定的环境变量读取。

```json
{
  "model": "auto/hy4flash-free",
  "apiBase": "https://cpa.geluman.cn/magpie/v1",
  "apiKeyEnv": "HERMES_MAGPIE_API_KEY",
  "workdir": "/tmp",
  "contextWindow": 983040,
  "maxTurns": 0,
  "pricing": { "input": 0, "output": 0 }
}
```

`maxTurns` 是单条消息模型循环的可选上限；`0`（默认）表示不设上限——长任务会一直跑到完成、停滞，或触到你设置的预算（`--max-turns N` 按次设置）。

### 测试

```bash
npm test                  # 全部测试，含真实模型 integration
npm run test:unit         # 内核单元测试，模拟供应商，不联网
npm run test:server       # 页面 HTTP/SSE 路径，脚本化模型
npm run test:integration  # 通过已配置端点跑真实模型
```

完整命令列表、测试覆盖说明与打包细节见 [docs/development.md](docs/development.md)。

### 打包

```bash
npm run pack:dir     # 未打包目录版 -> release/win-unpacked
npm run dist:win     # NSIS + zip（未设 CSC_LINK/CSC_KEY_PASSWORD 时不签名）
npm run dist:mac     # dmg + zip
npm run dist:linux   # AppImage + deb
```

自动更新通过 `electron-updater` 接入，只有在 `electron-builder.yml` 配置了 `publish` feed 时才会检查。详见 [docs/development.md](docs/development.md#release-workflow)。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/README.md](docs/README.md) | 文档索引与唯一来源清单 |
| [docs/architecture.md](docs/architecture.md) | 内核与桌面分层、权限模型、运行时行为、安全、打包约束 |
| [docs/development.md](docs/development.md) | 安装、构建、测试、打包、发布检查与工作流 |
| [docs/plugins.md](docs/plugins.md) | 插件清单与扩展点 |
| [design.md](design.md) | 视觉系统：Token、字阶、动效、组件、页面规范、QA 清单 |
| [docs/plans/README.md](docs/plans/README.md) | 任务计划状态索引 |
| [AGENTS.md](AGENTS.md) | 在本仓库工作的 agent 的入口与红线 |

## 安全

Nexon **没有沙箱**：bash 以你的权限运行。环境变量过滤默认把令牌挡在命令输出之外，但那只是卫生习惯，不是边界。不可信任务请放进容器或虚拟机运行。权限模式、目录信任门、凭据处理与 `.nexon/` 隔离机制见 [docs/architecture.md](docs/architecture.md#security)。

## 许可证

MIT — 见 [LICENSE](LICENSE)。第三方组件、图标与字体的署名在 [desktop/NOTICE.md](desktop/NOTICE.md)。
