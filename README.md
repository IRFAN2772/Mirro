# Mirro

Mirro is an early prototype of a collaborative whiteboard. The current stage
provides an evaluation-only board preview, object APIs, server-side role checks,
pan and zoom, cursors, and live updates from a per-board Yjs document. Preview
cursors show evaluation roles rather than user names.

## Run locally

Use Node.js and Chrome, then run:

```sh
npm ci
npm run dev:e2e
```

Open `http://127.0.0.1:8787`. Create an evaluation session with
`POST /api/eval/session`, then enter its `board_id` and one of its tokens in
the preview. Keep tokens private. Evaluation endpoints and credentials are
enabled only by the local command above; they are disabled in the default
configuration.

Run `npm run typecheck`, `npm test`, and `npm run test:e2e` to check the code.
The browser tests use the locally installed Chrome.

## Current limitations

This is not yet a production application. GitHub sign-in, workspaces, sharing,
object selection and manipulation, connector attachments, frame grouping,
automatic history checkpoints, comments, AI, and exports are not implemented.
The preview can create all six basic object types offline, but cannot edit
existing objects offline.
Browser edits use the object API; WebSockets deliver server document updates
and ephemeral cursor presence.

After the preview shows "Offline ready", the app and board cache have been
prepared for an offline reload. Browser storage eviction or a failed cache
update can still prevent an offline reload. New objects are stored locally, scoped to the board and
evaluation identity, and retried idempotently after reconnect. A change
stays pending until the server acknowledges it and the board shows it. Clearing
browser storage removes locally cached data and any unsent changes. Revocation
cannot erase data already stored on a device.

Use "Close board" to return to the evaluation login. Pending changes remain
on the device for the same board and identity; closing a board is not sign-out.

Each accepted edit is persisted before broadcasting. The board recovers from a
Yjs snapshot and subsequent updates, atomically compacting every 100 edits.
Named versions are retained separately until explicitly deleted; restores are
shared edits with an audit record. Resource limits, deployment, and the
2,000-object performance target have not yet been implemented or verified.

One exploratory local run of the earlier snapshot-per-edit implementation created
2,000 stickies in about 123 seconds with ten concurrent API requests, then
opened and rendered their list in Chrome in about 1.98 seconds. This single local
result is not a deployed performance test or a benchmark of the current code.
