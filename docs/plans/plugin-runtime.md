# 插件运行时演进草案

- Status: done（Phase 1–2 已实现并提交；Phase 3 评估项未开工，留在正文待办）
- Date: 2026-12-25
- Related: [plugin-marketplace.md](plugin-marketplace.md), [../plugins.md](../plugins.md), [../architecture.md](../architecture.md)

## Work items

### Phase 1 — 零运行时增强（可执行的 MCP 插件模板）
- [x] 提供零依赖 Node ESM stdio MCP 模板生成器（`src/plugin-templates.ts` → `buildMcpNodeTemplate`）与 Python FastMCP 模板生成器（`buildMcpPythonTemplate`）
- [x] 在内置 `plugin-creator` 技能（`src/builtin-skills.ts`）中补充 Node/Python 模板指引、`$VAR` 凭据规范与 `npmmirror`/PyPI 国内源说明
- [x] 在 `docs/plugins.md` 补充工具插件模板与国内源使用说明
- [x] 补确定性测试（`tests/plugin-runtime-phase1.test.ts`）：校验生成模板可经 `plugin` 工具完成 `validate`/`preview`/`install`，且 Node 模板能直接被真实 `McpRegistry` 连接并调用 `echo`

### Phase 2 — 子进程插件运行时（JSON-RPC 2.0）
- [x] 定义 `runtime` 能力位与 `runtime.entry` / `runtime.engine` / `runtime.permissions` / `runtime.config` / `runtime.timeoutMs` Manifest 校验（同步 `src/plugins.ts`、`schemas/plugin.schema.json`、`scripts/validate-plugin.mjs`）
- [x] 实现受限子进程宿主桥接 `PluginRuntimeHost`（`src/plugin-runtime.ts`，行分隔 JSON-RPC 2.0）：生命周期、健康探针、崩溃退避、超时/行大小/stderr 截断与 `SIGTERM`/`SIGKILL` 卸载清理
- [x] 严格环境变量白名单（只继承 `PATH` / 临时目录 / locale 等启动所需变量，宿主凭据、`NEXON_HOME`、`NODE_OPTIONS` 一律不继承）、启动前 `insideRoot` + `lstat` 符号链接重检、日志与工具结果 `redactSecretsWithCount` 脱敏
- [x] 将 `tools.register`（`plugin__<plugin>__<tool>`，默认 `risk: "write"`）经 `decidePluginRuntimeTool` 接入 `resolveGateAction`（`src/permission-gate.ts`）；项目级插件（`.nexon/plugins`）在 `pluginContributions()` 中永不输出 `runtimePlugins`
- [x] 新增 `runtimePermissionDelta(prev, next)` 权限增量检测、`buildRuntimeNodeTemplate(name)` 模板、`plugin` 工具 `action: "scaffold"` 与 `tests/plugin-runtime.test.ts` 全套边界/安全测试
- [x] 加固运行时边界：字节受限流式行读取器（无换行超 1 MiB 立即强杀）、`decidePluginRuntimeTool` 默认 `trustDeclaredRead: false` 防工具谎报 `read` 越权、自动崩溃退避重启调度器（`autoRestart: true`，`close()` 时取消定时器）
- [x] 完成 `server.ts` / `controller.ts` 运行时自动挂载（`setPluginRuntime` + `syncForeignTools` + `gate` fail-closed 接入）与预览弹窗权限增量（`runtimePermissionDelta`）高亮展示
- [x] 新增可选 `NEXON_GIT_PROXY` 环境变量覆盖（仅 `https://`，仅重写 `https://github.com/`，默认关闭以免隐式引入中间人代理风险）

### Phase 3 — 受控 UI 扩展面
- [ ] 评估工具返回结构化 Widget 描述并复用 `render_widget`
- [ ] 评估复用 `src/preview-types.ts` 沙箱 iframe + 严格 CSP 承载交互式插件视图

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

### 阶段 2：子进程插件运行时（JSON-RPC 2.0）

为确实需要比 MCP 更紧耦合的事件与宿主只读能力的场景，引入可选能力位（暂定 `runtime` 或 `tools`）：

1. **进程隔离与生命周期**
   - 每个启用的运行时插件运行在独立的 Node 子进程中（本阶段只做生命周期与 API 边界，不是 OS 沙箱），与主服务通过版本化 JSON-RPC 2.0（stdio）通信。
   - 宿主负责启动、健康探针（`health()`）、崩溃退避重启与卸载清理；单个插件崩溃不得影响会话循环或其他插件。退避预算仅在进程稳定运行 30 秒后重置，启动失败也走同一退避。
   - 超时由宿主强制执行（启动初始化与单次调用均超时并终止卡死的子进程），子进程以 `--max-old-space-size` 限制堆上限；默认仅用户级 `~/.nexon/plugins` 允许启动运行时，项目级插件永不启动。

2. **窄 Host API（最小权限面）**
   - `tools.register({ name, description, inputSchema, risk })`：注册工具进入统一的 `permission-gate`；所有调用仍遵守当前权限模式（Plan / Confirm / Autonomous / Full access）、`tool_policy` 与审批卡。
   - `events.subscribe(events)`：只读订阅 `SessionStart` / `TurnStart` / `PreToolUse`（只读通知）/ `PostToolUse` / `TurnEnd`，由 controller 生命周期处调用 `emitEvent` 投递。
   - `config.get(key)`：仅读取插件自己命名空间下的声明式配置（密文与全局凭据永不暴露）；`config:read` 未授予时初始化也不下发配置。
   - `log(level, message)`：写入受限插件日志并自动经由密钥脱敏。

3. **Manifest 扩展与兼容性**
   - 在 `plugin.json` 中增加可选字段：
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
   - 旧版本宿主见到未知能力 `runtime` 时按既有规则显式阻断并给出缺失能力名称，不会静默降级运行一半；声明了 `runtime` 但 `capabilities` 未包含 `runtime` 会被拒绝。
   - `scripts/validate-plugin.mjs` 与 `schemas/plugin.schema.json` 同步校验 `runtime.entry` 相对路径、禁逃逸；符号链接与不可读 entry 在加载时把插件标为 blocked 并给出原因。

### 阶段 3：受控 UI 扩展面

1. **轻量输出卡片（优先）**
   - 允许运行时工具返回结构化 Widget 描述，直接复用现有 `render_widget` 渲染管线与纸墨设计 Token。
2. **沙箱页面 / 面板（进阶）**
   - 若插件需要独立交互界面（如工具结果可视化或配置向导），复用 [../architecture.md](../architecture.md) 中 `src/preview-types.ts` 已建立的 `sandbox` iframe + 严格 CSP + `postMessage` 桥接协议。
   - 宿主仅提供窄数据通道（读写该插件自身状态、发起受审批确认的动作），不暴露主窗口 DOM、Cookie、服务 Token 或 `NEXON_HOME` 文件系统。

## 关键风险与待决问题

1. **与 MCP 的边界**：既然 MCP 已覆盖绝大多数外部工具与部分 UI App 协议，阶段 2 的 `runtime` 应仅解决「宿主事件订阅 / 零外部包管理器启动 / 统一日志与生命周期」等 MCP 覆盖不到的场景，避免制造第二套平行工具生态。
2. **依赖与打包**：若允许插件自带 `node_modules`，需评估 `PLUGIN_LIMITS.maxFiles`（当前 5,000）与 `maxTotalBytes`（当前 50 MiB）是否需要调整或改为强制单文件 bundle。
3. **跨平台权限**：Windows / macOS / Linux 下子进程资源限制（CPU/内存硬上限）与孤儿进程清理（孙进程、Job Object / 进程组）尚未实现；当前只有 `--max-old-space-size` 堆上限与直接子进程的 SIGTERM/SIGKILL，进入下一阶段前需要确定。
4. **市场审核与升级**：运行时插件更新仍须走完整预览 + `sha256-tree-v1:` 摘要比对，且权限集扩大（`runtime.permissions` 新增项）时必须在更新弹窗中显式高亮差异并重新确认；`runtime.entry` 新增或变更同样需要提示。

## 验证计划

- 阶段 1：`npx tsx --test tests/plugin-runtime-phase1.test.ts tests/plugin-creator.test.ts tests/mcp.test.ts` 与 `npm run build:core`。
- 阶段 2 协议与边界测试：非法 `entry` 路径、未知权限、超限输出、崩溃重启与卸载回收。
- 阶段 2 安全测试：运行时工具经过 `permission-gate`、环境变量白名单不泄露宿主变量、项目级未信任插件绝不启动进程。
- 回归测试：确保现有声明式插件、MCP、市场预览与 `sha256-tree-v1:` 测试全部保持绿灯。

## Phase log

- 2026-12-25（阶段 1 启动并落地模板基线）：新增 `src/plugin-templates.ts`（零依赖 Node ESM stdio MCP 与 Python FastMCP 模板）、更新 `plugin-creator` 内置技能与 `docs/plugins.md`，状态转为 `active`；阶段 2 尚未开工。
- 2026-12-25（阶段 2 收尾完成，待独立审查）：完成流式 1 MiB 字节上限读取器、默认 fail-closed 风险下限（`trustDeclaredRead: false`）、自动退避重启、`server.ts` / `controller.ts` 运行时挂载、`marketplacePreviewRoute` 权限增量返回与前端弹窗高亮、`plugin` 工具 `action: "scaffold"`，以及可选 opt-in `NEXON_GIT_PROXY`（默认关闭）。未提交，等待独立 Agent 审查。
- 2026-12-25（独立审查后修复）：模板 MCP 服务器以插件目录为默认 cwd，真实 `readMcpConfig` 路径可连接；退避预算改为稳定运行 30 秒后才重置，启动超时进入同一退避；环境变量改为白名单；预览展示 `runtime.entry` 与新增运行时提示；`config:read` 未授予不下发配置；工具结果/描述脱敏、schema 大小与深度上限、限定名冲突拒绝；`validate-plugin.mjs` 去除误入 `validateInterface` 的重复块；schema 补齐 `runtime.config` 约束与能力一致性；`startMcpInner` 错误分支也重载运行时；`events:read` 在 controller 生命周期接线。
