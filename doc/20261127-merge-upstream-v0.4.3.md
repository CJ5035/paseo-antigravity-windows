# 合并上游 v0.4.3 实施计划

## 一、需求概述

将 upstream `robbin/paseo-antigravity` 的 6 个新提交（v0.3.5 → v0.4.3，tip `49d0fc1`）合并进本地单分支 `main`（回滚点 `eaad45f`），保留本地 Windows 支持，同时接受上游因 ToS 合规移除套餐额度查询的决策。

成功标准：

- 合并后 `main` 可 `pnpm typecheck`、全量 `pnpm test`、`git diff --check` 全部通过。
- 不残留额度查询实现与注册；Windows 进程清理、启动解析、路径规范化能力保留。
- 文档与代码一致，不夸大 Windows 或额度能力。

**当前状态：仅计划，不执行。** 按项目 `CLAUDE.md` 实施流程，等待用户明确执行指示。

## 二、规范与项目约束

- **SMOM 判定：否。** 纯 TypeScript Paseo 插件，无 `.csproj` / SMOM / SIE 框架痕迹；不适用 SMOM SQL 规范。项目要求保留自动化测试。
- **已读取规范：** `AGENTS.md`（仅 `@CLAUDE.md` 引用）→ `CLAUDE.md`。不存在 `.Codex/rules/`、`rule/`、`rules/`、`规范/` 目录。
- **硬约束：**
  - 单分支 `main`，不新建分支或 worktree。
  - 修改前写实施文档；文档完成不自动执行。
  - 代码修改后必须编译与全量测试通过。
  - 不自动签入；合并提交前展示结果并取得确认。
  - `@getpaseo/plugin` 保持 0.17.3，不升级依赖、不新增运行时包。
  - 隐私边界与行为红线不变（不读私有数据库、不重发 prompt、不调用未文档化端点）。

## 三、涉及文件

| 文件 | 类型 | 处理 |
| --- | --- | --- |
| `server/usage.ts` | 删除 | 接受上游删除；Windows `accountKey` 适配随功能移除 |
| `index.server.ts` | 自动合并 | 仅保留 `registerProvider` |
| `server/process-group.ts` | 冲突 | 冲突为 PowerShell spawn options 误并入；保留本地 spawn 字段，另行改 POSIX `now` 为单调时钟 |
| `server/provider.ts` | 自动合并 | 上游请求级失败隔离、`cwd` 修复；保留本地 `execLaunch`/`getEnv` |
| `package.json` | 自动合并 | 版本 `0.4.3`；保留 `--test-concurrency=4` |
| `paseo-plugin.json` | 自动合并 | `requirements.paseo: ">=0.17.3"`；描述去额度 |
| `tests/usage-hardening.test.ts` | 冲突（modify/delete） | 迁移 2 组非额度测试后删除 |
| `tests/status.test.ts` | 自动合并 | 上游重命名结果 + 本地 Windows 超时放宽；追加迁移测试 |
| `tests/process-group.test.ts` | 冲突 | 保留 Windows 测试；上游单调时钟用例在 win32 跳过 |
| `tests/provider-review.test.ts` | 新增 | 上游新增；win32 信号断言改为退出码 |
| `tests/contribute.test.ts` | 新增 | 直接采用 |
| `tests/manifest.test.ts` | 新增 | 直接采用 |
| `tests/fixture.mjs`、`tests/watch.test.ts` | 自动合并 | 上游移除额度 fixture 分支与相关命名 |
| `README.md`、`OVERVIEW.md`、`OVERVIEW.zh-CN.md` | 冲突 | 以上游为底稿，重加 Windows 内容；保留上游额度下线说明，移除本次已删功能的表述 |
| `VALIDATION.md` | 冲突 | 保留上游记录；重写 Windows 验证章节 |
| `TODO.md` | 自动合并 | 直接采用 |
| `CLAUDE.md` | 本地未跟踪 | 合并后同步版本、平台与模块事实 |

## 四、实施步骤

### 步骤 1：前置检查

1. `git status --short`：确认无已跟踪文件改动；未跟踪的 `.codegraph/`、`AGENTS.md`、`CLAUDE.md`、`doc/` 可保留。
2. 记录回滚点：`ROLLBACK=$(git rev-parse HEAD)`（应为 `eaad45f`）。
3. 刷新上游引用：
   ```bash
   git fetch --no-tags https://github.com/robbin/paseo-antigravity main:refs/remotes/upstream/main
   git rev-parse --short upstream/main
   ```
   预期 `49d0fc1`；若上游已前进，重新评估冲突清单后再继续。

### 步骤 2：合并

```bash
git merge --no-ff --no-commit upstream/main
```

预期冲突：`README.md`、`OVERVIEW.md`、`OVERVIEW.zh-CN.md`、`VALIDATION.md`、`server/process-group.ts`、`server/usage.ts`（modify/delete）、`tests/process-group.test.ts`、`tests/usage-hardening.test.ts`（modify/delete）。出现其他冲突则暂停并记录，不猜测解决。

### 步骤 3：解决冲突

#### 3.1 额度查询下线

- `git rm -f server/usage.ts` 删除该文件（modify/delete 冲突需显式暂存删除）。
- 确认 `index.server.ts` 仅注册 Provider。
- `server/platform.ts` 的 `getEnv` / `mergeEnv` / `execLaunch` **全部保留**：分别仍被 `provider.ts`、`cli-version.ts`、`transport.ts`、`tests/platform.test.ts` 使用。
- `tests/status.test.ts` 由 git 自动合并为上游 5 个 status 测试 + 本地 Windows 超时放宽，已确认无 `Usage` 引用；合并后复查文件即可。

#### 3.2 `server/process-group.ts`

- import 同时保留 `child_process`、`fs`、`path`、`timers/promises`、`perf_hooks`。
- 唯一冲突位于 `listWindowsProcesses()` 的 `spawn` options（约 370–383 行）：上游把 POSIX `stopGroup` 的 `signal` / `sleep` / `now` 块错误并入此处。解决时**保留本地 `env` / `stdio` / `windowsHide`**，丢弃这三行上游内容；不要取上游侧，否则 PowerShell spawn options 会被塞入无关字段。
- 冲突解决后，手动把 `stopProcessGroup` 的 **POSIX** 分支：
  ```ts
  now: Date.now,
  ```
  改为：
  ```ts
  now: () => performance.now(),
  ```
  这是上游 v0.4.1 的实际修复；合并树默认会遗漏它。
- **Windows 分支保持 `now: Date.now`，不要改单调时钟。** Windows Phase 3 在 `deadObservedAt = ops.now()` 之后与 `rootExitedAt()` 返回的纪元毫秒做 `Math.min`，再供 `findWindowsDescendants` 过滤；单调值会让所有 CIM 行被判定为 root 退出后创建，Phase 3 孤儿清扫失效（Windows 集成测试会失败）。如未来要改，必须同步重构该时间基准，不属于本次合并。
- `spawnedAt: options.spawnedAt ?? Date.now()` 保持 `Date.now()`：该值是纪元毫秒，需与 CIM `CreationDate` 比较；`rootExitedAt` 回调同理。
- 不改动其余 Windows 清理逻辑与现有测试 mock。

#### 3.3 测试适配

1. `tests/process-group.test.ts` 的 import 块冲突：最终 import 同时保留本地 `spawn` 及 `stopGroup` / `stopProcessGroup` / `stopWindowsTree` / `findWindowsDescendants` / `parseWindowsCreationDate` / `WindowsProcessInfo` / `WindowsTreeOps`，并加入上游 `performance`（`node:perf_hooks`）。
2. 同文件：上游新增的 `owned process cleanup ignores wall-clock jump` 用例依赖 POSIX `process.kill(-pid)`，在 Windows 会走真实 `taskkill`/CIM。加跳过选项：
   ```ts
   test(`owned process cleanup ignores wall-clock jump ${jump}`, {
     skip: process.platform === "win32"
       ? "POSIX process-group path; Windows cleanup spawns taskkill/CIM"
       : false,
   }, async t => { /* 上游用例原样 */ });
   ```
   Node `test` 的 `skip` 选项与 `tests/platform.test.ts` 现有 `{ skip: process.platform !== "win32" }` 用法一致，不引入新测试框架。
   保留本地全部 Windows 集成测试。
3. `tests/provider-review.test.ts`：上游 `signal` 场景在 Windows 实测子进程退出为 `code=1, signal=null`，诊断文本为 `退出码 1`，不会出现 `信号 SIGTERM`。改为平台判定：
   ```ts
   const signalFailure = process.platform === "win32"
     ? /退出码 1/
     : /信号 SIGTERM/;
   ```
   同时用于 `open failure retains transport root cause` 与 `concurrent failures ...` 两处断言。
4. `tests/usage-hardening.test.ts`：上游删除该文件，但其中两组测试与额度无关，需保留覆盖：
   - `installation failure and cancellation have safe diagnostics`
   - `shared version parsing` 循环
   追加到 `tests/status.test.ts` 末尾；迁移时把原 `launch(code, env)` 直接改写成 `command: process.execPath, args: ["-e", code, "--", "acp"], env: {}, resolved: true`，并新增 `cliVersion` 导入。完成后 `git rm -f tests/usage-hardening.test.ts` 删除该文件。
5. 不修改 `tests/contribute.test.ts`、`tests/manifest.test.ts`；二者无平台依赖。

#### 3.4 文档

- `README.md`：
  - 以上游 v0.4.3 为底稿，保留 ACP-only 描述、`Important: Quota queries removed in v0.4.0`、`Paseo >=0.17.3`。
  - 进程清理表格行与工程细节段：在上游措辞后追加 Windows 3 阶段清理说明。
  - Requirements OS 改为 macOS / Linux / Windows；保留 `.exe` 与 `.cmd`/`.bat` 支持。
  - 环境复用条目只保留 Windows 大小写不敏感查找，删除 usage account key（`ANTIGRAVITY_HOME` / `USERPROFILE` 解析）表述。
  - 保留 Windows 路径规范化与 Windows 已知边界条目。
- `OVERVIEW.md` / `OVERVIEW.zh-CN.md`：
  - 保留上游「与内置 Provider 对比」结构、v0.4.3 状态检查条目与额度下线段落。
  - 进程清理行合并 Windows 说明；Requirements 增加 Windows；隐私段落采用上游措辞（不含用量查询），追加 Windows 边界句。
- `VALIDATION.md`：
  - 顶部章节改为 `Unreleased: Windows support + upstream v0.4.3 merge`。
  - 移除现有 Windows 小节中的 `server/usage.ts`、usage account key 表述与实时额度查询结果，注明额度数据源已按上游 v0.4.0 移除。
  - 把 “POSIX `stopGroup` ... unchanged” 更新为「清理逻辑不变，默认计时源改为 `performance.now()`」。
  - 计时套件中的 `tests/status-usage.test.ts` 改为 `tests/status.test.ts`。
  - 记录合并后实际测试文件数（预期 27）、通过数与跳过数；Windows 下 wall-clock 用例预期跳过 2 个，需单独列出。
  - 保留上游 0.4.3 / 0.4.0 / 0.3.5 历史记录原文。
- `CLAUDE.md`（未跟踪，不纳入合并提交）：
  - 版本 v0.3.4 → v0.4.3；仓库用途与目录结构移除 `usage.ts` / UsageSource。
  - `server/process-group.ts` 的描述由「POSIX 进程组回收」改为「POSIX 进程组与 Windows 进程树回收」。
  - Paseo 兼容范围改为 `>=0.17.3`。
  - 平台现状改为 Windows 已支持，并更新 Windows 设计文档的“进行中”措辞。
  - 测试计数按实际结果更新。

#### 3.5 暂存冲突解决结果

- 只暂存已跟踪文件与显式新增文件，**不要用 `git add -A`**：`.codegraph/`、`AGENTS.md`、`CLAUDE.md`、`doc/` 必须保持未跟踪、不得进入合并提交。
  ```bash
  git add README.md OVERVIEW.md OVERVIEW.zh-CN.md VALIDATION.md \
    server/process-group.ts tests/process-group.test.ts \
    tests/provider-review.test.ts tests/status.test.ts
  ```
- 上游新增且无冲突的 `tests/contribute.test.ts`、`tests/manifest.test.ts` 已由 merge 暂存；`git status` 确认无未合并路径（`UU`/`AA`/`DU`/`UD`）。

### 步骤 4：验证

1. `git grep -n -e "<<<<<<<" -e ">>>>>>>" -- '*.ts' '*.md'`：无冲突标记。
2. `git grep -n -e "registerUsageSource" -e "server/usage" -- index.server.ts server`：实现层无额度源残留。再运行 `git grep -n "registerUsageSource" -- tests`，预期仅命中 `tests/contribute.test.ts` 的“不得注册”守卫与注释。
3. `pnpm typecheck`
4. `pnpm test`：全量通过；记录测试文件数、通过数、跳过数与失败数。Windows 下 wall-clock 用例预期 skip 2，不得计入通过。
5. 重复计时关键套件 3 次：
   ```powershell
   for ($i = 1; $i -le 3; $i++) {
     node --import tsx --test tests/transport.test.ts tests/transport-regression.test.ts tests/stream-pressure.test.ts tests/stop-pressure.test.ts tests/status.test.ts tests/lifecycle.test.ts
     if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
   }
   ```
6. `git diff --check` 与 `git diff --cached --check`：均无空白错误。
7. `git status --short` 与 `git diff --cached --stat` 复核，确认无计划外文件改动、无未跟踪文件被暂存。

若出现其他平台失败，只做最小平台适配，保持上游语义；把原因与处理写入 `VALIDATION.md`。

### 步骤 5：提交

- 展示 `git diff --cached`（或合并暂存内容）、测试结果与文件清单。
- 经用户确认后执行：
  ```bash
  git commit -m "merge: upstream v0.4.3 (ACP-only, cleanup clock hardening)"
  ```
- 不推送、不打 tag、不发布。

## 五、回滚

- 合并进行中：`git merge --abort`。
- 已生成合并提交且未推送：`git reset --hard eaad45f`（即步骤 1 记录的 `$ROLLBACK`）；未跟踪的 `doc/`、`CLAUDE.md` 等文件不受影响。
- 不通过强制推送回滚远端（本计划不涉及推送）。

## 六、明确不做

- 不恢复额度查询，不新增 PTY / 私有 API 回退。
- 不新增本地版本后缀（保持上游 `0.4.3`），不发版。
- 不升级依赖、不改 `@getpaseo/plugin` 版本。
- 不重构无关代码、不改 Windows 清理算法、不动 `platform.ts` 现有 helper。
- 不新建分支、worktree 或额外 remote 配置；上游仅通过一次性 fetch 到 `upstream/main` 引用。
- 不自动执行本计划。

## 七、已知风险

- Windows 清理预算仍使用 `Date.now()`，因为 Phase 3 必须与 CIM 的纪元 `CreationDate` 比较；这与上游仅针对 POSIX 默认计时源的单调时钟修复不冲突。上游 wall-clock 测试在 Windows 跳过，属已记录的覆盖缺口。
- `code=1` 是当前 Windows / Node 22 下 `SIGTERM` 终止子进程的实测行为；若 Node 运行时变更，测试需同步调整。
- 若上游在本次执行前继续提交，冲突集合可能变化，必须重新抓取并复核。
