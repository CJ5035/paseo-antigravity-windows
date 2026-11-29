import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import {
  stopGroup,
  stopProcessGroup,
  stopWindowsTree,
  findWindowsDescendants,
  parseWindowsCreationDate,
  type WindowsProcessInfo,
  type WindowsTreeOps,
} from "../server/process-group.ts";
const err = (code: string) => Object.assign(new Error(code), { code });

for (const jump of [-60_000, 60_000]) {
  test(`owned process cleanup ignores wall-clock jump ${jump}`, {
    skip: process.platform === "win32"
      ? "POSIX process-group path; Windows cleanup spawns taskkill/CIM"
      : false,
  }, async t => {
    let clockReads = 0, ticks = 0, probes = 0;
    const signals: Array<NodeJS.Signals | number | undefined> = [];
    t.mock.method(Date, "now", () => 100_000 + (clockReads++ ? jump : 0));
    t.mock.method(performance, "now", () => ticks++ * 20);
    t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
      assert.equal(pid, -12345);
      signals.push(signal);
      // Bound the pre-fix rollback case; no real process receives a signal.
      if (signal === 0 && ++probes > 10) throw err("EIO");
      return true;
    });
    assert.equal(await stopProcessGroup(12345, 60), undefined);
    assert.deepEqual(signals, ["SIGTERM", 0, 0, "SIGKILL"]);
  });
}
test("ESRCH after EPERM retry is success, never signals a vanished group again", async () => {
  let calls = 0,
    now = 0;
  const result = await stopGroup({
    signal() {
      calls++;
      throw err(calls === 1 ? "EPERM" : "ESRCH");
    },
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
  });
  assert.equal(result, undefined);
  assert.equal(calls, 2);
});
test("persistent EPERM is bounded, tries force-stop and reports failure", async () => {
  const calls: Array<string | number> = [];
  let now = 0;
  const result = await stopGroup({
    signal(s) {
      calls.push(s);
      throw err("EPERM");
    },
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
  });
  assert.ok(result);
  assert.ok(calls.includes("SIGKILL"));
  assert.ok(now < 1500);
});
test("graceful failure still attempts SIGKILL; successful termination stops probing", async () => {
  const calls: Array<string | number> = [];
  let now = 0;
  const result = await stopGroup(
    {
      signal(s) {
        calls.push(s);
        if (s === "SIGTERM") throw err("EIO");
        if (s === "SIGKILL") throw err("ESRCH");
      },
      sleep: async (ms) => {
        now += ms;
      },
      now: () => now,
    },
    100,
  );
  assert.equal(result, undefined);
  assert.ok(calls.includes("SIGKILL"));
});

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
    wallNow: () => now,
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
  assert.match((await stopWindowsTree(c.ops, 40)) ?? "", /Could not confirm/);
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
  assert.match((await stopWindowsTree(stillLive.ops, 40)) ?? "", /Could not confirm/);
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
  assert.match((await stopWindowsTree(deniedSurvivor.ops, 0)) ?? "", /signal denied by OS/);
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

test("stopProcessGroup(undefined) resolves immediately with undefined", async () => {
  assert.equal(await stopProcessGroup(undefined), undefined);
});

function isLivePid(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function readFirstLine(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const onData = (chunk: Buffer | string) => {
      buf += chunk.toString();
      const idx = buf.indexOf("\n");
      if (idx !== -1) {
        cleanup();
        resolve(buf.slice(0, idx).trim());
      }
    };
    const onEnd = () => {
      cleanup();
      reject(new Error(`Stream ended before newline (got: ${JSON.stringify(buf)})`));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
    };
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
  });
}

test(
  "stopProcessGroup on win32 kills live child+grandchild tree via Phase 2 taskkill",
  { skip: process.platform !== "win32" },
  async () => {
    const spawnedAt = Date.now();
    const childScript = [
      'const { spawn } = require("node:child_process");',
      'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"], windowsHide: true });',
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

      const result = await stopProcessGroup(child.pid, 50, {
        spawnedAt,
        rootExited: () => exited,
        rootExitedAt: () => exitedAt,
        hasOpenPipes: () => pipeOpen,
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

test(
  "stopProcessGroup on win32 sweeps detached orphan grandchild via Phase 3 PowerShell CIM + taskkill",
  { skip: process.platform !== "win32" },
  async () => {
    const spawnedAt = Date.now();
    const childScript = [
      'const { spawn } = require("node:child_process");',
      'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });',
      'gc.unref();',
      'process.stdout.write(String(gc.pid) + "\\n", () => process.exit(0));',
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
      const exitPromise = new Promise<void>((resolve) => {
        child.once("exit", () => {
          exited = true;
          exitedAt = Date.now();
          resolve();
        });
      });
      child.stdout.once("close", () => {
        pipeOpen = false;
      });
      grandchildPid = Number(await readFirstLine(child.stdout));
      child.stdout.resume();
      await exitPromise;

      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
      assert.ok(isLivePid(grandchildPid), "detached grandchild should still be alive after root exit");
      assert.equal(pipeOpen, true, "inherited pipe should remain open while grandchild lives");

      const result = await stopProcessGroup(child.pid, 0, {
        spawnedAt,
        rootExited: () => exited,
        rootExitedAt: () => exitedAt,
        hasOpenPipes: () => pipeOpen,
        budgetMs: 10_000,
      });
      assert.equal(result, undefined);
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
