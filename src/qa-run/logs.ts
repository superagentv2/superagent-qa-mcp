export type InteractionLog = { source: string; level: string; message: string; at: string };

const MAX_MESSAGE_CHARS = 500;
const MAX_LOG_ENTRIES = 20;

export function capLogMessage(message: string): string {
  const line = message.replace(/[\r\n]+/g, " ");
  if (line.length <= MAX_MESSAGE_CHARS) return line;
  let kept = MAX_MESSAGE_CHARS;
  let marker: string;
  do {
    marker = `…[truncated ${line.length - kept} chars]`;
    const next = MAX_MESSAGE_CHARS - marker.length;
    if (next === kept) break;
    kept = next;
  } while (true);
  return line.slice(0, kept) + marker;
}

export function appendLog(logs: InteractionLog[], entry: InteractionLog): void {
  logs.push({ ...entry, message: capLogMessage(entry.message) });
  if (logs.length > MAX_LOG_ENTRIES) logs.splice(0, logs.length - MAX_LOG_ENTRIES);
}

/** Select diagnostic fields only; never stringify arbitrary event data or tool definitions. */
export function summarizeTraceEvent(event: object): string {
  const item = event as Record<string, unknown>;
  const data = item.data && typeof item.data === "object" ? item.data as Record<string, unknown> : {};
  const kind = typeof item.kind === "string" ? item.kind : "trace_event";
  const name = typeof item.name === "string" ? item.name : "";
  const fields = [name ? `${kind}: ${name}` : kind];
  for (const key of ["status", "status_code", "http_status", "endpoint", "path", "tool_name", "tool", "error", "message", "result_summary", "summary", "result", "body", "response_body"]) {
    const value = traceField(item[key] ?? data[key]);
    if (value) fields.push(`${key}=${value}`);
  }
  return fields.join("; ");
}

function traceField(value: unknown, depth = 0): string {
  if (depth > 3) return "";
  if (typeof value === "string") {
    if (/^\s*[\[{]/.test(value)) {
      // HTTP bodies may be JSON strings; apply the same whitelist to their content.
      try { return traceField(JSON.parse(value), depth + 1); }
      catch { return ""; }
    }
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const item = value as Record<string, unknown>;
  // Error/result objects often wrap a short message; ignore all other nested content.
  return ["status", "code", "name", "error", "message", "detail", "summary"].flatMap(key => {
    const field = traceField(item[key], depth + 1);
    return field ? [`${key}=${field}`] : [];
  }).join(", ");
}
