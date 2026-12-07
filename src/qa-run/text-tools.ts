import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Environment, EvidenceBackendConfig } from "../config.js";
import { result } from "../evidence.js";
import { appendLog, capLogMessage, type InteractionLog } from "./logs.js";
import { TextBackendClient, TextBackendError } from "./text-client.js";

const TURN_TIMEOUT_MS = 450_000;
const POLL_INTERVAL_MS = 1_000;
const MAX_MESSAGE_LENGTH = 8_000;
const uuid = z.string().uuid();
const dev = z.literal("DEV");
const messageId = z.string().regex(/^[1-9]\d{0,18}$/);
const turnResponse = z.object({
  threadId: uuid,
  turnId: uuid,
  userMessageId: messageId,
  assistantMessageId: messageId.nullable(),
  state: z.enum(["QUEUED", "GENERATING", "READY", "SENDING", "COMPLETED",
    "FAILED", "INTERRUPTED", "STOPPED", "CANCELLED", "UNCERTAIN"]),
  reply: z.string().nullable(),
  lastEventSeq: z.number().int().nonnegative(),
  toolCardIds: z.array(messageId).max(50).default([]),
  failureReason: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/).nullish(),
});
type Turn = z.infer<typeof turnResponse>;
const pendingStates = new Set<Turn["state"]>(["QUEUED", "GENERATING", "READY", "SENDING"]);
const profileIdentity = z.object({ threadId: uuid });

type EndResult = {
  runId: string;
  environment: Environment;
  state: "ended" | "blocked";
  transcript: { role: "user" | "assistant"; text: string; at: string }[];
  logs: InteractionLog[];
  blockedReason?: string;
};
type Run = Pick<EndResult, "runId" | "environment" | "transcript" | "logs" | "blockedReason"> & {
  conversationId: string;
  sessionId: string;
  operation?: { controller: AbortController; done: Promise<void> };
  final?: EndResult;
};

class RunInputError extends Error {}

/** Process-wide storage; each run is owned and evicted by its MCP session. */
export class TextConversationRuns {
  private readonly runs = new Map<string, Run>();
  private readonly threadOwners = new Map<string, string>();
  private readonly backend: TextBackendClient;
  private readonly turnTimeoutMs: number;
  private readonly pollIntervalMs: number;

  constructor(config: EvidenceBackendConfig, request: typeof fetch = fetch,
              timing: { turnTimeoutMs?: number; pollIntervalMs?: number } = {}) {
    this.backend = new TextBackendClient(config, request);
    this.turnTimeoutMs = Math.min(timing.turnTimeoutMs ?? TURN_TIMEOUT_MS, TURN_TIMEOUT_MS);
    this.pollIntervalMs = timing.pollIntervalMs ?? POLL_INTERVAL_MS;
  }

  async start(scenario: string, sessionId = "local", environment: Environment = "DEV", signal?: AbortSignal) {
    if (!scenario.trim()) throw new RunInputError("Scenario must be nonempty");
    if (environment !== "DEV") throw new RunInputError("Text QA is available only in DEV");
    const run: Run = { runId: randomUUID(), conversationId: "", sessionId, environment,
      transcript: [], logs: [] };
    this.runs.set(run.runId, run);

    await this.operate(run, signal, async operationSignal => {
      try {
        const profile = profileIdentity.safeParse(await this.backend.call("profile", { signal: operationSignal }));
        operationSignal.throwIfAborted();
        if (!profile.success) throw new TextBackendError("Spring QA profile did not identify a valid thread");
        run.conversationId = profile.data.threadId;
        const owner = this.threadOwners.get(run.conversationId);
        if (owner) this.block(run, `Thread already has open run ${owner}; end that run first`);
        else this.threadOwners.set(run.conversationId, run.runId);
      } catch (error) {
        this.block(run, this.reason("Text start", error, operationSignal));
      }
    });
    return this.identity(run);
  }

  transcript(runId: string) {
    const run = this.get(runId);
    return structuredClone({ ...this.identity(run), transcript: run.transcript });
  }

  async send(runId: string, message: string, signal?: AbortSignal) {
    const run = this.get(runId);
    this.assertIdle(run);
    if (run.final) throw new RunInputError("Conversation has ended");
    if (!message.trim() || message.length > MAX_MESSAGE_LENGTH) {
      throw new RunInputError(`Message must contain 1 to ${MAX_MESSAGE_LENGTH} characters and be nonblank`);
    }
    if (run.blockedReason) return { ...this.identity(run), reply: null };
    return this.operate(run, signal, async operationSignal => {
      const deadline = AbortSignal.timeout(this.turnTimeoutMs);
      const waitSignal = AbortSignal.any([operationSignal, deadline]);
      const query = { threadId: run.conversationId };
      const clientMessageId = randomUUID();
      let turn: Turn | undefined;
      let turnStatus: Turn["state"] | "TIMEOUT" | "CANCELLED" | undefined;
      try {
        waitSignal.throwIfAborted();
        run.transcript.push({ role: "user", text: message, at: new Date().toISOString() });
        turn = this.parseTurn(await this.backend.call("turns", {
          body: { clientMessageId, message }, query, signal: waitSignal,
        }), run.conversationId);
        this.log(run, "info", `Spring QA turn accepted: turn_id=${turn.turnId}`);
        while (pendingStates.has(turn.state)) {
          await delay(this.pollIntervalMs, undefined, { signal: waitSignal });
          const next = this.parseTurn(await this.backend.call(`turns/${turn.turnId}`, {
            query, signal: waitSignal,
          }), run.conversationId);
          if (next.turnId !== turn.turnId || next.userMessageId !== turn.userMessageId) {
            throw new TextBackendError("Spring QA turn lookup returned mismatched evidence IDs");
          }
          turn = next;
        }
        waitSignal.throwIfAborted();
        turnStatus = turn.state;
        if (turn.state === "COMPLETED" && turn.reply?.trim() && turn.assistantMessageId) {
          run.transcript.push({ role: "assistant", text: turn.reply, at: new Date().toISOString() });
          this.log(run, "info", `Spring QA turn completed: turn_id=${turn.turnId}`);
          return { ...this.identity(run), ...this.turnEvidence(turn), clientMessageId, turnStatus, reply: turn.reply };
        }
        const detail = turn.state === "COMPLETED" ? "completed without a persisted assistant reply"
          : `ended with state ${turn.state}${turn.failureReason ? ` (${turn.failureReason})` : ""}`;
        this.block(run, `Spring QA turn ${detail}; turn_id=${turn.turnId}`);
      } catch (error) {
        turnStatus = operationSignal.aborted ? "CANCELLED" : deadline.aborted ? "TIMEOUT" : turn?.state;
        this.block(run, `${this.reason("Text turn wait", error, waitSignal)}${turn ? `; turn_id=${turn.turnId}` : ""}`);
      }
      return { ...this.identity(run), ...this.turnEvidence(turn), clientMessageId, turnStatus, reply: null };
    });
  }

  async read(path: string, query: Record<string, string | undefined>, signal?: AbortSignal) {
    return this.backend.call(path, { query, signal });
  }

  async end(runId: string): Promise<EndResult> {
    const run = this.get(runId);
    this.assertIdle(run);
    if (run.final) return structuredClone(run.final);
    return this.endRun(run);
  }

  async closeSession(sessionId: string): Promise<EndResult[]> {
    const owned = [...this.runs.values()].filter(run => run.sessionId === sessionId);
    for (const run of owned) {
      this.runs.delete(run.runId);
      if (!run.final) this.block(run, "session closed before end");
      run.operation?.controller.abort();
    }
    return Promise.all(owned.map(async run => {
      await run.operation?.done;
      if (run.final) return structuredClone(run.final);
      return this.endRun(run);
    }));
  }

  private parseTurn(value: unknown, threadId: string) {
    const turn = turnResponse.safeParse(value);
    if (!turn.success || turn.data.threadId !== threadId) {
      throw new TextBackendError("Spring returned an invalid QA turn or an unexpected thread");
    }
    return turn.data;
  }

  private turnEvidence(turn: Turn | undefined) {
    return turn ? { turnId: turn.turnId, userMessageId: turn.userMessageId, assistantMessageId: turn.assistantMessageId,
      toolCardIds: turn.toolCardIds, lastEventSeq: turn.lastEventSeq } : {};
  }

  private endRun(run: Run): EndResult {
    if (this.threadOwners.get(run.conversationId) === run.runId) this.threadOwners.delete(run.conversationId);
    run.final = structuredClone({ runId: run.runId, environment: run.environment,
      state: run.blockedReason ? "blocked" : "ended", transcript: run.transcript, logs: run.logs,
      ...(run.blockedReason ? { blockedReason: run.blockedReason } : {}) });
    return structuredClone(run.final);
  }

  private async operate<T>(run: Run, signal: AbortSignal | undefined, action: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController();
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    run.operation = { controller, done };
    try {
      const operationSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      return await action(operationSignal);
    } finally {
      delete run.operation;
      release();
    }
  }

  private get(runId: string): Run {
    const run = this.runs.get(runId);
    if (!run) throw new RunInputError("Unknown runId; runs exist only in this server process");
    return run;
  }

  private assertIdle(run: Run) {
    if (run.operation) throw new RunInputError("A conversation operation is already in progress");
  }

  private identity(run: Run) {
    return { runId: run.runId, environment: run.environment, conversationId: run.conversationId,
      state: run.blockedReason ? "blocked" as const : run.final ? "ended" as const : "active" as const,
      ...(run.blockedReason ? { blockedReason: run.blockedReason } : {}) };
  }

  private log(run: Run, level: string, message: string) {
    appendLog(run.logs, { source: "text-client", level, message, at: new Date().toISOString() });
  }

  private block(run: Run, evidence: string) {
    run.blockedReason = capLogMessage(run.blockedReason ? `${run.blockedReason}; ${evidence}` : evidence);
    this.log(run, "error", evidence);
  }

  private reason(operation: string, error: unknown, signal: AbortSignal) {
    const name = signal.aborted ? (signal.reason as { name?: string } | undefined)?.name
      : error instanceof Error ? error.name : undefined;
    if (name === "TimeoutError") return `${operation} timed out`;
    if (signal.aborted || name === "AbortError") return `${operation} was cancelled`;
    if (error instanceof TextBackendError) return error.message;
    return `${operation} failed at the network/transport layer; check service availability and server configuration`;
  }
}

export function registerTextTools(server: McpServer, runs: TextConversationRuns, sessionId = randomUUID()) {
  let closed = false;
  const session = new AbortController();
  const previous = server.server.onclose;
  server.server.onclose = async () => {
    closed = true;
    session.abort();
    previous?.();
    await runs.closeSession(sessionId);
  };
  const nonempty = z.string().refine(value => value.trim().length > 0, "Must be nonempty");
  const message = z.string().max(MAX_MESSAGE_LENGTH).refine(value => value.trim().length > 0, "Must be nonempty");
  const call = async (action: () => unknown) => {
    try {
      if (closed) throw new RunInputError("MCP session is closed");
      return result(await action());
    } catch (error) {
      return { isError: true, content: [{ type: "text" as const,
        text: error instanceof RunInputError || error instanceof TextBackendError
          ? error.message : "Text QA operation failed; check server logs" }] };
    }
  };
  const sessionSignal = (signal?: AbortSignal) => signal ? AbortSignal.any([session.signal, signal]) : session.signal;
  server.tool("text_conversation_start", "Start a DEV WhatsApp-channel QA run with delivery suppressed.",
    { scenario: nonempty, environment: dev.default("DEV") },
    async ({ scenario, environment }, extra) => call(() => runs.start(scenario, sessionId, environment, sessionSignal(extra?.signal))));
  server.tool("text_conversation_send", "Send one QA message and wait for the reply and turn evidence.",
    { runId: uuid, message }, async ({ runId, message }, extra) =>
      call(() => runs.send(runId, message, sessionSignal(extra?.signal))));
  server.tool("text_conversation_transcript", "Read the ordered user/assistant conversation transcript.",
    { runId: uuid }, async ({ runId }) => call(() => runs.transcript(runId)));
  server.tool("text_conversation_end", "End the QA run and return its transcript and logs.",
    { runId: uuid }, async ({ runId }) => call(() => runs.end(runId)));

  const scope = { environment: dev, threadId: uuid.optional() };
  const cursor = z.string().min(1).max(512).optional();
  const read = (environment: "DEV", path: string, query: Record<string, string | undefined>, signal?: AbortSignal) =>
    call(() => {
      if (environment !== "DEV") throw new RunInputError("Text QA is available only in DEV");
      return runs.read(path, query, sessionSignal(signal));
    });
  server.tool("qa_text_profile_get", "Read the QA account’s BBA profile fields.", scope,
    async ({ environment, threadId }, extra) => read(environment, "profile", { threadId }, extra?.signal));
  server.tool("qa_text_bba_contacts_search", "Find up to 10 BBA contacts by name.",
    { ...scope, query: z.string().trim().min(2).max(100) },
    async ({ environment, threadId, query }, extra) => read(environment, "contacts", { threadId, query }, extra?.signal));
  server.tool("qa_text_active_document_get", "Read the active BBA document’s status and saved fields.",
    { ...scope, cursor },
    async ({ environment, threadId, cursor }, extra) => read(environment, "active-document", { threadId, cursor }, extra?.signal));
  server.tool("qa_text_turn_actions_list", "Read recorded tool actions and outcomes for a QA turn.",
    { ...scope, turnId: uuid, cursor },
    async ({ environment, threadId, turnId, cursor }, extra) =>
      read(environment, `turns/${turnId}/actions`, { threadId, cursor }, extra?.signal));
}
