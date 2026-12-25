# Mirro architecture

[Back to README](./README.md) · [Local setup](./README.md#local-setup) ·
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
    Local["Service worker + local board cache<br/>Pending offline edits + local undo/redo"]
    Canvas <--> Local
  end

  GitHub["GitHub OAuth"]
  Worker["Cloudflare Worker<br/>Static assets, sessions, board API, voice authorization"]
  D1[("D1 · users, sessions, workspaces,<br/>workspace memberships, board directory")]
  Board["Durable Object per board<br/>Role authority, object writes, presence,<br/>comments and mentions, notifications, invites, history, AI jobs"]
  State[("Board storage · Yjs snapshot + updates<br/>Roles, invitations, review records and job receipts")]
  Queue["Cloudflare Queue<br/>Asynchronous AI job references"]
  AI["Cloudflare Workers AI<br/>Llama for facilitation · Whisper for voice"]
  Judges["Judges · evaluation Worker only"]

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

## Data model and ownership

| Store | Records | Why it lives here |
| --- | --- | --- |
| [D1](./migrations/0001_identity.sql) | `users`, `sessions`, `workspaces`, `workspace_members`, `boards` | Account identity, hashed session tokens, workspace membership and board discovery. `boards.id` identifies the board Durable Object; D1 is not the board role authority. |
| [Board Durable Object](./src/worker/index.ts) | Current owner/editor/commenter/viewer roles, hashed invitation and evaluator credentials, comments, notifications, named versions, restore records, AI jobs, and mutation receipts | Board-scoped collaboration data stays with the server that authorizes and orders writes. |
| [Yjs document](./src/shared/board.ts) | An object map keyed by object ID; geometry, `Y.Text`, style metadata, connector endpoints, parent frame, and deletion state | API and browser clients share the same canonical object state. The board stores snapshots and incremental updates. |
| [Browser cache](./src/client/board-cache.ts) and [pending edits](./src/client/pending.ts) | Cached objects in IndexedDB; queued mutations scoped to a board and identity; undo/redo in memory | Reopen a prepared board offline and replay supported changes when the connection returns. |
| [AI queue](./wrangler.jsonc) | Board ID and job ID | The queue triggers background work; the board stores job state and the content needed to process it. |

Workspaces contain boards; workspace membership controls discovery. An invited
user can discover their shared board without gaining access to sibling boards.
Despite the **Workspace members** UI label, its roster is for the active board.
The count depends on that board; there is no fixed product-wide member count.
Invitation links are expiring and revocable. The last owner cannot be removed.

## Authorization, synchronization, and recovery

1. **Authorize, persist, then broadcast.** Browser and evaluator edits enter
   through the same object API. The board Durable Object checks the active role
   and validates each operation before committing it. Only then does it publish
   the Yjs update over WebSocket. Named cursors travel as transient presence,
   not document state.
2. **Merge without replacing the whole board.** Reconnecting clients load the
   latest snapshot and replay locally queued supported edits. Partial patches
   preserve unrelated changes. The server merges disjoint text edits and
   reports overlapping edits as conflicts; they are not silently overwritten.
3. **Compact and restore.** The board loads its last Yjs snapshot and subsequent
   updates on startup. Every 100 accepted edits it atomically compacts those
   updates into a snapshot. A named version is separate from compaction;
   restoring it reconciles the live document and records the restore.
4. **Review in context.** Object comments and mention notifications are durable
   board records, not canvas objects. Mentions target current board members,
   who can open the referenced comment and mark the notification read.

## AI job lifecycle and shared undo

After consent, the Worker queues an idempotent job for clustering, diagram
generation, or summarization. These operations produce labeled groups of
stickies, editable diagrams with attached connectors, or summaries with action
items. The Worker checks the actor's role before processing and again before
applying the validated result. The board commits the collaborative edit and its
undo receipt together, then broadcasts the edit like any other board change.
When an authorized collaborator undoes a job, the board reverses only changes
it can safely undo without overwriting later edits.

Voice is a separate short request, not a queued board mutation. The browser
records locally, then sends bounded audio when the user chooses **Transcribe**.
The Worker checks the signed-in user's board role and rate limit before calling
Whisper. The editable transcript stays a draft until **Add sticky note** uses
the same creation path as a manually typed sticky.

## Large-board rendering

The client receives the full board state, but canvas rendering is limited to
objects in or near the viewport. The object outline mounts only the first 100
entries and reveals the rest in batches. Neither optimization alters the
document: objects outside the viewport or the initial outline remain in the
shared board.

The [2,000-object benchmark](./README.md#2000-object-benchmark) passed the
under-two-second target in five Chrome runs, with board-open-to-paint times of
**0.56–0.96 seconds**. The [performance test](./e2e/performance.spec.ts) asserts
both the time limit and outline batching.

## Design trade-offs

| Decision | Benefit and trade-off |
| --- | --- |
| One Durable Object per board | Provides one authority for roles and persisted edits. Boards are isolated from one another; same-board mutations share that authority rather than spreading writes across independent replicas. |
| Separate account, review, and object state | D1 serves discovery; board storage keeps authorization, review data and content together. Comments are durable but are not mixed into the Yjs object model. |
| Bounded inference and explicit consent | AI work is off the edit hot path; text jobs remain asynchronous, while audio is short and on demand. Both models share the same account allowance. Manual edits do not depend on inference. |
| Separate evaluator deployment | Judges get role-based test logins without OAuth or production data. The production Worker keeps test hooks disabled; the evaluation Worker uses its own Durable Objects, D1 database, and queue. |

## Deployment

### Production

1. From the repository root, run `npm ci` if dependencies aren't installed,
   then `npx wrangler whoami`. If needed, run `npx wrangler login` and confirm
   you're using the Cloudflare account that owns the existing Worker.
2. For a redeploy, keep the existing `mirro` D1 database, `mirro-ai` queue,
   and default bindings in [wrangler.jsonc](./wrangler.jsonc). Keep
   `EVAL_ENABLED` set to `false`. For a new deployment only, provision any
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
   `404`. To verify voice, transcribe a short clip, edit the draft, add the
   sticky, and undo it. This uses part of the Workers AI account allowance.

### Evaluation

Provision an independent database and queue with `npx wrangler d1 create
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
