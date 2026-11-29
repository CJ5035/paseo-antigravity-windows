# 合并上游 v0.6.0 实施与记录（2026-11-29）

## 一、目标与决策

将 upstream `robbin/paseo-antigravity`（`58576e0`，v0.5.0–v0.6.0，5 个提交）合并进本地单分支 `main`（基线 `9ceb5e5`）。

已定决策：

- **接受** SSE 停滞自动恢复功能，但保持上游 v0.6.0 的**默认关闭**；只有用户在插件设置中显式开启后才自动取消并发送固定续接提示。
- **更新行为红线**：由“绝对不自动重发 prompt”改为“默认不自动重发；仅在用户启用 SSE 恢复时，按固定防重复提示有界续接；永不重发原始 prompt”。
- **保留 Windows 支持**：上游仍对 `win32` 直接抛错，本地 `platform.ts` / `transport.ts` / `process-group.ts` / `session-cwd.ts` 的 Windows 路径必须保留。
- **统一英文运行时消息**：采纳上游 v0.5.1，并把本地 Windows 专属错误消息也翻译为英文，测试同步。
- **保留本地 Windows 清理时钟拆分**（`9ceb5e5`）：`now` 单调时钟用于预算，`wallNow` 纪元毫秒用于 Phase 3 CIM 比较。
- 不推送、不打 tag、不发布；合并提交前需人工确认签入。

## 二、上游变更摘要

| 版本 | 内容 |
| --- | --- |
| v0.5.0 | 受门禁保护的 SSE 停滞恢复：150s 静默 → 取消 → 一次固定防重复续接；后台任务保护 |
| v0.5.1 | 后台任务识别收窄到命令类工具；运行时消息统一英文 |
| v0.5.2 | 最多 3 次“有进展才续接”；零进展熔断；2s→4s→8s 退避；已恢复通知 |
| v0.6.0 | 改为默认关闭的插件设置；检测时间 10–3600s（默认 300），续接 0–10（默认 3）；设置页与 host 级持久化；client 入口、React/React Native devDependencies |

新增关键文件：`server/recovery.ts`、`server/background-tasks.ts`、`server/settings-store.ts`、`shared/settings.ts`、`index.client.tsx`、`client/messages.ts`、`client/settings-screen.tsx`、`tsconfig.client.json`、`docs/sse-stall-recovery.md`、stall/settings/recovery 测试与 assets。

## 三、冲突与处理

预计冲突（`git merge-tree` 已核对）：

| 文件 | 处理 |
| --- | --- |
| `package.json` | 采用上游 0.6.0、React/RN devDeps、双 typecheck；**保留本地 `--test-concurrency=4`** |
| `server/transport.ts` | 合并上游 recovery 钩子/`StallWatchConfig`/`usable`/英文消息；保留本地 `platform.ts` 启动、Windows 早退路径、关闭/排空/进程清理逻辑；**删除上游 win32 抛错** |
| `server/process-group.ts` | 采用上游英文拒绝消息；保留本地 Windows 3 阶段清理与 `now`/`wallNow` 拆分；本地 Windows 专属消息翻译为英文 |
| `tests/lifecycle.test.ts` | 采用上游英文断言；保留 Windows 超时放宽与 `exit code 1` 平台分支 |
| `tests/provider-review.test.ts` | 英文 `exit code`/`signal SIGTERM`；Windows 用 `exit code 1` |
| `README.md` / `OVERVIEW.md` / `OVERVIEW.zh-CN.md` | 以上游 v0.6.0 为底稿（含恢复说明），重加 Windows 支持内容；删除“绝对不自动续接”措辞，改为“默认关闭，显式启用后固定续接” |
| `VALIDATION.md` | 保留上游 0.5.x/0.6.0 记录与本地 Windows 记录，新增本次合并验证 |

自动合并但需复核：

- `server/provider.ts`：上游 recovery/settings 集成 + 本地 `execLaunch`/`getEnv` 导入。
- `server/watch.ts`：上游停滞资格时钟、后台保护、续接门禁；本地未改。
- `index.server.ts`：上游注册 settings + provider；本地保持 Provider-only 之外新增 settings。
- `tests/contribute.test.ts`：上游已更新为允许 `registerSettings`。
- `paseo-plugin.json`、`tsconfig.json`、`pnpm-lock.yaml`、assets：采用上游。

## 四、本地 Windows 消息英文化

翻译并同步测试：

- `server/process-group.ts`：`PERMISSION_ERROR`、`UNVERIFIED_CLEANUP_ERROR`。
- `server/platform.ts`：`LAUNCH_NOT_FOUND_ERROR`、`CONTROL_CHAR_ERROR`。
- `server/transport.ts`：本地启动失败兜底消息。
- 测试断言：`tests/process-group.test.ts` 的 `/无法确认/`、`tests/platform.test.ts` 的 `/控制字符/`、`tests/transport.test.ts` 的 `/现有 agy 登录/`、`tests/lifecycle.test.ts` 的 `/登录/`、`tests/status.test.ts` 的 `/登录/` 等。

## 五、文档同步

- `README.md` / `OVERVIEW.md` / `OVERVIEW.zh-CN.md`：保留上游 SSE 恢复章节与截图；重加 Windows 平台说明、3 阶段清理、路径规范化、已知边界；将“不自动重发”改成“默认关闭；启用后发送可见固定续接提示，不重发原始 prompt”。
- `VALIDATION.md`：合并后记录实际 typecheck、测试数、跳过数、3× 计时套件、diff check；保留历史记录。
- `CLAUDE.md`（未跟踪）：版本 0.6.0；新增 `client/`、`shared/`、recovery/settings/background-tasks；测试计数实际值；行为红线更新；依赖说明 React/RN 为 devDependencies。

## 六、验证门槛

1. `pnpm install`（新增 React/React Native devDeps 与 lockfile）。
2. `pnpm --config.verify-deps-before-run=false typecheck`（含 `tsconfig.client.json`）。
3. `pnpm --config.verify-deps-before-run=false test`：全量通过；记录通过/跳过。
4. 计时关键套件重复 3 次（含 `process-group`、`transport`、`status`、`lifecycle`）。
5. `git diff --check` / `git diff --cached --check`。
6. `git grep` 确认无冲突标记；额度源仍无残留。

## 七、回滚与边界

- 合并中：`git merge --abort`。
- 已提交未推送：`git reset --hard 9ceb5e5`。
- 不推送、不打 tag、不发版。
- 上游恢复功能默认关闭；启用后仍不保证副作用恰好一次，完全静默的合法长思考可能被误判。

## 八、执行记录

- 合并对象：`upstream/main = 58576e0`（v0.5.0–v0.6.0），本地基线 `9ceb5e5`；单分支 `main`。
- 冲突已解决：`package.json`、`server/process-group.ts`、`server/transport.ts`、`tests/lifecycle.test.ts`、`tests/provider-review.test.ts`、`README.md`、`OVERVIEW.md`、`OVERVIEW.zh-CN.md`、`VALIDATION.md`。
- 关键取舍：
  - 保留 `--test-concurrency=4` 与 Windows 启动/清理/路径逻辑。
  - 删除上游 `win32` 抛错；Windows 早退路径补 `usable = false`。
  - 保留本地 `now`（单调预算）/ `wallNow`（CIM 纪元）拆分。
  - 采纳上游英文运行时消息；本地 Windows 专属消息与测试断言同步英文化。
  - 接受 SSE 恢复默认关闭；行为红线已更新为“默认不重发，显式启用后固定续接”。
- 测试适配：
  - `signal-term` 在 `win32` 断言 `exit code 1`，POSIX 断言 `SIGTERM`。
  - 进程组清理错误断言改为 `Could not confirm` / `signal denied by OS`。
  - 平台控制字符断言改为 `control characters`。
- 依赖：`pnpm install` 添加 `@types/react`、`react`、`react-native`；pnpm 仍报告既有 `esbuild` 忽略构建脚本，不影响运行。
- 验证：
  - `pnpm typecheck`（server + client）：通过。
  - 全量测试：32 个文件，416 用例，414 通过，0 失败，2 跳过。
  - 3× 计时/恢复套件：每次 239 用例，237 通过，0 失败，2 跳过。
  - `git diff --check` / `git diff --cached --check`：通过。
- 未推送、未打 tag。合并提交待人工确认。
- 未验证：真实 Google SSE 停滞、安装后的桌面/移动 UI、物理休眠/唤醒、真实账号长会话。
