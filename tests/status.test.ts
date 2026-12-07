import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { provider } from "../server/provider.ts";
import { cliVersion } from "../server/cli-version.ts";
import { WindowsHelperError } from "../server/windows-job.ts";
const fixture = fileURLToPath(new URL("./fixture.mjs", import.meta.url));
const launch = (scenario = "") => ({
  command: process.execPath,
  args: [fixture, "acp"],
  env: { SCENARIO: scenario, SSH_TTY: "fixture" },
});
test("status validates ACP handshake, not just executable version", async () => {
  const p = provider();
  const good = await p.status!({ launch: launch() });
  assert.equal(good.available, true);
  assert.match(good.diagnostic!, /SSH_TTY/);
  assert.equal(
    (await p.status!({ launch: launch("init-error") })).available,
    false,
  );
});
test("status retains safe login diagnostic without printing authorization URL", async () => {
  const result = await provider().status!({ launch: launch("login-required") });
  assert.equal(result.available, false);
  assert.match(result.diagnostic!, /sign-in|Sign in/i);
  assert.doesNotMatch(
    result.diagnostic!,
    /accounts\.google|fixture-do-not-show/,
  );
});
test("status uses one cold-start budget for version and handshake", async () => {
  const result = await provider({
    statusTimeoutMs: process.platform === "win32" ? 2000 : 1000,
  }).status!({
    launch: launch("slow-init"),
  });
  assert.equal(result.available, true);
});
test("status timeout remains bounded and reports the failed phase", async () => {
  const at = Date.now();
  const result = await provider({
    statusTimeoutMs: process.platform === "win32" ? 500 : 150,
  }).status!({
    launch: launch("init-hang"),
  });
  assert.equal(result.available, false);
  assert.match(result.diagnostic!, /ACP|initialize/);
  assert.ok(Date.now() - at < 2000);
});
test("installation inspect preserves custom prefix without acp", async () => {
  const p = provider();
  const result = await p.installation!.inspect!({
    launch: { ...launch(), args: [fixture], resolved: true },
    signal: new AbortController().signal,
  });
  assert.equal(result.status, "installed");
  if (result.status === "installed") assert.equal(result.version, "1.5.15");
});
test("installation failure and cancellation have safe diagnostics", async () => {
  const inspect = provider().installation!.inspect!;
  const target = {
    command: process.execPath,
    args: ["-e", 'console.error("PRIVATE_SENTINEL");process.exit(2)', "--", "acp"],
    env: {},
    resolved: true,
  };
  await assert.rejects(inspect({launch: target, signal: new AbortController().signal}),
    (e: Error) => !e.message.includes("PRIVATE_SENTINEL") && e.cause === undefined);
  const abort = new AbortController(); abort.abort(new Error("PRIVATE_SENTINEL"));
  await assert.rejects(inspect({launch: target, signal: abort.signal}),
    (e: Error) => e.name === "AbortError" && !e.message.includes("PRIVATE_SENTINEL") && e.cause === undefined);
});
for (const [text, version] of [["v1.5.16","1.5.16"],["agy v1.5.16 (build)","1.5.16"],
  ["1.5.15","1.5.15"],["1.5.16.2",undefined],["word1.5.16",undefined],["unknown",undefined]])
  test(`shared version parsing: ${text}`, () => assert.equal(cliVersion(text!), version));
test("status surfaces sanitized WindowsHelperError instead of generic ACP fallback", async () => {
  const message =
    "Failed to prepare Windows process cleanup (Job Object helper compile failed, exit 1).";
  const result = await provider({
    prepareHelper: async () => {
      throw new WindowsHelperError(message);
    },
  }).status!({ launch: launch() });
  assert.equal(result.available, false);
  assert.match(result.diagnostic!, /Job Object helper compile failed, exit 1/);
  assert.match(result.diagnostic!, /SSH_TTY/);
  assert.doesNotMatch(result.diagnostic!, /ACP handshake failed/);
});
test("status still hides raw non-WindowsHelperError from helper preparation", async () => {
  const result = await provider({
    prepareHelper: async () => {
      throw new Error("C:\\Users\\secret\\raw-error-do-not-show");
    },
  }).status!({ launch: launch() });
  assert.equal(result.available, false);
  assert.match(result.diagnostic!, /ACP handshake failed/);
  assert.doesNotMatch(result.diagnostic!, /raw-error-do-not-show/);
});
