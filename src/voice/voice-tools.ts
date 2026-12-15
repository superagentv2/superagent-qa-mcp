import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { voiceBudgetUnavailable } from "./budget.js";
import { VoiceCallManager } from "./call-manager.js";
import { loadVoiceConfig } from "../config.js";
import type { VoiceDraftTokenFields } from "./types.js";
export { loadVoiceConfig } from "../config.js";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }],
  ...(value && typeof value === "object" && (("status" in value && value.status === "blocked") || ("state" in value && value.state === "blocked")) ? { isError: true } : {}) });

// Matches the web voice route: only TRA and Lease counters add explicit workflow context.
const draftEntries = {
  purchase: { initialAction: "EDIT_CONTRACT" },
  bba: { initialAction: "EDIT_BBA" },
  tra: { initialAction: "EDIT_TRA", productFamily: "LEASE", workflow: "tra", action: "edit" },
  lease_counter_offer: { initialAction: "EDIT_COUNTER_OFFER", productFamily: "LEASE", workflow: "lease_counter_offer", action: "edit" },
  purchase_counter_offer: { initialAction: "EDIT_COUNTER_OFFER" },
} as const satisfies Record<string, Omit<VoiceDraftTokenFields, "contractId">>;

export function registerVoiceTools(server: McpServer, calls = new VoiceCallManager(loadVoiceConfig)) {
  server.tool("voice_call_budget", "Read shared QA voice call budget usage and the next opening in UTC.", {},
    async () => {
      try { return json(await calls.budgetStatus()); }
      catch { return json({ status: "blocked", blockedReason: voiceBudgetUnavailable }); }
    });
  server.tool("voice_call_start", "Check the shared budget, then start a voice interaction in DEV (default) or STAGING (production data). Wait for agent readiness; send typed input without a microphone. Returns greeting text or null. Set workflow and documentId to open an existing Purchase, BBA, TRA, Lease counter-offer, or Purchase counter-offer draft as the app does, with dealId if known and parentCounterId for a counter draft with a parent. Plain Lease draft entry is unsupported.",
    {
      scenario: z.string().optional(), environment: z.enum(["DEV", "STAGING"]).default("DEV"),
      workflow: z.enum(["lease", "purchase", "bba", "tra", "lease_counter_offer", "purchase_counter_offer"]).optional(),
      documentId: z.string().optional(), dealId: z.string().trim().min(1).optional(), parentCounterId: z.string().trim().min(1).optional(),
    },
    async ({ scenario, environment, workflow, documentId, dealId, parentCounterId }, extra) => {
      if (workflow === "lease") {
        return json({ status: "blocked", blockedReason: "Opening an existing plain lease draft by voice is not supported by the voice worker yet; start a new lease call instead." });
      }
      if (workflow === undefined && documentId === undefined && dealId === undefined && parentCounterId === undefined) {
        return json(await calls.start(scenario, extra.signal, environment));
      }
      const target = documentId?.trim();
      if (!workflow || !target) {
        return json({ status: "blocked", blockedReason: "Opening a draft requires both workflow and documentId" });
      }
      const entry = draftEntries[workflow];
      if (parentCounterId && entry.initialAction !== "EDIT_COUNTER_OFFER") {
        return json({ status: "blocked", blockedReason: "parentCounterId is only supported for counter-offer drafts" });
      }
      if ((workflow === "purchase" || workflow === "purchase_counter_offer") && !z.string().uuid().safeParse(target).success) {
        return json({ status: "blocked", blockedReason: "documentId must be a UUID for purchase workflows" });
      }
      return json(await calls.start(scenario, extra.signal, environment, {
        ...entry, contractId: target, dealId, parentCounterId,
        ...("workflow" in entry && { documentId: target }),
      }));
    });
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
