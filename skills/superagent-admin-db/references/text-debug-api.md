# Text Sessions Debug Evidence

The hosted QA MCP calls the Spring admin Text Sessions API with
`X-QA-Evidence-Token`. Select `environment=DEV` or `STAGING` explicitly. STAGING
contains production data. Keep tokens and full private conversations out of chat.

## Identity and links

Each VAREA user has at most one assistant thread across channels. Use the
thread UUID as `session_id`. A `connectionId` identifies a current channel
binding. A `message_id` identifies a single message or card.

A copied link uses the thread UUID and optionally a message ID.

```text
https://<admin-host>/admin/text-sessions/<userClerkId>/<threadUuid>?message=<messageId>
```

Pass the full URL to `qa_text_debug_link_get`. The selected environment controls
which backend is queried. The tool uses the link's path and verifies
`userClerkId` against the thread before reading message detail. Legacy numeric
session links are rejected. Copy a fresh UUID link from the admin UI.

## Read sequence

| Question | MCP tool | Backend GET path |
| --- | --- | --- |
| Which users have threads? | `qa_text_users_list` | `/v1/admin/text-sessions/users?page=&size=` |
| Which thread belongs to a user? | `qa_text_user_links_list` | `/v1/admin/text-sessions/users/{userClerkId}/sessions?page=&size=` |
| What are the thread's current bindings? | `qa_text_link_get` | `/v1/admin/text-sessions/{sessionId}` and `/{sessionId}/episodes` |
| What messages are in the thread? | `qa_text_interactions_list` | `/v1/admin/text-sessions/{sessionId}/messages?page=&size=&anchorId=` |
| What happened in one message? | `qa_text_interaction_get` | `/v1/admin/text-sessions/{sessionId}/messages/{messageId}` |

User rows expose the Clerk ID, optional email, session count, message count and
last activity. Thread rows expose the UUID, owner, message count and last
activity. The `episodes` array contains current channel bindings with connection
UUID, sender identity and connected time. An unlinked thread can still hold messages.

Pages return `content`, `page`, `size`, `hasNext` and `anchorId`. Page numbering
starts at 0. Message pages contain up to 100 rows, ordered newest first, with
text capped at 500 characters. Reuse the first page's `anchorId` on subsequent
pages. The initial page of an empty thread returns `anchorId: 0`.

Message IDs and request anchors accept positive safe JSON integers or decimal
strings up to `9223372036854775807`. Spring sends bigint values as JSON numbers.
The MCP returns integers beyond JavaScript's safe range as exact decimal
strings. IDs parsed from a debug URL are returned as decimal strings.

Message summaries include channel, role, kind, status and timestamps, with turn
metadata when present. Pages can split a turn. Group rows by `turnId` across
pages. Detail adds full text, `payload`, `metadata`, optional `externalRef`,
`provenance` and `trace`. Check `trace.omitted_events` when present. For migrated
messages with no turn ID, pair the details using `metadata.migrated_from`.

The evidence token grants access to these six GET routes. Routes with a
session ID require a thread UUID. Legacy numeric session paths receive HTTP 403.
