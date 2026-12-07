import test from "node:test";
import assert from "node:assert/strict";
import {
  DIRECT_TOOLS_MAX,
  MCP_LAZY_PROXY_DEFAULTS,
  mcpLazyProxySettings,
  mcpLazyProxySettingsSchema,
  parseDirectTools,
} from "../shared/settings.ts";
import {
  createMcpProxySettingsStore,
  type McpLazyProxySettingsHandle,
  type McpLazyProxySettingsState,
} from "../server/settings-store.ts";
import { expose, parseCall } from "../server/mcp-tools.ts";

const ready = (enabled: boolean, directTools: string[]): McpLazyProxySettingsState =>
  ({ status: "ready", revision: "r", values: { enabled, directTools } });
function handleFor(read: () => Promise<McpLazyProxySettingsState>) {
  let listener: ((state: McpLazyProxySettingsState) => void) | undefined;
  let unsubscribed = 0;
  const handle = {
    read,
    subscribe(next: (state: McpLazyProxySettingsState) => void) {
      listener = next;
      return () => { unsubscribed++; };
    },
  } as unknown as McpLazyProxySettingsHandle;
  return { handle, push: (state: McpLazyProxySettingsState) => listener!(state), unsubscribed: () => unsubscribed };
}

test("lazy proxy settings are a host setting that is off by default with core tools only", () => {
  assert.equal(mcpLazyProxySettings.id, "mcp-lazy-proxy");
  assert.equal(mcpLazyProxySettings.scope, "host");
  assert.equal(mcpLazyProxySettings.version, 1);
  const defaults = mcpLazyProxySettingsSchema.parse({});
  assert.equal(defaults.enabled, false);
  assert.deepEqual(defaults.directTools, [...MCP_LAZY_PROXY_DEFAULTS.directTools]);
  // No tool contributed by another plugin is assumed to exist.
  assert.ok(!defaults.directTools.some((name) => name.includes("progress")));
  assert.deepEqual(mcpLazyProxySettingsSchema.parse({ enabled: true, directTools: [] }), { enabled: true, directTools: [] });
  const named = ["Kill-Agent", "fs.read-file", "1a", "a".repeat(128)];
  assert.deepEqual(mcpLazyProxySettingsSchema.parse({ directTools: named }).directTools, named);
  for (const directTools of [["bad/name"], ["bad name"], ["名字"], [""], ["a".repeat(129)],
    Array.from({ length: DIRECT_TOOLS_MAX + 1 }, (_, i) => `t${i}`), "create_agent"])
    assert.equal(mcpLazyProxySettingsSchema.safeParse({ directTools }).success, false, JSON.stringify(directTools));
});

test("the direct tool list accepts commas or whitespace, keeps order and drops duplicates", () => {
  assert.deepEqual(parseDirectTools(" create_agent,rename_workspace\n\tcreate_agent  paseo_progress, "),
    { ok: true, value: ["create_agent", "rename_workspace", "paseo_progress"] });
  assert.deepEqual(parseDirectTools("   "), { ok: true, value: [] });
  assert.deepEqual(parseDirectTools("create_agent, Kill-Agent fs.read-file"),
    { ok: true, value: ["create_agent", "Kill-Agent", "fs.read-file"] });
  assert.deepEqual(parseDirectTools("create_agent, bad/name"), { ok: false, reason: "name", name: "bad/name" });
  assert.deepEqual(parseDirectTools(Array.from({ length: DIRECT_TOOLS_MAX + 1 }, (_, i) => `t${i}`).join(",")),
    { ok: false, reason: "count" });
  assert.equal(parseDirectTools(Array.from({ length: DIRECT_TOOLS_MAX }, (_, i) => `t${i}`).join(" ")).ok, true);
});

test("the direct tool list accepts exactly the tool names tool_call can run", () => {
  // No whitespace or commas, which split the list, and no meta-tool names, which tool_call refuses.
  const valid = ["create_agent", "Kill-Agent", "fs.read-file", "1a", "_", "-.", "a".repeat(128)];
  const invalid = ["bad/name", "名字", "café", "a:b", "a@b", "a".repeat(129)];
  for (const name of [...valid, ...invalid]) {
    const accepted = valid.includes(name);
    assert.equal(!("error" in parseCall({ name })), accepted, `tool_call: ${name}`);
    assert.deepEqual(parseDirectTools(name),
      accepted ? { ok: true, value: [name] } : { ok: false, reason: "name", name }, `direct list: ${name}`);
    if (accepted) assert.deepEqual(expose([{ name }], [name]).direct, [name], `expose: ${name}`);
  }
});

test("the settings store stays off until the host confirms, follows updates and fails closed", async () => {
  let release!: (state: McpLazyProxySettingsState) => void;
  const pending = handleFor(() => new Promise((resolve) => { release = resolve; }));
  const store = createMcpProxySettingsStore(pending.handle);
  assert.deepEqual(store.get(), { enabled: false, directTools: [...MCP_LAZY_PROXY_DEFAULTS.directTools] });
  await new Promise((resolve) => setImmediate(resolve));
  release(ready(true, ["create_agent"]));
  assert.deepEqual(await store.ready(), { enabled: true, directTools: ["create_agent"] });
  pending.push(ready(true, ["list_agents"]));
  assert.deepEqual(store.get().directTools, ["list_agents"]);
  // An invalid saved file must not leave the proxy on.
  pending.push({ status: "invalid", revision: "bad", error: "directTools: invalid" } as McpLazyProxySettingsState);
  assert.equal(store.get().enabled, false);
  pending.push(ready(true, []));
  assert.deepEqual(store.get(), { enabled: true, directTools: [] });
  store.dispose();
  store.dispose();
  assert.equal(pending.unsubscribed(), 1);
  pending.push(ready(false, ["x"]));
  assert.deepEqual(store.get(), { enabled: true, directTools: [] });

  // A pushed update outranks a slower stale read; a failed read leaves the proxy off.
  let late!: (state: McpLazyProxySettingsState) => void;
  const racing = handleFor(() => new Promise((resolve) => { late = resolve; }));
  const raced = createMcpProxySettingsStore(racing.handle);
  await new Promise((resolve) => setImmediate(resolve));
  racing.push(ready(true, ["create_agent"]));
  late(ready(false, ["stale"]));
  assert.deepEqual(await raced.ready(), { enabled: true, directTools: ["create_agent"] });
  const failing = createMcpProxySettingsStore(handleFor(async () => { throw new Error("read failure"); }).handle);
  assert.equal((await failing.ready()).enabled, false);
});
