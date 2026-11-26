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
   - Intact UTF-8 streaming, backpressure, `session/load` replay boundary, and sleep/wake resilience.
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
        ├──► server/platform.ts        (NEW: env merge/lookup, launch resolution, safe cmd.exe quoting, execLaunch)
        ├──► server/process-group.ts   (EXTENDED: POSIX process-group + Windows 3-phase tree reaper)
        └──► server/session-cwd.ts     (HARDENED: Windows drive/backslash/file URL semantics)
```

### Module Change Map

| File | Change Type | Responsibility |
| :--- | :--- | :--- |
| `server/platform.ts` | New | `mergeEnv`, `getEnv`, `prepareLaunch` (`.exe` direct vs `.cmd`/`.bat` via `ComSpec`), `quoteCmdArg`, `execLaunch` |
| `server/process-group.ts` | Modify | Keep POSIX `stopGroup` untouched; add DI-testable `stopWindowsTree` and `findWindowsDescendants`; dispatch in `stopProcessGroup` |
| `server/transport.ts` | Modify | Remove `win32` hard throw; spawn via `prepareLaunch` + `mergeEnv` + `windowsHide: true`; pass `spawnedAt` & `hasOpenPipes` to `stopProcessGroup` |
| `server/session-cwd.ts` | Modify | Platform-aware path separator splitting, Windows absolute-path guard (drive/UNC only), cross-platform `fileURLToPath` |
| `server/usage.ts` | Modify | Case-insensitive env lookup (`ANTIGRAVITY_HOME` → `USERPROFILE` → `HOME` → `homedir()`), Windows lowercase `accountKey`, `mergeEnv`, `execLaunch` |
| `server/cli-version.ts` | Modify | Use `execLaunch` for `--version` checks |
| `server/provider.ts` | Modify | Use `execLaunch` in `installation.inspect`, `getEnv` for `SSH_*` detection |
| `tests/*.test.ts` & `scripts/*.ts` | Modify / Add | Remove macOS/POSIX hardcoded test assumptions; add Windows unit & integration tests |
| `README.md`, `OVERVIEW.md`, `OVERVIEW.zh-CN.md`, `VALIDATION.md` | Modify | Update OS requirements, process cleanup documentation, known boundaries, and validation records |

---

## 3. Component Design

### 3.1 Platform Launch & Environment Layer (`server/platform.ts`)

#### Environment Merging & Lookup
- Windows environment variable keys are case-insensitive (`Path` vs `PATH`, `UserProfile` vs `USERPROFILE`). Direct object spreading `{ ...base, ...override }` can emit duplicate keys with different casing, causing overrides to be silently ignored by `CreateProcessW`.
- **`mergeEnv(base, override, platform = process.platform)`**:
  - POSIX: returns `{ ...base, ...override }` directly.
  - Windows: maintains a lowercase-key map; when an override key matches an existing key case-insensitively, removes the old key and sets the override key/value.
- **`getEnv(env, name, platform = process.platform)`**:
  - POSIX: returns `env[name]`.
  - Windows: checks exact `env[name]` first, then scans keys case-insensitively.

#### Launch Resolution & `.cmd`/`.bat` Support
- **`prepareLaunch(command, args, env, platform = process.platform)`**:
  - **POSIX**: returns `{ command, args, spawnOptions: { shell: false, detached: true } }`.
  - **Windows**:
    1. Determine if `command` targets a batch wrapper (`.cmd` or `.bat`, case-insensitive):
       - Explicit extension `.cmd` / `.bat` → batch wrapper.
       - Extensionless command (no `.` after last path separator) → probe `PATH` (from `getEnv(env, "PATH")`) using `PATHEXT` (default `.COM;.EXE;.BAT;.CMD`) to find the first existing file. If it ends with `.cmd`/`.bat`, treat as batch wrapper; if `.exe`/`.com` or unresolved, treat as direct executable.
    2. **Direct executable (`.exe`, official `agy.exe`)**:
       - Return `{ command, args, spawnOptions: { shell: false, detached: false, windowsHide: true } }`.
       - Zero `cmd.exe` overhead, zero console window flash, no shell interpolation.
    3. **Batch wrapper (`.cmd`/`.bat`)**:
       - Reject any character in `[\r\n\0]` in `command` or `args`, and reject `"` in `command` (illegal in Windows file paths) with a safe error (`"启动参数包含不受支持的控制字符。"`).
       - Format the command line using the empirically verified `cross-spawn` double-escape algorithm for `cmd.exe /d /s /c`:
         - Command path: wrap in `"..."` (if the path contains `%`, neutralize `%` outside quotes via `cmd.replace(/%/g, '"^%"')` so `cmd.exe` does not expand environment variables in the executable path).
         - Each argument (`escapeCmdArg`):
           1. Escape backslashes preceding quotes (`(\\*)"` → `$1$1\"`) and trailing backslashes (`(\\*)$` → `$1$1`), then wrap in `"..."` (standard Win32 `CommandLineToArgvW` quoting).
           2. Apply `s.replace(/([()%!^"<>&|])/g, "^$1")` **twice** (first pass survives `cmd.exe /c`, second pass survives batch `%*` re-parsing; note `^` escapes `"` too so `cmd.exe` treats metacharacters as unquoted and strips every `^` before handing the exact original string to the wrapped executable).
       - Resolve `comSpec = getEnv(env, "ComSpec") || "cmd.exe"`.
       - Return `{ command: comSpec, args: ["/d", "/s", "/c", `"${commandLine}"`], spawnOptions: { shell: false, detached: false, windowsHide: true, windowsVerbatimArguments: true } }`.

#### Short-Lived Subcommand Execution (`execLaunch`)
Used by `cli-version.ts` (`--version`), `usage.ts` (`-p /usage --output-format json`), and `provider.ts` (`installation.inspect`):
- **POSIX**: delegates directly to `@getpaseo/plugin/server`'s `execCommand(command, args, opts)` (zero behavior change).
- **Windows**:
  - Uses the caller-supplied `launch.env` directly, normalizing any case-variant duplicate keys via `mergeEnv(launch.env, {})` without injecting unrelated host `process.env` variables (preserving `execCommand`'s environment isolation contract).
  - Resolves via `prepareLaunch(...)` and runs `spawn` with `windowsHide: true`, `stdio: ["ignore", "pipe", "pipe"]`, enforcing `timeout`, `maxBuffer`, and `AbortSignal`.
  - On timeout, `maxBuffer` overflow, or `AbortSignal`, terminates the entire process tree via `stopProcessGroup(child.pid, 200, { spawnedAt })` so timed-out `--version` or `/usage` invocations cannot leak background `agy.exe` or `cmd.exe` children.
  - Never includes raw stdout/stderr in thrown errors (preserving existing secret/URL redaction guarantees).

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
    taskkillTree(pid: number): Promise<"ok" | "not_found" | "denied">;
    taskkillPids(pids: readonly number[]): Promise<"ok" | "not_found" | "denied">;
    forceKillPid(pid: number): "ok" | "gone" | "denied";
    listProcesses(): Promise<readonly WindowsProcessInfo[] | undefined>;
    hasOpenPipes(): boolean;
    sleep(ms: number): Promise<void>;
    now(): number;
    rootPid: number;
    selfPid: number;
    spawnedAt: number;
  }

  export function findWindowsDescendants(
    processes: readonly WindowsProcessInfo[],
    rootPid: number,
    spawnedAt: number,
    selfPid: number,
    skewMs = 2000,
  ): number[];

  export async function stopWindowsTree(
    ops: WindowsTreeOps,
    graceMs = 1000,
  ): Promise<string | undefined>;
  ```
- Extend `stopProcessGroup`:
  ```ts
  export interface StopProcessGroupOptions {
    spawnedAt?: number;
    hasOpenPipes?: () => boolean;
  }

  export function stopProcessGroup(
    pid: number | undefined,
    graceMs = 1000,
    options?: StopProcessGroupOptions,
  ): Promise<string | undefined>;
  ```

#### Windows 3-Phase Shutdown Flow

```text
close() -> rejectPendingWrite() -> child.stdin.destroy() -> stopProcessGroup(pid, 1000, { spawnedAt, hasOpenPipes })
                                                                 │
                                        ┌────────────────────────┴────────────────────────┐
                                  [Phase 1] Root alive?                                   │
                                        │ Yes                                             │ No (leader already exited)
                                        ▼                                                 │
                      Poll isAlive(pid) up to graceMs (20ms step)                         │
                         ├─ Exited & !hasOpenPipes() ──► return undefined (0 spawns!)     │
                         ├─ Exited & hasOpenPipes()  ──────────────────────────┐          │
                         └─ Still alive after graceMs                          │          │
                                        │                                      │          │
                                        ▼                                      │          │
                      [Phase 2] taskkill /T /F /PID <pid> (3s timeout)         │          │
                         ├─ exit 0 -> wait up to 200ms -> gone -> return ok    │          │
                         ├─ exit 128 & !isAlive(pid) (exit race) ──────────────┤          │
                         └─ denied / still alive -> fallback process.kill(pid) │          │
                              ├─ gone -> return undefined                      │          │
                              └─ still alive -> return permission error        │          │
                                                                               ▼          ▼
                                                     [Phase 3] Need orphan sweep? (hasOpenPipes() || exit race)
                                                        ├─ No  ──► return undefined
                                                        └─ Yes ──► PowerShell read-only Get-CimInstance Win32_Process (5s timeout, 4MB maxBuffer)
                                                                     ├─ Success -> BFS with createdAtMs >= spawnedAt - 2000
                                                                     │    ├─ Descendants found -> taskkill /T /F /PID ... (fallback forceKillPid)
                                                                     │    └─ No descendants -> return undefined
                                                                     └─ Query failed/timeout -> if hasOpenPipes(), return safe diagnostic; else ok
```

#### Critical Invariants
1. **Locale-independent `taskkill` handling**: Never parse localized stderr strings. Only inspect exit code (`0` = ok, `128` = not found) combined with `isAlive(pid)` (`process.kill(pid, 0)` throwing `ESRCH`).
2. **PID-reuse safety**: `transport.ts` captures `const spawnedAt = Date.now()` immediately before `spawn(...)`. `findWindowsDescendants` only follows edges where `child.createdAtMs >= spawnedAt - 2000`, skips `selfPid` (the Paseo daemon), and tracks `visited` to prevent cycles.
3. **Constrained Language Mode safety**: The Phase 3 CIM query uses only built-in read-only PowerShell cmdlets and minimal property projection (`-Property` avoids fetching 40+ unused WMI fields) — zero `.NET` type casts, zero method invocations, zero `Add-Type`, zero disk writes:
   `@(Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,CreationDate | Select-Object ProcessId,ParentProcessId,CreationDate) | ConvertTo-Json -Compress`
   Timestamp parsing happens in TypeScript (`parseWindowsCreationDate`), supporting both Windows PowerShell 5.1 `"/Date(<ms>)/"` strings and PowerShell 7+ ISO-8601 strings.
4. **Bounded timeouts & buffer limits everywhere**: Every `taskkill` uses `windowsHide: true` with a 3000ms timeout (`.unref()`). The Phase 3 PowerShell CIM query uses `windowsHide: true`, a **5000ms** timeout (empirical cold-start is ~1.6s on idle Windows; 5s avoids false timeouts under load/AV), and a **4 MB** stdout `maxBuffer` (typical process tables are 55–200 KB). Helper processes are hard-killed on timeout so `close()` always settles.
5. **Fast path optimization**: Clean exits where the root process terminates on stdin EOF and stdout closes incur **zero** `taskkill` and **zero** PowerShell process spawns.

---

### 3.3 Transport Adaptations (`server/transport.ts`)

1. Remove lines 61–62 (`if (process.platform === "win32") throw ...`).
2. Capture `const spawnedAt = Date.now()` before `spawn`.
3. Resolve command/args via `prepareLaunch(launch.command, launch.args, mergedEnv)` where `mergedEnv = mergeEnv(launch.env, context.env)`.
4. Pass `{ spawnedAt, hasOpenPipes: () => !child.stdout.readableEnded }` to `stopProcessGroup(child.pid, 1000, ...)` — matching `transport.ts:352` (`if (child.stdout.readableEnded) void endOutput(); else drainThenClose();`) so normal `endOutput()` closes never spuriously trigger Phase 3 CIM due to async `stderr` pipe end lag.
5. Keep `close()` order intact: `rejectPendingWrite?.()` → `child.stdin.destroy()` → `await stopOwned()` → destroy all stdio streams. This guarantees blocked stdin writes release immediately before the Windows grace period, identical to POSIX.
6. Keep `drainThenClose()` intact: when `child` exits while `!child.stdout.readableEnded`, the 1000ms timer invokes `stopOwned()`, which triggers Phase 3 orphan sweep on Windows to reap pipe-holding descendants and allow real stdout `end` to flush `StringDecoder`.
7. **Exit metadata**: No breaking changes needed — Windows exits emit `{ code, signal: null }` (or `signal` when killed via Node), formatted as `（退出码 ${exitInfo.code}）`.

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
   - Windows: require a fully qualified Windows path — either drive-letter root (`/^[A-Za-z]:[\\/]/`) or explicit UNC root (`/^\\\\[^\\]+[\\/][^\\]+/`). Drive-relative paths (`C:dir%20a`) and drive-less root-relative paths (`/dir%20a`, `\dir%20a`) are left untouched without filesystem probing.

#### `server/usage.ts`
1. **Home directory & `accountKey` resolution**:
   - In `discover`: merge session env using `mergeEnv(scope.launch.env, scope.kind === "session" ? scope.env : {})`.
   - In `accountKey(env, platform = process.platform)`:
     - Look up `ANTIGRAVITY_HOME` via `getEnv(env, "ANTIGRAVITY_HOME", platform)`.
     - Fallback home dir:
       - Windows: `getEnv(env, "USERPROFILE", platform) ?? getEnv(env, "HOME", platform) ?? homedir()`.
       - POSIX: `env.HOME ?? homedir()`.
     - Resolve path with platform-appropriate `path.win32.resolve` / `path.posix.resolve`; on Windows, normalize casing (`.toLowerCase()`) before `hashAccountKey` so `C:\Users\Alice` and `c:\users\alice` map to the same account key.
2. **Subcommand execution**:
   - Replace `execCommand(...)` in `fetch` with `execLaunch(...)`.

#### `server/cli-version.ts` & `server/provider.ts`
- `cli-version.ts`: replace `execCommand(...)` with `execLaunch(...)`.
- `provider.ts`:
  - Replace `execCommand(...)` in `installation.inspect` with `execLaunch(...)`.
  - Check `SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY` via `getEnv(launch.env, key)` for Windows OpenSSH compatibility.

---

## 4. Error Handling & Security Invariants

1. **No secret / URL / raw stderr leakage**: `execLaunch`, `taskkill`, and Phase 3 CIM queries never echo stdout/stderr/command arguments in thrown errors or diagnostics.
2. **No shell injection**: Native `.exe` runs with `shell: false`; `.cmd`/`.bat` rejects `\r`, `\n`, `\0` and escapes all `cmd.exe` metacharacters before passing to `ComSpec /d /s /c`.
3. **No SMB/UNC probing via `file://`**: `session-cwd.ts` continues rejecting non-localhost `file://host/...` authorities.
4. **No PID-reuse collateral kill**: Phase 3 orphan sweep strictly enforces `createdAtMs >= spawnedAt - 2000` and `pid !== process.pid`.
5. **No hung shutdown**: Every external Windows cleanup command has a bounded 3-second timeout and falls back cleanly without blocking `close()` or `finished`.

---

## 5. Testing & Verification Strategy

### 5.1 Adapting Existing Tests for Cross-Platform Execution
1. **`tests/transport.test.ts`**:
   - Replace hardcoded `{ cwd: "/tmp" }` / expected `"/private/tmp"` with `realpathSync(tmpdir())`.
   - Verify `closing is idempotent and kills a SIGTERM-ignoring process` and `cleanup owns descendants even after the launcher exits` pass natively on Windows (verifying Phase 2 `taskkill /T /F` and Phase 3 orphan sweep end-to-end!).
2. **`tests/provider.test.ts`**:
   - Replace hardcoded `cwd: "/tmp"` with `tmpdir()`.
3. **`tests/lifecycle.test.ts`**:
   - For `"signal-term"` (`process.kill(process.pid, "SIGTERM")` inside `fixture.mjs`), expect `"SIGTERM"` on POSIX and `"退出码 1"` on `win32` (Windows `TerminateProcess` exit semantics).
4. **`tests/session-cwd.test.ts`**:
   - Use `"junction"` type for `symlinkSync` on `win32` (works without Admin or Developer Mode), with a graceful `EPERM` guard if a locked-down environment still forbids junctions.
   - Replace NTFS-illegal `?` in real-directory fixtures on `win32` (`"a+b #%&"` on `win32`, keeping `"a+b #?%&"` on POSIX); `?` rejection in `file:` URLs remains tested cross-platform via `unchangedWithoutStat`.
   - Partition platform-specific `file:///` and `"C:\\a%20b"` assertions using the injectable `platform` parameter so **both** POSIX and Windows rules are verified on every OS.
5. **`package.json`**:
   - Verify `pnpm test` (`node --import tsx --test tests/*.test.ts`) executes the full suite on Windows PowerShell and cmd.exe (adjusting glob quoting only if required by Node/shell on Windows).

### 5.2 New Unit & Integration Tests
1. **`tests/platform.test.ts` (New)**:
   - `mergeEnv` & `getEnv`: Windows case-insensitive override & deduplication vs POSIX case-sensitivity.
   - `prepareLaunch`: `.exe` direct spawn (`shell: false, detached: false, windowsHide: true`), `.cmd`/`.bat` `ComSpec` wrapping & argument escaping (spaces, quotes, `&`, `|`, `%`, `^`), rejection of `\r`/`\n`/`\0`.
   - Windows-only integration tests: spawn a temporary `.cmd` wrapper via `createTransport` and `execLaunch`, verify stdout/stdin round-trip, `--version`, and process-tree cleanup.
2. **`tests/process-group.test.ts` (Extended)**:
   - Deterministic DI unit tests for `stopWindowsTree` and `findWindowsDescendants` (runs on all OSes):
     - Clean exit during grace period with closed pipes → zero `taskkill` / zero `listProcesses` calls.
     - Alive after grace → `taskkill /T /F` succeeds.
     - `taskkill` returns `not_found` (exit race) → triggers orphan sweep and kills descendants.
     - Leader already dead with `hasOpenPipes() === true` → triggers orphan sweep.
     - PID-reuse guard: ignores processes with `createdAtMs < spawnedAt - 2000`.
     - Self-protection (`selfPid`) and graph cycle protection.
     - Persistent `denied` → falls back to `forceKillPid`, reports safe Chinese error if still alive.
     - `listProcesses` returns `undefined` (PowerShell blocked/timeout) → bounded fallback, no hang.
3. **`tests/session-cwd.test.ts` (Extended)**:
   - Windows drive paths (`C:\中文%20项目`, `C:/a%20b`), backslash traversal (`C:\tmp\%2e%2e\child`, `C:\tmp\a%5Cb\child`), `file:///C:/...` & `file://localhost/C:/...`, drive-less `/a%20b` left untouched on `win32`.
4. **`tests/usage-hardening.test.ts` (Extended)**:
   - Windows `USERPROFILE` override & case-insensitive path deduplication (`C:\Users\A` vs `c:\users\a`).

### 5.3 Live Verification on Windows
Run on this Windows host against installed `agy.exe`:
- `pnpm typecheck`
- `pnpm test`
- `pnpm test:live --confirm-live` (catalog, session open, prompt, close, resume/replay, live Stop/cancel, post-stop prompt, idle stop)
- `node --import tsx scripts/live-session-cwd.ts --confirm-live` (non-ASCII + space Windows directory list/normalize/restore)

---

## 6. Documentation Updates
- **`README.md`**: Update Requirements to macOS, Linux, and Windows; document Windows process-tree cleanup and `.cmd`/`.bat` support; add Windows known boundaries (non-Job-Object multi-hop exited intermediate chain & daemon hard-kill boundary).
- **`OVERVIEW.md` & `OVERVIEW.zh-CN.md`**: Align OS support and process cleanup summary with Windows support.
- **`VALIDATION.md`**: Append Windows test & live verification results upon implementation completion.
