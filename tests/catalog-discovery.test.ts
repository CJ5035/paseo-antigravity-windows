import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ProviderCatalog, ProviderCatalogOptions, ProviderConnection, ProviderEvent, ProviderLaunch,
} from "@getpaseo/plugin/server/provider";
import { provider } from "../server/provider.ts";
import { getCatalogCacheKey } from "../server/catalog-cache-key.ts";
import { posixOnly } from "./platform.ts";

// A disposable local executable named agy exercises the same launch shape as the
// official CLI. No real agy, credentials, network, or saved conversations are used.
const mock = String.raw`
const fs = require('node:fs');
const log = data => fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(data) + '\n');
const send = message => console.log(JSON.stringify({jsonrpc:'2.0', ...message}));
let model = 'model-a';
const configOptions = () => [
  {id:'model', name:'Model', category:'model', type:'select', currentValue:model,
   options:[{value:'model-a', name:'A'}, {value:'model-b', name:'B'}]},
  {id:'thinking', name:'Thinking', category:'thought_level', type:'select',
   currentValue:model === 'model-a' ? 'low' : 'high',
   options:[{value:model === 'model-a' ? 'low' : 'high', name:'Thinking'}]},
];
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line), reply = result => send({id:m.id,result});
  log({method:m.method, cwd:m.params?.cwd, processCwd:process.cwd()});
  if (m.method === 'initialize') reply({protocolVersion:1,agentCapabilities:{}});
  else if (m.method === 'session/new') {
    reply({sessionId:'fixture',configOptions:configOptions(),
      modes:{currentModeId:'default',availableModes:[{id:'default',name:'Default'}]}});
    send({method:'session/update',params:{sessionId:'fixture',update:{sessionUpdate:'available_commands_update',availableCommands:[]}}});
  } else if (m.method === 'session/set_config_option') {
    if (m.params.configId === 'model') model = m.params.value;
    reply({configOptions:configOptions()});
  } else if (m.method === 'session/close') reply({});
  else if ('id' in m) send({id:m.id,error:{code:-32601,message:'Unexpected fixture method'}});
});
`;

// The mock CLI is an executable shebang script named agy. Windows cannot execute it
// directly, so it runs via a .cmd wrapper there, which no longer looks like the official
// command; only the coalescing test depends on running the fixture directly.
const shebangFixture = posixOnly("coalescing needs a directly executable command named agy");

function fixture(options: { wrapper?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "catalog-probe-")));
  const script = join(root, "agy-fixture.cjs");
  writeFileSync(script, mock);
  let command: string;
  if (process.platform === "win32" || options.wrapper) {
    command = join(root, "agy.cmd");
    if (process.platform === "win32") {
      writeFileSync(
        command,
        `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`,
      );
    } else {
      writeFileSync(command, `#!${process.execPath}\n${mock}`, { mode: 0o755 });
    }
  } else {
    command = join(root, "agy");
    writeFileSync(command, `#!${process.execPath}\n${mock}`, { mode: 0o755 });
  }
  const log = join(root, "wire.jsonl");
  writeFileSync(log, "");
  const workspaces = ["one", "two", "中文 workspace"].map(name => {
    const cwd = join(root, name);
    mkdirSync(cwd);
    return cwd;
  });
  const args = ["acp", "--disable-telemetry"], env = { FIXTURE_LOG: log };
  const launch: ProviderLaunch = { command, args, env };
  const targets: ProviderCatalogOptions[] = [
    { scope: "global" }, ...workspaces.map(cwd => ({ scope: "workspace" as const, cwd })),
  ];
  const rows = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as { method: string; cwd?: string; processCwd: string });
  return { launch, targets, rows, root };
}

function catalog(connection: ProviderConnection, cwd?: string): Promise<ProviderCatalog> {
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const finish = (error?: unknown, value?: ProviderCatalog) => {
      clearTimeout(timer);
      off();
      if (error) reject(error); else resolve(value!);
    };
    const timer = setTimeout(() => finish(new Error("Mock catalog timed out")), 5000);
    const off = connection.onEvent((event: ProviderEvent) => {
      if (!("requestId" in event) || event.requestId !== requestId) return;
      if (event.type === "catalog") finish(undefined, event.catalog);
      if (event.type === "request.failed") finish(new Error(event.error.message));
    });
    void connection.send({ type: "catalog", requestId, cwd }).catch(finish);
  });
}

// Deliberately small host-policy fixture, not an import/copy of Paseo internals.
// Models 0.18.2's provider-vs-target keys, single flight, global-first refresh,
// and reuse of the freshly refreshed global key by workspace warmups.
function host(launch: ProviderLaunch) {
  const registration = provider({ checkVersion: async () => "1.5.20" });
  const cached = new Map<string, Promise<ProviderCatalog>>();
  const dirty = new Set<string>();
  let connectionPromise: Promise<ProviderConnection> | undefined;
  const cacheKey = async (target: ProviderCatalogOptions) => {
    const shared = await registration.getCatalogCacheKey!({ ...target, launch });
    return JSON.stringify(shared === undefined
      ? ["target", target.scope === "workspace" ? target.cwd : "paseo:global"]
      : ["provider", shared]);
  };
  const discover = async (target: ProviderCatalogOptions) => {
    const status = await registration.status!({ launch });
    assert.equal(status.available, true, JSON.stringify(status));
    // Like the host runtime, retain one connection across catalog requests.
    const connection = await (connectionPromise ??= registration.connect({ versions: [1], capabilities: [], launch }));
    return catalog(connection, target.scope === "workspace" ? target.cwd : undefined);
  };
  const load = async (target: ProviderCatalogOptions, refresh = false) => {
    const key = await cacheKey(target);
    if (refresh || dirty.delete(key) || !cached.has(key)) cached.set(key, discover(target));
    return cached.get(key)!;
  };
  return {
    load,
    async close() {
      const connection = await connectionPromise;
      await connection?.close();
    },
    async refreshAll(targets: ProviderCatalogOptions[]) {
      const global = targets[0];
      await load(global, true);
      const globalKey = await cacheKey(global);
      for (const key of cached.keys()) if (key !== globalKey) dirty.add(key);
      return Promise.all(targets.map(target => load(target)));
    },
  };
}

function setup(t: test.TestContext) {
  const f = fixture();
  const h = host(f.launch);
  t.after(async () => {
    await h.close();
    rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { f, h };
}

test("equivalent targets coalesce real SDK mock discovery, including subsequent refresh", {
  ...shebangFixture,
  timeout: 20000,
}, async t => {
  const { f, h } = setup(t);
  const initial = await Promise.all(f.targets.map(target => h.load(target)));
  initial.forEach(value => assert.deepEqual(value, initial[0]));
  assert.deepEqual(initial[0].models.map(m => m.id), ["model-a", "model-b"]);
  assert.deepEqual(initial[0].models.map(m => m.thinkingOptions?.map(o => o.id)), [["low"], ["high"]]);
  assert.equal(initial[0].defaultModel, "model-a");
  assert.ok(initial[0].modes.some(m => m.id === "full-access"));
  assert.equal(f.rows().filter(r => r.method === "session/new").length, 1);
  const initialHandshakes = f.rows().filter(r => r.method === "initialize").length;
  // SDK 0.17.3 has an extra connection-level handshake; 0.18.2 does not.
  // Both must have only one status + one catalog probe per later refresh.
  assert.ok(initialHandshakes === 2 || initialHandshakes === 3);

  for (let round = 2; round <= 3; round++) {
    const refreshed = await h.refreshAll(f.targets);
    refreshed.forEach(value => assert.deepEqual(value, initial[0]));
    assert.equal(f.rows().filter(r => r.method === "session/new").length, round);
    assert.equal(f.rows().filter(r => r.method === "initialize").length, initialHandshakes + (round - 1) * 2);
  }
  await h.load({ scope: "workspace", cwd: "/not-opened-because-cached" });
  assert.equal(f.rows().filter(r => r.method === "session/new").length, 3);
  assert.ok(!f.rows().some(r => r.method === "session/prompt"));
});

test("cmd wrapper retains target-scoped discovery", { timeout: 20000 }, async t => {
  const f = fixture({ wrapper: true });
  const h = host(f.launch);
  t.after(async () => {
    await h.close();
    rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  assert.equal(await getCatalogCacheKey({ scope: "global", launch: f.launch }), undefined);
  assert.equal(
    await getCatalogCacheKey({
      scope: "global",
      launch: { ...f.launch, env: { ...f.launch.env, HOME: "./relative" } },
    }),
    undefined,
  );
  await Promise.all(f.targets.map(target => h.load(target)));
  assert.equal(f.rows().filter(r => r.method === "session/new").length, 4);
});

test("custom launch falls back and preserves each workspace's process and ACP cwd", { timeout: 20000 }, async t => {
  const f = fixture();
  const launch = { ...f.launch, args: [...f.launch.args, "--settings", "./local.json"] };
  const h = host(launch);
  t.after(async () => {
    await h.close();
    rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await Promise.all(f.targets.map(target => h.load(target)));
  const sessions = f.rows().filter(r => r.method === "session/new");
  assert.equal(sessions.length, 4);
  for (const target of f.targets) {
    const cwd = target.scope === "workspace" ? target.cwd : process.cwd();
    const row = sessions.find(r => r.cwd === cwd);
    assert.ok(row, `missing original ACP cwd ${cwd}`);
    assert.equal(row.processCwd, realpathSync(target.scope === "workspace" ? target.cwd : homedir()));
  }
  await h.refreshAll(f.targets);
  assert.equal(f.rows().filter(r => r.method === "session/new").length, 8);
  assert.ok(!f.rows().some(r => r.method === "session/prompt"));
});
