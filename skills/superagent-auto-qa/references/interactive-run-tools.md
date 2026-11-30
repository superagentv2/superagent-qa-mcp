# Interactive text and voice runs

Use these tools for an interactive QA scenario. They exercise real services;
choose the environment before starting and keep the returned run/call ID.

## Environment and verdicts

Both start tools accept `environment: "DEV" | "STAGING"`, defaulting to `DEV`.
STAGING means **production data**. Select it only for a user-authorized production
scenario. Its text and voice settings are independent of DEV and may be
unconfigured: report the resulting `blockedReason`, never silently retry in DEV.
The environment is bound at start; subsequent tools take the ID, not an
environment argument.

In practice, text is DEV-only (STAGING is intentionally unconfigured and returns `blocked`); voice supports DEV and STAGING (production).

The caller evaluates the scenario and supplies `status: "pass" | "fail"` with
expected and actual behavior at the end. The tools do not decide correctness.
Use `pass` only when evidence satisfies the expectation; use `fail` for an
observed behavior mismatch. Configuration, transport, service, evidence, or
cleanup problems can override the verdict to `blocked`. **Blocked is never
success**, even if the caller requested `pass`. A voice `ended` status indicates
remote termination, not a passing test. Inspect the payload's state/status and
`blockedReason`, not just whether the MCP request returned without an error.

End every started run with `text_conversation_end` or `voice_call_hang_up`,
including runs returning a blocked result with an ID. Preserve the final report
and relevant evidence. Do not rely on MCP session shutdown for routine cleanup.

## Text: Django internal API only

These tools POST to Django's `internal/text-assistant/respond/` API. They test
Django AI/tool behavior, **not WhatsApp delivery** or the WhatsApp transport.
Text runs are in memory; IDs are unavailable after server restart or owning MCP
session cleanup. Await each send before another send or end.

| Tool | Parameters | Return payload |
| --- | --- | --- |
| `text_conversation_start` | Required nonblank `scenario`; optional `environment` (default `DEV`). | Identity: `runId`, `environment`, `conversationId`, `state` (`active`, `blocked`, or `ended`), optional `blockedReason`. |
| `text_conversation_send` | Required UUID `runId`, nonblank `message`. | Identity plus `reply` (assistant text, or `null` when blocked). |
| `text_conversation_transcript` | Required UUID `runId`. | Identity plus ordered `transcript`, including active or ended runs. |
| `text_conversation_end` | Required UUID `runId`, `status` (`pass` or `fail`), nonblank `expected` and `actual`. | `conversationId`, `report`, `markdown`. Repeated end returns the original result. |

Transcript turns contain `role` (`user` or `assistant`), `text`, and `at`.
The final `report` contains `runId`, `environment`, `channel: "text"`, `scenario`,
`expected`, `actual`, `status`, optional `blockedReason`, `startedAt`, `endedAt`,
`durationMs`, `transcript`, `logs`, and `adapterSignals`. Log entries contain
`source`, `level`, `message`, and `at`; adapter signals contain `cause`,
`evidence`, and `confidence` (`confirmed` or `suspected`). `markdown` is the
rendered report with bounded evidence excerpts.

End deletes the Django conversation. Cleanup failure blocks the report; missing
configuration skips the DELETE and preserves the blocker. After end, the local
transcript remains readable until session cleanup. An ended identity alone does
not prove success: read `report.status` from the end result.

## Voice: ordinary call with possible legacy-to-v2 handoff

A voice run starts an ordinary call as the configured QA user, beginning on the
legacy worker and potentially handing off to v2 in the same room. It publishes
no microphone; typed text supplies caller input. Start waits for agent readiness,
and send waits for assistant transcription and a listening state. There is no
additional QA response-duration limit; cancel or hang up to stop waiting.
Finish the active call before starting another and serialize sends.

| Tool | Parameters | Return payload |
| --- | --- | --- |
| `voice_call_start` | Optional string `scenario`; optional `environment` (default `DEV`). | On success: `callId`, `environment`, `roomName`, optional `greeting`. On failure: a blocked `VoiceCallResult`. |
| `voice_call_send_text` | Required string `callId`, trimmed nonblank `text`. | Normally `callId`, `environment`, `roomName`, `reply`, assistant `turns`, and accumulated `handoffs`. For inactive or blocked calls, or failures: `VoiceCallResult`. |
| `voice_call_transcript` | Required string `callId`. | `callId`, `environment`, `roomName`, `active`, `transcript`, `handoffs`, `logs`, optional `blockedReason`. |
| `voice_call_hang_up` | Required string `callId`, `status` (`pass` or `fail`); optional strings `expected`, `actual`. | `VoiceCallResult`. Supply expected/actual for a useful verdict even though the voice schema makes them optional. |

`VoiceCallResult` contains `callId`, `environment`, `roomName`, `status`
(`pass`, `fail`, `blocked`, or `ended`), optional `blockedReason`, `transcript`,
`logs`, `handoffs`, `startedAt`, `endedAt`, and optional `expected`, `actual`,
`finalTranscript`. Voice tools return this object directly, not the text tool's
`report`/`markdown` wrapper. Blocked voice results set the MCP error flag.

Voice turns contain `role`, `text`, `at`, and optional `agent` (`legacy`, `v2`,
`unknown`), `agentIdentity`, and `attribution` (`ordinary-call-route`,
`observed-participant-replacement`, `unconfirmed`). Handoffs contain `at`, `from`,
`to`, `agent: "v2"`, and `evidence: "observed-participant-replacement"`.
These are **inferred handoff markers**: the client observes the initial agent's
departure and speech from a replacement participant. They are not authoritative
worker-version telemetry. Preserve the attribution and evidence in reports.

Hang-up disconnects the client. Incomplete operations or missing assistant
transcript block the result. Already finalized/disconnected failures preserve
their original result. A remotely ended call can still be finalized with the
caller's verdict. Spring's `finalTranscript` is best effort: persistence is
asynchronous, and an unavailable snapshot leaves the captured live transcript
and a warning rather than proving transcript loss.

## Source contract

Parameters come from `src/qa-run/text-tools.ts` and `src/voice/voice-tools.ts`.
Return shapes and lifecycle details are implemented in those files plus
`src/qa-run/report.ts`, `src/voice/call-manager.ts`, and `src/voice/types.ts`.
