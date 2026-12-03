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
import { createTransport } from "../server/transport.ts";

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
  assert.equal(getEnv({ PATH: undefined, Path: "C:\\bin" }, "PATH", "win32"), "C:\\bin");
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
    (err: NodeJS.ErrnoException) => err.code === "ENOENT" && /launch/i.test(err.message),
  );

  // Missing path-qualified .cmd throws coded ENOENT (never invokes cmd.exe)
  assert.throws(
    () => prepareLaunch("C:\\missing\\agy.cmd", [], {}, { platform: "win32", isFile, hostEnv }),
    (err: NodeJS.ErrnoException) => err.code === "ENOENT" && /launch/i.test(err.message),
  );

  // Control characters and quotes in batch path rejected
  assert.throws(
    () => prepareLaunch("C:\\npm\\agy.cmd", ["ok\nbad"], {}, { platform: "win32", isFile, hostEnv }),
    /control characters/i,
  );
  assert.throws(
    () => prepareLaunch("C:\\npm\\agy.cmd", ["ok\0bad"], {}, { platform: "win32", isFile, hostEnv }),
    /control characters/i,
  );
  assert.throws(
    () => prepareLaunch('C:\\npm\\a"b.cmd', [], {}, { platform: "win32", isFile: () => true, hostEnv }),
    /control characters/i,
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

test("execLaunch decodes split UTF-8 stdout and rejects on abort, ENOENT, and maxBuffer", async () => {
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

  // Detached stderr-only orphan child: the Job Object kills the orphan whether the
  // call resolves (the CLI exits before the timeout fires) or rejects on timeout —
  // either outcome is correct, so just let the call settle.
  const dir = mkdtempSync(join(tmpdir(), "agy-stderr-"));
  const pidFile = join(dir, "pid");
  let orphanPid: number | undefined;
  try {
    await execLaunch(
      process.execPath,
      [
        "-e",
        `const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore','ignore','inherit'],detached:true,windowsHide:true});require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));process.exit(0);`,
      ],
      { env: {}, timeout: 1200, maxBuffer: 8192 },
    ).catch(() => {});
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
    await tr.close();
    let childAlive = true;
    try { process.kill(childPid, 0); } catch { childAlive = false; }
    assert.equal(childAlive, false);
  } finally {
    try {
      await tr.close();
    } finally {
      if (childPid !== undefined) {
        try { process.kill(childPid, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  }

  // Decoy agy.cmd in untrusted cwd must NEVER be executed when bare command is missing from PATH
  writeFileSync(join(dir, "decoy-agy.cmd"), "@echo off\r\necho HIJACKED\r\n");
  const missing = createTransport(
    { command: "decoy-agy", args: [], env: { PATH: "" } },
    { cwd: dir, env: {} },
    () => {},
  );
  try {
    await assert.rejects(missing.stream.readable.getReader().read(), /launch/i);
  } finally {
    await missing.close();
    await missing.finished;
  }
});
