import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { VoiceCallManager } from "./call-manager.js";
import type { VoiceConfig } from "./types.js";

export function loadVoiceConfig(): VoiceConfig {
  return {
    backendUrl: process.env.QA_VOICE_BACKEND_URL?.trim() ?? "",
    apiKey: process.env.QA_VOICE_API_KEY?.trim() ?? "",
    userId: process.env.QA_VOICE_USER_ID?.trim() ?? "",
    timeZone: process.env.QA_VOICE_TIME_ZONE?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}
const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }],
  ...(value && typeof value === "object" && "status" in value && value.status === "blocked" ? { isError: true } : {}) });

export function registerVoiceTools(server: McpServer, calls = new VoiceCallManager(loadVoiceConfig())) {
  server.tool("voice_call_start", "Start an ordinary voice call as the configured QA user. Waits for agent readiness. No microphone; follows legacy-to-v2 handoff in the same room.",
    { scenario: z.string().optional() }, async ({ scenario }, extra) => json(await calls.start(scenario, extra.signal)));
  server.tool("voice_call_send_text", "Speak by typed text and wait for the assistant transcript and listening state. No additional response time limit; cancel or hang up to stop waiting.",
    { callId: z.string(), text: z.string().trim().min(1) }, async ({ callId, text }, extra) => json(await calls.send(callId, text, extra.signal)));
  server.tool("voice_call_transcript", "Read captured turns with agent identity, attribution, and timestamped observed handoffs.",
    { callId: z.string() }, async ({ callId }) => json(calls.transcript(callId)));
  server.tool("voice_call_hang_up", "Disconnect and return VoiceCallResult. Caller supplies pass/fail; transport or evidence failures remain blocked. Spring transcript is best effort.",
    { callId: z.string(), status: z.enum(["pass", "fail"]), expected: z.string().optional(), actual: z.string().optional() },
    async ({ callId, status, expected, actual }, extra) => json(await calls.hangUp(callId, status, expected, actual, extra.signal)));
  const previous = server.server.onclose;
  server.server.onclose = () => { previous?.(); void calls.close(); };
  return calls;
}
