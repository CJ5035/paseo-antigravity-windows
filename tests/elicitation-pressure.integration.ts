import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { provider } from "../server/provider.ts";
import { posixOnly } from "./platform.ts";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";

// Real OS pipe and SDK. A large free-text answer blocks stdin; the native turn
// ends independently. SDK 0.18.2 may then acknowledge Stop before cancel writes.
const fixture = String.raw`
const {createInterface} = require('node:readline');
const {appendFileSync, writeFileSync, existsSync} = require('node:fs');
const send = m => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\n');
const update = update => send({method:'session/update',params:{sessionId:'native',update}});
writeFileSync(process.env.PID_FILE, String(process.pid));
let secondPrompt;
process.on('SIGUSR1', () => process.stdin.resume());
const resumeFile = process.env.RESUME_FILE;
if (resumeFile) setInterval(() => { if (existsSync(resumeFile)) process.stdin.resume(); }, 20);
createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line), reply = result => send({id:m.id,result});
  if (m.method === 'initialize') {
    if (!m.params.clientCapabilities?.elicitation?.form) throw Error('Requires modern SDK');
    reply({protocolVersion:1});
  }
  if (m.method === 'session/new') {
    reply({sessionId:'native',configOptions:[]});
    update({sessionUpdate:'available_commands_update',availableCommands:[]});
  }
  if (m.method === 'session/prompt') {
    const second = m.params.prompt[0].text === 'second';
    appendFileSync(process.env.CANCEL_FILE, second ? 'prompt:second\n' : 'prompt:first\n');
    if (second) {
      secondPrompt = m.id;
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'B running'}});
      return;
    }
    send({id:'ask',method:'elicitation/create',params:{sessionId:'native',mode:'form',message:'Answer',
      requestedSchema:{type:'object',properties:{q:{type:'string'}},required:['q']}}});
    process.stdin.pause();
    setTimeout(() => {
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Native turn finished'}});
      reply({stopReason:'end_turn'});
    },300);
    if (process.env.RESUME_MS) setTimeout(() => process.stdin.resume(), Number(process.env.RESUME_MS));
  }
  if (m.method === 'session/cancel') {
    appendFileSync(process.env.CANCEL_FILE, 'cancel\n');
    if (secondPrompt !== undefined) {send({id:secondPrompt,result:{stopReason:'cancelled'}}); secondPrompt = undefined;}
  }
  if (m.method === 'session/close') reply({});
});
setInterval(()=>{},1000);
`;

for (const mode of ["blocked", "resume", "after-turn", "reused-id", "cross-turn"])
  test(`SDK 0.18.2 Stop behind a 4MiB form answer (${mode})`, {
    // cross-turn resumes the fixture with SIGUSR1, which Windows does not have.
    ...(mode === "cross-turn" ? posixOnly("resumes the fixture with SIGUSR1") : {}), timeout: 10000}, async t => {
    const log = t.mock.method(console, "log", () => {});
    const directory = await mkdtemp(join(tmpdir(), "agy-form-pressure-"));
    let close = async () => {};
    t.after(async () => { try { await close(); } finally { await rm(directory, {recursive: true, force: true}); } });
    const pidFile = join(directory, "pid"), cancelFile = join(directory, "cancel"), resumeFile = join(directory, "resume");
    const c = await provider({checkVersion: async () => "1.5.18",
      limits: {startup: 2000, cancel: 1000}, closeTimeoutMs: 100,
    }).connect({versions: [1], capabilities: ["prompt.message", "permission"],
      launch: {command: process.execPath, args: ["-e", fixture], env: {
        PID_FILE: pidFile, CANCEL_FILE: cancelFile, ...(mode === "resume" ? {RESUME_MS: "650"} : {}),
        ...(mode === "cross-turn" ? {RESUME_FILE: resumeFile} : {}),
      }},
    });
    close = () => c.close();
    const events: ProviderEvent[] = [];
    const admissionErrors: unknown[] = [];
    c.onEvent(e => {
      events.push(e);
      if (mode !== "cross-turn" || e.type !== "session.turn") return;
      if (e.turnId === "acp:first" && e.state === "completed") {
        // Let activePrompt.finally clear A, but remain inside the real SDK's
        // 50ms activeInterrupt window. No SDK internals or timers are mocked.
        setImmediate(() => void c.send({type: "session.prompt", sessionId: "s", prompt: {
          clientMessageId: "second", delivery: "auto", input: {type: "message", content: [{type: "text", text: "second"}]},
        }}).catch(error => admissionErrors.push(error)));
      }
      if (e.turnId === "acp:second" && e.state === "started")
        void c.send({type: "session.interrupt", sessionId: "s", requestId: "stop-b"})
          .catch(error => admissionErrors.push(error));
    });
    async function wait(predicate: (e: ProviderEvent) => boolean, from = 0) {
      for (let i = 0; i < 400; i++) {
        const e = events.slice(from).find(predicate);
        if (e) return e;
        await sleep(10);
      }
      throw Error("Missing pressure event: " + events.map(e => e.type).join(","));
    }
    await c.send({type: "session.open", sessionId: "s", requestId: "open", history: "skip",
      config: {cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false}});
    await wait(e => e.type === "session.ready");
    const pid = Number(await readFile(pidFile, "utf8"));
    await c.send({type: "session.prompt", sessionId: "s", prompt: {clientMessageId: "first", delivery: "auto",
      input: {type: "message", content: [{type: "text", text: "ask"}]}}});
    const q = await wait(e => e.type === "session.permission");
    assert.ok(q.type === "session.permission" && q.request.kind === "question");
    const questions = q.request.input!.questions as {header: string}[];
    await c.send({type: "session.permission", sessionId: "s", permissionId: q.request.id,
      response: {behavior: "allow", updatedInput: {answers: {[questions[0].header]: "x".repeat(4 * 1024 * 1024)}}}});
    await sleep(30);
    if (mode === "after-turn") await wait(e => e.type === "session.turn" && e.state === "completed");
    await c.send({type: "session.interrupt", sessionId: "s", requestId: "stop"});
    const terminal = await wait(e => e.type === "session.turn" && e.state !== "started");
    if (mode !== "after-turn") {
      await wait(e => e.type === "request.completed" && e.requestId === "stop");
      assert.ok(!events.some(e => e.type === "session.runtime_failed"), "reproduce the SDK's early acknowledgement");
    }
    if (mode === "cross-turn") {
      await wait(e => e.type === "request.completed" && e.requestId === "stop-b");
      assert.deepEqual(admissionErrors, []);
      const startB = events.findIndex(e => e.type === "session.turn" && e.turnId === "acp:second" && e.state === "started");
      const ackA = events.findIndex(e => e.type === "request.completed" && e.requestId === "stop");
      assert.ok(startB >= 0 && startB < ackA, "must exercise the old activeInterrupt window");
      assert.equal(await readFile(cancelFile, "utf8"), "prompt:first\n", "old cancel and B prompt are still queued");
      if (process.platform === "win32") await writeFile(resumeFile, "1");
      else process.kill(pid, "SIGUSR1"); // Resume only this test's child after both SDK acknowledgements.
      await wait(e => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text.includes("B running"));
      assert.deepEqual((await readFile(cancelFile, "utf8")).trim().split("\n"), ["prompt:first", "cancel", "prompt:second"],
        "only old cancel A precedes B: B has not received an effective cancellation");
    }
    if (mode === "reused-id") {
      // The host ID is legitimately reusable after SDK acknowledgement; its new
      // registration must not erase the older Watch-owned delivery obligation.
      await c.send({type: "session.interrupt", sessionId: "s", requestId: "stop"});
    }
    if (mode === "resume") {
      await sleep(1400); // Beyond the original Stop deadline, not merely turn end.
      assert.ok(!events.some(e => e.type === "session.runtime_failed"));
      assert.match(await readFile(cancelFile, "utf8"), /cancel/);
      const phases = log.mock.calls.filter(c => c.arguments[0] === "[antigravity:stop]")
        .map(c => JSON.parse(c.arguments[1] as string).phase);
      assert.ok(phases.includes("settled"));
      assert.ok(!phases.includes("timeout"));
    } else {
      const failure = await wait(e => e.type === "session.runtime_failed");
      assert.ok(failure.type === "session.runtime_failed");
      assert.match(failure.error.message, /stop request.*transmitting/i);
      assert.ok(events.indexOf(terminal) < events.indexOf(failure));
      let gone = false;
      for (let i = 0; i < 200; i++) {
        try { process.kill(pid, 0); } catch (error) {
          assert.equal((error as NodeJS.ErrnoException).code, "ESRCH"); gone = true; break;
        }
        await sleep(10);
      }
      assert.ok(gone, "Stop timeout must reap the owned CLI");
    }
  });
