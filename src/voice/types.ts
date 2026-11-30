import type { Environment } from "../config.js";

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
  status: "pass" | "fail" | "blocked" | "ended";
  blockedReason?: string;
  transcript: VoiceTurn[];
  logs: { source: string; level: string; message: string; at: string }[];
  handoffs: { at: string; from: string; to: string; agent: "v2"; evidence: "observed-participant-replacement" }[];
  startedAt: string;
  endedAt: string;
  expected?: string;
  actual?: string;
  finalTranscript?: string;
};
export type VoiceConfig = {
  backendUrl: string;
  apiKey: string;
  userId: string;
  timeZone: string;
};
export type VoiceEvent =
  | { type: "participant"; identity: string; connected: boolean }
  | { type: "text"; identity: string; text: string; at: string }
  | { type: "idle"; identity: string }
  | { type: "disconnect" }
  | { type: "error"; message: string };
export interface VoiceClient {
  connect(url: string, token: string): Promise<void>;
  sendText(text: string): Promise<void>;
  disconnect(): Promise<void>;
}
export type VoiceClientFactory = (onEvent: (event: VoiceEvent) => void) => Promise<VoiceClient>;
