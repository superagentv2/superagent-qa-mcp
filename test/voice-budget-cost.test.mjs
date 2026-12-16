import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { loadVoiceBudgetConfig, loadVoiceCostRates } from "../dist/config.js";
import { VoiceCallBudget } from "../dist/voice/budget.js";
import { readVoiceCost } from "../dist/voice/cost.js";

function setEnv(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const before = process.env[key];
    t.after(() => {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test("voice budget and Realtime prices use defaults and accept environment overrides", t => {
  const defaults = {
    QA_VOICE_CALL_LIMIT: undefined, QA_VOICE_CALL_WINDOW_MINUTES: undefined,
    QA_VOICE_REALTIME_UNCACHED_INPUT_USD_PER_M: undefined, QA_VOICE_REALTIME_CACHED_INPUT_USD_PER_M: undefined,
    QA_VOICE_REALTIME_OUTPUT_USD_PER_M: undefined,
  };
  setEnv(t, defaults);
  assert.deepEqual(loadVoiceBudgetConfig(), { limit: 6, windowMinutes: 120 });
  assert.deepEqual(loadVoiceCostRates(), { uncached: 4, cached: 0.4, output: 16 });
  Object.assign(process.env, {
    QA_VOICE_CALL_LIMIT: "2", QA_VOICE_CALL_WINDOW_MINUTES: "15",
    QA_VOICE_REALTIME_UNCACHED_INPUT_USD_PER_M: "5",
    QA_VOICE_REALTIME_CACHED_INPUT_USD_PER_M: "0",
    QA_VOICE_REALTIME_OUTPUT_USD_PER_M: "20",
  });
  assert.deepEqual(loadVoiceBudgetConfig(), { limit: 2, windowMinutes: 15 });
  assert.deepEqual(loadVoiceCostRates(), { uncached: 5, cached: 0, output: 20 });
});

// Point this only at a fresh, disposable local database owned by the test role.
const databaseUrl = process.env.TEST_VOICE_DATABASE_URL;
test("PostgreSQL initializes the budget at first use, serializes starts, and aggregates voice usage", {
  skip: databaseUrl ? false : "TEST_VOICE_DATABASE_URL requires a disposable local PostgreSQL database",
}, async t => {
  const url = new URL(databaseUrl);
  assert.ok(["127.0.0.1", "localhost"].includes(url.hostname));
  setEnv(t, {
    EVIDENCE_DEV_DATABASE_URL: databaseUrl,
    EVIDENCE_STAGING_DATABASE_URL: databaseUrl,
    QA_DATABASE_TLS_VERIFY_FULL: "false",
    QA_VOICE_CALL_LIMIT: "2", QA_VOICE_CALL_WINDOW_MINUTES: "10",
    QA_VOICE_REALTIME_UNCACHED_INPUT_USD_PER_M: "4.00",
    QA_VOICE_REALTIME_CACHED_INPUT_USD_PER_M: "0.40",
    QA_VOICE_REALTIME_OUTPUT_USD_PER_M: "16.00",
  });
  const db = new Pool({ connectionString: databaseUrl });
  t.after(() => db.end());
  await db.query("CREATE SCHEMA superagent_text_assistant");
  const first = new VoiceCallBudget();
  const second = new VoiceCallBudget();
  const before = await db.query("SELECT to_regclass('qa_mcp.voice_call_start') AS budget_table");
  assert.equal(before.rows[0].budget_table, null);
  const attempts = await Promise.all([first, second, first].map(budget => budget.reserve(randomUUID())));
  assert.equal(attempts.filter(result => result === null).length, 2);
  const rejected = attempts.find(Boolean);
  assert.deepEqual(await new VoiceCallBudget().status(), rejected);
  assert.equal(rejected.used, 2);
  assert.ok(Date.parse(rejected.nextFreeSlotUtc) > Date.now());
  await db.query(`UPDATE qa_mcp.voice_call_start
    SET started_at = statement_timestamp() - interval '10 minutes'
    WHERE call_id = (SELECT call_id FROM qa_mcp.voice_call_start ORDER BY started_at LIMIT 1)`);
  assert.deepEqual(await second.status(), { enforced: true, used: 1, limit: 2, windowMinutes: 10, nextFreeSlotUtc: null, uncountedInWindow: 0 });
  assert.equal(await second.reserve(randomUUID()), null);
  const setting = await db.query("SELECT enforced, limit_calls, window_minutes FROM qa_mcp.voice_budget_setting WHERE id = 1");
  assert.deepEqual(setting.rows[0], { enforced: true, limit_calls: 2, window_minutes: 10 });

  // Switched off: starts are logged as uncounted and never refused; switching back on keeps the counted window.
  await db.query("UPDATE qa_mcp.voice_budget_setting SET enforced = false WHERE id = 1");
  for (let i = 0; i < 3; i++) assert.equal(await first.reserve(randomUUID()), null);
  const off = await first.status();
  assert.equal(off.enforced, false);
  assert.equal(off.used, 2);
  assert.equal(off.uncountedInWindow, 3);
  await db.query("UPDATE qa_mcp.voice_budget_setting SET enforced = true WHERE id = 1");
  const refused = await first.reserve(randomUUID());
  assert.equal(refused.enforced, true);
  assert.equal(refused.used, 2);
  assert.equal(refused.uncountedInWindow, 3);

  await db.query(`
    CREATE TABLE superagent_text_assistant.text_assistant_aicallusage (
      created_at timestamptz, environment text, service text, thread_id text, model text,
      input_tokens bigint, uncached_tokens bigint, cached_tokens bigint, output_tokens bigint, cost_usd numeric,
      transport text
    );
    INSERT INTO superagent_text_assistant.text_assistant_aicallusage VALUES
      (now(), 'local', 'voice', 'room', 'gpt-realtime-2.1', 10000, 8000, 2000, 2000, 0.12, 'api'),
      (now(), 'local', 'voice', 'room', 'gpt-realtime-2.1-2026-12-01', 100000, NULL, 20000, 4000, NULL, NULL),
      (now(), 'local', 'voice', 'room', 'unknown', 100000, NULL, 0, 4000, NULL, 'api'),
      (now(), 'PROD', 'voice', 'other-room', 'extraction', NULL, NULL, NULL, NULL, 0.13, 'api'),
      (now() - interval '24 hours', 'local', 'voice', 'room', 'extraction', NULL, NULL, NULL, NULL, 0.02, NULL),
      (now(), 'local', 'text', 'room', 'text', NULL, NULL, NULL, NULL, 100, 'api'),
      (now() - interval '24 hours', 'local', 'voice', 'staging-room', 'extraction', NULL, NULL, NULL, NULL, 100, 'api'),
      (now(), 'local', 'voice', 'room', 'extraction', NULL, NULL, NULL, NULL, 1, 'codex'),
      (now(), 'local', 'voice', 'room', 'extraction', NULL, NULL, NULL, NULL, NULL, 'codex'),
      (now(), 'local', 'voice', 'staging-room', 'gpt-realtime-2.1', 100000, NULL, 20000, 4000, NULL, 'codex');
    UPDATE superagent_text_assistant.text_assistant_aicallusage
    SET thread_id = 'sha256:' || encode(sha256(convert_to(thread_id, 'UTF8')), 'hex');
    INSERT INTO superagent_text_assistant.text_assistant_aicallusage VALUES
      (now() - interval '24 hours', 'local', 'voice', 'room', 'extraction', NULL, NULL, NULL, NULL, 100, 'api')
  `);
  assert.deepEqual(await readVoiceCost("DEV", "room"), {
    scope: "so far", call: { usd: 0.532, estimated: true, unpricedRows: 1 },
    todayDev: { usd: 0.642, estimated: true, unpricedRows: 1 }, todayTimeZone: "UTC",
  });
  assert.deepEqual(await readVoiceCost("STAGING", "staging-room"), {
    scope: "so far", call: { usd: 100, estimated: false, unpricedRows: 0 },
    todayDev: { usd: 0.642, estimated: true, unpricedRows: 1 }, todayTimeZone: "UTC",
  });
});
