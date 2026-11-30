# Interactive text and voice conversations

Use these tools to interact with the product. They exercise real services;
choose the environment before starting and keep the returned run/call ID.

## Environment and lifecycle

Both start tools accept `environment: "DEV" | "STAGING"`, defaulting to `DEV`.
STAGING means **production data**. Select it only for a user-authorized production
scenario. Its text and voice settings are independent of DEV and may be
unconfigured: report the resulting `blockedReason`, never silently retry in DEV.
The environment is bound at start; subsequent tools take the ID, not an
environment argument.

In practice, text is DEV-only (STAGING is intentionally unconfigured and returns `blocked`); voice supports DEV and STAGING (production).

End every started run or call with `text_conversation_end` or
`voice_call_hang_up`, including blocked results with an ID. Successful completion
returns `state: "ended"`; prior service failures or voice disconnect failures
return `state: "blocked"` with a short `blockedReason`. Inspect that state rather
than assuming a successful MCP request means the interaction succeeded. Text end
releases the local run; voice hang-up disconnects the call. These tools return
interaction state and content without assessing it.

## Text: Django internal API only

These tools POST to Django's `internal/text-assistant/respond/` API. They exercise
Django AI/tool behavior, **not WhatsApp delivery** or the WhatsApp transport.
Local text runs and their captured transcripts are in memory; run IDs are
unavailable after server restart or owning MCP session cleanup. The server-side
conversation and history persist across runs on the configured connection, like
a real user's chat. Await each send before another send or end.

`conversationId` is the configured WhatsApp connection UUID used by Spring to
resolve the owner for document tools: `QA_TEXT_CONNECTION_ID_DEV` or
`QA_TEXT_CONNECTION_ID_STAGING`, with `QA_TEXT_CONNECTION_ID` as a DEV-only fallback.
Missing or invalid UUID configuration blocks start. Only one open run per connection
is allowed in this server process, across MCP sessions. A blocked second start names
the open run ID; end that run first. End releases the local run and its connection
reservation. Session closure releases its runs locally. Neither operation sends
HTTP requests or clears the Django conversation or its history.

| Tool | Parameters | Return payload |
| --- | --- | --- |
| `text_conversation_start` | Required nonblank `scenario`; optional `environment` (default `DEV`). | Identity: `runId`, `environment`, `conversationId`, `state` (`active`, `blocked`, or `ended`), optional `blockedReason`. |
| `text_conversation_send` | Required UUID `runId`, nonblank `message`. | Identity plus `reply` (assistant text, or `null` when blocked). |
| `text_conversation_transcript` | Required UUID `runId`. | Identity plus ordered `transcript`, including active or ended conversations. |
| `text_conversation_end` | Required UUID `runId` only. | `runId`, `environment`, `state`, `transcript`, `logs`, optional `blockedReason`. Repeated end returns the original result. |

Transcript turns contain `role` (`user` or `assistant`), `text`, and `at`.
End preserves prior blockers and returns the captured transcript, which remains
readable until session cleanup. Closing the MCP session marks unfinished runs
blocked with `session closed before end`, waits for pending operations, releases
connection reservations, and evicts that session's local runs without sending HTTP
requests. Django conversation history remains available to subsequent runs.

## Voice: ordinary call with possible legacy-to-v2 handoff

A call starts as the configured user on the legacy worker and may hand off to v2
in the same room. It publishes no microphone; typed text supplies caller input.
Start waits for agent readiness, then waits up to the product's existing 15-second
workflow-initialization window for the first greeting to complete. A completed
greeting is returned as `greeting`; otherwise it is `null` at the deadline. Speech
that completes later is still retained in the transcript.
Send waits for assistant transcription and a listening state, excluding streams
that opened before the user input was sent. There is no additional response-duration
limit; cancel or hang up to stop waiting. Finish the active call before starting another and serialize sends.

| Tool | Parameters | Return payload |
| --- | --- | --- |
| `voice_call_start` | Optional string `scenario`; optional `environment` (default `DEV`). | On success: `callId`, `environment`, `roomName`, `greeting` (completed initial speech, or `null` if none completes within the 15-second window; later speech remains in the transcript). On failure: blocked call state with short logs. |
| `voice_call_send_text` | Required string `callId`, trimmed nonblank `text`. | Normally `callId`, `environment`, `roomName`, `reply`, assistant `turns`, and `handoffs`. Inactive or failed calls return their stored call state. |
| `voice_call_transcript` | Required string `callId`. | `callId`, `environment`, `roomName`, `active`, `transcript`, `handoffs`, `logs`, optional `blockedReason`. |
| `voice_call_hang_up` | Required string `callId` only. | `callId`, `environment`, `state`, `transcript`, `logs`, optional `blockedReason`. Repeated hang-up returns the original result. |

Voice turns contain `role`, `text`, `at`, and optional `agent` (`legacy`, `v2`,
`unknown`), `agentIdentity`, and `attribution` (`ordinary-call-route`,
`observed-participant-replacement`, `unconfirmed`). Handoffs contain `at`, `from`,
`to`, `agent: "v2"`, and `evidence: "observed-participant-replacement"`.
These are **inferred handoff markers** based on initial-agent departure and
replacement speech, including overlapping participants. Preserve their attribution.

Hang-up disconnects the client and returns captured live turns without fetching a
second Spring transcript snapshot. It does not require an assistant turn. Remote
termination after assistant speech also ends normally; existing failures remain
blocked. Blocked voice results set the MCP error flag.

## Compact logs

Both channels retain the latest 20 log entries. Entries contain `source`, `level`,
`message`, and `at`. Messages are single lines capped at 500 characters, including
an `…[truncated N chars]` marker when needed. Django trace events contribute at most
one summary with kind/name, timestamp, and available HTTP status, endpoint/path,
tool name, error/message, and result/body summary. Raw prompts and tool definitions
are excluded. These limits also apply to send/transcript responses containing logs.
Transcript turns are retained intact, so conversation length can still grow the result.

## Source contract

Parameters come from `src/qa-run/text-tools.ts` and `src/voice/voice-tools.ts`.
Return shapes and lifecycle details are implemented in those files plus
`src/voice/call-manager.ts` and `src/voice/types.ts`. Shared log limits live in
`src/qa-run/logs.ts`.
