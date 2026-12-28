# Chrome / Edge 扩展桥接（默认不安装）

- Status: done（2026-12-18）
范围：在 Nexon 桌面端增加可选的 Chrome / Edge 扩展桥接；默认不安装扩展，保持内置浏览器行为不变。

## 目标

1. 设置 → 浏览器控制中列出本机 Chrome / Edge 的安装与连接状态；用户点击安装后才把扩展复制到 Nexon 用户目录并打开安装引导。
2. 扩展通过本机回环通道与 Nexon 桌面端桥接；模型仍调用同一个 `browser` 工具，通过可选 `target` 选择 `builtin`、`chrome`、`edge` 或 `auto`。
3. 外部浏览器使用用户自己的 Chrome / Edge 配置与登录态；不读取或解密浏览器的 Cookie 数据库。
4. 扩展只操作用户由 Nexon 打开或通过扩展弹窗主动分享的标签页。
5. 安装、连接、修复、卸载和状态反馈都在浏览器控制设置页完成；默认不写注册表、不复制文件、不启动浏览器。

## 非目标

- 不替换或移除内置浏览器；内置浏览器仍是默认目标之一。
- 不读取浏览器的密码、Cookie 数据库、历史、书签或本地存储。
- 不提供外网可访问的端口；桥接只监听 `127.0.0.1`。
- 不在第一版引入浏览器商店上架流程；商店安装作为后续正式发布方式。

## 结构

```mermaid
flowchart LR
  Model["模型 browser 工具"] --> Service["Nexon 本地服务"]
  Service --> Bridge["桌面端 BrowserBridge"]
  Bridge --> Builtin["内置浏览器 webview"]
  Bridge --> ExtServer["扩展桥接通道（127.0.0.1）"]
  ExtServer <--> Ext["Chrome / Edge 扩展"]
  Ext <--> Tabs["用户浏览器标签页"]
  Settings["设置 → 浏览器控制"] <--> ExtServer
```

### 桌面端

- `desktop/extension/`：Manifest V3 扩展源码与图标（图标使用 Nexon 自己的品牌资源）。
- `desktop/browser-extension.js`：扩展安装目录、浏览器检测、桥接服务、命令队列、状态查询。
- `desktop/app-main.js`：启动扩展桥接服务，并把 IPC 挂到现有受信任窗口。
- `desktop/preload.js`：暴露扩展状态、安装、卸载、复制路径、打开扩展管理页等 IPC。
- `desktop/renderer/src/settings/pages/browser.tsx`：浏览器控制设置页新增「外部浏览器扩展」卡片。

### 扩展

- `manifest.json`：固定 `key` 保持稳定扩展 ID；权限 `tabs`、`scripting`、`storage`、`activeTab` 与 `<all_urls>` 页面访问。
- `background.js`：Service Worker，负责并行探测桌面端桥接端口、注册会话、建立 WebSocket 长连接、接收并执行命令、调用 `chrome.tabs` / `chrome.scripting` 并回传结果。
- `popup.html` / `popup.js`：显示连接状态、受控标签页，提供「使用当前标签页」「停止控制」「重新连接」。
- 图标：由 `desktop/build/icon.png` 缩放生成 16/32/48/128 尺寸。

### 本地桥接协议

- 扩展桥接服务独立监听 `127.0.0.1`，端口从固定范围探测（默认 47821–47960，测试可覆盖）。
- 校验扩展 ID：HTTP 握手必须带 `X-Nexon-Extension` 头，值等于固定扩展 ID；本地网页的跨域预检无法通过。
- `GET /api/extension/ping`：探测 Nexon 桥接是否在运行（返回 `app: "nexon", version: 1`，避免误连其他本机服务）。
- `POST /api/extension/hello`：扩展报告浏览器类型、版本，换取本次运行的会话令牌。
- `ws://127.0.0.1:<port>/api/extension`：扩展与桌面端的 WebSocket 连接（子协议携带扩展 ID），首帧 `hello` 提交令牌后，桌面端直接推送 `command` 帧，扩展回传 `result` 帧。使用 WebSocket 长连接避免 Service Worker 空闲挂起导致命令超时。
- 桌面端把 `browser` 工具调用转发给扩展，动作与内置浏览器保持一致：`open/read/screenshot/click/type/scroll/swipe/press/wait/back/forward/reload/stop`。`swipe` 发送触摸手势（扩展内为页面合成 TouchEvent，缺少 Touch 构造器时回退 PointerEvent，结果注明页面变化未确认；内置浏览器优先用 CDP 的真实触摸输入）。`press` 的 `PageDown`/`PageUp` 不会自动横向滑动，页面没有键盘滚动效果时由调用方先核对页面、再显式 `swipe`。启动时会同步扩展目录，但浏览器中已运行的旧 Service Worker 需要重新加载扩展才会使用新版本；桥接在收到不支持 `swipe` 的旧扩展时会提示重新加载。

### 工具路由

- `browser` 工具新增可选参数 `target`：`builtin | chrome | edge | auto`。
- 服务端设置新增 `browser_backend`：`builtin | chrome | edge | auto`，默认 `builtin`。
- 未指定 `target` 时使用设置值；`auto` 优先已连接的外部扩展，没有连接时使用内置浏览器。
- 页面文本仍按不可信数据处理；长度上限、URL 策略、权限模式和确认卡片对所有目标一致。

### 安装流程

1. 设置页卡片检测 Chrome / Edge 安装路径与运行状态。
2. 点击安装：把 `desktop/extension` 复制到 `app.getPath("userData")/browser-extension/<browser>/`。
3. 打开对应浏览器的扩展管理页（已打开浏览器时在新标签页打开，不新开窗口）；提示用户开启开发者模式并加载已解压的扩展目录。
4. 用户加载一次后扩展保留在浏览器配置中；重启浏览器或 Nexon 后自动重连。
5. 扩展加载后自动连接本地桥接，设置页状态变为「已连接」。
6. 卸载：删除 Nexon 保存的扩展副本并断开连接，不删除浏览器自身登录数据。

## 安全边界

- 扩展桥接只监听回环地址，校验固定扩展 ID 与会话令牌。
- 扩展只对 `controlledTabId` 执行脚本与操作；`controlledTabId` 只由 `open` 或用户在 popup 中的主动操作设置。
- 不申请 `cookies`、`history`、`bookmarks`、`webRequest`、`debugger` 权限。
- 不向任何网页暴露 `externally_connectable`。
- 令牌只存在内存与扩展 `chrome.storage.local`，不写日志、不回显到消息文本。
- 模型动作继续经过服务端 URL 检查（拒绝 loopback、私网、链路本地、云元数据地址）。

## 任务

- [x] W1 计划文档与扩展骨架（manifest、图标、background、popup）。
- [x] W2 桌面端扩展桥接模块：安装目录、浏览器检测、回环通道、命令队列。
- [x] W3 IPC 与 preload：安装、卸载、状态、打开扩展页、复制路径。
- [x] W4 服务端与工具：`target` 参数、`browser_backend` 设置、路由与结果格式。
- [x] W5 设置页：外部浏览器扩展卡片、安装引导、连接状态、默认目标选择。
- [x] W6 六语言文案、设置搜索条目、打包清单。
- [x] W7 验证：类型检查、构建、定向与全量测试、真实窗口探针。

## 验证

- 类型检查与核心/渲染层构建通过。
- 核心测试：1627 tests / 1621 pass / 0 fail / 6 skipped；computer 测试 15 pass。
- 真实窗口探针 22/22：默认未安装、Chrome/Edge 两行、默认目标选择、端口与扩展 ID。
- 真实浏览器验证：Edge 以临时配置加载扩展后连接桥接，完成 `open`、`read`、`click`、`type`、`screenshot` 动作。安装流程不依赖临时加载：Chrome 与 Edge 都在设置页指引的扩展管理页里手动加载一次扩展目录，加载后重启浏览器仍保留；后台改为短轮询并加定时唤醒，避免扩展 Service Worker 休眠导致 `browser` 工具调用超时。

## 验收

1. 未点击安装时无扩展文件、无浏览器配置改动、内置浏览器与现有测试不变。
2. 点击安装后扩展副本位于 Nexon 用户目录，设置页给出对应浏览器安装引导；加载后状态显示已连接。
3. 模型通过 `browser` 工具可操作扩展目标：打开、读取、点击、输入、滚动、截图、前进后退、刷新、停止和等待。
4. 未分享的标签页不会被操作；popup 可分享当前标签页和停止控制。
5. 关闭并重新打开浏览器或 Nexon 后扩展自动重连；卸载后副本与连接被清理。
6. `browser_backend` 与 `target` 的行为符合上述规则，内置浏览器仍可单独使用。
7. 六语言字符串、设置搜索、打包资源清单一致；核心测试、构建与真实窗口探针通过。
