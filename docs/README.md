# 文档索引

| 类别 | 位置 | 负责内容 | 路由层级 | 生成方式 | 何时更新 |
|---|---|---|---|---|---|
| 项目简介 | [README.md](../README.md)（另有 zh-CN / ja / ko / fr / es 译版） | 项目定位、理念、快速开始、CLI、打包摘要 | 直达 | 手写 | 对外介绍、启动方式变化时 |
| 架构与运行时 | [architecture.md](architecture.md) | 内核与桌面分层、权限与信任、子智能体、压缩与重连、安全模型、打包约束 | 直达 | 手写 | 模块设计或边界变化时 |
| 开发与操作 | [development.md](development.md) | 环境、构建、测试、打包、发布检查 | 直达 | 手写 | 命令或验证流程变化时 |
| UI / 设计系统 | [design.md](../design.md) | Token、字阶、动效、组件与页面规范、QA 清单 | 直达 | 手写 | 视觉规范或组件 API 变化时 |
| 插件格式 | [plugins.md](plugins.md) | `plugin.json` 清单与扩展点约定 | 直达 | 手写 | 插件格式变化时 |
| 凭据租约设计 | [oauth-lease-design.md](oauth-lease-design.md) | 未来 OAuth 登录与短期凭据租约的接口与边界（未实现） | 直达 | 手写 | 账号体系或租约方案确定时 |
| 任务与计划 | [plans/README.md](plans/README.md) | 全部计划的状态、标题与入口 | 二级索引 | 手写 | 计划新增、状态变化时 |
| 工作记录 | `.devflow/`（gitignored） | 过程记录、审查轮次、本地探针 | 不作为规范 | 只追加 | 只追加 |

## 唯一来源

- 当前架构与运行时事实只在 [architecture.md](architecture.md)。
- 命令、测试与打包发布流程只在 [development.md](development.md)。
- 视觉与组件规范只在 [design.md](../design.md)。
- 插件清单格式只在 [plugins.md](plugins.md)。
- 计划与验收记录只在 [plans/README.md](plans/README.md) 索引的 `plans/*.md`；其中的历史验证行不作为当前事实。
- 本索引与 `docs/plans/*.md` 均为手写，没有生成型文档。
