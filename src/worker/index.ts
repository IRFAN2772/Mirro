import { DurableObject } from 'cloudflare:workers';
import * as Y from 'yjs';
import {
  isObjectInput, maxContentRequestBytes, maxNamedVersions, readObjects, versionLimitError,
  type BoardObject, type ObjectInput,
} from '../shared/board';

type Env = {
  BOARDS: DurableObjectNamespace<Board>;
  EVAL_ENABLED: string;
  EVAL_SESSION_LIMIT: string;
  EVAL_SESSION_RATE_LIMITER: RateLimit;
};

type Role = 'owner' | 'editor' | 'commenter' | 'viewer';
type CreateIntent = { actor: string; input: string };
type Presence = { id: string; identity: string; role: Role; x?: number; y?: number };
type Version = { id: string; name: string; created_at: number; state: Uint8Array };
type Restore = { id: string; version_id: string; actor_id: string; actor_role: Role; created_at: number };

const updatesPerSnapshot = 100;
const maxBoardStateBytes = 7 * 1024 * 1024;
const evaluationQuotaName = 'mirro:evaluation-session-quota';
const evaluationReservationCountKey = 'reservation-count';
const evaluationQuotaUnavailable = {
  'cache-control': 'no-store',
  'retry-after': '60',
};
const updateKey = (index: number) => `update:${index.toString().padStart(3, '0')}`;

function evaluationSessionLimit(value: unknown): number | null {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const limit = Number(value);
  return Number.isSafeInteger(limit) ? limit : null;
}

function boardId(namespace: DurableObjectNamespace<Board>, value: string): DurableObjectId | null {
  try {
    return namespace.idFromString(value);
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

async function tokenKey(token: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return `token:${Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function addObject(doc: Y.Doc, id: string, input: ObjectInput): void {
  const object = new Y.Map<unknown>();
  doc.getMap<Y.Map<unknown>>('objects').set(id, object);
  object.set('type', input.type);
  object.set('position', { x: input.x, y: input.y });
  object.set('w', input.w);
  object.set('h', input.h);
  const text = new Y.Text();
  object.set('text', text);
  text.insert(0, input.text);
}

async function readContentRequest(request: Request): Promise<{ tooLarge: true } | { tooLarge: false; value: unknown }> {
  if (!request.body) return { tooLarge: false, value: await request.json() };
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let length = 0;
  let text = '';
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    length += chunk.value.byteLength;
    if (length > maxContentRequestBytes) {
      void reader.cancel().catch((error) => console.error('Unable to cancel oversized content request', error));
      return { tooLarge: true };
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  return { tooLarge: false, value: JSON.parse(text + decoder.decode()) };
}

export class Board extends DurableObject<Env> {
  private doc = new Y.Doc();
  private updateCount = 0;
  private writes: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const state = await ctx.storage.get<Uint8Array>('document');
      if (state) Y.applyUpdate(this.doc, state);
      const updates = await ctx.storage.list<Uint8Array>({ prefix: 'update:' });
      for (const [key, update] of updates) {
        if (key !== updateKey(this.updateCount) || this.updateCount >= updatesPerSnapshot - 1) {
          throw new Error('Invalid board update log');
        }
        Y.applyUpdate(this.doc, update);
        this.updateCount++;
      }
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname === 'board.internal' && url.pathname === '/internal/evaluation-session-reserve' &&
      request.method === 'POST') {
      return this.reserveEvaluationSession();
    }
    if (url.pathname === '/session' && request.method === 'POST') {
      if (await this.ctx.storage.get('initialized')) return new Response('Already initialized', { status: 409 });
      const roles: Role[] = ['owner', 'editor', 'commenter', 'viewer'];
      const tokens = await Promise.all(roles.map(async (role) => {
        const token = crypto.randomUUID() + crypto.randomUUID();
        return { role, token, key: await tokenKey(token) };
      }));
      await this.ctx.storage.put({
        initialized: true,
        ...Object.fromEntries(tokens.map(({ key, role }) => [key, role])),
      });
      return Response.json(Object.fromEntries(tokens.map(({ role, token }) => [`${role}_token`, token])));
    }

    const authorization = request.headers.get('authorization');
    const match = authorization?.match(/^Bearer (.+)$/i);
    const identity = match && await tokenKey(match[1]);
    const role = identity && await this.ctx.storage.get<Role>(identity);
    if (!identity || !role) return new Response('Unauthorized', { status: 401 });
    const expectedIdentity = request.headers.get('x-mirro-identity');
    if (expectedIdentity !== null && expectedIdentity !== identity) {
      return new Response('Board identity changed', { status: 403 });
    }
    if (url.pathname === '/auth' && request.method === 'GET') return Response.json({ role, user_id: identity });
    if (url.pathname === '/sync' && request.method === 'GET') {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('WebSocket required', { status: 426 });
      }
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ id: crypto.randomUUID(), identity, role } satisfies Presence);
      server.send(Y.encodeStateAsUpdate(this.doc));
      for (const peer of this.ctx.getWebSockets()) {
        if (peer === server || peer.readyState !== WebSocket.OPEN) continue;
        const presence: Presence = peer.deserializeAttachment();
        if (presence.x !== undefined && presence.y !== undefined) {
          this.send(server, JSON.stringify({
            type: 'cursor', id: presence.id, name: presence.role, x: presence.x, y: presence.y,
          }));
        }
      }
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === '/versions' && request.method === 'GET') {
      return this.serialize(async () => {
        const versions = await this.listVersions();
        const restores = await this.listRecords<Restore>('restore:');
        return Response.json({
          versions: versions.sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id)),
          restores: restores.sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id)),
        });
      });
    }
    const versionMatch = url.pathname.match(/^\/versions\/([a-f0-9-]{36})$/);
    if (versionMatch && request.method === 'DELETE') {
      if (role !== 'owner' && role !== 'editor') return new Response('Forbidden', { status: 403 });
      return this.serialize(async () => {
        const deleted = await this.ctx.storage.delete(`version:${versionMatch[1]}`);
        return deleted ? Response.json({ id: versionMatch[1] }) : new Response('Version not found', { status: 404 });
      });
    }
    const restoreMatch = url.pathname.match(/^\/versions\/([a-f0-9-]{36})\/restore$/);
    if ((url.pathname === '/versions' || restoreMatch) && request.method === 'POST') {
      if (role !== 'owner' && role !== 'editor') return new Response('Forbidden', { status: 403 });
      if (restoreMatch) return this.serialize(() => this.restoreVersion(restoreMatch[1], identity, role));
      let value: unknown;
      try {
        const body = await readContentRequest(request);
        if (body.tooLarge) return new Response('Version request exceeds 256 KiB', { status: 413 });
        value = body.value;
      } catch (error) {
        if (error instanceof SyntaxError) return new Response('Invalid JSON', { status: 400 });
        throw error;
      }
      if (!value || typeof value !== 'object' || !('name' in value) ||
        typeof value.name !== 'string' || !value.name.trim()) {
        return new Response('Invalid version name', { status: 400 });
      }
      const name = value.name.trim();
      return this.serialize(async () => {
        if ((await this.listVersions(maxNamedVersions)).length >= maxNamedVersions) {
          return new Response(versionLimitError, { status: 507 });
        }
        const id = crypto.randomUUID();
        const version: Version = { id, name, created_at: Date.now(), state: Y.encodeStateAsUpdate(this.doc) };
        await this.ctx.storage.put(`version:${id}`, version);
        return Response.json({ id });
      });
    }
    const objectMatch = url.pathname.match(/^\/objects\/([a-f0-9-]{36})$/);
    if (url.pathname === '/objects' && request.method === 'GET') {
      return Response.json({ objects: readObjects(this.doc) });
    }
    if (
      !(url.pathname === '/objects' && request.method === 'POST') &&
      !(objectMatch && request.method === 'PATCH')
    ) return new Response('Not found', { status: 404 });
    if (role !== 'owner' && role !== 'editor') return new Response('Forbidden', { status: 403 });
    const intent = request.headers.get('idempotency-key');
    if (intent !== null && (objectMatch || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(intent))) {
      return new Response('Invalid idempotency key', { status: 400 });
    }
    const recovery = request.headers.get('x-mirro-recover');
    if (recovery !== null && (recovery !== 'true' || intent === null)) {
      return new Response('Invalid recovery request', { status: 400 });
    }

    let input: unknown;
    try {
      const body = await readContentRequest(request);
      if (body.tooLarge) return new Response('Object request exceeds 256 KiB', { status: 413 });
      input = body.value;
    } catch (error) {
      if (error instanceof SyntaxError) return new Response('Invalid JSON', { status: 400 });
      throw error;
    }
    const id = objectMatch ? objectMatch[1] : intent ?? crypto.randomUUID();
    return this.serialize(() => this.mutate(id, Boolean(objectMatch), input, identity, intent !== null, recovery === 'true'));
  }

  private async reserveEvaluationSession(): Promise<Response> {
    const limit = evaluationSessionLimit(this.env.EVAL_SESSION_LIMIT);
    if (limit === null) {
      console.error('Invalid evaluation session lifetime limit configuration');
      return new Response(null, {
        status: 503, headers: evaluationQuotaUnavailable,
      });
    }
    try {
      const reserved = await this.ctx.storage.transaction(async (storage) => {
        const stored = await storage.get<unknown>(evaluationReservationCountKey);
        if (stored !== undefined &&
          (typeof stored !== 'number' || !Number.isSafeInteger(stored) || stored < 0)) {
          throw new Error('Invalid evaluation session reservation count');
        }
        const count = stored === undefined ? 0 : stored;
        if (count >= limit) return false;
        await storage.put(evaluationReservationCountKey, count + 1);
        return true;
      });
      return new Response(null, {
        status: reserved ? 204 : 507,
        headers: reserved ? undefined : { 'cache-control': 'no-store' },
      });
    } catch (error) {
      console.error('Unable to reserve evaluation session lifetime quota', error);
      return new Response(null, {
        status: 503, headers: evaluationQuotaUnavailable,
      });
    }
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writes.then(operation);
    this.writes = result.then(() => {}, () => {});
    return result;
  }

  private async listRecords<T>(prefix: string): Promise<T[]> {
    const result: T[] = [];
    let startAfter: string | undefined;
    while (true) {
      const batch = await this.ctx.storage.list<T>({ prefix, limit: 1000, ...(startAfter ? { startAfter } : {}) });
      result.push(...batch.values());
      if (batch.size < 1000) return result;
      startAfter = Array.from(batch.keys()).at(-1);
    }
  }

  private async listVersions(limit = Infinity): Promise<Omit<Version, 'state'>[]> {
    const versions: Omit<Version, 'state'>[] = [];
    let startAfter: string | undefined;
    while (versions.length < limit) {
      const batch = await this.ctx.storage.list<Version>({
        prefix: 'version:', limit: 1, ...(startAfter ? { startAfter } : {}),
      });
      if (!batch.size) break;
      for (const [key, { id, name, created_at }] of batch) {
        versions.push({ id, name, created_at });
        startAfter = key;
      }
    }
    return versions;
  }

  private async restoreVersion(id: string, actor: string, role: Role): Promise<Response> {
    const version = await this.ctx.storage.get<Version>(`version:${id}`);
    if (!version) return new Response('Version not found', { status: 404 });
    const snapshot = new Y.Doc();
    let desired: BoardObject[];
    try {
      Y.applyUpdate(snapshot, version.state);
      desired = readObjects(snapshot);
    } finally {
      snapshot.destroy();
    }
    const candidate = new Y.Doc();
    Y.applyUpdate(candidate, Y.encodeStateAsUpdate(this.doc));
    const remaining = new Map(desired.map((object) => [object.id, object]));
    candidate.transact(() => {
      for (const [objectId, object] of candidate.getMap<Y.Map<unknown>>('objects')) {
        const target = remaining.get(objectId);
        if (!target) {
          if (object.get('deleted') !== true) {
            object.set('deleted', true);
            object.set('deletion_origin', 'restore');
          }
          continue;
        }
        remaining.delete(objectId);
        if (object.get('deleted') === true) {
          object.set('deleted', false);
          object.delete('deletion_origin');
        }
        if (object.get('type') !== target.type) object.set('type', target.type);
        const position = object.get('position');
        if (!position || typeof position !== 'object' || !('x' in position) || !('y' in position)) {
          throw new Error('Invalid stored board position');
        }
        if (position.x !== target.x || position.y !== target.y) {
          object.set('position', { x: target.x, y: target.y });
        }
        if (object.get('w') !== target.w) object.set('w', target.w);
        if (object.get('h') !== target.h) object.set('h', target.h);
        const text = object.get('text');
        if (!(text instanceof Y.Text)) throw new Error('Invalid stored board text');
        if (text.toString() !== target.text) {
          text.delete(0, text.length);
          text.insert(0, target.text);
        }
      }
      for (const object of remaining.values()) addObject(candidate, object.id, object);
    });
    const restore: Restore = {
      id: crypto.randomUUID(), version_id: id, actor_id: actor, actor_role: role, created_at: Date.now(),
    };
    return (await this.commit(candidate, { [`restore:${restore.id}`]: restore })) ?? Response.json({ id: restore.id });
  }

  private async mutate(
    id: string, patch: boolean, input: unknown, actor: string, idempotent: boolean, recover: boolean,
  ): Promise<Response> {
    const current = patch && readObjects(this.doc).find((object) => object.id === id);
    if (patch && !current) return new Response('Not found', { status: 404 });
    let fields: string[] = [];
    if (patch) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return new Response('Invalid object', { status: 400 });
      }
      fields = Object.keys(input);
      if (!fields.length || fields.some((key) => !['type', 'x', 'y', 'w', 'h', 'text'].includes(key))) {
        return new Response('Invalid object', { status: 400 });
      }
      input = { ...current, ...input };
    }
    if (!isObjectInput(input)) return new Response('Invalid object', { status: 400 });
    let intent: CreateIntent | undefined;
    if (idempotent) {
      intent = { actor, input: JSON.stringify([input.type, input.x, input.y, input.w, input.h, input.text]) };
      const previous = await this.ctx.storage.get<CreateIntent>(`intent:${id}`);
      if (previous) {
        if (previous.actor !== intent.actor || previous.input !== intent.input) {
          return new Response('Idempotency key already used', { status: 409 });
        }
        const original = this.doc.getMap<Y.Map<unknown>>('objects').get(id);
        if (!original) return new Response('Original object is unavailable', { status: 409 });
        if (recover && original.get('deleted') === true) {
          if (original.get('deletion_origin') !== 'restore') return new Response('Object was deleted', { status: 409 });
          const candidate = new Y.Doc();
          Y.applyUpdate(candidate, Y.encodeStateAsUpdate(this.doc));
          const object = candidate.getMap<Y.Map<unknown>>('objects').get(id);
          if (!object) throw new Error('Stored board object disappeared');
          candidate.transact(() => {
            object.set('deleted', false);
            object.delete('deletion_origin');
          });
          const failure = await this.commit(candidate, {});
          if (failure) return failure;
        }
        return Response.json({ id });
      }
      if (this.doc.getMap('objects').has(id)) return new Response('Object ID already used', { status: 409 });
    }
    const candidate = new Y.Doc();
    Y.applyUpdate(candidate, Y.encodeStateAsUpdate(this.doc));
    candidate.transact(() => {
      if (!patch) {
        addObject(candidate, id, input);
        return;
      }
      const object = candidate.getMap<Y.Map<unknown>>('objects').get(id);
      if (!object) throw new Error('Stored board object disappeared');
      if (fields.includes('type')) object.set('type', input.type);
      if (fields.includes('x') || fields.includes('y')) object.set('position', { x: input.x, y: input.y });
      if (fields.includes('w')) object.set('w', input.w);
      if (fields.includes('h')) object.set('h', input.h);
      if (fields.includes('text')) {
        const text = object.get('text');
        if (!(text instanceof Y.Text)) throw new Error('Invalid stored board text');
        if (text.toString() !== input.text) {
          text.delete(0, text.length);
          text.insert(0, input.text);
        }
      }
    });
    return (await this.commit(candidate, intent ? { [`intent:${id}`]: intent } : {})) ?? Response.json({ id });
  }

  private async commit(candidate: Y.Doc, records: Record<string, unknown>): Promise<Response | null> {
    let update: Uint8Array;
    try {
      const snapshot = Y.encodeStateAsUpdate(candidate);
      if (snapshot.byteLength > maxBoardStateBytes) {
        candidate.destroy();
        return new Response('Board state exceeds 7 MiB', { status: 507 });
      }
      update = Y.encodeStateAsUpdate(candidate, Y.encodeStateVector(this.doc));
      if (this.updateCount === updatesPerSnapshot - 1) {
        await this.ctx.storage.transaction(async (storage) => {
          await storage.put('document', snapshot);
          if (Object.keys(records).length) await storage.put(records);
          await storage.delete(Array.from({ length: this.updateCount }, (_, index) => updateKey(index)));
        });
        this.updateCount = 0;
      } else {
        await this.ctx.storage.put({
          [updateKey(this.updateCount)]: update,
          ...records,
        });
        this.updateCount++;
      }
    } catch (error) {
      candidate.destroy();
      throw error;
    }
    this.doc.destroy();
    this.doc = candidate;
    this.broadcast(update);
    return null;
  }

  private send(socket: WebSocket, message: string | Uint8Array): void {
    try {
      socket.send(message);
    } catch (error) {
      console.error('Failed to broadcast board update', error);
      try {
        socket.close(1011, 'Unable to send board update');
      } catch (closeError) {
        console.error('Failed to close board connection', closeError);
      }
    }
  }

  private broadcast(message: string | Uint8Array, except?: WebSocket): void {
    for (const socket of this.ctx.getWebSockets()) {
      if (socket !== except && socket.readyState === WebSocket.OPEN) this.send(socket, message);
    }
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string' || message.length > 512) {
      socket.close(1008, 'Invalid presence message');
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(message);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      socket.close(1008, 'Invalid presence message');
      return;
    }
    if (!value || typeof value !== 'object' || !('type' in value) ||
      (value.type !== 'leave' && (value.type !== 'cursor' ||
        !('x' in value) || typeof value.x !== 'number' || !Number.isFinite(value.x) ||
        !('y' in value) || typeof value.y !== 'number' || !Number.isFinite(value.y)))) {
      socket.close(1008, 'Invalid presence message');
      return;
    }
    const presence: Presence = socket.deserializeAttachment();
    const role = await this.ctx.storage.get<Role>(presence.identity);
    if (this.env.EVAL_ENABLED !== 'true' || !role) {
      socket.close(1008, 'Board access unavailable');
      return;
    }
    if (value.type === 'leave') {
      socket.serializeAttachment({ id: presence.id, identity: presence.identity, role } satisfies Presence);
      this.broadcast(JSON.stringify({ type: 'leave', id: presence.id }), socket);
    } else if ('x' in value && 'y' in value) {
      socket.serializeAttachment({ ...presence, role, x: value.x, y: value.y });
      this.broadcast(JSON.stringify({
        type: 'cursor', id: presence.id, name: role, x: value.x, y: value.y,
      }), socket);
    }
  }

  webSocketClose(socket: WebSocket): void {
    const presence: Presence = socket.deserializeAttachment();
    this.broadcast(JSON.stringify({ type: 'leave', id: presence.id }), socket);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/eval/session' && request.method === 'POST') {
      if (env.EVAL_ENABLED !== 'true') return new Response('Not found', { status: 404 });
      let success: boolean;
      try {
        ({ success } = await env.EVAL_SESSION_RATE_LIMITER.limit({
          key: request.headers.get('cf-connecting-ip') || 'unknown',
        }));
      } catch (error) {
        console.error('Unable to check evaluation session rate limit', error);
        return new Response('Evaluation session limit unavailable', {
          status: 503, headers: { 'cache-control': 'no-store', 'retry-after': '60' },
        });
      }
      if (!success) {
        return new Response('Too many evaluation sessions', {
          status: 429, headers: { 'cache-control': 'no-store', 'retry-after': '60' },
        });
      }
      const limit = evaluationSessionLimit(env.EVAL_SESSION_LIMIT);
      if (limit === null) {
        console.error('Invalid evaluation session lifetime limit configuration');
        return new Response('Evaluation session quota unavailable', {
          status: 503, headers: evaluationQuotaUnavailable,
        });
      }
      let reservation: Response;
      try {
        const quota = env.BOARDS.get(env.BOARDS.idFromName(evaluationQuotaName));
        reservation = await quota.fetch('https://board.internal/internal/evaluation-session-reserve', {
          method: 'POST',
        });
      } catch (error) {
        console.error('Unable to reach evaluation session quota authority', error);
        return new Response('Evaluation session quota unavailable', {
          status: 503, headers: evaluationQuotaUnavailable,
        });
      }
      if (reservation.status === 507) {
        return new Response('Too many evaluation sessions', {
          status: 507, headers: { 'cache-control': 'no-store' },
        });
      }
      if (reservation.status !== 204) {
        console.error('Evaluation session quota authority returned an invalid response', reservation.status);
        return new Response('Evaluation session quota unavailable', {
          status: 503, headers: evaluationQuotaUnavailable,
        });
      }
      const id = env.BOARDS.newUniqueId();
      const response = await env.BOARDS.get(id).fetch('https://board.internal/session', { method: 'POST' });
      if (!response.ok) return new Response('Unable to create board', { status: 500 });
      const tokens = await response.json<Record<string, string>>();
      return Response.json({ board_id: id.toString(), ...tokens }, { headers: { 'cache-control': 'no-store' } });
    }
    if (url.pathname === '/api/eval/bootstrap' && request.method === 'POST') {
      if (env.EVAL_ENABLED !== 'true') return new Response('Not found', { status: 404 });
      const authorization = request.headers.get('authorization');
      const token = authorization?.match(/^Bearer ([a-f0-9-]+)$/i)?.[1];
      if (!token) return new Response('Unauthorized', { status: 401 });
      let body: unknown;
      try {
        body = await request.json();
      } catch (error) {
        if (error instanceof SyntaxError) return new Response('Invalid JSON', { status: 400 });
        throw error;
      }
      if (!body || typeof body !== 'object' || !('board_id' in body) ||
        typeof body.board_id !== 'string' || !/^[a-f0-9]{64}$/.test(body.board_id)) {
        return new Response('Invalid board ID', { status: 400 });
      }
      const id = boardId(env.BOARDS, body.board_id);
      if (!id) return new Response('Not found', { status: 404 });
      const response = await env.BOARDS.get(id).fetch('https://board.internal/auth', {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!response.ok) return new Response('Unauthorized', { status: 401 });
      return Response.json(await response.json(), {
        headers: {
          'set-cookie': `mirro_eval=${token}; Path=/api/boards/${body.board_id}/; HttpOnly; Secure; SameSite=Strict`,
          'cache-control': 'no-store',
        },
      });
    }
    const match = url.pathname.match(/^\/api\/boards\/([a-f0-9]{64})\/(sync|objects(?:\/[a-f0-9-]{36})?|versions(?:\/[a-f0-9-]{36}(?:\/restore)?)?)$/);
    if (match) {
      if (env.EVAL_ENABLED !== 'true') return new Response('Not found', { status: 404 });
      const id = boardId(env.BOARDS, match[1]);
      if (!id) return new Response('Not found', { status: 404 });
      const forwarded = new Request(`https://board.internal/${match[2]}`, request);
      if (!forwarded.headers.has('authorization')) {
        const cookie = request.headers.get('cookie')?.split(';')
          .map((part) => part.trim())
          .find((part) => part.startsWith('mirro_eval='));
        const token = cookie?.slice('mirro_eval='.length);
        if (token) {
          if ((request.method !== 'GET' || match[2] === 'sync') &&
            request.headers.get('origin') !== url.origin) {
            return new Response('Invalid origin', { status: 403 });
          }
          forwarded.headers.set('authorization', `Bearer ${token}`);
        }
      }
      const response = await env.BOARDS.get(id).fetch(forwarded);
      if (response.status === 101) return response;
      const headers = new Headers(response.headers);
      headers.set('cache-control', 'no-store');
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    return new Response('Not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;
