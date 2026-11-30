import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Environment, QaMcpConfig } from "../config.js";
import { result } from "../evidence.js";
import { buildQaRunReport, renderQaRunMarkdown, type QaRunReport } from "./report.js";

type TextConfig = Partial<Pick<QaMcpConfig, "textAssistantBaseUrl" | "textAssistantBearerToken" | "textEnvironments">>;
type Binding = { baseUrl?: URL; token: string; configProblem?: string };
type Verdict = { status: "pass" | "fail"; expected: string; actual: string };
type EndResult = { conversationId: string; report: QaRunReport; markdown: string };
type Run = Pick<QaRunReport, "runId" | "environment" | "scenario" | "startedAt" | "transcript" | "logs" | "adapterSignals" | "blockedReason"> & {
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
  constructor(private readonly config: TextConfig, private readonly request: typeof fetch = fetch) {}

  private bind(environment: Environment): Binding {
    const config = this.config.textEnvironments?.[environment]
      ?? (environment === "DEV" ? this.config : {});
    const binding: Binding = { token: config.textAssistantBearerToken?.trim() ?? "" };
    const missing = [
      ...(!config.textAssistantBaseUrl?.trim() ? [`QA_TEXT_ASSISTANT_BASE_URL_${environment}`] : []),
      ...(!binding.token ? [`QA_TEXT_ASSISTANT_BEARER_TOKEN_${environment}`] : []),
    ];
    if (missing.length) {
      binding.configProblem = `${environment} text client is not configured: set ${missing.join(", ")}`;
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
    const run: Run = { runId: randomUUID(), conversationId: randomUUID(), sessionId, scenario, environment,
      binding: this.bind(environment),
      startedAt: new Date().toISOString(), transcript: [], logs: [], adapterSignals: [], busy: false };
    if (run.binding.configProblem) this.block(run, run.binding.configProblem);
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

  async end(runId: string, verdict: Verdict): Promise<EndResult> {
    const run = this.get(runId);
    this.assertIdle(run);
    if (run.final) return structuredClone(run.final);
    if (!["pass", "fail"].includes(verdict.status) || !verdict.expected.trim() || !verdict.actual.trim()) {
      throw new RunInputError("End requires pass or fail with nonempty expected and actual");
    }
    return this.endRun(run, verdict);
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
      return this.endRun(run, { status: "fail", expected: "Conversation ended explicitly",
        actual: "session closed before end" });
    }));
  }

  private async endRun(run: Run, verdict: Verdict): Promise<EndResult> {
    this.beginOperation(run);
    try {
      if (!run.binding.configProblem) {
        const response = await this.request(new URL(`internal/text-assistant/conversations/${run.conversationId}/`, run.binding.baseUrl), {
          method: "DELETE", redirect: "error", headers: { Authorization: `Bearer ${run.binding.token}` },
        });
        this.log(run, "info", `Cleanup HTTP ${response.status}; conversation_id=${run.conversationId}`);
        if (!response.ok) this.block(run, `Text cleanup failed with HTTP ${response.status}; conversation_id=${run.conversationId}`);
      }
    } catch (error) {
      this.block(run, this.transportReason("Text cleanup", error));
    }
    const report = buildQaRunReport({ runId: run.runId, environment: run.environment, channel: "text", scenario: run.scenario,
      startedAt: run.startedAt, ...verdict, blockedReason: run.blockedReason,
      transcript: run.transcript, logs: run.logs, adapterSignals: run.adapterSignals });
    run.final = { conversationId: run.conversationId, report, markdown: renderQaRunMarkdown(report) };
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
      state: run.final ? "ended" as const : run.blockedReason ? "blocked" as const : "active" as const,
      ...(run.blockedReason ? { blockedReason: run.blockedReason } : {}) };
  }

  private log(run: Run, level: string, message: string) {
    run.logs.push({ source: "text-client", level, message, at: new Date().toISOString() });
  }

  // Django text-client failures do not establish a codex-http-adapter failure.
  private block(run: Run, evidence: string) {
    run.blockedReason = run.blockedReason ? `${run.blockedReason}; ${evidence}` : evidence;
    this.log(run, "error", evidence);
  }

  private transportReason(operation: string, error: unknown): string {
    const timeout = error instanceof Error && /TimeoutError|AbortError/.test(error.name);
    return `${operation} ${timeout ? "timed out or was aborted" : "failed at the network/transport layer"}; check service availability and server configuration`;
  }

  private captureTrace(run: Run, trace: unknown) {
    if (trace == null) return;
    // Reuse the existing evidence redaction before encoding trace data into log strings.
    const clean = JSON.parse(result(trace).content[0].text);
    const events: unknown[] = Array.isArray(clean?.events) ? clean.events : [];
    for (const event of events) {
      const item = event as { at?: unknown; kind?: unknown } | null;
      run.logs.push({ source: "django-text-trace", level: "info", message: JSON.stringify(event),
        at: typeof item?.at === "string" ? item.at : new Date().toISOString() });
    }
    if (clean?.omitted_events) this.log(run, "warn", `Django trace omitted ${clean.omitted_events} events`);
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
  server.tool("text_conversation_start", "Start an in-memory Django text AI QA run in DEV (default) or STAGING (production data). Does not exercise WhatsApp delivery.",
    { scenario: nonempty, environment: z.enum(["DEV", "STAGING"]).default("DEV") },
    async ({ scenario, environment }) => call(() => runs.start(scenario, sessionId, environment)));
  server.tool("text_conversation_send", "Send one user message and append Django's reply. Await each send before sending another. Client or service failures block the run.",
    { runId, message: nonempty }, async ({ runId, message }) => call(() => runs.send(runId, message)));
  server.tool("text_conversation_transcript", "Read the ordered user/assistant transcript of an active or ended text run.",
    { runId }, async ({ runId }) => call(() => runs.transcript(runId)));
  server.tool("text_conversation_end", "Delete the Django conversation and return a QA report plus defect markdown. Supply your verdict; client or service failures, including cleanup blockers, override pass/fail. Repeated end returns the original report.",
    { runId, status: z.enum(["pass", "fail"]), expected: nonempty, actual: nonempty },
    async ({ runId, ...verdict }) => call(() => runs.end(runId, verdict)));
}
