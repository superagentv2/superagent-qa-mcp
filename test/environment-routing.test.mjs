import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { loadConfig } from "../dist/config.js";
import { TextConversationRuns, registerTextTools } from "../dist/qa-run/text-tools.js";
import { VoiceCallManager } from "../dist/voice/call-manager.js";
import { loadVoiceConfig, registerVoiceTools } from "../dist/voice/voice-tools.js";
import { registerEvidenceTools } from "../dist/evidence.js";

const variables = ["QA_TEXT_ASSISTANT_BASE_URL", "QA_TEXT_ASSISTANT_BEARER_TOKEN",
  "QA_VOICE_BACKEND_URL", "QA_VOICE_API_KEY", "QA_VOICE_USER_ID", "QA_TEXT_THREAD_ID"];
const threadIds = { DEV: "11111111-1111-4111-8111-111111111111", STAGING: "22222222-2222-4222-8222-222222222222" };
const unsuffixedThreadId = "33333333-3333-4333-8333-333333333333";
const settings = Object.fromEntries(variables.flatMap((name, i) =>
  ["DEV", "STAGING"].map(env => [`${name}_${env}`, name === "QA_TEXT_THREAD_ID" ? threadIds[env] : i === 0 || i === 2 ? `https://${env.toLowerCase()}.invalid/` : `${env}-${i}`])));
function environment(t, values = {}) {
  for (const key of [...variables.flatMap(name => [name, `${name}_DEV`, `${name}_STAGING`]), "QA_VOICE_TIME_ZONE"]) {
    const before = process.env[key];
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    process.env[key] = values[key] ?? "";
  }
}
function server() {
  return { server: {}, tools: new Map(), tool(name, description, schema, callback) { this.tools.set(name, { description, schema, callback }); } };
}
function voice(config = loadVoiceConfig) {
  const requests = [];
  const connections = [];
  const calls = new VoiceCallManager(config, async emit => ({
    async connect(url, token) {
      connections.push({ url, token });
      emit({ type: "participant", identity: "legacy", connected: true });
      emit({ type: "text", identity: "legacy", text: "Hello", at: new Date().toISOString() });
      emit({ type: "idle", identity: "legacy" });
    },
    async sendText() {
      emit({ type: "text", identity: "legacy", text: "Reply", at: new Date().toISOString() });
      emit({ type: "idle", identity: "legacy" });
    },
    async disconnect() {},
  }), async (url, init) => {
    requests.push({ url: String(url), ...init });
    return Response.json(String(url).endsWith("/token")
      ? { token: `token-${new URL(url).hostname}`, url: `wss://${new URL(url).hostname}`, roomName: "room" }
      : { transcript: "Persisted reply" });
  });
  return { calls, requests, connections };
}

test("text defaults to DEV; interleaved STAGING stays bound through send, transcript, end and local session cleanup", async t => {
  environment(t, settings);
  const config = loadConfig();
  const requests = [];
  const runs = new TextConversationRuns(config, async (url, init) => {
    requests.push({ url: String(url), ...init });
    assert.equal(init.method, "POST", "end and session close must not send HTTP requests");
    return Response.json({ status: "completed", text: "Reply" });
  });
  const dev = runs.start("Default", "session");
  const staging = runs.start("Explicit", "session", "STAGING");
  assert.equal(dev.environment, "DEV");
  assert.equal(staging.environment, "STAGING");
  // Neither later process settings nor caller-held config may reroute an existing run.
  process.env.QA_TEXT_ASSISTANT_BASE_URL_STAGING = "https://changed.invalid/";
  config.textEnvironments.STAGING.textAssistantBaseUrl = "https://changed.invalid/";
  config.textEnvironments.STAGING.textAssistantBearerToken = "changed";
  process.env.QA_TEXT_THREAD_ID_STAGING = "44444444-4444-4444-8444-444444444444";
  config.textEnvironments.STAGING.textThreadId = "44444444-4444-4444-8444-444444444444";
  await runs.send(staging.runId, "Hello");
  await runs.send(dev.runId, "Hello");
  assert.equal(JSON.parse(requests[0].body).conversation_id, settings.QA_TEXT_THREAD_ID_STAGING);
  assert.equal(JSON.parse(requests[1].body).conversation_id, settings.QA_TEXT_THREAD_ID_DEV);
  assert.equal(runs.transcript(staging.runId).environment, "STAGING");
  const end = await runs.end(staging.runId);
  assert.equal(end.environment, "STAGING");
  assert.equal(end.state, "ended");
  assert.deepEqual(await runs.end(staging.runId), end);
  const closed = await runs.closeSession("session");
  assert.equal(closed.find(item => item.runId === dev.runId).environment, "DEV");
  assert.deepEqual(requests.map(r => [new URL(r.url).hostname, r.headers.Authorization, r.method]), [
    ["staging.invalid", "Bearer STAGING-1", "POST"], ["dev.invalid", "Bearer DEV-1", "POST"],
  ]);
});

test("voice defaults to DEV and binds explicit STAGING through RTC, transcript and hang-up", async t => {
  environment(t, { ...settings, QA_VOICE_TIME_ZONE: "Africa/Tunis" });
  const f = voice();
  const dev = await f.calls.start();
  assert.equal(dev.environment, "DEV");
  await f.calls.hangUp(dev.callId);
  const staging = await f.calls.start("Stage", undefined, "STAGING");
  assert.equal(staging.environment, "STAGING");
  process.env.QA_VOICE_BACKEND_URL_STAGING = "https://changed.invalid/";
  process.env.QA_VOICE_API_KEY_STAGING = "changed";
  assert.equal((await f.calls.send(staging.callId, "Hello")).environment, "STAGING");
  assert.equal(f.calls.transcript(staging.callId).environment, "STAGING");
  const end = await f.calls.hangUp(staging.callId);
  assert.equal(end.environment, "STAGING");
  assert.equal(end.state, "ended");
  assert.equal(end.transcript.at(-1).text, "Reply");
  assert.deepEqual(await f.calls.hangUp(staging.callId), end);
  assert.deepEqual(f.requests.map(r => [new URL(r.url).hostname, r.headers["X-API-Key"]]), [
    ["dev.invalid", "DEV-3"], ["staging.invalid", "STAGING-3"],
  ]);
  assert.deepEqual(JSON.parse(f.requests[1].body), { userId: "STAGING-4", participantName: "User", timeZone: "Africa/Tunis" });
  assert.deepEqual(f.connections.map(c => c.url), ["wss://dev.invalid", "wss://staging.invalid"]);
});

for (const env of ["DEV", "STAGING"]) {
  for (const variable of variables) {
    test(`${env} missing ${variable} blocks immediately without cross-environment fallback`, async t => {
      environment(t, { ...settings, [`${variable}_${env}`]: "" });
      if (variable.startsWith("QA_TEXT")) {
        const runs = new TextConversationRuns(loadConfig(), async () => assert.fail("No HTTP when blocked"));
        const start = runs.start("Missing", "local", env);
        assert.equal(start.environment, env);
        assert.equal(start.state, "blocked");
        assert.ok(start.blockedReason.includes(`${variable}_${env}`));
        assert.equal((await runs.send(start.runId, "Hello")).state, "blocked");
        assert.equal((await runs.end(start.runId)).environment, env);
      } else {
        const f = voice();
        const start = await f.calls.start("Missing", undefined, env);
        assert.equal(start.environment, env);
        assert.equal(start.status, "blocked");
        assert.ok(start.blockedReason.includes(`${variable}_${env}`));
        assert.equal((await f.calls.send(start.callId, "Hello")).status, "blocked");
        assert.equal((await f.calls.hangUp(start.callId)).environment, env);
        assert.equal(f.requests.length, 0);
        assert.equal(f.connections.length, 0);
      }
    });
  }
}

test("legacy service and voice settings fall back only in DEV; thread IDs require a suffix", async t => {
  const legacy = Object.fromEntries(variables.map((name, i) => [name, name === "QA_TEXT_THREAD_ID" ? unsuffixedThreadId : i === 0 || i === 2 ? "https://legacy.invalid/" : `legacy-${i}`]));
  environment(t, legacy);
  let config = loadConfig();
  assert.equal(config.textEnvironments.DEV.textAssistantBaseUrl, legacy.QA_TEXT_ASSISTANT_BASE_URL);
  assert.equal(config.textEnvironments.DEV.textAssistantBearerToken, legacy.QA_TEXT_ASSISTANT_BEARER_TOKEN);
  assert.equal(config.textThreadId, "");
  assert.equal(config.textEnvironments.DEV.textThreadId, "");
  assert.equal(config.textEnvironments.STAGING.textAssistantBaseUrl, "");
  assert.equal(config.textEnvironments.STAGING.textAssistantBearerToken, "");
  assert.equal(config.textEnvironments.STAGING.textThreadId, "");
  assert.equal(loadVoiceConfig().backendUrl, legacy.QA_VOICE_BACKEND_URL);
  assert.equal(loadVoiceConfig().apiKey, legacy.QA_VOICE_API_KEY);
  assert.equal(loadVoiceConfig().userId, legacy.QA_VOICE_USER_ID);
  assert.equal(loadVoiceConfig("STAGING").backendUrl, "");
  assert.equal(loadVoiceConfig("STAGING").apiKey, "");
  assert.equal(loadVoiceConfig("STAGING").userId, "");
  const runs = new TextConversationRuns(config, async () => assert.fail("No HTTP"));
  assert.match(runs.start("Legacy DEV").blockedReason, /QA_TEXT_THREAD_ID_DEV/);
  assert.equal(runs.start("No STAGING", "local", "STAGING").state, "blocked");
  const f = voice();
  assert.equal((await f.calls.start("No STAGING", undefined, "STAGING")).status, "blocked");
  assert.equal(f.requests.length, 0);
  Object.assign(process.env, settings);
  config = loadConfig();
  assert.equal(config.textEnvironments.DEV.textAssistantBaseUrl, settings.QA_TEXT_ASSISTANT_BASE_URL_DEV);
  assert.equal(config.textEnvironments.DEV.textAssistantBearerToken, settings.QA_TEXT_ASSISTANT_BEARER_TOKEN_DEV);
  assert.equal(config.textThreadId, settings.QA_TEXT_THREAD_ID_DEV);
  assert.equal(config.textEnvironments.DEV.textThreadId, settings.QA_TEXT_THREAD_ID_DEV);
  assert.equal(config.textEnvironments.STAGING.textThreadId, settings.QA_TEXT_THREAD_ID_STAGING);
  assert.equal(loadVoiceConfig().backendUrl, settings.QA_VOICE_BACKEND_URL_DEV);
  assert.equal(loadVoiceConfig().apiKey, settings.QA_VOICE_API_KEY_DEV);
  assert.equal(loadVoiceConfig().userId, settings.QA_VOICE_USER_ID_DEV);
});

test("only start schemas accept environment, default DEV, reject unknown values and forward STAGING", async t => {
  environment(t);
  for (const [register, manager, startName, args] of [
    [registerTextTools, new TextConversationRuns(loadConfig(), async () => assert.fail("No HTTP")), "text_conversation_start", { scenario: "Schema" }],
    [registerVoiceTools, voice().calls, "voice_call_start", {}],
  ]) {
    const s = server();
    register(s, manager);
    const start = s.tools.get(startName);
    assert.equal(z.object(start.schema).parse(args).environment, "DEV");
    assert.equal(z.object(start.schema).safeParse({ ...args, environment: "PROD" }).success, false);
    assert.match(start.description, /STAGING.*production data/);
    const result = await start.callback({ ...args, environment: "STAGING" }, { signal: new AbortController().signal });
    assert.equal(JSON.parse(result.content[0].text).environment, "STAGING");
    for (const [name, tool] of s.tools) if (name !== startName) assert.equal(tool.schema.environment, undefined);
  }
});

test("capabilities report text/voice config presence per environment without leaking values", async t => {
  environment(t, { ...settings, QA_TEXT_ASSISTANT_BEARER_TOKEN_STAGING: "", QA_VOICE_API_KEY_DEV: "" });
  const s = server();
  registerEvidenceTools(s);
  const result = await s.tools.get("qa_data_capabilities_get").callback();
  const payload = JSON.parse(result.content[0].text);
  assert.deepEqual(payload.environments.map(e => [e.environment, e.text, e.voice]), [["DEV", true, false], ["STAGING", false, true]]);
  assert.doesNotMatch(result.content[0].text, /invalid|STAGING-3|DEV-1/);

  process.env.QA_TEXT_THREAD_ID_DEV = "";
  process.env.QA_TEXT_THREAD_ID_STAGING = "not-a-uuid";
  process.env.QA_TEXT_ASSISTANT_BEARER_TOKEN_STAGING = settings.QA_TEXT_ASSISTANT_BEARER_TOKEN_STAGING;
  const invalid = await s.tools.get("qa_data_capabilities_get").callback();
  assert.deepEqual(JSON.parse(invalid.content[0].text).environments.map(e => e.text), [false, false]);
});


test("text thread settings trim whitespace and never borrow DEV identifiers for STAGING", t => {
  environment(t, { ...settings, QA_TEXT_THREAD_ID: ` ${unsuffixedThreadId} `,
    QA_TEXT_THREAD_ID_DEV: ` ${threadIds.DEV} `, QA_TEXT_THREAD_ID_STAGING: ` ${threadIds.STAGING} ` });
  let config = loadConfig();
  assert.equal(config.textThreadId, threadIds.DEV);
  assert.equal(config.textEnvironments.DEV.textThreadId, threadIds.DEV);
  assert.equal(config.textEnvironments.STAGING.textThreadId, threadIds.STAGING);
  process.env.QA_TEXT_THREAD_ID_DEV = " ";
  process.env.QA_TEXT_THREAD_ID_STAGING = " ";
  config = loadConfig();
  assert.equal(config.textThreadId, "");
  assert.equal(config.textEnvironments.DEV.textThreadId, "");
  assert.equal(config.textEnvironments.STAGING.textThreadId, "");
});
