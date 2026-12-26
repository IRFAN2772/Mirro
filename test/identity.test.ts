import { env, exports } from 'cloudflare:workers';
import { applyD1Migrations, runInDurableObject } from 'cloudflare:test';
import { beforeAll, expect, it } from 'vitest';
import migration from '../migrations/0001_identity.sql?raw';
import worker from '../src/worker';
import { encodeVoiceWav, maxVoiceBytes } from '../src/shared/voice';

beforeAll(async () => {
  await applyD1Migrations(env.DB, [{
    name: '0001_identity.sql',
    queries: migration.split(';').map((query) => query.trim()).filter(Boolean),
  }]);
});

async function signedIn(name: string) {
  const id = crypto.randomUUID();
  const token = crypto.randomUUID() + crypto.randomUUID();
  const hash = Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO users (id, github_id, github_login, display_name, avatar_url, created_at) VALUES (?, ?, ?, ?, NULL, ?)',
    ).bind(id, `${name}-${id}`, name, name, Date.now()),
    env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .bind(hash, id, Date.now() + 60_000),
  ]);
  return { id, cookie: `mirro_session=${token}` };
}

async function workspace(cookie: string, name = 'M1 workspace') {
  const response = await exports.default.fetch('http://mirro.test/api/workspaces', {
    method: 'POST',
    headers: { cookie, origin: 'http://mirro.test', 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  expect(response.status).toBe(201);
  return await response.json<{ id: string }>();
}

async function board(cookie: string, workspaceId: string, name = 'M1 board') {
  const response = await exports.default.fetch(
    `http://mirro.test/api/workspaces/${workspaceId}/boards`,
    {
      method: 'POST',
      headers: { cookie, origin: 'http://mirro.test', 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    },
  );
  expect(response.status).toBe(201);
  return await response.json<{ id: string }>();
}

async function invite(cookie: string, boardId: string, role: 'editor' | 'commenter' | 'viewer') {
  const response = await exports.default.fetch(
    `http://mirro.test/api/boards/${boardId}/invitations`,
    {
      method: 'POST',
      headers: { cookie, origin: 'http://mirro.test', 'content-type': 'application/json' },
      body: JSON.stringify({ role }),
    },
  );
  expect(response.status).toBe(201);
  return await response.json<{ id: string; token: string; role: string }>();
}

async function failNextAuthorityCheck(boardId: string) {
  const board = env.BOARDS.get(env.BOARDS.idFromString(boardId));
  await runInDurableObject(board, (_instance, state) => {
    const get = state.storage.get;
    Object.defineProperty(state.storage, 'get', {
      configurable: true,
      value() {
        Object.defineProperty(state.storage, 'get', { configurable: true, value: get });
        throw new Error('Injected board authority failure');
      },
    });
  });
}

it('transcribes bounded signed-in editor audio without writing to the board', async () => {
  const owner = await signedIn('voice-owner');
  const viewer = await signedIn('voice-viewer');
  const space = await workspace(owner.cookie);
  const current = await board(owner.cookie, space.id);
  const invitation = await invite(owner.cookie, current.id, 'viewer');
  const redeemed = await exports.default.fetch(`http://mirro.test/api/invitations/${invitation.token}`, {
    method: 'POST', headers: { cookie: viewer.cookie, origin: 'http://mirro.test' },
  });

  expect(redeemed.ok).toBe(true);
  const recording = encodeVoiceWav([new Float32Array([0.3, -0.3])]);
  let allowed = true;
  let quota = false;
  const calls: Array<{ model: string; audio: unknown }> = [];
  const rateKeys: string[] = [];
  const bindings = {
    ...env,
    EVAL_VOICE_ENABLED: 'false',
    VOICE_RATE_LIMITER: { limit: async ({ key }: { key: string }) => {
      rateKeys.push(key);
      return { success: allowed };
    } },
    AI: { run: async (model: string, inputs: Record<string, unknown>) => {
      calls.push({ model, audio: inputs.audio });
      if (quota) throw new Error('3036: Daily allowance exhausted');
      return { text: ' Architecture note ' };
    } },
  };
  const voice = (headers: Record<string, string>, body = recording, boardId = current.id, evalVoice = 'false') => worker.fetch(
    new Request(`http://mirro.test/api/boards/${boardId}/voice`, {
      method: 'POST', headers: { origin: 'http://mirro.test', 'content-type': 'audio/wav', ...headers }, body,
    }), { ...bindings, EVAL_VOICE_ENABLED: evalVoice },
  );
  const evaluation = await (await exports.default.fetch('http://mirro.test/api/eval/session', { method: 'POST' }))
    .json<{ board_id: string; owner_token: string; editor_token: string; commenter_token: string; viewer_token: string }>();
  expect((await voice({ authorization: `Bearer ${evaluation.owner_token}` }, recording, evaluation.board_id)).status).toBe(403);
  for (const token of [evaluation.commenter_token, evaluation.viewer_token]) {
    expect((await voice({ cookie: `mirro_eval=${token}` }, recording, evaluation.board_id, 'true')).status).toBe(403);
  }
  expect((await voice({ cookie: `mirro_eval=${evaluation.owner_token}`, origin: 'http://other.test' },
    recording, evaluation.board_id, 'true')).status).toBe(403);
  expect((await voice({ authorization: `Bearer ${evaluation.editor_token}` }, recording, current.id, 'true')).status).toBe(401);
  expect((await voice({ cookie: viewer.cookie })).status).toBe(403);
  expect((await voice({ cookie: owner.cookie, origin: 'http://other.test' })).status).toBe(403);
  expect((await voice({ cookie: owner.cookie }, new ArrayBuffer(maxVoiceBytes + 1))).status).toBe(413);
  expect((await voice({ cookie: owner.cookie }, new ArrayBuffer(48))).status).toBe(400);
  allowed = false;
  expect((await voice({ cookie: owner.cookie })).status).toBe(429);
  expect(calls).toHaveLength(0);
  allowed = true;
  const success = await voice({ cookie: owner.cookie });
  expect(success.status).toBe(200);
  expect(await success.json()).toEqual({ text: 'Architecture note' });
  expect(calls[0]).toEqual({
    model: '@cf/openai/whisper-large-v3-turbo',
    audio: 'UklGRigAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQQAAABmJprZ',
  });
  quota = true;
  const exhausted = await voice({ cookie: owner.cookie });
  expect(exhausted.status).toBe(429);
  expect(await exhausted.text()).toContain('Try again after 00:00 UTC');
  const objects = await exports.default.fetch(`http://mirro.test/api/boards/${current.id}/objects`, {
    headers: { cookie: owner.cookie },
  });
  expect(await objects.json()).toEqual({ objects: [] });
  expect(calls).toHaveLength(2);
  quota = false;
  for (const token of [evaluation.owner_token, evaluation.editor_token]) {
    const result = await voice({ cookie: `mirro_eval=${token}` }, recording, evaluation.board_id, 'true');
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ text: 'Architecture note' });
  }
  expect(rateKeys.slice(-2)).toEqual(['evaluation-voice', 'evaluation-voice']);
});

it('advertises evaluation access only when the server enables it', async () => {
  const status = () => new Request('http://mirro.test/api/eval/status');
  const enabled = await worker.fetch(status(), { ...env, EVAL_VOICE_ENABLED: 'true' });
  expect(enabled.status).toBe(204);
  expect(enabled.headers.get('x-mirro-eval-voice')).toBe('true');
  expect((await worker.fetch(status(), { ...env, EVAL_VOICE_ENABLED: 'false' })).headers.has('x-mirro-eval-voice')).toBe(false);
  expect((await worker.fetch(status(), { ...env, EVAL_ENABLED: 'false' })).status).toBe(404);
});

it('requires explicit OAuth configuration and does not expose credentials', async () => {
  const response = await exports.default.fetch('http://mirro.test/api/auth/github');
  expect(response.status).toBe(503);
  expect(await response.text()).toBe('GitHub sign-in is not configured');
  expect(response.headers.get('cache-control')).toBe('no-store');
});

it('creates authenticated workspaces and private boards', async () => {
  const owner = await signedIn('owner-private');
  const outsider = await signedIn('outsider-private');
  const createdWorkspace = await workspace(owner.cookie);
  const createdBoard = await board(owner.cookie, createdWorkspace.id);

  const ownerBoards = await exports.default.fetch(
    `http://mirro.test/api/workspaces/${createdWorkspace.id}/boards`,
    { headers: { cookie: owner.cookie } },
  );
  expect(await ownerBoards.json()).toEqual({
    boards: [{ ...createdBoard, workspace_id: createdWorkspace.id, name: 'M1 board', role: 'owner' }],
  });
  const denied = await exports.default.fetch(`http://mirro.test/api/boards/${createdBoard.id}`, {
    headers: { cookie: outsider.cookie },
  });
  expect(denied.status).toBe(403);
});

it('returns a retryable failure when board authority is unavailable', async () => {
  const owner = await signedIn('owner-authority');
  const createdWorkspace = await workspace(owner.cookie);
  const createdBoard = await board(owner.cookie, createdWorkspace.id);

  await failNextAuthorityCheck(createdBoard.id);
  const details = await exports.default.fetch(`http://mirro.test/api/boards/${createdBoard.id}`, {
    headers: { cookie: owner.cookie },
  });
  expect(details.status).toBe(503);
  expect(details.headers.get('retry-after')).toBe('60');

  await failNextAuthorityCheck(createdBoard.id);
  const discovery = await exports.default.fetch(
    `http://mirro.test/api/workspaces/${createdWorkspace.id}/boards`,
    { headers: { cookie: owner.cookie } },
  );
  expect(discovery.status).toBe(503);
  expect(await discovery.text()).toBe('Board authorization authority unavailable');
  expect(discovery.headers.get('cache-control')).toBe('no-store');
});

it('redeems role-specific invitations without exposing sibling boards or downgrading roles', async () => {
  const owner = await signedIn('owner-invite');
  const editor = await signedIn('editor-invite');
  const createdWorkspace = await workspace(owner.cookie);
  const shared = await board(owner.cookie, createdWorkspace.id, 'Shared');
  await board(owner.cookie, createdWorkspace.id, 'Private');
  const editorInvite = await invite(owner.cookie, shared.id, 'editor');

  const redeemed = await exports.default.fetch(
    `http://mirro.test/api/invitations/${editorInvite.token}`,
    { method: 'POST', headers: { cookie: editor.cookie, origin: 'http://mirro.test' } },
  );
  expect(redeemed.ok).toBe(true);
  expect(await redeemed.json()).toEqual({ role: 'editor' });

  const lower = await invite(owner.cookie, shared.id, 'viewer');
  const lowerResult = await exports.default.fetch(
    `http://mirro.test/api/invitations/${lower.token}`,
    { method: 'POST', headers: { cookie: editor.cookie, origin: 'http://mirro.test' } },
  );
  expect(await lowerResult.json()).toEqual({ role: 'editor' });

  const discovered = await exports.default.fetch(
    `http://mirro.test/api/workspaces/${createdWorkspace.id}/boards`,
    { headers: { cookie: editor.cookie } },
  );
  expect(await discovered.json()).toEqual({
    boards: [{ id: shared.id, workspace_id: createdWorkspace.id, name: 'Shared', role: 'editor' }],
  });
  const write = await exports.default.fetch(`http://mirro.test/api/boards/${shared.id}/objects`, {
    method: 'POST',
    headers: { cookie: editor.cookie, origin: 'http://mirro.test' },
    body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 100, h: 80, text: 'Allowed' }),
  });
  expect(write.ok).toBe(true);
  await write.body?.cancel();
});

it('lets only owners manage members and retains an owner', async () => {
  const owner = await signedIn('owner-members');
  const editor = await signedIn('editor-members');
  const createdWorkspace = await workspace(owner.cookie);
  const createdBoard = await board(owner.cookie, createdWorkspace.id);
  const editorInvite = await invite(owner.cookie, createdBoard.id, 'editor');
  await exports.default.fetch(`http://mirro.test/api/invitations/${editorInvite.token}`, {
    method: 'POST', headers: { cookie: editor.cookie, origin: 'http://mirro.test' },
  });

  const forbidden = await exports.default.fetch(
    `http://mirro.test/api/boards/${createdBoard.id}/members`,
    { headers: { cookie: editor.cookie } },
  );
  expect(forbidden.status).toBe(403);
  const removeOwner = await exports.default.fetch(
    `http://mirro.test/api/boards/${createdBoard.id}/members/${owner.id}`,
    { method: 'DELETE', headers: { cookie: owner.cookie, origin: 'http://mirro.test' } },
  );
  expect(removeOwner.status).toBe(409);
  expect(await removeOwner.text()).toBe('Board must retain at least one owner');

  const demote = await exports.default.fetch(
    `http://mirro.test/api/boards/${createdBoard.id}/members/${owner.id}`,
    {
      method: 'PUT',
      headers: { cookie: owner.cookie, origin: 'http://mirro.test', 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'viewer' }),
    },
  );
  expect(demote.status).toBe(409);

  const changeEditor = await exports.default.fetch(
    `http://mirro.test/api/boards/${createdBoard.id}/members/${editor.id}`,
    {
      method: 'PUT',
      headers: { cookie: owner.cookie, origin: 'http://mirro.test', 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'viewer' }),
    },
  );
  expect(changeEditor.ok).toBe(true);
  const blockedWrite = await exports.default.fetch(`http://mirro.test/api/boards/${createdBoard.id}/objects`, {
    method: 'POST',
    headers: { cookie: editor.cookie, origin: 'http://mirro.test' },
    body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 100, h: 80, text: 'Blocked' }),
  });
  expect(blockedWrite.status).toBe(403);
});

it('revokes future invitation redemption without removing existing access', async () => {
  const owner = await signedIn('owner-revoke');
  const first = await signedIn('first-redeemer');
  const second = await signedIn('second-redeemer');
  const createdWorkspace = await workspace(owner.cookie);
  const createdBoard = await board(owner.cookie, createdWorkspace.id);
  const createdInvite = await invite(owner.cookie, createdBoard.id, 'viewer');

  await exports.default.fetch(`http://mirro.test/api/invitations/${createdInvite.token}`, {
    method: 'POST', headers: { cookie: first.cookie, origin: 'http://mirro.test' },
  });
  const revoke = await exports.default.fetch(
    `http://mirro.test/api/boards/${createdBoard.id}/invitations/${createdInvite.id}`,
    { method: 'DELETE', headers: { cookie: owner.cookie, origin: 'http://mirro.test' } },
  );
  expect(revoke.status).toBe(204);
  const denied = await exports.default.fetch(
    `http://mirro.test/api/invitations/${createdInvite.token}`,
    { method: 'POST', headers: { cookie: second.cookie, origin: 'http://mirro.test' } },
  );
  expect(denied.status).toBe(404);
  const retained = await exports.default.fetch(`http://mirro.test/api/boards/${createdBoard.id}/objects`, {
    headers: { cookie: first.cookie },
  });
  expect(retained.ok).toBe(true);
});
