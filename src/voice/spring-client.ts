import { loadEvidenceBackendConfig, type Environment } from "../config.js";
import type { VoiceConfig, VoiceDraftTokenFields } from "./types.js";

export class VoiceSpringClient {
  constructor(private config: VoiceConfig, private request: typeof fetch = fetch) {}

  private async call(path: string, method: string, body?: unknown, signal?: AbortSignal, evidenceToken?: string) {
    const response = await this.request(`${this.config.backendUrl.replace(/\/$/, "")}${path}`, {
      method, signal,
      headers: {
        "Content-Type": "application/json", "X-API-Key": this.config.apiKey,
        ...(evidenceToken ? { "X-QA-Evidence-Token": evidenceToken } : {}),
      },
      ...(evidenceToken ? { redirect: "error" as const } : {}),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // Never return response bodies or transport errors that may contain credentials.
    if (!response.ok) throw new Error(`Spring ${method} ${path.split("/by-room/")[0]} returned HTTP ${response.status}`);
    return response.json();
  }

  async token(signal?: AbortSignal, environment?: Environment, draft?: VoiceDraftTokenFields): Promise<{ token: string; url: string; roomName: string }> {
    const isDev = environment === "DEV";
    const evidenceToken = isDev ? loadEvidenceBackendConfig("DEV").backendToken : undefined;
    const result = await this.call("/v1/livekit/token", "POST", {
      userId: this.config.userId, participantName: "User", timeZone: this.config.timeZone,
      ...(isDev ? { origin: "qa_mcp" } : {}),
      ...draft,
      ...(draft && draft.workflow !== "lease" && {
        modeStyle: "fast", initLlmProvider: "openai", initLlmModel: "gpt-4.1-mini",
      }),
    }, signal, evidenceToken);
    if (!result || ![result.token, result.url, result.roomName].every(value => typeof value === "string" && value.length)) {
      throw new Error("Spring returned an invalid LiveKit token response");
    }
    return { token: result.token, url: result.url, roomName: result.roomName };
  }

}
