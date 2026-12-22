# OAuth 与短期凭据租约（设计边界）

本文件只定义未来接入账号体系时的接口与边界，不代表当前版本已实现 OAuth 登录或租约服务。
当前版本继续使用 `credentials.json` 中的本地密钥/令牌，并由 `src/providers/store.ts` 负责私有
权限、原子写与跨进程锁；`NEXON_PROFILE` / `--profile` 已能隔离整套状态目录（含凭据文件）。

## 目标与不变量

- 账号令牌与模型供应商密钥分开存放：OAuth 令牌不写进 `providers.json`，也不出现在 API 响应、
  日志、trace、遥测或导出中。
- 租约为短期凭据：每次模型调用或子进程启动前换取，带过期时间与刷新时间窗；进程退出或明确
  释放时失效。
- 现有权限与信任边界不因账号登录放宽：文件夹信任、权限模式、网络 allowlist 与凭据文件的写入
  收紧（Windows 写入时 DACL、POSIX 0600/0700）仍然逐条生效。
- 离线可用：没有网络或账号未登录时，明确的本地密钥配置继续工作；OAuth 只在显式配置后启用。

## 最小接口（未来实现时落在 `src/credentials/`）

```ts
interface CredentialLease {
  readonly provider: string;
  readonly token: string;
  readonly expiresAt: number;
  readonly scopes: readonly string[];
}

interface CredentialLeaseBroker {
  /** 返回一个仍有效的租约；必要时在互斥锁内刷新，绝不返回已过期租约。 */
  acquire(provider: string): Promise<CredentialLease>;
  /** 释放当前进程持有的租约；可重复调用。 */
  release(provider: string): Promise<void>;
  /** 只报告状态与到期时间，不返回令牌值。 */
  describe(provider: string): Promise<{ loggedIn: boolean; expiresAt: number | null; account: string | null }>;
}
```

## 存储与并发

- 令牌条目位于独立目录（例如 `<home>/oauth/<provider>/lease.json`），使用与凭据存储相同的私有
  目录校验、原子写和 `withFileLock` 跨进程锁。
- 刷新请求必须串行化；锁内先重读租约，已有更新则直接复用。失败时保留旧的可读状态并返回可
  操作的错误，不覆盖未知或更新的版本。
- 本地调试或子进程需要使用租约时，只通过 broker 传递短期令牌，并在进程结束时释放；不把
  刷新令牌交给子进程。

## 触发条件

只有在引入订阅账号、团队共享配额或需要把模型调用代理到受管网关时，才实现本设计；实现前
需要单独的安全审查并覆盖令牌刷新并发、过期边界、离线回退与日志泄漏测试。
