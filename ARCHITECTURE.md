# Mirro architecture

[Back to README](./README.md) · [Local setup](./README.md#local-setup) ·
[Feature map](#feature-map) · [AI diagram example](#ai-diagram-example) ·
[Additional and bonus features](#additional-and-bonus-features) ·
[Evaluator contract](./README.md#required-evaluator-endpoints) ·
[Deployment](#deployment)

Mirro makes the system diagram a shared workspace for design and review.
Engineers can trace a request across components, discuss decisions on the
affected objects, and preserve a version before revising the design. Each board
has one authority for permissions and durable edits. Rendering stays in the
browser, and model inference runs outside the canvas write path.

## System diagram

```mermaid
flowchart LR
  subgraph Browser["Browser · React + Konva"]
    Canvas["Canvas · sticky notes, rectangles, ellipses, text,<br/>connectors, frames, service and database cards"]
    Review["Review · comments, mentions, notifications,<br/>share links, member roster, version history"]
    Assist["AI facilitator · cluster, diagram, summarize,<br/>record and review a voice sticky"]
    Local["Service worker + IndexedDB board cache<br/>Local pending edits + session undo/redo"]
    Output["Templates and board export<br/>PNG, SVG, PDF"]
    Canvas <--> Local
    Canvas <--> Output
  end

  GitHub["GitHub OAuth"]
  Worker["Cloudflare Worker<br/>Static assets, sessions, board API, voice authorization"]
  D1[("D1 · users, sessions, workspaces,<br/>workspace memberships, board directory")]
  Board["Durable Object per board<br/>Role authority, object writes, presence,<br/>comments and mentions, notifications, invites, history, AI jobs"]
  State[("Board storage · Yjs snapshot + updates<br/>Roles, invitations, review records and job receipts")]
  Queue["Cloudflare Queue<br/>Asynchronous AI job references"]
  AI["Cloudflare Workers AI<br/>Llama for facilitation · Whisper for voice"]
  Judges["Judges · live or local"]

  Review <-->|"HTTPS · review and permissions"| Worker
  Canvas <-->|"HTTPS · authorized edits"| Worker
  Worker <-->|"WebSocket · CRDT updates and cursor presence"| Canvas
  Assist <-->|"HTTPS · consent, job status or voice"| Worker
  Worker <-->|"OAuth"| GitHub
  Worker <--> D1
  Worker <--> Board
  Board <--> State
  Worker -->|"Job ID and board ID"| Queue
  Board -->|"Retry delivery if needed"| Queue
  Queue --> Worker
  Worker <-->|"Bounded input and model output"| AI
  Judges -->|"Exact evaluator API and role tokens"| Worker
```

## Feature map

| Area | How it works |
| --- | --- |
| Identity and workspaces | [GitHub OAuth](./src/worker/identity.ts) establishes a session using an HTTP-only cookie backed by a hashed token in D1. The [workspace sidebar](./src/client/IdentityPanel.tsx) lists accessible workspaces and boards, and refreshes board discovery while the app is open. |
| Sharing, roles, and roster | The board Durable Object enforces owner, editor, commenter, and viewer permissions. Owners manage board invitations and membership; invited users receive board-scoped access. The roster shows who can access the active board and their roles. |
| Canvas and editing | [React and Konva](./src/client/App.tsx) provide infinite pan and zoom, selection, movement, resizing, and inline labels. Objects are stickies, rectangles, ellipses, text, connectors, or frames. Architecture cards are styled rectangles. Attached connectors follow shape geometry, and moving a frame moves its grouped objects. Supported edits have session undo and redo. |
| Templates | On an empty board, the API example creates connected architecture cards. Retro and user journey templates create labeled frames and starter notes. All template contents use the normal object creation and synchronization path and remain editable. |
| Export | The [browser exporter](./src/client/board-export.ts) uses all synced canvas objects, not just visible ones. It builds vector SVG and rasterizes that representation for PNG and a single-page PDF. Export neither uploads content nor modifies the board. |
| Realtime collaboration and presence | Browser and API writes enter the same server-authorized Yjs document. WebSocket subscribers receive persisted changes; role-labeled cursors travel as transient presence, not as board objects. |
| Offline and reconnect | Cached objects allow an already prepared board to reopen offline. Supported changes persist on the device, scoped to board and identity, and replay on reconnect with idempotency and conflict checks. |
| Persistence and version history | The Durable Object compacts its update log into Yjs snapshots. Separately, owners and editors can save, restore, or delete named versions. A restore updates the shared document, appends an audit record, and refreshes collaborators' history views. |
| Comments, mentions, and notifications | Comments attach to an object and appear in a board-wide feed with canvas markers. Mentions target current board members; their in-app notifications link back to the object discussion and track read state. |
| AI facilitator | Clustering arranges selected stickies into themes; diagrams create editable components and connectors; summaries add a digest and action items. Each job shows progress and writes through the normal board path with selective undo. |
| Voice-to-sticky | Board owners and editors record up to 30 seconds, transcribe on request, and review the result before creating a correctly sized sticky or drafting a diagram prompt. Mirro does not persist the recording. |
| Load time at 2,000 objects | The [benchmark](./README.md#2000-object-benchmark) measures opening the board through canvas paint. Initial viewport culling and rendering only the first 100 outline rows keep offscreen content out of the first render. |
| Panning at 2,000 objects | The [viewport filter](./src/client/viewport.ts) updates the render set during the drag. A separate test checks that newly visible objects paint before pointer release; it does not measure initial load or FPS. |
| Evaluation and deployment | The production and local Workers expose the [exact evaluator endpoints](./README.md#required-evaluator-endpoints). Each session creates a new board with four disposable, board-scoped role tokens. API and browser sessions share the same board path. |

## Data model and ownership

| Store | Records | Why it lives here |
| --- | --- | --- |
| [D1](./migrations/0001_identity.sql) | `users`, `sessions`, `workspaces`, `workspace_members`, `boards` | Account identity, hashed session tokens, workspace membership and board discovery. `boards.id` identifies the board Durable Object; D1 is not the board role authority. |
| [Board Durable Object](./src/worker/index.ts) | Current owner/editor/commenter/viewer roles, hashed invitation and evaluator credentials, comments, notifications, named versions, restore records, AI jobs, and mutation receipts | Board-scoped collaboration data stays with the server that authorizes and orders writes. |
| [Yjs document](./src/shared/board.ts) | An object map keyed by object ID; geometry, `Y.Text`, style metadata, connector endpoints, parent frame, and deletion state | API and browser clients share the same canonical object state. The board stores snapshots and incremental updates. |
| [Browser cache](./src/client/board-cache.ts) and [pending edits](./src/client/pending.ts) | Cached objects in IndexedDB; queued mutations scoped to a board and identity; undo/redo in memory | Reopen a prepared board offline and replay supported changes when the connection returns. |
| [AI queue](./wrangler.jsonc) | Board ID and job ID | The queue triggers background work; the board stores job state and the content needed to process it. |

An account can have many sessions. Users and workspaces have a many-to-many
relationship through `workspace_members`; each board belongs to one workspace.
Workspace membership controls discovery. An invited user can discover their
shared board without gaining access to sibling boards.
Despite the **Workspace members** UI label, its roster is for the active board.
The count depends on that board; there is no fixed product-wide member count.
Invitation links are expiring and revocable. The last owner cannot be removed.

## Authorization, synchronization, and recovery

1. **Authorize, persist, then broadcast.** Browser and evaluator edits enter
   through the same object API. The board Durable Object checks the active role
   and validates each operation before committing it. Only then does it publish
   the Yjs update over WebSocket. Role-labeled cursors travel as transient presence,
   not document state.
2. **Merge without replacing the whole board.** Reconnecting clients load the
   latest snapshot and replay locally queued creates, moves, resizes, text
   edits, and deletions. Retries use the same mutation identity so a lost
   acknowledgement does not duplicate a committed edit. Partial patches
   preserve unrelated fields. The server merges disjoint text edits and
   reports overlapping edits as conflicts rather than silently overwriting them.
3. **Compact and restore.** The board loads its last Yjs snapshot and subsequent
   updates on startup. Every 100 accepted edits it atomically compacts those
   updates into a snapshot. A named version is separate from compaction;
   restoring it reconciles the live document and records the restore.
4. **Review in context.** Object comments and mention notifications are durable
   board records, not canvas objects. A comment and its notifications are
   saved together. Offline comments are queued locally by board and identity,
   then replayed with a stable comment ID so retries do not duplicate comments
   or notifications. The client refreshes these records over HTTP; object edits
   and presence use the board WebSocket.

## AI job lifecycle and shared undo

After consent, the Worker queues an idempotent job for clustering, diagram
generation, or summarization. These operations produce labeled groups of
stickies, editable diagrams with attached connectors, or summaries with action
items. The Worker checks the actor's role before processing and again before
applying the validated result. The board commits the collaborative edit and its
undo receipt together, then broadcasts the edit like any other board change.
When an authorized collaborator undoes a job, the board reverses only changes
it can safely undo without overwriting later edits.
The client waits for outstanding edits before submitting a new job so that
the source snapshot includes the user's latest changes. Completed diagrams
report their object IDs so the client can fit the result without changing the
shared board.

### AI diagram example

**Prompt entered in Mirro:**

> create a diagram for a user client where client requests for a user details it checks with the api service api service first check with the redis cache if the user's details found in the redis cache it will directly respond to the user if not it will go to the database then update the redis and then responde the client

![Actual Mirro-generated cache-aside diagram with Client, API Service, Redis Cache, Database, and labeled request and response arrows](./docs/ai-cache-aside.png)

The export shows the generated Client, API Service, Redis Cache, and Database
cards and their labeled connectors, including the cache-hit response and the
cache-miss database fetch and cache update. For this kind of request, the Worker
validates the model's graph before the board lays out its components and
creates ordinary editable objects. The cache and database are part of the
example design, not services Mirro uses to run its own backend.

### Voice capture and transcription

Voice is a separate short request, not a queued board mutation. The browser
records locally, then sends bounded audio when the user chooses **Transcribe**.
The Worker checks the board role and rate limit before calling Whisper.
Evaluation owners and editors share a separate limit of five requests per
minute per Cloudflare location. Set `EVAL_VOICE_ENABLED` to `false` and redeploy
to turn off evaluator recording without disabling GitHub users or evaluation
boards. **Add sticky note** measures wrapped transcript text before saving
normal, shared object geometry. **Use transcript for diagram** instead copies
the draft into the diagram form without submitting it or carrying over consent.

## Large-board rendering

The client receives the full board state, but canvas rendering is limited to
objects in or near the viewport. Panning updates that render window during
the drag rather than waiting for pointer release. The outline mounts the first
100 entries and reveals the rest in batches. Neither optimization alters the
document: objects outside the viewport or the initial outline remain in the
shared board.

| Check | What it measures | Result |
| --- | --- | --- |
| [Load time at 2,000 objects](./README.md#2000-object-benchmark) | **Open board** through receipt of the full board and first canvas paint. Seeding is excluded. | **0.47–0.65 seconds** across five separate Chrome sessions opening the same pre-seeded board. |
| [Panning at 2,000 objects](./README.md#2000-object-panning-check) | After opening a 2,000-object Yjs snapshot, drag into a previously offscreen area and check its pixels before releasing the pointer. | The newly visible note painted during the drag. This is a rendering check, not an FPS benchmark. |

## Additional and bonus features

| Feature | How it works |
| --- | --- |
| **Bonus: Voice-to-sticky** | The browser sends a clip to Cloudflare-hosted Whisper only when the user chooses **Transcribe**. The [voice flow](#voice-capture-and-transcription) keeps the transcript editable before creating a synced sticky or drafting a diagram prompt. Live evaluation owners and editors can try it without GitHub sign-in. |
| Board exports | The browser serializes all synced objects to vector SVG and uses that output to create raster PNG and single-page PDF downloads. The export does not upload content or modify the board. |
| Editable templates | The API example inserts connected architecture cards. Retro and user journey templates insert frames and starter stickies through the normal board write path, so collaborators see and can edit them. |
| Panning at 2,000 objects | Viewport filtering changes the set of rendered objects during drag while keeping the full board in memory. The [panning check](#large-board-rendering) measures visibility during drag, not frame rate. |
| Offline comments | The browser stores queued comments by board and identity. On reconnect it replays them with a stable ID; the board persists a comment and any mention notifications together and returns the existing comment on a matching retry. |

## Design trade-offs

| Decision | Benefit and trade-off |
| --- | --- |
| One Durable Object per board | Provides one authority for roles and persisted edits. Boards are isolated from one another; same-board mutations share that authority rather than spreading writes across independent replicas. |
| Separate account, review, and object state | D1 serves discovery; board storage keeps authorization, review data and content together. Comments are durable but are not mixed into the Yjs object model. |
| Bounded inference and explicit consent | AI work is off the edit hot path; text jobs remain asynchronous, while audio is short and on demand. Both models share the same account allowance. Manual edits do not depend on inference. |
| Board-scoped evaluator access | Judges can test on the live site without OAuth. Tokens apply only to the new test board; they do not grant access to existing boards. Session creation is rate-limited and subject to a persistent environment-wide cap. |

## Deployment

### Production

1. From the repository root, run `npm ci` if dependencies aren't installed,
   then `npx wrangler whoami`. If needed, run `npx wrangler login` and confirm
   you're using the Cloudflare account that owns the existing Worker.
2. For a redeploy, keep the existing `mirro` D1 database, `mirro-ai` queue,
   and default bindings in [wrangler.jsonc](./wrangler.jsonc). Keep
   `EVAL_ENABLED` set to `true` for the competition. For a new deployment only, provision any
   missing database and queue and set the production D1 name and ID.
3. Check **Settings → Variables and Secrets** on the deployed Worker. Keep
   `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, and `OAUTH_REDIRECT_URI` if login
   already works. Store the client secret as a Cloudflare secret. For a new
   OAuth setup, register `https://<worker-origin>/api/auth/github/callback` in
   GitHub and use that exact value for `OAUTH_REDIRECT_URI`. The private `.env`
   is for local development only. Renaming it does not change production OAuth.
4. Run these commands in order, stopping if any fails:

   ```sh
   npm run typecheck
   npm test
   npm run build
   npm run db:migrate:remote
   npx wrangler deploy --assets ./dist --keep-vars
   ```

5. Open Wrangler's reported URL in a private browser. Sign in with GitHub,
   open an existing board, and confirm that `GET /api/eval/status` returns
   `204`. Close the board and verify the [test-login flow](./README.md#test-logins).
   To verify voice, transcribe a short clip, edit the draft, add the
   sticky, and undo it. This uses part of the Workers AI account allowance.

### Optional separate evaluation deployment

The live app already supports evaluation; a second deployment is not required.
For an isolated environment, provision an independent database and queue with `npx wrangler d1 create
mirro-evaluation` and `npx wrangler queues create mirro-ai-evaluation` if they
do not already exist. Set the database ID on the `evaluation` binding in
[wrangler.jsonc](./wrangler.jsonc). Then run:

```sh
npx wrangler d1 migrations apply mirro-evaluation --remote --env evaluation
npm run build
npx wrangler deploy --env evaluation --assets ./dist
```

Verify the [test-login flow](./README.md#test-logins) at the returned URL before
including it in a submission. `EVAL_SESSION_LIMIT` is an environment-wide,
persistent creation cap; check it against the evaluator's test volume. Use
separate runtime secrets if configuring GitHub sign-in for this environment.
