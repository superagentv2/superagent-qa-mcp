import { createHash } from "node:crypto";
import { loadVoiceCostRates, type Environment } from "../config.js";
import { readEvidenceDatabase } from "../evidence.js";

type CostTotal = { usd: number; estimated: boolean; unpricedRows: number };
export type VoiceCostReport = { scope: "so far"; call: CostTotal; todayDev: CostTotal; todayTimeZone: "UTC" };
type CostRow = {
  call_usd: string;
  call_estimated: boolean;
  call_unpriced: number;
  today_usd: string;
  today_estimated: boolean;
  today_unpriced: number;
};

export async function readVoiceCost(environment: Environment, roomName: string): Promise<VoiceCostReport> {
  const rates = loadVoiceCostRates();
  const threadId = `sha256:${createHash("sha256").update(roomName, "utf8").digest("hex")}`;
  const query = (env: Environment, callThreadId: string | null, includeToday: boolean) =>
    readEvidenceDatabase(env, async db => {
      const { rows: [row] } = await db.query<CostRow>(`
        WITH usage AS (
          SELECT thread_id = $1 AS in_call,
            $2::boolean AND
              created_at >= date_trunc('day', CURRENT_TIMESTAMP, 'UTC') AND
              created_at < date_trunc('day', CURRENT_TIMESTAMP, 'UTC') + interval '24 hours' AS in_today,
            cost_usd,
            CASE WHEN cost_usd IS NULL AND model ~ '^gpt-realtime-2[.]1($|-[0-9]{4}-[0-9]{2}-[0-9]{2}$)'
              AND (input_tokens IS NOT NULL OR uncached_tokens IS NOT NULL
                   OR cached_tokens IS NOT NULL OR output_tokens IS NOT NULL)
              THEN (COALESCE(uncached_tokens, GREATEST(input_tokens - COALESCE(cached_tokens, 0), 0)) * $3::numeric
                + COALESCE(cached_tokens, 0) * $4::numeric
                + COALESCE(output_tokens, 0) * $5::numeric) / 1000000
            END AS estimated_usd
          FROM superagent_text_assistant.text_assistant_aicallusage
          WHERE service = 'voice' AND transport IS DISTINCT FROM 'codex'
            AND (thread_id = $1 OR (
            $2::boolean
            AND created_at >= date_trunc('day', CURRENT_TIMESTAMP, 'UTC')
            AND created_at < date_trunc('day', CURRENT_TIMESTAMP, 'UTC') + interval '24 hours'))
        )
        SELECT
          COALESCE(sum(COALESCE(cost_usd, estimated_usd)) FILTER (WHERE in_call), 0) AS call_usd,
          COALESCE(bool_or(estimated_usd IS NOT NULL) FILTER (WHERE in_call), false) AS call_estimated,
          (count(*) FILTER (WHERE in_call AND cost_usd IS NULL AND estimated_usd IS NULL))::int AS call_unpriced,
          COALESCE(sum(COALESCE(cost_usd, estimated_usd)) FILTER (WHERE in_today), 0) AS today_usd,
          COALESCE(bool_or(estimated_usd IS NOT NULL) FILTER (WHERE in_today), false) AS today_estimated,
          (count(*) FILTER (WHERE in_today AND cost_usd IS NULL AND estimated_usd IS NULL))::int AS today_unpriced
        FROM usage
      `, [callThreadId, includeToday, rates.uncached, rates.cached, rates.output]);
      return row;
    });
  const [call, today] = environment === "DEV"
    ? await query("DEV", threadId, true).then(row => [row, row])
    : await Promise.all([query(environment, threadId, false), query("DEV", null, true)]);
  return {
    scope: "so far",
    call: { usd: Number(call.call_usd), estimated: call.call_estimated, unpricedRows: call.call_unpriced },
    todayDev: { usd: Number(today.today_usd), estimated: today.today_estimated, unpricedRows: today.today_unpriced },
    todayTimeZone: "UTC",
  };
}

export async function optionalVoiceCost(
  lookup: typeof readVoiceCost, environment: Environment, roomName: string,
): Promise<VoiceCostReport | undefined> {
  let cancelTimeout: (() => void) | undefined;
  try {
    return await Promise.race([
      lookup(environment, roomName),
      new Promise<undefined>(resolve => {
        const deadline = setTimeout(resolve, 1500);
        cancelTimeout = () => clearTimeout(deadline);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    cancelTimeout?.();
  }
}
