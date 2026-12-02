import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountKey, Usage } from "../server/usage.ts";

test("accountKey normalizes Windows USERPROFILE, case-insensitive env keys, and path casing", () => {
  assert.equal(
    accountKey({ UserProfile: "C:\\Users\\Alice" }, "win32"),
    accountKey({ USERPROFILE: "c:\\users\\alice" }, "win32"),
  );
  assert.notEqual(
    accountKey({ USERPROFILE: "C:\\Users\\Alice" }, "win32"),
    accountKey({ USERPROFILE: "C:\\Users\\Bob" }, "win32"),
  );
  assert.equal(
    accountKey({ HOME: "C:\\Users\\Alice" }, "win32"),
    accountKey({ USERPROFILE: "C:\\Users\\Alice" }, "win32"),
  );
  assert.equal(
    accountKey({ Antigravity_Home: "C:\\Custom\\Agy" }, "win32"),
    accountKey({ ANTIGRAVITY_HOME: "c:\\custom\\agy" }, "win32"),
  );
  assert.notEqual(
    accountKey({ HOME: "/tmp/global-home" }, "linux"),
    accountKey({ HOME: "/tmp/session-home" }, "linux"),
  );
});

test("usage runs through a .cmd wrapper", {
  skip: process.platform !== "win32" ? "Windows .cmd wrapper" : false,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agy-usage-cmd-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "quota.cjs");
  const quota = {
    status: "SUCCESS",
    command: { name: "usage", data: { groups: [{
      name: "Gemini models",
      buckets: [{ id: "5h", name: "5h", window: "5h", remaining_fraction: 0.75 }],
    }] } },
  };
  await writeFile(script, `console.log(JSON.stringify(${JSON.stringify(quota)}));`);
  const cmd = join(dir, "agy.cmd");
  await writeFile(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  const source = new Usage().registration();
  const [account] = await source.discover({
    kind: "global",
    launch: { command: cmd, args: ["acp"], env: {} },
  });
  const report = await source.fetch(account!.input);
  assert.equal(report.status, "available");
  if (report.status === "available") assert.equal(report.windows.length, 1);
});
