# 合并上游 v0.7.1 实施计划（2026-12-01）

## 一、目标与决策

将 upstream `397fcdb`（v0.6.1–v0.7.1，4 个提交）合并进本地单分支 `main`（基线 `4dd4b87`）。

决策：

- **接受额度源回归**：上游据 2026-12-01 Antigravity 附加条款更新恢复 `agy -p /usage`。默认开启，可在插件设置关闭。
- **保留本地“无真实账号测试”政策**：不恢复 `scripts/live*.ts` 与 `test:live`；上游新增的 `test:questions` / `test:current` 为纯 mock SDK 测试，保留。
- **补 Windows 支持**：额度源、catalog cache key、新测试中的 POSIX 假设。
- 不推送、不自动签入；合并提交前需确认。

## 二、上游变更

| 版本 | 功能 |
| --- | --- |
| v0.6.1 | ACP elicitation 问题卡片兼容；Stop 投递边界修复；SDK 0.18.2 测试树 |
| v0.7.0 | 恢复 plan-quota usage source；`usage-quota` 设置默认开启；18s 超时、失败关闭、取消进行中查询 |
| — | 共享 catalog 发现（`getCatalogCacheKey`） |
| v0.7.1 | catalog 发现修复与发布；跨 workspace 复用模型/模式/思考档位缓存 |

新增/修改：`server/usage.ts`、`catalog-cache-key.ts`、settings 双文档、client 设置页额度区、elicitation/catalog/usage 测试、`tests/sdk-current`（SDK 0.18.2）、文档与截图。

## 三、冲突与处理

| 文件 | 处理 |
| --- | --- |
| `package.json` | 版本 0.7.1；保留 `--test-concurrency=4`；加入 `test:questions` / `test:current`；**不恢复 `test:live`** |
| `server/transport.ts` | 保留本地 Windows 关闭/pipe 结算块；采用上游 `watch.dispose()`；保留上游 cancel-write 记录 |
| `README.md` / `OVERVIEW*.md` | 以上游 v0.7.1 为底稿（额度恢复、catalog、问题卡片），重加 Windows 支持内容；删除 `test:live` 运行说明 |
| `VALIDATION.md` | 保留上游 0.6.1/0.7.0/0.7.1 记录；重写本地 Windows 段；记录 Windows 适配与未验证项 |

自动合并需复核：`index.server.ts`（Usage + 双设置）、`provider.ts`、`watch.ts`、`settings-store.ts`、`shared/settings.ts`、`client/*`、`tests/contribute.test.ts`。

## 四、Windows 支持补强

### 1. `server/usage.ts`

- `accountKey` 改为平台相关并导出：
  - Windows：`getEnv` 大小写不敏感读取 `ANTIGRAVITY_HOME` / `USERPROFILE` / `HOME`，`path.win32.resolve`，结果小写。
  - POSIX：保持现有行为。
- session scope 的 env 合并改用本地 `mergeEnv`，避免 Windows 大小写重复键。
- 子进程启动：
  - Windows 使用 `prepareLaunch`（支持 `.exe` / `.cmd` / `.bat`、`ComSpec`），不用裸 `spawnProcess`。
  - 终止使用 `stopProcessGroup`，Windows 传入 `spawnedAt` / `rootExited` / `rootExitedAt` / `hasOpenPipes`，走 3 阶段进程树清理；POSIX 保持上游 `SIGTERM` → `SIGKILL`。
- 保留上游输出上限、18s 超时、取消代际、失败关闭逻辑。
- 新增 Windows 测试：`USERPROFILE`、大小写、`path.win32`；`.cmd` 包装调用。

### 2. `server/catalog-cache-key.ts`

- Windows 命令名识别接受 `agy` / `agy.exe`（大小写不敏感）；`.cmd` / `.bat` 包装脚本保持 per-target 探测。
- 新增 Windows 形状测试：`C:\...\agy.exe`、`USERPROFILE`、`PATH`。

### 3. 新测试的 POSIX 假设

- `tests/elicitation-pressure.integration.ts` 用 `SIGUSR1` 恢复子进程 stdin；Windows 不支持该信号。优先改为跨平台控制文件/管道；若侵入大，则 `win32` 跳过该压力场景，并在 `VALIDATION.md` 记录覆盖缺口。
- `tests/usage.test.ts` 中依赖“子进程忽略 SIGTERM + POSIX 进程组”超时清理用例在 `win32` 跳过；Windows 清理由新增 `.cmd`/进程树测试覆盖。
- `tests/sdk-current` 需单独安装：`pnpm --dir tests/sdk-current install --ignore-workspace --frozen-lockfile --ignore-scripts`。

## 五、实施步骤

1. 前置检查：工作区干净（仅 `.codegraph/` 未跟踪），记录回滚点 `4dd4b87`，确认 upstream `397fcdb`。
2. `git merge --no-ff --no-commit upstream/main`。
3. 解决 `transport.ts` / `package.json` / 文档冲突。
4. 补 Windows 适配与测试（见第四节）。
5. 同步 `CLAUDE.md`：v0.7.1、额度源恢复、新模块/测试、Windows 边界；保留“无真实账号测试”政策。
6. 验证：
   - `pnpm install`
   - `pnpm typecheck`（server + client）
   - `pnpm test`（基线 SDK 0.17.3）
   - `pnpm --dir tests/sdk-current install --ignore-workspace --frozen-lockfile --ignore-scripts`
   - `pnpm test:questions`
   - `pnpm test:current`
   - 计时/恢复/usage 套件重复 3 次
   - `git diff --check` / `git diff --cached --check`
7. 提交前展示结果，人工确认后提交；不推送。

## 六、回滚

- 合并中：`git merge --abort`
- 已提交未推送：`git reset --hard 4dd4b87`
- 未跟踪的 `doc/`、`.codegraph/` 不受影响。

## 七、明确不做

- 不恢复真实账号 live 脚本或 `test:live`。
- 不升级根依赖；SDK 0.18.2 仅存在于 `tests/sdk-current`。
- 不推送、不打 tag。
- 不宣称 Windows 真实额度查询/问题卡片 UI 已验证；仅 mock + 本地进程测试。

## 八、执行记录

- 合并对象：`upstream/main = 397fcdb`（v0.6.1–v0.7.1），本地基线 `4dd4b87`；单分支 `main`。
- 冲突已解决：`package.json`、`server/transport.ts`、`README.md`、`OVERVIEW.md`、`OVERVIEW.zh-CN.md`、`VALIDATION.md`。
- 关键取舍：
  - 接受额度源回归，默认开启；文档说明 2026-12-01 ToS 更新。
  - 保留 `--test-concurrency=4`；新增 `test:questions` / `test:current`；不恢复 `test:live` 或 live 脚本。
  - Transport 保留 Windows 关闭/pipe 结算；采用上游 `watch.dispose()` 与 cancel-write 记录。
- Windows 适配：
  - `server/usage.ts`：Windows `accountKey` 使用 `ANTIGRAVITY_HOME` → `USERPROFILE` → `HOME`、大小写不敏感、`path.win32`、小写键；session env 用 `mergeEnv`；Windows 启动走 `prepareLaunch`（`.exe`/`.cmd`/`.bat`）；终止走 `stopProcessGroup` Windows 三阶段树清理。
  - `server/catalog-cache-key.ts`：仅接受 `agy`/`agy.exe`；`.cmd`/`.bat` wrapper 保持 target-scoped；路径变量用 `getEnv` 大小写不敏感读取。
  - 新增 `tests/usage-windows.test.ts`、`tests/catalog-windows.test.ts`。
  - `tests/catalog-discovery.test.ts`：Windows 使用 `.cmd` 包装与 `.cjs` mock，统一 close→rm 清理顺序，避免 cwd 锁定。
  - `tests/usage.test.ts`：Windows 跳过 execute-permission 断言；SIGTERM 断言改为 `exit 1`。
  - `tests/elicitation-pressure.integration.ts`：Windows 用 `RESUME_FILE` 控制子进程恢复 stdin，替代 `SIGUSR1`。
- 验证：
  - `pnpm install`、`tests/sdk-current` 独立安装：通过。
  - `pnpm typecheck`：通过。
  - `pnpm test`（SDK 0.17.3）：548 用例，546 通过，0 失败，2 跳过。
  - `pnpm test:questions`（SDK 0.18.2）：33/33 通过。
  - `pnpm test:current`（SDK 0.18.2）：573 用例，571 通过，0 失败，2 跳过。
  - 3× 计时/恢复/usage/catalog 套件：每次 292 用例，290 通过，0 失败，2 跳过。
  - `git diff --check` / `git diff --cached --check`：通过。
- 未推送、未提交；合并提交待确认。
- 未验证：真实 `agy -p /usage` 在 Windows 的显示、Paseo Windows 设置页/问题卡片、真实恢复、物理休眠唤醒。
