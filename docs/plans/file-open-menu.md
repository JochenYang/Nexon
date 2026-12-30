# 文件「打开」下拉菜单与应用真实图标

- Status: in-review
- Plan date: 2026-12-30
- Risk: medium

> 状态列是唯一进度源：Gate 通过前必须逐行更新该阶段条目；禁止用「本轮完成度」之类的汇总段代替状态列。

## Goal / Why

打开文件时提供按文件类型关联的系统应用列表（带应用真实图标与本地化名称）、「更多打开方式」、资源管理器定位、另存为、复制绝对/相对路径的统一菜单；让默认打开行为与设置页的「默认打开方式」清晰分工、互不污染。

## Scope

- Must-have:
  - Windows 通过 Shell 原生接口 `SHAssocEnumHandlers` + `IAssocHandler` 枚举当前文件类型的关联应用，返回本地化名称（`GetUIName`）、真实图标 PNG data URL 和系统生效默认标记（`IApplicationAssociationRegistration.QueryCurrentDefault` + `AL_EFFECTIVE`），不解析注册表命令行、不硬编码应用名白名单。
  - 按文件用途过滤候选：剔除目标 exe 已不存在的卸载残留；代码/文本文件排除播放器与纯媒体剪辑工具（应对 `.ts` 等同属代码与 MPEG-2 TS 视频的扩展名冲突），图片排除纯播放器，音视频文件保留播放器；用户仍可通过「选择其他应用…」打开 Windows 原生对话框自由选择。
  - 指定应用打开文件：重新枚举核对候选身份，通过 `SHCreateItemFromParsingName` + `IShellItem::BindToHandler(BHID_DataObject)` + `IAssocHandler::Invoke` 交给 Shell 启动（兼容 UWP/MSIX 如照片、画图，不走命令拼接）。
  - 「选择其他应用…」调起 Windows 原生打开方式对话框（`SHOpenWithDialog` + `OAIF_EXEC`），由系统处理自定义程序选择。
  - 统一的打开菜单结构：主按钮「[图标] 打开」+ 下拉箭头；菜单内直显最多 3 个候选（默认项置顶并标「默认」，文案「在 {应用名} 中打开」）、超过 3 个收进「更多打开方式 ▸」子菜单（最多 6 行可视、内部滚动、底部「选择其他应用…」）；分隔线后依次为「在资源管理器中打开」「另存为…」「复制绝对路径」「复制相对路径」。
  - 主按钮行为：与设置 → 通用的「默认打开方式」偏好一致——偏好为 `system`（系统默认应用）时用该文件的系统默认应用打开（显示默认应用真实图标，文案「打开」，tooltip「在 {应用名} 中打开」）；偏好为具体编辑器或自定义应用时按该偏好打开；偏好为资源管理器时主按钮显示资源管理器图标与「定位」文案。菜单里点某个具体应用只打开本次文件，不修改全局偏好。
  - 另存为：Electron 桌面端弹原生保存对话框（`dialog.showSaveDialog`）并将原文件完整字节流式写入用户选择的目标位置（用户取消静默，不写预览截断文本）；纯 Web 环境触发浏览器下载。
  - 落地三处入口：
    1. Files 预览头部 `FilePreview`：完整 split button + 菜单（所有文件类型均显示，含图片/文本/二进制，保留代码/预览切换、刷新、提问、全屏等视图操作；原头部单独的复制路径按钮收进菜单）。
    2. Files 列表文件行的 `⋯` 菜单（`ResourceMenuAction` 容器）：不嵌套跨容器子菜单，直接平铺关联应用候选（最多 5 项）+ 在资源管理器中打开 + 另存为… + 复制绝对路径 + 复制相对路径，共享同一份查询与动作逻辑。
    3. 会话变更文件卡片的本地打开按钮与 Review 面板的外部打开入口：提供紧凑下拉入口，弹出同一套应用与文件操作菜单。
  - 6 种界面语言（en/zh-CN/ja/ko/fr/es 或项目现有 locales）文案齐全，`design.md` 记录动态应用图标作为 lucide 图标的唯一例外（系统返回的真实应用图标属内容展示，操作图标与占位仍用 lucide `AppWindow`）。
- Out of scope:
  - 不新增「收藏多个常用应用并拖拽排序」或新设置页（复用现有设置 → 通用的默认打开方式与自定义应用设置）。
  - 不修改 Windows 系统文件关联默认（不调用 `MakeDefault`）。
  - 不为独立文件窗口（无 preload）开放本机启动权限。
  - macOS 原生 `NSWorkspace` 关联应用列表本轮不做（非 Windows 平台保留现有编辑器候选 + 系统默认打开 + 定位/另存/复制完整菜单）。

## Ruled out

| 方案 | 为什么排除 |
|---|---|
| 解析注册表 ProgID `shell\open\command` 拼命令启动 | 无法启动 `DelegateExecute`/AppX 激活的 UWP 应用（照片、画图的 command 为空），且命令拼接有注入与转义风险 |
| 用 `WinForms.DataObject` 或自行拼 PIDL 调 `SHCreateDataObject` | 实测对原生 Shell handler 抛 `AccessViolationException` 或 `E_INVALIDARG`；已实测确认 `IShellItem::BindToHandler` 返回的 `IDataObject` 可稳定 `Invoke` 成功（返回 0） |
| 用 `Electron app.getFileIcon` 取所有候选图标 | 仅适合 exe，取不到 `ms-resource` UWP 应用图标，且纯 Web/CLI 模式无 Electron 主进程；改用 Shell `GetIconLocation` + `SHLoadIndirectString` + `SHDefExtractIconW` 在 Windows helper 内批量一次完成 |
| 依赖 `/api/workbench/download` 的 `<a download>` 实现「另存为」 | Electron 不保证每次弹保存框，且当前路由整文件读入内存、中文文件名直接拼 `Content-Disposition` 有编码风险 |
| 选中菜单应用即修改 `localStorage` 全局默认打开偏好 | 用画图打开一次 PNG 后会导致点 `.ts` 文件也调画图（污染会话、Review 等所有默认打开入口） |

## Work items

| # | 类目 | 内容 | 状态 |
|---|------|------|------|
| W1 | P0 | 先写失败验收测试：候选分组（默认置顶/去重/前 3 直显/更多子菜单无交集/少于 4 项不显示更多）、相对路径计算（Windows 盘符/正反斜杠/cwd 外）、服务端查询与打开路由参数及工作区边界、另存为 IPC 契约、预览与列表与会话入口结构断言、6 语言文案齐全 | [x] |
| W2 | P0 | Windows 原生 helper：`src/file-open-helper.cs`（`query` 枚举候选+图标+默认匹配、`open` 重新枚举核对身份后 `Invoke`、`choose` 弹 `SHOpenWithDialog`）+ `src/file-open-helper.mjs`（打包版优先运行 `build:core` 预编译的 `resources/file-open-helper/file-open-helper.exe`，开发模式用系统 `csc.exe` 编译到进程私有临时目录并退出清理；常驻行 JSON 进程、超时/崩溃重启、stdin EPIPE 保护、按扩展名缓存与请求去重）；接入 `scripts/copy-computer-helper.mjs` 与 `win.extraResources`；服务启动时后台预热常用扩展名，非 Windows 或 helper 不可用时安全降级 | [x] |
| W3 | P0 | 服务端与客户端 API：新增 `/api/workbench/file-apps`（查询与打开，候选 `id` 为规范化内部 key 的 SHA-256 摘要）；统一工作区授权（`readableFolder`/`insideRoot`/普通文件存在校验）与全路径可执行后缀二次确认（含 `system`/`editor custom`/`choose` 及前端确认框取消不执行）；剔除卸载残留 exe 并按文件用途过滤播放器/媒体套件；修复 `/api/workbench/download` 流式读取与中文文件名 RFC 5987 编码；另存为改为同目录临时文件原子替换 | [x] |
| W4 | P0 | 桌面另存为 IPC：`desktop/app-main.js` 新增 `file:save-as`（`assertTrusted`，参数只收受信任的源文件标识，主进程经本地服务受认证读取原始字节并流式写入 `dialog.showSaveDialog` 所选路径），`desktop/preload.js` 暴露接口，同步 `desktop/scripts/shell-windows-probe.js` 与相关测试 | [x] |
| W5 | P0 | 前端共享模型与组件：`lib/open-file-menu-model.ts`（纯函数分组/路径/偏好映射）、`lib/file-open-actions.ts`（打开/定位/另存为/复制动作与 Web 下载兜底）、`components/open-file-menu.tsx`（`useFileApplications` 缓存与请求竞态保护、加载占位防高度跳动、`OpenFileSplitButton` 与可复用菜单项） | [x] |
| W6 | P0 | 三处入口接入：`files-panel.tsx`（预览头部 split button + 文件行 `⋯` 菜单平铺候选与文件操作）、`App.tsx` 变更文件外部打开按钮、`review-panel.tsx` 外部打开入口；清理旧固定编辑器 `OPENERS` 下拉与复制冗余入口 | [x] |
| W7 | P2 | 文案与文档：`panels/strings.ts`（6 语言）与 `settings/strings.ts`（如有新增设置提示）、`design.md` 图标例外说明、`docs/architecture.md` 运行时事实同步 | [x] |

## Phases

| 阶段 | 包含条目 | Gate |
|------|----------|------|
| 1 | W1（验收测试先行并确认失败）、W2、W3、W4 | 内核 helper 实测与路由/边界测试通过，`npm run build:core` 通过，reviewer 审查无阻塞 |
| 2 | W5、W6、W7 | 前端测试 + `npm run build:renderer` 通过，真实桌面窗口三处入口实测（含打开 PNG 用默认照片应用、菜单用画图本次打开后 `.ts` 仍按默认方式） |

## Affected behaviors

| 行为 | 类型 | 位置 |
|---|---|---|
| 文件预览头部显示带真实应用图标的「打开 ▾」split button | added | `desktop/renderer/src/panels/files-panel.tsx`（原 588–622 行区域） |
| 预览头部原固定编辑器列表且选中即改全局默认的行为移除 | removed | `desktop/renderer/src/panels/files-panel.tsx:55-77,588-622` |
| 文件预览头部单独复制路径按钮并入「打开」菜单（绝对/相对） | modified | `desktop/renderer/src/panels/files-panel.tsx:636-641` |
| 文件列表 `⋯` 菜单增加关联应用候选、另存为、绝对/相对路径复制 | modified | `desktop/renderer/src/panels/files-panel.tsx:378-420` |
| 会话变更卡片与 Review 面板的外部打开按钮支持下拉选择 | modified | `desktop/renderer/src/App.tsx:5458-5474`、`desktop/renderer/src/panels/review-panel.tsx:1070-1080` |
| 设置 → 通用「默认打开方式」继续决定主按钮「打开」行为，菜单单次选择不改它 | modified | `desktop/renderer/src/lib/file-opener.ts`、`desktop/renderer/src/settings/pages/general.tsx`（说明文案微调） |

## Test plan

| # | 用例 | 输入/操作 | 预期 | 验证方式 | 结果 |
|---|------|-----------|------|----------|------|
| 1 (W1) | 菜单分组纯函数 | 0/1/3/4/10 个候选、默认项在中间、同名不同路径候选 | 默认置顶且只出现一次；1–3 全直显无「更多」；≥4 只直显前 3，剩余全在更多且无交集；身份去重不按显示名合并 | `npx tsx --test tests/open-file-menu-model.test.ts` | PASS |
| 2 (W1) | 相对路径计算 | `D:\a\b` 下 `D:\a\b\c d\x.png`、`d:/a/b/y.ts`、cwd 外文件、正斜杠混合 | 返回 `c d/x.png`、`y.ts`（无 `./`，统一 `/`）；cwd 外明确不可算相对路径而非拼接错误串 | 同上 | PASS |
| 3 (W2) | Windows helper 枚举与图标 | 对 `.png` 与 `.ts` 查询 | 返回本地化名称非空；照片/画图等 UWP 图标为合法 `data:image/png;base64,...` 且 ≤64KB；`isDefault` 至多 1 个且与 `QueryCurrentDefault` 匹配 | 定向测试直接调用 helper runner（Windows 条件运行） | PASS |
| 4 (W2, W3) | 指定候选打开 UWP 应用 | 对测试图片按「画图」候选 id 调用 `open` | 成功返回 `{ ok: true }` 且启动对应进程（真实窗口探针实测拉起画图并关闭），绝不执行客户端伪造 id/命令 | 真实窗口探针 `.devflow/tmp/open-menu-probe.cjs` + `tests/file-apps.test.ts` | PASS |
| 5 (W3) | 路径与授权边界 | 越界 `../`、junction 逃逸、目录、不存在文件、非关联伪造 `appId`、带控制字符路径 | 全部 400/403/404，不启动任何进程 | `npx tsx --test tests/file-apps.test.ts tests/file-open-hardening.test.ts` | PASS |
| 6 (W3) | 可执行文件二次确认 | `.exe/.bat/.cmd/.ps1/.lnk/.reg` 打开请求未带 `confirmed` | 返回 `needsConfirmation: true` 不启动；带 `confirmed: true` 或弹窗确认才启动；取消绝不执行 | 单测 + 真实窗口探针（实测 `.bat` 取消后无执行痕迹） | PASS |
| 7 (W4) | 另存为 IPC 与原子写入 | 桌面桥可用/不可用、用户取消、源文件中文名与大文件、覆盖已存在文件中途失败 | 桌面：原生框取消静默、流式原字节写入且覆盖失败不破坏原文件；纯 Web：走下载；取消不算错误 | `tests/file-save-as.test.ts tests/file-open-hardening.test.ts`（原子覆盖故障测试） | PASS |
| 8 (W5, W6) | 单次选择不污染全局默认 | 默认偏好 `system`，菜单里点「画图」打开 PNG，随后主按钮打开 `.ts` | 画图本次打开成功，`localStorage` 的 `nexon.fileOpener` 仍为 `system` | 真实窗口探针实测 PASS | PASS |
| 9 (W5, W6) | 首屏延迟、预取与失败反馈 | 启动后首次点开菜单、切同类文件、ChangedFile/Review 打开失败 | 首次菜单从应用启动后到图标全部出现 < 400ms（实测 21ms）；按扩展名共享缓存；未传 onNotice 走全局 toast | 真实窗口探针（`firstMenuReadyMs = 21`）+ 代码审查 | PASS |
| 10 (W6, W7) | 按文件类型过滤媒体播放器 + 6 语言 | 打开 `.ts`、`.png`、`.mp4` 菜单（含更多子菜单） | `.ts` 不含 PotPlayer/VLC/WMP/媒体播放器/剪映；`.png` 无纯播放器；`.mp4` 保留播放器；文案 6 语言齐全 | 真实窗口探针 + `tests/file-open-hardening.test.ts` + `tests/open-file-menu-view.test.ts` | PASS |

## Verification commands

- `npm run build:core`
- `npm run build:renderer`
- `npx tsx --test tests/open-file-menu-model.test.ts tests/file-apps.test.ts tests/file-save-as.test.ts tests/open-file-menu-view.test.ts tests/file-opener.test.ts tests/preview-shell.test.ts tests/file-routes.test.ts`
- `npm run lint:rules`（新增结构规则如涉及范围则运行）
- 真实 Electron 窗口（隔离 `--user-data-dir` + 受限权限复制的 provider 配置）实测三处入口，结束后检查 `%TEMP%` 无密钥副本残留。

## Frozen checks

| 路径 | 为什么冻结 |
|---|---|
| `tests/open-file-menu-model.test.ts`、`tests/file-apps.test.ts`、`tests/file-save-as.test.ts` | 实现前写定的验收测试，实现阶段不得削弱断言；只可在证明测试本身写错时停下来说明 |

## Deferred

| 项 | 为什么本轮不做 | 何时该回来 |
|---|---|---|
| macOS `NSWorkspace` / Linux `GIO` 关联应用列表与图标 | 用户核心诉求与截图形态为 Windows 关联应用（照片/画图/打开方式），macOS/Linux 保留现有编辑器与系统默认打开不破 | 用户在 macOS 上提出同类系统应用枚举需求时 |
| 多应用收藏夹与按扩展名持久化默认应用 | 已有全局「默认打开方式」+ 单次自由选择 + 系统「选择其他应用…」覆盖需求，避免偏好状态复杂化 | 用户明确要求记住每个扩展名各自上次选择的应用时 |
| WPS 共享 launcher（`wps.exe` 写作/演示共用 exe）的套件专属图标二次归一 | 首轮用 handler 自带 `GetIconLocation` 图标与占位兜底，不为单一厂商引入额外启动路径解析 | 实测发现 WPS 候选图标混淆时 |

## Rollback

- 纯增量路由与组件：回滚 revert 对应提交即可；旧 `openFileWithOpener` 与 `system`/`reveal`/`editor` 接口保留不删，回滚后其他入口不受影响。
- helper 首次失败只返回空列表并降级显示「使用系统默认应用打开」+ 定位/另存/复制，不阻断预览加载。
- 临时验证目录 `.devflow/tmp/assoc-*` 已全部或随实现阶段清理，不留仓库产物；编译缓存位于 `%TEMP%\nexon-file-open\`，删除即失效。

## Phase log

| 阶段 | 日期 | 证据 | 结论 |
|------|------|------|------|
