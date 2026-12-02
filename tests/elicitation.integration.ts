import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";

// Run via pnpm test:questions or test:current to inject the pinned modern SDK.
import { provider } from "../server/provider.ts";

const fixture = String.raw`
const {createInterface} = require('node:readline');
const {appendFileSync} = require('node:fs');
const requests = JSON.parse(process.env.REQUESTS);
const send = m => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\n');
const update = update => send({method:'session/update',params:{sessionId:'native',update}});
appendFileSync(process.env.WIRE_FILE, JSON.stringify({fixturePid:process.pid})+'\n');
let prompt, capabilities, canceled = false, round = 0;
const replies = new Set();
createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line), reply = result => send({id:m.id,result});
  appendFileSync(process.env.WIRE_FILE, JSON.stringify({...m,receivedAt:Date.now()})+'\n');
  if (m.method === 'initialize') {
    capabilities = m.params.clientCapabilities;
    reply({protocolVersion:1,agentCapabilities:{loadSession:true}});
  }
  if (m.method === 'session/new') {
    reply({sessionId:'native',modes:{currentModeId:'default',availableModes:[{id:'default',name:'Default'}]}});
    update({sessionUpdate:'available_commands_update',availableCommands:[]});
  }
  if (m.method === 'session/set_mode') reply({});
  if (m.method === 'session/prompt') {
    prompt = m.id;
    canceled = false; replies.clear(); round++;
    if (!capabilities?.elicitation?.form) throw Error('SDK did not advertise form elicitation');
    const text = m.params.prompt[0].text;
    if (text === 'silent') return;
    if (text.startsWith('[System Auto-Recovery]')) {
      update({sessionUpdate:'agent_message_chunk',messageId:'recovery-'+round,content:{type:'text',text:'Recovered'}});
      reply({stopReason:'end_turn'}); prompt = undefined; return;
    }
    // Deliberately omit tool rows: otherwise their foreground-work guard hides
    // the missing elicitation guard we are testing.
    requests.forEach((request, i) => send({id:'ask-'+i,method:'elicitation/create',params:request}));
  }
  if (!m.method && typeof m.id === 'string' && m.id.startsWith('ask-')) {
    replies.add(m.id);
    update({sessionUpdate:'agent_message_chunk',messageId:round+':'+m.id,content:{type:'text',text:JSON.stringify(m.result)}});
    if (replies.size === requests.length && !process.env.HOLD_AFTER_ANSWER && prompt !== undefined) {
      send({id:prompt,result:{stopReason:canceled?'cancelled':'end_turn'}});
      prompt = undefined;
    }
  }
  if (m.method === 'session/cancel') {
    canceled = true;
    if (prompt !== undefined) {
      send({id:prompt,result:{stopReason:'cancelled'}});
      prompt = undefined;
    }
  }
  if (m.method === 'session/close') reply({});
});`;

const single = {
  type: "object", properties: {
    q: {type: "string", title: "Pick a color", oneOf: [{const: "1", title: "Red"}, {const: "2", title: "Blue"}]},
    q_other: {type: "string", description: "Optional custom color"},
  },
};
const multi = {type: "object", properties: {q: {type: "array", title: "Pick platforms", items: {type: "string", enum: ["Web", "Desktop"]}}}};
const free = {type: "object", properties: {q: {type: "string", title: "Your answer"}}, required: ["q"]};
const request = (schema: object) => ({sessionId: "native", mode: "form", message: "Fixture question", requestedSchema: schema});

async function setup(t: TestContext, requests: object[], fullAccess = false, holdAfterAnswer = false) {
  const directory = await mkdtemp(join(tmpdir(), "agy-question-"));
  let close = async () => {};
  t.after(async () => {
    try { await close(); } finally { await rm(directory, {recursive: true, force: true}); }
  });
  const wireFile = join(directory, "wire.jsonl");
  const c = await provider({
    checkVersion: async () => "1.5.18",
    limits: {startup: 5000, cancel: 1000, stall: 150},
    recovery: {enabled: true, maxContinuations: 1, backoffBaseMs: 10},
    closeTimeoutMs: 500,
  }).connect({versions: [1], capabilities: ["prompt.message", "permission", "session.configure"],
    launch: {command: process.execPath, args: ["-e", fixture], env: {
      REQUESTS: JSON.stringify(requests), WIRE_FILE: wireFile,
      ...(holdAfterAnswer ? {HOLD_AFTER_ANSWER: "1"} : {}),
    }},
  });
  close = () => c.close();
  const events: ProviderEvent[] = [];
  c.onEvent(e => events.push(e));
  async function wait(predicate: (e: ProviderEvent) => boolean, from = 0) {
    for (let i = 0; i < 400; i++) {
      const e = events.slice(from).find(predicate);
      if (e) return e;
      await sleep(10);
    }
    throw Error("Missing event: " + JSON.stringify(events.slice(from)));
  }
  const wire = async () => (await readFile(wireFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const reply = async (id: string, from = 0) => {
    for (let i = 0; i < 200; i++) {
      const found = (await wire()).slice(from).find(m => m.id === id && !m.method);
      if (found) return found;
      await sleep(10);
    }
    throw Error(`Missing wire reply: ${id}`);
  };
  const open = async () => {
    const from = events.length;
    await c.send({type: "session.open", sessionId: "s", requestId: "open", history: "skip",
      config: {cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false,
        ...(fullAccess ? {mode: "full-access"} : {})}});
    await wait(e => e.type === "session.ready", from);
    return from;
  };
  const prompt = async (text = "Ask fixture questions") => {
    const from = events.length;
    await c.send({type: "session.prompt", sessionId: "s", prompt: {clientMessageId: crypto.randomUUID(), delivery: "auto",
      input: {type: "message", content: [{type: "text", text}]}}});
    return from;
  };
  await open();
  await prompt();
  const question = async (from = 0) => {
    const e = await wait(e => e.type === "session.permission", from);
    assert.ok(e.type === "session.permission");
    assert.equal(e.request.kind, "question");
    const questions = e.request.input?.questions as {header: string; options?: {label: string}[]; multiSelect?: boolean}[];
    assert.ok(Array.isArray(questions) && questions.length > 0);
    return {id: e.request.id, questions, event: e};
  };
  const answer = async (id: string, header: string, text: string) => c.send({type: "session.permission", sessionId: "s", permissionId: id,
    response: {behavior: "allow", updatedInput: {answers: {[header]: text}}}});
  return {c, events, wait, wire, reply, question, answer, open, prompt};
}

for (const fullAccess of [false, true]) for (const [name, schema, answerText, content] of [
  ["single", single, "Blue", {q: "2"}],
  ["multi", multi, "Web, Desktop", {q: ["Web", "Desktop"]}],
  ["text", free, "A custom answer", {q: "A custom answer"}],
  ["other", single, "Purple", {q_other: "Purple"}],
] as const) test(`SDK 0.18.2 ${name} card waits past recovery threshold (fullAccess=${fullAccess})`, {timeout: 8000}, async t => {
  const h = await setup(t, [request(schema)], fullAccess);
  const q = await h.question();
  if (name === "multi") assert.equal(q.questions[0].multiSelect, true);
  if (name === "single") assert.deepEqual(q.questions[0].options?.map(o => o.label), ["Red", "Blue"]);
  await sleep(450);
  assert.ok(!h.events.some(e => e.type === "session.notice" || e.type === "session.runtime_failed" ||
    (e.type === "session.turn" && e.state !== "started")), "waiting for user must not trigger recovery or complete the turn");
  const before = await h.wire();
  assert.equal(before.filter(m => m.method === "session/prompt").length, 1);
  assert.equal(before.filter(m => m.method === "session/cancel").length, 0);
  assert.equal(before.filter(m => m.id === "ask-0" && !m.method).length, 0, "Full access must not auto-answer");
  assert.deepEqual(before.find(m => m.method === "initialize").params.clientCapabilities.elicitation, {form: {}});
  await h.answer(q.id, q.questions[0].header, answerText);
  await h.wait(e => e.type === "session.permission_resolved" && e.permissionId === q.id);
  assert.deepEqual((await h.reply("ask-0")).result, {action: "accept", content});
  await h.wait(e => e.type === "session.turn" && e.state === "completed");
});

for (const action of ["deny", "invalid", "interrupt", "close"] as const)
  test(`SDK 0.18.2 ${action} settles a pending form without automatic continuation`, {timeout: 8000}, async t => {
    const h = await setup(t, [request(action === "invalid" ? free : single)], true, action === "interrupt");
    const q = await h.question();
    if (action === "deny") await h.c.send({type: "session.permission", sessionId: "s", permissionId: q.id, response: {behavior: "deny"}});
    if (action === "invalid") await h.c.send({type: "session.permission", sessionId: "s", permissionId: q.id,
      response: {behavior: "allow", updatedInput: {answers: {[q.questions[0].header]: 42}}}});
    if (action === "interrupt") await h.c.send({type: "session.interrupt", sessionId: "s", requestId: "stop"});
    if (action === "close") await h.c.send({type: "session.close", sessionId: "s", requestId: "close"});
    const result = (await h.reply("ask-0")).result;
    assert.equal(result.action, action === "interrupt" || action === "close" ? "cancel" : "decline");
    // closeSession cancels on the wire; session.closed, not individual resolved
    // events, is the host cleanup boundary in SDK 0.18.2.
    if (action === "close") await h.wait(e => e.type === "session.closed");
    else {
      await h.wait(e => e.type === "session.permission_resolved" && e.permissionId === q.id);
      await h.wait(e => e.type === "session.turn" && e.state === (action === "interrupt" ? "canceled" : "completed"));
    }
    await sleep(action === "interrupt" ? 1100 : 300); // Exceed the 1000ms cancel deadline.
    assert.ok(!h.events.some(e => e.type === "session.runtime_failed" || e.type === "session.notice"));
    assert.equal((await h.wire()).filter(m => m.method === "session/prompt").length, 1);
  });

test("SDK 0.18.2 concurrent forms on the same tool route reverse-order answers independently", {timeout: 8000}, async t => {
  const forms = [request(single), request(free)].map(r => ({...r, toolCallId: "same-tool"}));
  const h = await setup(t, forms, true);
  const first = await h.question();
  const second = await h.question(h.events.indexOf(first.event) + 1);
  assert.notEqual(first.id, second.id);
  await h.answer(second.id, second.questions[0].header, "Second");
  assert.deepEqual((await h.reply("ask-1")).result, {action: "accept", content: {q: "Second"}});
  await sleep(450);
  assert.ok(!h.events.some(e => e.type === "session.notice" || (e.type === "session.turn" && e.state !== "started")));
  await h.answer(first.id, first.questions[0].header, "Blue");
  assert.deepEqual((await h.reply("ask-0")).result, {action: "accept", content: {q: "2"}});
  await h.wait(e => e.type === "session.turn" && e.state === "completed");
});

test("SDK 0.18.2 answered form resumes silence detection in the same turn", {timeout: 8000}, async t => {
  const h = await setup(t, [request(free)], false, true);
  const q = await h.question();
  await sleep(450);
  await h.answer(q.id, q.questions[0].header, "Continue working");
  const answered = await h.reply("ask-0");
  await sleep(50);
  assert.ok(!h.events.some(e => e.type === "session.notice"), "answer starts a fresh silence window");
  await h.wait(e => e.type === "session.notice" && e.notice.id === "antigravity-recovery-cancel");
  await h.wait(e => e.type === "session.turn" && e.state === "completed");
  const wire = await h.wire(), cancel = wire.find(m => m.method === "session/cancel");
  assert.ok(cancel.receivedAt - answered.receivedAt >= 100, "not an immediate expiry of the old interval");
  assert.equal(wire.filter(m => m.method === "session/prompt").length, 2);
  assert.ok(!h.events.some(e => e.type === "session.runtime_failed"));
});

test("SDK 0.18.2 reuses a completed wire ID in a later turn on the same connection", {timeout: 8000}, async t => {
  const h = await setup(t, [request(single)], true);
  const first = await h.question();
  await h.answer(first.id, first.questions[0].header, "Red");
  await h.wait(e => e.type === "session.turn" && e.state === "completed");
  const wireFrom = (await h.wire()).length;
  const from = await h.prompt();
  const next = await h.question(from);
  assert.notEqual(first.id, next.id, "SDK card IDs remain distinct while the native wire ID is reused");
  await sleep(450);
  assert.ok(!h.events.slice(from).some(e => e.type === "session.notice" || e.type === "session.runtime_failed"));
  await h.answer(next.id, next.questions[0].header, "Blue");
  assert.deepEqual((await h.reply("ask-0", wireFrom)).result, {action: "accept", content: {q: "2"}});
  await h.wait(e => e.type === "session.turn" && e.state === "completed", from);
  const silent = await h.prompt("silent");
  await h.wait(e => e.type === "session.notice" && e.notice.id === "antigravity-recovery-cancel", silent);
  await h.wait(e => e.type === "session.turn" && e.state === "completed", silent);
});

test("SDK 0.18.2 pending form transport failure allows a clean reopen", {timeout: 8000}, async t => {
  const h = await setup(t, [request(single)]);
  await h.question();
  // SDK discovery may have started and closed an earlier probe process.
  const pid = (await h.wire()).reverse().find(m => m.fixturePid).fixturePid;
  process.kill(pid, "SIGKILL"); // Only this test's mock ACP child, never a real CLI.
  await h.wait(e => e.type === "session.runtime_failed");
  await h.wait(e => e.type === "session.turn" && e.state === "failed");
  await h.c.send({type: "session.close", sessionId: "s", requestId: "close"});
  await h.wait(e => e.type === "session.closed");
  const from = await h.open();
  const wireFrom = (await h.wire()).length;
  await h.prompt();
  const next = await h.question(from);
  await sleep(450);
  await h.answer(next.id, next.questions[0].header, "Blue");
  assert.deepEqual((await h.reply("ask-0", wireFrom)).result, {action: "accept", content: {q: "2"}});
  await h.wait(e => e.type === "session.turn" && e.state === "completed", from);
  await sleep(1100);
  assert.ok(!h.events.slice(from).some(e => e.type === "session.runtime_failed" || e.type === "session.notice"));
});

for (const [name, params] of [
  ["numeric", request({type: "object", properties: {q: {type: "number"}}})],
  ["wrong session", {...request(single), sessionId: "other"}],
  ["request-scoped", {...request(single), sessionId: undefined, requestId: 1}],
  ["url", {sessionId: "native", mode: "url", message: "Fixture", url: "https://example.com", elicitationId: "fixture"}],
] as const) test(`SDK 0.18.2 unsupported ${name} form declines without leaving a wait guard`, {timeout: 8000}, async t => {
  const h = await setup(t, [params]);
  assert.equal((await h.reply("ask-0")).result.action, "decline");
  await h.wait(e => e.type === "session.turn" && e.state === "completed");
  await sleep(300);
  assert.ok(!h.events.some(e => e.type === "session.permission" || e.type === "session.runtime_failed" || e.type === "session.notice"));
  // A later turn must still be recovery-eligible: just ending this prompt would
  // not detect a leaked form guard (including a wrong-session guard).
  const from = await h.prompt("silent");
  await h.wait(e => e.type === "session.notice" && e.notice.id === "antigravity-recovery-cancel", from);
  await h.wait(e => e.type === "session.turn" && e.state === "completed", from);
  assert.ok(!h.events.slice(from).some(e => e.type === "session.runtime_failed"));
});
