# Mirro

**Design the system together. Keep the decisions on the board.**

Mirro is an architecture-first collaborative whiteboard. Map a request from
browser to API, cache, and database. Attach directional arrows, group components
by boundary, and bring reviewers into the same live board. Use object comments
to discuss a decision where it matters, then turn the session into action items
without leaving the canvas.

[Open Mirro](https://mirro.irfan2772uddin.workers.dev/) ·
[Local setup](#local-setup) · [Test logins](#test-logins) ·
[Features and how to test them](#features-and-how-to-test-them) ·
[Additional and bonus features](#additional-and-bonus-features) ·
[AI diagram example](#ai-diagram-example) · [Architecture](./ARCHITECTURE.md) ·
[Deploy to Cloudflare](./ARCHITECTURE.md#deployment)

<img width="1144" height="459" alt="Mirro architecture board and canvas tools" src="https://github.com/user-attachments/assets/0ca730e1-47bd-4ea4-9a61-3dd056ac04a6" />

## Try a design review

1. Sign in with GitHub, create a workspace and a board, then choose **API example**
   on the empty canvas. You'll get editable Browser, API, and Database cards with
   attached arrows.
2. Add a service or database card. Choose **Connect** and select two objects
   to attach a directional arrow. Double-click a card or arrow to edit its label.
3. Use **Share** to invite an editor, commenter, or viewer to this board.
   Select a component to comment on it and mention a teammate. Open **Workspace
   members** to see the current board roster and roles.
4. Save a named version before a design change. Open **AI facilitator** to
   organize notes, draft an editable diagram, summarize the board, or dictate a
   sticky note. Review the output before relying on it.
5. Use **Export board** to download the synced canvas as PNG, SVG, or PDF.
   For a different starting point, open an empty board and choose the retro or
   user journey template.

## Local setup

Install **Node.js 24**, npm, Git, and Chrome. From a terminal:

```sh
git clone https://github.com/IRFAN2772/Mirro.git
cd Mirro
npm ci
npm run db:migrate:local
npm run dev:e2e -- --local
```

Open **http://127.0.0.1:8787**. This starts the built browser app and the local
Worker with evaluation access enabled. No GitHub credentials, Cloudflare
account, or remote database are needed to test the canvas, permissions, and
collaboration using the [local evaluator flow](#test-logins). The AI binding is
not available in this `--local` run.

### Configure GitHub sign-in locally

1. Create a [GitHub OAuth App](https://github.com/settings/developers). Use
   `http://127.0.0.1:8787` as the homepage and
   `http://127.0.0.1:8787/api/auth/github/callback` as its authorization callback.
2. Copy [`.env.example`](./.env.example) to `.env` (`cp .env.example .env` in
   Bash, `Copy-Item .env.example .env` in PowerShell). Fill
   `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` in your private `.env`.
   Keep `OAUTH_REDIRECT_URI` equal to the callback registered in GitHub.
3. Restart the local Worker and choose **Sign in with GitHub** at the same
   origin. Use `127.0.0.1` consistently, not `localhost`.

If upgrading an existing checkout, rename your private `.dev.vars` to `.env`
if `.env` does not already exist. If both files exist, reconcile them locally
and move `.dev.vars` out of the project: Wrangler prefers `.dev.vars` and
otherwise skips `.env`. Never commit either secret file. Deployed Workers use
Cloudflare environment variables and secrets, not your local `.env`.

## Test logins

**Normal users:** Sign in with your own GitHub account at the app URL. Invitations
grant access to a board, not to all boards in its workspace.

**Judges and automated tests:** Use the [live app](https://mirro.irfan2772uddin.workers.dev/)
or run the same flow locally. No shared password or GitHub account is required.
To generate disposable credentials on the live site:

```sh
curl -fsS -X POST https://mirro.irfan2772uddin.workers.dev/api/eval/session
```

Use `curl.exe` in Windows PowerShell if `curl` is an alias. To run locally,
replace the live origin with `http://127.0.0.1:8787`.

The response contains `board_id`, `owner_token`, `editor_token`,
`commenter_token`, and `viewer_token`. Open **Evaluation access → Open
evaluation board**, then paste the board ID and one token. Use separate browser
profiles for multiple roles on the same board. Treat tokens like passwords;
do not paste them into issues, screenshots, or the repository.

| Role | What to try |
| --- | --- |
| Owner | Edit objects, comment, and save or restore named versions. For sharing and member management, use a signed-in owner account. |
| Editor | Add, move, resize, or edit objects and see those changes in another window. |
| Commenter | Comment on an object or mention another member without changing canvas objects. |
| Viewer | Pan, zoom, and read the board; object writes are denied by the server. |

### Required evaluator endpoints

After creating a session, use `Authorization: Bearer <token>` on the object
routes. `POST` and `PATCH` take JSON. API and browser edits use the same board
state, so an API edit appears in connected browsers.

| Method and path | Contract |
| --- | --- |
| `POST /api/eval/session` | Creates a test board and returns the board ID and four role tokens. |
| `GET /api/boards/{board_id}/objects` | Returns `{"objects":[...]}` with `id`, `type`, `x`, `y`, `w`, `h`, `text`, and applicable metadata. |
| `POST /api/boards/{board_id}/objects` | Accepts `type`, `x`, `y`, `w`, `h`, and `text`; returns `{"id":"..."}`. |
| `PATCH /api/boards/{board_id}/objects/{id}` | Updates supplied fields on an existing object. |

The exact object types are `sticky`, `rect`, `ellipse`, `text`, `connector`,
and `frame`. Service and database cards are styled `rect` objects.

## Features and how to test them

| Area | Implemented behavior and how to verify it |
| --- | --- |
| Auth and permissions | GitHub sign-in, workspaces, private boards, and revocable board invitations. The server enforces owner, editor, commenter, and viewer permissions. Use the [four test roles](#test-logins) to compare allowed and denied writes. |
| Canvas | Pan and zoom an infinite canvas. Place sticky notes, rectangles, ellipses, text, connectors, and frames. Select, move, and resize objects, attach arrows, and move grouped contents with frames. Try the **API example**, then edit a card and undo or redo it in the same session. On an empty board, insert editable retro or user journey frames and notes. |
| Export | Use **Export board** to download all synced canvas objects, even those outside the viewport. SVG keeps shapes and text as vectors; PNG and one-page PDF are rasterized to fit. |
| Realtime sync and presence | Browser and API edits converge on the same Yjs board, with WebSocket updates and live role-labeled cursors. The [concurrency test](./e2e/board.spec.ts) verifies that ten browser sessions using two evaluator identities all see the concurrent additions. |
| Offline, reconnect, history | Once **Offline ready** appears, create, move, resize, edit text, or delete an object while disconnected. Reconnect to replay those changes without duplicating acknowledged edits. Disjoint text changes merge; overlaps are surfaced. Save or restore a named version and observe the restore in a second session. |
| Load time at 2,000 objects | The [load benchmark](#2000-object-benchmark) measures **Open board → connected canvas paint**, with seeding excluded. |
| Panning at 2,000 objects | With the board already open, the canvas renders objects near the viewport and updates that set while you drag. The [panning check](#2000-object-panning-check) verifies that a newly visible note paints **before** you release the pointer. |
| Comments | Post in an object's comment thread, browse all object comments from the board feed, and use canvas markers to find discussions. Queue comments offline on existing objects; they are saved on this device and sent when you reopen the same board as the same user or reconnect. Mentions notify members when the comment is delivered. |
| AI facilitator | Cluster selected stickies into labeled themes, turn a prompt into editable shapes and attached connectors, or summarize the board with action items. Jobs show progress, and all three outputs sync as board edits with selective undo. Choose **Show diagram on canvas** to jump to the generated objects. The [AI tests](./test/ai.test.ts) verify all three apply-and-undo paths. |
| Voice-to-sticky | Signed-in owners and editors can record up to 30 seconds, transcribe, and review or edit the draft. Add a sticky sized to its transcript, or use the transcript as a diagram prompt and review it before sending. The [browser test](./e2e/ai.spec.ts) verifies this flow with simulated audio and mocked transcription. Use a GitHub account, not an evaluator token, for live voice. |
| Setup, tests, and deployment | Follow the [setup guide](#local-setup), use the [test logins](#test-logins) and [evaluator endpoints](#required-evaluator-endpoints), run the [test suite](#verification), or follow the [deployment steps](./ARCHITECTURE.md#deployment). |

## Additional and bonus features

| Feature | What it does |
| --- | --- |
| **Bonus: Voice-to-sticky** | Record up to 30 seconds, transcribe, and review the text before adding it as a sticky. You can also use the transcript as a diagram prompt. Requires GitHub sign-in as a board owner or editor. |
| Board exports | Download the whole synced board as PNG, SVG, or a single-page PDF, including objects outside the current view. |
| Editable templates | Start from an API request flow, a retrospective, or a user journey. Edit the starter cards and notes like any other board objects. |
| Panning at 2,000 objects | Objects come into view during a drag, without waiting for pointer release. This has its own [browser check](#2000-object-panning-check), separate from load time. |
| Offline comments | Queue comments on existing objects. They survive a reload and send on reconnect when you return to the same board as the same user. A retry does not duplicate the comment or its mention notifications. |

## AI diagram example

In **AI facilitator → Generate a diagram**, this prompt was used:

> create a diagram for a user client where client requests for a user details it checks with the api service api service first check with the redis cache if the user's details found in the redis cache it will directly respond to the user if not it will go to the database then update the redis and then responde the client

**Actual Mirro export:** the generated board shows the Client, API Service,
Redis Cache, and Database linked by directional connectors. On a cache hit, the
API returns the cached profile. On a miss, it fetches the profile from the
database, updates the cache, and responds. The shapes and labels remain editable
on the board.

![Actual Mirro-generated cache-aside diagram with Client, API Service, Redis Cache, Database, and labeled request and response arrows](./docs/ai-cache-aside.png)

See [how Mirro turns a prompt into a collaborative edit](./ARCHITECTURE.md#ai-job-lifecycle-and-shared-undo).

## AI usage log

| Use | Model or tool | What is sent or recorded |
| --- | --- | --- |
| Clustering, diagrams, summaries | Cloudflare Workers AI, `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | The operation's prompt and relevant board data are sent only after consent. The board stores job progress and the result needed to apply and undo its edits. |
| Voice transcription | Cloudflare-hosted `@cf/openai/whisper-large-v3-turbo` | Audio is sent only after **Transcribe**. Mirro does not persist the recording. The note is saved to the board only after **Add sticky note**. |
| Development | GitHub Copilot | Assisted implementation, debugging, automated tests, and documentation. |
| Automated verification | Mocked inference; simulated microphone in Chrome | Tests job handling, quota errors, and the voice-to-sticky workflow without consuming inference quota. |

Mirro uses the existing Workers AI binding for both models. It does not require
an OpenAI API key or fall back to a paid provider. The
[Workers Free allowance](https://developers.cloudflare.com/workers-ai/platform/pricing/)
is 10,000 neurons per account per day and resets at 00:00 UTC. When inference
quota is exhausted, Mirro shows the reset time and manual editing stays available.

## Verification

```sh
npm run typecheck
npm test
npm run test:e2e
```

Stop the local development Worker before running Playwright: the runner starts
its own server on port `8787`.

### 2,000-object benchmark

**Five repeat opens: 0.47–0.65 seconds** in separate Chrome sessions against
the same pre-seeded board. The benchmark target is under 2.00 seconds.
The timer starts at **Open board** and ends after the client connects, reports
all 2,000 objects, and paints the canvas. Seeding is outside the timer.

The [Playwright performance test](./e2e/performance.spec.ts) seeds exactly
2,000 objects, enforces the same time limit, and verifies outline batching. Run it with
`MIRRO_PERF=1 npm run test:e2e -- performance.spec.ts` in Bash, or
`$env:MIRRO_PERF='1'; npm run test:e2e -- performance.spec.ts` in PowerShell.

### 2,000-object panning check

A separate Chrome test supplies a 2,000-object Yjs snapshot to the browser,
drags into an offscreen area, and verifies that a newly visible note is painted
while the pointer is still held. This checks rendering during a drag, not board
load time or a fixed frame-rate target.

```sh
npm run test:e2e -- performance.spec.ts -g "during a drag"
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the system diagram, data model,
deployment separation, and engineering trade-offs.
