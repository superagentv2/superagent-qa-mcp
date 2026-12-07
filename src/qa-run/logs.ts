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
