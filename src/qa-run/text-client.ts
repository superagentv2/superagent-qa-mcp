import type { EvidenceBackendConfig } from "../config.js";

const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

export class TextBackendError extends Error {
  constructor(message: string, readonly httpStatus?: number) {
    super(message);
  }
}

export function textBackendUrl(config: EvidenceBackendConfig, scope: "text" | "account" = "text"): URL {
  if (!config.backendUrl || !config.backendToken) {
    throw new TextBackendError("DEV text client is not configured: set EVIDENCE_DEV_BACKEND_URL and EVIDENCE_DEV_BACKEND_TOKEN");
  }
  const endpoint = URL.parse(config.backendUrl);
  if (!endpoint || !["http:", "https:"].includes(endpoint.protocol)
      || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new TextBackendError("EVIDENCE_DEV_BACKEND_URL must be an HTTP(S) base URL without credentials, query, or fragment");
  }
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/`;
  return new URL(`v1/qa/${scope}/`, endpoint);
}

type RequestOptions = {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  scope?: "text" | "account";
  body?: Record<string, unknown>;
  query?: Record<string, string | undefined>;
  signal?: AbortSignal;
};

export class TextBackendClient {
  private readonly config: EvidenceBackendConfig;

  constructor(config: EvidenceBackendConfig, private readonly request: typeof fetch) {
    this.config = { ...config };
  }

  async call(path: string, { body, method = body ? "POST" : "GET", query = {}, scope, signal }: RequestOptions = {}): Promise<unknown> {
    const url = new URL(path, textBackendUrl(this.config, scope));
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    const requestTimeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, requestTimeout]) : requestTimeout;
    const response = await this.request(url, {
      method,
      redirect: "error",
      headers: {
        "X-QA-Evidence-Token": this.config.backendToken!,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: requestSignal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new TextBackendError(`Spring ${method} returned HTTP ${response.status}`, response.status);
    }
    return readJson(response);
  }
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.body) throw new TextBackendError("Spring text response was empty");
  if (Number(response.headers.get("Content-Length")) > MAX_RESPONSE_BYTES) {
    void response.body.cancel().catch(() => {});
    throw new TextBackendError("Spring text response exceeded 64 KiB");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        throw new TextBackendError("Spring text response exceeded 64 KiB");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } catch {
    throw new TextBackendError("Spring text response was not valid JSON");
  }
}
