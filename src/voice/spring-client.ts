import type { VoiceConfig } from "./types.js";

export class VoiceSpringClient {
  constructor(private config: VoiceConfig, private request: typeof fetch = fetch) {}

  private async call(path: string, method: string, body?: unknown, signal?: AbortSignal) {
    const response = await this.request(`${this.config.backendUrl.replace(/\/$/, "")}${path}`, {
      method, signal,
      headers: { "Content-Type": "application/json", "X-API-Key": this.config.apiKey },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // Never return response bodies or transport errors that may contain credentials.
    if (!response.ok) throw new Error(`Spring ${method} ${path.split("/by-room/")[0]} returned HTTP ${response.status}`);
    return response.json();
  }

  async token(signal?: AbortSignal): Promise<{ token: string; url: string; roomName: string }> {
    const result = await this.call("/v1/livekit/token", "POST", {
      userId: this.config.userId, participantName: "User", timeZone: this.config.timeZone,
    }, signal);
    if (!result || ![result.token, result.url, result.roomName].every(value => typeof value === "string" && value.length)) {
      throw new Error("Spring returned an invalid LiveKit token response");
    }
    return { token: result.token, url: result.url, roomName: result.roomName };
  }

  async finalTranscript(roomName: string, signal?: AbortSignal): Promise<string | undefined> {
    const result = await this.call(`/v1/admin/voice-sessions/by-room/${encodeURIComponent(roomName)}`, "GET", undefined, signal);
    return typeof result?.transcript === "string" && result.transcript.length ? result.transcript : undefined;
  }
}
