# Windows Support Design for Better Paseo Antigravity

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
3. **Full verification**: `pnpm typecheck` and `pnpm test` pass cleanly on Windows and POSIX; `scripts/live.ts` and `scripts/live-session-cwd.ts` work against local `agy.exe` on Windows.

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
| `server/transport.ts` | Modify | Remove `win32` hard throw; spawn via `prepareLaunch` + `mergeEnv` + `windowsHide: true`; wire `spawnedAt`, `rootExited`, `rootExitedAt`, `hasOpenPipes`, and Windows paused-stdout drain deferral |
| `server/session-cwd.ts` | Modify | Platform-aware path separator splitting, Windows absolute-path guard (drive or strict UNC only), cross-platform `fileURLToPath` |
| `server/usage.ts` | Modify | Case-insensitive env lookup (`ANTIGRAVITY_HOME` → `USERPROFILE` → `HOME` → `homedir()`), platform-aware `path.join`/`path.resolve`, Windows lowercase `accountKey`, `mergeEnv`, `execLaunch` |
| `server/cli-version.ts` | Modify | Use `execLaunch` for `--version` checks |
| `server/provider.ts` | Modify | Use `execLaunch` in `installation.inspect`, `getEnv` for `SSH_*` detection |
| `tests/*.test.ts` & `scripts/*.ts` | Modify / Add | Fix macOS/POSIX hardcoded test assumptions (including `transport-regression`, `status-usage`, `stream-pressure`, `session-cwd`, `lifecycle`, `transport`, `provider`); add Windows unit & integration tests |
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
- **`prepareLaunch(command, args, env, options?: { cwd?: string; platform?: NodeJS.Platform })`**:
  - **POSIX**: returns `{ command, args: [...args], spawnOptions: { shell: false, detached: true } }`.
  - **Windows**:
    1. Reject `\0` in `command` or any `arg` immediately.
    2. **Executable resolution** (handles `.exe`, `.cmd`/`.bat`, extensionless paths, dotted basenames like `agy.dev` → `agy.dev.cmd`, quoted `PATH` entries, and prevents `cwd` hijacking):
       - Helper `isRegularFile(filePath)`: returns `true` only when `statSync(filePath).isFile()` succeeds (never matches directories).
       - Parse `PATHEXT` from `getEnv(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD"` (split on `;`, trim, drop empty entries).
       - Helper `probeWithPathExt(basePath)`:
         1. If `isRegularFile(basePath)` is `true`, return `basePath` (exact file match).
         2. Otherwise, unless `basePath` already ends with one of the `PATHEXT` extensions (case-insensitive), iterate `ext` in `PATHEXT` and return the first `basePath + ext` where `isRegularFile(...)` is `true`.
       - **Path-qualified `command`** (contains `/`, `\`, or drive prefix `/^[A-Za-z]:/`): resolve via `path.win32.resolve(options?.cwd ?? process.cwd(), command)` and run `probeWithPathExt(resolved)` — **never search `PATH`**.
       - **Bare `command`** (no path separator or drive prefix): iterate entries of `getEnv(env, "PATH") ?? ""` split on `;`, strip surrounding `"` from each entry, skip empty entries, and return the first match from `probeWithPathExt(path.win32.join(dir, command))`.
       - Let `resolvedCommand = match ?? command`.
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
       - Resolve `comSpec = getEnv(env, "ComSpec") || "cmd.exe"`.
       - Return `{ command: comSpec, args: ["/d", "/v:off", "/s", "/c", `"${commandLine}"`], spawnOptions: { shell: false, detached: false, windowsHide: true, windowsVerbatimArguments: true } }`.
         - `/d` disables `AutoRun` registry commands; **`/v:off` explicitly disables DelayedExpansion** even when enabled in the host Windows registry (preventing `!VAR!` expansion).

#### Short-Lived Subcommand Execution (`execLaunch`)
Used by `cli-version.ts` (`--version`), `usage.ts` (`-p /usage --output-format json`), and `provider.ts` (`installation.inspect`):
- **POSIX**: delegates directly to `@getpaseo/plugin/server`'s `execCommand(command, args, opts)` (zero behavior change).
- **Windows**:
  1. **Pre-aborted signal check**: If `signal?.aborted` is already `true` before spawning, reject immediately with a safe `AbortError` (`error.name = "AbortError"`, `error.cause === undefined`, never echoing `signal.reason`).
  2. **Environment isolation**: Normalize caller-supplied `launch.env` via `mergeEnv(env, {})` without injecting unrelated host `process.env` variables (preserving `execCommand`'s environment isolation contract).
  3. **Execution & buffering**: Resolve via `prepareLaunch(command, args, normalizedEnv, { cwd })` and spawn with `stdio: ["ignore", "pipe", "pipe"]`, `windowsHide: true`, capturing `const spawnedAt = Date.now()` before `spawn`.
     - Accumulate `stdout` chunks while tracking **byte length** (`chunk.byteLength`, not UTF-16 `.length`) against `maxBuffer`.
     - Drain `stderr` while tracking its byte length against `maxBuffer` without retaining raw `stderr` text in memory (prevents both OS pipe deadlock and OOM while ensuring `stderr` can never leak into error messages).
     - Track `exitedAt` on `child.once("exit")` and `stdoutEnded` on `child.stdout.once("end")`.
  4. **Completion**: Settle success on `child.once("close", (code, signalName) => ...)` (guaranteeing stdout is fully drained on Windows even when `"exit"` precedes stdout `"end"`). Resolve `{ stdout }` only when `code === 0 && signalName === null`; otherwise reject with a fixed safe error (never echoing stdout/stderr/cause).
  5. **Timeout / `maxBuffer` / `AbortSignal` cleanup**:
     - Trigger a single idempotent abort/cleanup path: remove the `signal` `"abort"` listener, clear the timeout timer, call `await stopProcessGroup(child.pid, 0, { spawnedAt, rootExited: () => exitedAt !== undefined, rootExitedAt: () => exitedAt, hasOpenPipes: () => !stdoutEnded })` (`graceMs = 0` because `stdin` is `"ignore"` so polling stdin EOF is pointless; `hasOpenPipes` ensures `.cmd` children holding stdout open are reaped if the wrapper exited early), then destroy `stdout`/`stderr` and reject with a safe error (`AbortError` when triggered by `signal`).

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
    options?: { rootExited?: boolean; rootExitedAt?: number; skewMs?: number },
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
Let `deadline = ops.now() + Math.max(graceMs, budgetMs)` and `remaining = () => Math.max(0, deadline - ops.now())`.

```text
close() -> rejectPendingWrite() -> child.stdin.destroy() -> [if paused: resume & settle] -> stopProcessGroup(...)
                                                                                                   │
                                          ┌────────────────────────────────────────────────────────┴──────────────────────────────────┐
                                    [Phase 1] !rootExited() && isAlive(rootPid)?                                                      │ No (leader exited)
                                          │ Yes                                                                                       │
                                          ▼                                                                                           │
                        Poll (rootExited() || !isAlive(rootPid)) up to graceMs (20ms step)                                            │
                           ├─ Root exited & !hasOpenPipes() ──► return undefined (0 external spawns!)                                 │
                           ├─ Root exited & hasOpenPipes()  ───────────────────────────────────────────────────────────────┐          │
                           └─ Still alive after graceMs                                                                    │          │
                                          │                                                                                │          │
                                          ▼                                                                                │          │
                        [Phase 2] taskkill /T /F /PID <rootPid> (timeout = min(2500ms, remaining))                         │          │
                           ├─ "ok" -> poll gone up to min(200ms, remaining)                                                │          │
                           │    ├─ Gone & !hasOpenPipes() ──► return undefined                                             │          │
                           │    ├─ Gone & hasOpenPipes()  ─────────────────────────────────────────────────────────────────┤          │
                           │    └─ Still alive ──► fallback forceKillPid(rootPid) ──► (if alive: return denied; else Ph3)  │          │
                           ├─ "not_found" & (rootExited() || !isAlive(rootPid)) (exit race) ───────────────────────────────┤          │
                           └─ "denied" -> fallback forceKillPid(rootPid)                                                   │          │
                                ├─ Still alive (!rootExited() && isAlive(rootPid)) ──► return safe permission error        │          │
                                └─ Gone ──► always fall through to Phase 3 (forceKillPid only kills root, not children!)   │          │
                                                                                                                           ▼          ▼
                                                       [Phase 3] Need orphan sweep? (hasOpenPipes() || exit race || usedForceKillPid)
                                                          ├─ No  ──► return undefined
                                                          └─ Yes ──► PowerShell read-only CIM query (timeout = min(4500ms, remaining), 4MB maxBuffer)
                                                                       ├─ Success -> findWindowsDescendants(...)
                                                                       │    ├─ Descendants found -> taskkill /T /F /PID ... (timeout = min(2000ms, remaining), fallback forceKillPid)
                                                                       │    └─ No descendants -> return undefined
                                                                       └─ Query failed/timeout -> if hasOpenPipes(), return safe diagnostic; else undefined
```

#### Critical Invariants
1. **Kernel-handle exit awareness (prevents PID-reuse collateral kill)**:
   - When `ops.rootExited()` is `true` (backed by Node's `ChildProcess` Win32 process handle `"exit"` event / `exitCode !== null || signalCode !== null`), Phase 1 & Phase 2 are **never** executed against `rootPid`. Even if Windows immediately recycled `rootPid` to an unrelated process, `stopWindowsTree` will never `taskkill` or `forceKillPid` the recycled PID.
   - In `findWindowsDescendants`, when `rootExited` is `true`:
     - If a live row currently exists with `p.pid === rootPid`, its `createdAtMs` marks the reuse time (`reusedAt`); reject any direct child of `rootPid` with `child.createdAtMs >= reusedAt`.
     - If `rootExitedAt !== undefined`, reject any direct child of `rootPid` with `child.createdAtMs > rootExitedAt + skewMs` (an exited parent cannot spawn new direct children after exit).
     - For all descendants (direct and indirect), require `createdAtMs >= spawnedAt - skewMs` (default `skewMs = 2000`), skip `selfPid` (the Paseo daemon), and maintain a `visited` set to break cycles (such as Windows PID 0 `ParentProcessId === 0`).
2. **Exact `isAlive` & `taskkill` error mapping (locale-independent)**:
   - `isAlive(pid)`: returns `false` **only** when `process.kill(pid, 0)` throws `ESRCH`; returns `true` on success or `EPERM` (process exists under a restricted token).
   - `taskkillTree` / `taskkillPids`: never parse localized stderr text. Map exit code `0` → `"ok"`, exit code `128` → `"not_found"`, and any other exit code, timeout, or spawn `"error"` → `"denied"`.
   - Always resolve system binaries from `%SystemRoot%\System32\taskkill.exe` and `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` (falling back to bare names only if missing) and spawn them with host `process.env` (never `launch.env`), `stdio: ["ignore", "pipe", "pipe"]`, `windowsHide: true`.
3. **Constrained Language Mode & PS 5.1 safe CIM query**:
   - Execute `powershell.exe` with `["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; ConvertTo-Json -Compress -InputObject @(Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,CreationDate | Select-Object ProcessId,ParentProcessId,CreationDate)"]`.
   - `-NoProfile` prevents user `$PROFILE` banners from corrupting JSON stdout.
   - `$ErrorActionPreference='Stop'` ensures `CimException` fails with a non-zero exit code instead of exiting `0` with empty stdout.
   - `ConvertTo-Json -Compress -InputObject @(...)` avoids PowerShell 5.1's pipeline array-unwrapping quirk (0/1 items), and TypeScript parsing still defensively accepts either a JSON array or a single object.
   - `parseWindowsCreationDate` supports both Windows PowerShell 5.1 `"/Date(<ms>)/"` (including optional timezone offset `"/Date(<ms>[+-]HHMM)/"`) and PowerShell 7+ ISO-8601 strings; rows with `null` or unparseable `CreationDate` (e.g., protected system processes) are skipped individually rather than failing the snapshot.
4. **Unified bounded shutdown budget**:
   - Every external command in `stopWindowsTree` shares a single overall `budgetMs` (default **6000ms**): `taskkill` is capped at `min(2500ms, remaining)`, Phase 3 CIM at `min(4500ms, remaining)` with a **4 MB** stdout `maxBuffer` (typical process tables are 55–200 KB; idle cold-start is ~1.6s), and descendant `taskkill` at `min(2000ms, remaining)`. All timers call `.unref()` and hard-kill hung helper processes on timeout.
5. **Fast path optimization**:
   - Clean exits where the root process terminates on stdin EOF and stdout closes incur **zero** `taskkill` and **zero** PowerShell process spawns.

---

### 3.3 Transport Adaptations (`server/transport.ts`)

1. Remove lines 61–62 (`if (process.platform === "win32") throw ...`).
2. Capture `const spawnedAt = Date.now()` before `spawn`; track `let exitedAt: number | undefined;` set inside `child.once("exit", ...)`.
3. Resolve command/args via `prepareLaunch(launch.command, launch.args, mergedEnv, { cwd: context.cwd })` where `mergedEnv = mergeEnv(launch.env, context.env)`.
4. Wire `stopProcessGroup(child.pid, undefined, { spawnedAt, rootExited: () => exitedAt !== undefined || child.exitCode !== null || child.signalCode !== null, rootExitedAt: () => exitedAt, hasOpenPipes: () => !child.stdout.readableEnded })`.
5. **Preserve unread frames under slow-consumer backpressure on Windows (`drainThenClose` & `close`)**:
   - **In `drainThenClose()` (Windows only)**: When `child` exits while `child.stdout.isPaused()` (consumer backpressure with buffered unread frames), do **not** run `stopOwned()` (which would spawn PowerShell CIM and risk discarding buffered frames if CIM fails/times out). Instead, set `drainDeferred = true` and re-arm `drainThenClose()` in `stream.readable.pull()` once `child.stdout.resume()` is called. If no descendant holds stdout open, resuming delivers the buffered frames and emits `'end'` (`endOutput()`) immediately with zero PowerShell spawns; if a descendant truly holds stdout open, `drainThenClose()` triggers Phase 3 1000ms after resume.
   - **In `close()` (Windows only)**: After setting `closed = true`, calling `rejectPendingWrite?.()`, and destroying `child.stdin`, if `child.stdout.isPaused()` (consumer is already closed so unread bytes are unneeded), call `child.stdout.resume()` and, if `rootExited()` is already `true` while `!child.stdout.readableEnded`, race `child.stdout`'s `"end"` event against a short `25ms` settle timer before calling `await stopOwned()`. This lets a paused-but-empty pipe emit `"end"` cleanly and skip Phase 3 PowerShell when zero descendants exist.
6. Keep `close()` order intact: `rejectPendingWrite?.()` → `child.stdin.destroy()` → (Windows paused-stdout resume/settle) → `await stopOwned()` → destroy all stdio streams. Blocked stdin writes still release immediately before the shutdown grace period, identical to POSIX.
7. **Exit metadata**: Windows exits emit `{ code, signal: null }` (or `signal` when killed via Node), formatted as `（退出码 ${exitInfo.code}）`.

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
   - Windows: require a fully qualified Windows path — either drive-letter root (`/^[A-Za-z]:[\\/]/`) or a strict UNC path with non-device, non-percent-encoded host & share (`/^[\\]{2}(?![.?](?:[\\/]|$))[^\\/%]+[\\/][^\\/%]+[\\/]/`). Drive-relative paths (`C:dir%20a`), drive-less root-relative paths (`/dir%20a`, `\dir%20a`), Win32 device/extended namespaces (`\\.\pipe\...`, `\\?\C:\...`), and percent-encoded SMB hostnames (`\\host%20name\share\...`) are left untouched without filesystem probing.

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
2. **No shell injection or CWD hijacking**: Native `.exe` runs with `shell: false`; `.cmd`/`.bat` resolves full paths (never bare names to `cmd.exe`), rejects `[\r\n\0]` (and `"` in command path), disables `AutoRun` (`/d`) and `DelayedExpansion` (`/v:off`), and double-escapes all `cmd.exe` metacharacters.
3. **No SMB/UNC probing via `file://` or raw paths**: `session-cwd.ts` rejects non-localhost `file://host/...` authorities, Win32 device namespaces (`\\.\`, `\\?\`), and percent-encoded SMB host/share segments.
4. **No PID-reuse collateral kill**: `stopWindowsTree` checks `ChildProcess` kernel-handle `rootExited()` before ever killing `rootPid`, and Phase 3 `findWindowsDescendants` enforces `createdAtMs >= spawnedAt - 2000`, `rootExitedAt` / reused-PID upper bounds, `pid !== selfPid`, and cycle detection.
5. **Bounded shutdown**: `stopWindowsTree` enforces a single overall deadline budget (default **6000ms** across all phases, capping `taskkill` at `min(2500ms, remaining)` and Phase 3 CIM at `min(4500ms, remaining)` with a 4 MB buffer limit) so `close()` and `finished` always settle cleanly.

---

## 5. Testing & Verification Strategy

### 5.1 Adapting Existing Tests for Cross-Platform Execution
1. **`tests/transport.test.ts`**:
   - Replace hardcoded `{ cwd: "/tmp" }` / expected `"/private/tmp"` with `realpathSync.native(tmpdir())` (avoids Windows 8.3 short-path mismatches like `RUNNER~1`).
   - Verify `closing is idempotent and kills a SIGTERM-ignoring process` and `cleanup owns descendants even after the launcher exits` pass natively on Windows (exercising Phase 2 `taskkill /T /F` and Phase 3 orphan sweep end-to-end).
2. **`tests/transport-regression.test.ts`**:
   - Line 29: On Windows, `fs.closeSync(0)` does not close the Win32 stdin pipe handle (`EPIPE` never triggers); use `process.stdin.destroy()` on `win32` (preserving `fs.closeSync(0)` on POSIX or using `process.stdin.destroy()` if verified on both).
   - Lines 49–74 (`slow consumer retains queued output beyond exit drain timeout`): Verified natively on Windows by the paused-stdout `drainThenClose` deferral (zero spurious CIM spawns, all 4×100KB unread frames preserved).
3. **`tests/provider.test.ts`**:
   - Replace hardcoded `cwd: "/tmp"` with `tmpdir()`.
4. **`tests/lifecycle.test.ts`**:
   - For `"signal-term"` (`process.kill(process.pid, "SIGTERM")` inside `fixture.mjs`), expect `"SIGTERM"` on POSIX and `"退出码 1"` on `win32` (Windows `TerminateProcess` exit semantics).
5. **`tests/status-usage.test.ts`**:
   - Lines 37–45 (`statusTimeoutMs: 150` against `"slow-init"`): On Windows, spawning `node.exe tests/fixture.mjs --version` alone takes ~120ms idle (up to ~250ms under parallel test load), causing `--version` to time out before reaching the ACP handshake. On `win32`, raise `statusTimeoutMs` (e.g., `500ms`) and pass a matching slow-init delay (e.g., `INIT_DELAY_MS` env var in `tests/fixture.mjs`, default `120` on POSIX, `600` on `win32`) so the test deterministically completes `--version` and times out in the `"ACP 握手"` phase.
6. **`tests/stream-pressure.test.ts`**:
   - Lines 9–50 (`600 × sleep(1)` consumes ~9s on Windows' 15.625ms timer tick): raise the per-test timeout on `win32` (e.g. `30000ms`, keeping `15000ms` on POSIX) so parallel test execution never flakes while keeping the exact same 600-frame backpressure test.
   - Lines 134–156 (`Date.now() - start < 2000`): with Windows `graceMs = 300ms`, forced close completes well under 2000ms.
7. **`tests/session-cwd.test.ts`**:
   - Use `"junction"` type for `symlinkSync` on `win32` (works without Admin or Developer Mode), with a graceful `EPERM` guard if a locked-down environment still forbids junctions.
   - Replace NTFS-illegal `?` in **both** real-directory fixture loops (lines 25 and 100) on `win32` (`"a+b #%&"` on `win32`, keeping `"a+b #?%&"` on POSIX); `?` rejection in `file:` URLs remains tested cross-platform via `unchangedWithoutStat`.
   - Update lines 89–96, 120, and 138–183 (`EACCES`/`EPERM`/`EIO`/`ENOTDIR`, explicit `ENOENT`, and `lstat`/`stat` probe tests) to pass explicit `platform: "linux"` for `/fixture/...` assertions and add matching `platform: "win32"` assertions with `C:\fixture\...` so **both** POSIX and Windows rules are verified on every OS.
8. **`package.json`**:
   - Verify `pnpm test` (`node --import tsx --test tests/*.test.ts`) discovers and runs all test files on Windows PowerShell and cmd.exe (adjusting glob quoting only if required).

### 5.2 New Unit & Integration Tests
1. **`tests/platform.test.ts` (New)**:
   - `mergeEnv` & `getEnv`: Windows case-insensitive override & deduplication vs POSIX case-sensitivity.
   - `prepareLaunch`: `.exe` direct spawn (`shell: false, detached: false, windowsHide: true`), path-qualified extensionless resolution (no `PATH` search), dotted basename (`agy.dev` → `agy.dev.cmd`), quoted `PATH` entries, directory-name skip, CWD-hijack prevention (full resolved path passed to `ComSpec`), `/v:off` DelayedExpansion disable, `escapeCmdArg` (spaces, quotes, `&`, `|`, `%PATH%`, `!OS!`, `^`), rejection of `[\r\n\0]` and `"` in batch path.
   - `execLaunch`: pre-aborted `AbortSignal` (safe `AbortError`, no `cause`), timeout & `maxBuffer` byte limit enforcement (including noisy `stderr`), no secret leakage.
   - Windows-only integration tests: spawn a temporary `.cmd` wrapper (in a path with spaces) via `createTransport` and `execLaunch`, verify special args (`C:\a b\c&d`, `100%PATH%ok`, `!OS!`, `a"b`, `x|y<z>`), stdout/stdin round-trip, `--version`, and process-tree cleanup on timeout/close.
2. **`tests/process-group.test.ts` (Extended)**:
   - Deterministic DI unit tests for `stopWindowsTree`, `findWindowsDescendants`, and `parseWindowsCreationDate` (runs on all OSes):
     - Clean exit during grace period with closed pipes → zero `taskkill` / zero `listProcesses` calls.
     - `rootExited() === true` at entry → never calls `taskkillTree(rootPid)` or `forceKillPid(rootPid)` even if `isAlive(rootPid)` is `true` (PID reuse!).
     - Alive after grace → `taskkillTree` succeeds; if `hasOpenPipes()` remains `true` after root exit, falls through to Phase 3.
     - `taskkillTree` returns `"not_found"` (exit race) → triggers Phase 3 orphan sweep.
     - `taskkillTree` returns `"denied"` → falls back to `forceKillPid`; if root dies, falls through to Phase 3; if root still alive, returns safe Chinese permission error.
     - `findWindowsDescendants`: PID-reuse lower bound (`createdAtMs >= spawnedAt - 2000`), reused-root & `rootExitedAt` upper bound, `selfPid` protection, cycle protection (PID 0), indirect grandchild retention after root exit.
     - `parseWindowsCreationDate`: PS 5.1 `/Date(ms)/`, `/Date(ms+0800)/`, PS 7 ISO-8601, `null`/invalid skipped cleanly.
     - `listProcesses` returns `undefined` (PowerShell blocked/timeout) → bounded fallback, returns safe diagnostic iff `hasOpenPipes()`, never hangs.
     - Overall `budgetMs` enforcement across phases.
3. **`tests/session-cwd.test.ts` (Extended)**:
   - Windows drive paths (`C:\中文%20项目`, `C:/a%20b`), backslash traversal (`C:\tmp\%2e%2e\child`, `C:\tmp\a%5Cb\child`), `file:///C:/...` & `file://localhost/C:/...`, drive-less `/a%20b` left untouched on `win32`, Win32 device paths (`\\.\pipe\a%20b`, `\\?\C:\a%20b`) and percent-encoded SMB hosts (`\\host%20a\share\b`) left untouched without stat.
4. **`tests/usage-hardening.test.ts` (Extended)**:
   - Windows `USERPROFILE` override, case-insensitive path deduplication (`C:\Users\A` vs `c:\users\a`), and cross-platform `p.join` + `p.resolve` correctness on both `win32` and `posix`.

### 5.3 Live Verification on Windows
Run on this Windows host against installed `agy.exe`:
- `pnpm typecheck`
- `pnpm test`
- `pnpm test:live --confirm-live` (catalog, session open, prompt, close, resume/replay, live Stop/cancel, post-stop prompt, idle stop)
- `node --import tsx scripts/live-session-cwd.ts --confirm-live` (using `realpath.native` on Windows; verifies non-ASCII + space Windows directory list/normalize/restore)

---

## 6. Documentation Updates
- **`README.md`**: Update Requirements to macOS, Linux, and Windows; document Windows process-tree cleanup and `.cmd`/`.bat` support; add Windows known boundaries (non-Job-Object multi-hop exited intermediate chain & daemon hard-kill boundary).
- **`OVERVIEW.md` & `OVERVIEW.zh-CN.md`**: Align OS support and process cleanup summary with Windows support.
- **`VALIDATION.md`**: Append Windows test & live verification results upon implementation completion.
