import test from "node:test";
import assert from "node:assert/strict";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { Watch } from "../server/watch.ts";

function harness() {
  const w = new Watch({startup: 10_000, cancel: 50, stall: 150});
  const frame = (direction: "in" | "out", message: object, at: number) =>
    w.observe(direction, {jsonrpc: "2.0", ...message} as AcpStreamMessage, at);
  const ask = (id: string | number, at: number, extra: object = {}) =>
    frame("in", {id, method: "elicitation/create", params: {
      sessionId: "s", mode: "form", message: "PRIVATE_QUESTION",
      requestedSchema: {type: "object", properties: {q: {type: "string"}}}, ...extra,
    }}, at);
  w.startTurn("turn", 0);
  frame("out", {id: 1, method: "session/prompt", params: {sessionId: "s"}}, 0);
  return {w, frame, ask};
}

for (const result of [
  {action: "accept", content: {q: "PRIVATE_ANSWER"}},
  {action: "decline"},
  {action: "cancel"},
]) test(`form ${result.action} starts a fresh silence window after an unbounded user wait`, () => {
  const {w, frame, ask} = harness();
  ask(0, 140); // Numeric zero is a valid JSON-RPC request ID.
  assert.deepEqual(w.check(1_000_000), {});
  frame("out", {id: 0, result}, 1_000_001);
  assert.deepEqual(w.check(1_000_150), {});
  assert.deepEqual(w.check(1_000_151), {stall: "turn"});
});

test("JSON-RPC error replies release unsupported forms (including older SDKs)", () => {
  const {w, frame, ask} = harness();
  ask("form", 10);
  assert.deepEqual(w.check(1000), {});
  frame("out", {id: "form", error: {code: -32601, message: "Method not found"}}, 1001);
  assert.deepEqual(w.check(1150), {});
  assert.deepEqual(w.check(1151), {stall: "turn"});
});

test("mixed concurrent approvals/forms release by wire ID, not toolCallId or response direction", () => {
  const {w, frame, ask} = harness();
  ask("a", 10, {toolCallId: "same-tool"});
  ask("b", 11, {toolCallId: "same-tool"});
  frame("in", {id: "permission", method: "session/request_permission", params: {sessionId: "s"}}, 12);
  frame("out", {id: "b", result: {action: "accept", content: {q: "B"}}}, 20);
  frame("in", {id: "a", result: {}}, 21); // Not a client answer.
  frame("out", {id: "unrelated", result: {}}, 22);
  assert.deepEqual(w.check(1000), {});
  frame("out", {id: "permission", result: {outcome: {outcome: "cancelled"}}}, 1001);
  assert.deepEqual(w.check(2000), {});
  frame("out", {id: "a", result: {action: "decline"}}, 2001);
  assert.deepEqual(w.check(2150), {});
  assert.deepEqual(w.check(2151), {stall: "turn"});
});

test("pending form survives prompt/turn completion and blocks continuation until answered", () => {
  const {w, frame, ask} = harness();
  ask("form", 10);
  frame("in", {id: 1, result: {stopReason: "end_turn"}}, 20);
  w.endTurn("turn");
  assert.equal(w.canContinue(), false);
  const stop = w.requestStop(21);
  assert.notEqual(stop, undefined, "a form alone must admit Stop");
  w.settleStop(stop!, true);
  frame("out", {id: "form", result: {action: "cancel"}}, 22);
  assert.equal(w.canContinue(), true);
  assert.equal(w.requestStop(23), undefined);
});

for (const extra of [
  {mode: "url"},
  {requestedSchema: {type: "object", properties: {q: {type: "number"}}}},
  {sessionId: "other"},
]) test(`SDK-declined session-scoped elicitation is protected only until its reply: ${JSON.stringify(extra)}`, () => {
  const {w, frame, ask} = harness();
  ask("unsupported", 10, extra);
  assert.deepEqual(w.check(1000), {});
  frame("out", {id: "unsupported", result: {action: "decline"}}, 1001);
  assert.deepEqual(w.check(1150), {});
  assert.deepEqual(w.check(1151), {stall: "turn"});
});

test("request-scoped forms and notifications cannot leave session guards", () => {
  const {w, frame, ask} = harness();
  ask("request-only", 10, {sessionId: undefined});
  frame("in", {method: "elicitation/create", params: {sessionId: "s", mode: "form"}}, 11);
  assert.deepEqual(w.check(150), {stall: "turn"});
});

test("form payloads do not manufacture tool/background work or progress", () => {
  const {w, frame, ask} = harness();
  ask("form", 10, {toolCall: {toolCallId: "fake", name: "run_command", rawInput: {IsDaemon: true}}});
  assert.deepEqual(w.turnProgress("turn"), {resumed: false, progress: false});
  frame("out", {id: "form", result: {action: "accept", content: {q: "yes"}}}, 20);
  assert.deepEqual(w.check(170), {stall: "turn"}, "a form is not a tool permission");
});

test("form diagnostics count pending input without leaking question, schema or answer", t => {
  const log = t.mock.method(console, "log", () => {});
  const {w, frame, ask} = harness();
  ask("PRIVATE_ID", 10);
  assert.deepEqual(w.check(200_000), {});
  const quiet = log.mock.calls.find(call => call.arguments[0] === "[antigravity:quiet]");
  assert.ok(quiet);
  const diagnostic = JSON.parse(quiet.arguments[1] as string);
  assert.equal(diagnostic.approvals, 1);
  assert.equal(diagnostic.approvalEvents, 1);
  frame("out", {id: "PRIVATE_ID", result: {action: "accept", content: {q: "PRIVATE_ANSWER"}}}, 200_001);
  assert.ok(!JSON.stringify(log.mock.calls.map(call => call.arguments)).includes("PRIVATE_"));
});
