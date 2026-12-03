import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { execCommand } from "@getpaseo/plugin/server";
import { stopProcessGroup } from "./process-group";
import {
  JOB_SETUP_FAILED,
  JOB_START_FAILED,
  prepareWindowsHelper,
  windowsJobLaunch,
} from "./windows-job";

const DEFAULT_PATHEXT = [".com", ".exe", ".bat", ".cmd"];
const LAUNCHABLE_EXTS = new Set(DEFAULT_PATHEXT);
const HAS_LAUNCHABLE_EXT = /\.(?:com|exe|bat|cmd)$/i;
const BATCH_EXT = /\.(?:cmd|bat)$/i;
const WINDOWS_ABS_DIR = /^(?:[A-Za-z]:[\\/]|\\\\(?![.?])[^\\/]+[\\/][^\\/]+)/;
const LAUNCH_NOT_FOUND_ERROR = "Could not launch the official agy CLI. Check the executable path configured in Paseo.";
const CONTROL_CHAR_ERROR = "Launch arguments contain unsupported control characters.";

export function getEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32") {
    return Object.prototype.hasOwnProperty.call(env, name) ? env[name] : undefined;
  }
  if (Object.prototype.hasOwnProperty.call(env, name) && env[name] !== undefined) {
    return env[name];
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && v !== undefined) return v;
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
  // Every exec-style caller (version check, installation inspection) launches
  // through the Job Object helper, so prepare it before the first launch.
  await prepareWindowsHelper();

  const normalizedEnv = mergeEnv(options.env, {}, "win32");
  const prepared = prepareLaunch(command, args, normalizedEnv, {
    cwd: options.cwd,
    platform: "win32",
  });
  const run = windowsJobLaunch(prepared);
  const maxBuffer = options.maxBuffer ?? 1024 * 1024;

  return new Promise<{ stdout: string }>((resolve, reject) => {
    const child = spawn(run.command, [], {
      cwd: options.cwd,
      env: { ...normalizedEnv, ...run.env },
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe", "pipe", "pipe"],
    });
    const [, stdout, stderr, sentinel] = child.stdio.slice(3, 7) as [
      Writable,
      Readable,
      Readable,
      Readable,
    ];
    // CLI stdin (fd 3) is unused for exec-style launches; drop it once the run settles.
    const cliStdin = child.stdio[3] as Writable;
    let treeExited = false;
    const exitedTree = () => {
      treeExited = true;
    };
    sentinel.once("end", exitedTree).once("close", exitedTree).once("error", exitedTree).resume();

    let settled = false;
    let aborting = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanupListeners = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onSignalAbort);
    };
    const destroyAll = () => {
      cliStdin.destroy();
      stdout.destroy();
      stderr.destroy();
      sentinel.destroy();
    };

    const abortRun = (error: Error) => {
      if (settled || aborting) return;
      aborting = true;
      cleanupListeners();
      const finishAbort = () => {
        destroyAll();
        if (!settled) {
          settled = true;
          reject(error);
        }
      };
      // Waits for the CLI to exit, not just the helper.
      void stopProcessGroup(child.pid, 1000, () => treeExited).then(finishAbort, finishAbort);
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

    stdout.on("data", (chunk: Buffer) => {
      if (settled || aborting) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maxBuffer) {
        abortRun(new Error("Command output exceeded maxBuffer."));
        return;
      }
      stdoutChunks.push(chunk);
    });
    stderr.on("data", (chunk: Buffer) => {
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
      destroyAll();
      reject(new Error("Command execution failed."));
    });
    child.once("close", (code, signalName) => {
      if (settled || aborting) return;
      settled = true;
      cleanupListeners();
      destroyAll();
      if (code === JOB_START_FAILED) {
        reject(new Error(LAUNCH_NOT_FOUND_ERROR));
      } else if (code === JOB_SETUP_FAILED) {
        reject(new Error("Could not create a Windows Job Object; the CLI process tree cannot be managed."));
      } else if (code === 0 && signalName === null) {
        resolve({ stdout: Buffer.concat(stdoutChunks).toString("utf8") });
      } else {
        reject(new Error("Command execution failed."));
      }
    });
  });
}
