import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Environment, QaMcpConfig } from "../config.js";
import { result } from "../evidence.js";
import { appendLog, capLogMessage, summarizeTraceEvent, type InteractionLog } from "./logs.js";

type TextConfig = Partial<Pick<QaMcpConfig, "textAssistantBaseUrl" | "textAssistantBearerToken" | "textConnectionId" | "textEnvironments">>;
type Binding = { baseUrl?: URL; token: string; connectionId: string; configProblem?: string };
type EndResult = {
  runId: string;
  environment: Environment;
  state: "ended" | "blocked";
  transcript: { role: "user" | "assistant"; text: string; at: string }[];
  logs: InteractionLog[];
  blockedReason?: string;
};
type Run = Pick<EndResult, "runId" | "environment" | "transcript" | "logs" | "blockedReason"> & {
  binding: Binding;
  conversationId: string;
  sessionId: string;
  pending?: Promise<void>;
  release?: () => void;
  busy: boolean;
  final?: EndResult;
};

class RunInputError extends Error {}

/** Process-wide storage; each run is owned and evicted by its MCP session. */
export class TextConversationRuns {
  private readonly runs = new Map<string, Run>();
  private readonly connections = new Map<string, string>();
  constructor(private readonly config: TextConfig, private readonly request: typeof fetch = fetch) {}

  private bind(environment: Environment): Binding {
    const config = this.config.textEnvironments?.[environment]
      ?? (environment === "DEV" ? this.config : {});
    const binding: Binding = { token: config.textAssistantBearerToken?.trim() ?? "",
      connectionId: config.textConnectionId?.trim().toLowerCase() ?? "" };
    const missing = [
      ...(!config.textAssistantBaseUrl?.trim() ? [`QA_TEXT_ASSISTANT_BASE_URL_${environment}`] : []),
      ...(!binding.token ? [`QA_TEXT_ASSISTANT_BEARER_TOKEN_${environment}`] : []),
      ...(!binding.connectionId ? [`QA_TEXT_CONNECTION_ID_${environment}`] : []),
    ];
    if (missing.length) {
      binding.configProblem = `${environment} text client is not configured: set ${missing.join(", ")}`;
      return binding;
    }
    if (!z.string().uuid().safeParse(binding.connectionId).success) {
      binding.configProblem = `QA_TEXT_CONNECTION_ID_${environment} must be a UUID`;
      return binding;
    }
    try {
      const url = new URL(config.textAssistantBaseUrl!);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
      url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
      binding.baseUrl = url;
    } catch {
      binding.configProblem = `QA_TEXT_ASSISTANT_BASE_URL_${environment} must be an HTTP(S) base URL without credentials, query, or fragment`;
    }
    return binding;
  }

  start(scenario: string, sessionId = "local", environment: Environment = "DEV") {
    if (!scenario.trim()) throw new RunInputError("Scenario must be nonempty");
    const binding = this.bind(environment);
    const run: Run = { runId: randomUUID(), conversationId: binding.connectionId, sessionId, environment,
      binding,
      transcript: [], logs: [], busy: false };
    if (binding.configProblem) this.block(run, binding.configProblem);
    else {
      const owner = this.connections.get(run.conversationId);
      if (owner) this.block(run, `Connection already has open run ${owner}; end that run first`);
      else this.connections.set(run.conversationId, run.runId);
    }
    this.runs.set(run.runId, run);
    return this.identity(run);
  }

  transcript(runId: string) {
    const run = this.get(runId);
    return structuredClone({ ...this.identity(run), transcript: run.transcript });
  }

  async send(runId: string, message: string) {
    const run = this.get(runId);
    this.assertIdle(run);
    if (run.final) throw new RunInputError("Conversation has ended");
    if (!message.trim()) throw new RunInputError("Message must be nonempty");
    if (run.blockedReason) return { ...this.identity(run), reply: null };
    this.beginOperation(run);
    run.transcript.push({ role: "user", text: message, at: new Date().toISOString() });
    const turnId = randomUUID();
    try {
      const response = await this.request(new URL("internal/text-assistant/respond/", run.binding.baseUrl), {
        method: "POST", redirect: "error",
        headers: { Authorization: `Bearer ${run.binding.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversation_id: run.conversationId, turn_id: turnId,
          messages: run.transcript.map(turn => ({ role: turn.role, content: turn.text })) }),
      });
      this.log(run, "info", `Respond HTTP ${response.status}; turn_id=${turnId}`);
      // Parse error traces too; never retain arbitrary error bodies or provider errors.
      const body = await response.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      this.captureTrace(run, body?.trace);
      if (!response.ok) {
        this.block(run, `Text response failed with HTTP ${response.status}; turn_id=${turnId}`);
      } else if (typeof body?.text !== "string" || !body.text.trim()) {
        this.block(run, `Text response did not contain nonempty text; turn_id=${turnId}`);
      } else {
        run.transcript.push({ role: "assistant", text: body.text, at: new Date().toISOString() });
        return { ...this.identity(run), reply: body.text };
      }
    } catch (error) {
      this.block(run, this.transportReason("Text response", error));
    } finally {
      this.finishOperation(run);
    }
    return { ...this.identity(run), reply: null };
  }

  async end(runId: string): Promise<EndResult> {
    const run = this.get(runId);
    this.assertIdle(run);
    if (run.final) return structuredClone(run.final);
    return this.endRun(run);
  }

  async closeSession(sessionId: string): Promise<EndResult[]> {
    const owned = [...this.runs.values()].filter(run => run.sessionId === sessionId);
    // Evict synchronously so no new operation can race session cleanup.
    for (const run of owned) {
      this.runs.delete(run.runId);
      if (!run.final) this.block(run, "session closed before end");
    }
    return Promise.all(owned.map(async run => {
      // A pending POST must settle before DELETE to avoid recreating the conversation.
      await run.pending;
      if (run.final) return structuredClone(run.final);
      return this.endRun(run);
    }));
  }

  private async endRun(run: Run): Promise<EndResult> {
    this.beginOperation(run);
    try {
      if (this.connections.get(run.conversationId) === run.runId) {
        for (let attempt = 0; attempt < 2; attempt++) {
          let response: Response;
          try {
            response = await this.request(new URL(`internal/text-assistant/conversations/${run.conversationId}/`, run.binding.baseUrl), {
              method: "DELETE", redirect: "error", headers: { Authorization: `Bearer ${run.binding.token}` },
            });
          } catch (error) {
            if (attempt === 1) throw error;
            this.log(run, "warn", "Text cleanup transport error; retrying DELETE once");
            continue;
          }
          this.log(run, "info", `Cleanup HTTP ${response.status}; conversation_id=${run.conversationId}`);
          if (!response.ok) this.block(run, `Text cleanup failed with HTTP ${response.status}; conversation_id=${run.conversationId}`);
          break;
        }
      }
    } catch (error) {
      this.block(run, this.transportReason("Text cleanup", error));
    }
    // Hold ownership through DELETE (including its retry), even after session eviction.
    if (this.connections.get(run.conversationId) === run.runId) this.connections.delete(run.conversationId);
    run.final = structuredClone({ runId: run.runId, environment: run.environment,
      state: run.blockedReason ? "blocked" : "ended", transcript: run.transcript, logs: run.logs,
      ...(run.blockedReason ? { blockedReason: run.blockedReason } : {}) });
    this.finishOperation(run);
    return structuredClone(run.final);
  }

  private beginOperation(run: Run) {
    run.busy = true;
    run.pending = new Promise(resolve => { run.release = resolve; });
  }

  private finishOperation(run: Run) {
    run.busy = false;
    run.release?.();
    delete run.release;
    delete run.pending;
  }

  private get(runId: string): Run {
    const run = this.runs.get(runId);
    if (!run) throw new RunInputError("Unknown runId; runs exist only in this server process");
    return run;
  }

  private assertIdle(run: Run) {
    if (run.busy) throw new RunInputError("A conversation operation is already in progress");
  }

  private identity(run: Run) {
    return { runId: run.runId, environment: run.environment, conversationId: run.conversationId,
      state: run.blockedReason ? "blocked" as const : run.final ? "ended" as const : "active" as const,
      ...(run.blockedReason ? { blockedReason: run.blockedReason } : {}) };
  }

  private log(run: Run, level: string, message: string) {
    appendLog(run.logs, { source: "text-client", level, message, at: new Date().toISOString() });
  }

  // Django text-client failures do not establish a codex-http-adapter failure.
  private block(run: Run, evidence: string) {
    run.blockedReason = capLogMessage(run.blockedReason ? `${run.blockedReason}; ${evidence}` : evidence);
    this.log(run, "error", evidence);
  }

  private transportReason(operation: string, error: unknown): string {
    const timeout = error instanceof Error && /TimeoutError|AbortError/.test(error.name);
    return `${operation} ${timeout ? "timed out or was aborted" : "failed at the network/transport layer"}; check service availability and server configuration`;
  }

  private captureTrace(run: Run, trace: unknown) {
    if (!trace || typeof trace !== "object") return;
    const { events, omitted_events } = trace as { events?: unknown; omitted_events?: unknown };
    for (const event of Array.isArray(events) ? events : []) {
      if (!event || typeof event !== "object") continue;
      const item = event as { kind?: unknown; name?: unknown; at?: unknown };
      const message = JSON.parse(result({ message: summarizeTraceEvent(event) }).content[0].text).message as string;
      const timestamp = typeof item.at === "string" && item.at.length <= 40 ? Date.parse(item.at) : NaN;
      appendLog(run.logs, { source: "django-text-trace", level: "info", message,
        at: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : new Date().toISOString() });
    }
    if (typeof omitted_events === "number" && Number.isFinite(omitted_events) && omitted_events > 0) {
      this.log(run, "warn", `Django trace omitted ${omitted_events} events`);
    }
  }
}

export function registerTextTools(server: McpServer, runs: TextConversationRuns, sessionId = randomUUID()) {
  let closed = false;
  const previous = server.server.onclose;
  server.server.onclose = async () => {
    closed = true;
    previous?.();
    await runs.closeSession(sessionId);
  };
  const runId = z.string().uuid();
  const nonempty = z.string().refine(value => value.trim().length > 0, "Must be nonempty");
  const call = async (action: () => unknown) => {
    try {
      if (closed) throw new RunInputError("MCP session is closed");
      return result(await action());
    }
    catch (error) {
      return { isError: true, content: [{ type: "text" as const,
        text: error instanceof RunInputError ? error.message : "Text QA operation failed; check server logs" }] };
    }
  };
  server.tool("text_conversation_start", "Start a Django text conversation in DEV (default) or STAGING (production data). Does not exercise WhatsApp delivery.",
    { scenario: nonempty, environment: z.enum(["DEV", "STAGING"]).default("DEV") },
    async ({ scenario, environment }) => call(() => runs.start(scenario, sessionId, environment)));
  server.tool("text_conversation_send", "Send one user message and append Django's reply. Await each send before sending another. Client or service failures block the run.",
    { runId, message: nonempty }, async ({ runId, message }) => call(() => runs.send(runId, message)));
  server.tool("text_conversation_transcript", "Read the ordered user/assistant conversation transcript.",
    { runId }, async ({ runId }) => call(() => runs.transcript(runId)));
  server.tool("text_conversation_end", "End the Django conversation and return its state, transcript, and short logs. Repeated end returns the same result.",
    { runId }, async ({ runId }) => call(() => runs.end(runId)));
}
