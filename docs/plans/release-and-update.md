# 发版与更新

- Status: active（发版与更新流程已实现，发布检查清单尚未执行）

目标：一次构建、两条分发路径（GitHub Releases 直链 + ModelScope 国内镜像），应用内自动更新能在两条路径间回退；构建可复现，安装包可校验，更新可撤回。

## 1. 版本与产物

- 版本单一来源：`package.json` 的 `version`（`desktop/package.json` 与 `desktop/renderer/package.json` 的版本与之保持一致，发版时一起改）。
- 版本号规则：逐位十进制进位（`X.Y.Z` 每段单数字 0-9，遇 9 归 0 向前进 1：`1.0.9 → 1.1.0`、`1.9.0 → 2.0.0`、`1.9.9 → 2.0.0`，上限 `9.9.9`）；修订版递增 patch，功能版递增 minor（可跳档），破坏性变更递增 major。
- 通道：`stable` / `beta`。通道只影响更新源目录，不影响安装包内容。
- 产物（Electron 39，`artifactName` 为 `${productName}-${version}-${os}-${arch}.${ext}`）：
  - Windows：`Nexon-<version>-win-x64.exe`（NSIS，自动更新只支持 NSIS）、`.exe.blockmap`（差分）、`Nexon-<version>-win-x64.zip`、`latest.yml` / `beta.yml`。
  - macOS：x64 + arm64 的 dmg 与 zip；当前无公证与签名，CI 以 `identity=null` 构建（首次打开需用户确认）；feed 为 `latest-mac.yml`（beta 为 `beta-mac.yml`）。
  - Linux：x64 AppImage + deb；feed 为 `latest-linux.yml`（beta 为 `beta-linux.yml`）。
- `beta` 通道由 workflow 的 `channel=beta`（或 tag 含 `-`）触发；`SHA256SUMS` 在全部平台构建后由独立 job 汇总生成。

## 2. 构建

- `npm run dist:win` 走 `electron-builder.yml`。现有配置已含 NSIS 与 `publish: generic`（默认镜像 feed 为 ModelScope）；发版时用 `--publish never` 只出产物，由 CI 上传。
- 应用内更新默认按顺序检查 ModelScope → GitHub Releases（`NEXON_UPDATE_URL` / 设置 `update_url` 可整体覆盖）；当前只做检查失败的线路回退，下载失败不自动换源。
- 构建前必须：`npm run build`（core + renderer）。`dist/` 与 `desktop/renderer/dist/` 未构建时产物里是旧代码——本轮打包事故就是漏了 `desktop/package.json` 的 `"type": "commonjs"`，发版脚本要加一条产物自检。
- 产物自检（构建后、上传前）：
  1. `asar list` 必须含 `desktop/package.json`、`desktop/NOTICE.md`、`desktop/renderer/dist/assets/index-*.js`；
  2. 用隔离 `--user-data-dir` 启动一次 `win-unpacked/Nexon.exe`，6 秒内进程存活且 stderr 无 `require is not defined`；
  3. 安装包静默安装到临时目录，启动、退出、卸载各一次。

## 3. 分发：两条路径

### 3.1 GitHub Releases（主）

- 每个 tag `v<version>` 一个 Release，附上第 1 节的四个文件。
- `latest.yml` 最后上传：它一出现，所有客户端就开始拉更新。
- 仓库暂不公开（用户口径：项目完成后再发布），但 CI 可以先把产物上传到私有 Release，发布时再切换可见性。

### 3.2 ModelScope 镜像（国内加速）

本项目仓库：`https://www.modelscope.cn/models/jochenYang/Nexon`（GitHub：`https://github.com/JochenYang/Nexon`）。

ModelScope 用于托管模型/数据集仓库，但同样可以放安装包文件，提供国内 CDN 直链：

```
https://modelscope.cn/models/jochenYang/Nexon/resolve/master/<file>
```

- 文件平铺在仓库根，和 GitHub Release 的资产同名同结构：
  ```
  Nexon-<version>-win-x64.exe
  Nexon-<version>-win-x64.exe.blockmap
  latest.yml            # stable 通道文件
  beta.yml              # beta 通道文件（electron-updater 的 channel 选它）
  SHA256SUMS
  ```
- 通道是**文件名**，不是目录：客户端把 feed 基址设为 `.../resolve/master`，`update_channel` 决定读 `latest.yml` 还是 `beta.yml`。
- 上传用 ModelScope 网页或 `modelscope` CLI，CI 用访问令牌；`latest.yml` 最后上传。
- 已实测：匿名可下、`Accept-Ranges: bytes`（断点与差分可用）；待建仓库后补验单文件上限与缓存刷新时间。
- 应用内把设置 `update_url` 指向 `https://modelscope.cn/models/jochenYang/Nexon/resolve/master` 即切到镜像；`NEXON_UPDATE_URL` 可临时覆盖。

### 3.3 客户端如何选源

- 更新器用 `electron-updater` 的 `generic` provider，feed 地址与通道文件分开：
  - 默认（打包时写入 `resources/app-update.yml`）：`https://github.com/JochenYang/Nexon/releases/latest/download`。
  - 镜像（设置 `update_url`）：`https://modelscope.cn/models/jochenYang/Nexon/resolve/master`。
  - 通道：`update_channel` 为 `stable` 读 `latest.yml`，为 `beta` 读 `beta.yml`；地址不变。
- 启动后延迟 30 秒做一次「源探测」：对两个 feed 的 `latest.yml` 发 HEAD/GET，取 1 KB，记录耗时；选更快的源，失败自动换另一个。结果缓存 24 小时，设置页可手动「检查更新」并看到当前源。
- 下载失败（超时、5xx、sha512 不符）自动换源重试一次；仍失败则保留「稍后重试」，不弹错误对话框。
- 安全性：只接受 HTTPS；`latest.yml` 的 `sha512` 必须与下载文件一致；`version` 必须大于当前版本（拒绝降级）；将来上代码签名后，NSIS 校验签名，未签名包拒绝安装。

## 4. 应用内更新体验

- 时机：启动 30 秒后检查一次；之后每 6 小时一次；设置 → 关于有「检查更新」。
- 状态：发现新版本 → 顶部一条安静提示（版本号 + 发布说明摘要 + 「下载」「稍后」）；下载在后台，不阻塞使用；完成后提示「重启安装 / 退出时安装」。
- 安装：退出时安装为默认；「立即重启」走 `quitAndInstall`。
- 发布说明：取 Release 的 body（Markdown），只显示前 8 行。
- 渠道切换：设置里 `stable` / `beta` 二选一，切换后下一次检查立即生效。
- 失败：下载或校验失败只在设置页与关于页显示原因，不在会话区弹 toast。

## 5. CI（GitHub Actions）

`release.yml`（tag 或 `workflow_dispatch` 仅构建）负责构建与草稿发布，`publish-mirror.yml`（`release: published` 或手动 `-f tag=`）负责镜像：

1. 校验 tag 与 `package.json` 版本一致；`node scripts/gen-release-notes.mjs vX.Y.Z` 从 `CHANGELOG.md` 的双语小节生成 `release-notes.md`，缺任一小节即失败。
2. 创建 GitHub Draft Release，正文用 `release-notes.md`（`<details>` 中文展开 / 英文折叠）。
3. `npm ci`（根与 `desktop/renderer`）；`npm run build`；`electron-builder --win --publish never`；产物自检；生成 `SHA256SUMS`。
4. 资产（exe、blockmap、zip、SHA256SUMS、feed yml）上传到草稿。
5. 人工审阅草稿后发布：`gh release edit vX.Y.Z --repo JochenYang/Nexon --draft=false --notes-file release-notes.md`（不带 `--notes-file` 会得到空发布页）。
6. 发布触发 `publish-mirror.yml`：下载已发布资产，`modelscope upload` 先上传资产、最后上传 feed yml；`MODELSCOPE_TOKEN` / `MODELSCOPE_REPO` 未配置时跳过并提示。手动补传：`gh workflow run publish-mirror.yml -f tag=vX.Y.Z`。草稿不镜像，审阅时丢弃的版本不会进入 ModelScope。

密钥：`MODELSCOPE_TOKEN`（secret）、`MODELSCOPE_REPO`（variable）、代码签名凭据（将来）。都不进仓库。

## 6. 回滚

- 撤回一个版本：从 Release 与 ModelScope 同时移除 `latest.yml` 中该版本，把上一版的 `latest.yml` 放回（或重新上传旧版 yml）。已安装的客户端不会自动降级，下一次更新会指向旧版本？——electron-updater 拒绝降级，所以回滚只对**尚未更新**的客户端有效；已更新的用户需要发一个更高版本号的修复版。这条要写进发布检查单。
- 差分包损坏：删掉 `.blockmap`，客户端自动整包下载。

## 7. 发布检查单（每次发版）

- [ ] 版本号 + CHANGELOG 双语条目（`### 中文` / `### English`）
- [ ] `npm test` 全绿（安静机器上跑）
- [ ] `build:core` / `build:renderer` 后打包
- [ ] 产物自检三条
- [ ] 安装包在干净用户目录安装、启动、卸载
- [ ] `node scripts/gen-release-notes.mjs vX.Y.Z` 生成 `release-notes.md`
- [ ] 审阅草稿后 `gh release edit vX.Y.Z --draft=false --notes-file release-notes.md`（缺 notes 会空页）
- [ ] ModelScope 同步完成（`publish-mirror.yml`），直链匿名可下、sha512 一致
- [ ] 用上一版客户端实测一次自动更新（含镜像路径）
- [ ] 回滚方案确认（上一版 yml 可随时放回）

## 8. 下一步实现顺序

1. `electron-builder.yml`：`publish` 指向 generic，加 `artifactName`、`nsis` 差分配置；版本从根 `package.json` 同步。
2. `desktop/app-main.js` + 页面：更新检查/下载/安装流程与设置页入口（`electron-updater` 依赖）。
3. CI workflow + 产物自检脚本。
4. ModelScope 仓库与一次性验证（第 3.2 节五条）。
5. 代码签名（Windows EV 或 Azure Trusted Signing），再把「拒绝未签名更新」打开。

## 9. Deferred

- macOS 公证与 notarization。
- 灰度发布（按比例）：electron-updater 无原生支持，需自建 channel 或远端配置。
- 应用内增量更新以外的插件/模型下载走 ModelScope 的通用文件接口。
