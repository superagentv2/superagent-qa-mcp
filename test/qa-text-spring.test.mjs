import assert from "node:assert/strict";
import { test } from "node:test";
import { TextConversationRuns, registerTextTools } from "../dist/qa-run/text-tools.js";

const config = { backendUrl: "https://spring.invalid/api/", backendToken: "evidence-token" };
const threadId = "11111111-1111-4111-8111-111111111111";
const turnId = "22222222-2222-4222-8222-222222222222";
const userMessageId = "9007199254740993";
const assistantMessageId = "9007199254740994";
const cardId = "9007199254740995";
const pendingTurn = { threadId, turnId, userMessageId, assistantMessageId: null,
  state: "QUEUED", reply: null, lastEventSeq: 0 };
const completeTurn = { ...pendingTurn, assistantMessageId, state: "COMPLETED",
  reply: "Spring reply", lastEventSeq: 2, toolCardIds: [cardId] };

function register(runs) {
  const server = {
    server: {},
    tools: new Map(),
    tool(name, description, schema, callback) {
      this.tools.set(name, { description, schema, callback });
    },
  };
  registerTextTools(server, runs);
  return server;
}

test("send enqueues a Spring turn once, polls it, and returns exact archived evidence IDs", async () => {
  const requests = [];
  const runs = new TextConversationRuns(config, async (url, init) => {
    requests.push({ url, ...init });
    if (url.pathname.endsWith("/profile")) return Response.json({ threadId, profile: {} });
    if (init.method === "POST") return Response.json(pendingTurn, { status: 202 });
    return Response.json(completeTurn);
  }, { pollIntervalMs: 1 });
  const start = await runs.start("BBA workbook");
  assert.equal(start.conversationId, threadId);
  const reply = await runs.send(start.runId, "Tell me about a BBA.");
  assert.equal(reply.state, "active");
  assert.equal(reply.reply, completeTurn.reply);
  assert.equal(reply.turnStatus, "COMPLETED");
  assert.equal(reply.turnId, turnId);
  assert.equal(reply.userMessageId, userMessageId);
  assert.equal(reply.assistantMessageId, assistantMessageId);
  assert.deepEqual(reply.toolCardIds, [cardId]);
  assert.equal(reply.lastEventSeq, 2);
  assert.deepEqual(requests.map(r => [r.method, r.url.pathname, r.url.searchParams.get("threadId")]), [
    ["GET", "/api/v1/qa/text/profile", null],
    ["POST", "/api/v1/qa/text/turns", threadId],
    ["GET", "/api/v1/qa/text/turns/" + turnId, threadId],
  ]);
  assert.ok(requests.every(r => r.headers["X-QA-Evidence-Token"] === "evidence-token" && r.redirect === "error"));
  const body = JSON.parse(requests[1].body);
  assert.match(body.clientMessageId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(Object.keys(body).sort(), ["clientMessageId", "message"]);
  assert.equal(body.message, "Tell me about a BBA.");
  assert.deepEqual(runs.transcript(start.runId).transcript.map(turn => turn.role), ["user", "assistant"]);
  assert.equal((await runs.end(start.runId)).state, "ended");
  assert.equal(requests.length, 3);
});

test("QA account reads forward optional thread and cursor without changing the backend contract", async () => {
  const requests = [];
  const runs = new TextConversationRuns(config, async (url, init) => {
    requests.push({ url, ...init });
    return Response.json({ threadId, turnId, items: [{ status: "completed" }], nextCursor: null });
  });
  const server = register(runs);
  const tool = server.tools.get("qa_text_turn_actions_list");
  assert.equal(tool.description, "Read recorded tool actions and outcomes for a QA turn.");
  const response = await tool.callback({ environment: "DEV", threadId, turnId, cursor: "a/b &=" });
  assert.deepEqual(JSON.parse(response.content[0].text).items, [{ status: "completed" }]);
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].url.pathname, "/api/v1/qa/text/turns/" + turnId + "/actions");
  assert.equal(requests[0].url.searchParams.get("threadId"), threadId);
  assert.equal(requests[0].url.searchParams.get("cursor"), "a/b &=");
});

test("all QA reads are GET requests and reject a response exceeding 64 KiB", async () => {
  const requests = [];
  const runs = new TextConversationRuns(config, async (url, init) => {
    requests.push({ url, ...init });
    if (url.pathname.endsWith("/profile")) return Response.json({ threadId, profile: { large: "é".repeat(32769) } });
    return Response.json({ threadId, nextCursor: "next" });
  });
  const server = register(runs);
  const profile = await server.tools.get("qa_text_profile_get").callback({ environment: "DEV" });
  assert.equal(profile.isError, true);
  assert.match(profile.content[0].text, /exceeded 64 KiB/);
  const contacts = await server.tools.get("qa_text_bba_contacts_search")
    .callback({ environment: "DEV", threadId, query: "Case & Co" });
  assert.equal(contacts.isError, undefined);
  const active = await server.tools.get("qa_text_active_document_get")
    .callback({ environment: "DEV", threadId, cursor: "previous" });
  assert.equal(JSON.parse(active.content[0].text).nextCursor, "next");
  assert.deepEqual(requests.map(r => r.method), ["GET", "GET", "GET"]);
  assert.equal(requests[1].url.searchParams.get("query"), "Case & Co");
  assert.equal(requests[2].url.searchParams.get("cursor"), "previous");
});

test("account evidence preserves outcome metadata while redacting credential-bearing fields", async () => {
  const runs = new TextConversationRuns(config, async () => Response.json({
    threadId, turnId, nextCursor: "cursor", truncated: true, omittedEvents: 5,
    items: [{ status: "completed", payload: { authorization: "Bearer leaked123", text: "Bearer leaked456" } }],
  }));
  const read = register(runs).tools.get("qa_text_turn_actions_list");
  const response = await read.callback({ environment: "DEV", turnId });
  assert.doesNotMatch(response.content[0].text, /leaked/);
  const value = JSON.parse(response.content[0].text);
  assert.equal(value.items[0].status, "completed");
  assert.equal(value.items[0].payload.authorization, "[redacted]");
  assert.equal(value.omittedEvents, 5);
  assert.equal(value.truncated, true);
  assert.equal(value.nextCursor, "cursor");
});
