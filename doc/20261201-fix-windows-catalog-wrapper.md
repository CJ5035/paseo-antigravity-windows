# Windows Catalog Wrapper 共享修复实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 catalog 共享只适用于直接官方 CLI（`agy` / `agy.exe`），`.cmd` / `.bat` wrapper 保持 per-target 探测；补齐 Windows `.cmd` usage 测试并同步文档。

**Architecture:** 收窄 `isAgyCommandName` 允许集合；调整 catalog discovery 测试，明确 wrapper fallback；在 Windows-only usage 测试中覆盖 `.cmd` + `prepareLaunch` + 进程清理路径。不新增运行时依赖，不访问真实账号。

**Tech Stack:** TypeScript ESM、Node.js `node:test`、`@getpaseo/plugin` 0.17.3；问题卡片测试使用隔离的 0.18.2。

**Spec:** 上游 v0.7.1 `server/catalog-cache-key.ts` 注释与 `docs/catalog-discovery.md`；本地 review 结论。

## Global Constraints

- 非 SMOM 项目：纯 TypeScript Paseo 插件，不适用 SMOM SQL/事务规范。
- 固定单分支 `main`；不新建分支或 worktree。
- 测试只用 mock CLI / 本地子进程；禁止真实账号、`test:live`、live 脚本。
- 根依赖保持 `@getpaseo/plugin` 0.17.3；SDK 0.18.2 仅用于 `tests/sdk-current`。
- 不新增运行时依赖、不改锁文件根依赖。
- 每次提交前必须得到用户明确确认；计划阶段不执行任何修改。
- 完成后门槛：`pnpm typecheck` + `pnpm test` + `pnpm test:questions` + `pnpm test:current` + 3× 关键套件 + diff check。

## Review Focus

1. **同参数 `.cmd` wrapper 跨 workspace**：必须不共享 catalog，每个 target 独立 `session/new`。
2. **`.bat` / 大写 `.CMD` wrapper**：同上，必须拒绝；`AGY.EXE` 仍接受。
3. **直接 `agy.exe`**：可共享；大小写不敏感匹配，但不得接受 `agy.exe.bak`。
4. **wrapper + 相对路径环境变量**：保持现有保守 fallback，不建立共享 key。
5. **Windows 官方安装实际是 `agy.cmd`**：功能必须正常，只失去共享优化；文档需说明。

---

### Task 1: 收窄 catalog 直接命令识别

**Files:**
- Modify: `server/catalog-cache-key.ts:16`
- Test: `tests/catalog-windows.test.ts`

**Interfaces:**
- Consumes: `isAgyCommandName(name: string): boolean`、`getCatalogCacheKey({ scope, cwd?, launch })`
- Produces: 允许集合仅 `agy` / `agy.exe`；`.cmd` / `.bat` 返回 `false`，对应 cache key `undefined`

- [ ] **Step 1: 写失败测试**

在 `tests/catalog-windows.test.ts` 把现有 “official agy command names include Windows launch shapes” 替换为：

```ts
test("catalog sharing is limited to direct official commands", () => {
  for (const name of ["agy", "AGY.EXE", "agy.exe"])
    assert.equal(isAgyCommandName(name), true, name);
  for (const name of ["agy.cmd", "agy.bat", "AGY.CMD", "not-agy.exe", "agy.exe.bak"])
    assert.equal(isAgyCommandName(name), false, name);
});

test("getCatalogCacheKey rejects cmd and bat wrappers", async () => {
  const base = process.platform === "win32" ? "C:\\tools" : "/opt/bin";
  for (const name of ["agy.cmd", "agy.bat"]) {
    const launch = { command: `${base}/${name}`, args: ["acp"], env: {} };
    assert.equal(await getCatalogCacheKey({ scope: "global", launch }), undefined);
  }
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --import tsx --test tests/catalog-windows.test.ts`
Expected: FAIL — `.cmd` / `.bat` 当前返回 `true`，且 cache key 非 `undefined`。

- [ ] **Step 3: 修改允许集合**

`server/catalog-cache-key.ts:16`：

```ts
const agyCommandNames = new Set(["agy", "agy.exe"]);
```

保留注释，并在集合上方补一行：

```ts
// `.cmd`/`.bat` are wrappers, not the direct official binary; keep them target-scoped.
```

- [ ] **Step 4: 运行确认通过**

Run: `node --import tsx --test tests/catalog-windows.test.ts`
Expected: PASS，3 tests（命令名、wrapper 拒绝、`.exe` 身份）。

- [ ] **Step 5: 提交（需用户确认）**

```bash
git add server/catalog-cache-key.ts tests/catalog-windows.test.ts
git commit -m "fix: keep cmd and bat catalog wrappers target-scoped"
```

---

### Task 2: Catalog discovery 增加 wrapper fallback 覆盖

**Files:**
- Modify: `tests/catalog-discovery.test.ts`
- Test: `tests/catalog-discovery.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `.cmd`/`.bat` 返回 `undefined`；`fixture()` / `host()` / `setup()` 现有测试辅助
- Produces:
  - `fixture(options?: { wrapper?: boolean })`
  - 共享测试在 `win32` 跳过
  - 新增 `cmd wrapper retains target-scoped discovery` 测试

- [ ] **Step 1: 扩展 fixture 支持 wrapper 模式**

将 `fixture()` 改为 `fixture(options: { wrapper?: boolean } = {})`：

- `options.wrapper === true` 时：
  - Windows：命令名为 `agy.cmd`，内容仍为 `"<node>" "<script>" %*`
  - POSIX：命令名为 `agy.cmd`，内容为 `#!<node>\n<mock>` 并 `mode: 0o755`
- 默认仍保持现有行为：POSIX 为 `agy`；Windows 为 `agy.cmd`（Windows 无法直接构造 `agy.exe` mock）。

- [ ] **Step 2: 共享测试仅 POSIX 运行**

给 `equivalent targets coalesce real SDK mock discovery...` 增加：

```ts
{ skip: process.platform === "win32" ? "cmd wrapper is target-scoped on Windows" : false, timeout: 20000 }
```

- [ ] **Step 3: 新增 wrapper fallback 测试**

```ts
import { getCatalogCacheKey } from "../server/catalog-cache-key.ts";

test("cmd wrapper retains target-scoped discovery", { timeout: 20000 }, async t => {
  const f = fixture({ wrapper: true });
  const h = host(f.launch);
  t.after(async () => {
    await h.close();
    rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  assert.equal(await getCatalogCacheKey({ scope: "global", launch: f.launch }), undefined);
  assert.equal(
    await getCatalogCacheKey({
      scope: "global",
      launch: { ...f.launch, env: { ...f.launch.env, HOME: "./relative" } },
    }),
    undefined,
  );
  await Promise.all(f.targets.map(target => h.load(target)));
  assert.equal(f.rows().filter(r => r.method === "session/new").length, 4);
});
```

说明：Windows 直接 `.exe` 的完整 discovery 共享没有真实 mock 可执行文件；保留 `catalog-windows` 的 key 单测，完整 `.exe` 行为留给真实 CLI/宿主验证。

- [ ] **Step 4: 运行确认**

Run: `node --import tsx --test tests/catalog-discovery.test.ts`
Expected: PASS（POSIX 共享测试保留；Windows 跳过共享、wrapper fallback 通过）。

- [ ] **Step 5: 提交（需用户确认）**

```bash
git add tests/catalog-discovery.test.ts
git commit -m "test: cover target-scoped cmd wrapper catalog discovery"
```

---

### Task 3: 增加 Windows `.cmd` 额度查询测试

**Files:**
- Modify: `tests/usage-windows.test.ts`
- Test: `tests/usage-windows.test.ts`

**Interfaces:**
- Consumes: `Usage`、`Usage.registration()`；`prepareLaunch` 的 `.cmd` 路径
- Produces: Windows-only 成功路径测试：`.cmd` wrapper → quota JSON → `status: "available"`

- [ ] **Step 1: 写失败测试**

在 `tests/usage-windows.test.ts` 增加（仅 `win32`）：

```ts
test("usage runs through a .cmd wrapper", {
  skip: process.platform !== "win32" ? "Windows .cmd wrapper" : false,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agy-usage-cmd-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "quota.cjs");
  const quota = {
    status: "SUCCESS",
    command: { name: "usage", data: { groups: [{
      name: "Gemini models",
      buckets: [{ id: "5h", name: "5h", window: "5h", remaining_fraction: 0.75 }],
    }] } },
  };
  await writeFile(script, `console.log(JSON.stringify(${JSON.stringify(quota)}));`);
  const cmd = join(dir, "agy.cmd");
  await writeFile(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  const source = new Usage().registration();
  const [account] = await source.discover({
    kind: "global",
    launch: { command: cmd, args: ["acp"], env: {} },
  });
  const report = await source.fetch(account!.input);
  assert.equal(report.status, "available");
  if (report.status === "available") assert.equal(report.windows.length, 1);
});
```

不要在 `.cmd` 里内联 `-e "console.log(...)"`：JSON 引号会被 `cmd.exe` 解析破坏。必须用单独 `.cjs` 文件。

需要的 imports：`mkdtemp`/`writeFile`/`rm` from `node:fs/promises`，`tmpdir`、`join`，`Usage`。

- [ ] **Step 2: 运行当前代码**

Run: `node --import tsx --test tests/usage-windows.test.ts`
Expected: 记录结果。若 `.cmd` 已可通过，本测试作为回归覆盖保留；若失败，执行 Step 3。不得通过新增 skip 让其“通过”。

- [ ] **Step 3: 若失败，修最小实现**

优先检查：

- `server/usage.ts` 的 Windows `prepareLaunch` 调用；
- `.cmd` 参数编码是否被 `ComSpec` 正确转发；
- `Usage` 默认 settings store 是否允许查询。

不要改 POSIX 分支，不要新增依赖。

- [ ] **Step 4: 运行确认通过**

Run: `node --import tsx --test tests/usage-windows.test.ts`
Expected: PASS（Windows）且 `skip` 计数不增加。

- [ ] **Step 5: 提交（需用户确认）**

```bash
git add tests/usage-windows.test.ts server/usage.ts
git commit -m "test: cover Windows cmd usage query"
```

---

### Task 4: 文档同步

**Files:**
- Modify: `VALIDATION.md` 顶部 Windows 适配说明
- Modify: `doc/20261201-merge-upstream-v0.7.1.md`
- Modify: `README.md` / `OVERVIEW.md` / `OVERVIEW.zh-CN.md`（catalog 段）
- Test: 文档无自动化测试；用 grep 验证

**Interfaces:**
- Consumes: Task 1–3 的最终行为
- Produces: 文档明确“仅 `agy`/`agy.exe` 共享；`.cmd`/`.bat` per-target；Windows `.cmd` usage 已测/未验证边界”

- [ ] **Step 1: 更新 VALIDATION**

把“catalog cache identity accepts `agy.exe`/`agy.cmd`/`agy.bat`”改为：

```text
catalog cache identity accepts `agy`/`agy.exe` only; `.cmd`/`.bat` wrappers retain target-scoped discovery. Windows `.cmd` usage success path is covered by a mock CLI test.
```

并记录实际测试计数。

- [ ] **Step 2: 更新合并文档**

`doc/20261201-merge-upstream-v0.7.1.md` 的 Windows 适配条目同步同一措辞。

- [ ] **Step 3: 更新 README/OVERVIEW（中英）catalog 段**

在 README `Shared catalog discovery` 段与 OVERVIEW / OVERVIEW.zh-CN 对应段补一句：

```text
`.cmd`/`.bat` wrappers are not treated as the direct official binary and keep per-target discovery.
```

中文对应：

```text
`.cmd`/`.bat` 包装脚本不视为直接官方二进制，保持按 target 独立发现。
```

- [ ] **Step 4: 验证无旧说法**

Run:

```bash
git grep -n -e "agy.cmd.*agy.bat" -e "accepts.*cmd" README.md OVERVIEW.md OVERVIEW.zh-CN.md VALIDATION.md doc/20261201-merge-upstream-v0.7.1.md
```

Expected: 仅出现“拒绝/不共享”语义，无“接受 `.cmd`/`.bat`”旧描述。

- [ ] **Step 5: 提交（需用户确认）**

```bash
git add README.md OVERVIEW.md OVERVIEW.zh-CN.md VALIDATION.md doc/20261201-merge-upstream-v0.7.1.md
git commit -m "docs: document wrapper-scoped catalog discovery"
```

---

### Task 5: 最终验证门禁

**Files:**
- No source changes.

**Interfaces:**
- Consumes: Task 1–4
- Produces: 可交付的验证结果

- [ ] **Step 1: 全量基线**

```bash
pnpm typecheck
pnpm test
```

Expected: typecheck 0；测试 0 失败，记录 pass/skip。

- [ ] **Step 2: SDK 0.18.2 套件**

```bash
pnpm --dir tests/sdk-current install --ignore-workspace --frozen-lockfile --ignore-scripts
pnpm test:questions
pnpm test:current
```

Expected: `test:questions` 全通过；`test:current` 0 失败。

- [ ] **Step 3: 3× 关键套件**

PowerShell（项目主 shell）：

```powershell
for ($i = 1; $i -le 3; $i++) {
  node --import tsx --test tests/catalog-cache-key.test.ts tests/catalog-windows.test.ts tests/catalog-discovery.test.ts tests/usage.test.ts tests/usage-windows.test.ts
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
```

Expected: 每次 0 失败。

- [ ] **Step 4: Diff 检查**

```bash
git diff --check
git diff --cached --check
```

Expected: 无输出，退出 0。

- [ ] **Step 5: 提交（需用户确认）**

如前面任务已提交，本任务不产生新提交；若合并为单个提交：

```bash
git add server/catalog-cache-key.ts tests/catalog-windows.test.ts tests/catalog-discovery.test.ts tests/usage-windows.test.ts README.md OVERVIEW.md OVERVIEW.zh-CN.md VALIDATION.md doc/20261201-merge-upstream-v0.7.1.md doc/20261201-fix-windows-catalog-wrapper.md
git commit -m "fix: keep Windows catalog wrappers target-scoped and cover cmd usage"
```
