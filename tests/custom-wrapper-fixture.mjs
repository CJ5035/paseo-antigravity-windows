import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";

// A stand-in wrapper with a required prefix, environment and the official CLI's
// three entry points. No network, real account, or version-check injection.
const [flag, profile, ...args] = process.argv.slice(2);
assert.equal(flag, "--profile");
assert.equal(profile, "custom");
assert.equal(process.env.WRAPPER_PROFILE, "custom");
assert.ok(
  JSON.stringify(args) === JSON.stringify(["--version"]) ||
  JSON.stringify(args) === JSON.stringify(["acp", "--disable-telemetry"]) ||
  JSON.stringify(args) === JSON.stringify(["-p", "/usage", "--output-format", "json"]),
  "unexpected wrapper command",
);
appendFileSync(process.env.WRAPPER_LOG, JSON.stringify({
  args,
  home: process.env.ANTIGRAVITY_HOME,
  session: process.env.WRAPPER_SESSION ?? null,
}) + "\n");
await import("./fixture.mjs");
