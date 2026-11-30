import type { Environment } from "../config.js";

export type QaRunStatus = "pass" | "fail" | "blocked";

export interface QaRunReport {
  runId: string;
  environment: Environment;
  channel: "text" | "voice";
  scenario: string;
  expected?: string;
  actual?: string;
  status: QaRunStatus;
  blockedReason?: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  transcript: { role: "user" | "assistant"; text: string; at: string }[];
  logs: { source: string; level: string; message: string; at: string }[];
  adapterSignals: { cause: string; evidence: string; confidence: "confirmed" | "suspected" }[];
}

export type QaRunReportInput = Omit<QaRunReport, "durationMs" | "endedAt" | "transcript" | "logs" | "adapterSignals"> & {
  endedAt?: string;
  transcript?: QaRunReport["transcript"];
  logs?: QaRunReport["logs"];
  adapterSignals?: QaRunReport["adapterSignals"];
};

/** Finalize an adapter's evidence; a caller verdict cannot override a blocker. */
export function buildQaRunReport(input: QaRunReportInput): QaRunReport {
  const endedAt = input.endedAt ?? new Date().toISOString();
  const started = Date.parse(input.startedAt);
  const ended = Date.parse(endedAt);
  if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started) {
    throw new Error("QA run timestamps must be valid and ordered");
  }
  const blocked = input.status === "blocked" || Boolean(input.blockedReason);
  return structuredClone({
    ...input, endedAt, durationMs: ended - started,
    status: blocked ? "blocked" : input.status,
    ...(blocked ? { blockedReason: input.blockedReason || "The client or service could not complete the run" } : {}),
    transcript: input.transcript ?? [], logs: input.logs ?? [], adapterSignals: input.adapterSignals ?? [],
  });
}

function quote(value: string): string {
  return value.split(/\r?\n/).map(line => `> ${line}`).join("\n");
}

/** Bounded excerpts keep a defect readable; the JSON report retains all evidence. */
export function renderQaRunMarkdown(report: QaRunReport): string {
  const transcript = report.transcript.slice(-12);
  const relevantLogs = report.logs.filter(log => /error|warn/i.test(log.level));
  const logs = (relevantLogs.length ? relevantLogs : report.logs).slice(-20);
  return [
    `### QA run: ${report.runId} (${report.channel})`,
    `**Environment:** ${report.environment}`,
    `**Scenario**\n${quote(report.scenario)}`,
    `**Expected**\n${quote(report.expected ?? "Not supplied")}`,
    `**Actual**\n${quote(report.actual ?? "Not supplied")}`,
    `**Status:** ${report.status}`,
    ...(report.blockedReason ? [`**Blocked reason**\n${quote(report.blockedReason)}`] : []),
    `**Timing:** ${report.startedAt} → ${report.endedAt} (${report.durationMs} ms)`,
    `**Transcript excerpt (${transcript.length}/${report.transcript.length} turns)**\n` +
      (transcript.map(turn => quote(`[${turn.at}] ${turn.role}: ${turn.text}`)).join("\n\n") || "No turns recorded."),
    `**Relevant logs (${logs.length}/${report.logs.length})**\n` +
      (logs.map(log => quote(`[${log.at}] ${log.source} ${log.level}: ${log.message}`)).join("\n\n") || "No logs recorded."),
    "**Adapter signals**\n" + (report.adapterSignals.map(signal =>
      quote(`${signal.confidence}: ${signal.cause} — ${signal.evidence}`)).join("\n\n") || "None recorded."),
  ].join("\n\n");
}
