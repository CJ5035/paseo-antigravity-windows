// Runs in a child process WITHOUT tests/windows-helper.setup.ts so first use must
// prepare the Job Object helper itself (see Usage registration fetch).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Usage } from "../server/usage.ts";

const quota = {
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [{
        name: "Gemini models",
        buckets: [{ id: "5h", name: "5h", window: "5h", remaining_fraction: 0.75 }],
      }],
    },
  },
};

// A script file, not `-e`: fetch appends `-p /usage …` after the acp marker, and
// node would otherwise parse those flags itself instead of passing them through.
const dir = await mkdtemp(join(tmpdir(), "agy-first-use-"));
try {
  const script = join(dir, "quota.cjs");
  await writeFile(script, `console.log(JSON.stringify(${JSON.stringify(quota)}));`);
  const source = new Usage().registration();
  const [account] = await source.discover({
    kind: "global",
    launch: { command: process.execPath, args: [script, "acp"], env: {} },
  });
  if (!account) throw new Error("first-use usage discover returned no account");
  const report = await source.fetch(account.input);
  if (report.status !== "available")
    throw new Error(`first-use usage did not report available: ${JSON.stringify(report)}`);
} finally {
  await rm(dir, { recursive: true, force: true });
}
