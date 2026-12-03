// Runs in a child process WITHOUT tests/windows-helper.setup.ts so first use must
// prepare the Job Object helper itself (see execLaunch's Windows branch).
import { execLaunch } from "../server/platform.ts";

const result = await execLaunch(process.execPath, ["-e", "console.log('ok')"], {
  env: {},
  timeout: 15_000,
});
if (result.stdout.trim() !== "ok")
  throw new Error(`first-use exec returned unexpected stdout: ${JSON.stringify(result.stdout)}`);
