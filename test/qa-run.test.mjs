import assert from "node:assert/strict";
import { test } from "node:test";
import { buildQaRunReport, renderQaRunMarkdown } from "../dist/qa-run/report.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { TextConversationRuns, registerTextTools } from "../dist/qa-run/text-tools.js";

const config = { textAssistantBaseUrl: "https://django.example/", textAssistantBearerToken: "test-token" };
const reply = (text = "Hello") => Response.json({ text, model: "test-model", provider_response_id: "resp-1", trace: {
  events: [{ kind: "turn_completed", at: "2026-11-30T12:00:01Z", data: { text, authorization: "Bearer private" } }], omitted_events: 0,
} });
const summary = { status: "pass", expected: "Greets the user", actual: "Greeted the user" };

test("report computes duration and cannot turn a blocked run into a pass", () => {
  const report = buildQaRunReport({ runId: "r", environment: "DEV", channel: "voice", scenario: "Greeting", status: "pass",
    blockedReason: "Missing adapter", startedAt: "2026-11-30T12:00:00Z", endedAt: "2026-11-30T12:00:02Z",
    transcript: [{ role: "user", text: "Hello", at: "2026-11-30T12:00:01Z" }],
    logs: [{ source: "adapter", level: "error", message: "Offline", at: "2026-11-30T12:00:02Z" }],
    adapterSignals: [{ cause: "Offline", evidence: "Connection refused", confidence: "confirmed" }], ...summary });
  assert.equal(report.status, "blocked");
  assert.equal(report.durationMs, 2000);
  const markdown = renderQaRunMarkdown(report);
  for (const content of ["Greeting", "Greets the user", "Greeted the user", "blocked", "Hello", "Offline", "confirmed", "Missing adapter"]) {
    assert.ok(markdown.includes(content), content);
  }
});

test("multiple turns use canonical identities, full ordered history, bearer auth and exact cleanup route", async () => {
  const requests = [];
  const runs = new TextConversationRuns(config, async (url, options) => {
    requests.push({ url: String(url), ...options });
    return options.method === "DELETE" ? new Response(null, { status: 204 }) : reply(requests.length === 1 ? "Hello" : "Goodbye");
  });
  const start = runs.start("Greeting");
  assert.match(start.runId, /^[0-9a-f-]{36}$/);
  assert.match(start.conversationId, /^[0-9a-f-]{36}$/);
  assert.equal(start.state, "active");
  assert.equal((await runs.send(start.runId, " Hi ")).reply, "Hello");
  await runs.send(start.runId, "Bye");
  const first = JSON.parse(requests[0].body);
  const second = JSON.parse(requests[1].body);
  assert.equal(first.conversation_id, start.conversationId);
  assert.match(first.turn_id, /^[0-9a-f-]{36}$/);
  assert.notEqual(first.turn_id, second.turn_id);
  assert.deepEqual(second.messages, [{ role: "user", content: " Hi " }, { role: "assistant", content: "Hello" }, { role: "user", content: "Bye" }]);
  assert.equal(requests[0].url, "https://django.example/internal/text-assistant/respond/");
  assert.equal(requests[0].headers.Authorization, "Bearer test-token");
  assert.equal(requests[0].signal, undefined);
  assert.equal(runs.transcript(start.runId).transcript.length, 4);
  const result = await runs.end(start.runId, summary);
  assert.equal(requests[2].url, `https://django.example/internal/text-assistant/conversations/${start.conversationId}/`);
  assert.equal(requests[2].method, "DELETE");
  assert.equal(result.report.status, "pass");
  assert.equal(result.report.channel, "text");
  assert.equal(result.report.transcript.length, 4);
  assert.ok(result.report.logs.some(log => log.message.includes("turn_completed")));
  assert.ok(!JSON.stringify(result).includes("Bearer private"));
  assert.deepEqual(await runs.end(start.runId, { ...summary, status: "fail" }), result);
  assert.equal(requests.length, 3);
  await assert.rejects(runs.send(start.runId, "Again"), /ended/);
});

test("caller verdict remains fail even when service responds successfully", async () => {
  const runs = new TextConversationRuns(config, async (_url, options) => options.method === "DELETE" ? new Response(null, { status: 204 }) : reply());
  const { runId } = runs.start("Wrong answer");
  await runs.send(runId, "Hello");
  assert.equal((await runs.end(runId, { ...summary, status: "fail" })).report.status, "fail");
});

for (const settings of [{}, { ...config, textAssistantBaseUrl: "not-a-url" }, { ...config, textAssistantBaseUrl: "file:///tmp/" }]) {
  test(`missing or invalid configuration blocks without HTTP: ${JSON.stringify(settings)}`, async () => {
    const runs = new TextConversationRuns(settings, async () => { assert.fail("HTTP must not run"); });
    const { runId, state, blockedReason } = runs.start("Greeting");
    assert.equal(state, "blocked");
    assert.ok(blockedReason);
    assert.equal((await runs.send(runId, "Hello")).state, "blocked");
    const { report } = await runs.end(runId, summary);
    assert.equal(report.status, "blocked");
    assert.deepEqual(report.adapterSignals, []);
    assert.ok(report.logs.some(log => log.source === "text-client" && log.level === "error"));
  });
}

for (const [name, response] of [
  ["network", () => { throw new TypeError("secret-token ECONNREFUSED"); }],
  ["timeout", () => { throw new DOMException("secret-token", "TimeoutError"); }],
  ["body timeout", () => ({ ok: true, status: 200, json: async () => { throw new DOMException("secret-token", "TimeoutError"); } })],
  ["unauthorized", () => Response.json({ error: "unauthorized", secret: "secret-token" }, { status: 401 })],
  ["upstream", () => Response.json({ error: "text_assistant_unavailable", trace: { events: [{ kind: "tool_failed", data: { code: "unavailable" } }] } }, { status: 503 })],
  ["invalid JSON", () => new Response("not json")],
  ["missing text", () => Response.json({ trace: { events: [] } })],
]) {
  test(`${name} blocks and preserves attempted user turn; end still cleans up`, async () => {
    let deleted = false;
    const runs = new TextConversationRuns(config, async (_url, options) => {
      if (options.method === "DELETE") { deleted = true; return new Response(null, { status: 204 }); }
      return response();
    });
    const { runId } = runs.start("Greeting");
    assert.equal((await runs.send(runId, "Hello")).state, "blocked");
    const result = await runs.end(runId, summary);
    assert.equal(result.report.status, "blocked");
    assert.ok(result.report.blockedReason);
    if (name.includes("timeout")) assert.match(result.report.blockedReason, /timed out/);
    assert.equal(result.report.transcript.length, 1);
    assert.deepEqual(result.report.adapterSignals, []);
    assert.ok(result.report.logs.some(log => log.source === "text-client" && log.level === "error"));
    assert.equal(deleted, true);
    assert.ok(!JSON.stringify(result).includes("secret-token"));
    if (name === "upstream") assert.ok(result.report.logs.some(log => log.message.includes("tool_failed")));
  });
}

test("cleanup failure prevents pass and retains the conversation identity for recovery", async () => {
  const runs = new TextConversationRuns(config, async () => new Response(null, { status: 503 }));
  const start = runs.start("Cleanup");
  const result = await runs.end(start.runId, summary);
  assert.equal(result.report.status, "blocked");
  assert.match(result.report.blockedReason, /cleanup.*503/i);
  assert.deepEqual(result.report.adapterSignals, []);
  assert.ok(result.report.logs.some(log => log.source === "text-client" && log.level === "error"));
  assert.equal(result.conversationId, start.conversationId);
});

test("in-flight turns reject concurrent sends and closure without corrupting history", async () => {
  let resolve;
  const runs = new TextConversationRuns(config, () => new Promise(r => { resolve = r; }));
  const { runId } = runs.start("Ordering");
  const first = runs.send(runId, "One");
  await assert.rejects(runs.send(runId, "Two"), /progress/);
  await assert.rejects(runs.end(runId, summary), /progress/);
  resolve(reply());
  await first;
  assert.deepEqual(runs.transcript(runId).transcript.map(t => t.text), ["One", "Hello"]);
});

test("unknown runs and empty messages are errors, and snapshots cannot mutate run state", async () => {
  const runs = new TextConversationRuns(config, async () => reply());
  assert.throws(() => runs.transcript("unknown"), /Unknown/);
  const { runId } = runs.start("Snapshot");
  await assert.rejects(runs.send(runId, "  "), /nonempty/);
  await runs.send(runId, "Hello");
  runs.transcript(runId).transcript.length = 0;
  assert.equal(runs.transcript(runId).transcript.length, 2);
});

test("registered tools return JSON payloads and reject invalid verdicts", async () => {
  const registered = new Map();
  registerTextTools({ server: {}, tool(name, description, schema, callback) { registered.set(name, { schema, callback }); } },
    new TextConversationRuns({}, async () => { assert.fail("No network"); }));
  assert.deepEqual([...registered.keys()], ["text_conversation_start", "text_conversation_send", "text_conversation_transcript", "text_conversation_end"]);
  const start = JSON.parse((await registered.get("text_conversation_start").callback({ scenario: "Test" })).content[0].text);
  assert.equal(start.state, "blocked");
  assert.equal(registered.get("text_conversation_end").schema.status.safeParse("blocked").success, false);
  const result = await registered.get("text_conversation_transcript").callback({ runId: "unknown" });
  assert.equal(result.isError, true);
});


test("stdio server exposes all text tools and reports missing adapter configuration without network", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"],
    env: { ...process.env, MCP_TRANSPORT: "stdio", QA_TEXT_ASSISTANT_BASE_URL: "", QA_TEXT_ASSISTANT_BEARER_TOKEN: "", QA_TEXT_ASSISTANT_BASE_URL_DEV: "", QA_TEXT_ASSISTANT_BEARER_TOKEN_DEV: "" } });
  const client = new Client({ name: "text-run-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    for (const name of ["text_conversation_start", "text_conversation_send", "text_conversation_transcript", "text_conversation_end"]) {
      assert.ok(tools.some(tool => tool.name === name), name);
    }
    const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
    const { runId, state } = await call("text_conversation_start", { scenario: "Config check" });
    assert.equal(state, "blocked");
    const end = await call("text_conversation_end", { runId, ...summary });
    assert.equal(end.report.status, "blocked");
    assert.match(end.report.blockedReason, /QA_TEXT_ASSISTANT_BASE_URL/);
  } finally {
    await client.close();
  }
});


test("a text-client blocker overrides a caller fail without implying a codex-http-adapter failure", async () => {
  const runs = new TextConversationRuns({}, async () => { assert.fail("No network"); });
  const { runId } = runs.start("Missing configuration");
  const { report } = await runs.end(runId, { ...summary, status: "fail" });
  assert.equal(report.status, "blocked");
  assert.deepEqual(report.adapterSignals, []);
  assert.ok(report.blockedReason);
  assert.ok(report.logs.some(log => log.source === "text-client" && log.level === "error"));
});

test("session close cleans only its open runs and evicts open and ended runs", async () => {
  const deleted = [];
  const runs = new TextConversationRuns(config, async (url, options) => {
    if (options.method === "DELETE") { deleted.push(String(url)); return new Response(null, { status: 204 }); }
    return reply();
  });
  const open = runs.start("Open", "session-a");
  const ended = runs.start("Ended", "session-a");
  const other = runs.start("Other owner", "session-b");
  await runs.end(ended.runId, summary);
  const closed = await runs.closeSession("session-a");
  assert.equal(closed.length, 2);
  const report = closed.find(item => item.report.runId === open.runId).report;
  assert.equal(report.status, "blocked");
  assert.equal(report.blockedReason, "session closed before end");
  assert.equal(closed.find(item => item.report.runId === ended.runId).report.status, "pass");
  assert.equal(deleted.length, 2);
  assert.ok(deleted.some(url => url.endsWith(`/${open.conversationId}/`)));
  assert.throws(() => runs.transcript(open.runId), /Unknown/);
  assert.throws(() => runs.transcript(ended.runId), /Unknown/);
  assert.equal(runs.transcript(other.runId).state, "active");
  assert.deepEqual(await runs.closeSession("session-a"), []);
});

test("session close waits for pending send before DELETE and evicts immediately", async () => {
  let finishSend;
  const methods = [];
  const runs = new TextConversationRuns(config, async (_url, options) => {
    methods.push(options.method);
    return options.method === "POST" ? new Promise(resolve => { finishSend = resolve; }) : new Response(null, { status: 204 });
  });
  const { runId } = runs.start("In flight", "session-a");
  const sending = runs.send(runId, "Hello");
  const closing = runs.closeSession("session-a");
  assert.throws(() => runs.transcript(runId), /Unknown/);
  assert.deepEqual(methods, ["POST"]);
  finishSend(reply());
  assert.equal((await sending).state, "blocked");
  const [closed] = await closing;
  assert.deepEqual(methods, ["POST", "DELETE"]);
  assert.equal(closed.report.status, "blocked");
  assert.equal(closed.report.transcript.length, 2);
});

test("session close during end blocks the verdict without duplicating DELETE", async () => {
  let finishDelete;
  let deletes = 0;
  const runs = new TextConversationRuns(config, async () => {
    deletes++;
    return new Promise(resolve => { finishDelete = resolve; });
  });
  const { runId } = runs.start("Ending", "session-a");
  const ending = runs.end(runId, summary);
  const closing = runs.closeSession("session-a");
  finishDelete(new Response(null, { status: 204 }));
  assert.equal((await ending).report.status, "blocked");
  assert.equal((await closing)[0].report.blockedReason, "session closed before end");
  assert.equal(deletes, 1);
});

test("session close evicts runs despite cleanup failures", async () => {
  const runs = new TextConversationRuns(config, async () => { throw new Error("private endpoint/token"); });
  const { runId } = runs.start("Cleanup failure", "session-a");
  const [closed] = await runs.closeSession("session-a");
  assert.equal(closed.report.status, "blocked");
  assert.match(closed.report.blockedReason, /session closed before end/);
  assert.match(closed.report.blockedReason, /Text cleanup failed/);
  assert.ok(!JSON.stringify(closed).includes("private endpoint/token"));
  assert.throws(() => runs.transcript(runId), /Unknown/);
});

test("registered session close chains existing hooks and cleans only its text runs", async () => {
  const runs = new TextConversationRuns(config, async () => new Response(null, { status: 204 }));
  let previousClosed = 0;
  const makeServer = () => ({ server: { onclose() { previousClosed++; } }, callbacks: new Map(),
    tool(name, _description, _schema, callback) { this.callbacks.set(name, callback); } });
  const first = makeServer();
  const second = makeServer();
  registerTextTools(first, runs, "session-a");
  registerTextTools(second, runs, "session-b");
  const start = async server => JSON.parse((await server.callbacks.get("text_conversation_start")({ scenario: "Owned" })).content[0].text);
  const a = await start(first);
  const b = await start(second);
  await first.server.onclose();
  assert.equal(previousClosed, 1);
  assert.throws(() => runs.transcript(a.runId), /Unknown/);
  assert.equal(runs.transcript(b.runId).state, "active");
  assert.equal((await first.callbacks.get("text_conversation_start")({ scenario: "After close" })).isError, true);
});

test("unconfigured session close blocks and evicts without a network request", async () => {
  const runs = new TextConversationRuns({}, async () => { assert.fail("No network without configuration"); });
  const { runId } = runs.start("No config", "session-a");
  const [closed] = await runs.closeSession("session-a");
  assert.equal(closed.report.status, "blocked");
  assert.match(closed.report.blockedReason, /session closed before end/);
  assert.throws(() => runs.transcript(runId), /Unknown/);
});

test("in-memory MCP transport close triggers text cleanup and preserves the voice close hook", async () => {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { registerVoiceTools } = await import("../dist/voice/voice-tools.js");
  const deleted = [];
  const runs = new TextConversationRuns(config, async (url, options) => {
    assert.equal(options.method, "DELETE");
    deleted.push(String(url));
    return new Response(null, { status: 204 });
  });
  const server = new McpServer({ name: "session-lifecycle-test", version: "1" });
  registerTextTools(server, runs, "in-memory-session");
  let voiceClosed = 0;
  registerVoiceTools(server, { async close() { voiceClosed++; } });
  const client = new Client({ name: "test-client", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const start = JSON.parse((await client.callTool({ name: "text_conversation_start", arguments: { scenario: "Close me" } })).content[0].text);
  await client.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(voiceClosed, 1);
  assert.deepEqual(deleted, [`https://django.example/internal/text-assistant/conversations/${start.conversationId}/`]);
  assert.throws(() => runs.transcript(start.runId), /Unknown/);
});
