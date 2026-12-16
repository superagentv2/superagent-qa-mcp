import type { PoolClient } from "pg";
import { loadVoiceBudgetConfig } from "../config.js";
import { evidenceDatabasePool } from "../evidence.js";

type BudgetConfig = ReturnType<typeof loadVoiceBudgetConfig>;
export type VoiceBudgetStatus = {
  enforced: boolean;
  used: number;
  limit: number;
  windowMinutes: number;
  nextFreeSlotUtc: string | null;
  uncountedInWindow: number;
};

export class VoiceCallBudget {
  private initialized = false;

  constructor(private config: BudgetConfig = loadVoiceBudgetConfig()) {}

  private async count(db: PoolClient): Promise<VoiceBudgetStatus> {
    const { limit, windowMinutes } = this.config;
    // Calls started while enforcement was off stay in the log but never count toward the limit.
    const { rows: [row] } = await db.query<{ enforced: boolean; used: number; uncounted: number; next_free: Date | null }>(`
      WITH recent AS (
        SELECT started_at, counted FROM qa_mcp.voice_call_start
        WHERE started_at > statement_timestamp() - make_interval(mins => $2)
      )
      SELECT COALESCE((SELECT enforced FROM qa_mcp.voice_budget_setting WHERE id = 1), true) AS enforced,
        (SELECT count(*)::int FROM recent WHERE counted) AS used,
        (SELECT count(*)::int FROM recent WHERE NOT counted) AS uncounted,
        (SELECT started_at + make_interval(mins => $2) FROM recent WHERE counted
         ORDER BY started_at DESC OFFSET ($1::int - 1) LIMIT 1) AS next_free
    `, [limit, windowMinutes]);
    return {
      enforced: row.enforced, used: row.used, limit, windowMinutes,
      nextFreeSlotUtc: row.next_free?.toISOString() ?? null, uncountedInWindow: row.uncounted,
    };
  }

  status(): Promise<VoiceBudgetStatus> {
    return this.withStore(db => this.count(db));
  }

  reserve(callId: string, signal?: AbortSignal): Promise<VoiceBudgetStatus | null> {
    return this.withStore(async db => {
      signal?.throwIfAborted();
      const status = await this.count(db);
      if (status.enforced && status.used >= status.limit) return status;
      signal?.throwIfAborted();
      await db.query("INSERT INTO qa_mcp.voice_call_start (call_id, counted) VALUES ($1, $2)", [callId, status.enforced]);
      return null;
    });
  }

  private async withStore<T>(operation: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await evidenceDatabasePool("DEV").connect();
    let discard = false;
    try {
      await db.query("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE");
      await db.query("SET LOCAL statement_timeout = '3s'");
      // The same database lock serializes first-use DDL and reservations across
      // instances. Later statements see rows committed by the previous holder.
      await db.query("SELECT pg_advisory_xact_lock(724915, 1)");
      if (!this.initialized) {
        await db.query(`
          CREATE SCHEMA IF NOT EXISTS qa_mcp;
          CREATE TABLE IF NOT EXISTS qa_mcp.voice_call_start (
            call_id uuid PRIMARY KEY,
            started_at timestamptz NOT NULL DEFAULT statement_timestamp()
          );
          CREATE INDEX IF NOT EXISTS voice_call_start_started_at_idx
            ON qa_mcp.voice_call_start (started_at);
          ALTER TABLE qa_mcp.voice_call_start
            ADD COLUMN IF NOT EXISTS counted boolean NOT NULL DEFAULT true;
          CREATE TABLE IF NOT EXISTS qa_mcp.voice_budget_setting (
            id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
            enforced boolean NOT NULL DEFAULT true,
            limit_calls integer NOT NULL,
            window_minutes integer NOT NULL,
            updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
            updated_by text
          );
        `);
        // The admin dashboard owns enforced; this server owns the limit and window it applies.
        await db.query(`
          INSERT INTO qa_mcp.voice_budget_setting (id, limit_calls, window_minutes) VALUES (1, $1, $2)
          ON CONFLICT (id) DO UPDATE SET limit_calls = EXCLUDED.limit_calls, window_minutes = EXCLUDED.window_minutes
        `, [this.config.limit, this.config.windowMinutes]);
      }
      const result = await operation(db);
      await db.query("COMMIT");
      this.initialized = true;
      return result;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => { discard = true; });
      throw error;
    } finally {
      db.release(discard);
    }
  }
}

export function voiceBudgetRefusal(status: VoiceBudgetStatus): string {
  return `Voice call budget exhausted: ${status.limit} per ${status.windowMinutes} minutes (${status.used} used). `
    + `Next slot opens at ${status.nextFreeSlotUtc} (UTC). Stop and report to your coordinator; do not retry.`;
}

export const voiceBudgetUnavailable = "Voice call budget is unavailable.";
