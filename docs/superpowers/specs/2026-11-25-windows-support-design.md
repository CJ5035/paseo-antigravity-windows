# Windows Support Design for Better Paseo Antigravity

> **2026-12-03 update — superseded:** The 3-phase `taskkill`/CIM process-tree cleanup designed below was replaced in the upstream v0.8.0 merge by a Job Object helper (`server/windows-job.ts`): a small helper compiled once with PowerShell `Add-Type`, running the CLI inside a job with `KILL_ON_JOB_CLOSE` so Stop or CLI exit tears down the whole descendant tree, orphans included. This document is kept as a historical design record; it does not describe current behavior. See `README.md` / `OVERVIEW.md` / `CLAUDE.md` for the current description.

> **2026-11-29 update:** Real-account live scripts (`scripts/live.ts`, `scripts/live-session-cwd.ts`) and the `test:live` command were removed. Live-test references below are historical and not runnable.

- **Date**: 2026-11-25
- **Status**: Proposed (Pending Review)
- **Scope**: Full Windows (`win32`) support with feature parity to macOS / Linux, while keeping POSIX behavior 100% unchanged.

---

## 1. Goals & Constraints

### Goals
1. **Cross-platform parity**: Support Windows, macOS, and Linux from a single unified codebase with zero regression on macOS / Linux.
2. **Stability parity**: Preserve Better Paseo Antigravity's core guarantees on Windows:
   - Reliable cancellation and bounded shutdown (no hung writes, no leaked child processes).
   - Process-tree cleanup including descendants that remain alive holding stdio pipes after the launcher exits.
   - Safe root-cause error preservation (no raw stderr, no authorization URLs, no credential leaks).
   - Intact UTF-8 streaming, backpressure (including slow-consumer unread-frame preservation after child exit), `session/load` replay boundary, and sleep/wake resilience.
   - Full official CLI compatibility (`agy.exe` and `.cmd`/`.bat` wrappers), usage quota reporting, and `session/list` CWD normalization.
3. **Full verification**: `pnpm typecheck` and `pnpm test` pass cleanly on Windows and POSIX.

### Non-Functional Constraints
- **Pure TypeScript, zero native dependencies**: No `node-gyp`, no N-API addons, no precompiled `.exe`/`.dll` checked into the repository, no new runtime npm packages.
- **Standard non-admin Windows environment**: Must work without Administrator privileges, without Developer Mode, and without dynamic C# compilation (`PowerShell Add-Type` / `csc.exe`) so it remains compatible with enterprise AV/EDR and PowerShell Constrained Language Mode.

### Out of Scope
- Kernel-level Win32 Job Objects (would require native addons or dynamic C# compilation).
- Changing Paseo plugin ID, requirements (`paseo >=0.17.3 <0.18.0`), or introducing platform-specific UI surfaces.

---

## 2. Architecture Overview

Platform-specific logic is isolated into two focused modules so the rest of the provider (`watch.ts`, `activity.ts`, `load-boundary.ts`, `tool-calls.ts`, `tool-results.ts`, `vendor.ts`) remains 100% platform-agnostic:

```text
provider.ts / usage.ts / cli-version.ts / transport.ts
        │
        ├──► server/platform.ts        (NEW: env merge/lookup, launch resolution, safe cmd.exe escaping, execLaunch)
        ├──► server/process-group.ts   (EXTENDED: POSIX process-group + Windows 3-phase tree reaper)
        └──► server/session-cwd.ts     (HARDENED: Windows drive/backslash/UNC/file URL semantics)
```

### Module Change Map

| File | Change Type | Responsibility |
| :--- | :--- | :--- |
| `server/platform.ts` | New | `mergeEnv`, `getEnv`, `prepareLaunch` (`.exe` direct vs `.cmd`/`.bat` via `ComSpec`), `escapeCmdArg`, `execLaunch` |
| `server/process-group.ts` | Modify | Keep POSIX `stopGroup` untouched; add DI-testable `stopWindowsTree`, `findWindowsDescendants`, `parseWindowsCreationDate`; dispatch in `stopProcessGroup` |
| `server/transport.ts` | Modify | Remove `win32` hard throw; spawn via `prepareLaunch` + `mergeEnv` + `windowsHide: true`; wire `spawnedAt`, `rootExited`, `rootExitedAt`, `hasOpenPipes`, Windows paused-stdout drain deferral, and clean-exit pipe settle |
| `server/session-cwd.ts` | Modify | Platform-aware path separator splitting, Windows absolute-path guard (drive or strict UNC only), cross-platform `fileURLToPath` |
| `server/usage.ts` | Modify | Case-insensitive env lookup (`ANTIGRAVITY_HOME` → `USERPROFILE` → `HOME` → `homedir()`), platform-aware `path.join`/`path.resolve`, Windows lowercase `accountKey`, `mergeEnv`, `execLaunch` |
| `server/cli-version.ts` | Modify | Use `execLaunch` for `--version` checks |
| `server/provider.ts` | Modify | Use `execLaunch` in `installation.inspect`, `getEnv` for `SSH_*` detection |
| `tests/*.test.ts` | Modify / Add | Fix macOS/POSIX hardcoded test assumptions (`transport`, `transport-regression`, `provider`, `lifecycle`, `status-usage`, `stream-pressure`, `session-cwd`); add Windows unit & integration tests |
| `README.md`, `OVERVIEW.md`, `OVERVIEW.zh-CN.md`, `VALIDATION.md` | Modify | Update OS requirements, process cleanup documentation, known boundaries, and validation records |

---

## 3. Component Design

### 3.1 Platform Launch & Environment Layer (`server/platform.ts`)

#### Environment Merging & Lookup
- Windows environment variable keys are case-insensitive (`Path` vs `PATH`, `UserProfile` vs `USERPROFILE`). Direct object spreading `{ ...base, ...override }` can emit duplicate keys with different casing, causing overrides to be silently ignored by `CreateProcessW`.
- **`mergeEnv(base, override, platform = process.platform)`**:
  - POSIX: returns `{ ...base, ...override }` directly.
  - Windows: maintains a lowercase-key map; when an override key matches an existing key case-insensitively, removes the old key and sets the override key/value. Also deduplicates case-variant keys already present in `base` (last key wins).
- **`getEnv(env, name, platform = process.platform)`**:
  - POSIX: returns `env[name]`.
  - Windows: checks exact `env[name]` first, then scans keys case-insensitively.

#### Launch Resolution & `.cmd`/`.bat` Support
- **`prepareLaunch(command, args, env, options?: { cwd?: string; platform?: NodeJS.Platform; isFile?: (filePath: string) => boolean; hostEnv?: Readonly<Record<string, string | undefined>> })`**:
  - Let `platform = options?.platform ?? process.platform`, `isFile = options?.isFile ?? isRegularFile`, and `hostEnv = options?.hostEnv ?? process.env`. Pass `platform` explicitly to every internal `getEnv(..., platform)` call so `{ platform: "win32" }` unit tests run deterministically on macOS / Linux as well as Windows.
  - **POSIX (`platform !== "win32"`)**: returns `{ command, args: [...args], spawnOptions: { shell: false, detached: true } }`.
  - **Windows (`platform === "win32"`)**:
    1. Reject `\0` in `command` or any `arg` immediately; if `command.trim() === ""`, throw a safe coded error `Object.assign(new Error("无法启动官方 agy，请检查 Paseo 的可执行文件路径。"), { code: "ENOENT" })`.
    2. **Executable resolution** (handles `.exe`, `.cmd`/`.bat`, npm/pnpm/scoop side-by-side `#!/bin/sh` + `.cmd` shims, extensionless paths, dotted basenames like `agy.dev` → `agy.dev.cmd`, quoted `PATH` entries, and prevents `cwd` hijacking):
       - Default `isRegularFile(filePath)`: returns `true` only when `statSync(filePath).isFile()` succeeds (never matches directories). All existence checks below call `isFile(filePath)`.
       - Parse `PATHEXT` from `getEnv(env, "PATHEXT", platform) || ".COM;.EXE;.BAT;.CMD"` (split on `;`, trim, drop empty entries), and **filter** to launchable extensions `{".COM", ".EXE", ".BAT", ".CMD"}` (case-insensitive, preserving their relative order from `PATHEXT`, falling back to `[".COM", ".EXE", ".BAT", ".CMD"]` if empty). Filtering prevents non-launchable Windows script extensions (`.JS`, `.VBS`, `.PS1`, `.WSF`, etc.) from shadowing `.EXE`/`.CMD` and failing `CreateProcessW` with `ENOEXEC`.
       - Helper `hasPathExt(filePath)`: returns `true` if `filePath` ends with any of the fixed launchable extensions (`/\.(?:com|exe|bat|cmd)$/i.test(filePath)`), so explicit `"agy.cmd"` or `"agy.exe"` always resolves even when `PATHEXT` is customized to omit that extension (matching Windows `CreateProcessW` / `cmd.exe` behavior).
       - Helper `probeWithPathExt(basePath, allowExactFallback)`:
         1. If `hasPathExt(basePath)` is `true`: check `isFile(basePath)` only.
         2. Otherwise, **always probe filtered `PATHEXT` first**: iterate `ext` in filtered `PATHEXT` (as the ordered append list) and return the first `basePath + ext` where `isFile(...)` is `true`. (Prevents extensionless POSIX `#!/bin/sh` shim files installed alongside `.cmd` wrappers by npm/pnpm/scoop/Git-Bash from shadowing `.exe`/`.cmd` and crashing `CreateProcessW` with `ENOEXEC`.)
         3. Only if no `PATHEXT` candidate matches AND `allowExactFallback` is `true`, check `isFile(basePath)` (supports custom renamed PE binaries like `C:\custom\agy.bin`).
       - **Path-qualified `command`** (contains `/`, `\`, or drive prefix `/^[A-Za-z]:/`): resolve via `const resolved = path.win32.resolve(options?.cwd ?? process.cwd(), command)` and call `const match = probeWithPathExt(resolved, true)` — **never search `PATH`**.
         - If `match === undefined` and `/\.(?:cmd|bat)$/i.test(resolved)`, throw the safe coded `ENOENT` error (`"无法启动官方 agy，请检查 Paseo 的可执行文件路径。"`) instead of launching `cmd.exe` on a missing batch file.
         - Otherwise let `resolvedCommand = match ?? resolved` (non-batch missing paths proceed to `spawn`, which emits native `ENOENT`).
       - **Bare `command`** (no path separator or drive prefix): iterate entries of `getEnv(env, "PATH", platform) ?? ""` split on `;`, trim whitespace, strip surrounding `"` from each entry, skip empty entries, **and skip any entry that is not a fully qualified Windows directory path** (requiring either drive-rooted `/^[A-Za-z]:[\\/]/` or non-device UNC `/^\\\\(?![.?])[^\\/]+[\\/][^\\/]+/` — preventing relative/drive-relative `PATH` entries like `.`, `.\bin`, `\bin`, `C:bin` from bypassing CWD-hijack protection or mismatching daemon `process.cwd()` vs `context.cwd`), then call `probeWithPathExt(path.win32.join(dir, command), false)`. First match wins (an extensionless POSIX script in an earlier `PATH` directory will never shadow a valid `.exe`/`.cmd` in a later directory, and every returned match is guaranteed to be a fully qualified path).
         - If `match === undefined`, **never** fall back to bare `command` (which would allow `cmd.exe` or `CreateProcessW` to execute an attacker-controlled binary/script inside untrusted `context.cwd`); throw the safe coded `ENOENT` error (`"无法启动官方 agy，请检查 Paseo 的可执行文件路径。"`).
         - Otherwise let `resolvedCommand = match`.
    3. **Direct executable (non-`.cmd`/`.bat`, e.g. official `agy.exe`)**:
       - Return `{ command: resolvedCommand, args: [...args], spawnOptions: { shell: false, detached: false, windowsHide: true } }`.
       - Zero `cmd.exe` overhead, zero console window flash, no shell interpolation.
    4. **Batch wrapper (`/\.(?:cmd|bat)$/i.test(resolvedCommand)`)**:
       - Reject any character in `[\r\n\0]` in `resolvedCommand` or `args`, and reject `"` in `resolvedCommand` (illegal in Windows file paths) with a safe error (`"启动参数包含不受支持的控制字符。"`).
       - Always pass `resolvedCommand` (the resolved full path when found) so `cmd.exe` cannot be hijacked by a malicious `agy.cmd`/`agy.exe` inside an untrusted workspace `cwd`.
       - Format the command line using the empirically verified `cross-spawn` double-escape algorithm for `cmd.exe`:
         - Command path: wrap in `"..."`; if the path contains `%`, neutralize `%` outside quotes via `resolvedCommand.replace(/%/g, '"^%"')` so `cmd.exe` does not expand environment variables in the executable path.
         - Each argument (`escapeCmdArg`):
           1. Escape backslashes preceding quotes (`(\\*)"` → `$1$1\"`) and trailing backslashes (`(\\*)$` → `$1$1`), then wrap in `"..."` (standard Win32 `CommandLineToArgvW` quoting).
           2. Apply `s.replace(/([()%!^"<>&|])/g, "^$1")` **twice** (first pass survives `cmd.exe /c`, second pass survives batch `%*` re-parsing; `^` also escapes `"` so `cmd.exe` treats all metacharacters as unquoted and strips every `^` before handing the exact original string to the wrapped executable).
       - Resolve `comSpec` without falling back to hijacked/missing bare `"cmd.exe"` under scoped `PATH`:
         ```ts
         const systemRoot = getEnv(env, "SystemRoot", platform) || getEnv(hostEnv, "SystemRoot", platform);
         const comSpec =
           getEnv(env, "ComSpec", platform) ||
           getEnv(hostEnv, "ComSpec", platform) ||
           (systemRoot ? path.win32.join(systemRoot, "System32", "cmd.exe") : "cmd.exe");
         ```
       - Return `{ command: comSpec, args: ["/d", "/v:off", "/s", "/c", `"${commandLine}"`], spawnOptions: { shell: false, detached: false, windowsHide: true, windowsVerbatimArguments: true } }`.
         - `/d` disables `AutoRun` registry commands; **`/v:off` explicitly disables DelayedExpansion** even when enabled in the host Windows registry (preventing `!VAR!` expansion).

#### Short-Lived Subcommand Execution (`execLaunch`)
Used by `cli-version.ts` (`--version`), `usage.ts` (`-p /usage --output-format json`), and `provider.ts` (`installation.inspect`):
- **POSIX**: delegates directly to `@getpaseo/plugin/server`'s `execCommand(command, args, opts)` (zero behavior change).
- **Windows**:
  1. **Pre-aborted signal check**: If `signal?.aborted` is already `true` before spawning, reject immediately with a safe `AbortError` (`error.name = "AbortError"`, `error.cause === undefined`, never echoing `signal.reason`).
  2. **Environment isolation**: Normalize caller-supplied `launch.env` via `mergeEnv(env, {})` without injecting unrelated host `process.env` variables (preserving `execCommand`'s environment isolation contract).
  3. **Execution, error handling & buffering**: Resolve via `prepareLaunch(command, args, normalizedEnv, { cwd })` and spawn with `stdio: ["ignore", "pipe", "pipe"]`, `windowsHide: true`, capturing `const spawnedAt = Date.now()` before `spawn`.
     - Attach `child.once("error", ...)` guarded by `if (settled || aborting) return;` to clean up timers/listeners and reject with a fixed safe error (preventing unhandled `'error'` crashes on `ENOENT`/`EINVAL` and preventing a late `"error"` event from overwriting an in-flight `AbortError` cleanup).
     - Maintain `let settled = false` and `let aborting = false`.
     - Accumulate `stdout` chunks as `Buffer[]` (only while `!aborting && !settled`), tracking **byte length** (`chunk.byteLength`, not UTF-16 `.length`) against `maxBuffer`, and decode once on completion via `Buffer.concat(stdoutChunks).toString("utf8")` (preserving split multi-byte UTF-8 sequences).
     - Drain `stderr` while tracking its byte length against `maxBuffer` without retaining raw `stderr` text in memory (prevents both OS pipe deadlock and OOM while ensuring `stderr` can never leak into error messages).
     - Track `exitedAt` on `child.once("exit")`, and mark `stdoutClosed = true` on either `child.stdout.once("end")` or `child.stdout.once("close")` (and `stderrClosed = true` on either `child.stderr.once("end")` or `child.stderr.once("close")`), with `hasOpenPipes: () => (!stdoutClosed && !child.stdout.readableEnded && !child.stdout.destroyed) || (!stderrClosed && !child.stderr.readableEnded && !child.stderr.destroyed)`.
     - Arm the `timeout` timer with `.unref()` so a lingering handle cannot keep the event loop alive.
  4. **Completion**: Settle success on `child.once("close", (code, signalName) => ...)` (guaranteeing stdout is fully drained on Windows even when `"exit"` precedes stdout `"end"`). Always clear the timeout timer and `signal?.removeEventListener("abort", onAbort)` on every exit/error/abort path. Resolve `{ stdout }` only when `!aborting && code === 0 && signalName === null`; otherwise reject with a fixed safe error (never echoing stdout/stderr/cause).
  5. **Timeout / `maxBuffer` / `AbortSignal` cleanup**:
     - Enter a single idempotent abort path: set `aborting = true` immediately (halting further chunk buffering and blocking `"close"` from double-settling), remove the `signal` `"abort"` listener, clear the timeout timer, call `await stopProcessGroup(child.pid, 0, { spawnedAt, rootExited: () => exitedAt !== undefined || child.exitCode !== null || child.signalCode !== null, rootExitedAt: () => exitedAt, hasOpenPipes })` (`graceMs = 0` because `stdin` is `"ignore"`; checking both stdout and stderr guarantees `.cmd` descendants holding either pipe open are reaped if the wrapper exited early, while destroyed/closed streams never trigger false sweeps), then destroy `stdout`/`stderr` and reject with a safe error (`AbortError` with `cause === undefined` when triggered by `signal`).

---

### 3.2 Cross-Platform Process Tree Cleanup (`server/process-group.ts`)

#### API Design
- Preserve `export interface GroupOps` and `export async function stopGroup(ops: GroupOps, graceMs = 1000): Promise<string | undefined>` unchanged.
- Export Windows testable primitives:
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

  export function parseWindowsCreationDate(value: unknown): number | undefined;

  export function findWindowsDescendants(
    processes: readonly WindowsProcessInfo[],
    rootPid: number,
    spawnedAt: number,
    selfPid: number,
    options?: {
      rootExited?: boolean;
      rootExitedAt?: number;
      rootReused?: boolean;
      skewMs?: number;
    },
  ): number[];

  export async function stopWindowsTree(
    ops: WindowsTreeOps,
    graceMs = 300,
    budgetMs = 6000,
  ): Promise<string | undefined>;
  ```
- Extend `stopProcessGroup`:
  ```ts
  export interface StopProcessGroupOptions {
    spawnedAt?: number;
    rootExited?: () => boolean;
    rootExitedAt?: () => number | undefined;
    hasOpenPipes?: () => boolean;
    budgetMs?: number;
  }

  export function stopProcessGroup(
    pid: number | undefined,
    graceMs?: number,
    options?: StopProcessGroupOptions,
  ): Promise<string | undefined>;
  ```
  - Default `graceMs`: **1000ms on POSIX** (unchanged), **300ms on Windows** (any ACP/stdio process honoring stdin EOF exits in <60ms; processes ignoring stdin EOF will never exit from waiting longer, so 300ms saves 700ms on forced closes while remaining 10× longer than the 30ms write-release check in `tests/stop-pressure.test.ts`).

#### Windows 3-Phase Shutdown Flow (Single Overall Deadline Budget)
Let `deadline = ops.now() + Math.max(graceMs, budgetMs)`, `remaining = () => Math.max(0, deadline - ops.now())`, and `rootGone = () => ops.rootExited() || !ops.isAlive(ops.rootPid)`.

```text
close() -> rejectPendingWrite() -> child.stdin.destroy() -> [resume paused stdout + 50ms pipe settle if root exited] -> stopProcessGroup(...)
                                                                                                                               │
                                        ┌──────────────────────────────────────────────────────────────────────────────────────┴──────────────────────────────────┐
                                  [Phase 1] !rootGone()?                                                                                                          │ No (leader already exited)
                                        │ Yes                                                                                                                     │   if hasOpenPipes(): poll !hasOpenPipes()
                                        ▼                                                                                                                         │   up to min(50ms, remaining) (20ms step)
                      Poll (rootGone() && !hasOpenPipes()) up to graceMs (20ms step)                                                                              │   (eliminates spurious CIM on execLaunch /
                         ├─ rootGone() && !hasOpenPipes() ──► return undefined (0 external spawns!)                                                               │    direct stopProcessGroup exit-EOF races)
                         ├─ rootGone() && hasOpenPipes()  ──► brief pipe settle: poll !hasOpenPipes() up to min(50ms, remaining)                                  │
                         │    ├─ !hasOpenPipes() ──► return undefined (0 external spawns!)                                                                        │
                         │    └─ hasOpenPipes()  ──────────────────────────────────────────────────────────────────────────────────────────────────────┐          │
                         └─ Still alive (!rootGone()) after graceMs                                                                                    │          │
                                        │                                                                                                              │          │
                                        ▼                                                                                                              │          │
                      [Phase 2] if remaining() > 0: taskkill /T /F /PID <rootPid> (timeout = min(2500ms, remaining)) else "denied"                     │          │
                         ├─ "ok" -> poll (rootGone() && !hasOpenPipes()) up to min(200ms, remaining)                                                   │          │
                         │    ├─ rootGone() && !hasOpenPipes() ──► return undefined (0 PowerShell spawns!)                                             │          │
                         │    ├─ rootGone() && hasOpenPipes()  ────────────────────────────────────────────────────────────────────────────────────────┤          │
                         │    └─ Still alive (!rootGone()) ──► route to forceKillPid fallback below                                                    │          │
                         ├─ "not_found" && rootGone() (exit race) ─────────────────────────────────────────────────────────────────────────────────────┤          │
                         └─ "denied" OR ("not_found" && !rootGone()) ->                                                                                │          │
                              ├─ Re-check if rootGone() FIRST (root may have exited during async taskkill — never kill a recycled PID!)                │          │
                              │    └─ If already rootGone() ──► skip forceKillPid, enter Phase 3 with exitRace = true ─────────────────────────────────┤          │
                              └─ Otherwise call killRes = forceKillPid(rootPid):                                                                       │          │
                                   ├─ "gone" -> poll !hasOpenPipes() up to min(50ms, remaining); enter Phase 3 (usedForceKillPid = true) ──────────────┤          │
                                   ├─ "ok"   -> poll rootGone() up to min(200ms, remaining) (Win32 TerminateProcess is async!)                         │          │
                                   │    ├─ rootGone() -> poll !hasOpenPipes() up to min(50ms, remaining); enter Phase 3 (usedForceKillPid = true) ─────┤          │
                                   │    └─ Still alive (!rootGone()) -> return safe bounded cleanup diagnostic                                         │          │
                                   └─ "denied" -> if !rootGone(): return safe permission error; else enter Phase 3 (usedForceKillPid = true) ──────────┤          │
                                                                                                                                                       ▼          ▼
                                                     [Phase 3] Need orphan sweep? (hasOpenPipes() || exitRace || usedForceKillPid)
                                                        ├─ No  ──► return undefined
                                                        └─ Yes ──► if remaining() <= 0: return safe diagnostic iff hasOpenPipes(), else undefined
                                                                   else snapshot BEFORE query (rootGone() === true is an invariant on every path into Phase 3):
                                                                     deadObservedAt = ops.now()
                                                                     reusedBefore = ops.isAlive(ops.rootPid)
                                                                   then PowerShell read-only CIM query (timeout = min(4500ms, remaining), 4MB maxBuffer)
                                                                     ├─ Success ->
                                                                     │    observedExitAt = ops.rootExitedAt()
                                                                     │    effectiveExitedAt = observedExitAt !== undefined ? Math.min(observedExitAt, deadObservedAt) : deadObservedAt
                                                                     │    rootReused = reusedBefore || ops.isAlive(ops.rootPid)
                                                                     │    descendants = findWindowsDescendants(rows, rootPid, spawnedAt, selfPid, { rootExited: true, rootExitedAt: effectiveExitedAt, rootReused })
                                                                     │    ├─ Empty -> return safe diagnostic iff hasOpenPipes(), else undefined
                                                                     │    └─ Non-empty ->
                                                                     │         1. While remaining() > 0: batch taskkillPids(chunk<=100, min(2000ms, remaining))
                                                                     │            (exit 128/"not_found" is non-fatal: /T or prior exit may have already reaped later PIDs)
                                                                     │         2. Scan every descendant with isAlive(pid); for any survivor run synchronous forceKillPid(pid)
                                                                     │            (even if remaining() === 0). If any returns "denied" while still isAlive(pid),
                                                                     │            return safe Chinese permission error.
                                                                     │         3. Poll (descendants.every((pid) => !ops.isAlive(pid)) && !ops.hasOpenPipes()) up to
                                                                     │            min(200ms, remaining) (20ms step) so async TerminateProcess exits and pipe EOF settle.
                                                                     │            If ops.hasOpenPipes() is still true OR any descendant is still isAlive(pid),
                                                                     │            return safe bounded cleanup diagnostic; otherwise return undefined.
                                                                     └─ Query failed/timeout -> return safe diagnostic iff hasOpenPipes(), else undefined
```

#### Critical Invariants
1. **Kernel-handle exit awareness (prevents PID-reuse collateral kill AND zombie/in-flight false drops)**:
   - When `ops.rootExited()` is `true` (backed by Node's `ChildProcess` Win32 process handle `"exit"` event / `exitCode !== null || signalCode !== null`), Phase 1 & Phase 2 **never** signal `rootPid` — including a mandatory `if (rootGone())` re-check immediately before calling `forceKillPid(rootPid)` after an async `taskkillTree` returns `"denied"`.
   - Every path entering Phase 3 satisfies the invariant `rootGone() === true` (our root process is already dead before `ops.listProcesses()` starts, even if libuv's async `"exit"` callback has not fired yet or `options.rootExited` was omitted). Before awaiting `ops.listProcesses()`, capture `deadObservedAt = ops.now()` and `reusedBefore = ops.isAlive(ops.rootPid)`. **After** `ops.listProcesses()` resolves, compute `observedExitAt = ops.rootExitedAt()`, `effectiveExitedAt = observedExitAt !== undefined ? Math.min(observedExitAt, deadObservedAt) : deadObservedAt`, and `rootReused = reusedBefore || ops.isAlive(ops.rootPid)`, then call `findWindowsDescendants(..., { rootExited: true, rootExitedAt: effectiveExitedAt, rootReused })`. (A handle-held zombie `EPROCESS` row of our own already-dead root throws `ESRCH` from `isAlive` so both `reusedBefore` and post-query `isAlive(rootPid)` stay `false` and its `createdAtMs <= effectiveExitedAt + 100`, whereas any live recycled PID reports `isAlive === true` even when Node's `"exit"` event lagged behind `!isAlive(rootPid)`.)
   - In `findWindowsDescendants`:
     - Pre-seed `visited = new Set([rootPid, selfPid])` so neither `rootPid` nor `selfPid` (the Paseo daemon) is ever emitted as a descendant or causes a cycle (such as Windows PID 0 `ParentProcessId === 0`).
     - Treat a row with `p.pid === rootPid` as a reused PID (`reusedAt = row.createdAtMs`) when `options.rootExited` is `true` AND either:
       1. `options.rootReused` is `true` (and if `options.rootExitedAt !== undefined`, `row.createdAtMs >= options.rootExitedAt - 100`), OR
       2. `options.rootExitedAt !== undefined && row.createdAtMs > options.rootExitedAt + 100` (catches a short-lived recycled process that both started and exited during the CIM query while leaving children behind, since our own `rootPid` could never be created >100ms after it already exited).
       When `reusedAt !== undefined`, reject any direct child of `rootPid` with `child.createdAtMs >= reusedAt`.
     - If `options.rootExitedAt !== undefined`, reject any direct child of `rootPid` with `child.createdAtMs > options.rootExitedAt + skewMs` (an exited parent cannot spawn new direct children after exit).
     - **Per-hop monotonic timestamp check**: Carry `(pid, createdAtMs)` on every BFS queue node (seeding `rootPid` with `spawnedAt`, and each discovered child with `child.createdAtMs`) and require `child.createdAtMs >= Math.max(spawnedAt, parentCreatedAtMs) - skewMs` (default `skewMs = 2000`) at **every** hop. This prevents long-running sessions (hours) from killing pre-existing unrelated orphans whose `parentPid` collides with a later-spawned child's recycled PID.
2. **Pipe-EOF settle prevents spurious PowerShell CIM spawns**:
   - On Windows libuv, `exit` / `ESRCH` commonly precedes `stdout`/`stderr` `"end"` by a few milliseconds (especially during output floods like `tests/stream-pressure.test.ts` or `execLaunch` `maxBuffer`/abort exits). Polling `rootGone() && !hasOpenPipes()` inside Phase 1 (plus a 50ms pipe settle if root exited right at the end of `graceMs`), Phase 2's 200ms window, and a `min(50ms, remaining)` pipe settle on the `rootGone()` entry path before Phase 3 ensures drained pipes settle cleanly without ever invoking PowerShell CIM.
3. **Exact `isAlive` & `taskkill` error mapping (locale-independent)**:
   - `isAlive(pid)`: returns `false` **only** when `process.kill(pid, 0)` throws `ESRCH`; returns `true` on success or `EPERM` (process exists under a restricted token).
   - `taskkillTree` / `taskkillPids`: never parse localized stderr text. Map exit code `0` → `"ok"`, exit code `128` → `"not_found"`, and any other exit code, timeout, or spawn `"error"` → `"denied"`. Batch `taskkillPids` in chunks of at most **100 PIDs** per invocation so command-line length stays well under Win32's 32KB `lpCommandLine` limit.
   - Always resolve system binaries from `%SystemRoot%\System32\taskkill.exe` and `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` (falling back to bare names only if missing) and spawn them with host `process.env` (never `launch.env`) and `windowsHide: true`. Spawn `taskkill.exe` with `stdio: "ignore"` (zero unused pipe allocation / zero pipe-buffer deadlock on 100-PID batches); spawn `powershell.exe` with `stdio: ["ignore", "pipe", "ignore"]` (stdout buffered up to 4 MB, stderr ignored cleanly).
4. **Constrained Language Mode & PS 5.1 safe CIM query**:
   - Execute `powershell.exe` with `["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; ConvertTo-Json -Compress -InputObject @(Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,CreationDate | Select-Object ProcessId,ParentProcessId,CreationDate)"]`.
   - `-NoProfile` prevents user `$PROFILE` banners from corrupting JSON stdout.
   - `$ErrorActionPreference='Stop'` ensures `CimException` fails with a non-zero exit code instead of exiting `0` with empty stdout.
   - `ConvertTo-Json -Compress -InputObject @(...)` avoids PowerShell 5.1's pipeline array-unwrapping quirk (0/1 items), and TypeScript parsing still defensively accepts either a JSON array or a single object.
   - `parseWindowsCreationDate` supports Windows PowerShell 5.1 `"/Date(<ms>)/"` (with optional timezone offset `"/Date(<ms>[+-]HHMM)/"`), ETS-wrapped `{ value: "/Date(<ms>)/" }` objects, and PowerShell 7+ ISO-8601 strings; rows with `null` or unparseable `CreationDate` (e.g., protected system processes) are skipped individually rather than failing the snapshot.
5. **Unified bounded shutdown budget**:
   - Every external command in `stopWindowsTree` shares a single overall `budgetMs` (default **6000ms**): `taskkill` is capped at `min(2500ms, remaining)`, Phase 3 CIM at `min(4500ms, remaining)` with a **4 MB** stdout `maxBuffer` (typical process tables are 55–200 KB; idle cold-start is ~1.6s), and descendant `taskkill` at `min(2000ms, remaining)`. When `remaining() <= 0`, external commands are skipped while synchronous `forceKillPid` still executes on any known live targets. All timers call `.unref()` and hard-kill hung helper processes on timeout.
6. **Fast path optimization**:
   - Clean exits where the root process terminates on stdin EOF and stdout/stderr close incur **zero** `taskkill` and **zero** PowerShell process spawns.

---

### 3.3 Transport Adaptations (`server/transport.ts`)

1. Remove lines 61–62 (`if (process.platform === "win32") throw ...`).
2. Capture `const spawnedAt = Date.now()` before `spawn`; track `let exitedAt: number | undefined;` set inside `child.once("exit", ...)`.
3. Resolve command/args via `prepareLaunch(launch.command, launch.args, mergedEnv, { cwd: context.cwd })` where `mergedEnv = mergeEnv(launch.env, context.env)`.
   - If `prepareLaunch` throws (e.g., unresolved bare command `ENOENT`, missing path-qualified `.cmd`/`.bat` `ENOENT`, or rejected control character), catch the error and return a pre-failed `OwnedTransport` matching POSIX `child.once("error")` semantics: invoke `onFailure(message)`, expose an errored `stream.readable` and rejecting `stream.writable` with that safe message, `pid: undefined`, idempotent `close()`, immediately resolved `finished`, and a clean `Watch` instance (preserving 100% parity with `tests/transport.test.ts:41-52`).
4. Define `const isPipeOpen = (s: NodeJS.ReadableStream & { readableEnded?: boolean; destroyed?: boolean }) => !s.readableEnded && !s.destroyed;` and `const hasOpenPipes = () => isPipeOpen(child.stdout) || isPipeOpen(child.stderr);` (note `child.stderr.resume()` is already active on line 336; checking `!readableEnded && !destroyed` ensures `stderr`-only orphans are reaped while destroyed/errored streams never trigger spurious Phase 3 PowerShell spawns).
5. Wire `stopProcessGroup(child.pid, undefined, { spawnedAt, rootExited: () => exitedAt !== undefined || child.exitCode !== null || child.signalCode !== null, rootExitedAt: () => exitedAt, hasOpenPipes })`.
6. **Preserve unread frames under slow-consumer backpressure on Windows (`drainThenClose` & `close`)**:
   - **In `drainThenClose()` (Windows only)**: Guard `if (closed || exitTimer || !isPipeOpen(child.stdout)) return;` on entry (preventing `stdin.on("error")` from arming a useless 1000ms timer after `stdout` has already ended/destroyed), AND check `child.stdout.isPaused()` **both** on entry to `drainThenClose()` **and** inside the 1000ms `exitTimer` callback (closing the `exit`-before-`pause` race window!). When `exitTimer` fires, clear `exitTimer = undefined`, bail immediately if `closed || !isPipeOpen(child.stdout)`, and if `child.stdout.isPaused()` set `drainDeferred = true` and return without calling `stopOwned()`. In `stream.readable.pull()`, once `child.stdout.resume()` is called while `drainDeferred` is `true`, clear `drainDeferred = false` and re-arm `drainThenClose()`. Thus:
     - While the slow consumer is paused with unread buffered frames, `stopOwned()` (and PowerShell CIM) is never invoked and unread frames are never discarded.
     - Once resumed, if no descendant holds stdout open, Node immediately drains buffered frames and emits `"end"` (`endOutput()`), cancelling `exitTimer` with zero PowerShell spawns; if a descendant holds stdout open, `drainThenClose()` triggers Phase 3 1000ms after resume.
   - **In `close()` (Windows only)**: After setting `closed = true`, calling `rejectPendingWrite?.()`, and destroying `child.stdin`:
     - If `child.stdout.isPaused()`, call `child.stdout.resume()` (the `data` handler immediately ignores chunks because `closed === true`).
     - If `rootExited()` is already `true` while `hasOpenPipes()` is `true`, race a promise resolving as soon as `!hasOpenPipes()` (listening on **both** `"end"` and `"close"` of `child.stdout` and `child.stderr`) against a `50ms` timer (with `.unref()`, `clearTimeout`, and listener cleanup) before calling `await stopOwned()`. On normal clean exits where `stderr` `"end"` lags `stdout` `"end"` by 1–5ms (or `stdout` was paused or destroyed), this settles in ~2ms and skips Phase 3 PowerShell completely; on true stdout/stderr-holding orphans, `hasOpenPipes()` remains `true` after 50ms and Phase 3 runs.
7. Keep `close()` order intact: `rejectPendingWrite?.()` → `child.stdin.destroy()` → (Windows paused-stdout resume & clean-exit pipe settle) → `await stopOwned()` → destroy all stdio streams. Blocked stdin writes still release immediately before the shutdown grace period, identical to POSIX.
8. **Exit metadata**: Windows exits emit `{ code, signal: null }` (or `signal` when killed via Node), formatted as `（退出码 ${exitInfo.code}）`.

---

### 3.4 Path Normalization, Usage Account Identity & Provider (`session-cwd.ts`, `usage.ts`, `cli-version.ts`, `provider.ts`)

#### `server/session-cwd.ts`
Add an optional `platform: NodeJS.Platform = process.platform` parameter to `normalizeSessionCwd` (defaulting to runtime OS, injectable for cross-platform unit tests):
1. **Encoded dot-segment traversal guard**:
   - Split segments using `platform === "win32" ? /[\\/]/ : "/"` so Windows paths like `C:\repo\%2e%2e\secret` are rejected just like POSIX `/repo/%2e%2e/secret`.
2. **`file:` URL conversion**:
   - Keep existing strict prefix & character guard (`/^file:(?:\/(?!\/)|\/\/(?:localhost)?\/)/i` and reject `[\\?#\u0000-\u0020]`) — this also prevents unintended SMB/UNC network probing on Windows.
   - Pass `{ windows: platform === "win32" }` to `fileURLToPath(cwd, { windows: platform === "win32" })` (supported in Node >= 22.1). On Windows, `file:///C:/Users/foo%20bar` converts cleanly to `C:\Users\foo bar`, while drive-less `file:///` safely throws and is returned unchanged.
3. **Absolute path guard before percent-decoding & `lstat`/`stat`**:
   - POSIX: keep `path.posix.isAbsolute(cwd)`.
   - Windows: require a fully qualified Windows path — either drive-letter root (`/^[A-Za-z]:[\\/]/`) or a strict UNC path excluding Win32 device/NT object-manager namespaces (`\\.\`, `\\?\`, `\\??\`) and percent-encoded host/share segments (`/^[\\]{2}(?![.?])[^\\/%?]+[\\/][^\\/%?]+[\\/]/`). Drive-relative paths (`C:dir%20a`), drive-less root-relative paths (`/dir%20a`, `\dir%20a`), device/NT paths (`\\.\pipe\...`, `\\?\C:\...`, `\\??\C:\...`), and percent-encoded SMB hostnames (`\\host%20name\share\...`) are left untouched without filesystem probing.

#### `server/usage.ts`
1. **Home directory & `accountKey` resolution**:
   - In `discover`: merge session env using `mergeEnv(scope.launch.env, scope.kind === "session" ? scope.env : {})`.
   - In `accountKey(env, platform = process.platform)`:
     - Use `const p = platform === "win32" ? path.win32 : path.posix;` for **both** `p.join(...)` and `p.resolve(...)`.
     - Look up `ANTIGRAVITY_HOME` via `getEnv(env, "ANTIGRAVITY_HOME", platform)`.
     - Fallback home dir:
       - Windows: `getEnv(env, "USERPROFILE", platform) ?? getEnv(env, "HOME", platform) ?? homedir()`.
       - POSIX: `env.HOME ?? homedir()`.
     - Resolve with `p.resolve(antigravityHome ?? p.join(home, ".gemini", "antigravity-cli"))`; on Windows, normalize casing (`.toLowerCase()`) before `hashAccountKey` so `C:\Users\Alice` and `c:\users\alice` map to the same account key.
2. **Subcommand execution**:
   - Replace `execCommand(...)` in `fetch` with `execLaunch(...)`.

#### `server/cli-version.ts` & `server/provider.ts`
- `cli-version.ts`: replace `execCommand(...)` with `execLaunch(...)`.
- `provider.ts`:
  - Replace `execCommand(...)` in `installation.inspect` with `execLaunch(...)`.
  - Check `SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY` via `getEnv(launch.env, key)` for Windows OpenSSH compatibility.

---

## 4. Error Handling & Security Invariants

1. **No secret / URL / raw stderr leakage**: `execLaunch`, `taskkill`, and Phase 3 CIM queries never echo stdout/stderr/command arguments or `signal.reason` in thrown errors or diagnostics.
2. **No shell injection or CWD hijacking**: Native `.exe` runs with `shell: false`; `prepareLaunch` filters `PATHEXT` to `{.COM,.EXE,.BAT,.CMD}`, skips relative/drive-relative `PATH` entries (`.`, `.\bin`, `\bin`, `C:bin`), and probes `PATHEXT` first (never shadowing `.cmd`/`.exe` with extensionless `#!/bin/sh` or `.js`/`.ps1` files), **never** falls back to bare command names on `PATH` miss (throwing coded `ENOENT` instead so neither `cmd.exe` nor `CreateProcessW` can execute an untrusted binary/script in `context.cwd`), throws coded `ENOENT` on missing path-qualified `.cmd`/`.bat`, resolves `ComSpec` from host `%SystemRoot%\System32\cmd.exe` when omitted from scoped `env`, rejects `[\r\n\0]` (and `"` in command path), disables `AutoRun` (`/d`) and `DelayedExpansion` (`/v:off`), and double-escapes all `cmd.exe` metacharacters.
3. **No SMB/UNC or NT-namespace probing via `file://` or raw paths**: `session-cwd.ts` rejects non-localhost `file://host/...` authorities, Win32 device/NT namespaces (`\\.\`, `\\?\`, `\\??\`), and percent-encoded SMB host/share segments.
4. **No PID-reuse collateral kill**: `stopWindowsTree` checks `ChildProcess` kernel-handle `rootExited()` before ever killing `rootPid`, and Phase 3 `findWindowsDescendants` enforces `createdAtMs >= spawnedAt - 2000`, `rootExitedAt` / reused-PID upper bounds, `pid !== selfPid`, and cycle detection.
5. **Bounded shutdown**: `stopWindowsTree` enforces a single overall deadline budget (default **6000ms** across all phases, capping `taskkill` at `min(2500ms, remaining)` and Phase 3 CIM at `min(4500ms, remaining)` with a 4 MB buffer limit, falling back to synchronous `forceKillPid` if budget expires) so `close()` and `finished` always settle cleanly.

---

## 5. Testing & Verification Strategy

### 5.1 Adapting Existing Tests for Cross-Platform Execution
1. **`tests/transport.test.ts`**:
   - Replace hardcoded `{ cwd: "/tmp" }` / expected `"/private/tmp"` with `realpathSync.native(tmpdir())` (avoids Windows 8.3 short-path mismatches like `RUNNER~1`).
   - Line 64 (`cleanup owns descendants even after the launcher exits`): on Windows, non-detached children inherit libuv's default kill-on-close job and die automatically when the launcher calls `process.exit(0)` (making the test pass vacuously without exercising Phase 3). Pass `detached: process.platform === "win32", windowsHide: true` to the grandchild spawn (keeping `detached: false` on POSIX) AND assert `assert.equal(alive(pid), true)` **before** `await t.close()` so Phase 3 orphan reaping is genuinely verified end-to-end on Windows.
2. **`tests/transport-regression.test.ts`**:
   - Lines 27–48 (`stdin EPIPE does not discard queued stdout replies`): On Windows Node 22, neither `fs.closeSync(0)` nor `process.stdin.destroy()` triggers `EPIPE` on the parent's stdin write handle while the child stays alive. On `win32`, have the launcher spawn a `detached: true, windowsHide: true` grandchild with `stdio: ['ignore', 'inherit', 'inherit']` and call `process.exit(0)` immediately; the grandchild waits briefly for the launcher exit to close `child.stdin`, prints frame 1 (`ready`), waits, prints frame 2 (`{ final: true }`), and exits. Empirically verified on Node 22.23.4 Windows: parent `stdin.write` deterministically rejects while frame 2 and `stdout end` arrive intact. (POSIX keeps `fs.closeSync(0)` unchanged.)
   - Lines 49–74 (`slow consumer retains queued output beyond exit drain timeout`): Verified natively on Windows by the paused-stdout `drainThenClose` deferral (both entry and timer-callback checks, zero spurious CIM spawns, all 4×100KB unread frames preserved).
3. **`tests/provider.test.ts`**:
   - Replace hardcoded `cwd: "/tmp"` with `tmpdir()`.
4. **`tests/lifecycle.test.ts`**:
   - Line 237 (`"signal-term"`): expect `"SIGTERM"` on POSIX and `"退出码 1"` on `win32` (Windows `TerminateProcess` exit semantics).
   - Line 718 (`SDK close stays bounded even with session/new in flight`, `< 1500ms`): verified natively on Windows via Phase 1 stdin-EOF exit + pipe-EOF settle (zero PowerShell spawns, finishes in <200ms).
5. **`tests/status-usage.test.ts`**:
   - Lines 31–36 (`"slow-init"` expecting `available: true`): raise `statusTimeoutMs` on `win32` from `1000` to `2000` (keeping `1000` on POSIX) to prevent parallel-test CPU contention flakes when spawning two `node.exe` processes (`--version` + ACP).
   - Lines 37–45 (`"init-hang"` expecting timeout in `"ACP 握手"`): raise `statusTimeoutMs` on `win32` from `150` to `500` (keeping `150` on POSIX, and leaving `tests/fixture.mjs` unchanged) so `--version` (~120–250ms under parallel load) completes reliably and the timeout deterministically fires in `"ACP 握手"` (still well under the `< 2000ms` assertion on line 44).
6. **`tests/stream-pressure.test.ts`**:
   - Lines 9–50 (`600 × sleep(1)` consumes ~9s on Windows' 15.625ms timer tick): raise the per-test timeout on `win32` to `30000ms` (keeping `15000ms` on POSIX) so parallel test execution never flakes while keeping the exact same 600-frame backpressure test.
   - Lines 134–156 (`Date.now() - start < 2000`): with Windows `graceMs = 300ms` and Phase 2's 200ms pipe-drain settle, forced close completes in ~400–600ms with zero PowerShell spawns.
7. **`tests/session-cwd.test.ts`**:
   - Use `"junction"` type for `symlinkSync` on `win32` (works without Admin or Developer Mode), with a graceful `EPERM` guard if a locked-down environment still forbids junctions.
   - Replace NTFS-illegal `?` in **both** real-directory fixture loops (lines 25 and 100) on `win32` (`"a+b #%&"` on `win32`, keeping `"a+b #?%&"` on POSIX); `?` rejection in `file:` URLs remains tested cross-platform via `unchangedWithoutStat`.
   - Update lines 89–96, 120, and 138–183 (`EACCES`/`EPERM`/`EIO`/`ENOTDIR`, explicit `ENOENT`, and `lstat`/`stat` probe tests) to pass explicit `platform: "linux"` for `/fixture/...` assertions and add matching `platform: "win32"` assertions with `C:\fixture\...` so **both** POSIX and Windows rules are verified on every OS.
8. **`package.json`**:
   - Confirmed Node 22.23.4 natively expands `tests/*.test.ts` globs in `node --test` on Windows; verify full discovery of all test files on Windows PowerShell and cmd.exe.

### 5.2 New Unit & Integration Tests
1. **`tests/platform.test.ts` (New)**:
   - `mergeEnv` & `getEnv`: Windows case-insensitive override & deduplication vs POSIX case-sensitivity.
   - `prepareLaunch` (cross-platform via injected `platform`, `isFile`, and `hostEnv`): `.exe` direct spawn (`shell: false, detached: false, windowsHide: true`), filtered `PATHEXT`-first resolution (npm-style extensionless `#!/bin/sh` + `.cmd` side-by-side picks `.cmd`; `.js`/`.vbs`/`.ps1` in `PATHEXT` never shadows `.exe`/`.cmd`; explicit bare `"agy.cmd"` resolves even when `PATHEXT=".EXE"` and bare `"agy.exe"` resolves even when `PATHEXT=".CMD"`; bare `PATH` search skips extensionless POSIX script in earlier dir and skips relative/drive-relative `PATH` entries `.`, `.\bin`, `\bin`, `C:bin` so they never return a relative `resolvedCommand` or shadow a later absolute `PATH` dir; path-qualified fallback to custom extensionless binary), dotted basename (`agy.dev` → `agy.dev.cmd`), quoted `PATH` entries, directory-name skip, CWD-hijack prevention (unresolved bare command or missing path-qualified `.cmd`/`.bat` throws coded `ENOENT` instead of invoking `cmd.exe` or `CreateProcessW` against `cwd`), `ComSpec` fallback to `hostEnv` `%SystemRoot%\System32\cmd.exe` under minimal `launch.env`, `/v:off` DelayedExpansion disable, `escapeCmdArg` (empty string, spaces, quotes, trailing backslashes, `&`, `|`, `%PATH%`, `!OS!`, `^`), rejection of `[\r\n\0]` and `"` in batch path.
   - `execLaunch`: pre-aborted `AbortSignal` (safe `AbortError`, no `cause`), spawn `ENOENT` error handling without timer/listener leaks, timeout & `maxBuffer` byte limit enforcement (including split multi-byte UTF-8 and noisy `stderr`), `stderr`-only orphan cleanup on timeout, destroyed-stream pipe tracking, no secret leakage.
   - Windows-only integration tests: spawn a temporary `.cmd` wrapper (in a path with spaces) via `createTransport` and `execLaunch`, verify special args (`C:\a b\c&d`, `100%PATH%ok`, `!OS!`, `a"b`, `x|y<z>`), scoped `launch.env` without `ComSpec`, missing `.cmd` / missing bare command surfacing stream `ENOENT` error in `createTransport` (never executing a decoy script in `cwd`), stdout/stdin round-trip, `--version`, and process-tree cleanup on timeout/close.
2. **`tests/process-group.test.ts` (Extended)**:
   - Deterministic DI unit tests for `stopWindowsTree`, `findWindowsDescendants`, and `parseWindowsCreationDate` (runs on all OSes):
     - Clean exit during grace period with pipes closing cleanly (including 1-tick pipe-EOF lag) → zero `taskkill` / zero `listProcesses` calls.
     - `rootExited() === true` at entry → never calls `taskkillTree(rootPid)` or `forceKillPid(rootPid)` even if `isAlive(rootPid)` is `true` (PID reuse!); if `hasOpenPipes()` settles to `false` within the 50ms entry pipe-settle window, skips `listProcesses` completely.
     - Alive after grace → `taskkillTree` succeeds and pipes drain inside 200ms → zero `listProcesses` calls; if `hasOpenPipes()` remains `true` after 200ms, falls through to Phase 3.
     - `taskkillTree` returns `"not_found"` while `rootGone()` (exit race) → triggers Phase 3 orphan sweep; `"not_found"` while `!rootGone()` → routes to `forceKillPid` fallback.
     - `taskkillTree` returns `"denied"` when `rootGone()` flipped during async `taskkillTree` → skips `forceKillPid(rootPid)` (never kills recycled PID) and enters Phase 3; when still alive → calls `forceKillPid`, polling `rootGone()` up to `min(200ms, remaining)` on `"ok"` (async `TerminateProcess`) before entering Phase 3, and returning safe Chinese permission error on `"denied"` while still alive.
     - Phase 3 `taskkillPids`: chunk batching (`<= 100` PIDs), exit 128 (`"not_found"`) treated as non-fatal, synchronous `forceKillPid` sweep for any remaining live survivor (even when `remaining() === 0`), safe Chinese permission error when survivor returns `"denied"` while still `isAlive`; post-kill `min(200ms, remaining)` settle verifying all descendants exited and `!hasOpenPipes()` (returning a safe diagnostic if `hasOpenPipes()` remains `true` or any descendant survives — preventing `drainThenClose()` hangs on partial multi-hop orphans); empty `descendants` returns `undefined` when `!hasOpenPipes()` and returns a safe diagnostic when `hasOpenPipes()` remains `true`.
     - `findWindowsDescendants`: PID-reuse lower bound (`createdAtMs >= spawnedAt - 2000`), per-hop monotonic timestamp check (`child.createdAtMs >= Math.max(spawnedAt, parentCreatedAtMs) - skewMs`, rejecting a pre-existing unrelated orphan whose `parentPid` collides with a later-spawned child's recycled PID), zombie `EPROCESS` row (`rootExited: true, rootReused: false`) does NOT drop legitimate descendants, true PID reuse both before and mid-query (`rootExited: true, rootReused: true` — including when Phase 3 is entered via `!isAlive(rootPid)` while `rootExited()` is still `false` and `isAlive(rootPid)` flips back to `true` during `listProcesses()`), short-lived recycled root (`row.createdAtMs > rootExitedAt + 100`) filters post-reuse children, `rootExitedAt` upper bound, pre-seeded `visited` (`rootPid` & `selfPid` never emitted, cycle protection on PID 0), indirect grandchild retention after root exit.
     - `parseWindowsCreationDate`: PS 5.1 `/Date(ms)/`, `/Date(ms+0800)/`, ETS `{ value: "/Date(ms)/" }`, PS 7 ISO-8601, `null`/invalid skipped cleanly.
     - `listProcesses` returns `undefined` (PowerShell blocked/timeout) or `remaining() <= 0` → bounded fallback, returns safe diagnostic iff `hasOpenPipes()`, never hangs.
     - Overall `budgetMs` enforcement across phases.
3. **`tests/session-cwd.test.ts` (Extended)**:
   - Windows drive paths (`C:\中文%20项目`, `C:/a%20b`), backslash traversal (`C:\tmp\%2e%2e\child`, `C:\tmp\a%5Cb\child`), `file:///C:/...` & `file://localhost/C:/...`, drive-less `/a%20b` left untouched on `win32`, Win32 device/NT paths (`\\.\pipe\a%20b`, `\\?\C:\a%20b`, `\\??\C:\a%20b`) and percent-encoded SMB hosts (`\\host%20a\share\b`) left untouched without stat.
4. **`tests/usage-hardening.test.ts` (Extended)**:
   - Windows `USERPROFILE` override, case-insensitive path deduplication (`C:\Users\A` vs `c:\users\a`), and cross-platform `p.join` + `p.resolve` correctness on both `win32` and `posix`.

### 5.3 Verification on Windows
Run on this Windows host:
- `pnpm typecheck`
- `pnpm test`

Real-account live verification commands were removed on 2026-11-29.

---

## 6. Documentation Updates
- **`README.md`**: Update Requirements to macOS, Linux, and Windows; document Windows process-tree cleanup and `.cmd`/`.bat` support; add Windows known boundaries (non-Job-Object multi-hop exited intermediate chain & daemon hard-kill boundary).
- **`OVERVIEW.md` & `OVERVIEW.zh-CN.md`**: Align OS support and process cleanup summary with Windows support.
- **`VALIDATION.md`**: Append Windows test & live verification results upon implementation completion.
