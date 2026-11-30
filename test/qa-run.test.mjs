import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { TextConversationRuns, registerTextTools } from "../dist/qa-run/text-tools.js";

const config = { textAssistantBaseUrl: "https://django.example/", textAssistantBearerToken: "test-token", textConnectionId: "11111111-1111-4111-8111-111111111111" };
const reply = (text = "Hello") => Response.json({ text, model: "test-model", provider_response_id: "resp-1", trace: {
  events: [{ kind: "turn_completed", at: "2026-11-30T12:00:01Z", data: { text, authorization: "Bearer private" } }], omitted_events: 0,
} });
test("multiple turns use canonical identities, full ordered history, bearer auth and exact cleanup route", async () => {
  const requests = [];
  const runs = new TextConversationRuns(config, async (url, options) => {
    requests.push({ url: String(url), ...options });
    return options.method === "DELETE" ? new Response(null, { status: 204 }) : reply(requests.length === 1 ? "Hello" : "Goodbye");
  });
  const start = runs.start("Greeting");
  assert.match(start.runId, /^[0-9a-f-]{36}$/);
  assert.equal(start.conversationId, config.textConnectionId);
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
  const result = await runs.end(start.runId);
  assert.equal(requests[2].url, `https://django.example/internal/text-assistant/conversations/${start.conversationId}/`);
  assert.equal(requests[2].method, "DELETE");
  assert.equal(result.state, "ended");
  assert.equal(result.environment, "DEV");
  assert.equal(result.transcript.length, 4);
  assert.ok(result.logs.some(log => log.message.includes("turn_completed")));
  assert.ok(!JSON.stringify(result).includes("Bearer private"));
  assert.deepEqual(await runs.end(start.runId), result);
  assert.equal(requests.length, 3);
  await assert.rejects(runs.send(start.runId, "Again"), /ended/);
});

test("end returns the compact interaction shape without a verdict", async () => {
  const runs = new TextConversationRuns(config, async (_url, options) => options.method === "DELETE" ? new Response(null, { status: 204 }) : reply());
  const { runId } = runs.start("Interaction");
  await runs.send(runId, "Hello");
  const ended = await runs.end(runId);
  assert.equal(ended.state, "ended");
  assert.deepEqual(Object.keys(ended).sort(), ["environment", "logs", "runId", "state", "transcript"]);
});

for (const settings of [{}, { ...config, textAssistantBaseUrl: "not-a-url" }, { ...config, textAssistantBaseUrl: "file:///tmp/" }]) {
  test(`missing or invalid configuration blocks without HTTP: ${JSON.stringify(settings)}`, async () => {
    const runs = new TextConversationRuns(settings, async () => { assert.fail("HTTP must not run"); });
    const { runId, state, blockedReason } = runs.start("Greeting");
    assert.equal(state, "blocked");
    assert.ok(blockedReason);
    assert.equal((await runs.send(runId, "Hello")).state, "blocked");
    const report = await runs.end(runId);
    assert.equal(report.state, "blocked");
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
    const result = await runs.end(runId);
    assert.equal(result.state, "blocked");
    assert.ok(result.blockedReason);
    if (name.includes("timeout")) assert.match(result.blockedReason, /timed out/);
    assert.equal(result.transcript.length, 1);
    assert.ok(result.logs.some(log => log.source === "text-client" && log.level === "error"));
    assert.equal(deleted, true);
    assert.ok(!JSON.stringify(result).includes("secret-token"));
    if (name === "upstream") assert.ok(result.logs.some(log => log.message.includes("tool_failed")));
  });
}

test("cleanup failure returns a blocked state and identifies the conversation in its reason", async () => {
  const runs = new TextConversationRuns(config, async () => new Response(null, { status: 503 }));
  const start = runs.start("Cleanup");
  const result = await runs.end(start.runId);
  assert.equal(result.state, "blocked");
  assert.match(result.blockedReason, /cleanup.*503/i);
  assert.ok(result.logs.some(log => log.source === "text-client" && log.level === "error"));
  assert.equal(result.runId, start.runId);
});

test("in-flight turns reject concurrent sends and closure without corrupting history", async () => {
  let resolve;
  const runs = new TextConversationRuns(config, () => new Promise(r => { resolve = r; }));
  const { runId } = runs.start("Ordering");
  const first = runs.send(runId, "One");
  await assert.rejects(runs.send(runId, "Two"), /progress/);
  await assert.rejects(runs.end(runId), /progress/);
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

test("registered tools expose an ID-only end schema and return JSON payloads", async () => {
  const registered = new Map();
  registerTextTools({ server: {}, tool(name, description, schema, callback) { registered.set(name, { schema, callback }); } },
    new TextConversationRuns({}, async () => { assert.fail("No network"); }));
  assert.deepEqual([...registered.keys()], ["text_conversation_start", "text_conversation_send", "text_conversation_transcript", "text_conversation_end"]);
  const start = JSON.parse((await registered.get("text_conversation_start").callback({ scenario: "Test" })).content[0].text);
  assert.equal(start.state, "blocked");
  assert.deepEqual(Object.keys(registered.get("text_conversation_end").schema), ["runId"]);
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
    const end = await call("text_conversation_end", { runId });
    assert.equal(end.state, "blocked");
    assert.match(end.blockedReason, /QA_TEXT_ASSISTANT_BASE_URL/);
  } finally {
    await client.close();
  }
});


test("a text-client blocker remains visible after end", async () => {
  const runs = new TextConversationRuns({}, async () => { assert.fail("No network"); });
  const { runId } = runs.start("Missing configuration");
  const report = await runs.end(runId);
  assert.equal(report.state, "blocked");
  assert.ok(report.blockedReason);
  assert.ok(report.logs.some(log => log.source === "text-client" && log.level === "error"));
});

test("session close cleans only its open runs and evicts open and ended runs", async () => {
  const deleted = [];
  const settings = { ...config };
  const runs = new TextConversationRuns(settings, async (url, options) => {
    if (options.method === "DELETE") { deleted.push(String(url)); return new Response(null, { status: 204 }); }
    return reply();
  });
  const open = runs.start("Open", "session-a");
  settings.textConnectionId = randomUUID();
  const ended = runs.start("Ended", "session-a");
  settings.textConnectionId = randomUUID();
  const other = runs.start("Other owner", "session-b");
  await runs.end(ended.runId);
  const closed = await runs.closeSession("session-a");
  assert.equal(closed.length, 2);
  const report = closed.find(item => item.runId === open.runId);
  assert.equal(report.state, "blocked");
  assert.equal(report.blockedReason, "session closed before end");
  assert.equal(closed.find(item => item.runId === ended.runId).state, "ended");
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
  assert.equal(closed.state, "blocked");
  assert.equal(closed.transcript.length, 2);
});

test("session close during end blocks the result without duplicating DELETE", async () => {
  let finishDelete;
  let deletes = 0;
  const runs = new TextConversationRuns(config, async () => {
    deletes++;
    return new Promise(resolve => { finishDelete = resolve; });
  });
  const { runId } = runs.start("Ending", "session-a");
  const ending = runs.end(runId);
  const closing = runs.closeSession("session-a");
  finishDelete(new Response(null, { status: 204 }));
  assert.equal((await ending).state, "blocked");
  assert.equal((await closing)[0].blockedReason, "session closed before end");
  assert.equal(deletes, 1);
});

test("session close evicts runs despite cleanup failures", async () => {
  const runs = new TextConversationRuns(config, async () => { throw new Error("private endpoint/token"); });
  const { runId } = runs.start("Cleanup failure", "session-a");
  const [closed] = await runs.closeSession("session-a");
  assert.equal(closed.state, "blocked");
  assert.match(closed.blockedReason, /session closed before end/);
  assert.match(closed.blockedReason, /Text cleanup failed/);
  assert.ok(!JSON.stringify(closed).includes("private endpoint/token"));
  assert.throws(() => runs.transcript(runId), /Unknown/);
});

test("registered session close chains existing hooks and cleans only its text runs", async () => {
  const settings = { ...config };
  const runs = new TextConversationRuns(settings, async () => new Response(null, { status: 204 }));
  let previousClosed = 0;
  const makeServer = () => ({ server: { onclose() { previousClosed++; } }, callbacks: new Map(),
    tool(name, _description, _schema, callback) { this.callbacks.set(name, callback); } });
  const first = makeServer();
  const second = makeServer();
  registerTextTools(first, runs, "session-a");
  registerTextTools(second, runs, "session-b");
  const start = async server => JSON.parse((await server.callbacks.get("text_conversation_start")({ scenario: "Owned" })).content[0].text);
  const a = await start(first);
  settings.textConnectionId = randomUUID();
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
  assert.equal(closed.state, "blocked");
  assert.match(closed.blockedReason, /session closed before end/);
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

test("huge Django trace stays within the 20k end/send/transcript budget", async t => {
  const huge = "private-trace-data".repeat(10000);
  const events = Array.from({ length: 100 }, (_, i) => ({ kind: `tool_completed_${i}`, name: "lookup", at: "2026-11-30T12:00:01Z", data: { payload: huge } }));
  const runs = new TextConversationRuns(config, async (_url, options) => options.method === "DELETE"
    ? new Response(null, { status: 204 }) : Response.json({ text: "Done", trace: { events } }));
  const { runId } = runs.start("Big trace");
  const sent = await runs.send(runId, "Hello");
  const transcript = runs.transcript(runId);
  const ended = await runs.end(runId);
  for (const value of [sent, transcript, ended]) {
    assert.ok(JSON.stringify(value).length < 20000);
    assert.ok(!JSON.stringify(value).includes("private-trace-data"));
  }
  assert.equal(ended.state, "ended");
  assert.ok(ended.logs.length <= 20);
  assert.ok(ended.logs.every(log => log.message.length <= 500));
  assert.ok(ended.logs.some(log => log.message === "tool_completed_99: lookup" && log.at === "2026-11-30T12:00:01.000Z"));
  t.diagnostic(`text end payload: ${JSON.stringify(ended).length} chars`);
});

test("trace summaries cap huge names and timestamps and ignore nested payloads", async () => {
  const runs = new TextConversationRuns(config, async (_url, options) => options.method === "DELETE"
    ? new Response(null, { status: 204 }) : Response.json({ text: "Done", trace: { events: [
      { kind: "tool", name: "n".repeat(155000), at: "x".repeat(155000), data: "never-include" },
      null, { kind: { payload: "never-include" } },
    ] } }));
  const { runId } = runs.start("Summary limits");
  await runs.send(runId, "Hello");
  const ended = await runs.end(runId);
  const traceLogs = ended.logs.filter(log => log.source === "django-text-trace");
  assert.ok(traceLogs.every(log => log.message.length <= 500 && log.at.length === 24));
  assert.match(traceLogs[0].message, /…\[truncated \d+ chars\]$/);
  assert.doesNotMatch(JSON.stringify(ended), /never-include/);
  assert.ok(JSON.stringify(ended).length < 20000);
});

for (const recover of [true, false]) {
  test(`DELETE transport failure retries once and ${recover ? "recovers" : "remains blocked after two failures"}`, async () => {
    const requests = [];
    const runs = new TextConversationRuns(config, async (url, options) => {
      requests.push({ url: String(url), ...options });
      if (!recover || requests.length === 1) throw new TypeError("private endpoint socket error");
      return new Response(null, { status: 204 });
    });
    const { runId } = runs.start("Cleanup retry");
    const ended = await runs.end(runId);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], requests[1]);
    assert.equal(requests[0].method, "DELETE");
    assert.equal(ended.state, recover ? "ended" : "blocked");
    assert.equal(ended.logs.filter(log => /retry/i.test(log.message)).length, 1);
    assert.ok(ended.logs.every(log => log.message.length <= 500));
    assert.doesNotMatch(JSON.stringify(ended), /private endpoint/);
    assert.deepEqual(await runs.end(runId), ended);
    assert.equal(requests.length, 2);
  });
}

test("DELETE HTTP failures are not retried", async () => {
  let attempts = 0;
  const runs = new TextConversationRuns(config, async () => {
    attempts++;
    return new Response(null, { status: 503 });
  });
  const { runId } = runs.start("HTTP cleanup failure");
  const ended = await runs.end(runId);
  assert.equal(ended.state, "blocked");
  assert.equal(attempts, 1);
  assert.equal(ended.logs.filter(log => /retry/i.test(log.message)).length, 0);
});

for (const connection of [undefined, "", "not-a-uuid"]) {
  test(`missing/invalid connection blocks before HTTP: ${connection}`, async () => {
    const runs = new TextConversationRuns({ ...config, textConnectionId: connection }, async () => assert.fail("No HTTP"));
    const started = runs.start("Binding");
    assert.equal(started.state, "blocked");
    assert.match(started.blockedReason, /QA_TEXT_CONNECTION_ID_DEV/);
    assert.equal((await runs.send(started.runId, "Hello")).state, "blocked");
    assert.equal((await runs.end(started.runId)).state, "blocked");
  });
}

test("a connection belongs to one open run across sessions; rejected cleanup cannot delete or unlock it", async () => {
  const deleted = [];
  const runs = new TextConversationRuns(config, async (url) => {
    deleted.push(String(url));
    return new Response(null, { status: 204 });
  });
  const owner = runs.start("Owner", "session-a");
  const rejected = runs.start("Collision", "session-b");
  assert.equal(rejected.state, "blocked");
  assert.ok(rejected.blockedReason.includes(owner.runId));
  assert.match(rejected.blockedReason, /end.*first/i);
  await runs.end(rejected.runId);
  await runs.closeSession("session-b");
  assert.deepEqual(deleted, []);
  assert.equal(runs.start("Still reserved").state, "blocked");
  await runs.end(owner.runId);
  assert.equal(deleted.length, 1);
  assert.equal(runs.start("Reuse").state, "active");
  await runs.end(owner.runId); // idempotent end must not release the new owner
  assert.equal(runs.start("Still reserved again").state, "blocked");
});

for (const closeSession of [false, true]) {
  test(`connection stays reserved through ${closeSession ? "session close" : "end"} and is released after failed cleanup`, async () => {
    let finish;
    const runs = new TextConversationRuns(config, () => new Promise(resolve => { finish = resolve; }));
    const { runId } = runs.start("Owner", "session-a");
    const ending = closeSession ? runs.closeSession("session-a") : runs.end(runId);
    await Promise.resolve();
    assert.equal(runs.start("Too early", "session-b").state, "blocked");
    finish(new Response(null, { status: 503 }));
    await ending;
    assert.equal(runs.start("After cleanup", "session-b").state, "active");
  });
}

test("spring_response trace includes status, endpoint, tool and bounded body/error without raw prompts", async () => {
  const runs = new TextConversationRuns(config, async (_url, options) => options.method === "DELETE"
    ? new Response(null, { status: 204 }) : Response.json({ text: "Done", trace: { events: [
      { kind: "spring_response", at: "2026-11-30T12:00:01Z", data: { status: 503, path: "/documents/search", tool_name: "contract_search", body: "temporarily unavailable ".repeat(10000), prompts: "RAW-PROMPT", tools: [{ definition: "RAW-TOOL" }] } },
      { kind: "tool_failed", data: { error: { message: "lookup failed", prompt: "RAW-PROMPT", tools: "RAW-TOOL" }, result: { summary: "no documents", prompt: "RAW-PROMPT" } } },
      { kind: "spring_response", data: { status: 500, body: JSON.stringify({ error: "service unavailable", prompt: "RAW-PROMPT", tools: "RAW-TOOL" }) } },
    ] } }));
  const { runId } = runs.start("Trace context");
  await runs.send(runId, "Hello");
  const ended = await runs.end(runId);
  const lines = ended.logs.filter(log => log.source === "django-text-trace");
  assert.equal(lines.length, 3);
  assert.match(lines[0].message, /spring_response.*status=503.*path=\/documents\/search.*tool_name=contract_search.*body=temporarily unavailable/);
  assert.match(lines[0].message, /…\[truncated \d+ chars\]$/);
  assert.match(lines[1].message, /lookup failed.*no documents/);
  assert.match(lines[2].message, /status=500.*error=service unavailable/);
  assert.doesNotMatch(JSON.stringify(ended), /RAW-PROMPT|RAW-TOOL/);
  assert.ok(lines.every(line => line.message.length <= 500));
  assert.ok(JSON.stringify(ended).length < 20000);
});
