import { randomUUID } from "node:crypto";
import { createNodeVoiceClient } from "./livekit-client.js";
import { VoiceSpringClient } from "./spring-client.js";
import type { VoiceCallResult, VoiceClient, VoiceClientFactory, VoiceConfig, VoiceEvent, VoiceTurn } from "./types.js";

type Call = {
  result: VoiceCallResult;
  client?: VoiceClient;
  active: boolean;
  busy: boolean;
  initialAgent?: string;
  departed: Set<string>;
  idle: Set<string>;
  listeners: Set<() => void>;
  disconnecting?: Promise<void>;
};
const now = () => new Date().toISOString();

export class VoiceCallManager {
  private calls = new Map<string, Call>();
  private spring: VoiceSpringClient;
  constructor(private config: VoiceConfig, private factory: VoiceClientFactory = createNodeVoiceClient,
    request: typeof fetch = fetch) { this.spring = new VoiceSpringClient(config, request); }

  private log(call: Call, message: string, level = "info", source = "qa-client") {
    call.result.logs.push({ source, level, message, at: now() });
  }
  private notify(call: Call) { for (const listener of call.listeners) listener(); }
  private blocked(call: Call, reason: string) {
    call.result.blockedReason ??= reason;
    call.result.status = "blocked";
    this.log(call, reason, "error");
    this.notify(call);
  }
  private event(call: Call, event: VoiceEvent) {
    if (!call.active) return;
    if (event.type === "participant") {
      if (event.connected) call.initialAgent ??= event.identity;
      else { call.departed.add(event.identity); call.idle.delete(event.identity); }
      this.log(call, `Agent ${event.identity} ${event.connected ? "joined" : "left"}`, "info", "livekit");
    } else if (event.type === "text") {
      const initial = event.identity === call.initialAgent;
      const replacement = !initial && !!call.initialAgent && call.departed.has(call.initialAgent);
      if (replacement && !call.result.handoffs.some(item => item.to === event.identity)) {
        call.result.handoffs.push({ at: event.at, from: call.initialAgent!, to: event.identity,
          agent: "v2", evidence: "observed-participant-replacement" });
        this.log(call, `Handoff to v2 inferred from legacy departure and replacement speech (${event.identity})`, "info", "livekit");
      }
      call.result.transcript.push({ role: "assistant", text: event.text, at: event.at,
        agentIdentity: event.identity, agent: initial ? "legacy" : replacement ? "v2" : "unknown",
        attribution: initial ? "ordinary-call-route" : replacement ? "observed-participant-replacement" : "unconfirmed" });
      call.idle.delete(event.identity);
    } else if (event.type === "idle") call.idle.add(event.identity);
    else if (event.type === "disconnect") this.blocked(call, "LiveKit disconnected before hang-up");
    else this.blocked(call, event.message);
    this.notify(call);
  }
  private wait(call: Call, ready: () => boolean, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const cleanup = () => { call.listeners.delete(check); signal?.removeEventListener("abort", check); };
      const check = () => {
        const reason = signal?.aborted ? "Voice operation cancelled" : call.result.blockedReason;
        if (reason || !call.active) { cleanup(); reject(new Error(reason ?? "Call ended")); }
        else if (ready()) { cleanup(); resolve(); }
      };
      call.listeners.add(check);
      signal?.addEventListener("abort", check, { once: true });
      check();
    });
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

  async start(scenario?: string, signal?: AbortSignal) {
    if ([...this.calls.values()].some(call => call.active)) throw new Error("Hang up the active call before starting another");
    const call: Call = { active: true, busy: true, departed: new Set(), idle: new Set(), listeners: new Set(),
      result: { callId: randomUUID(), roomName: "", status: "blocked", transcript: [], logs: [], handoffs: [], startedAt: now(), endedAt: "" } };
    this.calls.set(call.result.callId, call);
    if (scenario) this.log(call, `Scenario: ${scenario}`);
    try {
      if (!this.config.backendUrl || !this.config.apiKey || !this.config.userId) {
        throw new Error("Configure QA_VOICE_BACKEND_URL, QA_VOICE_API_KEY and QA_VOICE_USER_ID");
      }
      const backend = new URL(this.config.backendUrl);
      if (!["https:", "http:"].includes(backend.protocol) || backend.username || backend.password) throw new Error("Invalid backend URL");
      signal?.throwIfAborted();
      const token = await this.spring.token(signal);
      call.result.roomName = token.roomName;
      if (!call.active) throw new Error("Call ended during token request");
      call.client = await this.factory(event => this.event(call, event));
      if (!call.active) { await call.client.disconnect(); throw new Error("Call ended during client creation"); }
      // RTC has its own connection timeout. No QA call duration or response timer is added.
      const cancel = () => { this.blocked(call, "Voice operation cancelled"); void this.disconnect(call); };
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        signal?.throwIfAborted();
        await call.client.connect(token.url, token.token);
        await this.wait(call, () => call.idle.size > 0, signal);
      } finally { signal?.removeEventListener("abort", cancel); }
      this.log(call, "Caller connected; agent ready; no microphone published");
      return { callId: call.result.callId, roomName: call.result.roomName,
        greeting: call.result.transcript.filter(turn => turn.role === "assistant").map(turn => turn.text).join("\n") || undefined };
    } catch (error) {
      const safe = error instanceof Error && /^(Configure QA_VOICE_|Spring .*returned HTTP|Spring returned an invalid)/.test(error.message)
        ? error.message : "Voice call start failed or was cancelled";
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
    const offset = call.result.transcript.length;
    try {
      signal?.throwIfAborted();
      call.idle.clear();
      call.result.transcript.push({ role: "user", text, at: now() });
      await call.client!.sendText(text);
      const replies = () => call.result.transcript.slice(offset).filter(turn => turn.role === "assistant");
      await this.wait(call, () => replies().some(turn => call.idle.has(turn.agentIdentity!)), signal);
      return { callId, roomName: call.result.roomName, reply: replies().map(turn => turn.text).join("\n"),
        turns: structuredClone(replies()), handoffs: structuredClone(call.result.handoffs) };
    } catch {
      this.blocked(call, "Voice reply failed, was cancelled, or the call ended before completion");
      await this.disconnect(call);
      return structuredClone(call.result);
    } finally { call.busy = false; }
  }
  transcript(callId: string) {
    const call = this.get(callId);
    return structuredClone({ callId, roomName: call.result.roomName, active: call.active,
      transcript: call.result.transcript, handoffs: call.result.handoffs, logs: call.result.logs,
      blockedReason: call.result.blockedReason });
  }
  async hangUp(callId: string, status: "pass" | "fail", expected?: string, actual?: string, signal?: AbortSignal): Promise<VoiceCallResult> {
    const call = this.get(callId);
    if (call.result.endedAt) return structuredClone(call.result);
    if (call.busy) this.blocked(call, "Call hung up while an operation was incomplete");
    if (!call.result.transcript.some(turn => turn.role === "assistant")) this.blocked(call, "No assistant transcript captured");
    call.result.status = call.result.blockedReason ? "blocked" : status;
    call.result.expected = expected;
    call.result.actual = actual;
    await this.disconnect(call);
    if (call.result.roomName) {
      try {
        call.result.finalTranscript = await this.spring.finalTranscript(call.result.roomName, signal);
        this.log(call, call.result.finalTranscript ? "Spring transcript snapshot fetched after disconnect; final persistence is asynchronous"
          : "Spring final transcript not yet available", call.result.finalTranscript ? "info" : "warn", "spring");
      } catch { this.log(call, "Spring final transcript unavailable; live transcript retained", "warn", "spring"); }
    }
    return structuredClone(call.result);
  }
  async close() {
    await Promise.all([...this.calls.values()].filter(call => call.active).map(async call => {
      this.blocked(call, "MCP session closed");
      await this.disconnect(call);
    }));
  }
}
