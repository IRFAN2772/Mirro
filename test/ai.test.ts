import { env } from 'cloudflare:workers';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import * as Y from 'yjs';
import worker, { processAiQueueMessage, type Env } from '../src/worker';
import {
  buildPrompt, buildSummaryMergePrompts, buildSummaryPrompts, maxAiInputBytes,
  maxAiOutputBytes, maxSummarySourceChunks, parseAiResult, parsePartialSummary,
} from '../src/worker/ai';

type Session = {
  board_id: string;
  owner_token: string;
  editor_token: string;
  viewer_token: string;
};

async function session(): Promise<Session> {
  const response = await worker.fetch(
    new Request('http://mirro.test/api/eval/session', { method: 'POST' }), env,
  );
  return response.json();
}

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

function aiEnvironment(providerOutput: unknown | ((inputs: Record<string, unknown>) => unknown)) {
  const messages: Array<{ board_id: string; job_id: string }> = [];
  const calls: Record<string, unknown>[] = [];
  const aiEnv: Env = {
    ...env,
    AI_MODEL: '@local/test-model',
    AI_QUEUE: {
      send: async (body: { board_id: string; job_id: string }) => { messages.push(body); },
    },
    AI: {
      run: async (_model, inputs) => {
        calls.push(inputs);
        return typeof providerOutput === 'function' ? providerOutput(inputs) : providerOutput;
      },
    },
  };
  return { aiEnv, messages, calls };
}

async function createVersion(session: Session, name: string): Promise<string> {
  const response = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${session.board_id}/versions`, {
      method: 'POST', headers: auth(session.owner_token), body: JSON.stringify({ name }),
    }),
    env,
  );
  expect(response.status).toBe(200);
  return (await response.json<{ id: string }>()).id;
}

async function restoreVersion(session: Session, id: string): Promise<void> {
  const response = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${session.board_id}/versions/${id}/restore`, {
      method: 'POST', headers: auth(session.owner_token),
    }),
    env,
  );
  expect(response.status).toBe(200);
}

async function createSticky(session: Session, text: string): Promise<string> {
  const response = await worker.fetch!(
    new Request(`http://mirro.test/api/boards/${session.board_id}/objects`, {
      method: 'POST', headers: auth(session.editor_token),
      body: JSON.stringify({ type: 'sticky', x: 10, y: 20, w: 180, h: 120, text }),
    }),
    env,
  );
  expect(response.status).toBe(200);
  return (await response.json<{ id: string }>()).id;
}

async function listObjects(session: Session) {
  const response = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${session.board_id}/objects`, {
      headers: auth(session.viewer_token),
    }),
    env,
  );
  expect(response.status).toBe(200);
  return response.json<{ objects: Array<{
    id: string; type: string; x: number; y: number; w: number; h: number; text: string;
    startId?: string; endId?: string; architectureKind?: string;
  }> }>();
}

async function startAi(session: Session, body: unknown, aiEnv: Env) {
  const response = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${session.board_id}/ai`, {
      method: 'POST',
      headers: { ...auth(session.editor_token), 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify(body),
    }),
    aiEnv,
  );
  expect(response.status).toBe(202);
  return response.json<{ id: string }>();
}

it('reports Workers AI daily quota exhaustion without making board changes', async () => {
  const current = await session();
  const { aiEnv, messages, calls } = aiEnvironment(() => {
    throw new Error('3036: Daily allowance exhausted');
  });
  const job = await startAi(current, { operation: 'diagram', prompt: 'An API', consent: true }, aiEnv);
  await processAiQueueMessage(aiEnv, messages[0]);
  const status = await worker.fetch(new Request(`http://mirro.test/api/boards/${current.board_id}/ai/${job.id}`, {
    headers: auth(current.editor_token),
  }), aiEnv);
  expect(await status.json()).toMatchObject({
    state: 'failed', failure: { code: 'provider_quota', message: expect.stringContaining('00:00 UTC') },
  });
  expect(await listObjects(current)).toEqual({ objects: [] });
  expect(calls).toHaveLength(1);
});

async function undoAi(session: Session, id: string, aiEnv: Env) {
  const response = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${session.board_id}/ai/${id}/undo`, {
      method: 'POST', headers: auth(session.editor_token),
    }),
    aiEnv,
  );
  expect(response.status).toBe(200);
  return response.json<{ status: string; skipped: string[] }>();
}

it('rejects AI initiation from a viewer before enqueueing', async () => {
  const current = await session();
  const { aiEnv, messages } = aiEnvironment({});
  const response = await worker.fetch!(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai`, {
      method: 'POST',
      headers: { ...auth(current.viewer_token), 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({ operation: 'summary', prompt: 'Summarize', consent: true }),
    }),
    aiEnv,
  );
  expect(response.status).toBe(403);
  expect(messages).toEqual([]);
});

it('returns a clear error when AI is not configured', async () => {
  const current = await session();
  const response = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai`, {
      method: 'POST',
      headers: { ...auth(current.editor_token), 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({ operation: 'summary', prompt: 'Summarize', consent: true }),
    }),
    { ...env, AI: undefined, AI_QUEUE: undefined, AI_MODEL: undefined },
  );
  expect(response.status).toBe(503);
});

it('re-enqueues a durably queued job when the first handoff is interrupted', async () => {
  const current = await session();
  const sticky = await createSticky(current, 'One');
  const id = crypto.randomUUID();
  const board = env.BOARDS.get(env.BOARDS.idFromString(current.board_id));
  const created = await board.fetch('https://board.internal/ai', {
    method: 'POST',
    headers: { ...auth(current.editor_token), 'idempotency-key': id },
    body: JSON.stringify({ operation: 'cluster', selected_ids: [sticky], consent: true }),
  });
  expect(created.status).toBe(202);

  const { aiEnv, messages } = aiEnvironment({
    themes: [{ label: 'Recovered', item_ids: [sticky] }],
  });
  const retried = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai`, {
      method: 'POST',
      headers: { ...auth(current.editor_token), 'idempotency-key': id },
      body: JSON.stringify({ operation: 'cluster', selected_ids: [sticky], consent: true }),
    }),
    aiEnv,
  );
  expect(retried.status).toBe(200);
  expect(messages).toEqual([{ board_id: current.board_id, job_id: id }]);

  await processAiQueueMessage(aiEnv, messages[0]);
  await processAiQueueMessage(aiEnv, messages[0]);
  const list = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/objects`, {
      headers: auth(current.viewer_token),
    }),
    aiEnv,
  );
  const labels = (await list.json<{ objects: Array<{ text: string }> }>()).objects
    .filter((object) => object.text === 'Recovered');
  expect(labels).toHaveLength(1);
});

it('arms an alarm before job persistence without replacing an earlier deadline', async () => {
  const current = await session();
  const sticky = await createSticky(current, 'One');
  const board = env.BOARDS.get(env.BOARDS.idFromString(current.board_id));
  const id = crypto.randomUUID();
  await runInDurableObject(board, async (instance, state) => {
    const earlier = Date.now() + 1_000;
    await state.storage.setAlarm(earlier);
    const storage = state.storage;
    const put = storage.put;
    Object.defineProperty(storage, 'put', {
      configurable: true,
      value(...args: Parameters<typeof put>) {
        if (args[0] === `ai-job:${id}`) throw new Error('Injected job persistence crash');
        return put.apply(storage, args);
      },
    });
    try {
      await expect(instance.fetch(new Request('https://board.internal/ai', {
        method: 'POST',
        headers: { ...auth(current.editor_token), 'idempotency-key': id },
        body: JSON.stringify({ operation: 'cluster', selected_ids: [sticky], consent: true }),
      }))).rejects.toThrow('Injected job persistence crash');
      expect(await state.storage.getAlarm()).toBe(earlier);
      expect(await state.storage.get(`ai-job:${id}`)).toBeUndefined();
    } finally {
      Object.defineProperty(storage, 'put', { configurable: true, value: put });
    }
  });
});

it('preserves an already-due alarm under continuous new AI traffic', async () => {
  const current = await session();
  const first = await createSticky(current, 'One');
  const second = await createSticky(current, 'Two');
  const board = env.BOARDS.get(env.BOARDS.idFromString(current.board_id));
  const due = Date.now() - 60_000;
  await runInDurableObject(board, async (instance, state) => {
    const storage = state.storage;
    const getAlarm = storage.getAlarm;
    const setAlarm = storage.setAlarm;
    let alarmReschedules = 0;
    Object.defineProperty(storage, 'getAlarm', {
      configurable: true, value: async () => due,
    });
    Object.defineProperty(storage, 'setAlarm', {
      configurable: true,
      value: async () => { alarmReschedules++; },
    });
    try {
      for (const selected of [first, second, first, second]) {
        const response = await instance.fetch(new Request('https://board.internal/ai', {
          method: 'POST',
          headers: { ...auth(current.editor_token), 'idempotency-key': crypto.randomUUID() },
          body: JSON.stringify({ operation: 'cluster', selected_ids: [selected], consent: true }),
        }));
        expect(response.status).toBe(202);
      }
      expect(alarmReschedules).toBe(0);
    } finally {
      Object.defineProperty(storage, 'getAlarm', { configurable: true, value: getAlarm });
      Object.defineProperty(storage, 'setAlarm', { configurable: true, value: setAlarm });
    }
  });
});

it('arms a replacement processing alarm before persisting the running transition', async () => {
  const current = await session();
  const sticky = await createSticky(current, 'One');
  const board = env.BOARDS.get(env.BOARDS.idFromString(current.board_id));
  const id = crypto.randomUUID();
  await board.fetch('https://board.internal/ai', {
    method: 'POST',
    headers: { ...auth(current.editor_token), 'idempotency-key': id },
    body: JSON.stringify({ operation: 'cluster', selected_ids: [sticky], consent: true }),
  });
  await runInDurableObject(board, async (instance, state) => {
    await state.storage.deleteAlarm();
    const storage = state.storage;
    const put = storage.put;
    Object.defineProperty(storage, 'put', {
      configurable: true,
      value(...args: Parameters<typeof put>) {
        if (args[0] === `ai-job:${id}`) throw new Error('Injected running transition crash');
        return put.apply(storage, args);
      },
    });
    try {
      await expect(instance.fetch(new Request(
        `https://board.internal/internal/ai/prepare/${id}`, { method: 'POST' },
      ))).rejects.toThrow('Injected running transition crash');
      expect(await state.storage.getAlarm()).not.toBeNull();
      const job = await state.storage.get<{ state: string }>(`ai-job:${id}`);
      expect(job?.state).toBe('queued');
    } finally {
      Object.defineProperty(storage, 'put', { configurable: true, value: put });
    }
  });
});

it('serializes an alarm snapshot with the overlapping consumer handoff', async () => {
  const current = await session();
  const sticky = await createSticky(current, 'One');
  const id = crypto.randomUUID();
  const board = env.BOARDS.get(env.BOARDS.idFromString(current.board_id));
  await board.fetch('https://board.internal/ai', {
    method: 'POST',
    headers: { ...auth(current.editor_token), 'idempotency-key': id },
    body: JSON.stringify({ operation: 'cluster', selected_ids: [sticky], consent: true }),
  });
  await runInDurableObject(board, async (instance, state) => {
    const stored = await state.storage.get<Record<string, unknown>>(`ai-job:${id}`);
    await state.storage.put(`ai-job:${id}`, { ...stored, next_delivery_at: 0 });
    const storage = state.storage;
    const list = storage.list;
    let releaseList!: () => void;
    let markListStarted!: () => void;
    const listStarted = new Promise<void>((resolve) => { markListStarted = resolve; });
    const listGate = new Promise<void>((resolve) => { releaseList = resolve; });
    let blocked = true;
    Object.defineProperty(storage, 'list', {
      configurable: true,
      async value(options: Parameters<typeof list>[0]) {
        const result = await list.call(storage, options);
        if (blocked && options?.prefix === 'ai-job:') {
          blocked = false;
          markListStarted();
          await listGate;
        }
        return result;
      },
    });
    try {
      const alarm = instance.alarm();
      await listStarted;
      let prepareFinished = false;
      const prepare = instance.fetch(new Request(
        `https://board.internal/internal/ai/prepare/${id}`, { method: 'POST' },
      )).then((response) => { prepareFinished = true; return response; });
      await Promise.resolve();
      await Promise.resolve();
      expect(prepareFinished).toBe(false);
      releaseList();
      await alarm;
      const response = await prepare;
      expect(response.status).toBe(200);
      const final = await state.storage.get<{ state: string }>(`ai-job:${id}`);
      expect(final?.state).toBe('running');
    } finally {
      Object.defineProperty(storage, 'list', { configurable: true, value: list });
      releaseList();
    }
  });
});

it('does not hold the board write lock while queue.send is blocked', async () => {
  const current = await session();
  const sticky = await createSticky(current, 'One');
  const id = crypto.randomUUID();
  const board = env.BOARDS.get(env.BOARDS.idFromString(current.board_id));
  await board.fetch('https://board.internal/ai', {
    method: 'POST',
    headers: { ...auth(current.editor_token), 'idempotency-key': id },
    body: JSON.stringify({ operation: 'cluster', selected_ids: [sticky], consent: true }),
  });
  await runInDurableObject(board, async (instance, state) => {
    const job = await state.storage.get<Record<string, unknown>>(`ai-job:${id}`);
    await state.storage.put(`ai-job:${id}`, { ...job, next_delivery_at: 0 });
    let releaseSend!: () => void;
    let sendStarted!: () => void;
    const started = new Promise<void>((resolve) => { sendStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseSend = resolve; });
    const runtime = instance as unknown as { env: Env };
    runtime.env.AI_QUEUE = {
      send: async () => { sendStarted(); await gate; },
    };
    const alarm = instance.alarm();
    await started;
    const patch = worker.fetch(
      new Request(`http://mirro.test/api/boards/${current.board_id}/objects/${sticky}`, {
        method: 'PATCH',
        headers: auth(current.editor_token),
        body: JSON.stringify({ text: 'Edited while queue blocked' }),
      }),
      env,
    );
    const completed = await Promise.race([
      patch.then(() => 'patched'),
      new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 250)),
    ]);
    expect(completed).toBe('patched');
    releaseSend();
    await alarm;
  });
});

it('expires lost queue delivery and processing attempts with visible bounded failures', async () => {
  for (const state of ['queued', 'running'] as const) {
    const current = await session();
    const sticky = await createSticky(current, 'One');
    const id = crypto.randomUUID();
    const board = env.BOARDS.get(env.BOARDS.idFromString(current.board_id));
    await board.fetch('https://board.internal/ai', {
      method: 'POST',
      headers: { ...auth(current.editor_token), 'idempotency-key': id },
      body: JSON.stringify({ operation: 'cluster', selected_ids: [sticky], consent: true }),
    });
    await runInDurableObject(board, async (instance, storageState) => {
      const key = `ai-job:${id}`;
      const job = await storageState.storage.get<Record<string, unknown>>(key);
      expect(job).toBeDefined();
      await storageState.storage.put(key, {
        ...job,
        state,
        next_delivery_at: 0,
        outbox_attempts: state === 'queued' ? 6 : 0,
        processing_attempts: state === 'running' ? 3 : 0,
      });
      await instance.alarm();
    });
    const status = await worker.fetch(
      new Request(`http://mirro.test/api/boards/${current.board_id}/ai/${id}`, {
        headers: auth(current.viewer_token),
      }),
      env,
    );
    expect(await status.json()).toMatchObject({
      state: 'failed',
      failure: { code: state === 'queued' ? 'queue_delivery_exhausted' : 'processing_exhausted' },
    });
  }
});

it('keeps a recovery alarm if terminal persistence fails for the only exhausted job', async () => {
  const current = await session();
  const sticky = await createSticky(current, 'One');
  const id = crypto.randomUUID();
  const board = env.BOARDS.get(env.BOARDS.idFromString(current.board_id));
  await board.fetch('https://board.internal/ai', {
    method: 'POST',
    headers: { ...auth(current.editor_token), 'idempotency-key': id },
    body: JSON.stringify({ operation: 'cluster', selected_ids: [sticky], consent: true }),
  });
  await runInDurableObject(board, async (instance, state) => {
    const key = `ai-job:${id}`;
    const job = await state.storage.get<Record<string, unknown>>(key);
    await state.storage.put(key, { ...job, next_delivery_at: 0, outbox_attempts: 6 });
    const storage = state.storage;
    const put = storage.put;
    Object.defineProperty(storage, 'put', {
      configurable: true,
      value(...args: Parameters<typeof put>) {
        if (args[0] === key) throw new Error('Injected terminal persistence failure');
        return put.apply(storage, args);
      },
    });
    try {
      await expect(instance.alarm()).rejects.toThrow('Injected terminal persistence failure');
      expect(await state.storage.getAlarm()).not.toBeNull();
      expect(await state.storage.get<{ state: string }>(key)).toMatchObject({ state: 'queued' });
    } finally {
      Object.defineProperty(storage, 'put', { configurable: true, value: put });
    }
  });
});

it('ignores a failure from a token whose processing lease expired into queued recovery', async () => {
  const current = await session();
  const sticky = await createSticky(current, 'One');
  const { aiEnv } = aiEnvironment({
    themes: [{ label: 'Recovered', item_ids: [sticky] }],
  });
  const id = crypto.randomUUID();
  const queued = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai`, {
      method: 'POST',
      headers: { ...auth(current.editor_token), 'idempotency-key': id },
      body: JSON.stringify({ operation: 'cluster', selected_ids: [sticky], consent: true }),
    }),
    aiEnv,
  );
  expect(queued.status).toBe(202);
  const board = env.BOARDS.get(env.BOARDS.idFromString(current.board_id));
  const prepared = await board.fetch(`https://board.internal/internal/ai/prepare/${id}`, { method: 'POST' });
  const first = await prepared.json<{ processing_token: string }>();
  await runInDurableObject(board, async (instance, state) => {
    const job = await state.storage.get<Record<string, unknown>>(`ai-job:${id}`);
    await state.storage.put(`ai-job:${id}`, {
      ...job, next_delivery_at: 0, processing_attempts: 1,
    });
    await instance.alarm();
  });
  const staleFailure = await board.fetch(`https://board.internal/internal/ai/fail/${id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'provider_error', message: 'late failure', processing_token: first.processing_token,
    }),
  });
  expect(staleFailure.status).toBe(204);
  const status = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai/${id}`, {
      headers: auth(current.viewer_token),
    }),
    aiEnv,
  );
  expect(await status.json()).toMatchObject({ state: 'queued' });
});

it('accepts only bounded, complete output for all three operations', () => {
  const selected = crypto.randomUUID();
  expect(parseAiResult('cluster', { themes: [{ label: 'Theme', item_ids: [selected] }] }, [selected]))
    .toEqual({ themes: [{ label: 'Theme', item_ids: [selected] }] });
  expect(parseAiResult('cluster', { themes: [] }, [selected])).toBeNull();
  expect(parseAiResult('diagram', {
    objects: [{ type: 'rect', x: 0, y: 0, w: 200, h: 100, text: 'Step' }],
  })).toEqual({ objects: [{ type: 'rect', x: 0, y: 0, w: 200, h: 100, text: 'Step' }] });
  expect(parseAiResult('diagram', {
    objects: [{ type: 'rect', x: 0, y: 0, w: -1, h: 100, text: 'Step' }],
  })).toBeNull();
  expect(parseAiResult('summary', { summary: 'All covered', action_items: ['Act'] }))
    .toEqual({ summary: 'All covered', action_items: ['Act'] });
});

it('bounds provider output by UTF-8 bytes and states the exact JSON contracts', () => {
  const summary = '😀'.repeat(4000);
  const below = JSON.stringify({ summary, action_items: Array.from({ length: 20 }, () => '😀'.repeat(100)) });
  expect(new TextEncoder().encode(below).byteLength).toBeLessThan(maxAiOutputBytes);
  expect(parseAiResult('summary', below)).not.toBeNull();
  const above = JSON.stringify({ summary, action_items: Array.from({ length: 20 }, () => '😀'.repeat(250)) });
  expect(new TextEncoder().encode(above).byteLength).toBeGreaterThan(maxAiOutputBytes);
  expect(parseAiResult('summary', above)).toBeNull();

  const objects = [] as Array<{ type: 'sticky'; x: number; y: number; w: number; h: number; text: string }>;
  expect(buildPrompt('cluster', objects, {
    operation: 'cluster', selected_ids: [crypto.randomUUID()], consent: true,
  })).toContain('{"themes":[{"label":"string","item_ids":["uuid"]}]}');
  expect(buildPrompt('diagram', objects, {
    operation: 'diagram', prompt: 'Flow', consent: true,
  })).toContain('{"nodes":[{');
  expect(buildPrompt('summary', objects, {
    operation: 'summary', prompt: 'Summary', consent: true,
  })).toContain('{"summary":"string","action_items":["string"]}');
});

it('chunks complete board and oversized-object input without exceeding the AI limit', () => {
  const request = { operation: 'summary', prompt: 'Keep every detail', consent: true } as const;
  const id = crypto.randomUUID();
  const text = 'first😀\n'.concat('\u0000control'.repeat(11_000), 'last');
  const prompts = buildSummaryPrompts([{
    id, type: 'sticky', x: 1, y: 2, w: 180, h: 120, text,
  }], request);

  expect(prompts.length).toBeGreaterThan(1);
  const parts = prompts.flatMap((prompt) => {
    expect(new TextEncoder().encode(prompt).byteLength).toBeLessThanOrEqual(maxAiInputBytes);
    return JSON.parse(prompt.slice(prompt.indexOf('Board fragments: ') + 'Board fragments: '.length)) as Array<{
      id: string; text: string; fragment_index: number; fragment_count: number;
    }>;
  });
  expect(parts.map((part) => part.id)).toEqual(parts.map(() => id));
  expect(parts.map((part) => part.fragment_index)).toEqual(parts.map((_, index) => index + 1));
  expect(new Set(parts.map((part) => part.fragment_count))).toEqual(new Set([parts.length]));
  expect(parts.map((part) => part.text).join('')).toBe(text);
  expect(parts.every((part) => !part.text.endsWith('\ud83d'))).toBe(true);

  const partials = [
    { summary: 'A'.repeat(3000), action_items: ['Act'] },
    { summary: 'B'.repeat(3000), action_items: ['Next'] },
  ];
  const mergePrompts = buildSummaryMergePrompts(partials, request);
  expect(mergePrompts).toHaveLength(1);
  expect(new TextEncoder().encode(mergePrompts[0]).byteLength).toBeLessThanOrEqual(maxAiInputBytes);
  expect(mergePrompts[0]).toContain('Preserve concrete actions');
  expect(parsePartialSummary({
    summary: '\u0000'.repeat(3000),
    action_items: Array.from({ length: 10 }, () => '\u0000'.repeat(200)),
  }))
    .toBeNull();
});

it('rejects a whole-board summary before enqueue when it exceeds the call bound', async () => {
  const current = await session();
  for (let index = 0; index < maxSummarySourceChunks + 1; index++) {
    await createSticky(current, `${index}:`.concat('x'.repeat(61_000)));
  }
  const { aiEnv, messages, calls } = aiEnvironment({
    summary: 'Must not run', action_items: [],
  });
  const response = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai`, {
      method: 'POST',
      headers: { ...auth(current.editor_token), 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({
        operation: 'summary', prompt: 'Complete coverage', consent: true,
      }),
    }),
    aiEnv,
  );

  expect(response.status).toBe(413);
  expect(await response.text()).toContain(`more than ${maxSummarySourceChunks} chunks`);
  expect(messages).toEqual([]);
  expect(calls).toEqual([]);
});

it('bounds a four-chunk summary to five model calls in two rounds', async () => {
  const current = await session();
  for (let index = 0; index < maxSummarySourceChunks; index++) {
    await createSticky(current, `${index}:`.concat('z'.repeat(61_000)));
  }
  let mergeCalls = 0;
  const { aiEnv, messages, calls } = aiEnvironment((inputs) => {
    const content = String((inputs.messages as Array<{ content: string }>)[0].content);
    if (!content.includes('Partial summaries: ')) {
      return { summary: 'p'.repeat(2_500), action_items: [] };
    }
    mergeCalls++;
    return mergeCalls < 3
      ? { summary: 'm'.repeat(2_500), action_items: [] }
      : { summary: 'Complete', action_items: [] };
  });
  const job = await startAi(current, {
    operation: 'summary', prompt: 'Complete coverage', consent: true,
  }, aiEnv);

  await processAiQueueMessage(aiEnv, messages[0]);

  expect(calls).toHaveLength(5);
  const status = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai/${job.id}`, {
      headers: auth(current.viewer_token),
    }),
    aiEnv,
  );
  expect(await status.json()).toMatchObject({ state: 'complete', change_count: 1 });
});

it('summarizes every >64 KiB batch before merging and applying one result', async () => {
  const current = await session();
  const texts = Array.from({ length: 4 }, (_, index) => `${index}:`.concat('x'.repeat(30_000)));
  for (const text of texts) await createSticky(current, text);
  let partial = 0;
  const { aiEnv, messages, calls } = aiEnvironment((inputs) => {
    const content = String((inputs.messages as Array<{ content: string }>)[0].content);
    if (content.includes('Partial summaries: ')) {
      return { summary: 'Complete merged summary', action_items: ['Do one thing'] };
    }
    return { summary: `Covered batch ${++partial}`, action_items: [] };
  });
  const job = await startAi(current, {
    operation: 'summary', prompt: 'Cover the complete board', consent: true,
  }, aiEnv);

  await processAiQueueMessage(aiEnv, messages[0]);

  expect(partial).toBeGreaterThan(1);
  expect(calls.length).toBe(partial + 1);
  const initialPrompts = calls.slice(0, partial).map((call) =>
    String((call.messages as Array<{ content: string }>)[0].content));
  expect(initialPrompts.every((prompt) =>
    new TextEncoder().encode(prompt).byteLength <= maxAiInputBytes)).toBe(true);
  for (const text of texts) expect(initialPrompts.some((prompt) => prompt.includes(text))).toBe(true);
  const objects = await listObjects(current);
  expect(objects.objects.map((object) => object.text)).toEqual(
    expect.arrayContaining(['Complete merged summary', 'Do one thing']),
  );
  expect(await undoAi(current, job.id, aiEnv)).toEqual({ id: job.id, status: 'undone', skipped: [] });
});

it('fails a chunked summary if any provider batch is invalid without applying omissions', async () => {
  const current = await session();
  for (let index = 0; index < 4; index++) {
    await createSticky(current, `${index}:`.concat('y'.repeat(30_000)));
  }
  let call = 0;
  const { aiEnv, messages } = aiEnvironment(() => {
    call++;
    return call === 2 ? { summary: 42 } : { summary: `Partial ${call}`, action_items: [] };
  });
  const job = await startAi(current, {
    operation: 'summary', prompt: 'Cover everything', consent: true,
  }, aiEnv);

  await processAiQueueMessage(aiEnv, messages[0]);

  const status = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai/${job.id}`, {
      headers: auth(current.viewer_token),
    }),
    aiEnv,
  );
  expect(await status.json()).toMatchObject({
    state: 'failed', failure: { code: 'invalid_output' }, change_count: 0,
  });
  expect((await listObjects(current)).objects).toHaveLength(4);
});

it('queues clustering and applies one authoritative, undoable Yjs result', async () => {
  const current = await session();
  const first = await createSticky(current, 'Payments');
  const second = await createSticky(current, 'Checkout');
  const { aiEnv, messages } = aiEnvironment({
    themes: [{ label: 'Checkout flow', item_ids: [first, second] }],
  });
  const created = await worker.fetch!(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai`, {
      method: 'POST',
      headers: { ...auth(current.editor_token), 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({ operation: 'cluster', selected_ids: [first, second], consent: true }),
    }),
    aiEnv,
  );
  expect(created.status).toBe(202);
  const queued = await created.json<{ id: string; state: string; provider: string }>();
  expect(queued).toMatchObject({ state: 'queued', provider: 'cloudflare-workers-ai' });
  expect(messages).toHaveLength(1);

  await processAiQueueMessage(aiEnv, messages[0]);
  const list = await worker.fetch!(
    new Request(`http://mirro.test/api/boards/${current.board_id}/objects`, {
      headers: auth(current.viewer_token),
    }),
    aiEnv,
  );
  const result = await list.json<{ objects: Array<{ id: string; text: string }> }>();
  expect(result.objects).toHaveLength(3);
  expect(result.objects.map((object) => object.text)).toContain('Checkout flow');

  const undo = await worker.fetch!(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai/${queued.id}/undo`, {
      method: 'POST', headers: auth(current.editor_token),
    }),
    aiEnv,
  );
  expect(undo.status).toBe(200);
  const undone = await worker.fetch!(
    new Request(`http://mirro.test/api/boards/${current.board_id}/objects`, {
      headers: auth(current.viewer_token),
    }),
    aiEnv,
  );
  expect((await undone.json<{ objects: unknown[] }>()).objects).toHaveLength(2);
});

it('applies a diagram through the authoritative board and supports shared undo', async () => {
  const current = await session();
  await createSticky(current, 'Existing context');
  const { aiEnv, messages } = aiEnvironment({
    objects: [
      { type: 'rect', x: 100, y: 100, w: 240, h: 100, text: 'Start' },
      { type: 'ellipse', x: 500, y: 100, w: 240, h: 100, text: 'Finish' },
    ],
  });
  const job = await startAi(current, {
    operation: 'diagram', prompt: 'Create a start-to-finish flow', consent: true,
  }, aiEnv);
  expect(messages).toHaveLength(1);
  await processAiQueueMessage(aiEnv, messages[0]);

  const applied = await listObjects(current);
  expect(applied.objects.map((object) => object.text)).toEqual(
    expect.arrayContaining(['Existing context', 'Start', 'Finish']),
  );
  const status = await worker.fetch(new Request(`http://mirro.test/api/boards/${current.board_id}/ai/${job.id}`, {
    headers: { authorization: `Bearer ${current.owner_token}` },
  }), aiEnv);
  expect(await status.json()).toMatchObject({
    diagram_object_ids: applied.objects.filter((object) => object.text !== 'Existing context').map((object) => object.id),
  });
  expect(await undoAi(current, job.id, aiEnv)).toEqual({ id: job.id, status: 'undone', skipped: [] });
  const undone = await listObjects(current);
  expect(undone.objects.map((object) => object.text)).toEqual(['Existing context']);
});

it('creates connected, editable cache-aside diagrams outside existing content and undoes them', async () => {
  const current = await session();
  await createSticky(current, 'Existing content');
  const { aiEnv, messages } = aiEnvironment({
    nodes: [
      { id: 'browser', label: 'Browser', kind: 'client' },
      { id: 'api', label: 'Profile API', kind: 'service' },
      { id: 'cache', label: 'Redis', kind: 'database' },
      { id: 'db', label: 'Database', kind: 'database' },
    ],
    edges: [
      { from: 'browser', to: 'api', label: 'Get profile' },
      { from: 'api', to: 'cache', label: 'Check or update cache' },
      { from: 'cache', to: 'api', label: 'Hit or miss' },
      { from: 'api', to: 'db', label: 'On cache miss' },
      { from: 'db', to: 'api', label: 'Profile data' },
      { from: 'api', to: 'browser', label: 'Return profile' },
    ],
  });
  const job = await startAi(current, {
    operation: 'diagram',
    prompt: 'Browser calls profile API, check Redis, query database on miss, update Redis and return profile',
    consent: true,
  }, aiEnv);
  await processAiQueueMessage(aiEnv, messages[0]);
  const objects = (await listObjects(current)).objects;
  const existing = objects.find((object) => object.text === 'Existing content')!;
  const nodes = objects.filter((object) => ['Browser', 'Profile API', 'Redis', 'Database'].includes(object.text));
  const edges = objects.filter((object) => object.type === 'connector');
  expect(nodes).toHaveLength(4);
  expect(edges).toHaveLength(6);
  expect(nodes.every((node) => node.x >= existing.x + existing.w)).toBe(true);
  expect(new Set(nodes.map((node) => `${node.x},${node.y}`)).size).toBe(nodes.length);
  const nodeIds = new Set(nodes.map((node) => node.id));
  expect(edges.every((edge) => edge.startId && edge.endId &&
    nodeIds.has(edge.startId) && nodeIds.has(edge.endId))).toBe(true);
  expect(await undoAi(current, job.id, aiEnv)).toEqual({ id: job.id, status: 'undone', skipped: [] });
  expect((await listObjects(current)).objects.map((object) => object.text)).toEqual(['Existing content']);
});

it('keeps the main flow ordered when a response connects the last component to the first', async () => {
  const current = await session();
  const { aiEnv, messages } = aiEnvironment({
    nodes: [
      { id: 'browser', label: 'Browser', kind: 'client' },
      { id: 'api', label: 'API', kind: 'service' },
      { id: 'cache', label: 'Redis', kind: 'database' },
      { id: 'db', label: 'Database', kind: 'database' },
    ],
    edges: [
      { from: 'browser', to: 'api', label: 'Request' },
      { from: 'api', to: 'cache', label: 'Lookup' },
      { from: 'cache', to: 'db', label: 'Miss' },
      { from: 'db', to: 'browser', label: 'Response' },
    ],
  });
  await startAi(current, { operation: 'diagram', prompt: 'Show the request and response flow', consent: true }, aiEnv);
  await processAiQueueMessage(aiEnv, messages[0]);
  const objects = (await listObjects(current)).objects;
  const positions = ['Browser', 'API', 'Redis', 'Database']
    .map((label) => objects.find((object) => object.text === label)!.x);
  expect(positions[0]).toBeLessThan(positions[1]);
  expect(positions[1]).toBeLessThan(positions[2]);
  expect(positions[2]).toBeLessThan(positions[3]);
});

it('rejects diagram links to missing or duplicate nodes', () => {
  const node = { id: 'api', label: 'API', kind: 'service' };
  expect(parseAiResult('diagram', { nodes: [node, node], edges: [] })).toBeNull();
  expect(parseAiResult('diagram', {
    nodes: [node], edges: [{ from: 'api', to: 'missing', label: 'Request' }],
  })).toBeNull();
});

it('keeps edited diagram connectors and their referenced nodes during AI undo', async () => {
  const current = await session();
  const { aiEnv, messages } = aiEnvironment({
    nodes: [
      { id: 'browser', label: 'Browser', kind: 'client' },
      { id: 'api', label: 'API', kind: 'service' },
    ],
    edges: [{ from: 'browser', to: 'api', label: 'Request' }],
  });
  const job = await startAi(current, { operation: 'diagram', prompt: 'Connect browser to API', consent: true }, aiEnv);
  await processAiQueueMessage(aiEnv, messages[0]);
  const objects = (await listObjects(current)).objects;
  const edge = objects.find((object) => object.type === 'connector');
  if (!edge) throw new Error('AI connector was not created');
  const changed = await worker.fetch(new Request(`http://mirro.test/api/boards/${current.board_id}/objects/${edge.id}`, {
    method: 'PATCH', headers: auth(current.editor_token), body: JSON.stringify({ text: 'Updated request' }),
  }), env);
  expect(changed.ok).toBe(true);
  const undo = await undoAi(current, job.id, aiEnv);
  expect(undo.skipped).toHaveLength(3);
  expect((await listObjects(current)).objects.map((object) => object.text))
    .toEqual(expect.arrayContaining(['Browser', 'API', 'Updated request']));
});

it('keeps an AI-created shape when another editor connects an arrow to it', async () => {
  const current = await session();
  const other = await createSticky(current, 'Web app');
  const { aiEnv, messages } = aiEnvironment({
    objects: [{ type: 'rect', x: 400, y: 100, w: 240, h: 100, text: 'API' }],
  });
  const job = await startAi(current, {
    operation: 'diagram', prompt: 'Create an API', consent: true,
  }, aiEnv);
  await processAiQueueMessage(aiEnv, messages[0]);
  const generated = (await listObjects(current)).objects.find((object) => object.text === 'API');
  if (!generated) throw new Error('AI shape was not created');
  const arrow = await worker.fetch(new Request(`http://mirro.test/api/boards/${current.board_id}/objects`, {
    method: 'POST', headers: auth(current.editor_token),
    body: JSON.stringify({
      type: 'connector', x: 100, y: 100, w: 300, h: 1, text: 'Request', startId: other, endId: generated.id,
    }),
  }), env);
  expect(arrow.ok).toBe(true);
  const result = await undoAi(current, job.id, aiEnv);
  expect(result.skipped).toContain(`${generated.id}: created object is referenced by another object`);
  expect((await listObjects(current)).objects.map((object) => object.text)).toEqual(
    expect.arrayContaining(['Web app', 'API', 'Request']),
  );
  const patch = await worker.fetch(new Request(
    `http://mirro.test/api/boards/${current.board_id}/objects/${generated.id}`,
    { method: 'PATCH', headers: auth(current.editor_token), body: JSON.stringify({ text: 'API server' }) },
  ), env);
  expect(patch.ok).toBe(true);
});

it('applies a board summary and action items through Yjs and supports shared undo', async () => {
  const current = await session();
  await createSticky(current, 'Planning');
  const { aiEnv, messages } = aiEnvironment({
    summary: 'The board covers planning.',
    action_items: ['Confirm owner', 'Set deadline'],
  });
  const job = await startAi(current, {
    operation: 'summary', prompt: 'Summarize and propose actions', consent: true,
  }, aiEnv);
  await processAiQueueMessage(aiEnv, messages[0]);

  const status = await worker.fetch(new Request(`http://mirro.test/api/boards/${current.board_id}/ai/${job.id}`, {
    headers: auth(current.editor_token),
  }), aiEnv);
  const publicJob = await status.json();
  expect(publicJob).toMatchObject({
    summary: { summary: 'The board covers planning.', action_items: ['Confirm owner', 'Set deadline'] },
  });
  expect(publicJob).not.toHaveProperty('request');
  expect(publicJob).not.toHaveProperty('source_objects');
  const applied = await listObjects(current);
  expect(applied.objects.map((object) => object.text)).toEqual(
    expect.arrayContaining(['Planning', 'The board covers planning.', 'Confirm owner', 'Set deadline']),
  );
  expect(await undoAi(current, job.id, aiEnv)).toEqual({ id: job.id, status: 'undone', skipped: [] });
  expect((await listObjects(current)).objects.map((object) => object.text)).toEqual(['Planning']);
});

it('places long summaries and action items without overlapping existing board content or each other', async () => {
  const current = await session();
  await createSticky(current, 'Existing board');
  const { aiEnv, messages } = aiEnvironment({
    summary: 'A detailed summary of the flow. '.repeat(60),
    action_items: Array.from({ length: 4 }, (_, index) => `Action ${index}: ${'detail '.repeat(40)}`),
  });
  const job = await startAi(current, { operation: 'summary', prompt: 'Summarize', consent: true }, aiEnv);
  await processAiQueueMessage(aiEnv, messages[0]);
  const objects = (await listObjects(current)).objects;
  expect(objects).toHaveLength(6);
  for (let i = 0; i < objects.length; i++) {
    for (let j = i + 1; j < objects.length; j++) {
      const a = objects[i], b = objects[j];
      expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y).toBe(true);
    }
  }
  expect(await undoAi(current, job.id, aiEnv)).toEqual({ id: job.id, status: 'undone', skipped: [] });
});

it('fails diagram generation when whole-board context changes during processing', async () => {
  const current = await session();
  const sticky = await createSticky(current, 'Original context');
  const { aiEnv, messages } = aiEnvironment({
    objects: [{ type: 'rect', x: 100, y: 100, w: 240, h: 100, text: 'Outdated diagram' }],
  });
  const job = await startAi(current, {
    operation: 'diagram', prompt: 'Create a flow', consent: true,
  }, aiEnv);
  const changed = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/objects/${sticky}`, {
      method: 'PATCH',
      headers: auth(current.editor_token),
      body: JSON.stringify({ text: 'Newer context' }),
    }),
    aiEnv,
  );
  expect(changed.status).toBe(200);
  await processAiQueueMessage(aiEnv, messages[0]);

  const status = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai/${job.id}`, {
      headers: auth(current.viewer_token),
    }),
    aiEnv,
  );
  expect(await status.json()).toMatchObject({
    state: 'failed', failure: { code: 'stale_input' }, change_count: 0,
  });
  expect((await listObjects(current)).objects.map((object) => object.text)).toEqual(['Newer context']);
});

it('preserves AI-created objects after a collaborator edits them', async () => {
  const current = await session();
  const first = await createSticky(current, 'One');
  const { aiEnv, messages } = aiEnvironment({ themes: [{ label: 'Draft', item_ids: [first] }] });
  const queued = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai`, {
      method: 'POST',
      headers: { ...auth(current.editor_token), 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({ operation: 'cluster', selected_ids: [first], consent: true }),
    }),
    aiEnv,
  );
  const job = await queued.json<{ id: string }>();
  await processAiQueueMessage(aiEnv, messages[0]);
  const applied = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/objects`, {
      headers: auth(current.viewer_token),
    }),
    aiEnv,
  );
  const label = (await applied.json<{ objects: Array<{ id: string; text: string }> }>())
    .objects.find((object) => object.text === 'Draft');
  expect(label).toBeDefined();
  const edited = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/objects/${label!.id}`, {
      method: 'PATCH', headers: auth(current.editor_token), body: JSON.stringify({ text: 'Human label' }),
    }),
    aiEnv,
  );
  expect(edited.status).toBe(200);

  const undo = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai/${job.id}/undo`, {
      method: 'POST', headers: auth(current.editor_token),
    }),
    aiEnv,
  );
  const result = await undo.json<{ skipped: string[] }>();
  expect(result.skipped).toContain(`${label!.id}: created object was subsequently edited`);
  const list = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/objects`, {
      headers: auth(current.viewer_token),
    }),
    aiEnv,
  );
  expect((await list.json<{ objects: Array<{ text: string }> }>()).objects.map((object) => object.text))
    .toContain('Human label');
});

it('detects deletion and restoration that return selected content to the same value', async () => {
  const current = await session();
  const empty = await createVersion(current, 'Empty');
  const first = await createSticky(current, 'One');
  await createVersion(current, 'With source');
  const { aiEnv, messages } = aiEnvironment({ themes: [{ label: 'Late', item_ids: [first] }] });
  const queued = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai`, {
      method: 'POST',
      headers: { ...auth(current.editor_token), 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({ operation: 'cluster', selected_ids: [first], consent: true }),
    }),
    aiEnv,
  );
  const job = await queued.json<{ id: string }>();
  await restoreVersion(current, empty);
  const restored = await createVersion(current, 'Restore point before undo');
  await restoreVersion(current, restored);
  const withSource = (await (await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/versions`, {
      headers: auth(current.owner_token),
    }),
    env,
  )).json<{ versions: Array<{ id: string; name: string }> }>()).versions.find((version) =>
    version.name === 'With source');
  expect(withSource).toBeDefined();
  await restoreVersion(current, withSource!.id);
  await processAiQueueMessage(aiEnv, messages[0]);

  const status = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai/${job.id}`, {
      headers: auth(current.viewer_token),
    }),
    aiEnv,
  );
  expect(await status.json()).toMatchObject({
    state: 'failed', failure: { code: 'stale_input' }, change_count: 0,
  });
});

it('rejects malformed revision metadata instead of treating it as revision zero', async () => {
  const current = await session();
  const sticky = await createSticky(current, 'One');
  const board = env.BOARDS.get(env.BOARDS.idFromString(current.board_id));
  await runInDurableObject(board, async (_instance, storageState) => {
    const updates = await storageState.storage.list<Uint8Array>({ prefix: 'update:' });
    const snapshot = await storageState.storage.get<Uint8Array>('document');
    const doc = new Y.Doc();
    try {
      if (snapshot) Y.applyUpdate(doc, snapshot);
      for (const update of updates.values()) Y.applyUpdate(doc, update);
      const before = Y.encodeStateVector(doc);
      const object = doc.getMap<Y.Map<unknown>>('objects').get(sticky);
      expect(object).toBeDefined();
      object!.set('revisions', 'not-revision-metadata');
      const next = updates.size;
      await storageState.storage.put(
        `update:${next.toString().padStart(3, '0')}`,
        Y.encodeStateAsUpdate(doc, before),
      );
    } finally {
      doc.destroy();
    }
  });
  await evictDurableObject(board);
  const { aiEnv } = aiEnvironment({});
  const response = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai`, {
      method: 'POST',
      headers: { ...auth(current.editor_token), 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({ operation: 'cluster', selected_ids: [sticky], consent: true }),
    }),
    aiEnv,
  );
  expect(response.status).toBe(409);
  expect(await response.text()).toContain('uncertain');
});

it('undo skips moved sources restored through a lifecycle change', async () => {
  const current = await session();
  const empty = await createVersion(current, 'Empty');
  const first = await createSticky(current, 'One');
  const secondResponse = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/objects`, {
      method: 'POST', headers: auth(current.editor_token),
      body: JSON.stringify({ type: 'sticky', x: 700, y: 20, w: 180, h: 120, text: 'Two' }),
    }),
    env,
  );
  const second = (await secondResponse.json<{ id: string }>()).id;
  const { aiEnv, messages } = aiEnvironment({
    themes: [{ label: 'Grouped', item_ids: [first, second] }],
  });
  const queued = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai`, {
      method: 'POST',
      headers: { ...auth(current.editor_token), 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({ operation: 'cluster', selected_ids: [first, second], consent: true }),
    }),
    aiEnv,
  );
  const job = await queued.json<{ id: string }>();
  await processAiQueueMessage(aiEnv, messages[0]);
  const afterAi = await createVersion(current, 'After AI');
  await restoreVersion(current, empty);
  await restoreVersion(current, afterAi);

  const undo = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai/${job.id}/undo`, {
      method: 'POST', headers: auth(current.editor_token),
    }),
    aiEnv,
  );
  const result = await undo.json<{ skipped: string[] }>();
  expect(result.skipped).toContain(`${second}: lifecycle changed after the AI operation`);
  const list = await worker.fetch(
    new Request(`http://mirro.test/api/boards/${current.board_id}/objects`, {
      headers: auth(current.viewer_token),
    }),
    aiEnv,
  );
  const moved = (await list.json<{ objects: Array<{ id: string; x: number }> }>()).objects
    .find((object) => object.id === second);
  expect(moved?.x).not.toBe(700);
});

it('records stale input as a failure without applying partial AI content', async () => {
  const current = await session();
  const id = await createSticky(current, 'Original');
  const { aiEnv, messages } = aiEnvironment({
    themes: [{ label: 'Generated', item_ids: [id] }],
  });
  const queued = await worker.fetch!(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai`, {
      method: 'POST',
      headers: { ...auth(current.editor_token), 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({ operation: 'cluster', selected_ids: [id], consent: true }),
    }),
    aiEnv,
  );
  const job = await queued.json<{ id: string }>();
  const edit = await worker.fetch!(
    new Request(`http://mirro.test/api/boards/${current.board_id}/objects/${id}`, {
      method: 'PATCH', headers: auth(current.editor_token), body: JSON.stringify({ text: 'Newer' }),
    }),
    aiEnv,
  );
  expect(edit.status).toBe(200);
  await processAiQueueMessage(aiEnv, messages[0]);

  const status = await worker.fetch!(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai/${job.id}`, {
      headers: auth(current.viewer_token),
    }),
    aiEnv,
  );
  const failed = await status.json<{ state: string; failure: { code: string } }>();
  expect(failed).toMatchObject({ state: 'failed', failure: { code: 'stale_input' } });
  const list = await worker.fetch!(
    new Request(`http://mirro.test/api/boards/${current.board_id}/objects`, {
      headers: auth(current.viewer_token),
    }),
    aiEnv,
  );
  expect(await list.json()).toEqual({
    objects: [{ id, type: 'sticky', x: 10, y: 20, w: 180, h: 120, text: 'Newer' }],
  });
});

it('durably fails invalid provider output without committing board edits', async () => {
  const current = await session();
  await createSticky(current, 'Existing');
  const { aiEnv, messages } = aiEnvironment({ summary: 42 });
  const queued = await worker.fetch!(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai`, {
      method: 'POST',
      headers: { ...auth(current.editor_token), 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({ operation: 'summary', prompt: 'Summarize', consent: true }),
    }),
    aiEnv,
  );
  const job = await queued.json<{ id: string }>();
  await processAiQueueMessage(aiEnv, messages[0]);
  const status = await worker.fetch!(
    new Request(`http://mirro.test/api/boards/${current.board_id}/ai/${job.id}`, {
      headers: auth(current.viewer_token),
    }),
    aiEnv,
  );
  expect(await status.json()).toMatchObject({
    state: 'failed', failure: { code: 'invalid_output' }, change_count: 0,
  });
  const list = await worker.fetch!(
    new Request(`http://mirro.test/api/boards/${current.board_id}/objects`, {
      headers: auth(current.viewer_token),
    }),
    aiEnv,
  );
  expect((await list.json<{ objects: unknown[] }>()).objects).toHaveLength(1);
});
