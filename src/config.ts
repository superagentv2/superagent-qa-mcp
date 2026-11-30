import "dotenv/config";
import type { VoiceConfig } from "./voice/types.js";

export type Environment = "DEV" | "STAGING";
export type TextAssistantConfig = {
  textAssistantBaseUrl: string;
  textAssistantBearerToken: string;
  textConnectionId: string;
};

/** Legacy variables are DEV-only fallbacks; STAGING always requires its own settings. */
function environmentSetting(name: string, environment: Environment): string {
  return process.env[`${name}_${environment}`]?.trim()
    || (environment === "DEV" ? process.env[name]?.trim() : "") || "";
}

export function loadTextConfig(environment: Environment = "DEV"): TextAssistantConfig {
  return {
    textAssistantBaseUrl: environmentSetting("QA_TEXT_ASSISTANT_BASE_URL", environment),
    textAssistantBearerToken: environmentSetting("QA_TEXT_ASSISTANT_BEARER_TOKEN", environment),
    textConnectionId: environmentSetting("QA_TEXT_CONNECTION_ID", environment),
  };
}

export function loadVoiceConfig(environment: Environment = "DEV"): VoiceConfig {
  return {
    backendUrl: environmentSetting("QA_VOICE_BACKEND_URL", environment),
    apiKey: environmentSetting("QA_VOICE_API_KEY", environment),
    userId: environmentSetting("QA_VOICE_USER_ID", environment),
    timeZone: process.env.QA_VOICE_TIME_ZONE?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

export type QaMcpConfig = {
  qaRunnerUrl: string;
  mcpToken: string;
  transport: "stdio" | "http";
  httpHost: string;
  httpPort: number;
  allowedHosts: string[];
  qaRunnerToken: string;
  textAssistantBaseUrl: string;
  textAssistantBearerToken: string;
  textConnectionId: string;
  textEnvironments?: Partial<Record<Environment, TextAssistantConfig>>;
};

function parseTransport(value: string | undefined): "stdio" | "http" {
  return value === "http" ? "http" : "stdio";
}

function parsePort(value: string | undefined): number {
  const parsed = Number(value ?? "3009");
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : 3009;
}

function parseList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function loadConfig(): QaMcpConfig {
  return {
    qaRunnerUrl: process.env.QA_RUNNER_URL ?? "http://localhost:8090",
    mcpToken: process.env.MCP_TOKEN?.trim() || process.env.QA_MCP_TOKEN?.trim() || "",
    transport: parseTransport(process.env.MCP_TRANSPORT),
    httpHost: process.env.MCP_HOST?.trim() || "127.0.0.1",
    httpPort: parsePort(process.env.MCP_PORT),
    allowedHosts: parseList(process.env.MCP_ALLOWED_HOSTS),
    qaRunnerToken: process.env.QA_RUNNER_TOKEN?.trim() ?? "",
    ...loadTextConfig(),
    textEnvironments: { DEV: loadTextConfig("DEV"), STAGING: loadTextConfig("STAGING") },
  };
}
