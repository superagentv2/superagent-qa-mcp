---
name: superagent-qa
description: "Use for live SuperAgent QA, text conversations and voice test calls, room, conversation or document evidence, and direct SuperAgent database inspection."
---

# SuperAgent QA

Use this skill for any live SuperAgent text or voice test or investigation of
a room, conversation, or document. State the environment before running tools.
Default to DEV. STAGING uses production data.

Start with unit tests, then free text conversations, then one voice call when
needed. Prove logic shared with text (extraction, field plans, prompts, tool
rules) with text. Reserve calls for voice-specific behavior.

## Text conversations and DEV account

Use `text_conversation_start`, `text_conversation_send`,
`text_conversation_transcript`, and `text_conversation_end`. QA text turns run
on Codex (free). The WhatsApp reply is suppressed. Tool actions still run.
A send enqueues once and polls for up to 450 seconds. Never resubmit it. Use
`qa_text_turn_actions_list` with the turn ID to inspect what happened. Once the
run ends, `qa_text_conversation_reset` clears the stored history.

Read the DEV profile with `qa_text_profile_get` and patch it with
`qa_profile_update`. Use `qa_contacts_list`, `qa_contact_create`,
`qa_contact_update`, and `qa_contact_delete` for contacts and
`qa_text_bba_contacts_search` to verify BBA matching. Text and voice QA run as
the same DEV QA account (Samir Haddad, yopmail), so a draft prepared over text
can be opened in a voice call. The Olivia Smith account belongs to a real
colleague and is not used by QA. Leave it alone.

## Voice calls

Use `voice_call_start`, `voice_call_send_text`, `voice_call_transcript`, and
`voice_call_hang_up`. Typed text supplies caller input. Start waits up to 15
seconds for the greeting after agent readiness. Serialize sends and finish the
active call before starting another. Handoff markers are inferred.

To test the end of a flow without replaying the whole conversation, open an
existing draft with `workflow` and `documentId`. See the
[interactive tools reference](references/interactive-run-tools.md#start-on-an-existing-draft)
for the six supported workflows and how to look up their IDs.

### Cost rules for live voice calls

On DEV, QA voice calls run on Codex (free), like text. A Purchase call also makes
one or two small clause requests on DEV's own OpenAI key. Never test with a local
script, replay or worker on an OpenAI API key.

- Make at most one voice call per fix or verification. Plan the turns first.
  Use one scripted call per ticket and chain the cases where the flow allows.
  Use a separate call only when a case needs fresh call state.
- After a fix, replay only the case that failed.
- Never run voice calls in parallel: one live call at a time.
- Investigate past calls with their traces, logs, and events.
- Check `voice_call_budget` first. The default is six calls per rolling two
  hours, shared by everyone. If `voice_call_start` refuses, stop and report to
  your coordinator. Do not retry.
- If `voice_call_budget` reports `enforced: false`, an admin has switched the
  limit off for a large suite. Calls are not counted or blocked; the other cost
  rules still apply.

The optional hang-up cost report covers API usage only. See
[interactive tools](references/interactive-run-tools.md) for lifecycle and
budget settings.

## Evidence and database access

Start with `qa_data_capabilities_get`. For room evidence, use `qa_room_get`,
`qa_room_debug_get`, `qa_room_trace_get`, `qa_room_events_list`,
`qa_room_logs_get`, and `qa_room_fields_get`. Keep results small. For events,
use a category filter and `limit` of 50 or less. For Text Sessions, start with
users and links, then load specific interactions or resolve a copied debug
link. See [evidence tools](references/evidence-tools.md) for tool names and
pagination.

For direct SQL, read the [env contract](references/env-contract.md),
[schema map](references/schema-map.md), and [query recipes](references/query-recipes.md).
[`db_query.py`](scripts/db_query.py) uses the configured role's full
read-write access, including schema changes. For voice evidence outside MCP,
use [`call_debug_export.py`](scripts/call_debug_export.py) with the
[admin debug API reference](references/admin-debug-api.md). For Text Sessions
outside MCP, see the [text debug API reference](references/text-debug-api.md).

Promote templates only with explicit authorization and only via the preview
and apply tools in [template promotion](references/template-promotion.md).

## Safety rules

- Never print credentials or `source` the env file. Let the scripts parse it
  as inert text.
- Never send a document for review or signature except on DEV when every
  recipient is at `@yopmail.com`.
- Use real addresses and IDs from the database.
- Before any production write, show the exact SQL and the rows it will affect,
  then wait for user approval. Wrap multi-statement writes in `BEGIN` and
  `COMMIT`.
- Keep full private transcripts out of chat.

Do not use `qa_catalog`, `qa_test_run`, `qa_suite_run`, snapshot, requirements, coverage, lint, or scenario tools from the deprecated automation runner.
