# Windows 新功能补强（2026-11-29）

## 一、结论

上游 v0.6.0 新增的 SSE 恢复、设置、后台任务保护没有平台专用分支，均复用已移植的 Windows transport / process-group。合并后仅需补：

1. Windows 干净安装可重复性（pnpm 构建脚本审批）。
2. 新功能的 Windows 验证矩阵与边界记录。
3. 删除真实账号 live 测试脚本，保留纯 mock 测试。

不需要新增 Windows 专用恢复/设置代码。

## 二、代码与测试现状

- `server/recovery.ts`、`background-tasks.ts`、`settings-store.ts`、`shared/settings.ts`、`client/*`：无 `process.platform` / `win32` / POSIX 路径假设。
- 恢复取消走公开 ACP `session.cancel`，失败清理走既有 `stopProcessGroup`；Windows 3 阶段清理与 `now`/`wallNow` 拆分保留。
- 现有 `stall-recovery`、`stall-watch`、`recovery-state`、`settings`、`settings-screen` 测试在 Windows 全量运行；全量 416 用例仅 2 个 POSIX wall-clock 用例按设计跳过。
- 因此不重复新增 mock 测试；缺口在真实 `agy.exe`、Paseo Windows 宿主 UI、真实进程清理链路。

## 三、本次落地修改

1. 新增 `pnpm-workspace.yaml`：
   ```yaml
   allowBuilds:
     esbuild: true
   ```
   目的：让干净 Windows 环境 `pnpm install` 不再因 `ERR_PNPM_IGNORED_BUILDS` 返回错误；`esbuild` 是 `tsx` 既有依赖，不新增包。pnpm 11 已不读取 `package.json` 的 `pnpm.onlyBuiltDependencies`，故使用 workspace 配置。
2. `VALIDATION.md` 增加 Windows 新功能验证矩阵：
   - 自动化覆盖（mock，无账号）；
   - 手工验证项（Paseo Windows 客户端、真实 `agy.exe`、真实恢复、设置持久化、media 资源）；
   - 每项标注“已验证/未验证”，未验证不得宣称支持。
3. `CLAUDE.md` 补充验证边界：新功能 Windows mock 覆盖不等于真实宿主/网络验证。
4. 删除真实账号测试脚本 `scripts/live.ts`、`scripts/live-session-cwd.ts` 与 `package.json` 的 `test:live`；同步移除 `README.md`、`CLAUDE.md`、`VALIDATION.md` 中的运行说明。
5. 保留全部 mock 测试；`pnpm test` 不触达 Google 或真实账号。

## 四、手工验证矩阵

| 项 | 方法 | 是否触达 Google |
| --- | --- | --- |
| 设置页渲染/交互 | Windows Paseo → 插件设置，打开 `stall-recovery`，切换开关、改值、保存、重载 | 否 |
| 设置持久化与实时生效 | 重启 daemon；会话中开启/关闭；确认默认关闭 | 否 |
| media 资源 | 插件详情页确认两张截图加载 | 否 |
| 真实 `agy.exe` 正常长会话 | 默认关闭恢复，跑普通会话，确认无误触发 | 是，消耗额度 |
| 后台任务误判 | 开启恢复，运行 >10s 命令，确认后台保护阻止恢复 | 是，消耗额度 |
| 恢复失败清理 | 恢复中强制结束 CLI/断网，验证 Windows 进程树回收 | 是 |

## 五、封号/ToS 风险

- `pnpm test`：全部使用 mock CLI、注入时钟、本地子进程；不访问 Google、不读取账号、不调用额度端点。**不会触发封号。**
- 仓库已删除真实账号 live 脚本与 `test:live`；不再提供任何触达 Google 的自动化测试或验证命令。
- 不再建议人工制造 SSE 停吐、循环重试、并发大量 prompt 或调用 `agy -p /usage`；这些可能被视为异常使用，且上游已因 ToS 移除额度轮询。

## 六、验证门槛

- `pnpm install` 在 Windows 干净环境退出 0。
- `pnpm typecheck`（server + client）。
- `pnpm test` 全量通过；记录跳过项。
- `git diff --check`。
- 不自动执行 live/真实账号/UI 验证；需人工显式授权。

## 七、回滚

- 仅改动 `pnpm-workspace.yaml` / 文档；`git checkout -- VALIDATION.md`（CLAUDE.md、doc 未跟踪，手动恢复），删除 `pnpm-workspace.yaml`。
- 不涉及合并提交、不推送。

## 八、执行记录

- 新增 `pnpm-workspace.yaml`（`allowBuilds: esbuild: true`）；`pnpm install` 退出 0，esbuild postinstall 正常执行，无 `ERR_PNPM_IGNORED_BUILDS`。
- 删除 `scripts/live.ts`、`scripts/live-session-cwd.ts`、`package.json` 的 `test:live`，并从 `tsconfig.json` 移除 `scripts` include。
- `README.md`、`CLAUDE.md`、`VALIDATION.md` 已移除真实账号测试运行说明；`VALIDATION.md` 已加入 Windows 新功能覆盖矩阵与测试安全说明。
- 未执行真实账号、真实 `agy.exe` 停滞恢复、Paseo Windows UI、设置持久化或 media 资源验证；这些保持“未验证”。
- 未新增或修改测试逻辑；现有 recovery/settings/Windows cleanup 测试已在 Windows 全量运行。
- 未提交、未推送。
