import { env, exports } from 'cloudflare:workers';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { beforeEach, expect, it } from 'vitest';
import * as Y from 'yjs';
import worker from '../src/worker';
import { connectorPoints, type BoardObject } from '../src/shared/board';

beforeEach(async () => {
  const quota = env.BOARDS.get(
    env.BOARDS.idFromName('mirro:evaluation-session-quota'),
  );
  await runInDurableObject(quota, (_instance, state) =>
    state.storage.delete('reservation-count'));
});

async function failNextCompaction(board: DurableObjectStub) {
  await runInDurableObject(board, (_instance, state) => {
    const storage = state.storage;
    const transaction = storage.transaction;
    Object.defineProperty(storage, 'transaction', {
      configurable: true,
      value(callback: (txn: DurableObjectTransaction) => Promise<void>) {
        Object.defineProperty(storage, 'transaction', { configurable: true, value: transaction });
        return transaction.call(storage, async (txn) => {
          Object.defineProperty(txn, 'delete', {
            configurable: true,
            value() { throw new Error('Injected compaction failure'); },
          });
          return callback(txn);
        });
      },
    });
  });
}

it('lets an editor create a sticky that a viewer can read', async () => {
  const sessionResponse = await exports.default.fetch('http://mirro.test/api/eval/session', {
    method: 'POST',
  });
  expect(sessionResponse.ok).toBe(true);
  const session = await sessionResponse.json<{
    board_id: string;
    editor_token: string;
    viewer_token: string;
  }>();

  const create = await exports.default.fetch(
    `http://mirro.test/api/boards/${session.board_id}/objects`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${session.editor_token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ type: 'sticky', x: 10, y: 20, w: 200, h: 100, text: 'Hello' }),
    },
  );
  expect(create.ok).toBe(true);
  const { id } = await create.json<{ id: string }>();

  const list = await exports.default.fetch(
    `http://mirro.test/api/boards/${session.board_id}/objects`,
    { headers: { authorization: `Bearer ${session.viewer_token}` } },
  );
  expect(list.ok).toBe(true);
  expect(await list.json()).toEqual({
    objects: [{ id, type: 'sticky', x: 10, y: 20, w: 200, h: 100, text: 'Hello' }],
  });
});

it('deletes and restores a shape without losing or overwriting connector attachments', async () => {
  const session = await (await exports.default.fetch('http://mirro.test/api/eval/session', {
    method: 'POST',
  })).json<{ board_id: string; owner_token: string; editor_token: string; viewer_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const editor = { authorization: `Bearer ${session.editor_token}` };
  const owner = { authorization: `Bearer ${session.owner_token}` };
  const viewer = { authorization: `Bearer ${session.viewer_token}` };
  const create = async (input: object) => (await (await exports.default.fetch(endpoint, {
    method: 'POST', headers: editor, body: JSON.stringify(input),
  })).json<{ id: string }>()).id;
  const start = await create({ type: 'rect', x: 100, y: 100, w: 100, h: 50, text: 'Web' });
  const end = await create({ type: 'rect', x: 400, y: 100, w: 100, h: 50, text: 'API' });
  const arrow = await create({
    type: 'connector', x: 150, y: 125, w: 300, h: 1, text: 'Request', startId: start, endId: end,
  });
  const list = async () => (await (await exports.default.fetch(endpoint, { headers: editor }))
    .json<{ objects: BoardObject[] }>()).objects;
  const before = await list();
  const version = await (await exports.default.fetch(
    `http://mirro.test/api/boards/${session.board_id}/versions`,
    { method: 'POST', headers: editor, body: JSON.stringify({ name: 'Before deletion' }) },
  )).json<{ id: string }>();
  const original = before.find((object) => object.id === start)!;
  const arrowBefore = before.find((object) => object.id === arrow)!;
  const points = connectorPoints(arrowBefore, new Map(before.map((object) => [object.id, object])));
  const operationId = crypto.randomUUID();
  const deletion = { operationId, expected: original };
  expect((await exports.default.fetch(`${endpoint}/${start}`, {
    method: 'DELETE', headers: viewer, body: JSON.stringify(deletion),
  })).status).toBe(403);
  expect((await exports.default.fetch(`${endpoint}/${start}`, {
    method: 'DELETE', headers: editor,
    body: JSON.stringify({ ...deletion, expected: { ...original, text: 'stale' } }),
  })).status).toBe(409);
  expect((await exports.default.fetch(`${endpoint}/${start}`, {
    method: 'DELETE', headers: editor, body: JSON.stringify(deletion),
  })).ok).toBe(true);
  expect((await exports.default.fetch(`${endpoint}/${start}`, {
    method: 'DELETE', headers: editor, body: JSON.stringify(deletion),
  })).ok).toBe(true);
  expect((await exports.default.fetch(`${endpoint}/${start}`, {
    method: 'DELETE', headers: editor,
    body: JSON.stringify({ ...deletion, expected: { ...original, text: 'different' } }),
  })).status).toBe(409);
  const after = await list();
  expect(after.some((object) => object.id === start)).toBe(false);
  const detached = after.find((object) => object.id === arrow)!;
  expect(detached.startId).toBeUndefined();
  expect(connectorPoints(detached, new Map(after.map((object) => [object.id, object])))).toEqual(points);
  expect((await exports.default.fetch(`${endpoint}/${start}/restore`, {
    method: 'POST', headers: owner, body: JSON.stringify({ operationId }),
  })).status).toBe(409);
  expect((await exports.default.fetch(`${endpoint}/${start}/restore`, {
    method: 'POST', headers: editor, body: JSON.stringify({ operationId }),
  })).ok).toBe(true);
  expect((await exports.default.fetch(`${endpoint}/${start}/restore`, {
    method: 'POST', headers: editor, body: JSON.stringify({ operationId }),
  })).ok).toBe(true);
  expect((await list()).find((object) => object.id === arrow)).toMatchObject({ startId: start, endId: end });

  const operationId2 = crypto.randomUUID();
  expect((await exports.default.fetch(`${endpoint}/${start}`, {
    method: 'DELETE', headers: editor, body: JSON.stringify({ operationId: operationId2, expected: original }),
  })).ok).toBe(true);
  expect((await exports.default.fetch(`${endpoint}/${start}/restore`, {
    method: 'POST', headers: editor, body: JSON.stringify({ operationId }),
  })).ok).toBe(true);
  expect((await list()).some((object) => object.id === start)).toBe(false);
  expect((await exports.default.fetch(`${endpoint}/${arrow}`, {
    method: 'PATCH', headers: owner, body: JSON.stringify({ startId: end }),
  })).ok).toBe(true);
  expect((await exports.default.fetch(`${endpoint}/${start}/restore`, {
    method: 'POST', headers: editor, body: JSON.stringify({ operationId: operationId2 }),
  })).ok).toBe(true);
  expect((await list()).find((object) => object.id === arrow)?.startId).toBe(end);
  expect((await exports.default.fetch(
    `http://mirro.test/api/boards/${session.board_id}/versions/${version.id}/restore`,
    { method: 'POST', headers: editor },
  )).ok).toBe(true);
  const restored = await list();
  const restoredArrow = restored.find((object) => object.id === arrow)!;
  expect(restoredArrow.startId).toBe(start);
  const restoredPoints = connectorPoints(restoredArrow, new Map(restored.map((object) => [object.id, object])));
  expect((await exports.default.fetch(`${endpoint}/${arrow}`, {
    method: 'PATCH', headers: editor, body: JSON.stringify({ startId: null }),
  })).ok).toBe(true);
  const manuallyDetached = await list();
  expect(connectorPoints(manuallyDetached.find((object) => object.id === arrow)!,
    new Map(manuallyDetached.map((object) => [object.id, object])))).toEqual(restoredPoints);
});

it('replays object creations saved before detached connector points were introduced', async () => {
  const session = await (await exports.default.fetch('http://mirro.test/api/eval/session', {
    method: 'POST',
  })).json<{ board_id: string; editor_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const input = { type: 'sticky', x: 10, y: 20, w: 200, h: 100, text: 'Offline creation' };
  const intent = crypto.randomUUID();
  const options = {
    method: 'POST',
    headers: { authorization: `Bearer ${session.editor_token}`, 'idempotency-key': intent },
    body: JSON.stringify(input),
  };
  expect((await exports.default.fetch(endpoint, options)).ok).toBe(true);
  const board = env.BOARDS.get(env.BOARDS.idFromString(session.board_id));
  await runInDurableObject(board, async (_instance, state) => {
    const stored = await state.storage.get<Record<string, unknown>>(`intent:${intent}`);
    if (!stored) throw new Error('Missing saved creation intent');
    await state.storage.put(`intent:${intent}`, {
      ...stored,
      input: JSON.stringify([input.type, input.x, input.y, input.w, input.h, input.text, null, null, null]),
    });
  });
  expect((await exports.default.fetch(endpoint, {
    ...options, headers: { ...options.headers, 'x-mirro-recover': 'true' },
  })).ok).toBe(true);
});

it('persists rectangle architecture kinds through patches, deletion preconditions, and version restore', async () => {
  const session = await (await exports.default.fetch('http://mirro.test/api/eval/session', {
    method: 'POST',
  })).json<{ board_id: string; editor_token: string }>();
  const root = `http://mirro.test/api/boards/${session.board_id}`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  const endpoint = `${root}/objects`;
  const intent = crypto.randomUUID();
  const input = {
    type: 'rect', x: 10, y: 20, w: 200, h: 100, text: 'API', architectureKind: 'service',
  };
  const createOptions = {
    method: 'POST', headers: { ...headers, 'idempotency-key': intent }, body: JSON.stringify(input),
  };
  const create = await exports.default.fetch(endpoint, createOptions);
  expect(create.ok).toBe(true);
  const { id } = await create.json<{ id: string }>();
  expect(await (await exports.default.fetch(endpoint, createOptions)).json()).toEqual({ id });
  expect((await exports.default.fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ ...input, type: 'sticky' }),
  })).status).toBe(400);

  const version = await (await exports.default.fetch(`${root}/versions`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'Service card' }),
  })).json<{ id: string }>();
  const changed = await exports.default.fetch(`${endpoint}/${id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ architectureKind: 'gateway' }),
  });
  expect(changed.ok).toBe(true);
  const current = (await (await exports.default.fetch(endpoint, { headers }))
    .json<{ objects: BoardObject[] }>()).objects[0];
  expect(current).toMatchObject({ id, architectureKind: 'gateway' });
  expect((await exports.default.fetch(`${endpoint}/${id}`, {
    method: 'DELETE', headers,
    body: JSON.stringify({ operationId: crypto.randomUUID(), expected: { ...current, architectureKind: 'service' } }),
  })).status).toBe(409);
  expect((await exports.default.fetch(`${root}/versions/${version.id}/restore`, {
    method: 'POST', headers,
  })).ok).toBe(true);

  const restored = (await (await exports.default.fetch(endpoint, { headers }))
    .json<{ objects: BoardObject[] }>()).objects;
  expect(restored).toEqual([{ ...input, id, architectureKind: 'service' }]);
  expect((await exports.default.fetch(`${endpoint}/${id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ type: 'sticky' }),
  })).ok).toBe(true);
  const converted = (await (await exports.default.fetch(endpoint, { headers }))
    .json<{ objects: BoardObject[] }>()).objects[0];
  expect(converted).toEqual({
    id, type: 'sticky', x: 10, y: 20, w: 200, h: 100, text: 'API',
  });
}, 60_000);

it('marks evaluator credentials and board data as non-cacheable', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  expect(response.headers.get('cache-control')).toBe('no-store');
  const session = await response.json<{ board_id: string; viewer_token: string }>();
  const list = await exports.default.fetch(`http://mirro.test/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.viewer_token}` },
  });
  expect(list.headers.get('cache-control')).toBe('no-store');
});

it('lets an editor update an existing object', async () => {
  const sessionResponse = await exports.default.fetch('http://mirro.test/api/eval/session', {
    method: 'POST',
  });
  const session = await sessionResponse.json<{
    board_id: string;
    owner_token: string;
    editor_token: string;
    viewer_token: string;
  }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const create = await exports.default.fetch(endpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.owner_token}` },
    body: JSON.stringify({ type: 'sticky', x: 10, y: 20, w: 200, h: 100, text: 'Before' }),
  });
  const { id } = await create.json<{ id: string }>();
  const patch = await exports.default.fetch(`${endpoint}/${id}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${session.editor_token}` },
    body: JSON.stringify({ x: 50, text: 'After' }),
  });
  expect(patch.ok).toBe(true);

  const list = await exports.default.fetch(endpoint, {
    headers: { authorization: `Bearer ${session.viewer_token}` },
  });
  expect(await list.json()).toEqual({
    objects: [{ id, type: 'sticky', x: 50, y: 20, w: 200, h: 100, text: 'After' }],
  });
});

it('merges disjoint browser text edits against their shared base', { timeout: 30_000 }, async () => {
  const session = await (await exports.default.fetch(
    'http://mirro.test/api/eval/session', { method: 'POST' },
  )).json<{ board_id: string; editor_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  const created = await exports.default.fetch(endpoint, {
    method: 'POST', headers,
    body: JSON.stringify({ type: 'text', x: 0, y: 0, w: 200, h: 100, text: 'hello world' }),
  });
  const { id } = await created.json<{ id: string }>();
  const first = await exports.default.fetch(`${endpoint}/${id}`, {
    method: 'PATCH', headers,
    body: JSON.stringify({ text: 'hello brave world', text_base: 'hello world' }),
  });
  expect(first.ok).toBe(true);
  const second = await exports.default.fetch(`${endpoint}/${id}`, {
    method: 'PATCH', headers,
    body: JSON.stringify({ text: 'hello world!', text_base: 'hello world' }),
  });
  expect(second.ok).toBe(true);
  const list = await exports.default.fetch(endpoint, { headers });
  const result = await list.json<{ objects: { text: string }[] }>();
  expect(result.objects[0].text).toBe('hello brave world!');
});

it('rejects an overlapping browser text edit without changing the text', { timeout: 30_000 }, async () => {
  const session = await (await exports.default.fetch(
    'http://mirro.test/api/eval/session', { method: 'POST' },
  )).json<{ board_id: string; editor_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  const created = await exports.default.fetch(endpoint, {
    method: 'POST', headers,
    body: JSON.stringify({ type: 'text', x: 0, y: 0, w: 200, h: 100, text: 'hello world' }),
  });
  const { id } = await created.json<{ id: string }>();
  const first = await exports.default.fetch(`${endpoint}/${id}`, {
    method: 'PATCH', headers,
    body: JSON.stringify({ text: 'hello there', text_base: 'hello world' }),
  });
  expect(first.ok).toBe(true);
  const conflict = await exports.default.fetch(`${endpoint}/${id}`, {
    method: 'PATCH', headers,
    body: JSON.stringify({ text: 'hello team', text_base: 'hello world' }),
  });
  expect(conflict.status).toBe(409);
  expect(await conflict.text()).toBe('Conflicting text edit');
  const list = await exports.default.fetch(endpoint, { headers });
  const result = await list.json<{ objects: { text: string }[] }>();
  expect(result.objects[0].text).toBe('hello there');
});

it('keeps emoji code points intact when computing collaborative text edits', { timeout: 30_000 }, async () => {
  const session = await (await exports.default.fetch(
    'http://mirro.test/api/eval/session', { method: 'POST' },
  )).json<{ board_id: string; editor_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  const created = await exports.default.fetch(endpoint, {
    method: 'POST', headers,
    body: JSON.stringify({ type: 'text', x: 0, y: 0, w: 200, h: 100, text: '😀!' }),
  });
  const { id } = await created.json<{ id: string }>();
  const changed = await exports.default.fetch(`${endpoint}/${id}`, {
    method: 'PATCH', headers,
    body: JSON.stringify({ text: '😃!', text_base: '😀!' }),
  });
  expect(changed.ok).toBe(true);
  const list = await exports.default.fetch(endpoint, { headers });
  const result = await list.json<{ objects: { text: string }[] }>();
  expect(result.objects[0].text).toBe('😃!');
  expect(changed.status).toBe(200);
  expect(await changed.json<{ text: string }>()).toEqual({ id, text: '😃!' });
});

it('replays an authorized partial edit once without overwriting a remote field', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{
    board_id: string;
    owner_token: string;
    editor_token: string;
    viewer_token: string;
  }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const create = await exports.default.fetch(endpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.owner_token}` },
    body: JSON.stringify({ type: 'sticky', x: 10, y: 20, w: 200, h: 100, text: 'Before' }),
  });
  const { id } = await create.json<{ id: string }>();
  const remote = await exports.default.fetch(`${endpoint}/${id}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${session.owner_token}` },
    body: JSON.stringify({ text: 'Changed while offline' }),
  });
  expect(remote.ok).toBe(true);

  const intent = crypto.randomUUID();
  const offlineEdit = {
    method: 'PATCH',
    headers: {
      authorization: `Bearer ${session.editor_token}`,
      'idempotency-key': intent,
      'x-mirro-recover': 'true',
    },
    body: JSON.stringify({ x: 75, w: 300 }),
  };
  expect((await exports.default.fetch(`${endpoint}/${id}`, offlineEdit)).ok).toBe(true);
  expect((await exports.default.fetch(`${endpoint}/${id}`, offlineEdit)).ok).toBe(true);

  const forbidden = await exports.default.fetch(`${endpoint}/${id}`, {
    ...offlineEdit,
    headers: { ...offlineEdit.headers, authorization: `Bearer ${session.viewer_token}` },
  });
  expect(forbidden.status).toBe(403);

  const list = await exports.default.fetch(endpoint, {
    headers: { authorization: `Bearer ${session.viewer_token}` },
  });
  expect(await list.json()).toEqual({
    objects: [{ id, type: 'sticky', x: 75, y: 20, w: 300, h: 100, text: 'Changed while offline' }],
  });
});

it('preserves an offline width edit when the server patches only text', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  const create = await exports.default.fetch(`${endpoint}/objects`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 200, h: 100, text: 'Before' }),
  });
  const { id } = await create.json<{ id: string }>();
  const connection = await exports.default.fetch(`${endpoint}/sync`, {
    headers: { ...headers, upgrade: 'websocket' },
  });
  const socket = connection.webSocket;
  if (!socket) throw new Error('Missing WebSocket');
  socket.binaryType = 'arraybuffer';
  const message = () => new Promise<ArrayBuffer>((resolve) => {
    socket.addEventListener('message', (event) => resolve(event.data), { once: true });
  });
  const snapshot = message();
  socket.accept();
  const state = new Uint8Array(await snapshot);
  const offline = new Y.Doc();
  const observer = new Y.Doc();
  Y.applyUpdate(offline, state);
  Y.applyUpdate(observer, state);
  offline.getMap<Y.Map<unknown>>('objects').get(id)?.set('w', 500);
  const observed = observer.getMap<Y.Map<unknown>>('objects').get(id);
  if (!observed) throw new Error('Missing board object');
  const touched = new Set<string>();
  observed.observe((event) => event.keysChanged.forEach((key) => touched.add(key)));

  const delta = message();
  const patch = await exports.default.fetch(`${endpoint}/objects/${id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ text: 'After' }),
  });
  expect(patch.ok).toBe(true);
  const update = new Uint8Array(await delta);
  Y.applyUpdate(observer, update);
  expect(touched.has('w')).toBe(false);
  Y.applyUpdate(offline, update);
  expect(offline.getMap<Y.Map<unknown>>('objects').get(id)?.get('w')).toBe(500);
  socket.close();
  offline.destroy();
  observer.destroy();
});

it('retains objects created concurrently by an owner and an editor', async () => {
  const sessionResponse = await exports.default.fetch('http://mirro.test/api/eval/session', {
    method: 'POST',
  });
  const session = await sessionResponse.json<{
    board_id: string;
    owner_token: string;
    editor_token: string;
  }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const responses = await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      exports.default.fetch(endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${index % 2 ? session.editor_token : session.owner_token}`,
        },
        body: JSON.stringify({
          type: 'sticky', x: index, y: 0, w: 200, h: 100, text: `Note ${index}`,
        }),
      }),
    ),
  );
  expect(responses.every((response) => response.ok)).toBe(true);

  const list = await exports.default.fetch(endpoint, {
    headers: { authorization: `Bearer ${session.owner_token}` },
  });
  const result = await list.json<{ objects: { text: string }[] }>();
  expect(result.objects.map((object) => object.text).sort()).toEqual(
    Array.from({ length: 20 }, (_, index) => `Note ${index}`).sort(),
  );
});

it('safely retries a create intent without duplicating or overwriting objects', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; owner_token: string; editor_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const intent = crypto.randomUUID();
  const object = { type: 'sticky', x: 0, y: 0, w: 200, h: 100, text: 'Once' };
  const create = (token: string, value = object) => exports.default.fetch(endpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': intent },
    body: JSON.stringify(value),
  });
  const responses = await Promise.all(Array.from({ length: 10 }, () => create(session.editor_token)));
  expect(responses.every((item) => item.ok)).toBe(true);
  const ids = await Promise.all(responses.map(async (item) => (await item.json<{ id: string }>()).id));
  expect(new Set(ids).size).toBe(1);
  const patch = await exports.default.fetch(`${endpoint}/${ids[0]}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${session.owner_token}` },
    body: JSON.stringify({ text: 'Changed later' }),
  });
  expect(patch.ok).toBe(true);
  await patch.json();
  await evictDurableObject(env.BOARDS.get(env.BOARDS.idFromString(session.board_id)));
  const replay = await create(session.editor_token);
  expect(await replay.json()).toEqual({ id: ids[0] });
  expect((await create(session.owner_token)).status).toBe(409);
  expect((await create(session.editor_token, { ...object, text: 'Different' })).status).toBe(409);
  const list = await exports.default.fetch(endpoint, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  expect(await list.json()).toMatchObject({ objects: [{ id: ids[0], text: 'Changed later' }] });
});

it('rejects unauthorized writes and tokens from another board', async () => {
  const first = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await first.json<{
    board_id: string;
    owner_token: string;
    commenter_token: string;
    viewer_token: string;
  }>();
  const second = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const other = await second.json<{ owner_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const create = (token?: string) => exports.default.fetch(endpoint, {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 200, h: 100, text: 'Private' }),
  });
  expect((await create(session.commenter_token)).status).toBe(403);
  expect((await create(session.viewer_token)).status).toBe(403);
  expect((await create(other.owner_token)).status).toBe(401);
  expect((await create()).status).toBe(401);
  const list = await exports.default.fetch(endpoint, {
    headers: { authorization: `Bearer ${session.owner_token}` },
  });
  expect(await list.json()).toEqual({ objects: [] });
});

it('rejects malformed or invalid objects without changing the board', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  for (const body of [
    '{',
    JSON.stringify({ type: 'unknown', x: 0, y: 0, w: 200, h: 100, text: 'Invalid' }),
    JSON.stringify({ type: 'sticky', x: 0, y: 0, w: -1, h: 100, text: 'Invalid' }),
  ]) {
    const create = await exports.default.fetch(endpoint, { method: 'POST', headers, body });
    expect(create.status).toBe(400);
  }
  const list = await exports.default.fetch(endpoint, { headers });
  expect(await list.json()).toEqual({ objects: [] });
});

it('rejects oversized object creates and updates without changing the board', async () => {
  const sessionResponse = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await sessionResponse.json<{ board_id: string; editor_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  const object = { type: 'sticky', x: 0, y: 0, w: 200, h: 100, text: 'Original' };
  const oversized = 'é'.repeat(131_072);
  const rejectedCreate = await exports.default.fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ ...object, text: oversized }),
  });
  expect(rejectedCreate.status).toBe(413);
  const created = await exports.default.fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify(object),
  });
  const { id } = await created.json<{ id: string }>();
  const rejectedUpdate = await exports.default.fetch(`${endpoint}/${id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ text: oversized }),
  });
  expect(rejectedUpdate.status).toBe(413);
  const list = await exports.default.fetch(endpoint, { headers });
  expect(await list.json()).toEqual({ objects: [{ id, ...object }] });
});

it('accepts a 256 KiB streamed object request and rejects one byte more', async () => {
  const sessionResponse = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await sessionResponse.json<{ board_id: string; editor_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  const object = { type: 'sticky', x: 0, y: 0, w: 200, h: 100, text: '😀' };
  const encoder = new TextEncoder();
  const filler = 262_144 - encoder.encode(JSON.stringify(object)).byteLength;
  const payload = encoder.encode(JSON.stringify({ ...object, text: 'a'.repeat(filler) + object.text }));
  const stream = (bytes: Uint8Array) => new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.subarray(0, bytes.length - 5));
      controller.enqueue(bytes.subarray(bytes.length - 5));
      controller.close();
    },
  });
  const accepted = await exports.default.fetch(endpoint, { method: 'POST', headers, body: stream(payload) });
  expect(accepted.status).toBe(200);
  const { id } = await accepted.json<{ id: string }>();
  const list = await exports.default.fetch(endpoint, { headers });
  const result = await list.json<{ objects: { id: string; text: string }[] }>();
  expect(result.objects).toEqual([{ id, ...object, text: 'a'.repeat(filler) + object.text }]);
  const larger = encoder.encode(JSON.stringify({ ...object, text: 'a'.repeat(filler + 1) + object.text }));
  const rejected = await exports.default.fetch(endpoint, { method: 'POST', headers, body: stream(larger) });
  expect(rejected.status).toBe(413);
});

it('preserves a full board and accepts idempotent retries when new changes exceed capacity', async () => {
  const sessionResponse = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await sessionResponse.json<{ board_id: string; editor_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  const object = { type: 'sticky', x: 0, y: 0, w: 200, h: 100, text: 'x'.repeat(260_000) };
  const key = crypto.randomUUID();
  const first = await exports.default.fetch(endpoint, {
    method: 'POST', headers: { ...headers, 'idempotency-key': key }, body: JSON.stringify(object),
  });
  expect(first.status).toBe(200);
  const { id } = await first.json<{ id: string }>();
  const root = `http://mirro.test/api/boards/${session.board_id}`;
  const version = await exports.default.fetch(`${root}/versions`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'Large text' }),
  });
  const saved = await version.json<{ id: string }>();
  const shrink = await exports.default.fetch(`${endpoint}/${id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ text: 'Original' }),
  });
  expect(shrink.status).toBe(200);
  await shrink.body?.cancel();
  const large = JSON.stringify(object);
  for (let i = 0; i < 28; i++) {
    const response = await exports.default.fetch(endpoint, { method: 'POST', headers, body: large });
    expect(response.status).toBe(200);
    await response.body?.cancel();
  }
  const connection = await exports.default.fetch(`${root}/sync`, { headers: { ...headers, upgrade: 'websocket' } });
  const socket = connection.webSocket;
  if (!socket) throw new Error('Missing WebSocket');
  socket.binaryType = 'arraybuffer';
  const message = () => new Promise<ArrayBuffer>((resolve) => {
    socket.addEventListener('message', (event) => resolve(event.data), { once: true });
  });
  const initial = message();
  socket.accept();
  const doc = new Y.Doc();
  Y.applyUpdate(doc, new Uint8Array(await initial));
  const next = message();
  const rejectedKey = crypto.randomUUID();
  const rejected = await exports.default.fetch(endpoint, {
    method: 'POST', headers: { ...headers, 'idempotency-key': rejectedKey }, body: large,
  });
  expect(rejected.status).toBe(507);
  expect(await rejected.text()).toBe('Board state exceeds 7 MiB');
  const rejectedPatch = await exports.default.fetch(`${endpoint}/${id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ text: 'x'.repeat(260_000) }),
  });
  expect(rejectedPatch.status).toBe(507);
  await rejectedPatch.body?.cancel();
  const restore = await exports.default.fetch(`${root}/versions/${saved.id}/restore`, { method: 'POST', headers });
  expect(restore.status).toBe(507);
  await restore.body?.cancel();
  const retry = await exports.default.fetch(endpoint, {
    method: 'POST', headers: { ...headers, 'idempotency-key': key }, body: JSON.stringify(object),
  });
  expect(await retry.json()).toEqual({ id });
  const accepted = await exports.default.fetch(`${endpoint}/${id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ x: 1 }),
  });
  expect(accepted.status).toBe(200);
  await accepted.body?.cancel();
  Y.applyUpdate(doc, new Uint8Array(await next));
  const observed = doc.getMap<Y.Map<unknown>>('objects').get(id);
  expect(observed?.get('position')).toEqual({ x: 1, y: 0 });
  expect(observed?.get('text')?.toString()).toBe('Original');
  expect(doc.getMap('objects').size).toBe(29);
  socket.close();
  doc.destroy();
  const smallerRetry = await exports.default.fetch(endpoint, {
    method: 'POST', headers: { ...headers, 'idempotency-key': rejectedKey },
    body: JSON.stringify({ ...object, text: 'Smaller retry' }),
  });
  expect(smallerRetry.status).toBe(200);
  await smallerRetry.body?.cancel();
  await evictDurableObject(env.BOARDS.get(env.BOARDS.idFromString(session.board_id)));
  const list = await exports.default.fetch(endpoint, { headers });
  const result = await list.json<{ objects: { id: string; text: string }[] }>();
  expect(result.objects).toHaveLength(30);
  expect(result.objects.find((item) => item.id === id)?.text).toBe('Original');
  const history = await exports.default.fetch(`${root}/versions`, { headers });
  expect((await history.json<{ restores: unknown[] }>()).restores).toHaveLength(0);
}, 120_000);

it('accepts the exact state limit but rejects recovery that would exceed it', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string }>();
  const root = `http://mirro.test/api/boards/${session.board_id}`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  const version = await exports.default.fetch(`${root}/versions`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'Empty' }),
  });
  const saved = await version.json<{ id: string }>();
  const key = crypto.randomUUID();
  const input = { type: 'sticky', x: 0, y: 0, w: 200, h: 100, text: 'Recover me' };
  const create = (recover = false) => exports.default.fetch(`${root}/objects`, {
    method: 'POST',
    headers: { ...headers, 'idempotency-key': key, ...(recover ? { 'x-mirro-recover': 'true' } : {}) },
    body: JSON.stringify(input),
  });
  expect((await (await create()).json<{ id: string }>()).id).toBe(key);
  const restore = await exports.default.fetch(`${root}/versions/${saved.id}/restore`, { method: 'POST', headers });
  expect(restore.status).toBe(200);
  await restore.body?.cancel();
  const visible = await exports.default.fetch(`${root}/objects`, {
    method: 'POST', headers, body: JSON.stringify({ ...input, text: 'Visible' }),
  });
  const { id } = await visible.json<{ id: string }>();
  const connection = await exports.default.fetch(`${root}/sync`, { headers: { ...headers, upgrade: 'websocket' } });
  const socket = connection.webSocket;
  if (!socket) throw new Error('Missing WebSocket');
  socket.binaryType = 'arraybuffer';
  const initial = new Promise<ArrayBuffer>((resolve) => socket.addEventListener('message', (event) => resolve(event.data), { once: true }));
  socket.accept();
  const base = new Uint8Array(await initial);
  socket.close();

  const padded = (length: number) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, base);
    doc.clientID = 123;
    doc.getMap('fixture').set('padding', 'x'.repeat(length));
    const state = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    return state;
  };
  const sample = padded(7_000_000);
  const state = padded(7_000_000 + 7_340_032 - sample.byteLength);
  expect(state.byteLength).toBe(7_340_032);
  const board = env.BOARDS.get(env.BOARDS.idFromString(session.board_id));
  await runInDurableObject(board, async (_instance, context) => {
    await context.storage.put('document', state);
    const updates = await context.storage.list({ prefix: 'update:' });
    await context.storage.delete([...updates.keys()]);
  });
  await evictDurableObject(board);
  const unchanged = await exports.default.fetch(`${root}/objects/${id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ text: 'Visible' }),
  });
  expect(unchanged.status).toBe(200);
  await unchanged.body?.cancel();
  const rejected = await create(true);
  expect(rejected.status).toBe(507);
  await rejected.body?.cancel();
  expect((await (await create()).json<{ id: string }>()).id).toBe(key);
  await evictDurableObject(board);
  const list = await exports.default.fetch(`${root}/objects`, { headers });
  expect(await list.json()).toMatchObject({ objects: [{ id, text: 'Visible' }] });
  const history = await exports.default.fetch(`${root}/versions`, { headers });
  expect((await history.json<{ restores: unknown[] }>()).restores).toHaveLength(1);
  const over = padded(7_000_001 + 7_340_032 - sample.byteLength);
  expect(over.byteLength).toBe(7_340_033);
  await runInDurableObject(board, async (_instance, context) => {
    await context.storage.put('document', over);
    const updates = await context.storage.list({ prefix: 'update:' });
    await context.storage.delete([...updates.keys()]);
  });
  await evictDurableObject(board);
  const overLimit = await exports.default.fetch(`${root}/objects/${id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ text: 'Visible' }),
  });
  expect(overLimit.status).toBe(507);
  await overLimit.body?.cancel();
}, 120_000);

it('streams API-created objects to a connected viewer', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{
    board_id: string;
    editor_token: string;
    viewer_token: string;
  }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}`;
  const connection = await exports.default.fetch(`${endpoint}/sync`, {
    headers: { upgrade: 'websocket', authorization: `Bearer ${session.viewer_token}` },
  });
  expect(connection.status).toBe(101);
  const socket = connection.webSocket;
  if (!socket) throw new Error('Missing WebSocket');
  socket.binaryType = 'arraybuffer';
  const message = () => new Promise<ArrayBuffer>((resolve) => {
    socket.addEventListener('message', (event) => resolve(event.data), { once: true });
  });
  const initial = message();
  socket.accept();
  const doc = new Y.Doc();
  Y.applyUpdate(doc, new Uint8Array(await initial));
  const next = message();
  const create = await exports.default.fetch(`${endpoint}/objects`, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.editor_token}` },
    body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 200, h: 100, text: 'Live' }),
  });
  expect(create.ok).toBe(true);
  Y.applyUpdate(doc, new Uint8Array(await next));
  expect(doc.getMap('objects').size).toBe(1);
  socket.close();
  doc.destroy();
});

it('preserves authenticated cursor presence across board hibernation', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string; viewer_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/sync`;
  const sockets = await Promise.all([session.editor_token, session.viewer_token].map(async (token) => {
    const connection = await exports.default.fetch(endpoint, {
      headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
    });
    const socket = connection.webSocket;
    if (!socket) throw new Error('Missing WebSocket');
    const initial = new Promise((resolve) => socket.addEventListener('message', resolve, { once: true }));
    socket.accept();
    await initial;
    return socket;
  }));
  const [editor, viewer] = sockets;
  const message = () => new Promise<string>((resolve) => {
    viewer.addEventListener('message', (event) => resolve(event.data), { once: true });
  });
  const first = message();
  editor.send(JSON.stringify({ type: 'cursor', x: 25, y: 30, name: 'forged' }));
  expect(JSON.parse(await first)).toMatchObject({ type: 'cursor', name: 'editor', x: 25, y: 30 });
  await evictDurableObject(env.BOARDS.get(env.BOARDS.idFromString(session.board_id)));
  const next = message();
  editor.send(JSON.stringify({ type: 'cursor', x: 40, y: 50 }));
  expect(JSON.parse(await next)).toMatchObject({ type: 'cursor', name: 'editor', x: 40, y: 50 });
  editor.close();
  viewer.close();
});

it('rejects client-sent binary document updates', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; viewer_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}`;
  const connection = await exports.default.fetch(`${endpoint}/sync`, {
    headers: { upgrade: 'websocket', authorization: `Bearer ${session.viewer_token}` },
  });
  const socket = connection.webSocket;
  if (!socket) throw new Error('Missing WebSocket');
  const initial = new Promise((resolve) => socket.addEventListener('message', resolve, { once: true }));
  const closed = new Promise<number>((resolve) => socket.addEventListener('close', (event) => resolve(event.code), { once: true }));
  socket.accept();
  await initial;
  socket.send(new Uint8Array([0, 0]));
  expect(await closed).toBe(1008);
  const list = await exports.default.fetch(`${endpoint}/objects`, {
    headers: { authorization: `Bearer ${session.viewer_token}` },
  });
  expect(await list.json()).toEqual({ objects: [] });
});

it('disconnects a viewer when an update cannot be sent, while preserving the edit', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string; viewer_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}`;
  const connection = await exports.default.fetch(`${endpoint}/sync`, {
    headers: { upgrade: 'websocket', authorization: `Bearer ${session.viewer_token}` },
  });
  const socket = connection.webSocket;
  if (!socket) throw new Error('Missing WebSocket');
  socket.accept();
  const closed = new Promise<number>((resolve) => {
    socket.addEventListener('close', (event) => resolve(event.code), { once: true });
  });
  const board = env.BOARDS.get(env.BOARDS.idFromString(session.board_id));
  await runInDurableObject(board, (_instance, state) => {
    const [server] = state.getWebSockets();
    server.send = () => { throw new Error('Injected send failure'); };
  });
  const create = await exports.default.fetch(`${endpoint}/objects`, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.editor_token}` },
    body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 200, h: 100, text: 'Saved' }),
  });
  expect(create.ok).toBe(true);
  expect(await closed).toBe(1011);
  const list = await exports.default.fetch(`${endpoint}/objects`, {
    headers: { authorization: `Bearer ${session.viewer_token}` },
  });
  expect(await list.json()).toMatchObject({ objects: [{ text: 'Saved' }] });
});

it('allows an evaluator to open the board using a protected browser session', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; viewer_token: string }>();
  const bootstrap = await exports.default.fetch('http://mirro.test/api/eval/bootstrap', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${session.viewer_token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ board_id: session.board_id }),
  });
  expect(bootstrap.ok).toBe(true);
  const cookie = bootstrap.headers.get('set-cookie');
  expect(cookie).toContain('HttpOnly');
  expect(cookie).toContain('SameSite=Strict');
  if (!cookie) throw new Error('Missing browser session cookie');
  const list = await exports.default.fetch(
    `http://mirro.test/api/boards/${session.board_id}/objects`,
    { headers: { cookie: cookie.split(';')[0] } },
  );
  expect(list.ok).toBe(true);
  expect(await list.json()).toEqual({ objects: [] });
});

it('rejects a pending edit if the browser switched to another identity', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string; owner_token: string }>();
  const bootstrap = await exports.default.fetch('http://mirro.test/api/eval/bootstrap', {
    method: 'POST',
    headers: { authorization: `Bearer ${session.editor_token}` },
    body: JSON.stringify({ board_id: session.board_id }),
  });
  const editor = await bootstrap.json<{ user_id: string }>();
  expect(typeof editor.user_id).toBe('string');
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const create = await exports.default.fetch(endpoint, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${session.owner_token}`,
      'x-mirro-identity': editor.user_id,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 200, h: 100, text: 'Wrong user' }),
  });
  expect(create.status).toBe(403);
  const list = await exports.default.fetch(endpoint, {
    headers: { authorization: `Bearer ${session.owner_token}` },
  });
  expect(await list.json()).toEqual({ objects: [] });
});

it('rejects unknown board IDs without an internal error', async () => {
  const response = await exports.default.fetch(
    `http://mirro.test/api/boards/${'0'.repeat(64)}/objects`,
    { headers: { authorization: 'Bearer invalid' } },
  );
  expect(response.status).toBe(404);
});

it('keeps test-session creation disabled unless explicitly enabled', async () => {
  const response = await worker.fetch(
    new Request('http://mirro.test/api/eval/session', { method: 'POST' }),
    { ...env, EVAL_ENABLED: 'false' },
  );
  expect(response.status).toBe(404);
});

it('limits session creation separately for each visitor', async () => {
  const counts = new Map<string, number>();
  const limiter = {
    async limit({ key }: { key: string }) {
      const count = counts.get(key) ?? 0;
      counts.set(key, count + 1);
      return { success: count === 0 };
    },
  };
  const create = (ip?: string) => worker.fetch(
    new Request('http://mirro.test/api/eval/session', {
      method: 'POST', headers: ip ? { 'cf-connecting-ip': ip } : {},
    }),
    { ...env, EVAL_ENABLED: 'true', EVAL_SESSION_RATE_LIMITER: limiter },
  );
  expect((await create('192.0.2.1')).status).toBe(200);
  const limited = await create('192.0.2.1');
  expect(limited.status).toBe(429);
  expect(limited.headers.get('retry-after')).toBe('60');
  expect((await create('192.0.2.2')).status).toBe(200);
  expect((await create()).status).toBe(200);
  expect((await create()).status).toBe(429);
});

it('caps new evaluator sessions globally across clients and Durable Object eviction', async () => {
  const legacyId = env.BOARDS.newUniqueId();
  const legacyResponse = await env.BOARDS.get(legacyId).fetch(
    'https://board.internal/session',
    { method: 'POST' },
  );
  const legacy = {
    board_id: legacyId.toString(),
    ...await legacyResponse.json<{ viewer_token: string }>(),
  };
  const quota = env.BOARDS.get(
    env.BOARDS.idFromName('mirro:evaluation-session-quota'),
  );

  const responses = await Promise.all(Array.from({ length: 50 }, (_, index) =>
    exports.default.fetch('http://mirro.test/api/eval/session', {
      method: 'POST',
      headers: { 'cf-connecting-ip': `192.0.2.${index + 1}` },
    })));
  expect(responses.map((response) => response.status)).toEqual(Array(50).fill(200));
  const firstNew = await responses[0].json<{ board_id: string; viewer_token: string }>();

  const rejected = await exports.default.fetch('http://mirro.test/api/eval/session', {
    method: 'POST', headers: { 'cf-connecting-ip': '192.0.2.51' },
  });
  expect(rejected.status).toBe(507);
  await evictDurableObject(quota);
  const afterEviction = await exports.default.fetch('http://mirro.test/api/eval/session', {
    method: 'POST', headers: { 'cf-connecting-ip': '192.0.2.52' },
  });
  expect(afterEviction.status).toBe(507);

  for (const session of [legacy, firstNew]) {
    const board = await exports.default.fetch(
      `http://mirro.test/api/boards/${session.board_id}/objects`,
      { headers: { authorization: `Bearer ${session.viewer_token}` } },
    );
    expect(board.status).toBe(200);
    expect(await board.json()).toEqual({ objects: [] });
  }
}, 60_000);

it('keeps a lifetime slot consumed when board initialization fails', async () => {
  const failedId = env.BOARDS.newUniqueId();
  const realBoards = env.BOARDS;
  let newBoards = 0;
  const boards = new Proxy(realBoards, {
    get(target, property, receiver) {
      if (property === 'newUniqueId') {
        return () => ++newBoards === 50 ? failedId : target.newUniqueId();
      }
      if (property === 'get') {
        return (id: DurableObjectId) => {
          const board = target.get(id);
          if (id.toString() !== failedId.toString()) return board;
          return new Proxy(board, {
            get(stub, stubProperty, stubReceiver) {
              if (stubProperty === 'fetch') {
                return (input: RequestInfo | URL, init?: RequestInit) => {
                  const request = new Request(input, init);
                  if (request.url === 'https://board.internal/session') {
                    return Promise.resolve(new Response('Initialization failed', { status: 500 }));
                  }
                  return stub.fetch(request);
                };
              }
              const value = Reflect.get(stub, stubProperty, stubReceiver);
              return typeof value === 'function' ? value.bind(stub) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const testEnv = {
    ...env,
    BOARDS: boards,
    EVAL_ENABLED: 'true',
    EVAL_SESSION_RATE_LIMITER: { async limit() { return { success: true }; } },
  };
  const create = () => worker.fetch(
    new Request('http://mirro.test/api/eval/session', { method: 'POST' }),
    testEnv,
  );

  const admitted = await Promise.all(Array.from({ length: 49 }, create));
  expect(admitted.every((response) => response.status === 200)).toBe(true);
  const failed = await create();
  expect(failed.status).toBe(500);
  const exhausted = await create();
  expect(exhausted.status).toBe(507);
}, 60_000);

it('fails closed when the evaluator lifetime limit is invalid', async () => {
  const create = (limit: string) => worker.fetch(
    new Request('http://mirro.test/api/eval/session', { method: 'POST' }),
    {
      ...env,
      EVAL_ENABLED: 'true',
      EVAL_SESSION_LIMIT: limit,
      EVAL_SESSION_RATE_LIMITER: { async limit() { return { success: true }; } },
    },
  );
  for (const limit of ['', '0', '-1', '1.5', '9007199254740992']) {
    const response = await create(limit);
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('retry-after')).toBe('60');
  }
});

it('does not expose the quota reservation path through the public Worker', async () => {
  const quota = env.BOARDS.get(
    env.BOARDS.idFromName('mirro:evaluation-session-quota'),
  );
  const response = await exports.default.fetch(
    'http://mirro.test/internal/evaluation-session-reserve',
    { method: 'POST' },
  );
  expect(response.status).toBe(404);
  await runInDurableObject(quota, async (_instance, state) => {
    expect(await state.storage.get('reservation-count')).toBeUndefined();
  });
});

it('preserves the per-visitor rate limit alongside the global lifetime cap', async () => {
  const remaining = 60_000 - (Date.now() % 60_000);
  if (remaining < 15_000) await new Promise((resolve) => setTimeout(resolve, remaining + 100));
  const responses = await Promise.all(Array.from({ length: 61 }, () =>
    exports.default.fetch('http://mirro.test/api/eval/session', {
      method: 'POST', headers: { 'cf-connecting-ip': '192.0.2.60' },
    })));
  expect(responses.filter((response) => response.status === 200)).toHaveLength(50);
  expect(responses.filter((response) => response.status === 507)).toHaveLength(10);
  expect(responses.filter((response) => response.status === 429)).toHaveLength(1);
}, 60_000);

it('counts a lifetime reservation when its initialization outcome is uncertain', async () => {
  const quota = env.BOARDS.get(
    env.BOARDS.idFromName('mirro:evaluation-session-quota'),
  );
  const initial = await Promise.all(Array.from({ length: 49 }, (_, index) =>
    exports.default.fetch('http://mirro.test/api/eval/session', {
      method: 'POST',
      headers: { 'cf-connecting-ip': `198.51.100.${index + 1}` },
    })));
  expect(initial.every((response) => response.status === 200)).toBe(true);

  await runInDurableObject(quota, (_instance, state) => {
    const storage = state.storage;
    const put = storage.put;
    const transaction = storage.transaction;
    const restore = () => {
      Object.defineProperty(storage, 'put', { configurable: true, value: put });
      Object.defineProperty(storage, 'transaction', { configurable: true, value: transaction });
    };
    Object.defineProperty(storage, 'put', {
      configurable: true,
      async value(...args: unknown[]) {
        restore();
        await (put as (...values: unknown[]) => Promise<void>).apply(storage, args);
        throw new Error('Injected quota response failure');
      },
    });
    Object.defineProperty(storage, 'transaction', {
      configurable: true,
      async value(...args: unknown[]) {
        restore();
        await (transaction as (...values: unknown[]) => Promise<unknown>).apply(storage, args);
        throw new Error('Injected quota response failure');
      },
    });
  });
  const uncertain = await exports.default.fetch('http://mirro.test/api/eval/session', {
    method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.50' },
  });
  expect(uncertain.status).toBe(503);
  const rejected = await exports.default.fetch('http://mirro.test/api/eval/session', {
    method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.51' },
  });
  expect(rejected.status).toBe(507);
}, 60_000);

it('fails closed when the evaluator lifetime quota authority is corrupt', async () => {
  const created = await exports.default.fetch(
    'http://mirro.test/api/eval/session',
    { method: 'POST' },
  );
  expect(created.status).toBe(200);
  const quota = env.BOARDS.get(
    env.BOARDS.idFromName('mirro:evaluation-session-quota'),
  );
  await runInDurableObject(quota, async (_instance, state) => {
    const values = await state.storage.list();
    expect(values.size).toBeGreaterThan(0);
    for (const key of values.keys()) await state.storage.put(key, null);
  });

  const unavailable = await exports.default.fetch(
    'http://mirro.test/api/eval/session',
    { method: 'POST' },
  );
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get('cache-control')).toBe('no-store');
});

it('fails closed when the session rate limiter is unavailable', async () => {
  const response = await worker.fetch(
    new Request('http://mirro.test/api/eval/session', { method: 'POST' }),
    {
      ...env,
      EVAL_ENABLED: 'true',
      EVAL_SESSION_RATE_LIMITER: { async limit() { throw new Error('Limiter unavailable'); } },
    },
  );
  expect(response.status).toBe(503);
  expect(response.headers.get('cache-control')).toBe('no-store');
});

it('disables previously issued evaluation credentials when evaluation is turned off', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const list = await worker.fetch(new Request(endpoint, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  }), { ...env, EVAL_ENABLED: 'false' });
  expect(list.status).toBe(404);
});

it('rejects cross-origin cookie-authenticated writes and WebSockets', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}`;
  const headers = { cookie: `mirro_eval=${session.editor_token}`, origin: 'https://other.example' };
  const create = await exports.default.fetch(`${endpoint}/objects`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 200, h: 100, text: 'Not allowed' }),
  });
  expect(create.status).toBe(403);
  const sync = await exports.default.fetch(`${endpoint}/sync`, {
    headers: { ...headers, upgrade: 'websocket' },
  });
  expect(sync.status).toBe(403);
  const list = await exports.default.fetch(`${endpoint}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  expect(await list.json()).toEqual({ objects: [] });
});

it('restores acknowledged objects and active viewer sync after hibernation', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string; viewer_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}`;
  const socketResponse = await exports.default.fetch(`${endpoint}/sync`, {
    headers: { upgrade: 'websocket', authorization: `Bearer ${session.viewer_token}` },
  });
  const socket = socketResponse.webSocket;
  if (!socket) throw new Error('Missing WebSocket');
  socket.binaryType = 'arraybuffer';
  const message = () => new Promise<ArrayBuffer>((resolve) => {
    socket.addEventListener('message', (event) => resolve(event.data), { once: true });
  });
  const initial = message();
  socket.accept();
  const doc = new Y.Doc();
  Y.applyUpdate(doc, new Uint8Array(await initial));

  const firstUpdate = message();
  const first = await exports.default.fetch(`${endpoint}/objects`, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.editor_token}` },
    body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 200, h: 100, text: 'Before sleep' }),
  });
  expect(first.ok).toBe(true);
  await first.json();
  Y.applyUpdate(doc, new Uint8Array(await firstUpdate));
  const board = env.BOARDS.get(env.BOARDS.idFromString(session.board_id));
  await evictDurableObject(board);

  const list = await exports.default.fetch(`${endpoint}/objects`, {
    headers: { authorization: `Bearer ${session.viewer_token}` },
  });
  expect(await list.json()).toMatchObject({ objects: [{ text: 'Before sleep' }] });
  const nextUpdate = message();
  const next = await exports.default.fetch(`${endpoint}/objects`, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.editor_token}` },
    body: JSON.stringify({ type: 'sticky', x: 20, y: 20, w: 200, h: 100, text: 'After wake' }),
  });
  expect(next.ok).toBe(true);
  await next.json();
  Y.applyUpdate(doc, new Uint8Array(await nextUpdate));
  expect(doc.getMap('objects').size).toBe(2);
  socket.close();
  doc.destroy();
});

it('retains all acknowledged edits across compaction and eviction', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  let versionId = '';
  for (let index = 0; index < 105; index++) {
    const create = await exports.default.fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ type: 'sticky', x: index, y: 0, w: 200, h: 100, text: `Note ${index}` }),
    });
    expect(create.ok).toBe(true);
    await create.json();
    if (index === 0) {
      const version = await exports.default.fetch(`http://mirro.test/api/boards/${session.board_id}/versions`, {
        method: 'POST', headers, body: JSON.stringify({ name: 'Before compaction' }),
      });
      expect(version.ok).toBe(true);
      versionId = (await version.json<{ id: string }>()).id;
    }
  }
  await evictDurableObject(env.BOARDS.get(env.BOARDS.idFromString(session.board_id)));
  const list = await exports.default.fetch(endpoint, { headers });
  const result = await list.json<{ objects: { text: string }[] }>();
  expect(result.objects.map((object) => object.text).sort()).toEqual(
    Array.from({ length: 105 }, (_, index) => `Note ${index}`).sort(),
  );
  const restore = await exports.default.fetch(
    `http://mirro.test/api/boards/${session.board_id}/versions/${versionId}/restore`,
    { method: 'POST', headers },
  );
  expect(restore.ok).toBe(true);
  await restore.json();
  await evictDurableObject(env.BOARDS.get(env.BOARDS.idFromString(session.board_id)));
  const restored = await exports.default.fetch(endpoint, { headers });
  expect((await restored.json<{ objects: { text: string }[] }>()).objects.map((item) => item.text)).toEqual(['Note 0']);
}, 15_000);

it('accepts a 256 KiB streamed version request and rejects one byte more', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string }>();
  const root = `http://mirro.test/api/boards/${session.board_id}`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  const encoder = new TextEncoder();
  const filler = 262_144 - encoder.encode(JSON.stringify({ name: '😀' })).byteLength;
  const name = 'a'.repeat(filler) + '😀';
  const stream = (text: string) => {
    const bytes = encoder.encode(JSON.stringify({ name: text }));
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, bytes.length - 5));
        controller.enqueue(bytes.subarray(bytes.length - 5));
        controller.close();
      },
    });
  };
  const accepted = await exports.default.fetch(`${root}/versions`, { method: 'POST', headers, body: stream(name) });
  expect(accepted.status).toBe(200);
  const { id } = await accepted.json<{ id: string }>();
  const rejected = await exports.default.fetch(`${root}/versions`, {
    method: 'POST', headers, body: stream('a' + name),
  });
  expect(rejected.status).toBe(413);
  expect(await rejected.text()).toBe('Version request exceeds 256 KiB');
  for (const body of ['{', JSON.stringify({ name: '  ' })]) {
    const invalid = await exports.default.fetch(`${root}/versions`, { method: 'POST', headers, body });
    expect(invalid.status).toBe(400);
    await invalid.body?.cancel();
  }
  await evictDurableObject(env.BOARDS.get(env.BOARDS.idFromString(session.board_id)));
  const history = await exports.default.fetch(`${root}/versions`, { headers });
  const value = await history.json<{ versions: { id: string; name: string }[] }>();
  expect(value.versions).toMatchObject([{ id, name }]);
  expect(value.versions).toHaveLength(1);
});

it('limits named versions without deleting existing history and frees capacity on deletion', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string }>();
  const root = `http://mirro.test/api/boards/${session.board_id}`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  const save = (name: string) => exports.default.fetch(`${root}/versions`, {
    method: 'POST', headers, body: JSON.stringify({ name }),
  });
  const results = await Promise.all(Array.from({ length: 12 }, (_, index) => save(`Version ${index}`)));
  expect(results.filter((result) => result.status === 200)).toHaveLength(10);
  expect(results.filter((result) => result.status === 507)).toHaveLength(2);
  const ids = await Promise.all(results.filter((result) => result.ok).map(async (result) =>
    (await result.json<{ id: string }>()).id));
  await Promise.all(results.filter((result) => !result.ok).map((result) => result.body?.cancel()));

  const board = env.BOARDS.get(env.BOARDS.idFromString(session.board_id));
  const legacyId = crypto.randomUUID();
  await runInDurableObject(board, async (_instance, context) => {
    const doc = new Y.Doc();
    await context.storage.put(`version:${legacyId}`, {
      id: legacyId, name: 'Existing extra version', created_at: 0, state: Y.encodeStateAsUpdate(doc),
    });
    doc.destroy();
  });
  const list = async () => {
    const history = await exports.default.fetch(`${root}/versions`, { headers });
    return history.json<{ versions: { id: string }[] }>();
  };
  const before = await list();
  expect(before.versions).toHaveLength(11);
  expect(before.versions.map((version) => version.id)).toEqual(expect.arrayContaining([...ids, legacyId]));
  const restored = await exports.default.fetch(`${root}/versions/${legacyId}/restore`, { method: 'POST', headers });
  expect(restored.status).toBe(200);
  await restored.body?.cancel();
  const remove = (id: string) => exports.default.fetch(`${root}/versions/${id}`, { method: 'DELETE', headers });
  const removedLegacy = await remove(legacyId);
  expect(removedLegacy.status).toBe(200);
  await removedLegacy.body?.cancel();
  const full = await save('Still full');
  expect(full.status).toBe(507);
  await full.body?.cancel();
  const removed = await remove(ids[0]);
  expect(removed.status).toBe(200);
  await removed.body?.cancel();
  const replacement = await save('Replacement');
  expect(replacement.status).toBe(200);
  await replacement.body?.cancel();
  await evictDurableObject(board);
  const after = await list();
  expect(after.versions).toHaveLength(10);
  expect(after.versions.map((version) => version.id)).toEqual(expect.arrayContaining(ids.slice(1)));
});

it('lists ten near-capacity versions', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string }>();
  const root = `http://mirro.test/api/boards/${session.board_id}`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  const board = env.BOARDS.get(env.BOARDS.idFromString(session.board_id));
  const doc = new Y.Doc();
  doc.getMap('fixture').set('padding', 'x'.repeat(7_000_000));
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  await runInDurableObject(board, async (_instance, context) => {
    await context.storage.put('document', state);
  });
  await evictDurableObject(board);
  for (let index = 0; index < 10; index++) {
    const saved = await exports.default.fetch(`${root}/versions`, {
      method: 'POST', headers, body: JSON.stringify({ name: `Large ${index}` }),
    });
    expect(saved.status).toBe(200);
    await saved.body?.cancel();
  }
  const history = await exports.default.fetch(`${root}/versions`, { headers });
  const value = await history.json<{ versions: { name: string }[] }>();
  expect(value.versions.map((version) => version.name).sort()).toEqual(
    Array.from({ length: 10 }, (_, index) => `Large ${index}`),
  );
}, 120_000);

it('restores a named version for all board readers and retains it after eviction', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{
    board_id: string; owner_token: string; editor_token: string; commenter_token: string; viewer_token: string;
  }>();
  const root = `http://mirro.test/api/boards/${session.board_id}`;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const create = (text: string) => exports.default.fetch(`${root}/objects`, {
    method: 'POST',
    headers: auth(session.editor_token),
    body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 200, h: 100, text }),
  });
  const original = await create('Original');
  const { id } = await original.json<{ id: string }>();
  const version = await exports.default.fetch(`${root}/versions`, {
    method: 'POST',
    headers: auth(session.owner_token),
    body: JSON.stringify({ name: 'Before changes' }),
  });
  expect(version.ok).toBe(true);
  const saved = await version.json<{ id: string }>();
  const patch = await exports.default.fetch(`${root}/objects/${id}`, {
    method: 'PATCH',
    headers: auth(session.editor_token),
    body: JSON.stringify({ text: 'Changed' }),
  });
  expect(patch.ok).toBe(true);
  await patch.json();
  const added = await create('Added later');
  expect(added.ok).toBe(true);
  await added.json();
  const denied = await exports.default.fetch(`${root}/versions/${saved.id}/restore`, {
    method: 'POST', headers: auth(session.viewer_token),
  });
  expect(denied.status).toBe(403);
  await denied.text();
  const commentDenied = await exports.default.fetch(`${root}/versions`, {
    method: 'POST', headers: auth(session.commenter_token), body: JSON.stringify({ name: 'Forbidden' }),
  });
  expect(commentDenied.status).toBe(403);
  await commentDenied.text();
  const restore = await exports.default.fetch(`${root}/versions/${saved.id}/restore`, {
    method: 'POST', headers: auth(session.editor_token),
  });
  expect(restore.ok).toBe(true);
  await restore.json();
  await evictDurableObject(env.BOARDS.get(env.BOARDS.idFromString(session.board_id)));
  const objects = await exports.default.fetch(`${root}/objects`, { headers: auth(session.viewer_token) });
  expect(await objects.json()).toMatchObject({ objects: [{ id, text: 'Original' }] });
  const list = await exports.default.fetch(`${root}/versions`, { headers: auth(session.viewer_token) });
  expect(await list.json()).toMatchObject({
    versions: [{ id: saved.id, name: 'Before changes' }],
    restores: [{ version_id: saved.id, actor_role: 'editor' }],
  });
  const deniedDelete = await exports.default.fetch(`${root}/versions/${saved.id}`, {
    method: 'DELETE', headers: auth(session.viewer_token),
  });
  expect(deniedDelete.status).toBe(403);
  const deleted = await exports.default.fetch(`${root}/versions/${saved.id}`, {
    method: 'DELETE', headers: auth(session.owner_token),
  });
  expect(deleted.ok).toBe(true);
  const missing = await exports.default.fetch(`${root}/versions/${saved.id}/restore`, {
    method: 'POST', headers: auth(session.editor_token),
  });
  expect(missing.status).toBe(404);
  const afterDelete = await exports.default.fetch(`${root}/versions`, { headers: auth(session.viewer_token) });
  expect(await afterDelete.json()).toMatchObject({
    versions: [],
    restores: [{ version_id: saved.id, actor_role: 'editor' }],
  });
});

it('replays an unacknowledged create after a restore without duplicating it', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; owner_token: string; editor_token: string }>();
  const root = `http://mirro.test/api/boards/${session.board_id}`;
  const version = await exports.default.fetch(`${root}/versions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.owner_token}` },
    body: JSON.stringify({ name: 'Empty board' }),
  });
  const saved = await version.json<{ id: string }>();
  const key = crypto.randomUUID();
  const create = (recover = false) => exports.default.fetch(`${root}/objects`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${session.editor_token}`, 'idempotency-key': key,
      ...(recover ? { 'x-mirro-recover': 'true' } : {}),
    },
    body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 200, h: 100, text: 'Offline creation' }),
  });
  expect((await create()).ok).toBe(true);
  const restore = await exports.default.fetch(`${root}/versions/${saved.id}/restore`, {
    method: 'POST', headers: { authorization: `Bearer ${session.owner_token}` },
  });
  expect(restore.ok).toBe(true);
  expect((await create()).ok).toBe(true);
  const before = await exports.default.fetch(`${root}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  expect(await before.json()).toEqual({ objects: [] });
  const replay = await create(true);
  expect(await replay.json()).toEqual({ id: key });
  const list = await exports.default.fetch(`${root}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  expect(await list.json()).toMatchObject({ objects: [{ id: key, text: 'Offline creation' }] });
});

it('acknowledges committed edit replay after restore and conflicts with unapplied offline edits', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; owner_token: string; editor_token: string }>();
  const root = `http://mirro.test/api/boards/${session.board_id}`;
  const owner = { authorization: `Bearer ${session.owner_token}` };
  const editor = { authorization: `Bearer ${session.editor_token}` };
  const version = await exports.default.fetch(`${root}/versions`, {
    method: 'POST',
    headers: owner,
    body: JSON.stringify({ name: 'Empty board' }),
  });
  const saved = await version.json<{ id: string }>();
  const create = await exports.default.fetch(`${root}/objects`, {
    method: 'POST',
    headers: owner,
    body: JSON.stringify({ type: 'sticky', x: 10, y: 20, w: 200, h: 100, text: 'Temporary' }),
  });
  const { id } = await create.json<{ id: string }>();
  const committedKey = crypto.randomUUID();
  const committedEdit = {
    method: 'PATCH',
    headers: {
      ...editor, 'idempotency-key': committedKey, 'x-mirro-recover': 'true',
    },
    body: JSON.stringify({ x: 50 }),
  };
  const pendingKey = crypto.randomUUID();
  const pendingEdit = {
    method: 'PATCH',
    headers: {
      ...editor, 'idempotency-key': pendingKey, 'x-mirro-recover': 'true',
    },
    body: JSON.stringify({ w: 320 }),
  };
  expect((await exports.default.fetch(`${root}/objects/${id}`, committedEdit)).ok).toBe(true);
  const restore = await exports.default.fetch(`${root}/versions/${saved.id}/restore`, {
    method: 'POST', headers: owner,
  });
  expect(restore.ok).toBe(true);

  const replay = await exports.default.fetch(`${root}/objects/${id}`, committedEdit);
  expect(await replay.json()).toEqual({ id });
  const pending = await exports.default.fetch(`${root}/objects/${id}`, pendingEdit);
  expect(pending.status).toBe(409);
  expect(await pending.json()).toEqual({
    code: 'edit_target_unavailable',
    message: 'The edit target was removed by a board restore.',
  });
  const list = await exports.default.fetch(`${root}/objects`, { headers: editor });
  expect(await list.json()).toEqual({ objects: [] });
});

it('does not expose an edit when durable storage fails', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  const connection = await exports.default.fetch(`${endpoint}/sync`, {
    headers: { ...headers, upgrade: 'websocket' },
  });
  const socket = connection.webSocket;
  if (!socket) throw new Error('Missing WebSocket');
  socket.binaryType = 'arraybuffer';
  const message = () => new Promise<ArrayBuffer>((resolve) => {
    socket.addEventListener('message', (event) => resolve(event.data), { once: true });
  });
  const initial = message();
  socket.accept();
  const doc = new Y.Doc();
  Y.applyUpdate(doc, new Uint8Array(await initial));

  const board = env.BOARDS.get(env.BOARDS.idFromString(session.board_id));
  await runInDurableObject(board, (_instance, state) => {
    const storage = state.storage;
    const put = storage.put;
    Object.defineProperty(storage, 'put', {
      configurable: true,
      value() {
        Object.defineProperty(storage, 'put', { configurable: true, value: put });
        throw new Error('Injected storage failure');
      },
    });
  });
  const create = (text: string) => exports.default.fetch(`${endpoint}/objects`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 200, h: 100, text }),
  });
  const next = message();
  await expect(create('Must not appear')).rejects.toThrow('Injected storage failure');
  const committed = await create('Committed');
  expect(committed.ok).toBe(true);
  Y.applyUpdate(doc, new Uint8Array(await next));
  const objects = [...doc.getMap<Y.Map<unknown>>('objects').values()];
  expect(objects).toHaveLength(1);
  expect(objects[0].get('text')?.toString()).toBe('Committed');
  socket.close();
  doc.destroy();
  await committed.json();
  await evictDurableObject(board);
  const list = await exports.default.fetch(`${endpoint}/objects`, { headers });
  expect(await list.json()).toMatchObject({ objects: [{ text: 'Committed' }] });
});

it('rolls back a failed compaction before accepting a retry', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string }>();
  const endpoint = `http://mirro.test/api/boards/${session.board_id}/objects`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  const create = (index: number) => exports.default.fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({ type: 'sticky', x: index, y: 0, w: 200, h: 100, text: `Note ${index}` }),
  });
  for (let index = 0; index < 99; index++) {
    const saved = await create(index);
    expect(saved.ok).toBe(true);
    await saved.json();
  }
  const board = env.BOARDS.get(env.BOARDS.idFromString(session.board_id));
  await failNextCompaction(board);
  await expect(create(99)).rejects.toThrow('Injected compaction failure');
  await evictDurableObject(board);
  const before = await exports.default.fetch(endpoint, { headers });
  expect((await before.json<{ objects: unknown[] }>()).objects).toHaveLength(99);

  const retry = await create(99);
  expect(retry.ok).toBe(true);
  await retry.json();
  await evictDurableObject(board);
  const after = await exports.default.fetch(endpoint, { headers });
  expect((await after.json<{ objects: unknown[] }>()).objects).toHaveLength(100);
}, 15_000);

it('commits a restore and its audit record together or neither', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' });
  const session = await response.json<{ board_id: string; editor_token: string }>();
  const root = `http://mirro.test/api/boards/${session.board_id}`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  let versionId = '';
  for (let index = 0; index < 99; index++) {
    const saved = await exports.default.fetch(`${root}/objects`, {
      method: 'POST', headers,
      body: JSON.stringify({ type: 'sticky', x: index, y: 0, w: 200, h: 100, text: `Note ${index}` }),
    });
    expect(saved.ok).toBe(true);
    await saved.json();
    if (index === 0) {
      const version = await exports.default.fetch(`${root}/versions`, {
        method: 'POST', headers, body: JSON.stringify({ name: 'Baseline' }),
      });
      versionId = (await version.json<{ id: string }>()).id;
    }
  }
  const board = env.BOARDS.get(env.BOARDS.idFromString(session.board_id));
  await failNextCompaction(board);
  const restore = () => exports.default.fetch(`${root}/versions/${versionId}/restore`, { method: 'POST', headers });
  await expect(restore()).rejects.toThrow('Injected compaction failure');
  await evictDurableObject(board);
  const before = await exports.default.fetch(`${root}/objects`, { headers });
  expect((await before.json<{ objects: unknown[] }>()).objects).toHaveLength(99);
  const beforeHistory = await exports.default.fetch(`${root}/versions`, { headers });
  expect((await beforeHistory.json<{ restores: unknown[] }>()).restores).toHaveLength(0);

  const retry = await restore();
  expect(retry.ok).toBe(true);
  await retry.json();
  await evictDurableObject(board);
  const after = await exports.default.fetch(`${root}/objects`, { headers });
  expect((await after.json<{ objects: { text: string }[] }>()).objects.map((item) => item.text)).toEqual(['Note 0']);
  const afterHistory = await exports.default.fetch(`${root}/versions`, { headers });
  expect((await afterHistory.json<{ restores: unknown[] }>()).restores).toHaveLength(1);
}, 15_000);
