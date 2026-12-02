import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { AcpStream, AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { Watch, defaults, type Limits, type StallWatchConfig } from "./watch";
import { mergeEnv, prepareLaunch, type PreparedLaunch } from "./platform";
import { stopProcessGroup } from "./process-group";
import { ToolResultMapper } from "./tool-results";
import { LoadBoundary } from "./load-boundary";

export interface Context {
  cwd: string;
  env: Readonly<Record<string, string>>;
  sessionId?: string;
}
export interface OwnedTransport {
  stream: AcpStream;
  close(): Promise<void>;
  finished: Promise<void>;
  pid: number | undefined;
  watch: Watch;
  readonly usable: boolean;
}
const MAX_FRAME = 16 * 1024 * 1024;
function parse(line: string): AcpStreamMessage {
  if (
    line.startsWith("Open the following link to authenticate") ||
    line.startsWith("https://accounts.google.com/")
  )
    throw new Error(
      "Official CLI requires sign-in. Sign in with agy in a terminal on this host; the plugin does not collect authorization codes.",
    );
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    throw new Error(
      "Antigravity stdout returned non-ACP data. Check the CLI version and sign-in state.",
    );
  }
  if (!v || typeof v !== "object" || !("jsonrpc" in v) || v.jsonrpc !== "2.0")
    throw new Error("Invalid ACP message.");
  if (
    "method" in v &&
    v.method === "session/request_permission" &&
    "params" in v
  ) {
    const params = v.params as { toolCall?: Record<string, unknown> };
    if (params?.toolCall && params.toolCall.rawInput === undefined)
      params.toolCall.rawInput = null;
  }
  return v as AcpStreamMessage;
}

/** Own the official CLI and its process group. No credentials or raw stderr are logged. */
export function createTransport(
  launch: ProviderLaunch,
  context: Context,
  hint: (message: string) => void,
  limits: Limits = defaults,
  onFailure: (message: string) => void = () => {},
  onStall: (turnId: string) => void = () => {},
  stallConfig?: () => StallWatchConfig,
): OwnedTransport {
  for (const [key, value] of Object.entries(limits)) {
    if ((key === "quietDiag" || key === "stall") && value === undefined) continue;
    if (value === undefined || !Number.isFinite(value) || value <= 0)
      throw new Error("Watch time limits must be positive numbers.");
  }
  const watch = new Watch(limits, stallConfig);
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
        : "Could not launch the official agy CLI. Check the executable path configured in Paseo.";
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
      get usable() {
        return false;
      },
    };
  }
  const spawnedAt = Date.now();
  const child = spawn(prepared.command, prepared.args, {
    ...prepared.spawnOptions,
    cwd: context.cwd,
    env: mergedEnv,
    stdio: "pipe",
  });
  const toolResults = new ToolResultMapper();
  const loadBoundary = new LoadBoundary();
  let boundaryPending = false;
  let releaseBoundary: (() => void) | undefined;
  const yieldTurn = () => new Promise<void>((resolve) => {
    const timer = setTimeout(done, 0);
    function done() {
      clearTimeout(timer);
      releaseBoundary = undefined;
      resolve();
    }
    releaseBoundary = done;
  });
  let finish!: () => void;
  const finished = new Promise<void>((r) => {
    finish = r;
  });
  let controller: ReadableStreamDefaultController<AcpStreamMessage>;
  let closed = false,
    closing: Promise<void> | undefined,
    failure: string | undefined;
  let rejectPendingWrite: (() => void) | undefined;
  let groupClosing: Promise<string | undefined> | undefined;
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
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let exitInfo:
    | { code: number | null; signal: NodeJS.Signals | null }
    | undefined;
  let exited!: () => void;
  const exitObserved = new Promise<void>((resolve) => {
    exited = resolve;
  });
  let ending: Promise<void> | undefined;
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const recordFailure = (message: string) => {
    if (!failure) {
      failure = message;
      onFailure(message);
    }
  };
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      if (!closed) {
        closed = true;
        try {
          controller.close();
        } catch {
          /* consumer already cancelled */
        }
      }
      releaseBoundary?.();
      toolResults.clear();
      clearInterval(timer);
      clearTimeout(exitTimer);
      // A Web Streams abort/close queues behind an in-flight write. Release it
      // from this owned, out-of-band close path before waiting for process reap.
      rejectPendingWrite?.();
      child.stdin.destroy();
      watch.dispose();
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
      try {
        const error = await stopOwned();
        if (error) {
          recordFailure(error);
          hint(error);
        }
      } catch {
        /* cleanup errors must not prevent stream destruction */
      } finally {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }
    })().finally(finish));
  const fail = (message: string) => {
    if (closed) return;
    recordFailure(message);
    closed = true;
    controller.error(new Error(message));
    void close().catch(() => {});
  };
  const deliver = (frame: AcpStreamMessage) => {
    watch.observe("in", frame, Date.now());
    controller.enqueue(toolResults.map(frame));
  };
  // agy >=1.5.15 finishes history before the load response. Preserve wire order;
  // a live session need not become quiet after that boundary.
  const consume = () => {
    let pos: number;
    while ((pos = buffer.indexOf("\n")) >= 0) {
      if (pos > MAX_FRAME) throw new Error("Antigravity message exceeded the maximum frame size.");
      const line = buffer.slice(0, pos).trim();
      buffer = buffer.slice(pos + 1);
      if (line) deliver(parse(line));
    }
    if (buffer.length > MAX_FRAME)
      throw new Error("Antigravity message exceeded the maximum frame size.");
  };
  const endOutput = (): Promise<void> =>
    (ending ??= (async () => {
      if (closed) return;
      try {
        buffer += decoder.end();
        consume();
        if (buffer.trim()) deliver(parse(buffer.trim()));
        buffer = "";
        // stdout EOF can precede Node's exit event. Briefly wait for metadata without
        // delaying delivery of already parsed final replies or inventing a failure code.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            exitObserved,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 100);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        if (closed) return;
        const detail = exitInfo?.signal
          ? ` (signal ${exitInfo.signal})`
          : typeof exitInfo?.code === "number"
            ? ` (exit code ${exitInfo.code})`
            : "";
        recordFailure(
          `Antigravity CLI closed output or exited${detail}. Refresh the session to continue; the message was not resent.`,
        );
        // close() preserves queued replies; error() would discard them.
        void close().catch(() => {});
      } catch (e) {
        fail(e instanceof Error ? e.message : "ACP trailing frame error.");
      }
    })());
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
      void stopOwned()
        .then((error) => {
          if (error) {
            recordFailure(error);
            hint(error);
            void close().catch(() => {});
          }
        })
        .catch(() => {});
    }, 1000);
    exitTimer.unref();
  };
  const interval = Math.max(
    10,
    Math.min(500, limits.startup, limits.cancel, limits.quietDiag ?? 120_000,
      limits.stall ?? defaults.stall!),
  );
  let lastTick = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    if (now - lastTick > interval + 5000 || now < lastTick)
      watch.resume(now, lastTick);
    lastTick = now;
    const result = watch.check(now);
    if (result.failure) fail(result.failure);
    else if (result.stall && !closed && !failure && !ending) onStall(result.stall);
  }, interval);
  timer.unref();
  const source = new ReadableStream<AcpStreamMessage>({
    start(c) {
      controller = c;
    },
    cancel() {
      return close();
    },
  });
  const reader = source.getReader();
  const stream: AcpStream = {
    readable: new ReadableStream<AcpStreamMessage>({
      async pull(c) {
        if (boundaryPending) {
          boundaryPending = false;
          // Fixed SDK 0.17.3 drains notifications via setTimeout(0) after load.
          // First yield lets its continuation register that timer; the second
          // lets it finish before live frames enter the RPC reader. Never wait
          // for upstream silence. Close interrupts either scheduling turn.
          await yieldTurn();
          if (!closed) await yieldTurn();
        }
        // Drain already-decoded frames before resuming the pipe. Resuming on
        // every read lets each consumed frame admit another whole pipe chunk,
        // so a slow consumer can otherwise accumulate the producer's output.
        if (
          !closed &&
          controller.desiredSize !== null &&
          controller.desiredSize > 0
        ) {
          child.stdout.resume();
          if (process.platform === "win32" && drainDeferred) {
            drainDeferred = false;
            drainThenClose();
          }
        }
        try {
          const next = await reader.read();
          if (next.done) {
            loadBoundary.clear();
            c.close();
          }
          else {
            const mapped = loadBoundary.incoming(next.value);
            boundaryPending = mapped.boundary;
            c.enqueue(mapped.frame);
          }
        } catch (e) {
          c.error(e);
        }
      },
      cancel(reason) {
        loadBoundary.clear();
        return reader.cancel(reason);
      },
    }),
    writable: new WritableStream<AcpStreamMessage>({
      write(frame) {
        if (closed) throw new Error(failure ?? "Antigravity connection is closed.");
        loadBoundary.outgoing(frame);
        watch.observe("out", frame, Date.now());
        const seq = watch.activity.writeStart("method" in frame ? frame.method : undefined, Date.now());
        const cancelWritten = "method" in frame && frame.method === "session/cancel" &&
          "params" in frame && frame.params && typeof frame.params === "object" &&
          "sessionId" in frame.params && typeof frame.params.sessionId === "string"
          ? watch.beginCancelWrite(frame.params.sessionId) : undefined;
        return new Promise<void>((resolve, reject) => {
          let settled = false;
          const complete = (error?: Error | null) => {
            if (settled) return;
            settled = true;
            rejectPendingWrite = undefined;
            watch.activity.writeEnd(seq, !error, Date.now());
            // A successful local write is not a CLI acknowledgement, but prevents
            // a premature SDK request.completed from hiding a blocked write queue.
            if (!error && !closed) cancelWritten?.();
            if (error) reject(new Error(failure ?? "Antigravity connection is closed."));
            else resolve();
          };
          rejectPendingWrite = () => complete(new Error("closed"));
          try {
            child.stdin.write(JSON.stringify(frame) + "\n", error => {
              if (settled) return;
              if (error && !closed) {
                recordFailure("Antigravity stdin pipe closed.");
                drainThenClose();
              }
              complete(error);
            });
          } catch {
            recordFailure("Failed to write to Antigravity stdin pipe.");
            drainThenClose();
            complete(new Error("write failed"));
          }
        });
      },
      close,
      abort: close,
    }),
  };
  child.once("error", () =>
    fail("Failed to start official agy; check Paseo's executable path."),
  );
  child.stdin.on("error", () => {
    if (!closed) {
      recordFailure("Antigravity stdin pipe closed.");
      drainThenClose();
    }
  });
  child.stdout.on("error", () => fail("Failed to read from Antigravity stdout pipe."));
  child.stderr.resume();
  child.stdout.on("data", (chunk: Buffer) => {
    if (closed) return;
    try {
      buffer += decoder.write(chunk);
      consume();
      if (controller.desiredSize !== null && controller.desiredSize <= 0)
        child.stdout.pause();
    } catch (e) {
      fail(e instanceof Error ? e.message : "ACP protocol error.");
    }
  });
  child.stdout.once("end", endOutput);
  child.once("exit", (code, signal) => {
    exitedAt = Date.now();
    exitInfo = { code, signal };
    exited();
    if (child.stdout.readableEnded) void endOutput();
    else drainThenClose();
  });
  return {
    stream,
    close,
    finished,
    pid: child.pid,
    watch,
    get usable() { return !closed && !failure && !ending && !exitInfo; },
  };
}
