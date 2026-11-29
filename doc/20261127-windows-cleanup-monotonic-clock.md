# Windows 清理时钟硬化（双时钟拆分）实施计划

## 一、需求概述

上游 v0.4.3 合并后，POSIX `stopGroup` 已按上游 v0.4.1 改用 `performance.now()` 单调时钟，但 Windows `stopWindowsTree` 仍以 `Date.now()` 同时承担两类职责：

1. **预算 / 截止时间**（`deadline`、`remaining()`、`pollUntil`）；
2. **Phase 3 PID 复用判断**（`deadObservedAt` 与 CIM `Win32_Process.CreationDate`、`rootExitedAt()` 的纪元毫秒比较）。

墙钟被调整（NTP、手动改时等真实时钟调整）会破坏第 1 类职责：前跳达到剩余预算时 `remaining() <= 0`，截断 Phase 1 宽限，跳过 Phase 2 `taskkill` 与 Phase 3 孤儿清扫，并可能误报 `UNVERIFIED_CLEANUP_ERROR`；后跳会拉长剩余预算和进行中的轮询等待，清理可能超出 `README.md:32` 与 `VALIDATION.md:6` 所述的 6 秒默认关闭预算。`Date.now()` 返回 UTC 纪元毫秒，时区设置本身不影响该值。上游墙钟跳变用例在 Windows 被跳过，覆盖缺口恰好落在唯一仍使用墙钟的平台。

目标：把 Windows 清理的**预算时钟**改为单调时钟，同时保留 Phase 3 的**墙钟纪元**比较基准。

成功标准：

- `stopWindowsTree` 的预算 / 截止时间不受 `Date.now()` 跳变影响。
- Phase 3 仍能正确识别并清理 CIM 快照中的孤儿后代（不得因单调值被误判为“root 退出后创建”）。
- 新增用例在 Windows 上覆盖墙钟前跳；后跳拉长预算同样源于 `now` 接线、由同一修复消除，不另设用例（理由见 5.2 用例 B 说明）。现有 Windows 集成用例与 POSIX 用例行为不变。
- `pnpm typecheck`、全量 `pnpm test`、`git diff --check` 全部通过（本机 pnpm 命令按第八节加 `--config.verify-deps-before-run=false`）。

**当前状态：仅计划，不执行。** 按项目 `CLAUDE.md` 实施流程，等待用户明确执行指示。

文中行号均指实施前 `c2838dd` 的文件内容；实施步骤插入代码后行号会后移，执行时以所引代码内容为准。

## 二、规范与项目约束

- **SMOM 判定：否。** 纯 TypeScript Paseo 插件，不适用 SMOM SQL 规范；保留自动化测试。
- **已读取规范：** `AGENTS.md`（仅 `@CLAUDE.md` 引用）→ `CLAUDE.md`。无 `.Codex/rules/`、`rule/` 等目录。
- **停止路径必读：** `CLAUDE.md` 要求触碰停止路径前阅读 `docs/acp-stall-recovery.md` 与 `VALIDATION.md` 边界声明。前者的状态机不涉及清理时钟来源，其测试门槛（全量 typecheck / test / diff check、计时关键用例重复运行）已纳入第八节；`VALIDATION.md` 的 Windows 已知边界不受本变更影响。
- **硬约束：**
  - 单分支 `main`，不新建分支或 worktree。
  - 修改前写实施文档；文档完成不自动执行。
  - 测试先行（红/绿）：先取得失败证据，再修复。
  - 代码修改后必须编译与全量测试通过。
  - 不自动签入；提交前展示结果并取得确认。
  - `@getpaseo/plugin` 保持 0.17.3，不升级依赖、不新增运行时包。
  - 不改变 `findWindowsDescendants` 算法、CIM 查询方式或现有预算 / grace 默认值。

### Dedupe Ticket

- **Intent signature:** 为 `WindowsTreeOps` 增加一个墙钟纪元读取方法，使清理预算使用单调时钟、Phase 3 继续使用纪元时间。
- **Queries:**（本机 PowerShell 无 `grep`，统一用 `git grep`）
  - `git grep -n -w now -- server/process-group.ts`
  - `git grep -n "WindowsTreeOps" -- server tests`
  - `git grep -n -F "stopProcessGroup(" -- server tests`
  - `git grep -n -e rootExitedAt -e spawnedAt -- server`
- **Top matches:**
  - `server/process-group.ts:30`（`WindowsTreeOps.now`）
  - `server/process-group.ts:169-175,232,459`（预算与 Phase 3 共用同一时钟）
  - `server/transport.ts:101,142-146`（纪元 `spawnedAt` / `rootExitedAt`）
  - `server/platform.ts:228,268-275`（纪元 `spawnedAt` / `rootExitedAt`）
  - `tests/process-group.test.ts:91-125`（`makeWinOps`，测试侧唯一的 `WindowsTreeOps` 字面量；生产侧唯一字面量在 `server/process-group.ts:449-463`）
- **Decision:** `extend`（扩展现有接口，不新增模块/工厂/依赖）。
- **Rationale:** 缺陷是时钟职责混用；在同一 ops 接口上拆出两个明确契约即可，无需新抽象。

## 三、现状与缺陷分析

### 3.1 相关代码

| 位置 | 现状 |
| --- | --- |
| `server/process-group.ts:30` | `WindowsTreeOps.now(): number`，无时钟语义说明 |
| `server/process-group.ts:169` | `deadline = ops.now() + Math.max(safeGrace, budgetMs)` |
| `server/process-group.ts:170` | `remaining = () => Math.max(0, deadline - ops.now())` |
| `server/process-group.ts:174-175` | `pollUntil` 的等待上限也使用 `ops.now()` |
| `server/process-group.ts:232` | `const deadObservedAt = ops.now()` |
| `server/process-group.ts:237-241` | `observedExitAt = ops.rootExitedAt()`；已观测时 `effectiveExitedAt = Math.min(observedExitAt, deadObservedAt)`，否则取 `deadObservedAt` |
| `server/process-group.ts:459` | Windows 默认 `now: Date.now` |
| `server/process-group.ts:462` | Windows `spawnedAt: options.spawnedAt ?? Date.now()`（纪元毫秒） |
| `server/process-group.ts:474` | POSIX 默认 `now: () => performance.now()`（单调） |
| `server/transport.ts:101,142-146,449` | `spawnedAt = Date.now()`；`rootExitedAt: () => exitedAt`；`exitedAt = Date.now()` |
| `server/platform.ts:228,268-275,291` | 同上，`execLaunch` 清理路径 |
| `tests/process-group.test.ts:91-125` | `makeWinOps` 只提供一个 `now`（当前既作预算又作 Phase 3 基准） |
| `tests/process-group.test.ts:16-36` | 上游墙钟跳变用例，`win32` 上 skip |

### 3.2 墙钟跳变的实际影响

| 场景 | 当前结果 |
| --- | --- |
| `Date.now()` 前跳 ≥ 剩余预算 | `remaining() <= 0`，此后 `pollUntil` 均不等待（`:174`）：Phase 1 stdin EOF 宽限被截断；Phase 2 跳过 `taskkill /T /F`，改走 `forceKillPid` 仅杀 root，后代可能残留；`:217` 无法等待异步终止，未能立即观测到 root 退出就返回 `UNVERIFIED_CLEANUP_ERROR`（即使没有后代残留）；root 已退出时 Phase 3 也在 `:229-230` 因 `remaining() <= 0` 提前返回 |
| `Date.now()` 在清理期间后跳 | `deadline` 与进行中 `pollUntil` 的 `until` 已固定，跳变后 `ops.now()` 读数变小：`remaining()` 按跳变量增大，正在进行的轮询也多等待约跳变量；清理可能超出 6 秒默认预算 |
| Phase 3 期间跳变 | `deadObservedAt` 与 CIM / `rootExitedAt()` 同为墙钟，语义一致但结果随跳变偏移；这是 CIM 纪元比较的固有限制 |

### 3.3 为什么不能直接把 Windows `now` 换成 `performance.now()`

Phase 3 的时间判断以下列纪元值为基准；`deadObservedAt` 经 `effectiveExitedAt` 进入同一创建时间过滤，必须与之同基准：

- `ops.spawnedAt`（`Date.now()` 纪元毫秒）；
- `ops.rootExitedAt()`（`transport.ts` / `platform.ts` 中 `exitedAt = Date.now()`）；
- CIM `Win32_Process.CreationDate` 解析出的 `createdAtMs`（纪元毫秒）。

若 `deadObservedAt` 变成单调值（自进程启动起算的毫秒数，远小于纪元毫秒），`effectiveExitedAt`（`Math.min(observedExitAt, deadObservedAt)` 或直接取 `deadObservedAt`）也会是单调值。root 的直接子进程行（纪元毫秒，2026 年约 `1.8e12`）全部满足 `child.createdAtMs > effectiveExitedAt + 2000`，被判定为“root 退出后创建”而过滤；BFS 无法继续向下，Phase 3 失效。合并文档已记录该风险。

## 四、方案：双时钟拆分

### 4.1 接口变更

`server/process-group.ts`：

```ts
export interface WindowsTreeOps {
  // ...
  sleep(ms: number): Promise<void>;
  /** Monotonic elapsed milliseconds; use only for budgets and deadlines. */
  now(): number;
  /** Wall-clock epoch milliseconds; use only for Win32_Process CreationDate comparisons. */
  wallNow(): number;
  rootPid: number;
  // ...
}
```

只给契约改变的 `now` 和新增的 `wallNow` 加注释，沿用 `GroupOps.now`（`:10`）的单行 JSDoc 写法；`rootExitedAt`、`spawnedAt` 语义与声明不变（二者为纪元毫秒，见下表）。

语义约定：

| 时钟 | 用途 | 默认实现 |
| --- | --- | --- |
| `now()` | `deadline`、`remaining()`、`pollUntil` 等待上限 | `performance.now()` |
| `wallNow()` | Phase 3 `deadObservedAt` | `Date.now` |
| `spawnedAt` / `rootExitedAt()` | 与 CIM `CreationDate` 比较 | 保持 `Date.now()` 纪元毫秒 |

### 4.2 `stopWindowsTree` 实现变更

`stopWindowsTree` 内只有 `deadObservedAt` 的读取变更；`stopProcessGroup` 的默认时钟来源另在 4.3 调整：

```ts
// 原：
const deadObservedAt = ops.now();
// 改为：
const deadObservedAt = ops.wallNow();
```

其余 `ops.now()`（`deadline`、`remaining`、`pollUntil`）保持不变，但契约改由单调时钟提供。`findWindowsDescendants`、`skewMs`、PID 复用判断均不改。

### 4.3 `stopProcessGroup` 默认接线

Windows 分支：

```ts
sleep,
now: () => performance.now(),
wallNow: Date.now,
rootPid: pid,
selfPid: process.pid,
spawnedAt: options.spawnedAt ?? Date.now(),
```

POSIX 分支不变（`GroupOps` 仅有 `now()`，已使用 `performance.now()`）。

不新增工厂函数或新模块；测试通过注入 ops 覆盖行为，`stopProcessGroup` 的接线由 Windows 集成用例验证：`now` 由用例 B 约束；`wallNow: Date.now` 由既有 Phase 3 集成用例（`tests/process-group.test.ts:596-658`）约束——该用例必进 Phase 3，`wallNow` 若误接单调时钟，grandchild 会被当作“root 退出后创建”过滤，返回 `UNVERIFIED_CLEANUP_ERROR`。

## 五、测试设计（红/绿）

### 5.1 测试夹具调整

`tests/process-group.test.ts` 的 `makeWinOps` 只增加一行 `wallNow` 默认值（满足接口新增的必填成员）：

```ts
    now: () => now,
    wallNow: () => now,
```

`wallNow` 默认读取同一个假时钟 `now`，`advance` 与夹具 `sleep` 照常推进，现有 Windows 用例语义不变（等同于原先单时钟）；需要分离两个时钟的新用例通过 `overrides` 覆盖 `wallNow`。无需第二个时钟变量或额外辅助函数：用例 A 直接覆盖 `wallNow`，用例 B 不使用该夹具。

沿用现有测试模式：注入 `WindowsTreeOps` 的单元用例、`{ skip: process.platform !== "win32" }` 的真实进程集成用例、`pipesOpen` 可变标志；不引入新测试框架，也不新增 4.1 以外的生产 API。

### 5.2 新增用例

放置位置：A 插在现有 `stopWindowsTree Phase 3 survivor forceKillPid sweep, budget exhaustion, and CIM unavailable fallback` 用例之后、`stopProcessGroup(undefined) resolves immediately with undefined` 用例之前；B 追加到文件末尾，位于两个既有 Windows 集成用例之后。代码注释与仓库现有源码一致，使用英文。

**A. Phase 3 必须使用墙钟（全平台运行，红）**

```ts
test("stopWindowsTree Phase 3 compares CIM timestamps on wall clock, not monotonic budget", async () => {
  const EPOCH = 1_700_000_000_000;
  let pipesOpen = true;
  const h = makeWinOps({
    hasOpenPipes: () => pipesOpen,
    rootExited: () => true,
    rootExitedAt: () => EPOCH + 500,
    spawnedAt: EPOCH - 60_000,
    wallNow: () => EPOCH + 2_000, // epoch wall clock; the fake monotonic now() stays near 10_000
    listProcesses: async () => {
      h.calls.push("listProcesses");
      return [{ pid: 7000, parentPid: 5000, createdAtMs: EPOCH + 100 }];
    },
    taskkillPids: async (pids) => {
      h.calls.push(`taskkillPids:${pids.join(",")}`);
      pipesOpen = false;
      return "ok";
    },
  });
  const result = await stopWindowsTree(h.ops, 40);
  assert.deepEqual(h.calls, ["listProcesses", "taskkillPids:7000"]);
  assert.equal(result, undefined);
});
```

预期失败（修复前）：`deadObservedAt` 取 `now ≈ 10_000`，`effectiveExitedAt = min(EPOCH+500, 10_000) ≈ 10_000`，PID 7000 被当作“root 退出后创建”过滤，`taskkillPids` 未调用，`h.calls` 仅含 `"listProcesses"`。
预期通过（修复后）：`deadObservedAt` 取墙钟纪元，PID 7000 被识别为后代并清理；`taskkillPids` 关闭 `pipesOpen`，末尾不再返回 `UNVERIFIED_CLEANUP_ERROR`。

说明：`hasOpenPipes` 必须可变并在 `taskkillPids` 后关闭，否则修复后仍会命中 `server/process-group.ts:268-269` 的 `if (ops.hasOpenPipes() || ...) return UNVERIFIED_CLEANUP_ERROR`，`result` 断言必然失败。覆盖 `listProcesses` / `taskkillPids` 后默认实现中的记录不再执行，按现有用例写法在覆盖函数内调用 `h.calls.push(...)`（如 `tests/process-group.test.ts:232`、`:293`）。先断言 `h.calls`、后断言 `result`，红态报告的是更具诊断性的调用序列差异。

不另设单元级预算守卫用例：若 `remaining()` 误读 `wallNow()` 而 `deadline` 仍读 `now()`，用例 A 的 `wallNow` 处于纪元域，`remaining()` 归零，Phase 3 在 `:229-230` 提前返回、`listProcesses` 未被调用，A 在全平台失败；`deadline` 与 `remaining()` 同时误读 `wallNow()`（`pollUntil` 仍读 `now()`）时 A 照常通过，Windows 上由用例 B 发现。生产默认接线的约束见 4.3。

**B. Windows 集成：墙钟跳变仍终结完整进程树（`win32` 专属，红）**

复用现有 Phase 2 集成用例的父子进程结构与 Phase 3 用例的 `detached: true` grandchild 写法（child 打印 grandchild PID，stdout 保持打开；grandchild detached 并继承 stdout），在调用 `stopProcessGroup` 前 mock `Date.now`：

```ts
test(
  "stopProcessGroup on win32 ignores wall-clock jump while reaping live tree",
  { skip: process.platform !== "win32" },
  async (t) => {
    const spawnedAt = Date.now();
    const childScript = [
      'const { spawn } = require("node:child_process");',
      'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });',
      'process.stdout.write(String(gc.pid) + "\\n");',
      'setInterval(() => {}, 1000);',
    ].join(" ");
    const child = spawn(process.execPath, ["-e", childScript], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    let grandchildPid: number | undefined;
    try {
      assert.ok(child.pid, "child process should have a PID");
      let exited = false;
      let exitedAt: number | undefined;
      let pipeOpen = true;
      child.once("exit", () => {
        exited = true;
        exitedAt = Date.now();
      });
      child.stdout.once("close", () => {
        pipeOpen = false;
      });
      grandchildPid = Number(await readFirstLine(child.stdout));
      child.stdout.resume();
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
      assert.ok(isLivePid(child.pid));
      assert.ok(isLivePid(grandchildPid));

      // The first read stays real; every later read jumps 60s forward.
      const realNow = Date.now.bind(Date);
      let reads = 0;
      t.mock.method(Date, "now", () => realNow() + (reads++ === 0 ? 0 : 60_000));
      const result = await stopProcessGroup(child.pid, 50, {
        spawnedAt,
        rootExited: () => exited,
        rootExitedAt: () => exitedAt,
        hasOpenPipes: () => pipeOpen,
        budgetMs: 10_000, // as in the Phase 3 integration test: CIM headroom if cleanup falls back to Phase 3
      });
      assert.equal(result, undefined);
      assert.equal(isLivePid(child.pid), false);
      assert.equal(isLivePid(grandchildPid), false);
      assert.equal(pipeOpen, false);
    } finally {
      child.stdout?.destroy();
      for (const pid of [child.pid, grandchildPid]) {
        if (pid !== undefined) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            /* ignore */
          }
        }
      }
    }
  },
);
```

预期失败（修复前）：`deadline` 首读真实时间，之后读数前跳 60s，`remaining()` 归零：Phase 1 宽限不等待，Phase 2 跳过 `taskkill /T /F`、改走 `forceKillPid` 只杀 root；后续轮询均不等待、也不让出事件循环，`exited` / `pipeOpen` 无法更新，于 `:217`（未观测到 root 退出）或 `:229-230`（预算耗尽且管道仍开）返回 `UNVERIFIED_CLEANUP_ERROR`。红态由预算归零决定，不依赖 grandchild；grandchild 必须 detached 是为了让绿态断言能证明进程树由清理流程回收（见下方说明）。node:test 在首个失败断言处停止，红态输出只报告 `assert.equal(result, undefined)` 失败；修复前 detached grandchild 实际仍存活，但不会再由后续断言单独报告。
预期通过（修复后）：预算使用 `performance.now()`，`taskkill /T /F` 正常执行，父子均终止，返回 `undefined`。

说明：

- 与 Phase 2 用例（`tests/process-group.test.ts:537-594`）相比只有这些差异：测试名；`async (t)`；`childScript` 的 grandchild spawn 行改用 Phase 3 用例（`:603`）的 `detached: true` 写法，但不加 `gc.unref()` 与 `process.exit`，root 保持存活，root 与 grandchild 都持有 stdout 管道；调用前 mock `Date.now`；传入 `budgetMs: 10_000`（与 Phase 3 用例相同；正常绿态在 Phase 2 的 `:201` 返回、不启动 PowerShell，该余量只用于 taskkill 超时或管道未及时关闭而退回 Phase 3 CIM 清扫的兜底分支）。root 的 stdout 管道与 `windowsHide` 设置不变。
- **grandchild 必须 `detached: true`。** libuv 在 Windows 上把非 detached 子进程放入父进程退出即终止的 job object（libuv `src/win/process.c`）。实测（3 次）：修复前 `stopProcessGroup` 返回时非 detached grandchild 仍存活，约 2–3ms 后因 root 已被终止而被该 job 终止。它的退出由 job 触发，存活断言无法证明清理流程回收了进程树。detached grandchild 不在 root 的 job 内，清理流程中只有 Phase 2 `taskkill /T /F` 或 Phase 3 清扫能终止它；这也是既有 Phase 3 用例使用 detached 的原因。`taskkill /T /F` 仍能按 `ParentProcessId` 终结 detached grandchild（修复后实测通过）。以上实测为编写计划时的预实验，仓库当前未保留相关改动；正式结论以步骤 2、3 的红/绿记录为准。
- `Date.now` mock 由 `t.mock.method` 自动恢复；文件内用例串行执行。
- `spawnedAt` 在 mock 前捕获并显式传入，保持纪元基准。
- 不另设后跳用例：按本用例的 mock 结构（首读不跳、其后读数整体平移），后跳只放大 `remaining()`，各次轮询仍受 `maxMs` 封顶，修复前也能通过；要构造红态，需把跳变绑定到轮询内的特定读取序号并断言耗时，会把各阶段读取次数钉死，不采用。
- 若该用例在本地出现计时抖动，先重复运行确认；不得通过放宽断言掩盖。若确认不可稳定，暂停并按项目流程更新本计划后再决定替代验证方式，不临时新增生产接口。

### 5.3 预期测试数量

当前 Windows：27 文件、270 用例、268 通过、2 跳过。
新增 1 个全平台用例（A）+ 1 个 `win32` 专属用例（B）：

- Windows：272 用例，270 通过，2 跳过（仍是 POSIX 墙钟用例）。
- macOS / Linux：272 用例，266 通过，6 跳过（3 个 `platform.test.ts` Windows 用例 + 2 个既有 Windows 集成 + 1 个新 Windows 集成）。

实际结果以执行记录为准，写入 `VALIDATION.md`。

## 六、涉及文件

| 文件 | 处理 |
| --- | --- |
| `server/process-group.ts` | `WindowsTreeOps` 增加 `wallNow()` 与注释；Phase 3 `deadObservedAt` 改用 `wallNow()`；Windows 默认接线 `now: () => performance.now()`、`wallNow: Date.now` |
| `tests/process-group.test.ts` | `makeWinOps` 增加 `wallNow` 默认值；新增用例 A、B |
| `VALIDATION.md` | 更新 Windows 清理时钟描述、测试计数、新用例记录 |
| `CLAUDE.md`（未跟踪） | 本地把用例计数 270 更新为实际值（文件数仍为 27）；不纳入提交。若需随提交保存，先由用户决定是否跟踪该文件 |

不改 `server/transport.ts`、`server/platform.ts`：二者已正确提供纪元 `spawnedAt` / `rootExitedAt`。

不改 `README.md`、`OVERVIEW.md`、`OVERVIEW.zh-CN.md`：三者没有关于清理时钟来源的表述，现有“6-second default shutdown budget”“time-bounded”措辞在修复后依然准确；`CLAUDE.md` 要求同步的这三份文档与 `VALIDATION.md` 中，关于清理时钟来源的表述只有 `VALIDATION.md:6` 会失效（测试计数按步骤 5 另行更新）。这与 POSIX 计时源变更的处理方式一致：上游 `abd4461` 未改 README / OVERVIEW；合并计划只在 `VALIDATION.md` 记录该变更（`doc/20261127-merge-upstream-v0.4.3.md:136`），其 README / OVERVIEW 改动（`:124-132`）不涉及时钟。历史计划文档中的旧表述（如该合并计划 `:92`、`:201`）记录当时状态，按第十一节不改。

## 七、实施步骤

### 步骤 1：接口扩展（无行为变化）

1. 按 4.1 在 `WindowsTreeOps` 的 `now()` 之后增加 `wallNow(): number`，并为 `now`、`wallNow` 添加 4.1 所示注释。
2. `stopProcessGroup` Windows 分支临时接线 `wallNow: Date.now`，`now` 仍为 `Date.now`。
3. `makeWinOps` 增加 `wallNow: () => now` 默认值。
4. 运行 `pnpm --config.verify-deps-before-run=false typecheck` 与 `node --import tsx --test tests/process-group.test.ts`：typecheck 通过；该文件现有 17 个用例无失败（Windows 上 15 通过、2 个 POSIX 墙钟用例跳过）。（`pnpm test` 固定执行 `tests/*.test.ts`，不能可靠地追加单文件过滤。）

### 步骤 2：写失败用例（红）

1. 添加用例 A，运行 `node --import tsx --test tests/process-group.test.ts` 并记录失败：`h.calls` 断言的实际值仅为 `["listProcesses"]`（`taskkillPids` 未被调用）。
2. 添加用例 B，运行并记录失败：`assert.equal(result, undefined)` 报告实际值 `UNVERIFIED_CLEANUP_ERROR`，即 `无法确认 Antigravity 进程树已完全回收，请检查本机残留进程。`（见 5.2 B）。
3. 保存红态输出摘要，供 `VALIDATION.md` 引用。

### 步骤 3：实现（绿）

1. `stopWindowsTree`：`const deadObservedAt = ops.wallNow();`。
2. `stopProcessGroup` Windows 分支：`now: () => performance.now()`，`wallNow: Date.now`。
3. 再次运行 `node --import tsx --test tests/process-group.test.ts`：A/B 转绿，现有用例不回归；Windows 上 19 个用例 17 通过、2 跳过。

### 步骤 4：全量验证

见第八节。

### 步骤 5：文档更新

1. `VALIDATION.md` 顶部 Windows 章节：
   - 把“Windows cleanup keeps wall-clock `Date.now()` because Phase 3 compares against CIM epoch timestamps.”整句替换为：“Windows cleanup measures its budget and deadlines with monotonic `performance.now()`; Phase 3 keeps wall-clock `Date.now()` epoch milliseconds for `deadObservedAt`, `spawnedAt`, and `rootExitedAt()` because they are compared against CIM `CreationDate` epoch timestamps.”
   - 记录新增 2 个用例（A、B）与红/绿证据；更新 `:12` 全量计数与 `:13` 重复运行矩阵（加入 `process-group` 套件，记录每轮实际计数）。
   - `:10` 的验证语境 “after resolving the upstream v0.4.3 merge” 改为同时涵盖本次清理时钟拆分；`:14` 继续记录 `git diff --check` / `git diff --cached --check`，二者按第八节第 4 项与步骤 6 实际执行。
2. `CLAUDE.md` 测试计数按实际结果本地更新，保持未跟踪、不暂存；若用户希望计数随提交保存，需先单独确认是否将 `CLAUDE.md` 纳入版本控制。

### 步骤 6：提交（需人工确认）

展示 `git diff`、测试结果与文件清单；经用户确认后只暂存三个已跟踪文件，不使用 `git add -A`：

```bash
git add server/process-group.ts tests/process-group.test.ts VALIDATION.md
git diff --cached --check
git commit -m "fix(win32): use monotonic clock for cleanup budget"
```

`git diff --cached --check` 失败时修正后重新暂存，未通过不得提交。

不推送、不打 tag、不发版。

## 八、验证门槛

1. `pnpm --config.verify-deps-before-run=false typecheck`：通过。
2. `pnpm --config.verify-deps-before-run=false test`：全量通过；Windows 预期 272 用例、270 通过、2 跳过，记录实际值。

   本机 pnpm 11.3.0 直接运行 `pnpm typecheck` / `pnpm test` 时会先做依赖校验（执行 `pnpm install`），因 `ERR_PNPM_IGNORED_BUILDS`（esbuild）以退出码 1 失败，并生成未跟踪的 `pnpm-workspace.yaml`；`VALIDATION.md:11-12` 记录的也是加参数的命令。
3. 计时/清理关键套件重复 3 次（与 `VALIDATION.md:13` 既有矩阵一致，并加入本计划的 `process-group`）：
   ```powershell
   for ($i = 1; $i -le 3; $i++) {
     node --import tsx --test --test-concurrency=4 tests/process-group.test.ts tests/transport.test.ts tests/transport-regression.test.ts tests/stream-pressure.test.ts tests/stop-pressure.test.ts tests/status.test.ts tests/lifecycle.test.ts
     if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
   }
   ```
   Windows 预期每轮 111 用例、109 通过、2 跳过（`process-group` 的 2 个 POSIX 墙钟用例），记录实际值。
4. `git diff --check`：无空白错误；步骤 5 更新文档后再执行一次，覆盖 `VALIDATION.md` 改动。
5. `git status --short`：仅预期文件改动；未跟踪的 `.codegraph/`、`AGENTS.md`、`CLAUDE.md`、`doc/` 不得被暂存；不得出现 `pnpm-workspace.yaml`（若误用未加参数的 pnpm 命令生成，删除后再提交）。
6. 红/绿证据：用例 A、B 修复前失败、修复后通过；不得把仅模拟通过写成真实事故已解决。

不运行 `pnpm test:live`：`CLAUDE.md` 规定仅在显式要求时运行；本变更不改 ACP 协议、启动或会话消息，清理接线由 Windows 真实进程集成用例覆盖。

## 九、风险与边界

- **CIM 纪元比较仍是墙钟。** 本次只硬化预算 / 截止时间。若墙钟在“root 退出观测”与“Phase 3 快照”之间跳变，`effectiveExitedAt` 仍可能偏移：后跳可能把合法后代误判为退出后创建（残留孤儿）；前跳时若已观测到 `rootExitedAt()`，`Math.min` 仍取该值，过滤不变；未观测到时，“退出后创建”过滤与 PID 复用判断的时间阈值都随跳变量放宽，可能把复用 root PID 的无关进程的子进程当作后代。此外，会话期间墙钟后跳时，若后代创建时的墙钟读数低于 `findWindowsDescendants` 的 `minCreated`（`Math.max(spawnedAt, parent.createdAtMs) - skewMs`），该后代及其子树不会被 Phase 3 清扫。该限制源于 CIM `CreationDate` 的纪元语义，本次不改变。
- **不得把 `spawnedAt` / `rootExitedAt()` 改为单调值。** 二者必须与 CIM `CreationDate` 同基准。
- **不得把 `performance.now()` 用于 Phase 3。** 会把 root 的全部直接子进程误判为退出后创建，Phase 3 失效。
- **Windows 集成用例全局 mock `Date.now`。** 可能影响同一进程内其他依赖墙钟的代码；用例串行、mock 自动恢复。若出现不可解释的抖动，先重复验证；确认不可稳定则暂停，按项目流程修订本计划后再决定替代验证方式，不通过放宽断言掩盖，也不临时新增生产接口。
- **预算默认值不变。** 仍为 `budgetMs = 6000`、`graceMs = 300`；不改 `findWindowsDescendants` 的 2000ms skew。
- **平台覆盖。** 本机仅验证 Windows；macOS / Linux 的 POSIX 路径逻辑未改动，新增全平台用例依赖注入 ops，不依赖真实信号。

## 十、回滚

- 实施前记录 `git rev-parse HEAD`（当前为 `c2838dd`）作为回滚点。
- 未提交（含步骤 6 已暂存未提交）：`git checkout HEAD -- server/process-group.ts tests/process-group.test.ts VALIDATION.md`，同时恢复索引与工作区。
- 已提交未推送：`git revert <commit>`，或经确认后 `git reset --hard <回滚点>`；本次无数据迁移、无依赖变化。
- 两种情况下 `doc/` 与 `CLAUDE.md` 均未跟踪，Git 回滚不会改动它们；若步骤 5 已改 `CLAUDE.md` 计数，需手动改回 270 个用例。

## 十一、明确不做

- 不改 POSIX `stopGroup`（已是单调时钟）。
- 不改 `findWindowsDescendants` 算法、CIM 查询、taskkill 批次大小、预算 / grace 默认值。
- 不新增 Win32 Job Object、原生模块、运行时依赖或新模块/工厂。
- 不恢复额度查询，不改 ACP / Provider 行为。
- 不新建分支、worktree；不自动提交、推送、打 tag 或发版。
- 不修改历史设计文档 `docs/superpowers/specs/2026-11-25-windows-support-design.md` 与历史计划文档。
