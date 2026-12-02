import test from "node:test";
import assert from "node:assert/strict";
import {
  getCatalogCacheKey,
  isAgyCommandName,
} from "../server/catalog-cache-key.ts";

test("catalog sharing is limited to direct official commands", () => {
  for (const name of ["agy", "AGY.EXE", "agy.exe"])
    assert.equal(isAgyCommandName(name), true, name);
  for (const name of ["agy.cmd", "agy.bat", "AGY.CMD", "not-agy.exe", "agy.exe.bak"])
    assert.equal(isAgyCommandName(name), false, name);
});

test("getCatalogCacheKey rejects cmd and bat wrappers", async () => {
  const base = process.platform === "win32" ? "C:\\tools" : "/opt/bin";
  for (const name of ["agy.cmd", "agy.bat"]) {
    const launch = { command: `${base}/${name}`, args: ["acp"], env: {} };
    assert.equal(await getCatalogCacheKey({ scope: "global", launch }), undefined);
  }
});

test("catalog identity accepts the Windows agy.exe launch shape", {
  skip: process.platform !== "win32" ? "Windows path shape" : false,
}, async () => {
  const launch = {
    command: "C:\\tools\\agy.exe",
    args: ["acp", "--disable-telemetry"],
    env: { USERPROFILE: "C:\\Users\\Alice", PATH: "C:\\Windows\\System32" },
  };
  const key = await getCatalogCacheKey({ scope: "global", launch });
  assert.match(key!, /^v1:[a-f0-9]{64}$/);
  assert.equal(
    key,
    await getCatalogCacheKey({
      scope: "workspace",
      cwd: "C:\\workspace\\a",
      launch,
    }),
  );
});
