import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { performance } from "node:perf_hooks";

export interface GroupOps {
  signal(signal: NodeJS.Signals | 0): void;
  sleep(ms: number): Promise<void>;
  /** Monotonic elapsed time, not wall-clock time. */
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
  /** Monotonic elapsed milliseconds; use only for budgets and deadlines. */
  now(): number;
  /** Wall-clock epoch milliseconds; use only for Win32_Process CreationDate comparisons. */
  wallNow(): number;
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
  "Could not confirm that the Antigravity process group exited (signal denied by OS). Check local process permissions.";
const UNVERIFIED_CLEANUP_ERROR =
  "Could not confirm that the Antigravity process tree fully exited. Check for leftover processes on this host.";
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

  const deadObservedAt = ops.wallNow();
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (res: "ok" | "not_found" | "denied") => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(res);
    };
    try {
      const child = spawn(exe, args, {
        env: process.env,
        stdio: "ignore",
        windowsHide: true,
      });
      timer = setTimeout(() => {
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
    } catch {
      finish("denied");
    }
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (rows: readonly WindowsProcessInfo[] | undefined) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(rows);
    };
    try {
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
      timer = setTimeout(abort, timeoutMs);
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
    } catch {
      finish(undefined);
    }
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
        now: () => performance.now(),
        wallNow: Date.now,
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
      now: () => performance.now(),
    },
    graceMs ?? 1000,
  );
}
