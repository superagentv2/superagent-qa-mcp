import type { PoolClient } from "pg";
import { loadVoiceBudgetConfig } from "../config.js";
import { evidenceDatabasePool } from "../evidence.js";

type BudgetConfig = ReturnType<typeof loadVoiceBudgetConfig>;
export type VoiceBudgetStatus = {
  used: number;
  limit: number;
  windowMinutes: number;
  nextFreeSlotUtc: string | null;
};

export class VoiceCallBudget {
  private initialized = false;

  constructor(private config: BudgetConfig = loadVoiceBudgetConfig()) {}

  private async count(db: PoolClient): Promise<VoiceBudgetStatus> {
    const { limit, windowMinutes } = this.config;
    const { rows: [row] } = await db.query<{ used: number; next_free: Date | null }>(`
      WITH recent AS (
        SELECT started_at FROM qa_mcp.voice_call_start
        WHERE started_at > statement_timestamp() - make_interval(mins => $2)
      )
      SELECT (SELECT count(*)::int FROM recent) AS used,
        (SELECT started_at + make_interval(mins => $2) FROM recent
         ORDER BY started_at DESC OFFSET ($1::int - 1) LIMIT 1) AS next_free
    `, [limit, windowMinutes]);
    return { used: row.used, limit, windowMinutes, nextFreeSlotUtc: row.next_free?.toISOString() ?? null };
  }

  status(): Promise<VoiceBudgetStatus> {
    return this.withStore(db => this.count(db));
  }

  reserve(callId: string, signal?: AbortSignal): Promise<VoiceBudgetStatus | null> {
    return this.withStore(async db => {
      signal?.throwIfAborted();
      const status = await this.count(db);
      if (status.used >= status.limit) return status;
      signal?.throwIfAborted();
      await db.query("INSERT INTO qa_mcp.voice_call_start (call_id) VALUES ($1)", [callId]);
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
        `);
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
