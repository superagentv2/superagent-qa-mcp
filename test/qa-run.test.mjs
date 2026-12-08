import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { setTimeout as delay } from "node:timers/promises";
import { TextConversationRuns, registerTextTools } from "../dist/qa-run/text-tools.js";

const config = { backendUrl: "https://spring.invalid/api/", backendToken: "test-evidence-token" };
const threadId = "11111111-1111-4111-8111-111111111111";
const turnId = "22222222-2222-4222-8222-222222222222";
const turn = { threadId, turnId, userMessageId: "100", assistantMessageId: null,
  state: "QUEUED", reply: null, lastEventSeq: 0 };
const result = overrides => Response.json({ ...turn, ...overrides });

function mock(handler, settings = config, timing = { pollIntervalMs: 1 }) {
  const requests = [];
  const runs = new TextConversationRuns(settings, async (url, options) => {
    requests.push({ url, ...options });
    if (url.pathname.endsWith("/profile")) return Response.json({ threadId, profile: {} });
    return handler(url, options);
  }, timing);
  return { requests, runs };
}

for (const settings of [{}, { ...config, backendToken: "" }, { ...config, backendUrl: "file:///etc/config" }]) {
  test(`invalid DEV evidence configuration blocks before network: ${Object.keys(settings).join(",")}`, async () => {
    const runs = new TextConversationRuns(settings, async () => assert.fail("No HTTP expected"));
    const started = await runs.start("Check capability");
    assert.equal(started.state, "blocked");
    assert.match(started.blockedReason, /EVIDENCE_DEV_BACKEND_URL/);
    assert.equal((await runs.send(started.runId, "Hello")).reply, null);
    assert.equal((await runs.end(started.runId)).state, "blocked");
  });
}

test("start rejects an invalid account identity and hides error response bodies", async () => {
  const badIdentity = new TextConversationRuns(config, async () => Response.json({ threadId: "bad" }));
  assert.match((await badIdentity.start("Check")).blockedReason, /valid thread/);
  const forbidden = new TextConversationRuns(config,
    async () => Response.json({ error: "untrusted details" }, { status: 403 }));
  const start = await forbidden.start("Check");
  assert.match(start.blockedReason, /HTTP 403/);
  assert.doesNotMatch(start.blockedReason, /untrusted details/);
});

test("second send uses Spring history and a fresh idempotency key", async () => {
  const { runs, requests } = mock(async (_url, { method }) => {
    assert.equal(method, "POST");
    return result({ state: "COMPLETED", reply: "Hello", assistantMessageId: "101" });
  });
  const started = await runs.start("Multi-turn");
  await runs.send(started.runId, " One ");
  await runs.send(started.runId, "Two");
  const bodies = requests.filter(item => item.method === "POST").map(item => JSON.parse(item.body));
  assert.deepEqual(bodies.map(item => item.message), [" One ", "Two"]);
  assert.notEqual(bodies[0].clientMessageId, bodies[1].clientMessageId);
  assert.ok(bodies.every(item => !Object.hasOwn(item, "messages") && !Object.hasOwn(item, "turn_id")));
  assert.deepEqual(runs.transcript(started.runId).transcript.map(item => item.text), [" One ", "Hello", "Two", "Hello"]);
});

for (const state of ["FAILED", "INTERRUPTED", "STOPPED", "CANCELLED", "UNCERTAIN"]) {
  test(`terminal ${state} blocks further sends and preserves the attempted turn and its evidence`, async () => {
    const { runs, requests } = mock(async () => result({ state, lastEventSeq: 3, failureReason: "generation_failed" }));
    const started = await runs.start("Terminal turn");
    const sent = await runs.send(started.runId, "One");
    assert.equal(sent.turnStatus, state);
    assert.equal(sent.state, "blocked");
    assert.equal(sent.reply, null);
    assert.equal(sent.turnId, turnId);
    assert.equal(sent.lastEventSeq, 3);
    assert.match(sent.blockedReason, /generation_failed/);
    assert.equal((await runs.send(started.runId, "Two")).state, "blocked");
    const end = await runs.end(started.runId);
    assert.deepEqual(end.transcript.map(item => item.text), ["One"]);
    assert.equal(end.state, "blocked");
    assert.deepEqual(await runs.end(started.runId), end);
    assert.equal(requests.filter(item => item.method === "POST").length, 1);
  });
}

test("a completed turn must include an actual persisted assistant message", async () => {
  const { runs } = mock(async () => result({ state: "COMPLETED", reply: "Not a persisted reply" }));
  const started = await runs.start("Evidence required");
  const sent = await runs.send(started.runId, "One");
  assert.equal(sent.state, "blocked");
  assert.equal(sent.turnId, turnId);
  assert.match(sent.blockedReason, /without a persisted assistant reply/);
});

test("polling over its time budget returns the accepted turn ID and never submits it again", async () => {
  const { runs, requests } = mock(async () => result({}), config, { turnTimeoutMs: 30, pollIntervalMs: 5 });
  const started = await runs.start("Timeout");
  const sent = await runs.send(started.runId, "One");
  assert.equal(sent.state, "blocked");
  assert.equal(sent.turnStatus, "TIMEOUT");
  assert.equal(sent.turnId, turnId);
  assert.equal(sent.userMessageId, "100");
  assert.match(sent.blockedReason, /timed out/);
  assert.ok(requests.some(item => item.url.pathname.endsWith(turnId)));
  await runs.send(started.runId, "One");
  assert.equal(requests.filter(item => item.method === "POST").length, 1);
});

test("client cancellation stops polling, gives its accepted evidence ID, and leaves end available", async () => {
  const controller = new AbortController();
  const { runs, requests } = mock(async (_url, { method }) => {
    if (method === "GET") controller.abort();
    return result({});
  });
  const started = await runs.start("Cancel");
  const sent = await runs.send(started.runId, "One", controller.signal);
  assert.equal(sent.turnStatus, "CANCELLED");
  assert.equal(sent.turnId, turnId);
  assert.match(sent.blockedReason, /cancelled/);
  assert.equal((await runs.end(started.runId)).state, "blocked");
  assert.equal(requests.filter(item => item.method === "POST").length, 1);
});

test("a failed poll preserves evidence from the Spring enqueue response", async () => {
  const { runs } = mock(async (_url, { method }) => method === "POST"
    ? result({}) : Response.json({ diagnostic: "hidden" }, { status: 502 }));
  const started = await runs.start("Failed poll");
  const sent = await runs.send(started.runId, "One");
  assert.equal(sent.turnId, turnId);
  assert.equal(sent.userMessageId, "100");
  assert.match(sent.blockedReason, /HTTP 502/);
  assert.doesNotMatch(sent.blockedReason, /hidden/);
});

test("evidence returned for another Spring turn cannot replace the accepted IDs", async () => {
  const { runs } = mock(async (_url, { method }) => method === "POST" ? result({})
    : result({ turnId: "33333333-3333-4333-8333-333333333333", state: "COMPLETED",
      reply: "Different turn", assistantMessageId: "102" }));
  const started = await runs.start("Mismatch");
  const sent = await runs.send(started.runId, "One");
  assert.equal(sent.turnId, turnId);
  assert.equal(sent.reply, null);
  assert.match(sent.blockedReason, /mismatched evidence IDs/);
});

test("one local run owns the thread across sessions until end and blocked runs cannot release it", async () => {
  const { runs } = mock(async () => assert.fail("Only profile reads are expected"));
  const owner = await runs.start("Owner", "A");
  for (const session of ["B", "C"]) {
    const blocked = await runs.start("Contender", session);
    assert.equal(blocked.state, "blocked");
    assert.ok(blocked.blockedReason.includes(owner.runId));
    await runs.end(blocked.runId);
  }
  await runs.end(owner.runId);
  const successor = await runs.start("Successor", "C");
  assert.equal(successor.state, "active");
  assert.equal(successor.conversationId, owner.conversationId);
});

test("in-flight turns reject concurrent sends and end; session close aborts the wait and releases", async () => {
  let posted;
  const postSeen = new Promise(resolve => { posted = resolve; });
  const { runs } = mock(async (_url, { method }) => {
    if (method === "POST") posted();
    return result({});
  }, config, { pollIntervalMs: 100 });
  const started = await runs.start("Close", "A");
  const waiting = runs.send(started.runId, "One");
  await postSeen;
  await assert.rejects(runs.send(started.runId, "Two"), /already in progress/);
  await assert.rejects(runs.end(started.runId), /already in progress/);
  const [ended] = await runs.closeSession("A");
  assert.equal((await waiting).state, "blocked");
  assert.equal(ended.state, "blocked");
  assert.match(ended.blockedReason, /session closed before end/);
  assert.throws(() => runs.transcript(started.runId), /Unknown runId/);
  assert.equal((await runs.start("Next run", "B")).state, "active");
});

test("a session closed during account lookup cannot retain a thread reservation", async () => {
  const runs = new TextConversationRuns(config, async (_url, { signal }) => {
    await delay(5, undefined, { signal });
    return Response.json({ threadId, profile: {} });
  });
  const starting = runs.start("Close during start", "A");
  await runs.closeSession("A");
  assert.equal((await starting).state, "blocked");
  assert.equal((await runs.start("Next run", "B")).state, "active");
});

test("run transcript is immutable from callers and ended handles reject new messages", async () => {
  const { runs } = mock(async () => result({ state: "COMPLETED", reply: "Hello", assistantMessageId: "101" }));
  const started = await runs.start("Check");
  await assert.rejects(runs.send(started.runId, " "), /nonblank/);
  await runs.send(started.runId, "One");
  runs.transcript(started.runId).transcript[0].text = "edited";
  assert.equal(runs.transcript(started.runId).transcript[0].text, "One");
  await runs.end(started.runId);
  await assert.rejects(runs.send(started.runId, "Two"), /ended/);
});

test("registered close chains the previous hook and evicts its local session", async () => {
  const { runs } = mock(async () => assert.fail("Only profile reads are expected"));
  let previousCalled = false;
  const tools = new Map();
  const server = { server: { onclose: () => { previousCalled = true; } },
    tool(name, _description, _schema, callback) { tools.set(name, callback); } };
  registerTextTools(server, runs, "A");
  const data = await tools.get("text_conversation_start")({ scenario: "A", environment: "DEV" });
  const { runId } = JSON.parse(data.content[0].text);
  await server.server.onclose();
  assert.equal(previousCalled, true);
  assert.throws(() => runs.transcript(runId), /Unknown runId/);
  assert.equal((await tools.get("text_conversation_start")({ scenario: "Closed", environment: "DEV" })).isError, true);
});

test("stdio registers text and QA setup tools and returns a blocked start when evidence is unconfigured", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"],
    env: { ...process.env, MCP_TRANSPORT: "stdio", EVIDENCE_DEV_BACKEND_URL: "", EVIDENCE_DEV_BACKEND_TOKEN: "" } });
  const client = new Client({ name: "qa-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    for (const name of ["text_conversation_start", "text_conversation_send", "text_conversation_transcript",
      "text_conversation_end", "qa_text_profile_get", "qa_text_bba_contacts_search",
      "qa_text_active_document_get", "qa_text_turn_actions_list", "qa_profile_update", "qa_contacts_list",
      "qa_contact_create", "qa_contact_update", "qa_contact_delete", "qa_text_conversation_reset"]) {
      assert.ok(tools.some(tool => tool.name === name), name);
    }
    const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
    const started = await call("text_conversation_start", { scenario: "Check availability" });
    assert.equal(started.state, "blocked");
    assert.match(started.blockedReason, /EVIDENCE_DEV_BACKEND_URL/);
    assert.equal((await call("text_conversation_end", { runId: started.runId })).state, "blocked");
  } finally {
    await client.close();
  }
});

test("closing another session evicts its blocked run without releasing the owning session", async () => {
  const { runs } = mock(async () => assert.fail("Only profile reads are expected"));
  const owner = await runs.start("Owner's session", "owner");
  const other = await runs.start("Blocked session", "other");
  const [closed] = await runs.closeSession("other");
  assert.equal(closed.runId, other.runId);
  assert.throws(() => runs.transcript(other.runId), /Unknown runId/);
  assert.equal(runs.transcript(owner.runId).state, "active");
  assert.equal((await runs.start("Still needs the reservation", "third")).state, "blocked");
});

test("end keeps only the latest 20 bounded logs without stripping transcript entries", async () => {
  const { runs } = mock(async () => result({ state: "COMPLETED", reply: "Hello", assistantMessageId: "101" }));
  const started = await runs.start("Long conversation");
  for (let index = 0; index < 15; index++) await runs.send(started.runId, `Message ${index}`);
  const ended = await runs.end(started.runId);
  assert.equal(ended.logs.length, 20);
  assert.ok(ended.logs.every(log => log.message.length <= 500));
  assert.equal(ended.transcript.length, 30);
});
