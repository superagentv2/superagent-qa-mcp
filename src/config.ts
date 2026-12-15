import "dotenv/config";
import type { VoiceConfig } from "./voice/types.js";

export type Environment = "DEV" | "STAGING";
export type EvidenceBackendConfig = { backendUrl?: string; backendToken?: string };

export function loadEvidenceBackendConfig(environment: Environment): EvidenceBackendConfig {
  return {
    backendUrl: process.env[`EVIDENCE_${environment}_BACKEND_URL`]?.trim(),
    backendToken: process.env[`EVIDENCE_${environment}_BACKEND_TOKEN`]?.trim(),
  };
}

/** Legacy variables are DEV-only fallbacks; STAGING always requires its own settings. */
function environmentSetting(name: string, environment: Environment): string {
  return process.env[`${name}_${environment}`]?.trim()
    || (environment === "DEV" ? process.env[name]?.trim() : "") || "";
}

export function loadVoiceConfig(environment: Environment = "DEV"): VoiceConfig {
  return {
    backendUrl: environmentSetting("QA_VOICE_BACKEND_URL", environment),
    apiKey: environmentSetting("QA_VOICE_API_KEY", environment),
    userId: environmentSetting("QA_VOICE_USER_ID", environment),
    timeZone: process.env.QA_VOICE_TIME_ZONE?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

export function loadVoiceBudgetConfig() {
  const positiveInteger = (value: string | undefined, fallback: number) => {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : fallback;
  };
  return {
    limit: positiveInteger(process.env.QA_VOICE_CALL_LIMIT, 6),
    windowMinutes: positiveInteger(process.env.QA_VOICE_CALL_WINDOW_MINUTES, 120),
  };
}

export function loadVoiceCostRates() {
  const rate = (value: string | undefined, fallback: number) => {
    const parsed = Number(value?.trim() || fallback);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };
  return {
    uncached: rate(process.env.QA_VOICE_REALTIME_UNCACHED_INPUT_USD_PER_M, 4),
    cached: rate(process.env.QA_VOICE_REALTIME_CACHED_INPUT_USD_PER_M, 0.4),
    output: rate(process.env.QA_VOICE_REALTIME_OUTPUT_USD_PER_M, 16),
  };
}

export type QaMcpConfig = EvidenceBackendConfig & {
  qaRunnerUrl: string;
  mcpToken: string;
  transport: "stdio" | "http";
  httpHost: string;
  httpPort: number;
  allowedHosts: string[];
  qaRunnerToken: string;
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
    ...loadEvidenceBackendConfig("DEV"),
  };
}
