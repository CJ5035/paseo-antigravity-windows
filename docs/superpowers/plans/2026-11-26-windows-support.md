# Windows Support Implementation Plan

> **2026-12-03 update — superseded:** The 3-phase `taskkill`/CIM process-tree cleanup implemented per this plan was replaced in the upstream v0.8.0 merge by a Job Object helper (`server/windows-job.ts`): a small helper compiled once with PowerShell `Add-Type`, running the CLI inside a job with `KILL_ON_JOB_CLOSE` so Stop or CLI exit tears down the whole descendant tree, orphans included. This document is kept as a historical implementation record; it does not describe current behavior. See `README.md` / `OVERVIEW.md` / `CLAUDE.md` for the current description.

> **2026-11-29 update:** Real-account live scripts (`scripts/live.ts`, `scripts/live-session-cwd.ts`) and the `test:live` command were removed. Live-test references below are historical and not runnable.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add full Windows (`win32`) support to `better-paseo-antigravity` with complete functional and stability parity to macOS / Linux while keeping POSIX behavior 100% unchanged.

**Architecture:** Isolate all Windows-specific behavior into two focused modules—`server/process-group.ts` (3-phase Windows process-tree reaper alongside untouched POSIX process-group cleanup) and `server/platform.ts` (case-insensitive env helpers, safe `.exe`/`.cmd`/`.bat` launch resolution and escaping, and `execLaunch`)—plus targeted cross-platform hardening in `server/transport.ts`, `server/session-cwd.ts`, `server/usage.ts`, `server/cli-version.ts`, and `server/provider.ts`. All other server modules (`watch.ts`, `activity.ts`, `load-boundary.ts`, `tool-calls.ts`, `tool-results.ts`, `vendor.ts`) remain untouched and platform-agnostic.

**Tech Stack:** TypeScript 5.9 (strict, ES2022, ESM), Node.js 22 (`node:test`, `node:child_process`, `node:fs`, `node:path`, `node:url`), `tsx`, `@getpaseo/plugin@0.17.3`, Windows built-in `taskkill.exe` & read-only PowerShell `Get-CimInstance`.

**Spec:** `docs/superpowers/specs/2026-11-25-windows-support-design.md`

## Global Constraints

- **Dependencies:** `@getpaseo/plugin` stays locked at `0.17.3` (`requirements.paseo: ">=0.17.3 <0.18.0"`). Zero new runtime npm packages, zero native C/C++/N-API addons, zero precompiled `.exe`/`.dll` binaries, zero PowerShell `Add-Type` / `csc.exe` compilation.
- **Privileges & Security:** Must run as a standard non-admin Windows user without Developer Mode and under PowerShell Constrained Language Mode. Never leak prompt/thought/tool/path/raw stderr/authorization URLs or `signal.reason` in logs or errors.
- **Behavior Redlines (`CLAUDE.md` & `TODO.md`):** Never auto-resend prompts, never terminate on silence, never bypass stdin write queue, never read private SQLite databases or call undocumented endpoints, never reduce `vendor.ts` mappings.
- **POSIX Zero-Regression:** When `process.platform !== "win32"`, `stopGroup`, `execCommand` delegation, `detached: true`, `graceMs = 1000`, `path.posix`, and POSIX tests must retain identical behavior.
- **Import & Style Conventions:** Follow existing codebase conventions (`server/*.ts` uses extensionless relative imports like `"./platform"`; `tests/*.test.ts` uses `.ts` relative imports like `"../server/platform.ts"`).
- **Completion Gate (`CLAUDE.md`):** `pnpm typecheck`, full `pnpm test`, repeat runs of timing-critical tests, and `git diff --check` must all pass. Read `docs/acp-stall-recovery.md` before modifying `server/transport.ts`.

## File Structure

| File | Action | Responsibility |
| :--- | :--- | :--- |
| `server/process-group.ts` | Modify | Keep POSIX `stopGroup`; add Windows `parseWindowsCreationDate`, `findWindowsDescendants`, `stopWindowsTree`, extended `stopProcessGroup` |
| `server/platform.ts` | Create | `mergeEnv`, `getEnv`, `escapeCmdArg`, `prepareLaunch` (`.exe` vs `.cmd`/`.bat`), `execLaunch` |
| `server/transport.ts` | Modify | Remove `win32` hard throw; spawn via `prepareLaunch` + `mergeEnv`; pre-failed transport on `prepareLaunch` throw; wire `rootExited`/`rootExitedAt`/`isPipeOpen`; Windows paused-stdout `drainThenClose` deferral & `close()` 50ms pipe settle |
| `server/session-cwd.ts` | Modify | Platform-aware separator splitting, `fileURLToPath(..., { windows })`, strict Windows drive/UNC guard |
| `server/usage.ts` | Modify | `mergeEnv` in `discover`, `USERPROFILE` fallback, platform-aware `p.join`/`p.resolve`, lowercased Windows `accountKey`, `execLaunch` |
| `server/cli-version.ts` | Modify | Route `--version` through `execLaunch` |
| `server/provider.ts` | Modify | Route `installation.inspect` through `execLaunch`; `getEnv` for `SSH_*` |
| `tests/process-group.test.ts` | Modify | Add comprehensive DI unit tests for `stopWindowsTree`, `findWindowsDescendants`, `parseWindowsCreationDate` |
| `tests/platform.test.ts` | Create | Cross-platform unit tests for `mergeEnv`, `getEnv`, `prepareLaunch`, `escapeCmdArg`, `execLaunch` + Windows `.cmd` integration tests |
| `tests/transport.test.ts` | Modify | `realpathSync.native(tmpdir())`; `detached: process.platform === "win32", windowsHide: true` + pre-close liveness check on descendant test |
| `tests/transport-regression.test.ts` | Modify | Windows detached-grandchild EPIPE fixture on line 29 |
| `tests/stream-pressure.test.ts` | Modify | Windows timer-tick timeout `30000` on line 9 |
| `tests/session-cwd.test.ts` | Modify | NTFS `"junction"` + `?` guard on `win32`; explicit `platform` tests for both POSIX and Windows rules |
| `tests/provider.test.ts` | Modify | `tmpdir()` instead of hardcoded `"/tmp"` |
| `tests/lifecycle.test.ts` | Modify | `"signal-term"` expected diagnostic `"退出码 1"` on `win32` |
| `tests/status-usage.test.ts` | Modify | Windows `statusTimeoutMs` adjustments (`2000` for `slow-init`, `500` for `init-hang`) |
| `tests/usage-hardening.test.ts` | Modify | Add Windows `USERPROFILE` & case-insensitive `accountKey` tests |
| `README.md`, `OVERVIEW.md`, `OVERVIEW.zh-CN.md`, `VALIDATION.md` | Modify | Document Windows support, boundaries, and verification results |

---

### Task 1: Environment Setup & Windows 3-Phase Process-Tree Reaper (`server/process-group.ts`)

**Files:**
- Modify: `server/process-group.ts:1-60`
- Test: `tests/process-group.test.ts:1-57`

**Interfaces:**
- Consumes: Node built-ins only (`node:child_process`, `node:fs`, `node:path`, `node:timers/promises`).
- Produces (exported from `server/process-group.ts`):
  - Existing unchanged exports: `GroupOps`, `stopGroup(ops: GroupOps, graceMs?: number): Promise<string | undefined>`
  - New exports:
    ```ts
    export interface WindowsProcessInfo {
      pid: number;
      parentPid: number;
      createdAtMs: number;
    }
    export interface WindowsTreeOps {
      isAlive(pid: number): boolean;
      rootExited(): boolean;
      rootExitedAt(): number | undefined;
      taskkillTree(pid: number, timeoutMs: number): Promise<"ok" | "not_found" | "denied">;
      taskkillPids(pids: readonly number[], timeoutMs: number): Promise<"ok" | "not_found" | "denied">;
      forceKillPid(pid: number): "ok" | "gone" | "denied";
      listProcesses(timeoutMs: number): Promise<readonly WindowsProcessInfo[] | undefined>;
      hasOpenPipes(): boolean;
      sleep(ms: number): Promise<void>;
      now(): number;
      rootPid: number;
      selfPid: number;
      spawnedAt: number;
    }
    export interface StopProcessGroupOptions {
      spawnedAt?: number;
      rootExited?: () => boolean;
      rootExitedAt?: () => number | undefined;
      hasOpenPipes?: () => boolean;
      budgetMs?: number;
    }
    export function parseWindowsCreationDate(value: unknown): number | undefined;
    export function findWindowsDescendants(
      processes: readonly WindowsProcessInfo[],
      rootPid: number,
      spawnedAt: number,
      selfPid: number,
      options?: { rootExited?: boolean; rootExitedAt?: number; rootReused?: boolean; skewMs?: number },
    ): number[];
    export async function stopWindowsTree(
      ops: WindowsTreeOps,
      graceMs?: number,
      budgetMs?: number,
    ): Promise<string | undefined>;
    export function stopProcessGroup(
      pid: number | undefined,
      graceMs?: number,
      options?: StopProcessGroupOptions,
    ): Promise<string | undefined>;
    ```

- [ ] **Step 1: Install dependencies if `node_modules` is absent**

Run: `pnpm install`
Expected: Installs locked dependencies from `pnpm-lock.yaml` without modifying `package.json` or `pnpm-lock.yaml`.

- [ ] **Step 2: Write failing unit tests in `tests/process-group.test.ts`**

Replace line 3 (`import { stopGroup } from "../server/process-group.ts";`) of `tests/process-group.test.ts` with:

```ts
import {
  stopGroup,
  stopWindowsTree,
  findWindowsDescendants,
  parseWindowsCreationDate,
  type WindowsProcessInfo,
  type WindowsTreeOps,
} from "../server/process-group.ts";
```

Keeping lines 4–57 completely untouched, append the following DI unit tests to the end of `tests/process-group.test.ts`:

```ts
function makeWinOps(overrides: Partial<WindowsTreeOps> = {}) {
  let now = 10_000;
  const calls: string[] = [];
  const ops: WindowsTreeOps = {
    isAlive: () => false,
    rootExited: () => false,
    rootExitedAt: () => undefined,
    taskkillTree: async (pid) => {
      calls.push(`taskkillTree:${pid}`);
      return "ok";
    },
    taskkillPids: async (pids) => {
      calls.push(`taskkillPids:${pids.join(",")}`);
      return "ok";
    },
    forceKillPid: (pid) => {
      calls.push(`forceKillPid:${pid}`);
      return "gone";
    },
    listProcesses: async () => {
      calls.push("listProcesses");
      return [];
    },
    hasOpenPipes: () => false,
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
    rootPid: 5000,
    selfPid: 100,
    spawnedAt: 9_000,
    ...overrides,
  };
  return { ops, calls, getNow: () => now, advance: (ms: number) => { now += ms; } };
}

test("parseWindowsCreationDate handles PS 5.1 /Date/, ETS object, ISO, and invalid inputs", () => {
  assert.equal(parseWindowsCreationDate("/Date(1795058167885)/"), 1795058167885);
  assert.equal(parseWindowsCreationDate("/Date(1795058167885+0800)/"), 1795058167885);
  assert.equal(parseWindowsCreationDate("/Date(1795058167885-0700)/"), 1795058167885);
  assert.equal(parseWindowsCreationDate({ value: "/Date(1795058167885)/" }), 1795058167885);
  assert.equal(parseWindowsCreationDate("2026-11-25T10:00:00.000Z"), Date.parse("2026-11-25T10:00:00.000Z"));
  assert.equal(parseWindowsCreationDate(null), undefined);
  assert.equal(parseWindowsCreationDate(undefined), undefined);
  assert.equal(parseWindowsCreationDate("not-a-date"), undefined);
});

test("findWindowsDescendants filters PID reuse, pre-existing orphans, cycles, selfPid, and zombies correctly", () => {
  const rows: WindowsProcessInfo[] = [
    { pid: 0, parentPid: 0, createdAtMs: 1000 }, // cycle
    { pid: 100, parentPid: 5000, createdAtMs: 10_100 }, // selfPid must never be included
    { pid: 5000, parentPid: 100, createdAtMs: 10_000 }, // zombie EPROCESS of our own root
    { pid: 6001, parentPid: 5000, createdAtMs: 10_050 }, // legit child
    { pid: 6002, parentPid: 6001, createdAtMs: 20_000 }, // legit grandchild spawned after root exited
    { pid: 6003, parentPid: 5000, createdAtMs: 7_000 }, // older than spawnedAt - 2000
    { pid: 6004, parentPid: 5000, createdAtMs: 15_500 }, // after rootExitedAt + 2000
    { pid: 6005, parentPid: 6001, createdAtMs: 10_050 }, // legit
  ];
  // Zombie EPROCESS (rootReused: false) must NOT drop legit children
  assert.deepEqual(
    findWindowsDescendants(rows, 5000, 10_000, 100, {
      rootExited: true,
      rootExitedAt: 12_000,
      rootReused: false,
    }),
    [6001, 6002, 6005],
  );

  // Per-hop monotonic check: child C reuses PID 8000 at t=7_200_000; unrelated orphan D
  // had parentPid=8000 at t=1_800_050 (well after spawnedAt=10_000, but before C!)
  const longSessionRows: WindowsProcessInfo[] = [
    { pid: 8000, parentPid: 5000, createdAtMs: 7_200_000 },
    { pid: 9000, parentPid: 8000, createdAtMs: 1_800_050 }, // pre-existing unrelated orphan
    { pid: 9001, parentPid: 8000, createdAtMs: 7_200_010 }, // legit grandchild of C
  ];
  assert.deepEqual(
    findWindowsDescendants(longSessionRows, 5000, 10_000, 100, {
      rootExited: true,
      rootExitedAt: 7_201_000,
      rootReused: false,
    }),
    [8000, 9001],
  );

  // True PID reuse (rootReused: true) drops direct children spawned at/after reused root
  const reusedRows: WindowsProcessInfo[] = [
    { pid: 5000, parentPid: 4, createdAtMs: 12_500 }, // recycled root
    { pid: 7001, parentPid: 5000, createdAtMs: 10_100 }, // legit child before exit
    { pid: 7002, parentPid: 5000, createdAtMs: 12_510 }, // child of recycled root
  ];
  assert.deepEqual(
    findWindowsDescendants(reusedRows, 5000, 10_000, 100, {
      rootExited: true,
      rootExitedAt: 12_000,
      rootReused: true,
    }),
    [7001],
  );

  // Short-lived recycled root (started & exited during CIM: rootReused=false, createdAtMs > rootExitedAt + 100)
  assert.deepEqual(
    findWindowsDescendants(reusedRows, 5000, 10_000, 100, {
      rootExited: true,
      rootExitedAt: 12_000,
      rootReused: false,
    }),
    [7001],
  );
});

test("stopWindowsTree clean exit during grace with pipe-EOF lag runs zero external commands", async () => {
  let polls = 0;
  let pipeChecks = 0;
  const { ops, calls } = makeWinOps({
    isAlive: () => ++polls < 3,
    hasOpenPipes: () => ++pipeChecks < 4, // pipe ends 1 tick after exit
  });
  assert.equal(await stopWindowsTree(ops, 300), undefined);
  assert.deepEqual(calls, []);
});

test("stopWindowsTree rootExited at entry never kills recycled PID and settles pipe within 50ms", async () => {
  let pipeChecks = 0;
  const { ops, calls } = makeWinOps({
    rootExited: () => true,
    rootExitedAt: () => 9_900,
    isAlive: () => true, // PID already recycled!
    hasOpenPipes: () => ++pipeChecks < 2, // settles within 50ms
  });
  assert.equal(await stopWindowsTree(ops, 300), undefined);
  assert.deepEqual(calls, []);
});

test("stopWindowsTree taskkill succeeds and pipes drain within 200ms with zero CIM calls", async () => {
  let alive = true;
  let open = true;
  let drainChecks = 0;
  const h = makeWinOps({
    isAlive: () => alive,
    hasOpenPipes: () => open,
    taskkillTree: async (pid) => {
      h.calls.push(`taskkillTree:${pid}`);
      alive = false;
      return "ok";
    },
    sleep: async (ms) => {
      h.advance(ms);
      if (!alive && ++drainChecks >= 2) open = false;
    },
  });
  assert.equal(await stopWindowsTree(h.ops, 60), undefined);
  assert.deepEqual(h.calls, ["taskkillTree:5000"]);
});

test("stopWindowsTree taskkill denied re-checks rootGone before forceKillPid and polls async TerminateProcess", async () => {
  // Case A: root exited during async taskkill -> skip forceKillPid!
  let exited = false;
  const a = makeWinOps({
    rootExited: () => exited,
    isAlive: () => true, // recycled PID!
    taskkillTree: async () => {
      exited = true;
      return "denied";
    },
  });
  assert.equal(await stopWindowsTree(a.ops, 40), undefined);
  assert.ok(!a.calls.some((c) => c.startsWith("forceKillPid")));
  assert.deepEqual(a.calls, ["listProcesses"]);

  // Case B: root still alive -> forceKillPid returns "ok", clears after 2 polls -> enters Phase 3
  let alivePolls = 0;
  let killed = false;
  const b = makeWinOps({
    isAlive: () => (!killed ? true : ++alivePolls < 2),
    taskkillTree: async () => "denied",
    forceKillPid: (pid) => {
      b.calls.push(`forceKillPid:${pid}`);
      killed = true;
      return "ok";
    },
  });
  assert.equal(await stopWindowsTree(b.ops, 40), undefined);
  assert.deepEqual(b.calls, ["forceKillPid:5000", "listProcesses"]);

  // Case C: persistent denied while still alive -> safe Chinese error
  const c = makeWinOps({
    isAlive: () => true,
    taskkillTree: async () => "denied",
    forceKillPid: () => "denied",
  });
  assert.match((await stopWindowsTree(c.ops, 40)) ?? "", /无法确认/);
});

test("stopWindowsTree Phase 3 handles mid-query PID reuse when rootExited lags, batching, survivors, and multi-hop open pipes", async () => {
  // Mid-query PID reuse when Phase 3 entered via !isAlive(rootPid) while rootExited() is still false
  let rootAlive = false;
  const killedPids: number[] = [];
  const reuse = makeWinOps({
    rootExited: () => false,
    isAlive: (pid) => (pid === 5000 ? rootAlive : false),
    hasOpenPipes: () => true,
    listProcesses: async () => {
      reuse.calls.push("listProcesses");
      rootAlive = true; // recycled mid-query!
      reuse.advance(500);
      return [
        { pid: 5000, parentPid: 4, createdAtMs: 10_080 }, // within effectiveExitedAt (10_060) + 100 so only rootReused catches it
        { pid: 7001, parentPid: 5000, createdAtMs: 9_500 }, // legit
        { pid: 7002, parentPid: 5000, createdAtMs: 10_090 }, // child of recycled root
      ];
    },
    taskkillPids: async (pids) => {
      killedPids.push(...pids);
      return "ok";
    },
  });
  // Pipe stays open -> returns safe diagnostic, AND never kills 7002
  const diag = await stopWindowsTree(reuse.ops, 40);
  assert.deepEqual(killedPids, [7001]);
  assert.ok(diag);

  // Batching >100 descendants + exit 128 non-fatal + post-kill pipe-open diagnostic
  const many = Array.from({ length: 105 }, (_, i) => ({
    pid: 20_000 + i,
    parentPid: 5000,
    createdAtMs: 9_500,
  }));
  const batches: number[] = [];
  let pipesOpen = true;
  const batchCase = makeWinOps({
    rootExited: () => true,
    rootExitedAt: () => 9_900,
    isAlive: () => false,
    hasOpenPipes: () => pipesOpen,
    listProcesses: async () => many,
    taskkillPids: async (pids) => {
      batches.push(pids.length);
      pipesOpen = false;
      return "not_found";
    },
  });
  assert.equal(await stopWindowsTree(batchCase.ops, 0), undefined);
  assert.deepEqual(batches, [100, 5]);

  // Empty descendants while hasOpenPipes() remains true -> returns safe diagnostic
  const orphan = makeWinOps({
    rootExited: () => true,
    rootExitedAt: () => 9_900,
    isAlive: () => false,
    hasOpenPipes: () => true,
    listProcesses: async () => [],
  });
  assert.ok(await stopWindowsTree(orphan.ops, 0));
});

test("stopWindowsTree Phase 2 taskkill ok with persistent open pipes and not_found branches", async () => {
  // taskkillTree ok + hasOpenPipes stays true past 200ms -> falls through to Phase 3
  let alive = true;
  const openAfterOk = makeWinOps({
    isAlive: () => alive,
    hasOpenPipes: () => true,
    taskkillTree: async (pid) => {
      openAfterOk.calls.push(`taskkillTree:${pid}`);
      alive = false;
      return "ok";
    },
    listProcesses: async () => {
      openAfterOk.calls.push("listProcesses");
      return [];
    },
  });
  assert.ok(await stopWindowsTree(openAfterOk.ops, 40));
  assert.deepEqual(openAfterOk.calls, ["taskkillTree:5000", "listProcesses"]);

  // taskkillTree not_found while rootGone() (exit race) -> enters Phase 3
  let raceAlive = true;
  const race = makeWinOps({
    isAlive: () => raceAlive,
    taskkillTree: async () => {
      raceAlive = false;
      return "not_found";
    },
  });
  assert.equal(await stopWindowsTree(race.ops, 40), undefined);
  assert.deepEqual(race.calls, ["listProcesses"]);

  // taskkillTree not_found while !rootGone() -> routes to forceKillPid fallback
  const stillLive = makeWinOps({
    isAlive: () => true,
    taskkillTree: async () => "not_found",
    forceKillPid: (pid) => {
      stillLive.calls.push(`forceKillPid:${pid}`);
      return "denied";
    },
  });
  assert.match((await stopWindowsTree(stillLive.ops, 40)) ?? "", /无法确认/);
  assert.deepEqual(stillLive.calls, ["forceKillPid:5000"]);
});

test("stopWindowsTree Phase 3 survivor forceKillPid sweep, budget exhaustion, and CIM unavailable fallback", async () => {
  // Survivor still alive after taskkillPids + budget exhausted -> synchronous forceKillPid runs even at remaining === 0
  let survivorAlive = true;
  const survivor = makeWinOps({
    rootExited: () => true,
    rootExitedAt: () => 9_900,
    isAlive: (pid) => pid === 7001 && survivorAlive,
    hasOpenPipes: () => survivorAlive,
    listProcesses: async () => {
      survivor.advance(6000); // exhaust budget during CIM!
      return [{ pid: 7001, parentPid: 5000, createdAtMs: 9_500 }];
    },
    forceKillPid: (pid) => {
      survivor.calls.push(`forceKillPid:${pid}`);
      survivorAlive = false;
      return "ok";
    },
  });
  assert.equal(await stopWindowsTree(survivor.ops, 0, 6000), undefined);
  assert.deepEqual(survivor.calls, ["forceKillPid:7001"]);

  // Survivor returns denied while isAlive -> still force-kills remaining killable survivors, then returns permission error
  let secondAlive = true;
  const deniedSurvivor = makeWinOps({
    rootExited: () => true,
    rootExitedAt: () => 9_900,
    isAlive: (pid) => pid === 7001 || (pid === 7002 && secondAlive),
    hasOpenPipes: () => true,
    listProcesses: async () => [
      { pid: 7001, parentPid: 5000, createdAtMs: 9_500 },
      { pid: 7002, parentPid: 5000, createdAtMs: 9_510 },
    ],
    taskkillPids: async () => "denied",
    forceKillPid: (pid) => {
      deniedSurvivor.calls.push(`forceKillPid:${pid}`);
      if (pid === 7002) {
        secondAlive = false;
        return "ok";
      }
      return "denied";
    },
  });
  assert.match((await stopWindowsTree(deniedSurvivor.ops, 0)) ?? "", /系统拒绝信号/);
  assert.deepEqual(deniedSurvivor.calls, ["forceKillPid:7001", "forceKillPid:7002"]);

  // Survivor ignores forceKillPid ("ok" but remains alive) even with closed pipes -> returns safe bounded cleanup diagnostic
  let stuckRootAlive = true;
  const stuckSurvivor = makeWinOps({
    isAlive: (pid) => (pid === 5000 ? stuckRootAlive : pid === 7001),
    hasOpenPipes: () => false,
    taskkillTree: async () => {
      stuckRootAlive = false;
      return "not_found"; // exitRace = true -> enters Phase 3 with closed pipes
    },
    listProcesses: async () => [{ pid: 7001, parentPid: 5000, createdAtMs: 9_500 }],
    taskkillPids: async () => "ok",
    forceKillPid: (pid) => {
      stuckSurvivor.calls.push(`forceKillPid:${pid}`);
      return "ok";
    },
  });
  assert.ok(await stopWindowsTree(stuckSurvivor.ops, 40));
  assert.deepEqual(stuckSurvivor.calls, ["forceKillPid:7001"]);

  // listProcesses returns undefined -> safe diagnostic iff hasOpenPipes()
  const cimFailOpen = makeWinOps({
    rootExited: () => true,
    isAlive: () => false,
    hasOpenPipes: () => true,
    listProcesses: async () => undefined,
  });
  assert.ok(await stopWindowsTree(cimFailOpen.ops, 0));

  let cimClosedAlive = true;
  const cimFailClosed = makeWinOps({
    isAlive: () => cimClosedAlive,
    hasOpenPipes: () => false,
    taskkillTree: async () => {
      cimClosedAlive = false;
      return "not_found";
    },
    listProcesses: async () => {
      cimFailClosed.calls.push("listProcesses");
      return undefined;
    },
  });
  assert.equal(await stopWindowsTree(cimFailClosed.ops, 40), undefined);
  assert.deepEqual(cimFailClosed.calls, ["listProcesses"]);

  // Overall budgetMs enforcement across phases: Phase 2 consumes entire budget -> skips listProcesses
  let phase2Alive = true;
  const budgetCap = makeWinOps({
    isAlive: () => phase2Alive,
    hasOpenPipes: () => true,
    taskkillTree: async () => {
      budgetCap.advance(500);
      phase2Alive = false;
      return "not_found";
    },
  });
  assert.ok(await stopWindowsTree(budgetCap.ops, 40, 200));
  assert.deepEqual(budgetCap.calls, []);
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node --import tsx --test tests/process-group.test.ts`
Expected: FAIL because `stopWindowsTree`, `findWindowsDescendants`, and `parseWindowsCreationDate` are not exported from `server/process-group.ts`.

- [ ] **Step 4: Implement Windows 3-phase process-tree reaper in `server/process-group.ts`**

Update `server/process-group.ts` while keeping `GroupOps` and `stopGroup` completely unchanged:

```ts
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface GroupOps {
  signal(signal: NodeJS.Signals | 0): void;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface WindowsProcessInfo {
  pid: number;
  parentPid: number;
  createdAtMs: number;
}

export interface WindowsTreeOps {
  isAlive(pid: number): boolean;
  rootExited(): boolean;
  rootExitedAt(): number | undefined;
  taskkillTree(pid: number, timeoutMs: number): Promise<"ok" | "not_found" | "denied">;
  taskkillPids(pids: readonly number[], timeoutMs: number): Promise<"ok" | "not_found" | "denied">;
  forceKillPid(pid: number): "ok" | "gone" | "denied";
  listProcesses(timeoutMs: number): Promise<readonly WindowsProcessInfo[] | undefined>;
  hasOpenPipes(): boolean;
  sleep(ms: number): Promise<void>;
  now(): number;
  rootPid: number;
  selfPid: number;
  spawnedAt: number;
}

export interface StopProcessGroupOptions {
  spawnedAt?: number;
  rootExited?: () => boolean;
  rootExitedAt?: () => number | undefined;
  hasOpenPipes?: () => boolean;
  budgetMs?: number;
}

const PERMISSION_ERROR =
  "无法确认 Antigravity 进程组已回收（系统拒绝信号）。请检查本机进程权限。";
const UNVERIFIED_CLEANUP_ERROR =
  "无法确认 Antigravity 进程树已完全回收，请检查本机残留进程。";
const CIM_MAX_BUFFER = 4 * 1024 * 1024;
const TASKKILL_BATCH_SIZE = 100;

/** ESRCH is terminal: never signal that numeric group again after it has disappeared. */
export async function stopGroup(
  ops: GroupOps,
  graceMs = 1000,
): Promise<string | undefined> {
  let gone = false;
  const attempt = async (
    signal: NodeJS.Signals | 0,
  ): Promise<"ok" | "gone" | "denied"> => {
    if (gone) return "gone";
    for (let retry = 0; retry < 3; retry++) {
      try {
        ops.signal(signal);
        return "ok";
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ESRCH") {
          gone = true;
          return "gone";
        }
        if (code !== "EPERM") return "denied";
        // macOS can return EPERM until SIGCHLD has reaped an exited leader.
        if (retry < 2) await ops.sleep(25);
      }
    }
    return "denied";
  };
  if ((await attempt("SIGTERM")) === "gone") return;
  const until = ops.now() + Math.max(0, graceMs);
  while (ops.now() < until) {
    const state = await attempt(0);
    if (state === "gone") return;
    if (state === "denied") break;
    await ops.sleep(20);
  }
  // A failed graceful signal must not skip the force-stop attempt.
  if ((await attempt("SIGKILL")) === "denied") return PERMISSION_ERROR;
}

export function parseWindowsCreationDate(value: unknown): number | undefined {
  if (value && typeof value === "object" && "value" in value)
    return parseWindowsCreationDate((value as { value?: unknown }).value);
  if (typeof value !== "string" || !value.trim()) return undefined;
  const psDate = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(value.trim());
  if (psDate) {
    const ms = Number(psDate[1]);
    return Number.isFinite(ms) ? ms : undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function findWindowsDescendants(
  processes: readonly WindowsProcessInfo[],
  rootPid: number,
  spawnedAt: number,
  selfPid: number,
  options: {
    rootExited?: boolean;
    rootExitedAt?: number;
    rootReused?: boolean;
    skewMs?: number;
  } = {},
): number[] {
  const skewMs = options.skewMs ?? 2000;
  let reusedAt: number | undefined;
  if (options.rootExited) {
    const rootRow = processes.find((p) => p.pid === rootPid);
    if (rootRow) {
      const reusedByLive =
        options.rootReused === true &&
        (options.rootExitedAt === undefined ||
          rootRow.createdAtMs >= options.rootExitedAt - 100);
      const reusedByTimestamp =
        options.rootExitedAt !== undefined &&
        rootRow.createdAtMs > options.rootExitedAt + 100;
      if (reusedByLive || reusedByTimestamp) reusedAt = rootRow.createdAtMs;
    }
  }
  const byParent = new Map<number, WindowsProcessInfo[]>();
  for (const row of processes) {
    let list = byParent.get(row.parentPid);
    if (!list) byParent.set(row.parentPid, (list = []));
    list.push(row);
  }
  const visited = new Set<number>([rootPid, selfPid]);
  const queue: Array<{ pid: number; createdAtMs: number; isRoot: boolean }> = [
    { pid: rootPid, createdAtMs: spawnedAt, isRoot: true },
  ];
  const descendants: number[] = [];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i]!;
    const minCreated = Math.max(spawnedAt, current.createdAtMs) - skewMs;
    for (const child of byParent.get(current.pid) ?? []) {
      if (child.pid <= 0 || visited.has(child.pid)) continue;
      if (child.createdAtMs < minCreated) continue;
      if (current.isRoot) {
        if (reusedAt !== undefined && child.createdAtMs >= reusedAt) continue;
        if (
          options.rootExitedAt !== undefined &&
          child.createdAtMs > options.rootExitedAt + skewMs
        )
          continue;
      }
      visited.add(child.pid);
      descendants.push(child.pid);
      queue.push({ pid: child.pid, createdAtMs: child.createdAtMs, isRoot: false });
    }
  }
  return descendants;
}

export async function stopWindowsTree(
  ops: WindowsTreeOps,
  graceMs = 300,
  budgetMs = 6000,
): Promise<string | undefined> {
  const safeGrace = Math.max(0, graceMs);
  const deadline = ops.now() + Math.max(safeGrace, budgetMs);
  const remaining = () => Math.max(0, deadline - ops.now());
  const rootGone = () => ops.rootExited() || !ops.isAlive(ops.rootPid);
  const pollUntil = async (pred: () => boolean, maxMs: number): Promise<boolean> => {
    if (pred()) return true;
    const until = ops.now() + Math.max(0, Math.min(maxMs, remaining()));
    while (ops.now() < until) {
      await ops.sleep(20);
      if (pred()) return true;
    }
    return pred();
  };

  let exitRace = false;
  let usedForceKillPid = false;

  if (rootGone()) {
    if (ops.hasOpenPipes()) await pollUntil(() => !ops.hasOpenPipes(), 50);
  } else {
    // Phase 1: stdin EOF grace period (zero external process spawns on clean exit).
    await pollUntil(() => rootGone() && !ops.hasOpenPipes(), safeGrace);
    if (rootGone()) {
      if (!ops.hasOpenPipes()) return;
      if (await pollUntil(() => !ops.hasOpenPipes(), 50)) return;
    } else {
      // Phase 2: taskkill /T /F with fallback to synchronous forceKillPid.
      const res =
        remaining() > 0
          ? await ops.taskkillTree(ops.rootPid, Math.min(2500, remaining()))
          : "denied";
      let needFallback = false;
      if (res === "ok") {
        if (await pollUntil(() => rootGone() && !ops.hasOpenPipes(), 200)) return;
        if (!rootGone()) needFallback = true;
      } else if (res === "not_found" && rootGone()) {
        exitRace = true;
      } else {
        needFallback = true;
      }
      if (needFallback) {
        if (rootGone()) {
          exitRace = true;
        } else {
          const killRes = ops.forceKillPid(ops.rootPid);
          usedForceKillPid = true;
          if (killRes === "gone") {
            await pollUntil(() => !ops.hasOpenPipes(), 50);
          } else if (killRes === "ok") {
            if (!(await pollUntil(rootGone, 200))) return UNVERIFIED_CLEANUP_ERROR;
            await pollUntil(() => !ops.hasOpenPipes(), 50);
          } else {
            if (!rootGone()) return PERMISSION_ERROR;
          }
        }
      }
    }
  }

  // Phase 3: Orphan descendant sweep (invariant: rootGone() === true here).
  if (!ops.hasOpenPipes() && !exitRace && !usedForceKillPid) return;
  if (remaining() <= 0)
    return ops.hasOpenPipes() ? UNVERIFIED_CLEANUP_ERROR : undefined;

  const deadObservedAt = ops.now();
  const reusedBefore = ops.isAlive(ops.rootPid);
  const rows = await ops.listProcesses(Math.min(4500, remaining()));
  if (!rows) return ops.hasOpenPipes() ? UNVERIFIED_CLEANUP_ERROR : undefined;

  const observedExitAt = ops.rootExitedAt();
  const effectiveExitedAt =
    observedExitAt !== undefined
      ? Math.min(observedExitAt, deadObservedAt)
      : deadObservedAt;
  const rootReused = reusedBefore || ops.isAlive(ops.rootPid);
  const descendants = findWindowsDescendants(
    rows,
    ops.rootPid,
    ops.spawnedAt,
    ops.selfPid,
    { rootExited: true, rootExitedAt: effectiveExitedAt, rootReused },
  );
  if (descendants.length === 0)
    return ops.hasOpenPipes() ? UNVERIFIED_CLEANUP_ERROR : undefined;

  for (let i = 0; i < descendants.length && remaining() > 0; i += TASKKILL_BATCH_SIZE) {
    const chunk = descendants.slice(i, i + TASKKILL_BATCH_SIZE);
    await ops.taskkillPids(chunk, Math.min(2000, remaining()));
  }
  let permissionDenied = false;
  for (const pid of descendants) {
    if (!ops.isAlive(pid)) continue;
    if (ops.forceKillPid(pid) === "denied" && ops.isAlive(pid))
      permissionDenied = true;
  }
  if (permissionDenied) return PERMISSION_ERROR;
  await pollUntil(
    () => descendants.every((pid) => !ops.isAlive(pid)) && !ops.hasOpenPipes(),
    200,
  );
  if (ops.hasOpenPipes() || descendants.some((pid) => ops.isAlive(pid)))
    return UNVERIFIED_CLEANUP_ERROR;
}

function resolveSystemBinary(subPath: string, fallback: string): string {
  const root = process.env.SystemRoot || process.env.WINDIR;
  if (root) {
    const full = path.win32.join(root, subPath);
    try {
      if (statSync(full).isFile()) return full;
    } catch {
      /* fall through to bare binary name */
    }
  }
  return fallback;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function forceKillSinglePid(pid: number): "ok" | "gone" | "denied" {
  try {
    process.kill(pid, "SIGKILL");
    return "ok";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ESRCH" ? "gone" : "denied";
  }
}

function runTaskkill(
  pids: readonly number[],
  timeoutMs: number,
): Promise<"ok" | "not_found" | "denied"> {
  if (pids.length === 0 || timeoutMs <= 0) return Promise.resolve("denied");
  const exe = resolveSystemBinary("System32\\taskkill.exe", "taskkill.exe");
  const args = ["/T", "/F", ...pids.flatMap((p) => ["/PID", String(p)])];
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: "ok" | "not_found" | "denied") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const child = spawn(exe, args, {
      env: process.env,
      stdio: "ignore",
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      finish("denied");
    }, timeoutMs);
    timer.unref();
    child.once("error", () => finish("denied"));
    child.once("exit", (code) => {
      if (code === 0) finish("ok");
      else if (code === 128) finish("not_found");
      else finish("denied");
    });
  });
}

function listWindowsProcesses(
  timeoutMs: number,
): Promise<readonly WindowsProcessInfo[] | undefined> {
  if (timeoutMs <= 0) return Promise.resolve(undefined);
  const ps = resolveSystemBinary(
    "System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    "powershell.exe",
  );
  const script =
    "$ErrorActionPreference='Stop'; ConvertTo-Json -Compress -InputObject @(Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,CreationDate | Select-Object ProcessId,ParentProcessId,CreationDate)";
  return new Promise((resolve) => {
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    const finish = (rows: readonly WindowsProcessInfo[] | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(rows);
    };
    const child = spawn(
      ps,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        env: process.env,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    const abort = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      child.stdout.destroy();
      finish(undefined);
    };
    const timer = setTimeout(abort, timeoutMs);
    timer.unref();
    child.once("error", () => finish(undefined));
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > CIM_MAX_BUFFER) {
        abort();
        return;
      }
      chunks.push(chunk);
    });
    child.once("close", (code) => {
      if (settled || code !== 0) {
        finish(undefined);
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (!raw) {
          finish(undefined);
          return;
        }
        const parsed: unknown = JSON.parse(raw);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        const rows: WindowsProcessInfo[] = [];
        for (const item of list) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const pid = typeof rec.ProcessId === "number" ? rec.ProcessId : NaN;
          const parentPid =
            typeof rec.ParentProcessId === "number" ? rec.ParentProcessId : NaN;
          const createdAtMs = parseWindowsCreationDate(rec.CreationDate);
          if (
            Number.isInteger(pid) &&
            pid > 0 &&
            Number.isInteger(parentPid) &&
            parentPid >= 0 &&
            createdAtMs !== undefined
          ) {
            rows.push({ pid, parentPid, createdAtMs });
          }
        }
        finish(rows);
      } catch {
        finish(undefined);
      }
    });
  });
}

export function stopProcessGroup(
  pid: number | undefined,
  graceMs?: number,
  options: StopProcessGroupOptions = {},
): Promise<string | undefined> {
  if (pid === undefined) return Promise.resolve(undefined);
  if (process.platform === "win32") {
    return stopWindowsTree(
      {
        isAlive: isPidAlive,
        rootExited: options.rootExited ?? (() => false),
        rootExitedAt: options.rootExitedAt ?? (() => undefined),
        taskkillTree: (targetPid, timeoutMs) => runTaskkill([targetPid], timeoutMs),
        taskkillPids: runTaskkill,
        forceKillPid: forceKillSinglePid,
        listProcesses: listWindowsProcesses,
        hasOpenPipes: options.hasOpenPipes ?? (() => false),
        sleep,
        now: Date.now,
        rootPid: pid,
        selfPid: process.pid,
        spawnedAt: options.spawnedAt ?? Date.now(),
      },
      graceMs ?? 300,
      options.budgetMs ?? 6000,
    );
  }
  return stopGroup(
    {
      signal: (s) => {
        process.kill(-pid, s);
      },
      sleep,
      now: Date.now,
    },
    graceMs ?? 1000,
  );
}
```

- [ ] **Step 5: Run tests & typecheck to verify Task 1 passes**

Run: `pnpm typecheck; if ($LASTEXITCODE -eq 0) { node --import tsx --test tests/process-group.test.ts }`
Expected: `tsc --noEmit` exits 0; all tests in `tests/process-group.test.ts` PASS.

- [ ] **Step 6: Commit**

```powershell
git add server/process-group.ts tests/process-group.test.ts
git commit -m "feat(win32): add 3-phase Windows process-tree reaper in process-group"
```

---

### Task 2: Platform Launch, Env Helpers & `execLaunch` (`server/platform.ts`)

**Files:**
- Create: `server/platform.ts`
- Create: `tests/platform.test.ts`

**Interfaces:**
- Consumes: `stopProcessGroup` from `./process-group`; `execCommand` from `@getpaseo/plugin/server`.
- Produces (exported from `server/platform.ts`):
  ```ts
  export function getEnv(
    env: Readonly<Record<string, string | undefined>>,
    name: string,
    platform?: NodeJS.Platform,
  ): string | undefined;
  export function mergeEnv(
    base: Readonly<Record<string, string>>,
    override: Readonly<Record<string, string>>,
    platform?: NodeJS.Platform,
  ): Record<string, string>;
  export function escapeCmdArg(arg: string): string;
  export interface PreparedLaunch {
    command: string;
    args: string[];
    spawnOptions: {
      shell: false;
      detached: boolean;
      windowsHide?: boolean;
      windowsVerbatimArguments?: boolean;
    };
  }
  export interface PrepareLaunchOptions {
    cwd?: string;
    platform?: NodeJS.Platform;
    isFile?: (filePath: string) => boolean;
    hostEnv?: Readonly<Record<string, string | undefined>>;
  }
  export function prepareLaunch(
    command: string,
    args: readonly string[],
    env: Readonly<Record<string, string>>,
    options?: PrepareLaunchOptions,
  ): PreparedLaunch;
  export interface ExecLaunchOptions {
    env: Readonly<Record<string, string>>;
    cwd?: string;
    timeout?: number;
    maxBuffer?: number;
    signal?: AbortSignal;
  }
  export function execLaunch(
    command: string,
    args: readonly string[],
    options: ExecLaunchOptions,
  ): Promise<{ stdout: string }>;
  ```

- [ ] **Step 1: Write failing tests in `tests/platform.test.ts`**

Create `tests/platform.test.ts`:

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getEnv,
  mergeEnv,
  escapeCmdArg,
  prepareLaunch,
  execLaunch,
} from "../server/platform.ts";

test("mergeEnv and getEnv are case-insensitive on win32 and case-sensitive on posix", () => {
  assert.deepEqual(
    mergeEnv({ Path: "A", UserProfile: "C:\\a", FOO: "1" }, { PATH: "B", userprofile: "C:\\b" }, "win32"),
    { FOO: "1", PATH: "B", userprofile: "C:\\b" },
  );
  assert.deepEqual(
    mergeEnv({ Path: "A", PATH: "A2" }, {}, "win32"),
    { PATH: "A2" },
  );
  assert.deepEqual(
    mergeEnv({ Path: "A" }, { PATH: "B" }, "linux"),
    { Path: "A", PATH: "B" },
  );
  assert.equal(getEnv({ UserProfile: "C:\\a" }, "USERPROFILE", "win32"), "C:\\a");
  assert.equal(getEnv({ UserProfile: "C:\\a" }, "USERPROFILE", "linux"), undefined);
});

test("prepareLaunch posix returns direct detached spawn", () => {
  const res = prepareLaunch("agy", ["acp", "--disable-telemetry"], {}, { platform: "linux" });
  assert.deepEqual(res, {
    command: "agy",
    args: ["acp", "--disable-telemetry"],
    spawnOptions: { shell: false, detached: true },
  });
});

test("prepareLaunch win32 resolves PATHEXT-first, skips shims/non-launchable exts/relative PATH, and prevents CWD hijack", () => {
  const files = new Set([
    "agy.cmd", // decoy for "." PATH entry (must be skipped!)
    "bin\\agy.cmd", // decoy for ".\\bin" PATH entry (must be skipped!)
    "\\bin\\agy.cmd", // decoy for "\\bin" PATH entry (must be skipped!)
    "C:bin\\agy.cmd", // decoy for "C:bin" PATH entry (must be skipped!)
    "missing.exe", // decoy for "." PATH entry on missing-command test
    "bin\\missing.exe", // decoy for ".\\bin" PATH entry on missing-command test
    "C:\\early\\agy", // extensionless POSIX script in earlier PATH dir (must be skipped!)
    "C:\\npm\\agy", // extensionless #!/bin/sh shim
    "C:\\npm\\agy.cmd",
    "C:\\npm\\agy.ps1",
    "C:\\npm\\agy.js",
    "C:\\bin\\tool.exe",
    "C:\\bin\\agy.dev.cmd",
    "C:\\custom\\agy.bin",
    "C:\\Program Files\\My Tools\\wrap.cmd",
    "C:\\alt\\my.cmd",
  ]);
  // Directory names (not in `files`) return false from isFile, modeling statSync().isFile()
  const lowerFiles = new Set([...files].map((f) => f.toLowerCase()));
  const isFile = (p: string) => lowerFiles.has(p.toLowerCase());
  const hostEnv = { SystemRoot: "C:\\Windows" };

  // Side-by-side #!/bin/sh + .cmd + .ps1/.js, preceded by relative PATH & earlier POSIX script -> picks C:\npm\agy.cmd
  const shim = prepareLaunch(
    "agy",
    ["acp", "C:\\a b\\c&d"],
    { Path: ".;.\\bin;\\bin;C:bin;C:\\early;C:\\npm", PATHEXT: ".PS1;.JS;.EXE;.CMD" },
    { platform: "win32", isFile, hostEnv },
  );
  assert.equal(shim.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(shim.args[0], "/d");
  assert.equal(shim.args[1], "/v:off");
  assert.equal(shim.args[2], "/s");
  assert.equal(shim.args[3], "/c");
  assert.ok(shim.args[4]!.includes('"C:\\npm\\agy.cmd"'));
  assert.equal(shim.spawnOptions.windowsHide, true);
  assert.equal(shim.spawnOptions.windowsVerbatimArguments, true);
  assert.equal(shim.spawnOptions.detached, false);

  // ComSpec precedence: env.ComSpec -> hostEnv.ComSpec -> hostEnv.SystemRoot
  const fromEnvComSpec = prepareLaunch(
    "agy",
    [],
    { PATH: "C:\\npm", ComSpec: "D:\\custom\\cmd.exe" },
    { platform: "win32", isFile, hostEnv: { ComSpec: "E:\\host\\cmd.exe", SystemRoot: "C:\\Windows" } },
  );
  assert.equal(fromEnvComSpec.command, "D:\\custom\\cmd.exe");
  const fromHostComSpec = prepareLaunch(
    "agy",
    [],
    { PATH: "C:\\npm" },
    { platform: "win32", isFile, hostEnv: { ComSpec: "E:\\host\\cmd.exe", SystemRoot: "C:\\Windows" } },
  );
  assert.equal(fromHostComSpec.command, "E:\\host\\cmd.exe");

  // Direct .exe skips cmd.exe
  const exe = prepareLaunch(
    "tool",
    ["--version"],
    { PATH: "C:\\bin" },
    { platform: "win32", isFile, hostEnv },
  );
  assert.equal(exe.command, "C:\\bin\\tool.exe");
  assert.deepEqual(exe.args, ["--version"]);
  assert.equal(exe.spawnOptions.shell, false);
  assert.equal(exe.spawnOptions.windowsHide, true);
  assert.equal(exe.spawnOptions.windowsVerbatimArguments, undefined);

  // Explicit bare extension works even when omitted from custom PATHEXT
  const explicitCmd = prepareLaunch(
    "my.cmd",
    ["--version"],
    { PATH: "C:\\alt", PATHEXT: ".EXE" },
    { platform: "win32", isFile, hostEnv },
  );
  assert.equal(explicitCmd.command, "C:\\Windows\\System32\\cmd.exe");
  assert.ok(explicitCmd.args[4]!.includes('"C:\\alt\\my.cmd"'));

  const explicitExe = prepareLaunch(
    "tool.exe",
    ["--version"],
    { PATH: "C:\\bin", PATHEXT: ".CMD" },
    { platform: "win32", isFile, hostEnv },
  );
  assert.equal(explicitExe.command, "C:\\bin\\tool.exe");

  // Dotted basename resolves via PATHEXT
  const dotted = prepareLaunch(
    "agy.dev",
    ["acp"],
    { PATH: "C:\\bin" },
    { platform: "win32", isFile, hostEnv },
  );
  assert.ok(dotted.args[4]!.includes('"C:\\bin\\agy.dev.cmd"'));

  // Quoted PATH entry
  const quoted = prepareLaunch(
    "wrap",
    [],
    { PATH: '"C:\\Program Files\\My Tools"' },
    { platform: "win32", isFile, hostEnv },
  );
  assert.ok(quoted.args[4]!.includes('"C:\\Program Files\\My Tools\\wrap.cmd"'));

  // Path-qualified custom extensionless PE binary falls back to exact match
  const custom = prepareLaunch(
    "C:\\custom\\agy.bin",
    ["acp"],
    {},
    { platform: "win32", isFile, hostEnv },
  );
  assert.equal(custom.command, "C:\\custom\\agy.bin");

  // Unresolved bare command throws coded ENOENT (never falls back to untrusted cwd)
  assert.throws(
    () => prepareLaunch("missing", [], { PATH: ".;.\\bin;C:\\bin" }, { platform: "win32", isFile, hostEnv }),
    (err: NodeJS.ErrnoException) => err.code === "ENOENT" && /启动/.test(err.message),
  );

  // Missing path-qualified .cmd throws coded ENOENT (never invokes cmd.exe)
  assert.throws(
    () => prepareLaunch("C:\\missing\\agy.cmd", [], {}, { platform: "win32", isFile, hostEnv }),
    (err: NodeJS.ErrnoException) => err.code === "ENOENT" && /启动/.test(err.message),
  );

  // Control characters and quotes in batch path rejected
  assert.throws(
    () => prepareLaunch("C:\\npm\\agy.cmd", ["ok\nbad"], {}, { platform: "win32", isFile, hostEnv }),
    /控制字符/,
  );
  assert.throws(
    () => prepareLaunch("C:\\npm\\agy.cmd", ["ok\0bad"], {}, { platform: "win32", isFile, hostEnv }),
    /控制字符/,
  );
  assert.throws(
    () => prepareLaunch('C:\\npm\\a"b.cmd', [], {}, { platform: "win32", isFile: () => true, hostEnv }),
    /控制字符/,
  );
});

test("escapeCmdArg handles empty string, trailing backslashes, spaces, quotes, and metacharacters", () => {
  assert.equal(escapeCmdArg(""), '^^^"^^^"');
  assert.ok(escapeCmdArg("C:\\dir\\").includes('\\\\^^^"'));
  const escaped = escapeCmdArg('C:\\a b\\c&d 100%PATH% !OS! "q" ^|< >');
  assert.ok(escaped.includes("^^^%"));
  assert.ok(escaped.includes("^^^&"));
  assert.ok(escaped.includes("^^^!"));
  assert.ok(escaped.includes("^^^|"));
  assert.ok(escaped.includes("^^^<"));
  assert.ok(escaped.includes("^^^>"));
  assert.ok(escaped.includes("^^^^"));
});

test("execLaunch decodes split UTF-8 stdout and rejects on abort, exit error, ENOENT, and maxBuffer", async () => {
  const utf8 = await execLaunch(
    process.execPath,
    ["-e", "const b=Buffer.from('中文🚀');process.stdout.write(b.subarray(0,2));setTimeout(()=>process.stdout.write(b.subarray(2)),10);"],
    { env: {}, timeout: 5000, maxBuffer: 8192 },
  );
  assert.equal(utf8.stdout, "中文🚀");

  const abort = new AbortController();
  abort.abort(new Error("PRIVATE_ABORT_SECRET"));
  await assert.rejects(
    execLaunch(process.execPath, ["-e", "console.log('ok')"], {
      env: {},
      signal: abort.signal,
    }),
    (err: Error) => err.name === "AbortError",
  );

  await assert.rejects(
    execLaunch("/nonexistent/agy-binary", [], { env: {}, timeout: 5000 }),
  );
  await assert.rejects(
    execLaunch(process.execPath, ["-e", "process.stdout.write('x'.repeat(20000))"], {
      env: {},
      timeout: 5000,
      maxBuffer: 4096,
    }),
  );
});

test("win32 execLaunch redacts secrets, enforces stderr maxBuffer, and reaps stderr-only orphans on timeout", { skip: process.platform !== "win32" }, async () => {
  const abort = new AbortController();
  abort.abort(new Error("PRIVATE_ABORT_SECRET"));
  await assert.rejects(
    execLaunch(process.execPath, ["-e", "console.log('ok')"], {
      env: {},
      signal: abort.signal,
    }),
    (err: Error) => err.name === "AbortError" && !err.message.includes("PRIVATE_ABORT_SECRET") && err.cause === undefined,
  );

  await assert.rejects(
    execLaunch(process.execPath, ["-e", "console.error('PRIVATE_STDERR');process.exit(2)"], {
      env: {},
      timeout: 5000,
      maxBuffer: 8192,
    }),
    (err: Error) => !err.message.includes("PRIVATE_STDERR") && err.cause === undefined,
  );

  await assert.rejects(
    execLaunch(process.execPath, ["-e", "process.stderr.write('e'.repeat(20000))"], {
      env: {},
      timeout: 5000,
      maxBuffer: 4096,
    }),
    (err: Error) => err.cause === undefined,
  );

  // Timeout with detached stderr-only orphan child must reject cleanly and reap the orphan
  const dir = mkdtempSync(join(tmpdir(), "agy-stderr-"));
  const pidFile = join(dir, "pid");
  let orphanPid: number | undefined;
  try {
    await assert.rejects(
      execLaunch(
        process.execPath,
        [
          "-e",
          `const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore','ignore','inherit'],detached:true,windowsHide:true});require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));process.exit(0);`,
        ],
        { env: {}, timeout: 1200, maxBuffer: 8192 },
      ),
    );
    const { existsSync, readFileSync } = await import("node:fs");
    assert.ok(existsSync(pidFile), "stderr-only orphan child must start before timeout");
    orphanPid = Number(readFileSync(pidFile, "utf8").trim());
    let alive = true;
    try { process.kill(orphanPid, 0); } catch { alive = false; }
    assert.equal(alive, false);
  } finally {
    if (orphanPid) {
      try { process.kill(orphanPid, "SIGKILL"); } catch { /* already gone */ }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("win32 integration: .cmd wrapper in spaced path round-trips special args, --version, and reaps tree on timeout", { skip: process.platform !== "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agy cmd "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bat = join(dir, "my wrapper.cmd");
  writeFileSync(
    bat,
    `@echo off\r\n"${process.execPath}" -e "if(process.argv.includes('--version')){console.log('1.5.17');process.exit(0);}console.log(JSON.stringify(process.argv.slice(1)))" -- %*\r\n`,
  );
  const specialArgs = ["acp", "--dir", "C:\\a b\\c&d", "100%PATH%ok", "!OS!", 'a"b', "x|y<z>", ""];
  const { stdout } = await execLaunch(bat, specialArgs, {
    env: { PATH: "SHOULD_NOT_EXPAND", OS: "SHOULD_NOT_EXPAND" }, // omits ComSpec/SystemRoot while proving %PATH%/!OS! are not expanded
    timeout: 5000,
    maxBuffer: 65536,
  });
  assert.deepEqual(JSON.parse(stdout.trim()), specialArgs);

  const ver = await execLaunch(bat, ["--version"], { env: {}, timeout: 5000, maxBuffer: 8192 });
  assert.equal(ver.stdout.trim(), "1.5.17");

  // Timeout cleanup of .cmd wrapper tree
  const hangBat = join(dir, "hang.cmd");
  const pidFile = join(dir, "hang.pid");
  writeFileSync(
    hangBat,
    `@echo off\r\n"${process.execPath}" -e "require('node:fs').writeFileSync(process.env.PID_FILE,String(process.pid));setInterval(()=>{},1000)"\r\n`,
  );
  let childPid: number | undefined;
  try {
    await assert.rejects(execLaunch(hangBat, [], { env: { PID_FILE: pidFile }, timeout: 1200, maxBuffer: 8192 }));
    const { existsSync, readFileSync } = await import("node:fs");
    assert.ok(existsSync(pidFile), "hang.cmd child must start before timeout");
    childPid = Number(readFileSync(pidFile, "utf8").trim());
    let alive = true;
    try { process.kill(childPid, 0); } catch { alive = false; }
    assert.equal(alive, false);
  } finally {
    if (childPid) {
      try { process.kill(childPid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --import tsx --test tests/platform.test.ts`
Expected: FAIL because `server/platform.ts` does not exist yet.

- [ ] **Step 3: Implement `server/platform.ts`**

Create `server/platform.ts`:

```ts
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { stopProcessGroup } from "./process-group";

const DEFAULT_PATHEXT = [".com", ".exe", ".bat", ".cmd"];
const LAUNCHABLE_EXTS = new Set(DEFAULT_PATHEXT);
const HAS_LAUNCHABLE_EXT = /\.(?:com|exe|bat|cmd)$/i;
const BATCH_EXT = /\.(?:cmd|bat)$/i;
const WINDOWS_ABS_DIR = /^(?:[A-Za-z]:[\\/]|\\\\(?![.?])[^\\/]+[\\/][^\\/]+)/;
const LAUNCH_NOT_FOUND_ERROR = "无法启动官方 agy，请检查 Paseo 的可执行文件路径。";
const CONTROL_CHAR_ERROR = "启动参数包含不受支持的控制字符。";

export function getEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  if (platform !== "win32") return undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

export function mergeEnv(
  base: Readonly<Record<string, string>>,
  override: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (platform !== "win32") return { ...base, ...override };
  const result: Record<string, string> = {};
  const index = new Map<string, string>();
  const apply = (source: Readonly<Record<string, string>>) => {
    for (const [key, value] of Object.entries(source)) {
      const lower = key.toLowerCase();
      const prev = index.get(lower);
      if (prev !== undefined && prev !== key) delete result[prev];
      result[key] = value;
      index.set(lower, key);
    }
  };
  apply(base);
  apply(override);
  return result;
}

export function escapeCmdArg(arg: string): string {
  let s = String(arg);
  s = s.replace(/(\\*)"/g, '$1$1\\"');
  s = s.replace(/(\\*)$/, "$1$1");
  s = `"${s}"`;
  s = s.replace(/([()%!^"<>&|])/g, "^$1");
  s = s.replace(/([()%!^"<>&|])/g, "^$1");
  return s;
}

export interface PreparedLaunch {
  command: string;
  args: string[];
  spawnOptions: {
    shell: false;
    detached: boolean;
    windowsHide?: boolean;
    windowsVerbatimArguments?: boolean;
  };
}

export interface PrepareLaunchOptions {
  cwd?: string;
  platform?: NodeJS.Platform;
  isFile?: (filePath: string) => boolean;
  hostEnv?: Readonly<Record<string, string | undefined>>;
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function notFoundError(): NodeJS.ErrnoException {
  return Object.assign(new Error(LAUNCH_NOT_FOUND_ERROR), { code: "ENOENT" });
}

export function prepareLaunch(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  options: PrepareLaunchOptions = {},
): PreparedLaunch {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return {
      command,
      args: [...args],
      spawnOptions: { shell: false, detached: true },
    };
  }
  if (command.includes("\0") || args.some((a) => a.includes("\0")))
    throw new Error(CONTROL_CHAR_ERROR);
  if (command.trim() === "") throw notFoundError();

  const isFile = options.isFile ?? isRegularFile;
  const hostEnv = options.hostEnv ?? process.env;
  const rawExt = getEnv(env, "PATHEXT", platform) || DEFAULT_PATHEXT.join(";");
  const pathExts = rawExt
    .split(";")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.length > 0 && LAUNCHABLE_EXTS.has(e));
  const exts = pathExts.length > 0 ? pathExts : DEFAULT_PATHEXT;

  const probeWithPathExt = (
    basePath: string,
    allowExactFallback: boolean,
  ): string | undefined => {
    if (HAS_LAUNCHABLE_EXT.test(basePath))
      return isFile(basePath) ? basePath : undefined;
    for (const ext of exts) {
      const candidate = basePath + ext;
      if (isFile(candidate)) return candidate;
    }
    if (allowExactFallback && isFile(basePath)) return basePath;
    return undefined;
  };

  let resolvedCommand: string;
  const pathQualified =
    command.includes("/") || command.includes("\\") || /^[A-Za-z]:/.test(command);
  if (pathQualified) {
    const resolved = path.win32.resolve(options.cwd ?? process.cwd(), command);
    const match = probeWithPathExt(resolved, true);
    if (match === undefined && BATCH_EXT.test(resolved)) throw notFoundError();
    resolvedCommand = match ?? resolved;
  } else {
    const rawPath = getEnv(env, "PATH", platform) ?? "";
    let match: string | undefined;
    for (const rawDir of rawPath.split(";")) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, "$1").trim();
      if (!dir || !WINDOWS_ABS_DIR.test(dir)) continue;
      match = probeWithPathExt(path.win32.join(dir, command), false);
      if (match) break;
    }
    if (match === undefined) throw notFoundError();
    resolvedCommand = match;
  }

  if (!BATCH_EXT.test(resolvedCommand)) {
    return {
      command: resolvedCommand,
      args: [...args],
      spawnOptions: { shell: false, detached: false, windowsHide: true },
    };
  }

  if (
    /[\r\n\0"]/.test(resolvedCommand) ||
    args.some((a) => /[\r\n\0]/.test(a))
  )
    throw new Error(CONTROL_CHAR_ERROR);

  const cmdPart = `"${resolvedCommand.replace(/%/g, '"^%"')}"`;
  const commandLine = [cmdPart, ...args.map(escapeCmdArg)].join(" ");
  const systemRoot =
    getEnv(env, "SystemRoot", platform) || getEnv(hostEnv, "SystemRoot", platform);
  const comSpec =
    getEnv(env, "ComSpec", platform) ||
    getEnv(hostEnv, "ComSpec", platform) ||
    (systemRoot ? path.win32.join(systemRoot, "System32", "cmd.exe") : "cmd.exe");

  return {
    command: comSpec,
    args: ["/d", "/v:off", "/s", "/c", `"${commandLine}"`],
    spawnOptions: {
      shell: false,
      detached: false,
      windowsHide: true,
      windowsVerbatimArguments: true,
    },
  };
}

export interface ExecLaunchOptions {
  env: Readonly<Record<string, string>>;
  cwd?: string;
  timeout?: number;
  maxBuffer?: number;
  signal?: AbortSignal;
}

function makeAbortError(): Error {
  const err = new Error("Command execution aborted.");
  err.name = "AbortError";
  return err;
}

export async function execLaunch(
  command: string,
  args: readonly string[],
  options: ExecLaunchOptions,
): Promise<{ stdout: string }> {
  if (process.platform !== "win32") {
    return execCommand(command, [...args], {
      env: options.env as Record<string, string>,
      cwd: options.cwd,
      timeout: options.timeout,
      maxBuffer: options.maxBuffer,
      signal: options.signal,
    });
  }
  if (options.signal?.aborted) throw makeAbortError();

  const normalizedEnv = mergeEnv(options.env, {}, "win32");
  const prepared = prepareLaunch(command, args, normalizedEnv, {
    cwd: options.cwd,
    platform: "win32",
  });
  const maxBuffer = options.maxBuffer ?? 1024 * 1024;
  const spawnedAt = Date.now();

  return new Promise<{ stdout: string }>((resolve, reject) => {
    const child = spawn(prepared.command, prepared.args, {
      ...prepared.spawnOptions,
      cwd: options.cwd,
      env: normalizedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let settled = false;
    let aborting = false;
    let exitedAt: number | undefined;
    let stdoutClosed = false;
    let stderrClosed = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanupListeners = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onSignalAbort);
    };
    const isOpen = (s: NodeJS.ReadableStream & { readableEnded?: boolean; destroyed?: boolean }, flag: boolean) =>
      !flag && !s.readableEnded && !s.destroyed;
    const hasOpenPipes = () =>
      isOpen(child.stdout, stdoutClosed) || isOpen(child.stderr, stderrClosed);

    const abortRun = (error: Error) => {
      if (settled || aborting) return;
      aborting = true;
      cleanupListeners();
      void stopProcessGroup(child.pid, 0, {
        spawnedAt,
        rootExited: () =>
          exitedAt !== undefined ||
          child.exitCode !== null ||
          child.signalCode !== null,
        rootExitedAt: () => exitedAt,
        hasOpenPipes,
      }).finally(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        if (!settled) {
          settled = true;
          reject(error);
        }
      });
    };

    const onSignalAbort = () => abortRun(makeAbortError());
    options.signal?.addEventListener("abort", onSignalAbort, { once: true });

    if (options.timeout !== undefined && options.timeout > 0) {
      timer = setTimeout(
        () => abortRun(new Error("Command timed out.")),
        options.timeout,
      );
      timer.unref();
    }

    child.once("exit", () => {
      exitedAt = Date.now();
    });
    child.stdout.once("end", () => {
      stdoutClosed = true;
    });
    child.stdout.once("close", () => {
      stdoutClosed = true;
    });
    child.stderr.once("end", () => {
      stderrClosed = true;
    });
    child.stderr.once("close", () => {
      stderrClosed = true;
    });

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled || aborting) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maxBuffer) {
        abortRun(new Error("Command output exceeded maxBuffer."));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (settled || aborting) return;
      stderrBytes += chunk.byteLength;
      if (stderrBytes > maxBuffer) {
        abortRun(new Error("Command output exceeded maxBuffer."));
      }
    });

    child.once("error", () => {
      if (settled || aborting) return;
      settled = true;
      cleanupListeners();
      reject(new Error("Command execution failed."));
    });
    child.once("close", (code, signalName) => {
      if (settled || aborting) return;
      settled = true;
      cleanupListeners();
      if (code === 0 && signalName === null) {
        resolve({ stdout: Buffer.concat(stdoutChunks).toString("utf8") });
      } else {
        reject(new Error("Command execution failed."));
      }
    });
  });
}
```

- [ ] **Step 4: Run tests & typecheck to verify Task 2 passes**

Run: `pnpm typecheck; if ($LASTEXITCODE -eq 0) { node --import tsx --test tests/platform.test.ts }`
Expected: `tsc --noEmit` exits 0; all tests in `tests/platform.test.ts` PASS.

- [ ] **Step 4: Commit**

```powershell
git add server/platform.ts tests/platform.test.ts
git commit -m "feat(win32): add platform launch resolver, env helpers, and execLaunch"
```

---

### Task 3: Windows Transport Integration & Transport Tests (`server/transport.ts`)

**Files:**
- Modify: `server/transport.ts:1-362`
- Modify: `tests/transport.test.ts:53-117`
- Modify: `tests/transport-regression.test.ts:27-48`
- Modify: `tests/stream-pressure.test.ts:9-15`
- Modify: `tests/platform.test.ts` (append Windows `.cmd` `createTransport` integration test)

**Interfaces:**
- Consumes: `mergeEnv`, `prepareLaunch` from `./platform`; `stopProcessGroup` from `./process-group`.
- Produces: `createTransport(launch, context, hint, limits?, onFailure?): OwnedTransport` (signature unchanged; works on `win32` as well as POSIX).

- [ ] **Step 1: Read `docs/acp-stall-recovery.md` (mandatory per `CLAUDE.md`) and update transport tests first**

1. Update `tests/transport.test.ts`:
   - Import `realpathSync` from `"node:fs"` and `tmpdir` from `"node:os"`.
   - In `"cleanup owns descendants even after the launcher exits"` (lines 62–77), update the child spawn options so Windows actually detaches the grandchild from libuv's default job and assert liveness before `t.close()`:
     ```ts
     test("cleanup owns descendants even after the launcher exits", async () => {
       const t = make(
         `const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:['ignore','inherit','inherit'],detached:process.platform==='win32',windowsHide:true});console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{pid:c.pid}}));setTimeout(()=>process.exit(0),60);`,
       );
       const m = await t.stream.readable.getReader().read();
       const pid = (m.value as { result: { pid: number } }).result.pid;
       try {
         await sleep(120);
         assert.equal(alive(pid), true);
         await t.close();
         await sleep(80);
         assert.equal(alive(pid), false);
       } finally {
         if (alive(pid)) process.kill(pid, "SIGKILL");
         await t.close();
       }
     });
     ```
   - In `"native cwd and environment are preserved"` (lines 94–117), replace `"/tmp"` and `"/private/tmp"` with `const expectedCwd = realpathSync.native(tmpdir());`.

2. Update `tests/transport-regression.test.ts:27-31`:
   ```ts
   test("stdin EPIPE cannot discard a final stdout reply", async () => {
     const code =
       process.platform === "win32"
         ? `const {spawn}=require('node:child_process');spawn(process.execPath,['-e',"setTimeout(()=>{console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{ready:true}}));setTimeout(()=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:2,result:{final:true}})),40);setTimeout(()=>process.exit(0),80);},40)"],{stdio:['ignore','inherit','inherit'],detached:true,windowsHide:true});process.exit(0);`
         : `require('node:fs').closeSync(0);console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{ready:true}}));setTimeout(()=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:2,result:{final:true}})),30);setTimeout(()=>process.exit(0),70);`;
     const t = make(code);
   ```

3. Update `tests/stream-pressure.test.ts:9`:
   ```ts
   test("slow consumption backpressures a large producer and preserves every frame", { timeout: process.platform === "win32" ? 30000 : 15000 }, async () => {
   ```

4. In `tests/platform.test.ts`, add `import { createTransport } from "../server/transport.ts";` to the top-of-file import block, and append the following Windows `.cmd` `createTransport` integration test (including process-tree cleanup on close and CWD-hijack decoy verification) to the end of `tests/platform.test.ts`:
   ```ts
   test("win32 integration: createTransport supports .cmd wrapper, reaps tree on close, and never executes cwd decoy on ENOENT", { skip: process.platform !== "win32" }, async (t) => {
     const dir = mkdtempSync(join(tmpdir(), "agy-tr-"));
     t.after(() => rmSync(dir, { recursive: true, force: true }));
     const bat = join(dir, "echo acp.cmd");
     writeFileSync(
       bat,
       `@echo off\r\n"${process.execPath}" -e "require('node:readline').createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{ok:true,pid:process.pid}}))});setInterval(()=>{},1000)" %*\r\n`,
     );
     const tr = createTransport(
       { command: bat, args: [], env: {} },
       { cwd: dir, env: {} },
       () => {},
     );
     let childPid: number | undefined;
     try {
       const w = tr.stream.writable.getWriter();
       const r = tr.stream.readable.getReader();
       await w.write({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} });
       const reply = (await r.read()).value as { jsonrpc: string; id: number; result: { ok: boolean; pid: number } };
       assert.equal(reply.id, 7);
       assert.equal(reply.result.ok, true);
       childPid = reply.result.pid;
     } finally {
       await tr.close();
     }
     let childAlive = true;
     try { process.kill(childPid!, 0); } catch { childAlive = false; }
     assert.equal(childAlive, false);

     // Decoy agy.cmd in untrusted cwd must NEVER be executed when bare command is missing from PATH
     writeFileSync(join(dir, "decoy-agy.cmd"), "@echo off\r\necho HIJACKED\r\n");
     const missing = createTransport(
       { command: "decoy-agy", args: [], env: { PATH: "" } },
       { cwd: dir, env: {} },
       () => {},
     );
     try {
       await assert.rejects(missing.stream.readable.getReader().read(), /启动/);
     } finally {
       await missing.close();
       await missing.finished;
     }
   });
   ```

- [ ] **Step 2: Run transport tests to verify they currently fail on `win32`**

Run: `node --import tsx --test tests/transport.test.ts`
Expected: FAIL with `"当前进程管理实现仅支持 macOS / Linux。"` on Windows.

- [ ] **Step 3: Update `server/transport.ts` for cross-platform Windows support**

Modify `server/transport.ts`:
1. Add `import { mergeEnv, prepareLaunch, type PreparedLaunch } from "./platform";` alongside the existing relative imports at the top of `server/transport.ts`.
2. Replace lines 61–75 (removing the `win32` hard throw and relocating `const watch = new Watch(limits);` cleanly so it is declared once) with:
   ```ts
     for (const [key, value] of Object.entries(limits)) {
       if (key === "quietDiag" && value === undefined) continue;
       if (value === undefined || !Number.isFinite(value) || value <= 0)
         throw new Error("Watch 时间限制必须是正数。");
     }
     const watch = new Watch(limits);
     const mergedEnv = mergeEnv(launch.env, context.env);
     let prepared: PreparedLaunch;
     try {
       prepared = prepareLaunch(launch.command, launch.args, mergedEnv, {
         cwd: context.cwd,
       });
     } catch (error) {
       const message =
         error instanceof Error
           ? error.message
           : "无法启动官方 agy，请检查 Paseo 的可执行文件路径。";
       onFailure(message);
       const err = new Error(message);
       const stream: AcpStream = {
         readable: new ReadableStream<AcpStreamMessage>({
           start(c) {
             c.error(err);
           },
         }),
         writable: new WritableStream<AcpStreamMessage>({
           write() {
             throw err;
           },
         }),
       };
       return {
         stream,
         close: () => Promise.resolve(),
         finished: Promise.resolve(),
         pid: undefined,
         watch,
       };
     }
     const spawnedAt = Date.now();
     const child = spawn(prepared.command, prepared.args, {
       ...prepared.spawnOptions,
       cwd: context.cwd,
       env: mergedEnv,
       stdio: "pipe",
     });
   ```
3. Replace line 99 (`const stopOwned = () => (groupClosing ??= stopProcessGroup(child.pid));`) with:
   ```ts
     let exitedAt: number | undefined;
     let drainDeferred = false;
     const rootExited = () =>
       exitedAt !== undefined ||
       child.exitCode !== null ||
       child.signalCode !== null;
     const isPipeOpen = (
       s: NodeJS.ReadableStream & { readableEnded?: boolean; destroyed?: boolean },
     ) => !s.readableEnded && !s.destroyed;
     const hasOpenPipes = () => isPipeOpen(child.stdout) || isPipeOpen(child.stderr);
     const stopOwned = () =>
       (groupClosing ??= stopProcessGroup(child.pid, undefined, {
         spawnedAt,
         rootExited,
         rootExitedAt: () => exitedAt,
         hasOpenPipes,
       }));
   ```
4. Replace lines 349–354 (`child.once("exit", ...)`) to record `exitedAt`:
   ```ts
     child.once("exit", (code, signal) => {
       exitedAt = Date.now();
       exitInfo = { code, signal };
       exited();
       if (child.stdout.readableEnded) void endOutput();
       else drainThenClose();
     });
   ```
5. In `close()` (right after `rejectPendingWrite?.(); child.stdin.destroy(); watch.activity.clear();`), add the Windows-only paused-stdout resume and 50ms clean-exit pipe settle before `await stopOwned()`:
   ```ts
   if (process.platform === "win32") {
     if (child.stdout.isPaused()) child.stdout.resume();
     if (rootExited() && hasOpenPipes()) {
       await new Promise<void>((resolve) => {
         let done = false;
         const finishSettle = () => {
           if (done) return;
           done = true;
           clearTimeout(settleTimer);
           child.stdout.off("end", check);
           child.stdout.off("close", check);
           child.stderr.off("end", check);
           child.stderr.off("close", check);
           resolve();
         };
         const check = () => {
           if (!hasOpenPipes()) finishSettle();
         };
         child.stdout.on("end", check);
         child.stdout.on("close", check);
         child.stderr.on("end", check);
         child.stderr.on("close", check);
         const settleTimer = setTimeout(finishSettle, 50);
         settleTimer.unref();
         check();
       });
     }
   }
   ```
6. Update `drainThenClose()`:
   ```ts
   const drainThenClose = () => {
     if (closed || exitTimer) return;
     if (process.platform === "win32") {
       if (!isPipeOpen(child.stdout)) return;
       if (child.stdout.isPaused()) {
         drainDeferred = true;
         return;
       }
     }
     // Do not manufacture EOF while stdout is paused with unread final frames.
     // Reap pipe-holding descendants; only the real stdout 'end' flushes the decoder.
     exitTimer = setTimeout(() => {
       exitTimer = undefined;
       if (closed) return;
       if (process.platform === "win32") {
         if (!isPipeOpen(child.stdout)) return;
         if (child.stdout.isPaused()) {
           drainDeferred = true;
           return;
         }
       }
       void stopOwned().then((error) => {
         if (error) {
           recordFailure(error);
           hint(error);
           void close();
         }
       });
     }, 1000);
     exitTimer.unref();
   };
   ```
7. In `stream.readable.pull()` right after `child.stdout.resume();`:
   ```ts
   if (process.platform === "win32" && drainDeferred) {
     drainDeferred = false;
     drainThenClose();
   }
   ```

- [ ] **Step 4: Run transport, regression, pressure, and platform tests**

Run: `pnpm typecheck; if ($LASTEXITCODE -eq 0) { node --import tsx --test tests/transport.test.ts tests/transport-regression.test.ts tests/stream-pressure.test.ts tests/stop-pressure.test.ts tests/platform.test.ts }`
Expected: All tests PASS on Windows.

- [ ] **Step 4: Commit**

```powershell
git add server/transport.ts tests/transport.test.ts tests/transport-regression.test.ts tests/stream-pressure.test.ts tests/platform.test.ts
git commit -m "feat(win32): enable Windows transport with backpressure deferral and cmd wrapper support"
```

---

### Task 4: Cross-Platform `session-cwd` Normalization (`server/session-cwd.ts`)

**Files:**
- Modify: `server/session-cwd.ts:1-83`
- Modify: `tests/session-cwd.test.ts:1-215`

**Interfaces:**
- Consumes: Node built-ins (`node:fs`, `node:path`, `node:url`).
- Produces (exported from `server/session-cwd.ts`):
  - `normalizeSessionCwd(cwd: string, fs?: { lstat: StatPath; stat: StatPath }, platform?: NodeJS.Platform): string`
  - `normalizeSessionCwds(sessions: readonly ProviderSessionSummary[], normalize?: (cwd: string) => string): ProviderSessionSummary[]`

- [ ] **Step 1: Update `tests/session-cwd.test.ts` with exact cross-platform Windows & POSIX cases**

Apply these exact edits to `tests/session-cwd.test.ts`:

1. Lines 25 and 100 (NTFS forbids `?` in real directory names):
   ```ts
   const specialDir = process.platform === "win32" ? "a+b #%&" : "a+b #?%&";
   // Line 25:
   for (const name of ["中文项目", "space name", "café 🚀", specialDir, "中文/嵌套 项目"]) {
   // Line 100:
   for (const name of ["中文项目", "space name", specialDir, "literal%20name"]) {
   ```

2. Lines 69–87 (Windows `"junction"` symlink with `EPERM` skip + `return`):
   ```ts
   const linkType = process.platform === "win32" ? "junction" : undefined;
   test("does not canonicalize existing symlinks", (t) => {
     const { root, dir } = fixture(t);
     const actual = dir("target");
     const literalLink = join(root, "literal%20link");
     try {
       symlinkSync(actual, literalLink, linkType);
     } catch (error) {
       if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
         t.skip("junction creation not permitted");
         return;
       }
       throw error;
     }
     dir("literal link");
     assert.equal(normalizeSessionCwd(literalLink), literalLink);
     const decodedLink = join(root, "decoded link");
     symlinkSync(actual, decodedLink, linkType);
     assert.equal(normalizeSessionCwd(join(root, "decoded%20link")), decodedLink);
   });

   test("preserves dangling literal symlinks instead of selecting another directory", (t) => {
     const { root, dir } = fixture(t);
     const original = join(root, "literal%20link");
     try {
       symlinkSync(join(root, "missing-target"), original, linkType);
     } catch (error) {
       if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
         t.skip("junction creation not permitted");
         return;
       }
       throw error;
     }
     dir("literal link");
     assert.equal(normalizeSessionCwd(original), original);
   });
   ```

3. Lines 89–96 and 113–136 (update `unchangedWithoutStat` to accept `platform`, split POSIX vs Windows `file:` URLs, UNC/device/NT guards, and backslash traversal):
   ```ts
   test("preserves pathless file URLs and converts explicit root/drive URLs per platform", () => {
     for (const url of ["file://", "file://localhost", "FILE://", "FILE://LOCALHOST"]) {
       unchangedWithoutStat(url, "linux");
       unchangedWithoutStat(url, "win32");
     }
     for (const url of ["file:/", "file:///", "file://localhost/", "FILE://LOCALHOST/"]) {
       assert.equal(normalizeSessionCwd(url, undefined, "linux"), "/");
       unchangedWithoutStat(url, "win32");
     }
     assert.equal(normalizeSessionCwd("file:///C:/a%20b", undefined, "win32"), "C:\\a b");
     assert.equal(normalizeSessionCwd("file://localhost/C:/a%20b", undefined, "win32"), "C:\\a b");
     assert.equal(normalizeSessionCwd("FILE:/C:/%E4%B8%AD%E6%96%87", undefined, "win32"), "C:\\中文");
   });

   // Update unchangedWithoutStat signature (line 113):
   function unchangedWithoutStat(input: string, platform?: NodeJS.Platform) {
     let calls = 0;
     assert.equal(
       normalizeSessionCwd(input, filesystem(() => { calls++; return noStat(); }), platform),
       input,
     );
     assert.equal(calls, 0);
   }

   test("leaves relative paths, other schemes and plain paths untouched", () => {
     for (const p of ["", "relative%20dir", "./%E4%B8%AD", "../space%20name", "~/space%20name", "https://example.test/a%20b", "/plain/中文/./dir", "/plain/a+b"]) {
       unchangedWithoutStat(p, "linux");
       unchangedWithoutStat(p, "win32");
     }
     unchangedWithoutStat("C:\\a%20b", "linux");
     for (const p of ["C:a%20b", "/a%20b", "\\a%20b", "\\\\.\\pipe\\a%20b", "\\\\?\\C:\\a%20b", "\\\\??\\C:\\a%20b", "\\\\host%20a\\share\\b"]) {
       unchangedWithoutStat(p, "win32");
     }
   });

   test("leaves malformed encoding and ambiguous file URLs untouched", () => {
     for (const p of ["/tmp/%", "/tmp/%ZZ", "/tmp/%E4%B8", "/tmp/%FF"]) {
       unchangedWithoutStat(p, "linux");
     }
     for (const p of ["C:\\tmp\\%", "C:\\tmp\\%ZZ", "C:\\tmp\\%E4%B8", "C:\\tmp\\%FF"]) {
       unchangedWithoutStat(p, "win32");
     }
     for (const url of ["file:relative", "file:///tmp/%ZZ", "file:///C:/tmp/%ZZ", "file://remote.test/tmp/name", "file:///tmp/a?query", "file:///tmp/a#fragment", "file:///tmp/a\\b", "file:///tmp/a\nb", "file:///tmp/space name"]) {
       unchangedWithoutStat(url, "linux");
       unchangedWithoutStat(url, "win32");
     }
   });

   test("never decodes separators, NULs or dot-segment traversal", () => {
     for (const name of ["a%2Fb", "a%2fb", "a%5Cb", "a%5cb", "a%00b", "a\0b", "%2e", "%2E%2e", ".%2e", "%2e."]) {
       unchangedWithoutStat(`/tmp/${name}/child`, "linux");
       unchangedWithoutStat(`file:///tmp/${name}/child`, "linux");
       unchangedWithoutStat(`C:\\tmp\\${name}\\child`, "win32");
       unchangedWithoutStat(`file:///C:/tmp/${name}/child`, "win32");
     }
   });
   ```

4. Lines 138–183 (test both `linux` and `win32`, including forward-slash `C:/a%20b` and strict UNC `\\server\share\a%20b`):
   ```ts
   for (const [platform, input, expected] of [
     ["linux", "/fixture/space%20name", "/fixture/space name"],
     ["win32", "C:\\fixture\\space%20name", "C:\\fixture\\space name"],
   ] as const) {
     for (const code of ["EACCES", "EPERM", "EIO", "ENOTDIR"]) {
       test(`preserves original path on ${code} (${platform}), without probing decoded path`, () => {
         const calls: string[] = [];
         assert.equal(normalizeSessionCwd(input, filesystem((p) => {
           calls.push(p);
           throw Object.assign(new Error("fixture"), { code });
         }), platform), input);
         assert.deepEqual(calls, [input]);
       });
     }

     test(`candidate stat errors are contained and explicit ENOENT is required (${platform})`, () => {
       for (const error of [
         Object.assign(new Error("fixture"), { code: "EACCES" }),
         new Error("unknown"),
         null,
         undefined,
       ]) {
         const calls: string[] = [];
         assert.equal(normalizeSessionCwd(input, filesystem((p) => {
           calls.push(p);
           if (p === input) throw Object.assign(new Error("missing"), { code: "ENOENT" });
           throw error;
         }), platform), input);
         assert.deepEqual(calls, [input, expected]);
         assert.equal(normalizeSessionCwd(input, filesystem(() => { throw error; }), platform), input);
       }
     });
   }

   for (const [platform, input, expected] of [
     ["linux", "/fixture/a%20b", "/fixture/a b"],
     ["win32", "C:\\fixture\\a%20b", "C:\\fixture\\a b"],
     ["win32", "C:/fixture/a%20b", "C:/fixture/a b"],
     ["win32", "\\\\server\\share\\a%20b", "\\\\server\\share\\a b"],
   ] as const) {
     test(`probes literal with lstat and decoded with stat (${platform}: ${input})`, () => {
       const calls: string[] = [];
       const fs = {
         lstat(p: string) {
           calls.push(`lstat:${p}`);
           throw Object.assign(new Error("missing"), { code: "ENOENT" });
         },
         stat(p: string) {
           calls.push(`stat:${p}`);
           return { isDirectory: () => true };
         },
       };
       assert.equal(normalizeSessionCwd(input, fs, platform), expected);
       assert.deepEqual(calls, [`lstat:${input}`, `stat:${expected}`]);
     });
   }
   ```

- [ ] **Step 2: Run `tests/session-cwd.test.ts` to verify new Windows assertions fail**

Run: `node --import tsx --test tests/session-cwd.test.ts`
Expected: FAIL on Windows backslash traversal, `platform` parameter, and device/NT/UNC guards.

- [ ] **Step 3: Implement cross-platform hardening in `server/session-cwd.ts`**

Update `server/session-cwd.ts`:

```ts
import { lstatSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderSessionSummary } from "@getpaseo/plugin/server/provider";

type StatPath = (path: string) => { isDirectory(): boolean };

const WINDOWS_DRIVE_ABS = /^[A-Za-z]:[\\/]/;
const WINDOWS_STRICT_UNC = /^\\\\(?![.?])[^\\/%?]+[\\/][^\\/%?]+[\\/]/;

function isSafeAbsolutePath(cwd: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32")
    return WINDOWS_DRIVE_ABS.test(cwd) || WINDOWS_STRICT_UNC.test(cwd);
  return path.posix.isAbsolute(cwd);
}

/** Normalize ACP session summaries only; never rewrite persistence or history. */
export function normalizeSessionCwd(
  cwd: string,
  fs: { lstat: StatPath; stat: StatPath } = { lstat: lstatSync, stat: statSync },
  platform: NodeJS.Platform = process.platform,
): string {
  const sep = platform === "win32" ? /[\\/]/ : "/";
  // Do not introduce separators, NULs, or encoded dot-segment traversal.
  // fileURLToPath alone does not reject %5C or %00 on POSIX.
  if (
    /%(?:2f|5c|00)/i.test(cwd) ||
    cwd.includes("\0") ||
    cwd.split(sep).some((segment) => {
      if (!/%2e/i.test(segment)) return false;
      const decoded = segment.replace(/%2e/gi, ".");
      return decoded === "." || decoded === "..";
    })
  )
    return cwd;

  if (/^file:/i.test(cwd)) {
    // A file URL is unambiguous: convert once, even if its directory has gone.
    // Reject relative/ambiguous URLs rather than letting URL parsing silently
    // strip controls, reinterpret backslashes, or discard query/fragment data.
    // An authority without a path (file:// or file://localhost) must not
    // silently become the root directory. Explicit file:/// is still valid on POSIX.
    if (
      !/^file:(?:\/(?!\/)|\/\/(?:localhost)?\/)/i.test(cwd) ||
      /[\\?#\u0000-\u0020]/.test(cwd)
    )
      return cwd;
    try {
      return fileURLToPath(cwd, { windows: platform === "win32" });
    } catch {
      return cwd;
    }
  }

  if (!isSafeAbsolutePath(cwd, platform) || !cwd.includes("%")) return cwd;
  let decoded: string;
  try {
    decoded = decodeURIComponent(cwd);
  } catch {
    return cwd;
  }
  if (decoded === cwd) return cwd;

  // At most two synchronous probes per candidate preserve SDK event ordering,
  // not a time bound on slow mounts. Existing entries (including dangling
  // symlinks) win. Only ENOENT permits guessing; other errors are not absence.
  try {
    fs.lstat(cwd);
    return cwd;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") return cwd;
  }
  try {
    return fs.stat(decoded).isDirectory() ? decoded : cwd;
  } catch {
    return cwd;
  }
}

/** Cache only within one event: later lists must observe filesystem changes. */
export function normalizeSessionCwds(
  sessions: readonly ProviderSessionSummary[],
  normalize: (cwd: string) => string = normalizeSessionCwd,
): ProviderSessionSummary[] {
  const cache = new Map<string, string>();
  return sessions.map((session) => {
    let cwd = cache.get(session.cwd);
    if (cwd === undefined) {
      cwd = normalize(session.cwd);
      cache.set(session.cwd, cwd);
    }
    return { ...session, cwd };
  });
}
```

- [ ] **Step 4: Run `tests/session-cwd.test.ts` & typecheck**

Run: `pnpm typecheck; if ($LASTEXITCODE -eq 0) { node --import tsx --test tests/session-cwd.test.ts }`
Expected: PASS.

- [ ] **Step 4: Commit**

```powershell
git add server/session-cwd.ts tests/session-cwd.test.ts
git commit -m "feat(win32): harden session-cwd normalization for Windows paths and file URLs"
```

---

### Task 5: Cross-Platform `usage.ts`, `cli-version.ts`, `provider.ts` & Remaining Test Adaptations

**Files:**
- Modify: `server/usage.ts:1-211`
- Modify: `server/cli-version.ts:1-26`
- Modify: `server/provider.ts:1-75`
- Modify: `tests/usage-hardening.test.ts:1-77`
- Modify: `tests/provider.test.ts:65-75`
- Modify: `tests/lifecycle.test.ts:233-242`
- Modify: `tests/status-usage.test.ts:31-45`

**Interfaces:**
- Consumes: `execLaunch`, `mergeEnv`, `getEnv` from `./platform`.
- Produces:
  - `server/usage.ts`: exports `accountKey(env: ProviderLaunch["env"], platform?: NodeJS.Platform): string` (also testable directly) and `Usage` class (unchanged external contract).
  - `server/cli-version.ts`: `checkCliVersion` using `execLaunch`.
  - `server/provider.ts`: `provider()` using `execLaunch` in `installation.inspect` and `getEnv` for `SSH_*`.

- [ ] **Step 1: Add failing Windows tests in `tests/usage-hardening.test.ts` and adapt `provider`/`lifecycle`/`status-usage` tests**

1. In `tests/usage-hardening.test.ts`, update line 3 from `import { Usage } from "../server/usage.ts";` to `import { Usage, accountKey } from "../server/usage.ts";`, then append the following test to the end of the file:
   ```ts
   test("accountKey normalizes Windows USERPROFILE, case-insensitive keys, and path casing", () => {
     assert.equal(
       accountKey({ UserProfile: "C:\\Users\\Alice" }, "win32"),
       accountKey({ USERPROFILE: "c:\\users\\alice" }, "win32"),
     );
     assert.notEqual(
       accountKey({ USERPROFILE: "C:\\Users\\Alice" }, "win32"),
       accountKey({ USERPROFILE: "C:\\Users\\Bob" }, "win32"),
     );
     assert.equal(
       accountKey({ HOME: "C:\\Users\\Alice" }, "win32"),
       accountKey({ USERPROFILE: "C:\\Users\\Alice" }, "win32"),
     );
     assert.notEqual(
       accountKey({ HOME: "/tmp/global-home" }, "linux"),
       accountKey({ HOME: "/tmp/session-home" }, "linux"),
     );
   });
   ```
2. Update `tests/provider.test.ts`: import `tmpdir` from `"node:os"` and replace `cwd: "/tmp"` (line 68) with `cwd: tmpdir()`.
3. Update `tests/lifecycle.test.ts:237`:
   ```ts
   ["signal-term", process.platform === "win32" ? "退出码 1" : "SIGTERM"],
   ```
4. Update `tests/status-usage.test.ts:32,39`:
   ```ts
   // line 32 (slow-init):
   const result = await provider({
     statusTimeoutMs: process.platform === "win32" ? 2000 : 1000,
   }).status!({ launch: launch("slow-init") });
   // line 39 (init-hang):
   const result = await provider({
     statusTimeoutMs: process.platform === "win32" ? 500 : 150,
   }).status!({ launch: launch("init-hang") });
   ```

- [ ] **Step 2: Run `tests/usage-hardening.test.ts` to verify failure**

Run: `node --import tsx --test tests/usage-hardening.test.ts`
Expected: FAIL because `accountKey` is not yet exported / Windows-normalized.

- [ ] **Step 3: Update `server/usage.ts`, `server/cli-version.ts`, and `server/provider.ts`**

1. In `server/usage.ts`:
   - Replace `import { execCommand } from "@getpaseo/plugin/server";` with `import { execLaunch, getEnv, mergeEnv } from "./platform";`.
   - Export and update `accountKey`:
     ```ts
     export function accountKey(
       env: ProviderLaunch["env"],
       platform: NodeJS.Platform = process.platform,
     ): string {
       const p = platform === "win32" ? path.win32 : path.posix;
       const antigravityHome = getEnv(env, "ANTIGRAVITY_HOME", platform);
       const home =
         platform === "win32"
           ? (getEnv(env, "USERPROFILE", platform) ??
             getEnv(env, "HOME", platform) ??
             homedir())
           : (env.HOME ?? homedir());
       const resolved = p.resolve(
         antigravityHome ?? p.join(home, ".gemini", "antigravity-cli"),
       );
       return hashAccountKey(platform === "win32" ? resolved.toLowerCase() : resolved);
     }
     ```
   - In `discover`: merge session env via `mergeEnv(scope.launch.env, scope.kind === "session" ? scope.env : {})`.
   - In `fetch`: replace `execCommand(...)` with `execLaunch(...)`.

2. In `server/cli-version.ts`:
   - Replace `import { execCommand } from "@getpaseo/plugin/server";` with `import { execLaunch } from "./platform";`.
   - Replace `execCommand(...)` with `execLaunch(...)`.

3. In `server/provider.ts`:
   - Replace `import { execCommand } from "@getpaseo/plugin/server";` with `import { execLaunch, getEnv } from "./platform";`.
   - In `installation.inspect` (line 43): replace `execCommand(...)` with `execLaunch(...)`.
   - In `status` (lines 63–65): change `(key) => launch.env[key]` to `(key) => getEnv(launch.env, key)`.

- [ ] **Step 4: Run full `pnpm typecheck` and full `pnpm test`**

Run: `pnpm typecheck; if ($LASTEXITCODE -eq 0) { pnpm test }`
Expected: `tsc --noEmit` exits 0; **all 25 test files** (24 existing + `tests/platform.test.ts`) PASS with 0 failures!

- [ ] **Step 4: Commit**

```powershell
git add server/usage.ts server/cli-version.ts server/provider.ts tests/usage-hardening.test.ts tests/provider.test.ts tests/lifecycle.test.ts tests/status-usage.test.ts
git commit -m "feat(win32): adapt usage, cli-version, provider, and cross-platform tests"
```

---

### Task 6: Documentation Updates & Final Verification Gate

**Files:**
- Modify: `README.md`
- Modify: `OVERVIEW.md`
- Modify: `OVERVIEW.zh-CN.md`
- Modify: `VALIDATION.md`

**Interfaces:**
- Consumes: Completed Tasks 1–5.
- Produces: Accurate bilingual documentation and verified test counts in `VALIDATION.md`.

- [ ] **Step 1: Run full test suite + repeat runs of timing-critical tests and capture exact counts**

Run:
```powershell
pnpm typecheck; if ($LASTEXITCODE -eq 0) { pnpm test }
for ($i = 1; $i -le 3; $i++) {
  node --import tsx --test tests/transport.test.ts tests/transport-regression.test.ts tests/stream-pressure.test.ts tests/stop-pressure.test.ts tests/status-usage.test.ts tests/lifecycle.test.ts
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
```
Expected: `pnpm typecheck` passes, full `pnpm test` passes with exact test count recorded, and 3× repeated timing-critical suite runs pass with zero flakes.

- [ ] **Step 2: Update `README.md`, `OVERVIEW.md`, `OVERVIEW.zh-CN.md`, and `VALIDATION.md`**

1. **`README.md`**:
   - Update **Requirements** (`**OS**: macOS, Linux, or Windows`).
   - Update **Stability at a Glance** & **Engineering Details** to describe both POSIX process-group cleanup (`SIGTERM` → 1s grace → `SIGKILL`) and Windows 3-phase process-tree cleanup (`stdin` EOF grace → `taskkill /T /F` → read-only CIM orphan sweep with PID-reuse guards, supporting `.exe` and `.cmd`/`.bat` wrappers).
   - Add Windows **Known Boundaries** (without a Win32 Job Object, multi-hop exited-intermediate orphans cannot be linked by a single `ParentProcessId` snapshot, and hard-killing the Paseo daemon itself does not auto-reap children; Windows child termination reports exit codes rather than POSIX signals).
2. **`OVERVIEW.md` & `OVERVIEW.zh-CN.md`**:
   - Update OS requirements and reliability table/boundaries consistently in both English and Chinese (no overclaiming).
3. **`VALIDATION.md`**:
   - Append a Windows support verification section recording the exact Node.js version, OS, `pnpm typecheck` result, exact `pnpm test` pass/skip count, 3× timing-critical repeat run result.

- [ ] **Step 3: Run final gate (`pnpm typecheck`, `pnpm test`, `git diff --check`)**

Run: `pnpm typecheck; if ($LASTEXITCODE -eq 0) { pnpm test }; if ($LASTEXITCODE -eq 0) { git diff --check }`
Expected: All three commands exit 0 with zero trailing whitespace or conflict markers.

- [ ] **Step 4: Commit**

```powershell
git add README.md OVERVIEW.md OVERVIEW.zh-CN.md VALIDATION.md
git commit -m "docs: document Windows support"
```
