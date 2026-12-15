# SuperAgent QA MCP

MCP server that lets Codex interact with SuperAgent QA automation through the
QA Runner API, without direct access to the codebase.

## Development

```bash
npm install
npm run build
npm run dev
```

## Configuration

```env
QA_RUNNER_URL=http://localhost:8090
QA_RUNNER_TOKEN=
MCP_TRANSPORT=stdio
MCP_HOST=127.0.0.1
MCP_PORT=3009
MCP_ALLOWED_HOSTS=
MCP_TOKEN=
EVIDENCE_DEV_DATABASE_URL=
EVIDENCE_STAGING_DATABASE_URL=
EVIDENCE_DEV_BACKEND_URL=
EVIDENCE_STAGING_BACKEND_URL=
EVIDENCE_DEV_BACKEND_TOKEN=
EVIDENCE_STAGING_BACKEND_TOKEN=
PROMOTION_DEV_DATABASE_URL=
PROMOTION_STAGING_DATABASE_URL=
PROMOTION_DEV_BACKEND_TOKEN=
PROMOTION_STAGING_BACKEND_TOKEN=
QA_DATABASE_CA_CERT_B64=
QA_DATABASE_TLS_VERIFY_FULL=false
```

`QA_RUNNER_URL` points to the Python QA runner API. `QA_RUNNER_TOKEN` must match
the runner service token when the runner is protected; the MCP sends it as
`Authorization: Bearer ...` on every runner request.

`MCP_TRANSPORT=stdio` is for local Codex usage. In this mode there is no inbound
network listener, so `MCP_TOKEN` is not required.

`MCP_TRANSPORT=http` is for hosted deployments. In this mode `MCP_TOKEN` is
required and every `/mcp` request must send it as `Authorization: Bearer ...`.
The admin user gets `MCP_TOKEN`; the admin user does not get `QA_RUNNER_TOKEN`.
`QA_MCP_TOKEN` is accepted only as a backward-compatible fallback for older
local configs; use `MCP_TOKEN` going forward.

The `EVIDENCE_*` settings enable read-only room, template, and Text Sessions tools. DEV and
STAGING are selected explicitly on every call; STAGING is the production data
schema. Evidence queries are fixed and parameterized, run in `BEGIN READ ONLY`,
and have an eight-second statement timeout. The existing DEV connection also
supports the QA voice budget writes described below. Set
`QA_DATABASE_CA_CERT_B64` to the base64-encoded managed-cluster CA certificate
in the QA MCP GitHub environment. Node verifies the database TLS chain against
that CA; the database certificate uses the cluster's internal name, so hostname
verification is not available on its public endpoint. This remains the default.
For the AWS-hosted MCP, set `QA_DATABASE_TLS_VERIFY_FULL=true`, use the RDS DNS
hostname with `sslmode=verify-full` in each configured database URL, and supply the
public RDS CA bundle in `QA_DATABASE_CA_CERT_B64`. This opt-in verifies both the
certificate chain and hostname; a mismatched hostname fails the connection.
Do not put SSL certificate/key or other TLS override parameters in database
URLs: the helper owns the TLS configuration and rejects these overrides.
The existing AWS DEV MCP service may optionally expose read-only production
database evidence through `EVIDENCE_STAGING_DATABASE_URL`. DEV connects to
`superagent_dev`; STAGING connects to the separate `superagent_production`
database and uses `superagent_staging_schema`. Both databases use the same RDS
CA and verified TLS configuration. Enroll that URL as an `aws-dev` Actions
secret, include its name in `AWS_DEV_RUNTIME_SECRET_NAMES`, and align the
host runtime policy with the workflow schema before deploying. The client
plugin endpoint and `MCP_TOKEN` stay unchanged.

The evidence database source alone does not configure a STAGING backend/log
token, a production promotion writer, or a different QA runner. Production
template promotion can be enabled separately as described below; it does not
enable production backend/log evidence. Backend URLs, when configured, should
end in `/api/` (for example, the internal DEV and STAGING backend addresses).
Each backend evidence token must match that environment's
`QA_EVIDENCE_TOKEN`; it is a service credential, distinct from the shared
Codex-facing `MCP_TOKEN`. Empty settings leave the corresponding source
unavailable and `qa_data_capabilities_get` reports this without exposing values.

The backend service token grants GET access to trace current-state, trace metadata,
bounded call-log excerpts, and the Text Sessions read routes. DEV also uses the
same token for QA-account text evidence, turn creation, and conversation reset under
`/v1/qa/text`, and account setup under `/v1/qa/account`.
The token is limited to these routes. Configure it as the
`QA_EVIDENCE_TOKEN` GitHub environment secret for both backend deployments,
and configure the matching `EVIDENCE_*_BACKEND_TOKEN` only for the corresponding
backend evidence source explicitly being enabled. Database evidence and backend
evidence are independent sources; enabling production SQL alone does not enable
production backend/log access.
No database password or service token belongs in this repository.

Template promotion uses separate `PROMOTION_*_DATABASE_URL` credentials with
SELECT, INSERT, and UPDATE rights on the matching target schema's template,
version, mapping, and jurisdiction tables. Do not grant these credentials to
Codex or reuse the evidence readers. The matching backend
`QA_TEMPLATE_PROMOTION_TOKEN` is needed only for the post-commit template-cache
refresh endpoint. Configure distinct values in the backend DEV and STAGING
GitHub environments, and place each corresponding value in QA MCP's
`PROMOTION_*_BACKEND_TOKEN` secret. The existing `MCP_TOKEN` remains the
Codex-facing token for both environments.

To enable reviewed production template migration through the existing hosted MCP,
configure these `aws-dev` Actions inputs in the QA MCP repository:

- Secret `PROMOTION_STAGING_DATABASE_URL`: production RDS writer connection to
  `superagent_production`, with `sslmode=verify-full` and the existing shared CA.
- Secret `PROMOTION_STAGING_BACKEND_TOKEN`: the running production backend's
  `QA_TEMPLATE_PROMOTION_TOKEN`, used only for target-cache refresh.
- Variable `EVIDENCE_STAGING_BACKEND_URL`: the canonical production backend
  (`https://back-staging.superagent.estate/api/`). This URL is also used by cache
  refresh; without `EVIDENCE_STAGING_BACKEND_TOKEN`, backend/log evidence stays
  unavailable.

Include the two secret names in `AWS_DEV_RUNTIME_SECRET_NAMES` and align the
host's exact runtime policy, pinned policy hash, and narrowly scoped production
SQL/cache-refresh guard before deployment. `EVIDENCE_STAGING_DATABASE_URL`
continues to supply the read source. DEV inputs, the QA runner, client endpoint,
`MCP_TOKEN`, and TLS handling are unchanged. Writer/cache configuration enables
apply only for a current reviewed preview; configuring it does not itself migrate
any template or change the prompt library.

`qa_template_promotion_preview` reads both environments and creates a
15-minute in-memory plan. `qa_template_promotion_apply` rechecks source and
target hashes, copies the current published/draft layout, base PDF, three
template prompts, field mappings, title, and linked child templates in a
target transaction, and preserves all historical version IDs. It refreshes
the target template caches after commit. If refresh fails, the receipt says
`committed: true, cache_refresh: "failed"`; retry the same plan or call
`qa_template_promotion_cache_refresh`. Prompt-library revisions, customer
documents, call sessions, and user data are outside the bundle. The plan is
process-local and lost on restart; preview again if it expires before apply.

Hosted deployment shape:

```env
MCP_TRANSPORT=http
MCP_HOST=0.0.0.0
MCP_PORT=3009
MCP_ALLOWED_HOSTS=qa-mcp.superagent.estate
MCP_TOKEN=admin-facing-mcp-secret
QA_RUNNER_URL=http://qa-runner:8090
QA_RUNNER_TOKEN=private-runner-secret
```

## Docker DEV Deployment

This repo deploys as a standalone Docker Compose project on the SuperAgent
server. The DEV workflow builds and pushes `ghcr.io/superagentv2/superagent-qa-mcp:dev`,
copies `deployment/docker-compose.dev.yml` to:

```text
/srv/apps/superagent/superagent-qa-mcp
```

and restarts the compose project:

```bash
docker compose -p qa-mcp-dev -f docker-compose.dev.yml up -d --force-recreate
```

Required GitHub DEV environment secrets:

```text
HOST
SSH_USER
SSH_KEY
SSH_PORT
MCP_TOKEN
QA_RUNNER_TOKEN
```

Required GitHub DEV environment variables:

```text
QA_RUNNER_URL=http://host.docker.internal:8090
MCP_ALLOWED_HOSTS=
```

`MCP_ALLOWED_HOSTS` can stay empty while testing direct host/port access. Set it
to the hosted MCP domain once a reverse proxy is in front of the service.

## Tool Groups

The server exposes the QA automation API as MCP tools:

- Health, manifest, catalog search, and catalog read.
- Definition read/save, draft generation, draft creation, linting, lifecycle,
  and archive.
- File explorer tree/list/content, folder create, coordinated rename/move, and
  delete. Rename and move preserve YAML references, managed snapshot paths, and
  path-based playlist IDs.
- Snapshot bundle creation/read, snapshot-recipe validation/save, manual artifact
  override, and asynchronous generation. Generated checkpoints can feed resumed
  E2E tests or offline microtests. Generation uses the generic job get/cancel tools
  for progress and cancellation.
- Requirements and coverage read/write/bulk mutation.
- Runs, run markdown, jobs, cancel, single run, bulk run, suite run, profile
  run, and triage.
- Legacy scenario compatibility endpoints.
- Read-only DEV/STAGING room, trace, event, log, document field, template,
  and Text Sessions inspection. Text Sessions uses one assistant thread UUID per
  user across channels. Message IDs and paging anchors beyond JavaScript's safe
  integer range are returned as exact decimal strings. Use a thread UUID in admin
  debug links. See `skills/superagent-auto-qa/references/evidence-tools.md`.
- Explicit preview/apply template configuration promotion between DEV and
  STAGING, with a separate cache-refresh recovery tool. See
  `skills/superagent-auto-qa/references/template-promotion.md`.

Test definitions separate immutable `uuid` from the editable `jira` display
ID. Use the catalog's returned `id` for MCP `testId` arguments. Preserve UUIDs
on edits, including legacy human-readable values; omit them on new or copied
drafts so the runner generates a fresh UUID. Existing files and legacy path
identifiers remain supported during rollout. The hosted backfill is a separate
final migration step, not an effect of installing this MCP server.

Snapshot recipes are the source of truth for newly created fixtures. New
generation produces a version 3 checkpoint containing reconstructable agent
state and a restricted backend hydration seed. Versions 1 and 2 remain usable by
offline microtests but cannot start a Checkpoint E2E.

`qa_snapshot_artifact_save` is the validated manual override for managed bundle
artifacts. `qa_file_content_save` remains a lower-level escape hatch for
deliberate edits to an existing JSON file; it does not create missing snapshots.
Either manual path marks a generated artifact as manually modified, and later
generation replaces it.

### Checkpoint E2E Workflow

1. Find the E2E and checkpoint with `qa_catalog_search` and
   `qa_snapshot_bundle_get`, then read the YAML with `qa_definition_get`.
2. Keep `test_type: e2e` explicit and add a `snapshot` path relative to the
   E2E YAML. Do not combine it with `seed_scenario`.
3. Require a version 3 artifact with `backend_state`, and match `user_id`,
   `contract_type`, `mode`, and `mode_style` to the captured identity.
   Contract types use the manifest's supported aliases: author Listing YAML as
   `listing_contract`, while its runtime snapshot keeps `listing`. Field lookup
   accepts the same aliases. Other identity checks are unchanged; missing or
   genuinely different types still fail. Do not rewrite runtime snapshot values.
4. Run `qa_lint_definition` with the E2E's `testId` so its relative snapshot
   path and captured identity are checked immediately. Save with
   `qa_definition_save`, then launch with the ordinary `qa_test_run` tool. No
   special resume tool is required.
5. Poll `qa_job_get`. The `preparing` events expose checkpoint loading, isolated
   backend hydration, identifier remapping, and runtime restoration before the
   `checkpoint_restored` event hands control to normal execution.
6. Inspect the saved run with `qa_run_get`; catalog rows expose `start_mode` and
   `snapshot_path`, while the run report records `resume_context`.

The source checkpoint is immutable and backend records are cloned into a fresh
room, but execution after resume is not offline: it uses the real agent, tools,
backend behavior, and any side effects allowed by that test environment. Use
synthetic identities and safe test destinations.

It also exposes read-only MCP resources:

- `qa://health`
- `qa://manifest/AZ`
- `qa://catalog`
- `qa://files/tree`
- `qa://requirements`
- `qa://coverage`

## Scope

This MCP does not read the SuperAgent codebase. QA automation uses
`QA_RUNNER_URL`; the evidence tools use fixed read-only database queries and
narrow authenticated backend GET endpoints.

## Codex Plugin

This repo also contains a Codex plugin wrapper:

```text
.codex-plugin/plugin.json
.mcp.json
skills/superagent-auto-qa/
```

The plugin installs:

- The hosted SuperAgent QA MCP config.
- A concise `superagent-auto-qa` skill that explains the QA automation system
  and tells Codex how to use the MCP safely.
- A `superagent-admin-db` skill for SuperAgent database inspection and changes,
  voice room debug links, and Text Sessions threads, channel bindings and message traces.

The plugin does not include secrets. Admin users provide only `MCP_TOKEN`.
`QA_RUNNER_TOKEN` stays in the hosted MCP environment.

### Install the Codex Plugin

Install the plugin from the SuperAgent marketplace repo:

```bash
codex plugin marketplace add https://github.com/superagentv2/superagent-qa-mcp.git
codex plugin add superagent-qa@superagent
```

Then restart Codex so the plugin skill and MCP server are loaded.

Verify the plugin is available:

```bash
codex plugin list
codex mcp list
```

`codex plugin list` should include `superagent-qa@superagent`.
`codex mcp list` should include `superagent_qa`.

If the marketplace was already added and the plugin install is being repaired,
remove and add the plugin again:

```bash
codex plugin remove superagent-qa
codex plugin add superagent-qa@superagent
```

### Install in Claude Code

Run these commands inside Claude Code:

```text
/plugin marketplace add superagentv2/superagent-qa-mcp
/plugin install superagent-qa@superagent
```

`MCP_TOKEN` must be set in the environment Claude Code starts from. Restart
Claude Code after setting it so the plugin can authenticate to the hosted MCP.
The Claude plugin uses `.claude-plugin/plugin.json` and `.claude-mcp.json`,
which sends `Authorization: Bearer ${MCP_TOKEN}`; the Codex plugin keeps its
separate configuration. Both plugins share the skills in `skills/`.

### Set MCP_TOKEN Permanently

The plugin reads the admin-facing MCP token from the `MCP_TOKEN` environment
variable. Do not put `QA_RUNNER_TOKEN` on tester machines.

#### macOS zsh

```bash
mkdir -p ~/.config/superagent
nano ~/.config/superagent/qa-mcp.env
```

Add:

```bash
export MCP_TOKEN="admin-facing-mcp-secret"
```

Lock down the file and load it from zsh:

```bash
chmod 600 ~/.config/superagent/qa-mcp.env
printf '\n[ -f ~/.config/superagent/qa-mcp.env ] && source ~/.config/superagent/qa-mcp.env\n' >> ~/.zshrc
source ~/.zshrc
```

Verify without printing the token:

```bash
test -n "$MCP_TOKEN" && echo "MCP_TOKEN is set"
```

#### Linux bash

```bash
mkdir -p ~/.config/superagent
nano ~/.config/superagent/qa-mcp.env
```

Add:

```bash
export MCP_TOKEN="admin-facing-mcp-secret"
```

Lock down the file and load it from bash:

```bash
chmod 600 ~/.config/superagent/qa-mcp.env
printf '\n[ -f ~/.config/superagent/qa-mcp.env ] && source ~/.config/superagent/qa-mcp.env\n' >> ~/.bashrc
source ~/.bashrc
```

Verify without printing the token:

```bash
test -n "$MCP_TOKEN" && echo "MCP_TOKEN is set"
```

If the user uses zsh on Linux, add the same source line to `~/.zshrc` instead.

#### Windows PowerShell

Set a persistent user environment variable:

```powershell
[Environment]::SetEnvironmentVariable("MCP_TOKEN", "admin-facing-mcp-secret", "User")
```

Close and reopen PowerShell or restart Codex.

Verify without printing the token:

```powershell
if ($env:MCP_TOKEN) { "MCP_TOKEN is set" } else { "MCP_TOKEN is missing" }
```

#### Windows Command Prompt

```cmd
setx MCP_TOKEN "admin-facing-mcp-secret"
```

Close and reopen Command Prompt or restart Codex.

Verify without printing the token:

```cmd
if defined MCP_TOKEN (echo MCP_TOKEN is set) else (echo MCP_TOKEN is missing)
```

### Update the Codex Plugin

There are two update paths:

- Hosted MCP server changes: deploy this repo. Users do not need to reinstall
  the plugin if `.mcp.json` and the skill text did not change.
- Plugin package changes: update/reinstall the plugin so Codex refreshes the
  bundled `.mcp.json`, plugin metadata, and `superagent-auto-qa` skill.

After plugin files are changed and pushed, users should run:

```bash
codex plugin marketplace upgrade superagent
codex plugin remove superagent-qa
codex plugin add superagent-qa@superagent
```

Then restart Codex.

Use this update flow when any of these files change:

```text
.codex-plugin/plugin.json
.mcp.json
.agents/plugins/marketplace.json
skills/
```

If only `MCP_TOKEN` changes, update the local environment variable and restart
Codex. No plugin reinstall is needed.

### Configure SuperAgent Admin DB Credentials

The `superagent-admin-db` skill does not include credentials. QA users who need
database or admin-debug access should create a local env file:

```bash
mkdir -p ~/.config/superagent
nano ~/.config/superagent/admin-db.env
chmod 600 ~/.config/superagent/admin-db.env
```

Populate it with the values supplied by the SuperAgent team:

```env
SUPERAGENT_DEFAULT_ENV=dev

SUPERAGENT_BACKEND_URL_DEV=https://back-dev.superagent.estate/api
SUPERAGENT_BACKEND_API_KEY_DEV=
SUPERAGENT_ADMIN_BEARER_TOKEN_DEV=

SUPERAGENT_DATABASE_URL_DEV=
SUPERAGENT_DB_URL_DEV=
SUPERAGENT_DB_USERNAME_DEV=
SUPERAGENT_DB_PASSWORD_DEV=
```

Use `SUPERAGENT_DATABASE_URL_<ENV>` for a `postgresql://` URL. If the team
provides Spring/JDBC values instead, use `SUPERAGENT_DB_URL_<ENV>` as
`jdbc:postgresql://...` plus `SUPERAGENT_DB_USERNAME_<ENV>` and
`SUPERAGENT_DB_PASSWORD_<ENV>`.

DEV and staging can use the same physical database with different schemas, for
example `?currentSchema=superagent_dev_schema` and
`?currentSchema=superagent_staging_schema`. The helper applies that schema at
the start of the session, runs SQL with the role's full access, and defaults SSL
on for non-local database hosts.

Optional staging/prod credentials can use the same suffix pattern:

```text
SUPERAGENT_BACKEND_URL_STAGING
SUPERAGENT_BACKEND_API_KEY_STAGING
SUPERAGENT_ADMIN_BEARER_TOKEN_STAGING
SUPERAGENT_DATABASE_URL_STAGING
SUPERAGENT_DB_URL_STAGING
SUPERAGENT_DB_USERNAME_STAGING
SUPERAGENT_DB_PASSWORD_STAGING

SUPERAGENT_BACKEND_URL_PROD
SUPERAGENT_BACKEND_API_KEY_PROD
SUPERAGENT_ADMIN_BEARER_TOKEN_PROD
SUPERAGENT_DATABASE_URL_PROD
SUPERAGENT_DB_URL_PROD
SUPERAGENT_DB_USERNAME_PROD
SUPERAGENT_DB_PASSWORD_PROD
```

Do not commit this file. Do not paste database URLs, API keys, bearer tokens, or
passwords into Codex chat, Jira, docs, or reports. The bundled scripts parse the
file as inert dotenv text; do not `source` it.

The plugin’s `.mcp.json` points at the AWS DEV MCP endpoint:

```text
https://back-aws-dev.superagent.estate:19814/mcp
```

This public endpoint uses HTTPS on port `19814`; the MCP container listens on
port `3009` behind the server proxy. Use the hostname above so TLS certificate
verification succeeds.

Direct MCP install without the plugin:

```bash
export MCP_TOKEN="admin-facing-mcp-secret"
codex mcp add superagent_qa \
  --url https://back-aws-dev.superagent.estate:19814/mcp \
  --bearer-token-env-var MCP_TOKEN
```


## Interactive text conversations

Text QA runs in DEV and uses the existing `EVIDENCE_DEV_BACKEND_URL` and
`EVIDENCE_DEV_BACKEND_TOKEN`. Spring resolves the dedicated QA account's
assistant thread. `qa_data_capabilities_get` reports whether the MCP has the
DEV configuration, and `text_conversation_start` checks the backend binding.
The direct Django URL, bearer token, and configured text thread ID are no longer
needed by this MCP.

Spring creates and stores each WhatsApp-channel turn and its messages. QA turns
suppress the WhatsApp reply. Agent tool actions may still create records or
dispatch review, signature, and property-brief deliveries. Spring's stored
conversation history carries between local QA runs.

- `text_conversation_start({scenario, environment?})` returns `{runId, conversationId, environment, state, blockedReason?}`. The environment defaults to `DEV`.
- `text_conversation_send({runId, message})` accepts a nonblank message up to 8,000 characters. It submits one turn and polls for up to 450 seconds, subject to client cancellation. It returns the run identity plus `reply`, `turnStatus`, `clientMessageId`, and, when available, `turnId`, `userMessageId`, `assistantMessageId`, `toolCardIds`, and `lastEventSeq`. Message IDs are decimal strings. Await each send before sending again or ending.
- `text_conversation_transcript({runId})` returns the identity and ordered local `transcript: [{role, text, at}]`.
- `text_conversation_end({runId})` releases the local run and returns `{runId, environment, state, transcript, logs, blockedReason?}`. Repeating end returns the same result.

On timeout, cancellation, or failure, send reports `reply: null` and a blocker.
A turn accepted by Spring can still finish after the MCP stops waiting. Use
its `turnId` for evidence. The MCP does not resubmit. One local run can own a
thread in a server process. Closing the MCP session stops local waits and evicts
its runs. Existing Spring messages remain available via Text Sessions.

### QA account evidence

Each tool requires `environment: "DEV"`. An optional `threadId` verifies the
expected account thread. Responses are capped at 64 KiB. Pass any returned
`nextCursor` unchanged to read the next page.

| Tool | Other inputs | Evidence |
| --- | --- | --- |
| `qa_text_profile_get` | None | The QA account's BBA profile fields. |
| `qa_text_bba_contacts_search` | `query` | Up to 10 BBA contact matches by name. |
| `qa_text_active_document_get` | `cursor?` | Active BBA document status, revision, and saved fields. |
| `qa_text_turn_actions_list` | `turnId`, `cursor?` | Recorded tool actions and outcomes for a QA turn. |

### DEV QA setup

These tools use the existing DEV evidence connection. Spring selects the
dedicated QA account. Setup tools take no environment, account, or thread
selector. Profile and contact changes persist on the account and are visible
to its text and voice workflows. Responses are capped at 64 KiB.

| Tool | Inputs | Result |
| --- | --- | --- |
| `qa_profile_update` | `profile` | Patch allowlisted profile and BBA defaults and return the saved profile. Omitted fields stay as they were. Use `null` to clear a nullable field. |
| `qa_contacts_list` | `cursor?`, `size?` (1–100, default 25) | List the account's contacts. Pass `nextCursor` unchanged for the next page. |
| `qa_contact_create` | `contact` | Create and return one contact. |
| `qa_contact_update` | `contactId`, `contact` | Update and return the contact identified by its UUID. |
| `qa_contact_delete` | `contactId` | Soft-delete one contact and return its `deletedId`. |
| `qa_text_conversation_reset` | None | Reset the account's text conversation and return the completed snapshot, including the thread UUID and decimal-string `reset_seq`. |

A contact payload accepts the optional external device `id`, `name`,
`metadata`, `phoneNumbers`, and `emails`. Use the Spring contact UUID for
`contactId`. For BBA name matching, use `qa_text_bba_contacts_search`.

Reset preserves the thread UUID and WhatsApp binding. It clears stored thread
history, active document and property focus, pending assistant actions, and
Django conversation context. Contracts, profile, and contacts are preserved.

End any open local text run before resetting. Reset submits once and waits
up to 90 seconds, subject to client cancellation. An accepted reset can still
finish after the MCP stops waiting. A timeout or cancellation includes the
`reset_seq` if Spring already acknowledged the request. Start a new local run
after reset completes.

## Ordinary voice calls (legacy → v2)

Configure the per-environment `QA_VOICE_BACKEND_URL_DEV` / `_STAGING` (Spring API
base, including `/api` when applicable), `QA_VOICE_API_KEY_DEV` / `_STAGING`, and
`QA_VOICE_USER_ID_DEV` / `_STAGING` variables in the MCP process environment.
`QA_VOICE_TIME_ZONE` is optional and defaults to the local IANA timezone.
The API key authenticates to Spring; the configured user ID supplies caller identity.
No Clerk token or LiveKit administrative credentials are needed.

- `voice_call_budget({})` → `{used, limit, windowMinutes, nextFreeSlotUtc}`. The next UTC opening is null when a slot is already available.
- `voice_call_start({scenario?, environment?})` → `{callId, roomName, environment, greeting}` after readiness and greeting completion; startup waits up to the product's existing 15-second workflow-initialization window after readiness for greeting speech to complete. `greeting` is the completed initial speech or `null` at the deadline; a greeting that completes later remains in the transcript.
- `voice_call_send_text({callId, text})` → `{reply, turns, handoffs, ...}` after completed transcription streams and the replying agent's listening state.
- `voice_call_transcript({callId})` → captured turns, logs, handoffs, bound environment, and active state.
- `voice_call_hang_up({callId})` → `{callId, environment, state, transcript, logs, blockedReason?, cost?}`.

Every DEV and STAGING start through this MCP shares one rolling budget. Configure:

| Variable | Default | Purpose |
| --- | --- | --- |
| `QA_VOICE_CALL_LIMIT` | `6` | Maximum starts in the window |
| `QA_VOICE_CALL_WINDOW_MINUTES` | `120` | Rolling window in minutes |
| `QA_VOICE_REALTIME_UNCACHED_INPUT_USD_PER_M` | `4.00` | Estimated USD per million uncached input tokens |
| `QA_VOICE_REALTIME_CACHED_INPUT_USD_PER_M` | `0.40` | Estimated USD per million cached input tokens |
| `QA_VOICE_REALTIME_OUTPUT_USD_PER_M` | `16.00` | Estimated USD per million output tokens |

All instances use `EVIDENCE_DEV_DATABASE_URL` for the budget, including STAGING
starts. The MCP creates `qa_mcp.voice_call_start` on first use and uses a
PostgreSQL transaction to serialize starts across instances. It records a start
immediately before requesting a room token. An attempted token request retains
its slot even if startup fails, since Spring may have created the room. A full
budget blocks the call before requesting a room. If the store is unavailable,
the call proceeds and the MCP logs a warning. DEV token requests identify their
origin as `qa_mcp`.

Hang-up disconnects first, then reads voice usage from
`superagent_text_assistant.text_assistant_aicallusage` via the evidence database. The
optional report shows OpenAI API spend for this room and today's DEV voice
total in UTC. Codex-routed calls are excluded. Both totals are labeled `so far`
because usage rows can arrive after the call ends.
Stored costs take precedence over the configured Realtime estimates.
`estimated` identifies totals containing estimates, and `unpricedRows` counts
rows excluded from the dollar subtotal. Failed or slow lookups omit `cost`.

Only one call is active per MCP session; its call IDs cannot be used from another
session. Hang up before opening another call. Transcript data is in memory for the
MCP session. Closing the session disconnects its active call. No call-duration or
reply timeout is added: existing service/SDK/client timeouts and MCP cancellation
still apply. Cancellation, transport, or cleanup failures produce `blocked` with
a short reason. Successful hang-up returns `ended`; it does not require an
assistant reply. A remote hang-up after assistant speech can also be ended normally.

Calls use exactly `{userId, participantName: "User", timeZone}` at
`POST /v1/livekit/token`. The initial worker is legacy. Its normal natural-language
workflow handoff may dispatch v2 into the **same room**; the caller stays connected.
The Node `@livekit/rtc-node` client subscribes existing and newly published agent
audio tracks without publishing a microphone, broadcasts typed input on `lk.chat`,
and consumes completed `lk.transcription` streams. Both workers support these
channels. No identity retargeting is needed.

Assistant turns contain `agentIdentity`, `agent` (`legacy`, `v2`, or `unknown`),
and `attribution`. Handoff markers have timestamps and
`evidence: "observed-participant-replacement"`: v2 attribution is **inferred** from
the initial legacy participant departing and a replacement agent speaking. Joining
alone does not prove a successful handoff. The protocol's
`superagent.voice.handoff` READY packet is directed to the old worker and is not
observable by the caller. An unusual worker restart can resemble replacement;
consult server traces for authoritative confirmation. The legacy service must have
its existing `NEW_VOICE_HANDOFF_ENABLED` deployment flag enabled for handoff.

On hang-up, the client disconnects and returns the captured live transcript and
short logs. It does not fetch a second Spring transcript snapshot. Repeated hang-up
returns the same result. Tokens and raw HTTP response/error bodies are never
included in results.

### Manual DEV smoke call (not run by automated tests)

After `npm ci && npm run build`, set the four configuration variables above in
your shell to the approved DEV values. From this checkout, run:

```sh
node --input-type=module <<'JS'
import { VoiceCallManager } from './dist/voice/call-manager.js';
import { loadVoiceConfig } from './dist/voice/voice-tools.js';
const calls = new VoiceCallManager(loadVoiceConfig);
try {
  const call = await calls.start('manual DEV smoke');
  console.log(JSON.stringify(call, null, 2));
  if (call.status !== 'blocked') {
    console.log(JSON.stringify(await calls.send(call.callId, 'I would like to prepare a residential lease.'), null, 2));
    console.log(JSON.stringify(await calls.hangUp(call.callId), null, 2));
  }
} finally {
  await calls.close();
  const { dispose } = await import('@livekit/rtc-node');
  dispose();
}
JS
```

An initial legacy transfer announcement may complete the send before v2 speaks; use
`voice_call_transcript` during an interactive MCP call to observe the later handoff.
The command can create normal call/business records through the existing agents;
run only against an approved QA user. Tests use mocked HTTP and LiveKit exclusively.
