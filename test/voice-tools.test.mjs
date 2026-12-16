import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { VoiceCallManager } from "../dist/voice/call-manager.js";
import { NodeVoiceClient } from "../dist/voice/livekit-client.js";
import { registerVoiceTools } from "../dist/voice/voice-tools.js";

const config = { backendUrl: "https://spring.invalid/api", apiKey: "secret-test-key", userId: "qa-user", timeZone: "Africa/Tunis" };
const turn = (identity, text) => ({ type: "text", identity, text, at: new Date().toISOString() });
const noLimit = { reserve: async () => null, status: async () => ({ enforced: true, used: 0, limit: 6, windowMinutes: 120, nextFreeSlotUtc: null, uncountedInWindow: 0 }) };
const noCost = async () => undefined;
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(options = {}) {
  const requests = [];
  let emit;
  let disconnected = 0;
  const client = {
    async connect() {
      if (options.connect) return options.connect(emit);
      emit({ type: "participant", identity: "legacy", connected: true });
      emit(turn("legacy", "Hello"));
      emit({ type: "idle", identity: "legacy" });
    },
    async sendText(text) {
      if (options.send) return options.send(emit, text);
      emit(turn("legacy", "Reply"));
      emit({ type: "idle", identity: "legacy" });
    },
    async disconnect() { disconnected++; if (options.disconnectError) throw new Error("secret cleanup error"); emit({ type: "disconnect" }); },
  };
  const request = async (url, init) => {
    requests.push({ url, ...init });
    if (url.endsWith("/token")) {
      if (options.tokenError) return new Response("secret backend detail", { status: 401 });
      return Response.json({ token: "secret-livekit-token", url: "wss://rtc.invalid", roomName: "room-123" });
    }
    assert.fail("Only the token endpoint should be requested");
  };
  const calls = new VoiceCallManager(options.config ?? config, async cb => { emit = cb; return client; }, request, options.budget ?? noLimit, options.cost ?? noCost);
  return { calls, requests, client, emit: event => emit(event), disconnected: () => disconnected };
}

test("ordinary call uses the API key and marks the QA origin; hang-up returns interaction evidence", async () => {
  const f = fixture();
  const started = await f.calls.start("lease smoke");
  assert.equal(started.greeting, "Hello");
  assert.deepEqual(JSON.parse(f.requests[0].body), { userId: "qa-user", participantName: "User", timeZone: "Africa/Tunis", origin: "qa_mcp" });
  assert.equal(f.requests[0].headers["X-API-Key"], config.apiKey);
  assert.equal(f.requests[0].headers.Authorization, undefined);
  const response = await f.calls.send(started.callId, "I need a lease");
  assert.equal(response.reply, "Reply");
  const result = await f.calls.hangUp(started.callId);
  assert.equal(result.state, "ended");
  assert.deepEqual(Object.keys(result).sort(), ["callId", "environment", "logs", "state", "transcript"]);
  assert.deepEqual(result.transcript.map(t => t.role), ["assistant", "user", "assistant"]);
  assert.equal(result.transcript[0].agent, "legacy");
  assert.equal(f.disconnected(), 1);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(await f.calls.hangUp(started.callId), result);
  assert.doesNotMatch(JSON.stringify(result), /secret-test-key|secret-livekit-token/);
});

test("caller stays in same room through handoff; replacement turns have identity and inferred v2 marker", async () => {
  const f = fixture({ send: async emit => {
    emit({ type: "participant", identity: "v2", connected: true });
    emit({ type: "participant", identity: "legacy", connected: false });
    emit(turn("v2", "Let us prepare your lease"));
    emit({ type: "idle", identity: "v2" });
  } });
  const start = await f.calls.start();
  const reply = await f.calls.send(start.callId, "Please prepare a lease");
  assert.equal(reply.turns[0].agent, "v2");
  assert.equal(reply.turns[0].agentIdentity, "v2");
  assert.deepEqual(reply.handoffs.map(h => [h.from, h.to, h.evidence]), [["legacy", "v2", "observed-participant-replacement"]]);
  assert.ok(reply.handoffs[0].at);
  assert.equal(f.requests.length, 1);
  assert.equal(f.disconnected(), 0);
  await f.calls.hangUp(start.callId);
});

test("joining v2 candidate alone does not claim a successful handoff", async () => {
  const f = fixture();
  const { callId } = await f.calls.start();
  f.emit({ type: "participant", identity: "candidate", connected: true });
  f.emit({ type: "participant", identity: "candidate", connected: false });
  const transcript = f.calls.transcript(callId);
  assert.deepEqual(transcript.handoffs, []);
  assert.equal(transcript.transcript[0].agent, "legacy");
  transcript.transcript.length = 0;
  assert.equal(f.calls.transcript(callId).transcript.length, 1);
  await f.calls.close();
});

test("send waits for complete text AND idle, not first sentence or unrelated participant idle", async () => {
  const f = fixture({ send: async emit => { emit(turn("legacy", "First sentence")); } });
  const { callId } = await f.calls.start();
  let resolved = false;
  const reply = f.calls.send(callId, "Hello").then(value => { resolved = true; return value; });
  await tick();
  assert.equal(resolved, false);
  f.emit({ type: "idle", identity: "candidate" });
  await tick();
  assert.equal(resolved, false);
  f.emit(turn("legacy", "Second sentence"));
  f.emit({ type: "idle", identity: "legacy" });
  assert.equal((await reply).reply, "First sentence\nSecond sentence");
  await f.calls.close();
});

test("cancellation and errors remain blocked on hang-up", async () => {
  for (const mode of ["cancel", "error"]) {
    const f = fixture({ send: async () => {} });
    const { callId } = await f.calls.start();
    const controller = new AbortController();
    const pending = f.calls.send(callId, "Hello", controller.signal);
    await tick();
    if (mode === "cancel") controller.abort();
    else f.emit(mode === "disconnect" ? { type: "disconnect" } : { type: "error", message: "Agent audio subscription failed" });
    const result = await pending;
    assert.equal(result.status, "blocked");
    assert.ok(result.blockedReason);
    assert.equal((await f.calls.hangUp(callId)).state, "blocked");
    assert.equal(f.disconnected(), 1);
  }
});

test("config/auth failure is blocked and redacts server body", async () => {
  const noConfig = fixture({ config: { ...config, apiKey: "" } });
  assert.equal((await noConfig.calls.start()).status, "blocked");
  assert.equal(noConfig.requests.length, 0);
  const unauth = fixture({ tokenError: true });
  const result = await unauth.calls.start();
  assert.equal(result.status, "blocked");
  assert.match(result.blockedReason, /HTTP 401/);
  assert.doesNotMatch(JSON.stringify(result), /secret backend detail/);

});

test("one operation per call; call IDs are scoped to manager; close cleans active call", async () => {
  const f = fixture({ send: async () => {} });
  const { callId } = await f.calls.start();
  await assert.rejects(f.calls.start(), /Hang up/);
  assert.throws(() => fixture().calls.transcript(callId), /Unknown callId/);
  const pending = f.calls.send(callId, "one");
  await assert.rejects(f.calls.send(callId, "two"), /in progress/);
  await f.calls.close();
  assert.equal((await pending).status, "blocked");
});

class FakeRoom extends EventEmitter {
  remoteParticipants = new Map();
  handlers = new Map();
  localParticipant = { sendText: async (...args) => { this.sent = args; } };
  registerTextStreamHandler(topic, handler) { this.handlers.set(topic, handler); }
  async connect(...args) { this.connectedWith = args; }
  async disconnect() { this.emit("disconnected", 0); }
}
const audio = () => ({ kind: 1, setSubscribed(value) { this.subscribed = value; } });
const agent = (identity, publication = audio()) => ({ identity, kind: 4, attributes: { "lk.agent.state": "listening" }, trackPublications: new Map([["audio", publication]]) });

test("Node adapter subscribes existing/new agent audio only, never publishes mic, and broadcasts lk.chat", async () => {
  const room = new FakeRoom();
  const old = agent("legacy");
  room.remoteParticipants.set(old.identity, old);
  const events = [];
  const client = new NodeVoiceClient(room, event => events.push(event), 1, 4);
  await client.connect("wss://rtc.invalid", "token");
  assert.deepEqual(room.connectedWith[2], { autoSubscribe: false, dynacast: false });
  assert.equal(old.trackPublications.get("audio").subscribed, true);
  const next = agent("v2");
  room.emit("participantConnected", next);
  const laterAudio = audio();
  room.emit("trackPublished", laterAudio, next);
  assert.equal(laterAudio.subscribed, true);
  assert.equal(next.trackPublications.get("audio").subscribed, true);
  const camera = { ...audio(), kind: 2 };
  room.emit("trackPublished", camera, next);
  assert.equal(camera.subscribed, undefined);
  await client.sendText("Hello");
  assert.deepEqual(room.sent, ["Hello", { topic: "lk.chat" }]);
  await client.disconnect();
  assert.equal(room.eventNames().length, 0);
});

test("Node adapter ignores caller transcription, deduplicates streams, and waits for stream close before idle", async () => {
  const room = new FakeRoom();
  const old = agent("legacy");
  room.remoteParticipants.set(old.identity, old);
  const events = [];
  const client = new NodeVoiceClient(room, event => events.push(event), 1, 4);
  await client.connect("url", "token");
  events.length = 0;
  let complete;
  let closed = 0;
  const reader = { info: { streamId: "s1", timestamp: Date.now() },
    readAll: () => new Promise(resolve => { complete = resolve; }), close: async () => { closed++; } };
  const handler = room.handlers.get("lk.transcription");
  handler(reader, { identity: "qa-user" });
  assert.equal(closed, 1);
  handler(reader, { identity: "legacy" });
  handler(reader, { identity: "legacy" });
  assert.equal(closed, 2);
  room.emit("participantAttributesChanged", { "lk.agent.state": "listening" }, old);
  assert.deepEqual(events, [{ type: "busy", identity: "legacy", speech: true }]);
  complete("Complete reply");
  await tick();
  assert.deepEqual(events.map(e => e.type), ["busy", "text", "idle"]);
  assert.equal(events[1].text, "Complete reply");
  await client.disconnect();
});

test("tool surface has only requested inputs and cleanup on MCP close", async () => {
  const registered = new Map();
  const server = { server: {}, tool: (name, description, schema, callback) => registered.set(name, { schema, callback }) };
  const f = fixture();
  registerVoiceTools(server, f.calls);
  assert.deepEqual([...registered.keys()], ["voice_call_budget", "voice_call_start", "voice_call_send_text", "voice_call_transcript", "voice_call_hang_up"]);
  assert.deepEqual(Object.keys(registered.get("voice_call_start").schema), ["scenario", "environment", "workflow", "documentId", "dealId", "parentCounterId"]);
  assert.deepEqual(Object.keys(registered.get("voice_call_send_text").schema), ["callId", "text"]);
  assert.deepEqual(Object.keys(registered.get("voice_call_hang_up").schema), ["callId"]);
  const result = await registered.get("voice_call_start").callback({}, { signal: new AbortController().signal });
  assert.ok(JSON.parse(result.content[0].text).callId);
  assert.deepEqual(JSON.parse(f.requests[0].body), { userId: "qa-user", participantName: "User", timeZone: "Africa/Tunis", origin: "qa_mcp" });
  server.server.onclose();
  await tick();
  assert.equal(f.disconnected(), 1);
});

async function connectVoiceTools(t, calls) {
  const server = new McpServer({ name: "voice-test", version: "1.0.0" });
  registerVoiceTools(server, calls);
  const client = new Client({ name: "voice-test-client", version: "1.0.0" });
  t.after(async () => { await client.close(); await server.close(); });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const draftId = "abcd1234-5678-4234-9234-abcdef123456";
const dealId = "abcd1234-5678-4234-9234-abcdef123457";
const parentCounterId = "abcd1234-5678-4234-9234-abcdef123458";
for (const [workflow, optionalIds, appFields] of [
  ["lease", {}, { workflow: "lease", action: "edit", documentId: draftId }],
  ["purchase", { dealId }, { initialAction: "EDIT_CONTRACT", contractId: draftId, dealId }],
  ["bba", { dealId }, { initialAction: "EDIT_BBA", contractId: draftId, dealId }],
  ["tra", { dealId }, {
    initialAction: "EDIT_TRA", contractId: draftId, dealId, productFamily: "LEASE", workflow: "tra", action: "edit", documentId: draftId,
  }],
  ["lease_counter_offer", { dealId, parentCounterId }, {
    initialAction: "EDIT_COUNTER_OFFER", contractId: draftId, dealId, parentCounterId,
    productFamily: "LEASE", workflow: "lease_counter_offer", action: "edit", documentId: draftId,
  }],
  ["purchase_counter_offer", { dealId, parentCounterId }, {
    initialAction: "EDIT_COUNTER_OFFER", contractId: draftId, dealId, parentCounterId,
  }],
  ["purchase_counter_offer", {}, { initialAction: "EDIT_COUNTER_OFFER", contractId: draftId }],
]) {
  const label = optionalIds.dealId ? workflow : `${workflow} without optional IDs`;
  test(`voice start matches the app token body for ${label}`, async t => {
    const f = fixture();
    const client = await connectVoiceTools(t, f.calls);
    const result = await client.callTool({ name: "voice_call_start", arguments: { workflow, documentId: draftId, ...optionalIds } });
    assert.equal(result.isError, undefined);
    assert.deepEqual(JSON.parse(f.requests[0].body), {
      userId: "qa-user", participantName: "User", timeZone: "Africa/Tunis", origin: "qa_mcp",
      ...appFields,
      ...(workflow !== "lease" && { modeStyle: "fast", initLlmProvider: "openai", initLlmModel: "gpt-4.1-mini" }),
    });
  });
}

test("invalid voice start entries never request a token or reserve budget", async t => {
  let reservations = 0;
  const f = fixture({ budget: { ...noLimit, reserve: async () => { reservations++; return null; } } });
  const client = await connectVoiceTools(t, f.calls);
  for (const [args, message] of [
    [{ documentId: draftId }, /requires both workflow and documentId/],
    [{ workflow: "bba" }, /requires both workflow and documentId/],
    [{ workflow: "bba", documentId: " " }, /requires both workflow and documentId/],
    [{ workflow: "bba", documentId: draftId, parentCounterId }, /only supported for counter-offer drafts/],
    [{ workflow: "lease", documentId: "draft" }, /must be the Lease API leaseId UUID/],
    [{ workflow: "lease", documentId: draftId, parentCounterId }, /only supported for counter-offer drafts/],
    [{ workflow: "purchase", documentId: "draft" }, /must be a UUID/],
    [{ workflow: "purchase_counter_offer", documentId: "draft" }, /must be a UUID/],
    [{ workflow: "unknown" }, /workflow/],
    [{ workflow: "bba", documentId: 7 }, /documentId/],
  ]) {
    const result = await client.callTool({ name: "voice_call_start", arguments: args });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, message);
  }
  assert.equal(f.requests.length, 0);
  assert.equal(reservations, 0);
});

test("a connection completing after cancellation is immediately disconnected", async () => {
  const room = new FakeRoom();
  let connected;
  let disconnects = 0;
  room.connect = () => new Promise(resolve => { connected = resolve; });
  room.disconnect = async () => { disconnects++; };
  const client = new NodeVoiceClient(room, () => {}, 1, 4);
  const joining = client.connect("url", "token");
  await client.disconnect();
  connected();
  await assert.rejects(joining, /cancelled/);
  assert.equal(disconnects, 2);
});

test("MCP close during token request prevents any later room connection", async () => {
  let tokenReady;
  let factories = 0;
  const request = () => new Promise(resolve => { tokenReady = resolve; });
  const calls = new VoiceCallManager(config, async () => { factories++; throw new Error("Must not create RTC"); }, request, noLimit, noCost);
  const pending = calls.start();
  await tick();
  await calls.close();
  tokenReady(Response.json({ token: "token", url: "wss://rtc.invalid", roomName: "room" }));
  const result = await pending;
  assert.equal(result.status, "blocked");
  assert.equal(factories, 0);
});

test("MCP close and pending-send cleanup disconnect only once", async () => {
  const f = fixture({ send: async () => {} });
  const { callId } = await f.calls.start();
  const pending = f.calls.send(callId, "waiting");
  await tick();
  await f.calls.close();
  await pending;
  assert.equal(f.disconnected(), 1);
});


test("remote end after assistant speech resolves pending send and ends without a second disconnect", async () => {
  const f = fixture({ send: async emit => { emit(turn("legacy", "Goodbye")); } });
  const { callId } = await f.calls.start();
  const pending = f.calls.send(callId, "Bye");
  await tick();
  f.emit({ type: "disconnect" });
  const reply = await pending;
  assert.equal(reply.reply, "Goodbye");
  assert.equal(f.calls.transcript(callId).active, false);
  assert.equal((await f.calls.send(callId, "after end")).status, "ended");
  assert.equal(f.calls.transcript(callId).blockedReason, undefined);
  const result = await f.calls.hangUp(callId);
  assert.equal(result.state, "ended");
  assert.equal(f.disconnected(), 0);
  assert.deepEqual(await f.calls.hangUp(callId), result);
});

test("remote end after greeting with no new reply resolves received evidence", async () => {
  const f = fixture({ send: async () => {} });
  const { callId } = await f.calls.start();
  const pending = f.calls.send(callId, "Bye");
  await tick();
  f.emit({ type: "disconnect" });
  assert.equal((await pending).reply, "");
  assert.equal((await f.calls.hangUp(callId)).state, "ended");
  assert.equal(f.disconnected(), 0);
});

test("disconnect before any assistant speech remains blocked", async () => {
  const f = fixture({ connect: async emit => {
    emit({ type: "participant", identity: "legacy", connected: true });
    emit({ type: "disconnect" });
  } });
  const result = await f.calls.start();
  assert.equal(result.status, "blocked");
  assert.match(result.blockedReason, /disconnected/);
  assert.equal((await f.calls.hangUp(result.callId)).state, "blocked");
});

test("overlapping v2 speech is attributed immediately and handoff appears when legacy leaves", async () => {
  const f = fixture();
  const { callId } = await f.calls.start();
  f.emit({ type: "participant", identity: "v2", connected: true });
  f.emit(turn("v2", "I am ready"));
  const before = f.calls.transcript(callId);
  assert.equal(before.transcript.at(-1).agent, "v2");
  assert.equal(before.transcript.at(-1).attribution, "observed-participant-replacement");
  assert.deepEqual(before.handoffs, []);
  f.emit({ type: "participant", identity: "legacy", connected: false });
  const after = f.calls.transcript(callId);
  assert.deepEqual(after.handoffs.map(h => [h.from, h.to]), [["legacy", "v2"]]);
  assert.ok(after.logs.some(log => /inferred/.test(log.message)));
  f.emit(turn("v2", "Next turn"));
  assert.equal(f.calls.transcript(callId).handoffs.length, 1);
  await f.calls.close();
});

test("start failures retain only sanitized failure categories", async () => {
  const secret = "wss://private.invalid/?token=never-log-me";
  const token = fixture({ tokenError: true });
  const connect = fixture({ connect: async () => { throw new Error(secret); } });
  const ready = fixture({ connect: async emit => { emit({ type: "error", message: "Agent unavailable" }); } });
  const cancelled = fixture();
  const controller = new AbortController();
  controller.abort(new Error(secret));
  for (const [f, category, signal] of [[token, "token_request_failed"], [connect, "livekit_connect_failed"],
    [ready, "agent_not_ready"], [cancelled, "cancelled", controller.signal]]) {
    const result = await f.calls.start(undefined, signal);
    assert.equal(result.status, "blocked");
    assert.ok(result.logs.some(log => log.message.includes(category)), category);
    assert.doesNotMatch(JSON.stringify(result), /private.invalid|never-log-me|secret-livekit-token|rtc.invalid/);
  }
});

test("sendText rejecting on remote end still returns received speech", async () => {
  const f = fixture({ send: async emit => {
    emit(turn("legacy", "Goodbye"));
    emit({ type: "disconnect" });
    throw new Error("Room closed");
  } });
  const { callId } = await f.calls.start();
  const result = await f.calls.send(callId, "Bye");
  assert.equal(result.reply, "Goodbye");
  assert.equal((await f.calls.hangUp(callId)).state, "ended");
  assert.equal(f.disconnected(), 0);
});


test("intentional hang-up without assistant speech succeeds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const f = fixture({ connect: async emit => {
    emit({ type: "participant", identity: "legacy", connected: true });
    emit({ type: "idle", identity: "legacy" });
  } });
  const starting = f.calls.start();
  await tick();
  t.mock.timers.tick(15000);
  const { callId } = await starting;
  const result = await f.calls.hangUp(callId);
  assert.equal(result.state, "ended");
  assert.deepEqual(result.transcript, []);
  assert.deepEqual(Object.keys(result).sort(), ["callId", "environment", "logs", "state", "transcript"]);
});

test("intentional hang-up releases a pending send without adding a blocker", async () => {
  const f = fixture({ send: async () => {} });
  const { callId } = await f.calls.start();
  const pending = f.calls.send(callId, "Waiting");
  await tick();
  const result = await f.calls.hangUp(callId);
  assert.equal(result.state, "ended");
  assert.equal((await pending).reply, "");
  assert.equal((await f.calls.hangUp(callId)).state, "ended");
});

test("cleanup failure returns a short blocker and only interaction keys", async () => {
  const f = fixture({ disconnectError: true });
  const { callId } = await f.calls.start();
  const result = await f.calls.hangUp(callId);
  assert.equal(result.state, "blocked");
  assert.match(result.blockedReason, /disconnect failed/);
  assert.deepEqual(Object.keys(result).sort(), ["blockedReason", "callId", "environment", "logs", "state", "transcript"]);
  assert.doesNotMatch(JSON.stringify(result), /secret cleanup error/);
});

test("voice results retain at most 20 capped logs and stay below the result budget", async () => {
  const f = fixture();
  const { callId } = await f.calls.start("scenario".repeat(10000));
  for (let index = 0; index < 40; index++) {
    f.emit({ type: "error", message: `${index}:` + "huge-log-message".repeat(10000) });
  }
  const sent = await f.calls.send(callId, "Hello");
  const transcript = f.calls.transcript(callId);
  const ended = await f.calls.hangUp(callId);
  for (const result of [sent, transcript, ended]) {
    assert.equal(result.logs.length, 20);
    assert.ok(result.logs.every(log => log.message.length <= 500));
    assert.ok(result.blockedReason.length <= 500);
    assert.ok(JSON.stringify(result).length < 20000, JSON.stringify(result).length);
  }
  assert.match(ended.logs[0].message, /^20:/);
  console.log(`voice end result budget: ${JSON.stringify(ended).length} characters`);
});

test("hang-up tool takes only callId and marks cleanup failures as tool errors", async () => {
  for (const disconnectError of [false, true]) {
    const registered = new Map();
    const server = { server: {}, tool: (name, description, schema, callback) => registered.set(name, { schema, callback }) };
    const f = fixture({ disconnectError });
    registerVoiceTools(server, f.calls);
    const { callId } = await f.calls.start();
    const tool = registered.get("voice_call_hang_up");
    assert.deepEqual(Object.keys(tool.schema), ["callId"]);
    const response = await tool.callback({ callId });
    const result = JSON.parse(response.content[0].text);
    assert.equal(result.state, disconnectError ? "blocked" : "ended");
    assert.equal(Boolean(response.isError), disconnectError);
    assert.deepEqual(Object.keys(result).sort(), disconnectError
      ? ["blockedReason", "callId", "environment", "logs", "state", "transcript"]
      : ["callId", "environment", "logs", "state", "transcript"]);
  }
});

test("Node stream opened before publish stays out of the send reply when it completes later", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const room = new FakeRoom();
  const old = agent("legacy");
  room.remoteParticipants.set(old.identity, old);
  const calls = new VoiceCallManager(config, async emit => new NodeVoiceClient(room, emit, 1, 4),
    async () => Response.json({ token: "token", url: "wss://rtc.invalid", roomName: "room" }), noLimit, noCost);
  const starting = calls.start();
  await tick();
  const handler = room.handlers.get("lk.transcription");
  let finishGreeting;
  handler({ info: { streamId: "late-greeting", timestamp: Date.now() },
    readAll: () => new Promise(resolve => { finishGreeting = resolve; }), close: async () => {} }, { identity: "legacy" });
  t.mock.timers.tick(15000);
  await tick();
  let started;
  try {
    started = await Promise.race([starting, Promise.resolve(null)]);
    assert.ok(started, "open greeting stream must not hide the completion deadline");
    assert.equal(started.greeting, null);
  } catch (error) { await calls.close(); throw error; }
  const { callId } = started;
  let finished = false;
  const pending = calls.send(callId, "My question").then(value => { finished = true; return value; });
  finishGreeting("Pre-send greeting");
  await tick();
  try {
    assert.equal(finished, false, "pre-send speech must not satisfy the send");
    handler({ info: { streamId: "real-reply", timestamp: Date.now() },
      readAll: async () => "Actual reply", close: async () => {} }, { identity: "legacy" });
    const result = await pending;
    assert.equal(result.reply, "Actual reply");
    assert.deepEqual(result.turns.map(turn => turn.text), ["Actual reply"]);
    assert.deepEqual(calls.transcript(callId).transcript.map(turn => turn.text), ["My question", "Pre-send greeting", "Actual reply"]);
  } finally { await calls.hangUp(callId); }
});

test("Node adapter emits busy when streams open or an agent leaves listening", async () => {
  const room = new FakeRoom();
  const old = agent("legacy");
  room.remoteParticipants.set(old.identity, old);
  const events = [];
  const client = new NodeVoiceClient(room, event => events.push(event), 1, 4);
  await client.connect("url", "token");
  events.length = 0;
  room.emit("participantAttributesChanged", { "lk.agent.state": "speaking" }, old);
  assert.deepEqual(events, [{ type: "busy", identity: "legacy", speech: true }]);
  events.length = 0;
  let finish;
  room.handlers.get("lk.transcription")({ info: { streamId: "open", timestamp: Date.now() },
    readAll: () => new Promise(resolve => { finish = resolve; }), close: async () => {} }, { identity: "legacy" });
  assert.deepEqual(events, [{ type: "busy", identity: "legacy", speech: true }]);
  finish("Speech");
  await tick();
  await client.disconnect();
});

test("busy events invalidate idle readiness until the agent is idle again", async () => {
  const f = fixture({ connect: async emit => {
    emit({ type: "participant", identity: "legacy", connected: true });
    emit({ type: "idle", identity: "legacy" });
    emit({ type: "busy", identity: "legacy" });
  } });
  let finished = false;
  const pending = f.calls.start().then(value => { finished = true; return value; });
  await tick();
  try {
    assert.equal(finished, false);
    f.emit(turn("legacy", "Greeting"));
    f.emit({ type: "idle", identity: "legacy" });
    assert.equal((await pending).greeting, "Greeting");
  } finally { await f.calls.close(); }
});

test("start returns greeting null only after 15 seconds ready with no assistant speech", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const f = fixture({ connect: async emit => {
    emit({ type: "participant", identity: "legacy", connected: true });
    emit({ type: "idle", identity: "legacy" });
  } });
  let completed = false;
  const starting = f.calls.start().then(result => { completed = true; return result; });
  await tick();
  assert.equal(completed, false);
  t.mock.timers.tick(14999);
  await tick();
  assert.equal(completed, false);
  t.mock.timers.tick(1);
  const started = await starting;
  assert.equal(started.greeting, null);
  assert.equal(started.status, undefined);
  await f.calls.hangUp(started.callId);
});

test("greeting completing within the 15-second window returns captured text", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const room = new FakeRoom();
  room.remoteParticipants.set("legacy", agent("legacy"));
  const calls = new VoiceCallManager(config, async emit => new NodeVoiceClient(room, emit, 1, 4),
    async () => Response.json({ token: "token", url: "wss://rtc.invalid", roomName: "room" }), noLimit, noCost);
  let completed = false;
  const starting = calls.start().then(result => { completed = true; return result; });
  await tick();
  t.mock.timers.tick(1000);
  let finish;
  room.handlers.get("lk.transcription")({ info: { streamId: "greeting", timestamp: Date.now() },
    readAll: () => new Promise(resolve => { finish = resolve; }), close: async () => {} }, { identity: "legacy" });
  t.mock.timers.tick(13999);
  await tick();
  assert.equal(completed, false);
  finish("Complete delayed greeting");
  const result = await starting;
  assert.equal(result.greeting, "Complete delayed greeting");
  await calls.hangUp(result.callId);
});

test("another agent listening does not start the initial agent readiness window", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const f = fixture({ connect: async emit => {
    emit({ type: "participant", identity: "legacy", connected: true });
    emit({ type: "participant", identity: "other", connected: true });
    emit({ type: "idle", identity: "other" });
  } });
  let completed = false;
  const starting = f.calls.start().then(result => { completed = true; return result; });
  await tick();
  t.mock.timers.tick(30000);
  await tick();
  assert.equal(completed, false);
  f.emit(turn("legacy", "Initial greeting"));
  f.emit({ type: "idle", identity: "legacy" });
  const result = await starting;
  assert.equal(result.greeting, "Initial greeting");
  await f.calls.hangUp(result.callId);
});

test("cancellation during greeting window stays blocked and clears its timer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const f = fixture({ connect: async emit => {
    emit({ type: "participant", identity: "legacy", connected: true });
    emit({ type: "idle", identity: "legacy" });
  } });
  const controller = new AbortController();
  const starting = f.calls.start(undefined, controller.signal);
  await tick();
  controller.abort();
  const result = await starting;
  assert.equal(result.status, "blocked");
  t.mock.timers.tick(15000);
  assert.equal(f.disconnected(), 1);
});

test("thinking during readiness window is not mistaken for a greeting stream", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const f = fixture({ connect: async emit => {
    emit({ type: "participant", identity: "legacy", connected: true });
    emit({ type: "idle", identity: "legacy" });
  } });
  const starting = f.calls.start();
  await tick();
  f.emit({ type: "busy", identity: "legacy", speech: false });
  t.mock.timers.tick(15000);
  const result = await starting;
  assert.equal(result.greeting, null);
  await f.calls.hangUp(result.callId);
});

test("MCP close during greeting window remains blocked after window expiry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const f = fixture({ connect: async emit => {
    emit({ type: "participant", identity: "legacy", connected: true });
    emit({ type: "idle", identity: "legacy" });
  } });
  const starting = f.calls.start();
  await tick();
  await f.calls.close();
  const result = await starting;
  assert.equal(result.status, "blocked");
  assert.equal(result.blockedReason, "MCP session closed");
  t.mock.timers.tick(15000);
  assert.equal(f.disconnected(), 1);
});

test("speaking then listening before transcription still waits for the completed greeting", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const room = new FakeRoom();
  const initial = agent("legacy");
  room.remoteParticipants.set("legacy", initial);
  const calls = new VoiceCallManager(config, async emit => new NodeVoiceClient(room, emit, 1, 4),
    async () => Response.json({ token: "token", url: "wss://rtc.invalid", roomName: "room" }), noLimit, noCost);
  let completed = false;
  const starting = calls.start().then(result => { completed = true; return result; });
  await tick();
  room.emit("participantAttributesChanged", { "lk.agent.state": "speaking" }, initial);
  room.emit("participantAttributesChanged", { "lk.agent.state": "listening" }, initial);
  await tick();
  try {
    assert.equal(completed, false, "listening without captured greeting text is incomplete");
    let finish;
    room.handlers.get("lk.transcription")({ info: { streamId: "late-header", timestamp: Date.now() },
      readAll: () => new Promise(resolve => { finish = resolve; }), close: async () => {} }, { identity: "legacy" });
    t.mock.timers.tick(14999);
    await tick();
    assert.equal(completed, false);
    finish("Captured greeting");
    const result = await starting;
    assert.equal(result.greeting, "Captured greeting");
    await calls.hangUp(result.callId);
  } finally { await calls.close(); }
});


test("readiness observed before connect returns cannot hide the greeting completion deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const f = fixture({ connect: async emit => {
    emit({ type: "participant", identity: "legacy", connected: true });
    emit({ type: "idle", identity: "legacy" });
    emit(turn("legacy", "Partial greeting"));
    emit({ type: "busy", identity: "legacy", speech: true });
  } });
  let completed = false;
  const starting = f.calls.start().then(result => { completed = true; return result; });
  await tick();
  t.mock.timers.tick(14999);
  await tick();
  assert.equal(completed, false);
  t.mock.timers.tick(1);
  await tick();
  try {
    assert.equal(completed, true, "stale initial idle must not cause an unbounded prewait");
    const result = await starting;
    assert.equal(result.greeting, null, "partial text cannot be returned as a complete greeting");
    assert.equal(result.status, undefined);
    assert.equal(f.calls.transcript(result.callId).transcript[0].text, "Partial greeting");
    await f.calls.hangUp(result.callId);
  } finally { await f.calls.close(); }
});

test("speech before any listening state establishes readiness for the 15-second completion window", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const f = fixture({ connect: async emit => {
    emit({ type: "participant", identity: "legacy", connected: true });
    emit({ type: "busy", identity: "legacy", speech: true });
  } });
  let completed = false;
  const starting = f.calls.start().then(result => { completed = true; return result; });
  await tick();
  t.mock.timers.tick(15000);
  await tick();
  try {
    assert.equal(completed, true);
    const result = await starting;
    assert.equal(result.greeting, null);
    assert.equal(result.status, undefined);
    await f.calls.hangUp(result.callId);
  } finally { await f.calls.close(); }
});

test("shared budget tool is read-only and exhausted starts never request a room", async () => {
  const status = { enforced: true, used: 6, limit: 6, windowMinutes: 120, nextFreeSlotUtc: "2026-12-15T17:00:00.000Z", uncountedInWindow: 0 };
  let reservations = 0;
  const budget = {
    status: async () => status,
    reserve: async () => { reservations++; return status; },
  };
  const f = fixture({ budget });
  const tools = new Map();
  registerVoiceTools({ server: {}, tool: (name, _description, _schema, callback) => tools.set(name, callback) }, f.calls);
  const budgetResult = await tools.get("voice_call_budget")();
  assert.deepEqual(JSON.parse(budgetResult.content[0].text), status);
  assert.equal(reservations, 0);
  const result = await tools.get("voice_call_start")({}, {});
  const blocked = JSON.parse(result.content[0].text);
  assert.equal(result.isError, true);
  assert.equal(blocked.roomName, "");
  assert.equal(blocked.blockedReason,
    "Voice call budget exhausted: 6 per 120 minutes (6 used). Next slot opens at 2026-12-15T17:00:00.000Z (UTC). Stop and report to your coordinator; do not retry.");
  assert.equal(f.requests.length, 0);
  assert.equal(reservations, 1);
});

test("unavailable budget allows the call and logs a warning without database details", async t => {
  const logger = t.mock.method(console, "error", () => {});
  const budget = { reserve: async () => { throw new Error("private database URL"); } };
  const f = fixture({ budget });
  const result = await f.calls.start();
  assert.equal(result.greeting, "Hello");
  assert.equal(f.requests.length, 1);
  const { logs } = f.calls.transcript(result.callId);
  assert.ok(logs.some(log => log.level === "warn" && log.message.includes("Proceeding without a budget check")));
  const message = JSON.parse(logger.mock.calls[0].arguments[0]);
  assert.equal(message.event, "voice_budget_unavailable");
  assert.equal(message.level, "warn");
  assert.doesNotMatch(JSON.stringify({ logs, message }), /private database URL/);
  await f.calls.hangUp(result.callId);
});

test("hang-up reports available cost after disconnect and ignores failing or slow lookups", async t => {
  const report = {
    scope: "so far", call: { usd: 0.41, estimated: true, unpricedRows: 0 },
    todayDev: { usd: 18.5, estimated: true, unpricedRows: 0 }, todayTimeZone: "UTC",
  };
  const successful = fixture({ cost: async (env, room) => {
    assert.equal(successful.disconnected(), 1);
    assert.equal(env, "DEV");
    assert.equal(room, "room-123");
    return report;
  } });
  const call = await successful.calls.start();
  assert.deepEqual((await successful.calls.hangUp(call.callId)).cost, report);

  const failed = fixture({ cost: async () => { throw new Error("private database URL"); } });
  const failedCall = await failed.calls.start();
  const result = await failed.calls.hangUp(failedCall.callId);
  assert.equal(failed.disconnected(), 1);
  assert.equal(result.state, "ended");
  assert.equal("cost" in result, false);
  assert.doesNotMatch(JSON.stringify(result), /private database URL/);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = fixture({ cost: () => new Promise(() => {}) });
  const slowCall = await slow.calls.start();
  const pending = slow.calls.hangUp(slowCall.callId);
  await tick();
  assert.equal(slow.disconnected(), 1);
  t.mock.timers.tick(1500);
  assert.equal("cost" in await pending, false);
});

test("closing a session while its budget is checked prevents a room request", async () => {
  let reserve;
  const budget = { reserve: () => new Promise(resolve => { reserve = resolve; }) };
  const f = fixture({ budget });
  const starting = f.calls.start();
  await f.calls.close();
  reserve(null);
  assert.equal((await starting).status, "blocked");
  assert.equal(f.requests.length, 0);
});
