# Interactive text and voice conversations

Use these tools to interact with the product. They exercise real services;
choose the environment before starting and keep the returned run/call ID.

## Environment and lifecycle

Text starts accept optional `environment: "DEV"`. Voice starts accept
`environment: "DEV" | "STAGING"` and default to DEV. STAGING means **production
data**. Select it only for a user-authorized voice scenario. The environment
is bound at start and lifecycle follow-up tools take the run or call ID.

End each run or call with `text_conversation_end` or `voice_call_hang_up`,
including blocked starts that returned an ID. Inspect `state` and
`blockedReason` on the result. Text end releases the local run. Voice hang-up
disconnects the call.

## Text: Spring-owned QA turns

Spring resolves the DEV QA account's thread and creates each turn with channel
`whatsapp`. It persists the user input, assistant reply, and available tool
evidence. QA turns suppress the WhatsApp reply. Agent tool actions still use
their ordinary behavior, including review, signature, and property-brief
dispatch when requested and authorized by the product.

| Tool | Parameters | Return payload |
| --- | --- | --- |
| `text_conversation_start` | Nonblank `scenario`, optional `environment: "DEV"`. | Run identity with `runId`, `conversationId`, `environment`, `state`, and optional `blockedReason`. |
| `text_conversation_send` | UUID `runId`, nonblank `message` up to 8,000 characters. | Identity, `reply`, `turnStatus`, `clientMessageId`, and available `turnId`, `userMessageId`, `assistantMessageId`, `toolCardIds`, `lastEventSeq`. Message IDs are decimal strings. |
| `text_conversation_transcript` | UUID `runId`. | Identity and ordered local transcript. |
| `text_conversation_end` | UUID `runId`. | `runId`, `environment`, `state`, `transcript`, `logs`, and optional `blockedReason`. Repeated end returns the same result. |

Send enqueues once and polls for up to 450 seconds, honoring cancellation.
Await each send before another send or end. A failed, interrupted, timed-out
or canceled wait returns `reply: null` and preserves available evidence IDs.
The MCP does not resubmit an accepted turn. Use `qa_text_turn_actions_list`
with its `turnId` to inspect the recorded outcome.

One open local run may use a thread in a server process. The local transcript
contains this run's attempts and completed replies. Closing the MCP session
cancels local waits and evicts its run handles. Spring's queue, stored history
and archived evidence survive local closure.

The four DEV QA-account read tools are listed in
[`evidence-tools.md`](evidence-tools.md#dev-qa-text-account-evidence).

## DEV QA account setup

Use `qa_profile_update` with an explicit `profile` patch. Omitted values are
preserved and `null` clears nullable values. Use `qa_text_profile_get` to read
the saved profile. Account changes persist across text and voice workflows.

Use `qa_contacts_list` for the account's paginated contacts. `qa_contact_create`
takes one `contact` payload. `qa_contact_update` and `qa_contact_delete` take the
Spring `contactId` UUID. Update also takes a `contact` payload. Delete soft-deletes
that contact. Use `qa_text_bba_contacts_search` to verify BBA matching by name.

After ending any open local text run, call `qa_text_conversation_reset` with no
arguments to reset the dedicated DEV conversation. It submits one reset and waits
up to 90 seconds, subject to cancellation. This clears the thread's stored
history, focus, pending assistant actions, and Django context. The thread
UUID, WhatsApp binding, contracts, profile, and contacts are preserved.
On success, use the returned snapshot
and decimal-string `reset_seq` as evidence before starting a new local run.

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
| `voice_call_start` | Optional string `scenario`; optional `environment` (default `DEV`), or draft parameters below. | On success: `callId`, `environment`, `roomName`, `greeting` (completed initial speech, or `null` if none completes within the 15-second window; later speech remains in the transcript). On failure: blocked call state with short logs. |
| `voice_call_send_text` | Required string `callId`, trimmed nonblank `text`. | Normally `callId`, `environment`, `roomName`, `reply`, assistant `turns`, and `handoffs`. Inactive or failed calls return their stored call state. |
| `voice_call_transcript` | Required string `callId`. | `callId`, `environment`, `roomName`, `active`, `transcript`, `handoffs`, `logs`, optional `blockedReason`. |
| `voice_call_hang_up` | Required string `callId` only. | `callId`, `environment`, `state`, `transcript`, `logs`, optional `blockedReason` and API-only `cost`. Repeated hang-up returns the original result. |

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

## Start on an existing draft

Use `workflow` and `documentId` together to start at the draft and exercise a
late step without replaying intake. Set up the draft using the free text tools
or locate an existing one in the selected environment.

| Flow | `workflow` | `documentId` |
| --- | --- | --- |
| Purchase | `purchase` | Purchase draft document UUID |
| BBA | `bba` | BBA draft document ID |
| TRA | `tra` | TRA draft document ID |
| Lease counteroffer | `lease_counter_offer` | Lease counteroffer draft document ID |
| Purchase counteroffer | `purchase_counter_offer` | Purchase counteroffer draft document UUID |
| Plain Lease | `lease` | Lease API `leaseId` (the Lease ContractInstance UUID), which opens Filling |

With a room ID, start with `qa_room_fields_get`. Match the draft by
`document_type` and `status`, then check its `id` and `contract_instance_id`.
For direct SQL, use the [linked-document query](query-recipes.md#linked-document-for-a-room)
to get the same identifiers. If you already know the deal, filter
`contract_document` by `contract_instance_id` and confirm the draft's type and
status. For plain Lease, use the `contract_instance_id` as `documentId`. For
the other workflows, use the draft document ID and include `dealId` if known.
Pass `parentCounterId` only for a counteroffer draft with an existing parent.
Check recorded dynamic variables or query the draft's parent relationship when
that ID is needed.

## Shared voice budget

Call `voice_call_budget` before starting a call. It reports usage, the limit,
the rolling window, and the next opening in UTC. The budget is global across
users and environments and defaults to six starts per rolling 120 minutes.
The server settings are `QA_VOICE_CALL_LIMIT` and
`QA_VOICE_CALL_WINDOW_MINUTES`. If a start is refused, stop and report to the
coordinator without retrying. Start fails open if the budget store is unavailable.

## Compact logs

Both channels retain the latest 20 log entries. Entries contain `source`, `level`,
`message`, and `at`. Messages are single lines capped at 500 characters, including
an `…[truncated N chars]` marker when needed. Text logs record Spring turn
acceptance and outcome. Use the turn evidence tools for persisted tool cards
and traces. Transcript turns are retained intact.

## Source contract

Parameters come from `src/qa-run/text-tools.ts` and `src/voice/voice-tools.ts`.
Return shapes and lifecycle details are implemented in those files plus
`src/voice/call-manager.ts` and `src/voice/types.ts`. Shared log limits live in
`src/qa-run/logs.ts`.
