import { setTimeout as delay } from "node:timers/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { EvidenceBackendConfig } from "../config.js";
import { result } from "../evidence.js";
import { TextBackendClient, TextBackendError } from "./text-client.js";

const RESET_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 1_000;
const text = z.string().nullish();
const integer = z.number().int().min(-2_147_483_648).max(2_147_483_647).nullish();
const profilePatch = z.object({
  fullName: text,
  firstName: text,
  lastName: text,
  licenseNumber: text,
  mlsCode: text,
  mlsId: text,
  agentPhone: text,
  associationBoard: text,
  firmName: text,
  firmMlsCode: text,
  firmStateLicenseNo: text,
  firmAddressStreet: text,
  firmAddressCity: text,
  firmAddressState: text,
  firmAddressZip: text,
  brokeragePhone: text,
  brokerageEmail: text,
  brokerageFax: text,
  jurisdictionCode: text,
  coAgentName: text,
  coAgentLicenseNumber: text,
  coAgentMlsId: text,
  coAgentEmail: text,
  coAgentPhone: text,
  defaultCompensationType: text,
  defaultCompensationValue: text,
  defaultCompensationDaysAfterExpiration: integer,
  defaultRetainerApplies: z.boolean().nullish(),
  defaultRetainerAmount: text,
  defaultRetainerFeeCredit: text,
  defaultCompensationOriginator: text,
  defaultBbaDurationDays: integer,
  defaultAcceptanceOffsetDays: integer,
  defaultAcceptanceTime: text,
  defaultBbaGeographicalArea: text,
}).strict();

const contactInput = z.object({
  id: z.string().nullish(),
  name: z.union([z.string(), z.record(z.unknown())]).nullish(),
  metadata: z.record(z.unknown()).nullish(),
  phoneNumbers: z.array(z.unknown()).nullish(),
  emails: z.array(z.unknown()).nullish(),
}).strict();

const contactId = z.string().uuid();
const resetResponse = z.object({
  threadId: z.string().uuid(),
  reset_seq: z.string().regex(/^[1-9]\d{0,18}$/),
  status: z.enum(["PENDING", "COMPLETED", "FAILED"]),
  state: z.unknown().optional(),
});

function parseReset(value: unknown) {
  const snapshot = resetResponse.safeParse(value);
  if (!snapshot.success) throw new TextBackendError("Spring returned an invalid QA reset status.");
  return snapshot.data;
}

async function waitForReset(
  backend: TextBackendClient, signal: AbortSignal | undefined, timeoutMs: number, pollIntervalMs: number,
) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const waitSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let resetSeq: string | undefined;
  try {
    waitSignal.throwIfAborted();
    let snapshot = parseReset(await backend.call("reset", { method: "POST", signal: waitSignal }));
    resetSeq = snapshot.reset_seq;
    const threadId = snapshot.threadId;
    while (snapshot.status === "PENDING") {
      await delay(pollIntervalMs, undefined, { signal: waitSignal });
      snapshot = parseReset(await backend.call("reset", { query: { resetSeq }, signal: waitSignal }));
      if (snapshot.reset_seq !== resetSeq || snapshot.threadId !== threadId) {
        throw new TextBackendError("Spring returned a different QA reset.");
      }
    }
    waitSignal.throwIfAborted();
    if (snapshot.status === "FAILED") throw new TextBackendError("Spring failed to reset the QA conversation.");
    if (!snapshot.state || typeof snapshot.state !== "object" || Array.isArray(snapshot.state)) {
      throw new TextBackendError("Spring completed the QA reset without returning the new workspace state.");
    }
    return snapshot;
  } catch (error) {
    const detail = signal?.aborted ? "QA reset wait was cancelled."
      : deadline.aborted ? "QA reset wait timed out."
      : error instanceof TextBackendError && error.httpStatus === 409
        ? "A turn or reset is in progress, or this reset was superseded."
        : error instanceof TextBackendError ? error.message : "QA reset request failed.";
    throw new TextBackendError(resetSeq ? `${detail} Accepted reset_seq: ${resetSeq}.` : detail);
  }
}

export function registerQaSetupTools(
  server: McpServer, config: EvidenceBackendConfig, request: typeof fetch = fetch,
  timing: { resetTimeoutMs?: number; pollIntervalMs?: number } = {},
) {
  const backend = new TextBackendClient(config, request);
  const timeoutMs = Math.min(timing.resetTimeoutMs ?? RESET_TIMEOUT_MS, RESET_TIMEOUT_MS);
  const pollIntervalMs = timing.pollIntervalMs ?? POLL_INTERVAL_MS;
  const call = async (action: () => Promise<unknown>, signal?: AbortSignal) => {
    try {
      signal?.throwIfAborted();
      return result(await action());
    } catch (error) {
      const message = error instanceof TextBackendError ? error.message
        : signal?.aborted ? "QA setup request was cancelled." : "QA setup request failed.";
      return { isError: true, content: [{ type: "text" as const, text: message }] };
    }
  };

  server.tool("qa_profile_update", "Update the dedicated DEV QA account’s allowlisted profile fields.",
    { profile: profilePatch },
    async ({ profile }, extra) => call(() => backend.call("profile", {
      method: "PATCH", scope: "account", body: profile, signal: extra?.signal,
    }), extra?.signal));

  server.tool("qa_contacts_list", "List contacts belonging to the dedicated DEV QA account.",
    { cursor: z.string().min(1).max(512).optional(), size: z.number().int().min(1).max(100).default(25) },
    async ({ cursor, size }, extra) => call(() => backend.call("contacts", {
      scope: "account", query: { cursor, size: String(size) }, signal: extra?.signal,
    }), extra?.signal));

  server.tool("qa_contact_create", "Create a contact for the dedicated DEV QA account.",
    { contact: contactInput },
    async ({ contact }, extra) => call(() => backend.call("contacts", {
      method: "POST", scope: "account", body: contact, signal: extra?.signal,
    }), extra?.signal));

  server.tool("qa_contact_update", "Update one contact belonging to the dedicated DEV QA account.",
    { contactId, contact: contactInput },
    async ({ contactId, contact }, extra) => call(() => backend.call(`contacts/${contactId}`, {
      method: "PUT", scope: "account", body: contact, signal: extra?.signal,
    }), extra?.signal));

  server.tool("qa_contact_delete", "Soft-delete one contact belonging to the dedicated DEV QA account.",
    { contactId },
    async ({ contactId }, extra) => call(() => backend.call(`contacts/${contactId}`, {
      method: "DELETE", scope: "account", signal: extra?.signal,
    }), extra?.signal));

  server.tool("qa_text_conversation_reset", "Reset the dedicated DEV QA text conversation and wait for completion.", {},
    async (_args, extra) => call(() => waitForReset(backend, extra?.signal, timeoutMs, pollIntervalMs), extra?.signal));
}
