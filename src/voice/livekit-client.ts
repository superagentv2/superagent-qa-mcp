import type { Room, RemoteParticipant, RemoteTrackPublication } from "@livekit/rtc-node";
import type { VoiceClient, VoiceEvent } from "./types.js";

/** The injected room keeps protocol tests off the network and out of native RTC. */
export class NodeVoiceClient implements VoiceClient {
  private reading = new Map<string, number>();
  private seen = new Set<string>();
  private states = new Map<string, string>();
  private stopped = false;
  private generation = 0;
  constructor(private room: Room, private emit: (event: VoiceEvent) => void,
    private audioKind: number, private agentKind: number) {
    const participant = (p: RemoteParticipant) => {
      if (p.kind !== this.agentKind) return;
      this.emit({ type: "participant", identity: p.identity, connected: true });
      this.states.set(p.identity, p.attributes["lk.agent.state"] ?? "initializing");
      if (this.states.get(p.identity) === "speaking") this.emit({ type: "busy", identity: p.identity, speech: true });
      for (const publication of p.trackPublications.values()) this.subscribe(publication);
      this.idle(p.identity);
    };
    room.on("participantConnected", participant);
    room.on("participantDisconnected", p => {
      if (p.kind === this.agentKind) {
        this.states.delete(p.identity);
        this.emit({ type: "participant", identity: p.identity, connected: false });
      }
    });
    room.on("trackPublished", (publication, p) => {
      if (p.kind === this.agentKind) this.subscribe(publication);
    });
    room.on("participantAttributesChanged", (changed, p) => {
      if (p.kind !== this.agentKind || !changed["lk.agent.state"]) return;
      this.states.set(p.identity, changed["lk.agent.state"]);
      if (changed["lk.agent.state"] !== "listening") this.emit({ type: "busy", identity: p.identity, speech: changed["lk.agent.state"] === "speaking" });
      this.idle(p.identity);
    });
    room.on("trackSubscriptionFailed", () => this.emit({ type: "error", message: "Agent audio subscription failed" }));
    room.on("disconnected", () => this.emit({ type: "disconnect" }));
    room.registerTextStreamHandler("lk.transcription", (reader, sender) => {
      const identity = sender.identity;
      // User transcriptions share this topic; only accept known agent senders.
      if (!this.states.has(identity) || this.stopped) { void reader.close(); return; }
      const key = `${identity}:${reader.info.streamId}`;
      if (this.seen.has(key)) { void reader.close(); return; }
      this.seen.add(key);
      this.reading.set(identity, (this.reading.get(identity) ?? 0) + 1);
      const generation = this.generation;
      this.emit({ type: "busy", identity, speech: true });
      const at = new Date(reader.info.timestamp).toISOString();
      void reader.readAll().then(text => {
        if (text.trim()) this.emit({ type: "text", identity, text, at, generation });
      }).catch(() => {
        if (!this.stopped) this.emit({ type: "error", message: "Agent transcription stream failed" });
      }).finally(() => {
        this.reading.set(identity, (this.reading.get(identity) ?? 1) - 1);
        this.idle(identity);
      });
    });
    // Existing participants are discovered after connect, not at construction.
    this.afterConnect = () => { for (const p of room.remoteParticipants.values()) participant(p); };
  }
  private afterConnect: () => void;
  private subscribe(publication: RemoteTrackPublication) {
    if (publication.kind === this.audioKind) publication.setSubscribed(true);
  }
  private idle(identity: string) {
    if (!this.stopped && this.states.get(identity) === "listening" && !this.reading.get(identity)) {
      this.emit({ type: "idle", identity });
    }
  }
  async connect(url: string, token: string) {
    await this.room.connect(url, token, { autoSubscribe: false, dynacast: false });
    if (this.stopped) {
      await this.room.disconnect();
      throw new Error("LiveKit connection cancelled");
    }
    this.afterConnect();
  }
  async sendText(text: string) {
    if (!this.room.localParticipant) throw new Error("LiveKit caller is not connected");
    // Match TypedReplyComposer: broadcast survives worker replacement in the same room.
    this.emit({ type: "input", generation: ++this.generation });
    await this.room.localParticipant.sendText(text, { topic: "lk.chat" });
  }
  async disconnect() {
    this.stopped = true;
    try { await this.room.disconnect(); }
    finally { this.room.removeAllListeners(); }
  }
}

export async function createNodeVoiceClient(emit: (event: VoiceEvent) => void): Promise<VoiceClient> {
  // Load native RTC only when a call is requested; other MCP tools remain portable.
  const { Room, TrackKind, ParticipantKind } = await import("@livekit/rtc-node");
  return new NodeVoiceClient(new Room(), emit, TrackKind.KIND_AUDIO, ParticipantKind.AGENT);
}
