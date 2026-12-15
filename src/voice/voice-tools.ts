import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { voiceBudgetUnavailable } from "./budget.js";
import { VoiceCallManager } from "./call-manager.js";
import { loadVoiceConfig } from "../config.js";
export { loadVoiceConfig } from "../config.js";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }],
  ...(value && typeof value === "object" && (("status" in value && value.status === "blocked") || ("state" in value && value.state === "blocked")) ? { isError: true } : {}) });

export function registerVoiceTools(server: McpServer, calls = new VoiceCallManager(loadVoiceConfig)) {
  server.tool("voice_call_budget", "Read shared QA voice call budget usage and the next opening in UTC.", {},
    async () => {
      try { return json(await calls.budgetStatus()); }
      catch { return json({ status: "blocked", blockedReason: voiceBudgetUnavailable }); }
    });
  server.tool("voice_call_start", "Check the shared budget, then start a voice interaction in DEV (default) or STAGING (production data). Wait for agent readiness; send typed input without a microphone. Returns greeting text or null.",
    { scenario: z.string().optional(), environment: z.enum(["DEV", "STAGING"]).default("DEV") },
    async ({ scenario, environment }, extra) => json(await calls.start(scenario, extra.signal, environment)));
  server.tool("voice_call_send_text", "Send typed input and wait for completed assistant speech. Cancel or hang up to stop waiting.",
    { callId: z.string(), text: z.string().trim().min(1) }, async ({ callId, text }, extra) => json(await calls.send(callId, text, extra.signal)));
  server.tool("voice_call_transcript", "Read captured turns, agent attribution, handoffs, and recent logs.",
    { callId: z.string() }, async ({ callId }) => json(calls.transcript(callId)));
  server.tool("voice_call_hang_up", "End the voice interaction and return its state, transcript, recent logs, and available cost so far.",
    { callId: z.string() },
    async ({ callId }) => json(await calls.hangUp(callId)));
  const previous = server.server.onclose;
  server.server.onclose = () => { previous?.(); void calls.close(); };
  return calls;
}
