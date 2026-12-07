# CLAUDE.md — better-paseo-antigravity

## 仓库用途

Paseo 插件 `better-paseo-antigravity`（v0.10.0）：将 Google 官方 Antigravity CLI（`agy acp`）封装为强化的 ACP Provider 与套餐额度数据源，专注长会话可靠性（可靠取消、进程清理、休眠唤醒恢复、历史回放、真实错误诊断），并提供默认关闭、可在插件设置中开启的 SSE 静默自动恢复。纯 TypeScript ESM，Windows 侧通过内置 PowerShell `Add-Type` 编译一个极小的 Job Object 辅助程序，不引入运行时 npm 包或原生模块。Git 管理（非 TFS）。

## 目录结构

- `index.server.ts` — 服务端入口，注册默认 Provider 与可选自定义 Provider、`stall-recovery` / `usage-quota` / `mcp-lazy-proxy` 设置与 UsageSource；`index.client.tsx` — 客户端设置页入口
- `server/` — 核心逻辑：`provider.ts`（注册/启动/恢复协调）、`transport.ts`（stdio 传输/背压/EOF）、`watch.ts`（turn/cancel/Stop/停滞资格状态机）、`recovery.ts`（SSE 停滞恢复协调器）、`background-tasks.ts`（后台任务保护）、`settings-store.ts`（三设置持久化）、`usage.ts`（套餐额度查询）、`mcp-proxy.ts`（可选 Paseo MCP 懒加载代理：会话级回环 HTTP 监听）、`mcp-tools.ts`（代理的工具暴露与搜索纯逻辑）、`meta-tool-calls.ts`（把代理的 `tool_call` 还原为真实 Paseo 工具后再交给 watch/SDK）、`catalog-cache-key.ts`（catalog 共享身份）、`process-group.ts`（POSIX 进程组回收）、`windows-job.ts`（Windows Job Object 辅助程序：编译、缓存、启动）、`vendor.ts`、`session-cwd.ts`、`tool-calls.ts`、`tool-results.ts`、`load-boundary.ts`、`cli-version.ts`、`activity.ts`
- `shared/` — 设置 schema 与默认值；`client/` — React Native 设置页与文案
- `tests/` — `node:test` 测试（Windows 实测：基线 731 个用例，724 通过 / 7 个平台边界跳过；SDK 0.18.2 全量 756 个，748 通过 / 8 个跳过），含 MCP 懒加载代理（`mcp-tools` / `mcp-proxy` / `meta-tool-calls` / `mcp-proxy-session` / `mcp-proxy-settings`）与自定义 provider（`custom-provider`）测试及其 fixture（`mcp-proxy-fixture.mjs`、`custom-wrapper-fixture.mjs`），全部使用 mock CLI 与本地子进程，不访问真实账号；另有独立 `tests/sdk-current/`（SDK 0.18.2）用于问题卡片与 Stop 压力测试
- `scripts/` — 已移除真实账号 live 脚本；仓库不再提供 `test:live`
- `docs/` — 设计文档：`acp-stall-recovery.md`（历史停止兜底方案）、`sse-stall-recovery.md`（SSE 停滞恢复定版）、`catalog-discovery.md`（catalog 共享）、`superpowers/specs/`（Windows 支持设计稿，已被 Job Object 方案取代，文档内已加 superseded 说明）
- `VALIDATION.md` — 每个版本的测试矩阵与验证记录，发布前必须更新

## 常用命令

```bash
pnpm install
pnpm typecheck        # tsc --noEmit + tsc -p tsconfig.client.json --noEmit
pnpm test             # node --import tsx --import ./tests/windows-helper.setup.ts --test --test-concurrency=4 tests/*.test.ts
pnpm --dir tests/sdk-current install --ignore-workspace --frozen-lockfile --ignore-scripts
pnpm test:questions   # SDK 0.18.2 问题卡片 + Stop 压力
pnpm test:current     # SDK 0.18.2 全量回归
git diff --check      # 提交前检查
```

改动完成的门槛：`pnpm typecheck` + 全量 `pnpm test` + `git diff --check` 全部通过。计时关键用例需重复运行验证。无 lint 配置。

## 分支策略

- **固定单分支 `main`**：不新建功能、修复、试验或上游合并分支，所有提交直接落在 `main`。
- 不创建 worktree 或临时分支作为隔离手段；需要暂存改动时使用 `git stash`，完成后仍在 `main` 上提交。
- 该规则同样适用于 Windows 支持等大改动：不再拆分支，直接演进 `main`。
- 推送、强推等对外操作仍需人工确认后执行。

## 实施流程

- 需要修改时，先在 `doc/` 下创建或修改实施文档（命名 `yyyymmdd-xxxx.md`），完成分析、冲突处理方案与验证门槛。
- 实施文档写完后**不询问是否执行，也不自动执行**：默认停在计划阶段，等待用户明确指示后再动手。
- 未获得明确执行指示前，只做分析与文档，不改代码、不合并、不提交、不推送。

## 架构边界与约定

- **测试先行（红/绿）**：修复缺陷时先写能复现问题的失败测试，再修复使其通过；不将模拟通过写成真实事故已解决。
- **测试不访问真实账户**；mock CLI 通过 fixture 注入，provider 支持依赖注入（`checkVersion`、limits 等测试选项）。
- **依赖纪律**：`@getpaseo/plugin` 锁定 0.17.3（Paseo 兼容范围 `>=0.17.3`）；React / React Native 仅为客户端设置页的 devDependencies。`tests/sdk-current/` 独立锁定 0.18.2，仅用于测试，不进入根依赖。不升级核心依赖、不新增运行时 npm 包、不引入 N-API/原生模块。例外：Windows 的 Job Object 辅助程序通过内置 PowerShell `Add-Type` 动态编译一段嵌入的 C# 源码（`server/windows-job.ts`），这是刻意的平台设计，不是对本条纪律的违反——不检入预编译二进制，不新增 npm 依赖。
- **隐私边界**：插件自建日志仅使用显式 allowlist 标量字段；正文、思考、工具名/参数/结果、路径、原始 stderr、授权 URL 一律不得进入日志。未知 method 归类为 `other`。
- **行为红线**：默认不自动重发 prompt、不因静默终止会话、不旁路写 stdin、不读私有会话数据库、不调用未文档化端点。**例外**：用户显式启用 `stall-recovery` 设置后，插件可按固定防重复提示进行有界续接（默认关闭，最多 0–10 次，默认 3），永不重发原始 prompt 或附件。详见 `TODO.md` 与 `docs/sse-stall-recovery.md`。另：`mcp-lazy-proxy` 设置默认关闭；设置尚未加载、读取失败或内容非法时按关闭处理（fail-closed），此时 `session.open` 保持原样，不启动代理。
- **vendor 映射**：`vendor.ts` 保留官方 Paseo 适配器的能力映射，不得削减；显式 `kind` 字段优先于推断；ACP 未提供该字段时，已知内置命令名归为 `command`，其余归为 `skill`。
- **自定义 provider**：`better-paseo-antigravity-custom`（`CUSTOM_PROVIDER_ID`，`requiresConfiguration: true`，仅在用户于 `agents.providers` 中配置后启用）与默认 provider 共用同一份 `stall-recovery` 设置与 `mcpProxyStore`，catalog 缓存身份按 provider id 独立（`createCatalogCacheKey(id)`）；usage 数据源在会话级同时支持这两个 provider，其他 provider 不返回数据；带 `--app-data-dir`（及 `--gemini-dir`、`--cli_dir_name`）的 ACP 启动命令查询 usage 时仍抛错拒绝，绝不静默回退去查询默认账号。
- **导入风格**：相对导入带 `.ts` 扩展名（`allowImportingTsExtensions`）；zod 校验外部输入；TS strict + ES2022 + ESM。
- **平台现状**：支持 macOS / Linux / Windows。POSIX 使用进程组信号（`SIGTERM` → 1 秒宽限 → `SIGKILL`）；Windows 使用 `server/windows-job.ts` 中的 Job Object 辅助程序——通过内置 PowerShell `Add-Type` 编译一次（按源码哈希缓存，首次约 1 秒，后续复用约 60ms），CLI 在该 Job 内启动，`KILL_ON_JOB_CLOSE` 使 Stop 或 CLI 退出时整棵进程树（含孤儿）被一并终止，辅助程序准备失败是硬失败，不回退到 `taskkill`。平台相关逻辑集中在 `platform.ts` / `process-group.ts` / `windows-job.ts` / `session-cwd.ts`，其余模块保持平台无关——历史 Windows 设计稿见 `docs/superpowers/specs/2026-11-25-windows-support-design.md` 与 `docs/superpowers/plans/2026-11-26-windows-support.md`（已被 Job Object 方案取代，文档内已加 superseded 说明）。

## 修改前必读

- 触碰取消/停止/传输路径：先读 `docs/acp-stall-recovery.md` 的状态机与测试门槛，再读 `VALIDATION.md` 对应版本的边界声明。
- 触碰停滞恢复/设置/后台保护：先读 `docs/sse-stall-recovery.md`，确认默认关闭、门禁、续接上限与隐私边界。
- 触碰 catalog 共享：先读 `docs/catalog-discovery.md`，确认支持的命令形状与保守回退规则。
- 版本发布或行为变更：同步更新 `README.md`、`OVERVIEW.md`（中英双语）、`VALIDATION.md`，测试计数与实际一致。
- 描述可观察行为时不得过度承诺（如"Stop 恒定 5 秒内完成"），遵循现有文档的精确措辞风格。
