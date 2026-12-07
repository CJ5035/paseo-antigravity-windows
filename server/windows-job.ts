import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PreparedLaunch } from "./platform.ts"; // type-only import keeps runtime acyclic

// Windows has no process groups, and an orphaned grandchild loses its parent link,
// so tree walks (taskkill /T) miss it. Instead a tiny helper puts itself in a Job
// Object with KILL_ON_JOB_CLOSE and launches the CLI inside it. Every descendant
// inherits the job, so terminating the helper, or the helper exiting after the CLI
// does, kills the whole tree, orphans included.
const source = String.raw`
using System; using System.Runtime.InteropServices; using System.Text;
public static class PaseoJob {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr h, int c, ref Ext i, int l);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref Startup si, out ProcInfo pi);
  [DllImport("msvcrt.dll")] static extern IntPtr _get_osfhandle(int fd);
  struct Basic { public long A, B; public uint LimitFlags; public UIntPtr C, D; public uint E; public UIntPtr F; public uint G, H; }
  struct Io { public ulong A, B, C, D, E, F; }
  struct Ext { public Basic Basic; public Io Io; public UIntPtr P1, P2, P3, P4; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Startup { public int cb; public string Reserved, Desktop, Title; public int X, Y, W, H, CX, CY, Fill, Flags; public short Show, Reserved2Len; public IntPtr Reserved2, In, Out, Err; }
  struct ProcInfo { public IntPtr Process, Thread; public int Pid, Tid; }
  public static int Main() {
    var job = CreateJobObject(IntPtr.Zero, null);
    var info = new Ext(); info.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(info)) || !AssignProcessToJobObject(job, GetCurrentProcess()))
      return ${0x2330}; // job setup failed
    // The CLI's pipes arrive as fds 3-5, not as our own stdio, which the CLR keeps an
    // extra reference to. Passing them on and closing ours leaves the CLI the only
    // holder, so its closing stdin/stdout reaches the transport as EPIPE/EOF.
    var si = new Startup(); si.cb = Marshal.SizeOf(si); si.Flags = 0x100; // STARTF_USESTDHANDLES
    si.In = _get_osfhandle(3); si.Out = _get_osfhandle(4); si.Err = _get_osfhandle(5);
    // fd 6 is the transport's sentinel: the CLI inherits it, and its EOF tells the
    // transport the CLI has exited (the kernel ends job members asynchronously).
    var sentinel = _get_osfhandle(6);
    foreach (var h in new[] { si.In, si.Out, si.Err, sentinel }) if (h == new IntPtr(-1)) return ${0x2330};
    var cmd = new StringBuilder(Environment.GetEnvironmentVariable("PASEO_JOB_CMDLINE"));
    Environment.SetEnvironmentVariable("PASEO_JOB_CMDLINE", null); // keep it out of the CLI's environment
    ProcInfo pi;
    var started = CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, null, ref si, out pi);
    CloseHandle(si.In); CloseHandle(si.Out); CloseHandle(si.Err); CloseHandle(sentinel);
    if (!started) return ${0x2331}; // CLI could not start
    CloseHandle(pi.Thread);
    WaitForSingleObject(pi.Process, 0xFFFFFFFF);
    uint code; GetExitCodeProcess(pi.Process, out code);
    return (int)code; // Exiting closes the job handle and kills leftover descendants.
  }
}`;
export const JOB_SETUP_FAILED = 0x2330;
export const JOB_START_FAILED = 0x2331;
const COMPILE_TIMEOUT_MS = 60_000;
const HELPER_FAILURE_PREFIX = "Failed to prepare Windows process cleanup";
export class WindowsHelperError extends Error {
  override readonly name = "WindowsHelperError";
}
const failure = (reason: string) =>
  new WindowsHelperError(`${HELPER_FAILURE_PREFIX} (Job Object helper ${reason}).`);

/** True when `error` is the fixed, path-free helper-preparation diagnostic. */
export function isWindowsHelperError(error: unknown): error is WindowsHelperError {
  return error instanceof WindowsHelperError;
}

function compileWithPowerShell(out: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command",
        "Add-Type -TypeDefinition $env:PASEO_JOB_SRC -OutputAssembly $env:PASEO_JOB_OUT -OutputType ConsoleApplication"],
      { env: { ...process.env, PASEO_JOB_SRC: source, PASEO_JOB_OUT: out }, windowsHide: true, timeout: COMPILE_TIMEOUT_MS },
      // Compiler output can carry local paths; only the outcome is reported.
      (error) => error
        ? reject(failure(error.killed ? `compile timed out after ${COMPILE_TIMEOUT_MS / 1000}s` : `compile failed, exit ${error.code}`))
        : resolve(),
    );
  });
}

/** Compile the helper into `dir` once per source version; later calls reuse it. */
export async function compileHelper(
  dir: string,
  deps = { compile: compileWithPowerShell, rename: renameSync },
): Promise<string> {
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
  const target = join(dir, `paseo-antigravity-job-${hash}.exe`);
  if (existsSync(target)) return target;
  // Must end in .exe: Add-Type derives the assembly from the file name, and a
  // non-.exe name yields "not a valid application for this OS platform".
  const partial = join(dir, `paseo-antigravity-job-${hash}-${process.pid}-${Date.now()}.exe`);
  try {
    await deps.compile(partial);
    if (!existsSync(partial)) throw failure("compile produced no output");
    try {
      deps.rename(partial, target);
    } catch (error) {
      // Only a concurrent compile that already published the target is benign.
      if (!existsSync(target)) throw failure(`publish failed, ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`);
    }
    return target;
  } finally {
    try {
      rmSync(partial, { force: true });
    } catch {
      /* best-effort cleanup of locked partial output */
    }
  }
}

let ready: string | undefined;
let preparing: Promise<string> | undefined;
/**
 * Single-flight, asynchronous helper preparation (~1s cold compile plus a one-time
 * Defender scan; later spawns cost ~60ms). Callers await this before
 * windowsJobLaunch so a slow compile never blocks the plugin event loop.
 */
export function prepareWindowsHelper(): Promise<string> {
  if (ready && existsSync(ready)) return Promise.resolve(ready);
  return (preparing ??= compileHelper(tmpdir()).then(
    (path) => {
      preparing = undefined;
      return (ready = path);
    },
    (error) => {
      preparing = undefined; // a later launch retries instead of caching the failure
      throw error;
    },
  ));
}

/** Quote one argument per CommandLineToArgvW rules. */
export function quoteWindowsArg(arg: string): string {
  if (arg && !/[\s"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

type JobLaunch = { command: string; args: string[]; env: { PASEO_JOB_CMDLINE: string } };

export function windowsJobLaunch(command: string, args: readonly string[]): JobLaunch;
export function windowsJobLaunch(prepared: PreparedLaunch): JobLaunch;
export function windowsJobLaunch(
  commandOrPrepared: string | PreparedLaunch,
  args?: readonly string[],
): JobLaunch {
  if (!ready) throw failure("not prepared; await prepareWindowsHelper() first");
  let cmdline: string;
  if (typeof commandOrPrepared === "string") {
    cmdline = [commandOrPrepared, ...(args ?? [])].map(quoteWindowsArg).join(" ");
  } else {
    const prepared = commandOrPrepared;
    cmdline = prepared.spawnOptions.windowsVerbatimArguments
      ? quoteWindowsArg(prepared.command) + " " + prepared.args.join(" ")
      : [prepared.command, ...prepared.args].map(quoteWindowsArg).join(" ");
  }
  return {
    command: ready,
    args: [] as string[],
    env: { PASEO_JOB_CMDLINE: cmdline },
  };
}
