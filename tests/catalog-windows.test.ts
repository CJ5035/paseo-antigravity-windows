import test from "node:test";
import assert from "node:assert/strict";
import {
  getCatalogCacheKey,
  isAgyCommandName,
} from "../server/catalog-cache-key.ts";

test("official agy command names include Windows launch shapes", () => {
  for (const name of ["agy", "AGY.EXE", "agy.cmd", "agy.bat"])
    assert.equal(isAgyCommandName(name), true, name);
  for (const name of ["agy.bin", "not-agy.exe", "agy.exe.bak"])
    assert.equal(isAgyCommandName(name), false, name);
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
