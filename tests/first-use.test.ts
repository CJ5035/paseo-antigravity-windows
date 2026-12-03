import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

// The test suite normally preloads tests/windows-helper.setup.ts, which prepares
// the Job Object helper before any test body runs. These fixtures deliberately run
// WITHOUT that preload, proving a cold daemon's first status/inspect/usage call
// prepares the helper by itself instead of failing with "not prepared".
const dir = import.meta.dirname;
const root = join(dir, "..");

for (const fixture of ["first-use-exec.fixture.ts", "first-use-usage.fixture.ts"]) {
  test(`first use prepares the helper without the test preload: ${fixture}`, {
    skip: process.platform !== "win32" ? "Windows Job Object helper" : undefined,
    timeout: 120_000,
  }, () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", join(dir, fixture)],
      { cwd: root, encoding: "utf8", timeout: 110_000 },
    );
    assert.equal(
      result.status,
      0,
      `fixture failed (status ${result.status}, signal ${result.signal})\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  });
}
