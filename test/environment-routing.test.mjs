import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { loadConfig } from "../dist/config.js";
import { TextConversationRuns, registerTextTools } from "../dist/qa-run/text-tools.js";
import { VoiceCallManager } from "../dist/voice/call-manager.js";
import { loadVoiceConfig, registerVoiceTools } from "../dist/voice/voice-tools.js";
import { registerEvidenceTools } from "../dist/evidence.js";

const voiceVariables = ["QA_VOICE_BACKEND_URL", "QA_VOICE_API_KEY", "QA_VOICE_USER_ID"];
const evidence = {
  EVIDENCE_DEV_BACKEND_URL: "https://dev-evidence.invalid/api/",
  EVIDENCE_DEV_BACKEND_TOKEN: "dev-evidence-token",
  EVIDENCE_STAGING_BACKEND_URL: "https://staging-evidence.invalid/api/",
  EVIDENCE_STAGING_BACKEND_TOKEN: "staging-evidence-token",
};
const threadId = "11111111-1111-4111-8111-111111111111";
const settings = { ...evidence, ...Object.fromEntries(voiceVariables.flatMap((name, i) =>
  ["DEV", "STAGING"].map(env => [`${name}_${env}`, i === 0 ? `https://${env.toLowerCase()}.invalid/` : `${env}-${i + 2}`])))};
function environment(t, values = {}) {
  for (const key of [...voiceVariables.flatMap(name => [name, `${name}_DEV`, `${name}_STAGING`]), ...Object.keys(evidence), "QA_VOICE_TIME_ZONE"]) {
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
  }, { reserve: async () => null }, async () => undefined);
  return { calls, requests, connections };
}

test("text uses existing DEV evidence configuration and rejects STAGING before HTTP", async t => {
  environment(t, settings);
  const config = loadConfig();
  const requests = [];
  const runs = new TextConversationRuns(config, async (url, init) => {
    requests.push({ url: String(url), ...init });
    return Response.json({ threadId, profile: {} });
  });
  await assert.rejects(runs.start("Explicit", "session", "STAGING"), /only in DEV/);
  process.env.EVIDENCE_DEV_BACKEND_URL = "https://changed.invalid/";
  config.backendUrl = "https://changed.invalid/";
  config.backendToken = "changed";
  const dev = await runs.start("Default", "session");
  assert.equal(dev.environment, "DEV");
  assert.equal(runs.transcript(dev.runId).conversationId, threadId);
  const end = await runs.end(dev.runId);
  assert.equal(end.state, "ended");
  assert.deepEqual(await runs.end(dev.runId), end);
  await runs.closeSession("session");
  assert.deepEqual(requests.map(r => [new URL(r.url).hostname, r.headers["X-QA-Evidence-Token"], r.method]), [
    ["dev-evidence.invalid", "dev-evidence-token", "GET"],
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
  assert.equal(f.requests[0].headers["X-QA-Evidence-Token"], settings.EVIDENCE_DEV_BACKEND_TOKEN);
  assert.equal(f.requests[0].redirect, "error");
  assert.equal(f.requests[1].headers["X-QA-Evidence-Token"], undefined);
  assert.doesNotMatch(JSON.stringify({ dev, end }), /(?:dev|staging)-evidence-token/);
  assert.deepEqual(JSON.parse(f.requests[0].body), {
    userId: "DEV-4", participantName: "User", timeZone: "Africa/Tunis", origin: "qa_mcp",
  });
  assert.deepEqual(JSON.parse(f.requests[1].body), {
    userId: "STAGING-4", participantName: "User", timeZone: "Africa/Tunis",
  });
  assert.deepEqual(f.connections.map(c => c.url), ["wss://dev.invalid", "wss://staging.invalid"]);
});

test("DEV voice start still works without a configured evidence token", async t => {
  environment(t, { ...settings, EVIDENCE_DEV_BACKEND_TOKEN: "" });
  const f = voice();
  const start = await f.calls.start();
  assert.equal(start.greeting, "Hello");
  assert.equal(f.requests[0].headers["X-QA-Evidence-Token"], undefined);
  assert.equal(JSON.parse(f.requests[0].body).origin, "qa_mcp");
  await f.calls.hangUp(start.callId);
});

for (const env of ["DEV", "STAGING"]) {
  for (const variable of voiceVariables) {
    test(`${env} missing ${variable} blocks immediately without cross-environment fallback`, async t => {
      environment(t, { ...settings, [`${variable}_${env}`]: "" });
      const f = voice();
      const start = await f.calls.start("Missing", undefined, env);
      assert.equal(start.environment, env);
      assert.equal(start.status, "blocked");
      assert.ok(start.blockedReason.includes(`${variable}_${env}`));
      assert.equal((await f.calls.send(start.callId, "Hello")).status, "blocked");
      assert.equal((await f.calls.hangUp(start.callId)).environment, env);
      assert.equal(f.requests.length, 0);
      assert.equal(f.connections.length, 0);
    });
  }
}

test("legacy voice settings fall back only in DEV", async t => {
  const legacy = Object.fromEntries(voiceVariables.map((name, i) =>
    [name, i === 0 ? "https://legacy.invalid/" : `legacy-${i}`]));
  environment(t, legacy);
  assert.equal(loadVoiceConfig().backendUrl, legacy.QA_VOICE_BACKEND_URL);
  assert.equal(loadVoiceConfig().apiKey, legacy.QA_VOICE_API_KEY);
  assert.equal(loadVoiceConfig().userId, legacy.QA_VOICE_USER_ID);
  assert.equal(loadVoiceConfig("STAGING").backendUrl, "");
  assert.equal(loadVoiceConfig("STAGING").apiKey, "");
  assert.equal(loadVoiceConfig("STAGING").userId, "");
  const f = voice();
  assert.equal((await f.calls.start("No STAGING", undefined, "STAGING")).status, "blocked");
  assert.equal(f.requests.length, 0);
  Object.assign(process.env, settings);
  assert.equal(loadVoiceConfig().backendUrl, settings.QA_VOICE_BACKEND_URL_DEV);
  assert.equal(loadVoiceConfig().apiKey, settings.QA_VOICE_API_KEY_DEV);
  assert.equal(loadVoiceConfig().userId, settings.QA_VOICE_USER_ID_DEV);
});

test("text tools accept DEV only while voice start accepts both environments", async t => {
  environment(t);
  const s = server();
  registerTextTools(s, new TextConversationRuns(loadConfig(), async () => assert.fail("No HTTP")));
  registerVoiceTools(s, voice().calls);
  const start = s.tools.get("text_conversation_start");
  assert.equal(z.object(start.schema).parse({ scenario: "Schema" }).environment, "DEV");
  assert.equal(z.object(start.schema).safeParse({ scenario: "Schema", environment: "STAGING" }).success, false);
  assert.equal(z.object(s.tools.get("qa_text_profile_get").schema).safeParse({ environment: "STAGING" }).success, false);
  const voiceStart = s.tools.get("voice_call_start");
  assert.equal(z.object(voiceStart.schema).parse({}).environment, "DEV");
  assert.equal(z.object(voiceStart.schema).safeParse({ environment: "PROD" }).success, false);
  assert.match(voiceStart.description, /STAGING.*production data/);
  const result = await voiceStart.callback({ environment: "STAGING" }, { signal: new AbortController().signal });
  assert.equal(JSON.parse(result.content[0].text).environment, "STAGING");
  for (const name of ["text_conversation_send", "text_conversation_transcript", "text_conversation_end",
    "voice_call_send_text", "voice_call_transcript", "voice_call_hang_up"]) {
    assert.equal(s.tools.get(name).schema.environment, undefined);
  }
});

test("capabilities report DEV text using configured evidence without leaking settings", async t => {
  environment(t, { ...settings, QA_VOICE_API_KEY_DEV: "" });
  const s = server();
  registerEvidenceTools(s);
  const result = await s.tools.get("qa_data_capabilities_get").callback();
  const payload = JSON.parse(result.content[0].text);
  assert.deepEqual(payload.environments.map(e => [e.environment, e.text, e.voice]), [["DEV", true, false], ["STAGING", false, true]]);
  assert.doesNotMatch(result.content[0].text, /invalid|evidence-token|STAGING-3/);

  process.env.EVIDENCE_DEV_BACKEND_TOKEN = "";
  const invalid = await s.tools.get("qa_data_capabilities_get").callback();
  assert.deepEqual(JSON.parse(invalid.content[0].text).environments.map(e => e.text), [false, false]);
});
