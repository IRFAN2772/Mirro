import { env, exports } from 'cloudflare:workers';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { commentLimitError, maxBoardComments, type BoardComment } from '../src/shared/board';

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
