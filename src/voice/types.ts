import type { Environment } from "../config.js";
import type { InteractionLog } from "../qa-run/logs.js";

export type LeaseDraftTokenFields = {
  workflow: "lease";
  action: "edit";
  documentId: string;
};

export type LegacyDraftTokenFields = {
  initialAction: "EDIT_CONTRACT" | "EDIT_BBA" | "EDIT_TRA" | "EDIT_COUNTER_OFFER";
  contractId: string;
  dealId?: string;
  parentCounterId?: string;
  productFamily?: "LEASE";
  workflow?: "tra" | "lease_counter_offer";
  action?: "edit";
  documentId?: string;
};

export type VoiceDraftTokenFields = LeaseDraftTokenFields | LegacyDraftTokenFields;

export type VoiceTurn = {
  role: "user" | "assistant";
  text: string;
  at: string;
  agent?: "legacy" | "v2" | "unknown";
  agentIdentity?: string;
  attribution?: "ordinary-call-route" | "observed-participant-replacement" | "unconfirmed";
};
export type VoiceCallResult = {
  callId: string;
  environment: Environment;
  roomName: string;
  status: "blocked" | "ended";
  blockedReason?: string;
  transcript: VoiceTurn[];
  logs: InteractionLog[];
  handoffs: { at: string; from: string; to: string; agent: "v2"; evidence: "observed-participant-replacement" }[];
  startedAt: string;
  endedAt: string;
};
export type VoiceEndResult = {
  callId: string;
  environment: Environment;
  state: "ended" | "blocked";
  transcript: VoiceTurn[];
  logs: InteractionLog[];
  blockedReason?: string;
};
export type VoiceConfig = {
  backendUrl: string;
  apiKey: string;
  userId: string;
  timeZone: string;
};
export type VoiceEvent =
  | { type: "participant"; identity: string; connected: boolean }
  | { type: "text"; identity: string; text: string; at: string; generation?: number }
  | { type: "input"; generation: number }
  | { type: "busy"; identity: string; speech?: boolean }
  | { type: "idle"; identity: string }
  | { type: "disconnect" }
  | { type: "error"; message: string };
export interface VoiceClient {
  connect(url: string, token: string): Promise<void>;
  sendText(text: string): Promise<void>;
  disconnect(): Promise<void>;
}
export type VoiceClientFactory = (onEvent: (event: VoiceEvent) => void) => Promise<VoiceClient>;
