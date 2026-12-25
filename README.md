# Mirro

Mirro is an early prototype of a collaborative whiteboard. The current stage
provides GitHub OAuth sessions, workspaces, private boards, server-authoritative
board roles, revocable role-specific invitations, an evaluation preview,
object APIs, pan and zoom, online object selection, text editing, movement and
resizing, connector attachments, frame membership, per-user undo and redo,
cursors, and live updates from a per-board Yjs document. Object creation,
deletion, geometry and text edits can be saved locally while offline and
replayed after reconnect.
The Architecture Board toolbar adds shapes, service cards and database cards.
Use **Connect** to attach a directional arrow to two shapes. An empty board
can be populated with an editable **API example**. Double-click an object or
arrow to edit its label. Select an
object and press Delete (or use the Delete button) to remove it; attached
arrows remain on the board with detached endpoints. Undo and redo cover
creations, deletions, geometry, and text edits made during the current session.
Undo and redo for creation, deletion, geometry and text are also available
offline during the current session. Undoing other object properties requires
a connection. The undo stack does not survive a page reload.
The Comments drawer shows all object comments on the board. Select an object
to highlight its comments and enable the composer. A marker on each commented
object opens its comments. Member mentions and in-app notifications are supported.
Preview cursors and comments show evaluation roles rather than user names.
Text edits based on the same earlier value merge when disjoint; overlapping
edits are rejected with a visible conflict message so a collaborator's text is
not silently overwritten.

## Run locally

Use Node.js and Chrome, then run:

```sh
npm ci
npm run db:migrate:local
npm run dev:e2e
```

Open `http://127.0.0.1:8787`. Create an evaluation session with
`POST /api/eval/session`, then enter its `board_id` and one of its tokens in
the preview. Keep tokens private. The preview and endpoints are enabled by the
local command above and in the separate evaluation environment; they are hidden
and disabled in the default configuration.

When evaluation is enabled, session creation is provisionally limited to 60
requests per minute per visitor IP and Cloudflare location. Cloudflare's limit
is approximate, and visitors sharing an IP share the allowance. Requests without
an IP share a fallback allowance. Throttled requests receive HTTP 429; a rate
limiter failure returns HTTP 503 rather than creating a session. This does not
protect against distributed abuse or bound other board operations. Keep
evaluation disabled on public deployments until further safeguards and the
deployment itself have been verified.

The separate evaluation environment is configured with `EVAL_SESSION_LIMIT='50'`. A
persistent global counter reserves a slot before board creation; once full,
new evaluator sessions receive HTTP 507. Quota service unavailability or
invalid configuration returns HTTP 503 instead of creating a session. Boards
that already existed when the cap was introduced are not counted, and old
boards remain usable after the cap is reached. Failed or uncertain
reservations may still consume slots. Boards are not automatically deleted.
An operator can raise the limit by changing the Cloudflare configuration and
deploying. This cap limits only evaluator sessions created after the counter
was introduced; it is not a bound on total account storage or restore records.

Object create, object update and version-save request bodies are limited to
256 KiB of UTF-8 data. Larger requests receive HTTP 413. The preview keeps
oversized new object text and version names in their inputs. Size-rejected
pending object changes remain on the device while later independent changes
can sync. A rejected pending change is retried when the board is reopened.
Rejected changes can be discarded from the local pending-change prompt, but
cannot otherwise be edited there yet.

The encoded Yjs board state is limited to 7 MiB, including retained CRDT
metadata and tombstones. An edit or restore that would exceed this limit
receives HTTP 507 and is not applied. The preview keeps rejected changes on
the device, allows other changes to sync, and retries them when the board is
reopened. Named versions are stored separately; each board may save up to 10.
When the limit is reached, new saves receive HTTP 507 until a version is
deleted. Existing versions are never automatically deleted, including boards
that already have more than 10. This does not bound the number of boards,
restore records, or total account storage. Saving, deleting, or restoring a
version refreshes history for connected board members; reconnecting also
reloads it.

Run `npm run typecheck`, `npm test`, and `npm run test:e2e` to check the code.
The browser tests use the locally installed Chrome. To run the optional
2,000-object benchmark in PowerShell, use
`$env:MIRRO_PERF='1'; npm run test:e2e -- performance.spec.ts`.

## Separate evaluation deployment

The `evaluation` Wrangler environment runs a separate Worker with its own
Durable Objects, D1 database and AI queue. It enables the evaluator endpoints;
the default Worker keeps them disabled. Before deployment:

1. Create a separate database with `npx wrangler d1 create mirro-evaluation`.
   Add its returned `database_id` to the `evaluation` database binding in
   `wrangler.jsonc`; never use the production database ID.
2. Check `npx wrangler queues list` and create `mirro-ai-evaluation` with
   `npx wrangler queues create mirro-ai-evaluation` if it does not exist.
3. Apply migrations with `npx wrangler d1 migrations apply mirro-evaluation --remote --env evaluation`.
4. Run `npm run build`, then deploy with
   `npx wrangler deploy --env evaluation --assets ./dist`.
5. Test `POST /api/eval/session` and the authenticated board object APIs at
   the evaluation Worker's URL. Do not share generated tokens publicly.

Evaluation endpoints do not require GitHub sign-in. To test normal account
flows in this separate environment, configure its own OAuth app callback and
environment-specific credentials; never commit secrets. The session cap is
durable and does not reset on redeployment. Adjust it before reaching the cap
if the expected number of evaluation sessions requires it. This deployment is
still public and its rate and total-session limits do not prevent all abuse.
AI and queue usage may incur charges.

### Voice to sticky note

On a signed-in board, owners and editors can open **AI facilitator**, record
up to 30 seconds, and choose **Transcribe** to send the clip to Cloudflare
Workers AI (`@cf/openai/whisper-large-v3-turbo`). Review or edit the transcript
before choosing **Add sticky note**. It syncs and can be undone like any other
sticky note. Audio is not stored by Mirro, and evaluation-token sessions cannot
transcribe.

Voice is limited to five requests per minute per user per Cloudflare location.
It uses the same account-wide Workers AI allowance as the facilitator, with no
other provider or paid fallback. On Workers Free, exhausted inference requests
fail until midnight UTC (5:30 a.m. IST); manual board editing stays available.

## GitHub sign-in and identity storage

Normal accounts use GitHub OAuth and an HttpOnly, SameSite cookie containing an
opaque session token. Tokens are stored only as SHA-256 hashes in D1. GitHub
credentials are read server-side and are never sent to the browser.

Create a GitHub OAuth app with its callback set to
`<origin>/api/auth/github/callback`, create a D1 database, and replace the
placeholder `database_id` in `wrangler.jsonc` with that database's ID. Run
`npm run db:migrate:local` for local development or
`npm run db:migrate:remote` for the explicitly selected remote database. For
local OAuth, copy `.dev.vars.example` to `.dev.vars` and set
`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, and `OAUTH_REDIRECT_URI`; the latter
must exactly match the GitHub OAuth app callback. For deployment, configure the
same names in the Worker environment and use the platform's secret mechanism
for the client secret. No credentials are included in this repository. If any
are absent, sign-in returns HTTP 503. GitHub sign-in has been verified on the
existing deployment.

Board roles are stored and changed in the board Durable Object. D1 stores
account, workspace, board-discovery, and limited membership records only; D1
is not used as the permission authority. Owners can grant, change, or remove
member roles. A board cannot lose its final owner. Invitation links grant only
editor, commenter, or viewer access, expire, require sign-in, and can be
revoked without removing members who already redeemed them. An invitation with
a lower role never downgrades an existing member. Revoking a member closes
their active board sockets and subsequent board requests are re-authorized.
After sign-in, an invitation opens its shared board automatically when no board
is already open. Otherwise, use **Accept invitation** to switch boards.
Workspace and board lists refresh every five seconds while the page is visible,
and on focus or reconnection; board content uses the board WebSocket.

## Current limitations

This is not yet a production application. Multi-selection, automatic history checkpoints,
comment deletion or editing, and exports are not implemented. The preview can
move, resize, edit the text of and delete existing objects offline. These changes are
stored per board and identity, replayed as idempotent partial updates after
reconnect, and do not overwrite unrelated remote fields. Overlapping text edits
and deletions of remotely changed objects are rejected and remain on the
device for recovery. Lifecycle retry receipts are retained in board storage.
These claims are
covered by local Worker and browser tests, not a production deployment test.
Browser edits use the object API; WebSockets deliver server document updates
and ephemeral cursor presence. Object comments are stored in the board's
Durable Object, bounded to 500 comments per board and 4 KiB per comment.
Authenticated owners, editors, and commenters can add comments; viewers can
read them but cannot write. Authors can mention another current board member
using the member buttons; each distinct non-self mention creates one durable,
in-app notification. Recipients can view unread notifications, open the linked
object thread, and mark notifications read. Notification storage is bounded to
2,000 records per board. The server rechecks the token's current board role for
every request.

The approved architecture names D1 for comment and notification state, but no
D1 binding is available in this repository. This local vertical slice therefore
stores comments, mentions, and notifications in the same board Durable Object
that authorizes the request. It exposes only hashed board identity keys and
roles as authenticated mention targets; raw bearer tokens are never exposed.
Moving records to D1 requires an audited cross-store write and recovery design.

The experimental AI facilitator can request clustering, diagrams and summaries
through asynchronous jobs, and authorized editors can selectively undo results
using a job ID. Before sending content, the preview asks for consent to use
Cloudflare Workers AI. A request and its retry key are saved locally for
recovery; clearing browser storage removes them. Another editor can load a
shared job ID to undo its changes. Diagram requests generate editable,
connected shapes; summaries and action items are added beside existing content
and can also be read in the AI panel. Use the board's fit control to locate
content outside the current view. Generated diagrams and summaries can be
inaccurate and should be reviewed. The Worker configuration uses Workers AI
and the `mirro-ai` queue. Before deploying it, check whether that queue already
exists with `npx wrangler queues list`, and create it if needed:

```sh
npx wrangler queues create mirro-ai
npm run build
npx wrangler deploy --assets ./dist --keep-vars
```

Workers AI and Queues can incur Cloudflare charges, including for AI requests
made during local development. The configured model is
`@cf/meta/llama-3.3-70b-instruct-fp8-fast`. Confirm account limits and pricing
before enabling public use. The revised diagram prompt and layout are covered
by mocked-provider tests, not yet verified with the deployed model. Non-summary jobs reject prompts and board input
above 64 KiB rather than silently omitting content. Whole-board summaries split
the complete board into at most 4 input chunks, each capped at 64 KiB, and use
at most 5 model calls; over-limit summaries fail visibly before enqueueing,
with no partial board edits. AI job history is currently retained without a
limit, and recovery scans the retained history, so storage usage and
scalability must be addressed before enabling the service publicly.

After the preview shows "Offline ready", the app and board cache have been
prepared for an offline reload. Browser storage eviction or a failed cache
update can still prevent an offline reload. New objects and existing-object
move/resize, text and deletion changes are stored locally, scoped to the board and
identity, and retried idempotently after reconnect.
If access changes or is denied, unsent changes remain on the device and retry
when the correct identity or access is restored.
A change stays pending until the server acknowledges it and the board shows it.
If a restore removed an offline edit's target, the edit is not applied and the
deleted content is not revived: the local intent remains on the device with an
explicit conflict message and can be discarded. Clearing browser storage removes
locally cached data and any unsent changes. Revocation cannot erase data already
stored on a device.

Use "Close board" to return to the evaluation login. Pending changes remain
on the device for the same board and identity; closing a board is not sign-out.

Each accepted edit is persisted before broadcasting. The board recovers from a
Yjs snapshot and subsequent updates, atomically compacting every 100 edits.
Named versions are retained separately until explicitly deleted; restores are
shared edits with an audit record. Broader board and version resource limits,
the evaluator-enabled deployment, and the 2,000-object performance target
have not yet been implemented or verified.

An exploratory local run after adding the state limit created 2,000 stickies
in 104.49 seconds with ten concurrent API clients. Chrome navigation, test
login, list population and canvas presence took 6.35 seconds. An earlier run,
before the request and state limits, measured 90.30 and 1.78 seconds
respectively. These single runs are not a controlled comparison, did not
measure complete canvas rendering or panning, and are not deployed
performance tests. A later local browser run measured 1.52 seconds from
opening an already populated 2,000-object board to connection, object count
and canvas paint; creating the objects took 129.69 seconds. A later run using
the same measurement took 9.996 seconds. The under-two-second target is not
reliably met locally and has not been verified in production.
In a separate local Node-only Yjs simulation of 2,000 edits, encoding the full
state on every edit took 46.42-46.50 seconds versus 37.22-37.53 seconds
without that check. This excludes storage and network costs and does not
establish Cloudflare CPU usage.
The canvas now filters its Konva candidates to the current viewport. In a local
2,000-object, 1,200-by-800 viewport measurement, 63 candidates reached canvas
rendering instead of 2,000 (a 96.85% reduction); filtering averaged 0.32 ms per
pass. The outline renders the first 100 rows and lets users reveal more
without limiting the board state or canvas. With outline batching, five fresh
local Chrome contexts opened the same seeded board in 0.56–0.96 seconds from
click to canvas paint. This test did not measure a cold deployed Worker or
production network conditions.
<img width="1144" height="459" alt="image" src="https://github.com/user-attachments/assets/0ca730e1-47bd-4ea4-9a61-3dd056ac04a6" />

