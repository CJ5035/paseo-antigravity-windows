import test from "node:test";
import assert from "node:assert/strict";
import { ambiguousServer, expose, parseCall, resolveCall, searchTools, TOOL_CALL, TOOL_SEARCH, type McpTool } from "../server/mcp-tools.ts";

const tool = (name: string, description = `${name} description`, padding = 0): McpTool => ({
  name, description,
  inputSchema: { type: "object", properties: { value: { type: "string", description: "x".repeat(padding) } } },
});
const upstream = [tool("list_agents"), tool("create_agent"), tool("kill_agent"), tool("rename_workspace")];

test("direct tools keep upstream order and the rest sit behind two meta-tools", () => {
  const got = expose(upstream, ["rename_workspace", "missing_tool", "create_agent", "create_agent"]);
  assert.deepEqual(got.tools.map((t) => t.name), ["create_agent", "rename_workspace", TOOL_SEARCH, TOOL_CALL]);
  assert.deepEqual(got.direct, ["create_agent", "rename_workspace"]);
  assert.equal(got.deferred, 2);
  assert.deepEqual(got.overflow, []);
  assert.deepEqual(got.shadowed, []);
  assert.deepEqual(got.tools[0], upstream[1]);
  assert.match(String(got.tools[2].description), /list_agents, kill_agent/);
});

test("names beyond the direct budget are deferred and reported, in configured order", () => {
  const big = [tool("a", "a", 600), tool("b", "b", 600), tool("c", "c", 10)];
  const got = expose(big, ["a", "b", "c"], 900);
  assert.deepEqual(got.direct, ["a", "c"]);
  assert.deepEqual(got.overflow, ["b"]);
  assert.equal(got.deferred, 1);
});

test("an upstream tool named like a meta-tool is hidden behind the meta-tool of that name", () => {
  const list = [...upstream, tool(TOOL_CALL), tool(TOOL_SEARCH)];
  const got = expose(list, ["create_agent", TOOL_CALL]);
  assert.deepEqual(got.shadowed, [TOOL_CALL, TOOL_SEARCH]);
  assert.deepEqual(got.tools.map((t) => t.name), ["create_agent", TOOL_SEARCH, TOOL_CALL]);
  // The two listed are the proxy's own, not the upstream's, and are not offered as targets.
  assert.notDeepEqual(got.tools[2], list[4]);
  assert.equal(got.deferred, 3);
  assert.ok(!String(got.tools[1].description).includes(`${TOOL_CALL},`));
});

test("the deferred name index is bounded", () => {
  const many = Array.from({ length: 400 }, (_, i) => tool(`tool_number_${i}`));
  const description = String(expose(many, []).tools.find((t) => t.name === TOOL_SEARCH)!.description);
  assert.ok(Buffer.byteLength(description) < 2_600);
  assert.match(description, /\(\+\d+ more; search to find them\)/);
});

test("search ranks an exact name first and returns schemas for every upstream tool", () => {
  const got = searchTools(upstream, "agent kill_agent");
  assert.equal(got.tools[0].name, "kill_agent");
  assert.deepEqual(got.tools[0].inputSchema, upstream[2].inputSchema);
  assert.deepEqual(new Set(got.tools.map((t) => t.name)), new Set(["kill_agent", "list_agents", "create_agent"]));
  assert.equal(got.available, undefined);
});

test("search stays inside the result budget by dropping later schemas, then later results", () => {
  const large = Array.from({ length: 10 }, (_, i) => tool(`agent_${i}`, "agent tool", 3_000));
  const got = searchTools(large, "agent");
  assert.ok(Buffer.byteLength(JSON.stringify(got)) <= 8_000);
  assert.ok(got.tools[0].inputSchema !== undefined);
  // Every match listed without a schema is named, so the model knows to ask for it.
  assert.deepEqual(got.schemaOmitted, got.tools.filter((t) => t.inputSchema === undefined).map((t) => t.name));
  assert.ok(got.schemaOmitted!.length > 0);
  assert.equal(searchTools(upstream, "agent").schemaOmitted, undefined);
});

test("the best match always carries its schema, so an exact name can always fetch one", () => {
  const huge = [tool("agent_huge", "short", 20_000), tool("agent_small")];
  const byName = searchTools(huge, "agent_huge");
  assert.equal(byName.tools[0].name, "agent_huge");
  assert.deepEqual(byName.tools[0].inputSchema, huge[0].inputSchema);
  // A schema that was left out of a broad search is reachable by its exact name.
  const many = Array.from({ length: 6 }, (_, i) => tool(`agent_${i}`, "agent tool", 3_000));
  const broad = searchTools(many, "agent");
  for (const name of broad.schemaOmitted!)
    assert.deepEqual(searchTools(many, name).tools[0], { name, description: "agent tool", inputSchema: many.find((t) => t.name === name)!.inputSchema });
  // Names the term split would break still match as a whole query.
  const dotted = [tool("fs.read-file"), tool("fs"), tool("read")];
  assert.equal(searchTools(dotted, " FS.Read-File ").tools[0].name, "fs.read-file");
});

test("a search with no match lists the names to retry with", () => {
  assert.deepEqual(searchTools(upstream, "zzz"), { tools: [], available: upstream.map((t) => t.name) });
  assert.deepEqual(searchTools(upstream, "  ").tools, []);
});

test("tool_call resolves only current upstream tools and never a meta-tool", () => {
  assert.deepEqual(resolveCall(upstream, { name: " kill_agent ", arguments: { agentId: "a" } }),
    { name: "kill_agent", arguments: { agentId: "a" } });
  assert.deepEqual(resolveCall(upstream, { name: "list_agents" }), { name: "list_agents", arguments: {} });
  for (const input of [undefined, null, [], "kill_agent", {}, { name: 1 }, { name: "" }, { name: "delete_everything" },
    { name: TOOL_CALL, arguments: { name: "kill_agent" } }, { name: TOOL_SEARCH },
    { name: "kill_agent", arguments: "x" }, { name: "kill_agent", arguments: [1] }])
    assert.ok("error" in resolveCall(upstream, input), JSON.stringify(input));
});

test("tool_call input has one reading, shared by the approval card and the proxy", () => {
  assert.deepEqual(parseCall({ name: " kill_agent ", arguments: { a: 1 }, toolSummary: "x", extra: 2 }),
    { name: "kill_agent", arguments: { a: 1 } });
  assert.deepEqual(parseCall({ name: "a.b-c_D9", arguments: null }), { name: "a.b-c_D9", arguments: {} });
  for (const input of [undefined, null, [], "x", {}, { name: 1 }, { name: " " }, { name: "kill agent" },
    { name: "kill/agent" }, { name: "名字" }, { name: "a".repeat(129) }, { name: TOOL_CALL }, { name: TOOL_SEARCH },
    { name: "kill_agent", arguments: "x" }, { name: "kill_agent", arguments: [1] }, { name: "kill_agent", arguments: 7 }])
    assert.ok("error" in parseCall(input), JSON.stringify(input));
  // resolveCall adds only the membership check.
  assert.deepEqual(resolveCall(upstream, { name: "kill_agent" }), parseCall({ name: "kill_agent" }));
  assert.ok("error" in resolveCall(upstream, { name: "not_listed" }));
  assert.ok(!("error" in parseCall({ name: "not_listed" })));
});

test("a server name that shares agy's wire names with the meta-tools is detected", () => {
  assert.equal(ambiguousServer(["paseo", "figma", "paseo_other", "paseo_tools", "tool"]), undefined);
  assert.equal(ambiguousServer(["paseo", "paseo_tool"]), "paseo_tool");
  assert.equal(ambiguousServer(["paseo_tool"]), "paseo_tool");
  assert.equal(ambiguousServer([]), undefined);
});

test("toolSummary is reserved by agy and never forwarded, and exact spelling wins a search", () => {
  assert.deepEqual(parseCall({ name: "kill_agent", arguments: { agentId: "a", toolSummary: "inner" }, toolSummary: "outer" }),
    { name: "kill_agent", arguments: { agentId: "a" } });
  // Two tools that differ only in case: each exact name fetches its own schema.
  const cased = [tool("Foo", "upper", 9_000), tool("foo", "lower", 9_000)];
  for (const name of ["Foo", "foo"]) {
    const [first] = searchTools(cased, name).tools;
    assert.equal(first.name, name);
    assert.deepEqual(first.inputSchema, cased.find((t) => t.name === name)!.inputSchema);
  }
  // No amount of term matches on another tool outranks the tool the whole query names.
  const repeated = Array.from({ length: 21 }, () => "a").join("-");
  const rivals = [tool("a", "short", 9_000), tool(repeated, "long", 9_000)];
  assert.equal(searchTools(rivals, repeated).tools[0].name, repeated);
  assert.deepEqual(searchTools(rivals, repeated).tools[0].inputSchema, rivals[1].inputSchema);
  assert.equal(searchTools(rivals, "a").tools[0].name, "a");
});
