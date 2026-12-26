import { env, exports } from 'cloudflare:workers';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import {
  commentLimitError, maxBoardComments, type BoardComment, type BoardMember,
  type BoardNotification,
} from '../src/shared/board';

type Session = {
  board_id: string;
  owner_token: string;
  editor_token: string;
  commenter_token: string;
  viewer_token: string;
};

async function createSession(): Promise<Session> {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  expect(response.status).toBe(200);
  return response.json<Session>();
}

async function createObject(session: Session): Promise<string> {
  const response = await exports.default.fetch(
    `http://mirro.test/api/boards/${session.board_id}/objects`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${session.owner_token}` },
      body: JSON.stringify({
        type: 'sticky', x: 0, y: 0, w: 200, h: 100, text: 'Discuss this',
      }),
    },
  );
  expect(response.status).toBe(200);
  return (await response.json<{ id: string }>()).id;
}

function commentEndpoint(session: Session, objectId: string): string {
  return `http://mirro.test/api/boards/${session.board_id}/objects/${objectId}/comments`;
}

it('lets commenters write and all authenticated board roles read object comments', async () => {
  const session = await createSession();
  const objectId = await createObject(session);
  const endpoint = commentEndpoint(session, objectId);

  const created = await exports.default.fetch(endpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.commenter_token}` },
    body: JSON.stringify({ text: '  Please align this.  ' }),
  });
  expect(created.status).toBe(201);
  const comment = await created.json<BoardComment>();
  expect(comment).toMatchObject({
    object_id: objectId,
    text: 'Please align this.',
    author_role: 'commenter',
  });
  expect(comment.id).toMatch(/^[a-f0-9-]{36}$/);
  expect(comment.author_id).toMatch(/^token:[a-f0-9]{64}$/);

  for (const token of [
    session.owner_token, session.editor_token, session.commenter_token, session.viewer_token,
  ]) {
    const listed = await exports.default.fetch(endpoint, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ comments: [comment] });
  }

  const denied = await exports.default.fetch(endpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.viewer_token}` },
    body: JSON.stringify({ text: 'Cannot write' }),
  });
  expect(denied.status).toBe(403);
  const unauthenticated = await exports.default.fetch(endpoint);
  expect(unauthenticated.status).toBe(401);
}, 30_000);

it('rechecks current board authority before a comment write', async () => {
  const session = await createSession();
  const objectId = await createObject(session);
  const board = env.BOARDS.get(env.BOARDS.idFromString(session.board_id));
  const authResponse = await board.fetch('https://board.internal/auth', {
    headers: { authorization: `Bearer ${session.commenter_token}` },
  });
  const { user_id } = await authResponse.json<{ user_id: string }>();
  await runInDurableObject(board, (_instance, state) => state.storage.put(user_id, 'viewer'));

  const response = await exports.default.fetch(commentEndpoint(session, objectId), {
    method: 'POST',
    headers: { authorization: `Bearer ${session.commenter_token}` },
    body: JSON.stringify({ text: 'After revocation' }),
  });
  expect(response.status).toBe(403);
});

it('validates comment input and the target object without creating records', async () => {
  const session = await createSession();
  const objectId = await createObject(session);
  const endpoint = commentEndpoint(session, objectId);
  const headers = { authorization: `Bearer ${session.editor_token}` };
  for (const [body, status] of [
    ['{', 400],
    [JSON.stringify({}), 400],
    [JSON.stringify({ text: '   ' }), 400],
    [JSON.stringify({ text: 'é'.repeat(2_049) }), 413],
  ] as const) {
    expect((await exports.default.fetch(endpoint, {
      method: 'POST', headers, body,
    })).status).toBe(status);
  }
  const missing = await exports.default.fetch(
    commentEndpoint(session, crypto.randomUUID()),
    { method: 'POST', headers, body: JSON.stringify({ text: 'Missing object' }) },
  );
  expect(missing.status).toBe(404);
  const listed = await exports.default.fetch(endpoint, { headers });
  expect(await listed.json()).toEqual({ comments: [] });
});

it('retains a comment while its object is hidden by a restore', async () => {
  const session = await createSession();
  const root = `http://mirro.test/api/boards/${session.board_id}`;
  const headers = { authorization: `Bearer ${session.owner_token}` };
  const empty = await exports.default.fetch(`${root}/versions`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'Empty' }),
  });
  const emptyId = (await empty.json<{ id: string }>()).id;
  const objectId = await createObject(session);
  const endpoint = commentEndpoint(session, objectId);
  const created = await exports.default.fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Keep this discussion' }),
  });
  const comment = await created.json<BoardComment>();
  const full = await exports.default.fetch(`${root}/versions`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'With object' }),
  });
  const fullId = (await full.json<{ id: string }>()).id;

  expect((await exports.default.fetch(`${root}/versions/${emptyId}/restore`, {
    method: 'POST', headers,
  })).status).toBe(200);
  expect((await exports.default.fetch(endpoint, { headers })).status).toBe(404);
  expect((await exports.default.fetch(`${root}/versions/${fullId}/restore`, {
    method: 'POST', headers,
  })).status).toBe(200);
  const restored = await exports.default.fetch(endpoint, { headers });
  expect(await restored.json()).toEqual({ comments: [comment] });
});

it('creates one notification for a successful distinct mention and none for self or duplicates', async () => {
  const session = await createSession();
  const objectId = await createObject(session);
  const endpoint = `http://mirro.test/api/boards/${session.board_id}`;
  const membersResponse = await exports.default.fetch(`${endpoint}/mention-members`, {
    headers: { authorization: `Bearer ${session.commenter_token}` },
  });
  const { members } = await membersResponse.json<{ members: BoardMember[] }>();
  const commenter = members.find((member) => member.role === 'commenter');
  const viewer = members.find((member) => member.role === 'viewer');
  if (!commenter || !viewer) throw new Error('Missing evaluation members');

  const id = crypto.randomUUID();
  const text = `@${commenter.id} do not notify me; @${viewer.id} and again @${viewer.id}`;
  const post = (token: string, message = text) => exports.default.fetch(commentEndpoint(session, objectId), {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ id, text: message }),
  });
  const created = await post(session.commenter_token);
  expect(created.status).toBe(201);
  const comment = await created.json<BoardComment>();
  const retried = await post(session.commenter_token);
  expect(retried.status).toBe(200);
  expect(await retried.json()).toEqual(comment);
  expect((await post(session.owner_token)).status).toBe(409);
  expect((await post(session.commenter_token, 'Different text')).status).toBe(409);
  const viewerInbox = await exports.default.fetch(`${endpoint}/notifications`, {
    headers: { authorization: `Bearer ${session.viewer_token}` },
  });
  const viewerNotifications = (await viewerInbox.json<{ notifications: BoardNotification[] }>()).notifications;
  expect(viewerNotifications).toHaveLength(1);
  expect(viewerNotifications[0]).toMatchObject({
    recipient_id: viewer.id,
    actor_id: commenter.id,
    object_id: objectId,
    comment_id: comment.id,
  });
  const commenterInbox = await exports.default.fetch(`${endpoint}/notifications`, {
    headers: { authorization: `Bearer ${session.commenter_token}` },
  });
  expect(await commenterInbox.json()).toEqual({ notifications: [] });

  const unknown = await exports.default.fetch(commentEndpoint(session, objectId), {
    method: 'POST',
    headers: { authorization: `Bearer ${session.commenter_token}` },
    body: JSON.stringify({ text: `@token:${'f'.repeat(64)}` }),
  });
  expect(unknown.status).toBe(400);
});

it('mentions and notifies a normal authenticated user member', async () => {
  const session = await createSession();
  const objectId = await createObject(session);
  const userId = crypto.randomUUID();
  const userIdentity = `user:${userId}`;
  const board = env.BOARDS.get(env.BOARDS.idFromString(session.board_id));
  await runInDurableObject(board, (_instance, state) =>
    state.storage.put(userIdentity, 'commenter'));

  const memberResponse = await board.fetch('https://board.internal/mention-members', {
    headers: { 'x-mirro-user-id': userId },
  });
  expect(memberResponse.status).toBe(200);
  const { members } = await memberResponse.json<{ members: BoardMember[] }>();
  expect(members).toContainEqual({ id: userIdentity, role: 'commenter' });

  const created = await exports.default.fetch(commentEndpoint(session, objectId), {
    method: 'POST',
    headers: { authorization: `Bearer ${session.owner_token}` },
    body: JSON.stringify({ text: `Please review @${userIdentity}` }),
  });
  expect(created.status).toBe(201);
  const comment = await created.json<BoardComment>();
  const inbox = await board.fetch('https://board.internal/notifications', {
    headers: { 'x-mirro-user-id': userId },
  });
  const { notifications } = await inbox.json<{ notifications: BoardNotification[] }>();
  expect(notifications).toHaveLength(1);
  expect(notifications[0]).toMatchObject({
    recipient_id: userIdentity, object_id: objectId, comment_id: comment.id,
  });
});

it('lets a recipient mark a notification read and keeps read state across wake-up', async () => {
  const session = await createSession();
  const objectId = await createObject(session);
  const root = `http://mirro.test/api/boards/${session.board_id}`;
  const members = (await (await exports.default.fetch(`${root}/mention-members`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
  })).json<{ members: BoardMember[] }>()).members;
  const viewer = members.find((member) => member.role === 'viewer');
  if (!viewer) throw new Error('Missing viewer');
  const created = await exports.default.fetch(commentEndpoint(session, objectId), {
    method: 'POST',
    headers: { authorization: `Bearer ${session.owner_token}` },
    body: JSON.stringify({ text: `Please review @${viewer.id}` }),
  });
  await created.json();
  const inbox = await exports.default.fetch(`${root}/notifications`, {
    headers: { authorization: `Bearer ${session.viewer_token}` },
  });
  const [notification] = (await inbox.json<{ notifications: BoardNotification[] }>()).notifications;
  if (!notification) throw new Error('Missing notification');
  expect(notification.read_at).toBeUndefined();
  const foreignRead = await exports.default.fetch(
    `${root}/notifications/${notification.id}/read`,
    { method: 'POST', headers: { authorization: `Bearer ${session.owner_token}` } },
  );
  expect(foreignRead.status).toBe(404);
  await foreignRead.body?.cancel();

  const marked = await exports.default.fetch(
    `${root}/notifications/${notification.id}/read`,
    { method: 'POST', headers: { authorization: `Bearer ${session.viewer_token}` } },
  );
  expect(await marked.json()).toEqual({ id: notification.id, read: true });
  const board = env.BOARDS.get(env.BOARDS.idFromString(session.board_id));
  await evictDurableObject(board);
  const persisted = await exports.default.fetch(`${root}/notifications`, {
    headers: { authorization: `Bearer ${session.viewer_token}` },
  });
  const [read] = (await persisted.json<{ notifications: BoardNotification[] }>()).notifications;
  expect(read.id).toBe(notification.id);
  expect(read.read_at).toEqual(expect.any(Number));
}, 30_000);

it('serializes a thread read with a concurrent object hide', async () => {
  const session = await createSession();
  const root = `http://mirro.test/api/boards/${session.board_id}`;
  const headers = { authorization: `Bearer ${session.owner_token}` };
  const empty = await exports.default.fetch(`${root}/versions`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'Empty' }),
  });
  const emptyId = (await empty.json<{ id: string }>()).id;
  const objectId = await createObject(session);
  const endpoint = commentEndpoint(session, objectId);
  await exports.default.fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Visible first' }),
  });

  let release!: () => void;
  let listStarted!: () => void;
  const started = new Promise<void>((resolve) => { listStarted = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const board = env.BOARDS.get(env.BOARDS.idFromString(session.board_id));
  await runInDurableObject(board, (_instance, state) => {
    const list = state.storage.list;
    Object.defineProperty(state.storage, 'list', {
      configurable: true,
      value: async (...args: Parameters<typeof list>) => {
        if (args[0] && typeof args[0] === 'object' && args[0].prefix === `comment:${objectId}:`) {
          Object.defineProperty(state.storage, 'list', { configurable: true, value: list });
          listStarted();
          await blocked;
        }
        return list.apply(state.storage, args);
      },
    });
  });
  const read = exports.default.fetch(endpoint, { headers });
  await started;
  let restored = false;
  const restore = exports.default.fetch(`${root}/versions/${emptyId}/restore`, {
    method: 'POST', headers,
  }).then((response) => { restored = true; return response; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(restored).toBe(false);
  release();
  expect((await read).status).toBe(200);
  expect((await restore).status).toBe(200);
});

it('persists comments and enforces the board-wide comment limit', async () => {
  const session = await createSession();
  const objectId = await createObject(session);
  const endpoint = commentEndpoint(session, objectId);
  const headers = { authorization: `Bearer ${session.owner_token}` };
  const created = await exports.default.fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Durable' }),
  });
  const comment = await created.json<BoardComment>();
  const board = env.BOARDS.get(env.BOARDS.idFromString(session.board_id));
  await evictDurableObject(board);
  const afterWake = await exports.default.fetch(endpoint, { headers });
  expect(await afterWake.json()).toEqual({ comments: [comment] });

  await runInDurableObject(board, async (_instance, state) => {
    const records: Record<string, BoardComment> = {};
    for (let index = 1; index < maxBoardComments; index++) {
      const id = `${index.toString().padStart(8, '0')}-0000-4000-8000-000000000000`;
      records[`comment:${objectId}:${id}`] = {
        id, object_id: objectId, text: 'Full', author_id: comment.author_id,
        author_role: 'owner', created_at: comment.created_at + index,
      };
    }
    await state.storage.put(records);
  });
  const rejected = await exports.default.fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ text: 'One too many' }),
  });
  expect(rejected.status).toBe(507);
  expect(await rejected.text()).toBe(commentLimitError);
});
