import { randomUUID } from "node:crypto";
import { appendLog, capLogMessage } from "../qa-run/logs.js";
import type { Environment } from "../config.js";
import { logEvent } from "../logger.js";
import { VoiceCallBudget, voiceBudgetRefusal, voiceBudgetUnavailable } from "./budget.js";
import { optionalVoiceCost, readVoiceCost, type VoiceCostReport } from "./cost.js";
import { createNodeVoiceClient } from "./livekit-client.js";
import { VoiceSpringClient } from "./spring-client.js";
import type { VoiceCallResult, VoiceEndResult, VoiceClient, VoiceClientFactory, VoiceConfig, VoiceDraftTokenFields, VoiceEvent, VoiceTurn } from "./types.js";

type Call = {
  result: VoiceCallResult;
  spring: VoiceSpringClient;
  client?: VoiceClient;
  active: boolean;
  busy: boolean;
  replyGeneration?: number;
  replies?: VoiceTurn[];
  initialAgent?: string;
  initialReadyAt?: number;
  replacements: Set<string>;
  remoteEnded?: boolean;
  finalized?: boolean;
  ending?: boolean;
  departed: Set<string>;
  idle: Set<string>;
  listeners: Set<() => void>;
  disconnecting?: Promise<void>;
};
// Matches superagentv2_agentv2/django_project/apps/voice_assistant/livekit/handoff.py
// wait_for_initialization(..., timeout: float = 15).
const WORKFLOW_INITIALIZATION_TIMEOUT_MS = 15_000;
const now = () => new Date().toISOString();

const sharedBudget = new VoiceCallBudget();
type Budget = Pick<VoiceCallBudget, "reserve" | "status">;

export class VoiceCallManager {
  private calls = new Map<string, Call>();
  constructor(private config: VoiceConfig | ((environment: Environment) => VoiceConfig),
    private factory: VoiceClientFactory = createNodeVoiceClient, private request: typeof fetch = fetch,
    private budget: Budget = sharedBudget, private cost: typeof readVoiceCost = readVoiceCost) {}

  budgetStatus() {
    return this.budget.status();
  }

  private log(call: Call, message: string, level = "info", source = "qa-client") {
    appendLog(call.result.logs, { source, level, message, at: now() });
  }
  private notify(call: Call) { for (const listener of call.listeners) listener(); }
  private blocked(call: Call, reason: string) {
    call.result.blockedReason ??= capLogMessage(reason);
    call.result.status = "blocked";
    this.log(call, reason, "error");
    this.notify(call);
  }
  private handoff(call: Call, identity: string, at: string) {
    if (!call.initialAgent || !call.departed.has(call.initialAgent) ||
      !call.replacements.has(identity) || !call.result.transcript.some(turn => turn.agentIdentity === identity) ||
      call.result.handoffs.some(item => item.to === identity)) return;
    call.result.handoffs.push({ at, from: call.initialAgent, to: identity,
      agent: "v2", evidence: "observed-participant-replacement" });
    this.log(call, `Handoff to v2 inferred from legacy departure and replacement speech (${identity})`, "info", "livekit");
  }
  private event(call: Call, event: VoiceEvent) {
    if (!call.active) return;
    if (event.type === "participant") {
      if (event.connected) {
        call.initialAgent ??= event.identity;
        if (event.identity !== call.initialAgent) call.replacements.add(event.identity);
      } else {
        call.departed.add(event.identity);
        call.idle.delete(event.identity);
        if (event.identity === call.initialAgent) {
          for (const identity of call.replacements) this.handoff(call, identity, now());
        }
      }
      this.log(call, `Agent ${event.identity} ${event.connected ? "joined" : "left"}`, "info", "livekit");
    } else if (event.type === "text") {
      const initial = event.identity === call.initialAgent;
      const replacement = call.replacements.has(event.identity);
      const turn: VoiceTurn = { role: "assistant", text: event.text, at: event.at,
        agentIdentity: event.identity, agent: initial ? "legacy" : replacement ? "v2" : "unknown",
        attribution: initial ? "ordinary-call-route" : replacement ? "observed-participant-replacement" : "unconfirmed" };
      if (initial) call.initialReadyAt ??= Date.now();
      call.result.transcript.push(turn);
      if (call.replies && (event.generation === undefined || event.generation === call.replyGeneration)) call.replies.push(turn);
      if (replacement) this.handoff(call, event.identity, event.at);
      call.idle.delete(event.identity);
    } else if (event.type === "input") call.replyGeneration = event.generation;
    else if (event.type === "busy") {
      call.idle.delete(event.identity);
      if (event.speech && event.identity === call.initialAgent) call.initialReadyAt ??= Date.now();
    }
    else if (event.type === "idle") {
      call.idle.add(event.identity);
      if (event.identity === call.initialAgent) call.initialReadyAt ??= Date.now();
    }
    else if (event.type === "disconnect") {
      if (call.result.transcript.some(turn => turn.role === "assistant")) {
        call.remoteEnded = true;
        if (!call.result.blockedReason) call.result.status = "ended";
        call.active = false;
        call.result.endedAt ||= now();
        call.disconnecting = Promise.resolve();
        this.log(call, "LiveKit call ended remotely after assistant speech", "info", "livekit");
      } else this.blocked(call, "LiveKit disconnected before hang-up");
    }
    else this.blocked(call, event.message);
    this.notify(call);
  }
  private wait(call: Call, ready: () => boolean, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const cleanup = () => { call.listeners.delete(check); signal?.removeEventListener("abort", check); };
      const check = () => {
        const reason = signal?.aborted ? "Voice operation cancelled" : call.result.blockedReason;
        if (reason) { cleanup(); reject(new Error(reason)); }
        else if (call.remoteEnded || call.ending || ready()) { cleanup(); resolve(); }
        else if (!call.active) { cleanup(); reject(new Error("Call ended")); }
      };
      call.listeners.add(check);
      signal?.addEventListener("abort", check, { once: true });
      check();
    });
  }
  private async greeting(call: Call, signal?: AbortSignal): Promise<string | null> {
    const turns = () => call.result.transcript.filter(turn => turn.role === "assistant" && turn.agentIdentity === call.initialAgent);
    const complete = () => !!call.initialAgent && call.idle.has(call.initialAgent) && turns().length > 0;
    if (complete()) return turns().map(turn => turn.text).join("\n");
    const remaining = Math.max(0, call.initialReadyAt! + WORKFLOW_INITIALIZATION_TIMEOUT_MS - Date.now());
    let expired = remaining === 0;
    const timer = setTimeout(() => { expired = true; this.notify(call); }, remaining);
    try {
      await this.wait(call, () => complete() || expired, signal);
      return !expired && complete() ? turns().map(turn => turn.text).join("\n") : null;
    } finally { clearTimeout(timer); }
  }
  private get(callId: string) {
    const call = this.calls.get(callId);
    if (!call) throw new Error("Unknown callId in this MCP session");
    return call;
  }
  private disconnect(call: Call): Promise<void> {
    if (call.disconnecting) return call.disconnecting;
    call.active = false;
    this.notify(call);
    call.disconnecting = (async () => {
      try { await call.client?.disconnect(); }
      catch { this.blocked(call, "LiveKit disconnect failed; room cleanup could not be confirmed"); }
      call.result.endedAt ||= now();
    })();
    return call.disconnecting;
  }

  async start(scenario?: string, signal?: AbortSignal, environment: Environment = "DEV", draft?: VoiceDraftTokenFields) {
    if ([...this.calls.values()].some(call => call.active)) throw new Error("Hang up the active call before starting another");
    // Snapshot settings and the Spring client for this call's entire lifetime.
    const config = { ...(typeof this.config === "function" ? this.config(environment)
      : environment === "DEV" ? this.config : { backendUrl: "", apiKey: "", userId: "", timeZone: this.config.timeZone }) };
    const missing = ([['backendUrl', 'QA_VOICE_BACKEND_URL'], ['apiKey', 'QA_VOICE_API_KEY'],
      ['userId', 'QA_VOICE_USER_ID']] as const)
      .filter(([key]) => !config[key]?.trim()).map(([, name]) => `${name}_${environment}`);
    const configProblem = missing.length ? `${environment} voice client is not configured: set ${missing.join(", ")}` : undefined;
    const call: Call = { spring: new VoiceSpringClient(config, this.request), active: true, busy: true, departed: new Set(), replacements: new Set(), idle: new Set(), listeners: new Set(),
      result: { callId: randomUUID(), environment, roomName: "", status: "blocked", transcript: [], logs: [], handoffs: [], startedAt: now(), endedAt: "" } };
    this.calls.set(call.result.callId, call);
    if (scenario) this.log(call, `Scenario: ${scenario}`);
    let failureCategory = "configuration_invalid";
    let initialGreeting: string | null = null;
    try {
      if (configProblem) throw new Error(configProblem);
      const backend = new URL(config.backendUrl);
      if (!["https:", "http:"].includes(backend.protocol) || backend.username || backend.password) throw new Error("Invalid backend URL");
      signal?.throwIfAborted();
      let exhausted;
      try {
        exhausted = await this.budget.reserve(call.result.callId, signal);
      } catch {
        if (signal?.aborted) signal.throwIfAborted();
        this.log(call, `${voiceBudgetUnavailable} Proceeding without a budget check.`, "warn");
        logEvent("voice_budget_unavailable", { level: "warn", environment, call_id: call.result.callId });
      }
      if (exhausted) {
        this.blocked(call, voiceBudgetRefusal(exhausted));
        await this.disconnect(call);
        return structuredClone(call.result);
      }
      signal?.throwIfAborted();
      if (!call.active) throw new Error("Call ended while checking the budget");
      failureCategory = "token_request_failed";
      const token = await call.spring.token(signal, environment, draft);
      call.result.roomName = token.roomName;
      if (!call.active) throw new Error("Call ended during token request");
      failureCategory = "livekit_connect_failed";
      call.client = await this.factory(event => this.event(call, event));
      if (!call.active) { await call.client.disconnect(); throw new Error("Call ended during client creation"); }
      // RTC owns connection timing; greeting completion is bounded after observed readiness.
      const cancel = () => { this.blocked(call, "Voice operation cancelled"); void this.disconnect(call); };
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        signal?.throwIfAborted();
        await call.client.connect(token.url, token.token);
        failureCategory = "agent_not_ready";
        await this.wait(call, () => call.initialReadyAt !== undefined, signal);
        initialGreeting = await this.greeting(call, signal);
      } finally { signal?.removeEventListener("abort", cancel); }
      this.log(call, "Caller connected; agent ready; no microphone published");
      return { callId: call.result.callId, environment: call.result.environment, roomName: call.result.roomName,
        greeting: initialGreeting };
    } catch (error) {
      if (signal?.aborted || !call.active && !call.remoteEnded) failureCategory = "cancelled";
      this.log(call, `Voice call start failed: ${failureCategory}`, "error");
      const safe = configProblem ?? (error instanceof Error && /^(Spring POST \/v1\/livekit\/token returned HTTP \d{3}|Spring returned an invalid LiveKit token response)$/.test(error.message)
        ? error.message : `Voice call start failed: ${failureCategory}`);
      this.blocked(call, safe);
      await this.disconnect(call);
      return structuredClone(call.result);
    } finally { call.busy = false; }
  }
  async send(callId: string, text: string, signal?: AbortSignal) {
    const call = this.get(callId);
    if (!call.active) return structuredClone(call.result);
    if (call.result.blockedReason) { await this.disconnect(call); return structuredClone(call.result); }
    if (call.busy) throw new Error("Another operation is in progress for this call");
    if (!text.trim()) throw new Error("Text must not be blank");
    call.busy = true;
    const received: VoiceTurn[] = [];
    call.replies = received;
    call.replyGeneration = undefined;
    const replies = () => received;
    const response = () => ({ callId, environment: call.result.environment, roomName: call.result.roomName, reply: replies().map(turn => turn.text).join("\n"),
      turns: structuredClone(replies()), handoffs: structuredClone(call.result.handoffs) });
    try {
      signal?.throwIfAborted();
      call.idle.clear();
      call.result.transcript.push({ role: "user", text, at: now() });
      await call.client!.sendText(text);
      await this.wait(call, () => replies().some(turn => call.idle.has(turn.agentIdentity!)), signal);
      return response();
    } catch {
      if ((call.remoteEnded || call.ending) && !call.result.blockedReason && !signal?.aborted) return response();
      this.blocked(call, "Voice reply failed, was cancelled, or the call ended before completion");
      await this.disconnect(call);
      return structuredClone(call.result);
    } finally { call.busy = false; call.replies = undefined; }
  }
  transcript(callId: string) {
    const call = this.get(callId);
    return structuredClone({ callId, environment: call.result.environment, roomName: call.result.roomName, active: call.active,
      transcript: call.result.transcript, handoffs: call.result.handoffs, logs: call.result.logs,
      blockedReason: call.result.blockedReason });
  }
  async hangUp(callId: string): Promise<VoiceEndResult & { cost?: VoiceCostReport }> {
    const call = this.get(callId);
    if (!call.finalized) {
      call.ending = true;
      await this.disconnect(call);
      call.result.status = call.result.blockedReason ? "blocked" : "ended";
      call.finalized = true;
    }
    const cost = call.result.roomName
      ? await optionalVoiceCost(this.cost, call.result.environment, call.result.roomName)
      : undefined;
    return structuredClone({ callId, environment: call.result.environment,
      ...(cost ? { cost } : {}),
      state: call.result.blockedReason ? "blocked" : "ended",
      transcript: call.result.transcript, logs: call.result.logs,
      ...(call.result.blockedReason ? { blockedReason: call.result.blockedReason } : {}) });
  }
  async close() {
    await Promise.all([...this.calls.values()].filter(call => call.active).map(async call => {
      this.blocked(call, "MCP session closed");
      await this.disconnect(call);
    }));
  }
}
