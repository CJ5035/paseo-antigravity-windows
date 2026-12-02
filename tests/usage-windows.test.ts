import test from "node:test";
import assert from "node:assert/strict";
import { accountKey } from "../server/usage.ts";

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
