# 插件运行时演进草案

- Status: draft
- Date: 2026-12-25
- Related: [plugin-marketplace.md](plugin-marketplace.md), [../plugins.md](../plugins.md), [../architecture.md](../architecture.md)

## 背景与目标

Nexon 当前的插件系统是声明式打包层：一个插件目录通过 `plugin.json` 组织五种既有扩展面（`mcpServers`、`skills`、`commands`、`agents`、`hooks`）及纯展示元信息 `interface`。唯一的自定义代码执行入口是 `mcpServers`（外部 `stdio` 子进程或 `http` 服务）以及 `hooks`（shell 命令）。

这份草案定义从「声明式打包」演进到「受控插件运行时」的分阶段边界，使插件作者能够逐步获得注册工具、监听事件和提供交互界面的能力，同时保持现有权限门控、进程隔离、摘要校验与项目信任边界不变。

## 非目标

- 不在宿主 Node 主进程中直接 `import()` 任意第三方插件代码。
- 不向桌面主渲染进程注入未隔离的第三方 JS / CSS。
- 不绕过 `src/permission-gate.ts`、`approval-grants.json` 与项目信任检查（`.nexon/plugins` 默认受限）。
- 不破坏现有纯声明式插件与 `sha256-tree-v1:` 内容摘要校验。

## 当前边界（基线 L0）

| 维度 | 现状 |
|---|---|
| 扩展面 | `mcp`、`skills`、`commands`、`agents`、`hooks` |
| 工具扩展 | 仅通过外部 MCP Server（`stdio` / `http`） |
| 生命周期 | 仅 shell hooks（`SessionStart` / `PreToolUse` / `PostToolUse` / `TurnEnd`），`PreToolUse` 失败即阻塞 |
| UI 扩展 | 无（`ui` 字段会被拒绝） |
| 安全模型 | 安装预览 + 内容摘要绑定；`plugin` 工具本地安装默认禁用；项目插件未信任即阻断；`env`/`headers` 凭据脱敏 |

## 三阶段演进方案

### 阶段 1：零运行时增强——可执行的 MCP 插件模板

不新增宿主运行时能力，只降低用户创建「带工具的插件」的门槛：

1. 在内置 `plugin-creator` 技能与文档中增加标准模板：
   - Node ESM（`@modelcontextprotocol/sdk` 或极简 JSON-RPC stdio 实现）
   - Python（FastMCP / stdio）
2. 明确约定凭据引用（`$VAR`）、无硬编码密钥、依赖本地安装提示与最小权限说明。
3. 在插件预览（`previewPlugin`）与 `plugin` 工具中继续明文展示将会执行的 `command` / `args` / `url`，确保安装即显式授权。

### 阶段 2：轻量隔离插件运行时（Worker / 子进程 RPC）

为确实需要比 MCP 更紧耦合的事件与宿主只读能力的场景，引入可选能力位（暂定 `runtime` 或 `tools`）：

1. **进程隔离与生命周期**
   - 每个启用的运行时插件运行在独立的受限子进程（优先，便于强杀与内存限制）或 `worker_threads` 中，与主服务通过版本化 JSON-RPC 2.0（stdio 或 IPC channel）通信。
   - 宿主负责启动、健康探针、崩溃退避重启与卸载清理；单个插件崩溃不得影响会话循环或其他插件。
   - 超时与内存上限由宿主强制执行；默认仅用户级 `~/.nexon/plugins` 允许启动运行时，项目级插件需额外显式信任。

2. **窄 Host API（最小权限面）**
   - `tools.register({ name, description, inputSchema, risk })`：注册工具进入统一的 `permission-gate`；所有调用仍遵守当前权限模式（Plan / Confirm / Autonomous / Full access）、`tool_policy` 与审批卡。
   - `events.subscribe(events)`：只读订阅 `SessionStart` / `TurnStart` / `PreToolUse`（只读通知或显式守卫）/ `PostToolUse` / `TurnEnd`。
   - `config.get(key)`：仅读取插件自己命名空间下的声明式配置（密文与全局凭据永不暴露）。
   - `log(level, message)`：写入受限插件日志并自动经由密钥脱敏。

3. **Manifest 扩展与兼容性**
   - 在 `plugin.json` 中增加可选字段（示例，尚未实现）：
     ```json
     {
       "capabilities": ["runtime"],
       "runtime": {
         "entry": "dist/index.mjs",
         "engine": "node",
         "permissions": ["tools:register", "events:read"]
       }
     }
     ```
   - 旧版本宿主见到未知能力 `runtime` 时按既有规则显式阻断并给出缺失能力名称，不会静默降级运行一半。
   - `scripts/validate-plugin.mjs` 与 `schemas/plugin.schema.json` 同步校验 `runtime.entry` 相对路径、禁逃逸、禁符号链接。

### 阶段 3：受控 UI 扩展面

1. **轻量输出卡片（优先）**
   - 允许运行时工具返回结构化 Widget 描述，直接复用现有 `render_widget` 渲染管线与纸墨设计 Token。
2. **沙箱页面 / 面板（进阶）**
   - 若插件需要独立交互界面（如工具结果可视化或配置向导），复用 [../architecture.md](../architecture.md) 中 `src/preview-types.ts` 已建立的 `sandbox` iframe + 严格 CSP + `postMessage` 桥接协议。
   - 宿主仅提供窄数据通道（读写该插件自身状态、发起受审批确认的动作），不暴露主窗口 DOM、Cookie、服务 Token 或 `NEXON_HOME` 文件系统。

## 关键风险与待决问题

1. **与 MCP 的边界**：既然 MCP 已覆盖绝大多数外部工具与部分 UI App 协议，阶段 2 的 `runtime` 应仅解决「宿主事件订阅 / 零外部包管理器启动 / 统一日志与生命周期」等 MCP 覆盖不到的场景，避免制造第二套平行工具生态。
2. **依赖与打包**：若允许插件自带 `node_modules`，需评估 `PLUGIN_LIMITS.maxFiles`（当前 5,000）与 `maxTotalBytes`（当前 50 MiB）是否需要调整或改为强制单文件 bundle。
3. **跨平台权限**：Windows / macOS / Linux 下子进程资源限制（内存/CPU）与孤儿进程清理策略需在进入实现前确定。
4. **市场审核与升级**：运行时插件更新仍须走完整预览 + `sha256-tree-v1:` 摘要比对，且权限集扩大（`runtime.permissions` 新增项）时必须在更新弹窗中显式高亮差异并重新确认。

## 验证计划（未来实现阶段）

- 协议与边界测试：非法 `entry` 路径、未知权限、超限输出、崩溃重启与卸载回收。
- 安全测试：运行时工具经过 `permission-gate`、密文环境变量不泄露、项目级未信任插件绝不启动进程。
- 回归测试：确保现有声明式插件、MCP、市场预览与 `sha256-tree-v1:` 测试全部保持绿灯。
