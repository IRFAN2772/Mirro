import { DurableObject } from 'cloudflare:workers';
import * as Y from 'yjs';
import type { Role } from '../shared/identity';
import {
  commentLimitError, connectorPoints, isObjectInput, maxBoardComments, maxBoardNotifications, maxCommentBytes,
  maxContentRequestBytes, maxNamedVersions, mentionIds, notificationLimitError, readObjects,
  versionLimitError, type BoardComment, type BoardMember, type BoardNotification, type BoardObject,
  type ObjectInput,
} from '../shared/board';
import {
  aiProvider, buildPrompt, buildSummaryMergePrompts, buildSummaryPrompts, maxAiInputBytes,
  maxSummaryModelCalls, maxSummarySourceChunks, parseAiResult, parsePartialSummary,
  SummaryWorkLimitError, validateAiCreateInput,
  type AiCreateInput, type AiOperation, type AiResult, type ClusterResult, type SummaryResult,
} from './ai';
import { handleIdentityRequest, sessionUser } from './identity';
import { isVoiceWav, maxVoiceBytes } from '../shared/voice';

export type Env = {
  BOARDS: DurableObjectNamespace<Board>;
  DB: D1Database;
  AI_QUEUE?: Pick<Queue<AiQueueMessage>, 'send'>;
  AI?: { run(model: string, inputs: Record<string, unknown>): Promise<unknown> };
  AI_MODEL?: string;
  VOICE_RATE_LIMITER?: RateLimit;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  OAUTH_REDIRECT_URI?: string;
  EVAL_ENABLED: string;
  EVAL_VOICE_ENABLED?: string;
  EVAL_SESSION_LIMIT: string;
  EVAL_SESSION_RATE_LIMITER: RateLimit;
};

export type { Role } from '../shared/identity';
type ObjectIntent = { actor: string; input: string; operation?: 'create' | 'edit'; target?: string };
type Presence = { id: string; identity: string; role: Role; x?: number; y?: number };
type Version = { id: string; name: string; created_at: number; state: Uint8Array };
type Restore = { id: string; version_id: string; actor_id: string; actor_role: Role; created_at: number };
type Invitation = {
  id: string;
  secret_hash: string;
  role: Exclude<Role, 'owner'>;
  created_at: number;
  expires_at: number;
  revoked_at?: number;
};
type AiState = 'queued' | 'running' | 'applying' | 'complete' | 'failed';
type AiFailure = { code: string; message: string };
function workersAiFailure(error: unknown): AiFailure {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (code === 3036 || code === '3036' ||
    (error instanceof Error && /^(?:AiError:\s*)?3036\b/i.test(error.message))) {
    return {
      code: 'provider_quota',
      message: 'The daily Workers AI allowance is used up. Try again after 00:00 UTC (5:30 a.m. IST).',
    };
  }
  console.error('Workers AI request failed', typeof code === 'number' ? code : undefined);
  return { code: 'provider_error', message: 'Workers AI request failed.' };
}
type AiJob = {
  id: string;
  operation: AiOperation;
  state: AiState;
  actor_id: string;
  actor_role: Role;
  request: AiCreateInput;
  provider: typeof aiProvider;
  created_at: number;
  updated_at: number;
  outbox_attempts: number;
  next_delivery_at: number;
  processing_attempts: number;
  processing_token?: string;
  source_objects: BoardObject[];
  source_fingerprint: string;
  failure?: AiFailure;
  result?: AiResult;
  changes?: AiChange[];
  skipped?: string[];
  undone_at?: number;
};
type PublicAiJob = Omit<AiJob,
  'actor_id' | 'actor_role' | 'source_objects' | 'source_fingerprint' | 'request' | 'result' |
  'changes' | 'processing_token' | 'outbox_attempts' | 'next_delivery_at'> & {
  disclosure: string;
  change_count: number;
  diagram_object_ids?: string[];
  summary?: SummaryResult;
};
type AiQueueMessage = { board_id: string; job_id: string };
type AiChange =
  | {
    kind: 'field'; id: string; field: 'position'; before: { x: number; y: number };
    after_revision: number; lifecycle_revision: number;
  }
  | { kind: 'created'; id: string; revisions: Record<string, number> };

const updatesPerSnapshot = 100;
const maxBoardStateBytes = 7 * 1024 * 1024;
const evaluationQuotaName = 'mirro:evaluation-session-quota';
const evaluationReservationCountKey = 'reservation-count';
const evaluationQuotaUnavailable = {
  'cache-control': 'no-store',
  'retry-after': '60',
};
const updateKey = (index: number) => `update:${index.toString().padStart(3, '0')}`;
const aiJobKey = (id: string) => `ai-job:${id}`;
const aiFields = ['type', 'position', 'w', 'h', 'text'] as const;
type AiField = typeof aiFields[number] | 'architectureKind' | 'deleted';
const aiOutboxRetryMs = 30_000;
const maxAiOutboxRetryMs = 15 * 60_000;
const maxAiOutboxAttempts = 6;
const aiProcessingLeaseMs = 5 * 60_000;
const maxAiProcessingAttempts = 3;
const roleRank: Record<Role, number> = { viewer: 0, commenter: 1, editor: 2, owner: 3 };
const invitationLifetimeSeconds = 7 * 24 * 60 * 60;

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

function principalKey(userId: string): string {
  return `user:${userId.toLowerCase()}`;
}

function isRole(value: unknown): value is Role {
  return value === 'owner' || value === 'editor' || value === 'commenter' || value === 'viewer';
}

function objectIntentInput(input: Record<string, unknown>, patch: boolean): string {
  if (!patch) {
    const fields = [
      input.type, input.x, input.y, input.w, input.h, input.text,
      input.startId, input.endId, input.frameId,
      ...(input.architectureKind === undefined ? [] : [input.architectureKind]),
    ];
    if (input.startPoint !== undefined || input.endPoint !== undefined) {
      fields.push(input.startPoint, input.endPoint);
    }
    return JSON.stringify(fields);
  }
  return JSON.stringify(Object.keys(input).sort().map((key) => [key, input[key]]));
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
  if (input.architectureKind) object.set('architectureKind', input.architectureKind);
  if (input.startId) object.set('startId', input.startId);
  if (input.endId) object.set('endId', input.endId);
  if (input.frameId) object.set('frameId', input.frameId);
  if (input.startPoint) object.set('startPoint', input.startPoint);
  if (input.endPoint) object.set('endPoint', input.endPoint);
}

function hasValidReferences(doc: Y.Doc): boolean {
  const objects = readObjects(doc);
  const byId = new Map(objects.map((object) => [object.id, object]));
  for (const object of objects) {
    if ((object.startPoint || object.endPoint) && object.type !== 'connector') return false;
    for (const id of [object.startId, object.endId]) {
      if (id && (id === object.id || !byId.has(id) || object.type !== 'connector')) return false;
    }
    if (!object.frameId) continue;
    const frame = byId.get(object.frameId);
    if (frame?.type !== 'frame' || object.frameId === object.id) return false;
    const visited = new Set([object.id]);
    let next: BoardObject | undefined = frame;
    while (next) {
      if (visited.has(next.id)) return false;
      visited.add(next.id);
      next = next.frameId ? byId.get(next.frameId) : undefined;
    }
  }
  return true;
}

type TextChange = { start: number; end: number; insert: string };

function textChange(base: string, next: string): TextChange {
  const basePoints = Array.from(base);
  const nextPoints = Array.from(next);
  let startPoint = 0;
  while (startPoint < basePoints.length && startPoint < nextPoints.length &&
    basePoints[startPoint] === nextPoints[startPoint]) startPoint++;
  let endPoint = basePoints.length;
  let nextEndPoint = nextPoints.length;
  while (endPoint > startPoint && nextEndPoint > startPoint &&
    basePoints[endPoint - 1] === nextPoints[nextEndPoint - 1]) {
    endPoint--;
    nextEndPoint--;
  }
  return {
    start: basePoints.slice(0, startPoint).join('').length,
    end: basePoints.slice(0, endPoint).join('').length,
    insert: nextPoints.slice(startPoint, nextEndPoint).join(''),
  };
}

function changesConflict(left: TextChange, right: TextChange): boolean {
  if (left.start === left.end && right.start === right.end) return left.start === right.start;
  if (left.start === left.end) return left.start >= right.start && left.start <= right.end;
  if (right.start === right.end) return right.start >= left.start && right.start <= left.end;
  return left.start < right.end && right.start < left.end;
}

function mergeTextEdit(base: string, current: string, requested: string): string | null {
  if (current === requested) return current;
  const currentChange = textChange(base, current);
  const requestedChange = textChange(base, requested);
  if (currentChange.start === currentChange.end && currentChange.insert === '') return requested;
  if (requestedChange.start === requestedChange.end && requestedChange.insert === '') return current;
  if (changesConflict(currentChange, requestedChange)) return null;
  const changes = [currentChange, requestedChange].sort((a, b) => a.start - b.start);
  let index = 0;
  let result = '';
  for (const change of changes) {
    result += base.slice(index, change.start) + change.insert;
    index = change.end;
  }
  return result + base.slice(index);
}

class InvalidRevisionMetadata extends Error {}

function objectRevision(object: Y.Map<unknown>, field: AiField): number {
  const revisions = object.get('revisions');
  if (revisions === undefined) return 0;
  if (!revisions || typeof revisions !== 'object' || Array.isArray(revisions)) {
    throw new InvalidRevisionMetadata('Malformed board revision metadata');
  }
  for (const [key, value] of Object.entries(revisions)) {
    if (![...aiFields, 'architectureKind', 'deleted'].includes(key as AiField) ||
      typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new InvalidRevisionMetadata('Malformed board revision metadata');
    }
  }
  if (!(field in revisions)) return 0;
  const revision = revisions[field as keyof typeof revisions];
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw new InvalidRevisionMetadata('Malformed board revision metadata');
  }
  return revision;
}

function markObjectChanged(object: Y.Map<unknown>, field: AiField): number {
  const stored = object.get('revisions');
  const revisions: Record<string, unknown> =
    stored && typeof stored === 'object' ? { ...stored } : {};
  const next = objectRevision(object, field) + 1;
  revisions[field] = next;
  object.set('revisions', revisions);
  return next;
}

function publicAiJob(job: AiJob): PublicAiJob {
  const { actor_id: _actor, actor_role: _role, source_objects: _source, source_fingerprint: _fingerprint, request: _request,
    result: _result, changes, processing_token: _token,
    outbox_attempts: _attempts, next_delivery_at: _delivery, ...visible } = job;
  return {
    ...visible,
    disclosure: `The selected or complete board content is sent to ${aiProvider}.`,
    change_count: changes?.length ?? 0,
    ...(job.state === 'complete' && job.operation === 'diagram' && changes
      ? { diagram_object_ids: changes.flatMap((change) => change.kind === 'created' ? [change.id] : []) } : {}),
    ...(job.state === 'complete' && job.operation === 'summary' && job.result && 'summary' in job.result
      ? { summary: job.result } : {}),
  };
}

function boardFingerprint(doc: Y.Doc, ids?: string[]): string {
  const selected = ids ? new Set(ids) : undefined;
  const objects = readObjects(doc).filter((object) => !selected || selected.has(object.id));
  const revisions = Object.fromEntries(objects.map((object) => {
    const stored = doc.getMap<Y.Map<unknown>>('objects').get(object.id);
    if (!stored) return [object.id, {}];
    const fields = Object.fromEntries(
      [...aiFields, 'deleted'].map((field) => [field, objectRevision(stored, field as AiField)]),
    );
    const architectureKind = objectRevision(stored, 'architectureKind');
    return [object.id, architectureKind ? { ...fields, architectureKind } : fields];
  }));
  return JSON.stringify([objects, revisions]);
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

async function internalAi(
  env: Env, boardId: string, action: string, jobId: string, body?: unknown,
): Promise<Response> {
  const id = boardId.match(/^[a-f0-9]{64}$/) ? env.BOARDS.idFromString(boardId) : null;
  if (!id) return new Response('Invalid board ID', { status: 400 });
  return env.BOARDS.get(id).fetch(`https://board.internal/internal/ai/${action}/${jobId}`, {
    method: 'POST',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
}

export async function processAiQueueMessage(env: Env, message: AiQueueMessage): Promise<void> {
  if (!message || typeof message !== 'object' || typeof message.board_id !== 'string' ||
    typeof message.job_id !== 'string' || !/^[a-f0-9-]{36}$/.test(message.job_id)) {
    throw new Error('Invalid AI queue message');
  }
  const prepared = await internalAi(env, message.board_id, 'prepare', message.job_id);
  if (prepared.status === 204) return;
  if (!prepared.ok) throw new Error(`Unable to prepare AI job: ${prepared.status}`);
  const preparation = await prepared.json<{
    operation: AiOperation; prompts: string[]; processing_token: string; request_prompt?: string;
  }>();
  if (!isAiPreparation(preparation)) throw new Error('AI job preparation was invalid');
  if (!env.AI || !env.AI_MODEL) {
    const failed = await internalAi(env, message.board_id, 'fail', message.job_id, {
      code: 'provider_unavailable', message: 'Workers AI is not configured for this deployment',
      processing_token: preparation.processing_token,
    });
    if (!failed.ok) throw new Error(`Unable to persist AI configuration failure: ${failed.status}`);
    return;
  }
  if (preparation.operation === 'summary' &&
    preparation.prompts.length > maxSummarySourceChunks) {
    const failed = await internalAi(env, message.board_id, 'fail', message.job_id, {
      code: 'summary_work_limit',
      message: `Summary requires more than ${maxSummarySourceChunks} bounded model-input chunks`,
      processing_token: preparation.processing_token,
    });
    if (!failed.ok) throw new Error(`Unable to persist AI work-limit failure: ${failed.status}`);
    return;
  }
  let modelCalls = 0;
  const run = async (prompts: string[]): Promise<{ outputs: unknown[] } | { failure: AiFailure }> => {
    if (modelCalls + prompts.length > maxSummaryModelCalls) return {
      failure: { code: 'summary_work_limit', message: `Summary exceeded the bounded ${maxSummaryModelCalls}-call work limit` },
    };
    modelCalls += prompts.length;
    try {
      const outputs = await Promise.all(prompts.map((prompt) =>
        env.AI!.run(env.AI_MODEL!, {
          messages: [{ role: 'user', content: prompt }],
          response_format: { type: 'json_object' },
          max_tokens: 4096,
        }),
      ));
      return { outputs };
    } catch (error) {
      return { failure: workersAiFailure(error) };
    }
  };
  const initial = await run(preparation.prompts);
  if ('failure' in initial) {
    const failed = await internalAi(env, message.board_id, 'fail', message.job_id, {
      ...initial.failure,
      processing_token: preparation.processing_token,
    });
    if (!failed.ok) throw new Error(`Unable to persist AI provider failure: ${failed.status}`);
    return;
  }
  const { outputs } = initial;
  let output = outputs[0];
  if (preparation.operation === 'summary') {
    if (outputs.length === 1) {
      output = parseAiResult('summary', outputs[0]);
    } else {
      let summaries = outputs.map(parsePartialSummary);
      while (summaries.every((value): value is SummaryResult => value !== null)) {
        const mergePrompts = buildSummaryMergePrompts(summaries, {
          operation: 'summary', prompt: preparation.request_prompt ?? '', consent: true,
        });
        if (mergePrompts.length >= summaries.length) {
          throw new Error('AI summary reduction did not make progress');
        }
        const next = await run(mergePrompts);
        if ('failure' in next) {
          const failed = await internalAi(env, message.board_id, 'fail', message.job_id, {
            ...next.failure,
            processing_token: preparation.processing_token,
          });
          if (!failed.ok) throw new Error(`Unable to persist AI provider failure: ${failed.status}`);
          return;
        }
        const reduced = next.outputs;
        if (reduced.length === 1) {
          output = parseAiResult('summary', reduced[0]);
          summaries = [];
          break;
        }
        summaries = reduced.map(parsePartialSummary);
      }
      if (summaries.some((value) => value === null)) {
        output = null;
      }
    }
    if (!output || typeof output !== 'object' || !('summary' in output)) {
      const failed = await internalAi(env, message.board_id, 'fail', message.job_id, {
        code: 'invalid_output',
        message: 'Provider summary did not match the required schema',
        processing_token: preparation.processing_token,
      });
      if (!failed.ok) throw new Error(`Unable to persist AI summary failure: ${failed.status}`);
      return;
    }
  }
  const applied = await internalAi(env, message.board_id, 'apply', message.job_id, {
    processing_token: preparation.processing_token,
    result: output,
  });
  if (!applied.ok) throw new Error(`Unable to apply AI job: ${applied.status}`);
}

function isAiPreparation(value: unknown): value is {
  operation: AiOperation; prompts: string[]; processing_token: string; request_prompt?: string;
} {
  return !!value && typeof value === 'object' && 'operation' in value &&
    (value.operation === 'cluster' || value.operation === 'diagram' || value.operation === 'summary') &&
    'prompts' in value && Array.isArray(value.prompts) && value.prompts.length > 0 &&
    value.prompts.every((prompt) => typeof prompt === 'string') &&
    'processing_token' in value && typeof value.processing_token === 'string' &&
    (value.operation !== 'summary' || 'request_prompt' in value &&
      typeof value.request_prompt === 'string');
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
    if (url.hostname === 'board.internal' && url.pathname === '/initialize' &&
      request.method === 'POST') {
      return this.initializeBoard(request);
    }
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
    if (url.hostname === 'board.internal' && url.pathname.startsWith('/internal/ai/')) {
      return this.handleInternalAi(request, url);
    }

    if (url.hostname === 'board.internal' && url.pathname === '/access' && request.method === 'GET') {
      const userId = request.headers.get('x-mirro-user-id');
      if (!userId || !/^[a-f0-9-]{36}$/.test(userId)) return new Response('Unauthorized', { status: 401 });
      const role = await this.ctx.storage.get<Role>(principalKey(userId));
      return role ? Response.json({ role }) : new Response('Forbidden', { status: 403 });
    }
    if (url.hostname === 'board.internal' && url.pathname === '/invitations/info' &&
      request.method === 'GET') {
      return this.invitationInfo(request);
    }
    if (url.hostname === 'board.internal' && url.pathname === '/invitations/redeem' &&
      request.method === 'POST') {
      return this.redeemInvitation(request);
    }
    const authorization = request.headers.get('authorization');
    const match = authorization?.match(/^Bearer (.+)$/i);
    const internalUser = request.headers.get('x-mirro-user-id');
    const identity = match
      ? await tokenKey(match[1])
      : internalUser && /^[a-f0-9-]{36}$/i.test(internalUser)
        ? principalKey(internalUser)
        : null;
    const role = identity && await this.ctx.storage.get<Role>(identity);
    if (!identity || !role) return new Response('Unauthorized', { status: 401 });
    const expectedIdentity = request.headers.get('x-mirro-identity');
    if (expectedIdentity !== null && expectedIdentity !== identity) {
      return new Response('Board identity changed', { status: 403 });
    }
    if (url.pathname === '/auth' && request.method === 'GET') return Response.json({ role, user_id: identity });
    if (url.pathname.startsWith('/ai')) {
      return this.handleAi(request, url, identity, role);
    }
    if (url.pathname === '/members' || url.pathname.startsWith('/members/')) {
      return this.handleMembers(request, url, identity, role);
    }
    if (url.pathname === '/invitations' || url.pathname.startsWith('/invitations/')) {
      return this.handleInvitations(request, url, role);
    }
    if (url.pathname === '/mention-members' && request.method === 'GET') {
      return this.serialize(async () => {
        if (!await this.ctx.storage.get<Role>(identity)) return new Response('Unauthorized', { status: 401 });
        return Response.json({ members: await this.listMembers() });
      });
    }
    if (url.pathname === '/notifications' && request.method === 'GET') {
      return this.serialize(async () => {
        if (!await this.ctx.storage.get<Role>(identity)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const notifications = await this.listRecords<BoardNotification>(`notification:${identity}:`);
        return Response.json({
          notifications: notifications.sort((a, b) =>
            b.created_at - a.created_at || a.id.localeCompare(b.id)),
        });
      });
    }
    const notificationMatch = url.pathname.match(
      /^\/notifications\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/read$/,
    );
    if (notificationMatch && request.method === 'POST') {
      return this.serialize(async () => {
        if (!await this.ctx.storage.get<Role>(identity)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const key = `notification:${identity}:${notificationMatch[1]}`;
        const notification = await this.ctx.storage.get<BoardNotification>(key);
        if (!notification) return new Response('Notification not found', { status: 404 });
        if (notification.read_at === undefined) {
          await this.ctx.storage.put(key, { ...notification, read_at: Date.now() });
          return Response.json({ id: notification.id, read: true });
        }
        return Response.json({ id: notification.id, read: true });
      });
    }
    const commentMatch = url.pathname.match(
      /^\/objects\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/comments$/,
    );
    if ((commentMatch || url.pathname === '/comments') && request.method === 'GET') {
      return this.serialize(async () => {
        if (!await this.ctx.storage.get<Role>(identity)) return new Response('Unauthorized', { status: 401 });
        const objectId = commentMatch?.[1];
        if (objectId && !readObjects(this.doc).some((object) => object.id === objectId)) {
          return new Response('Object not found', { status: 404 });
        }
        const comments = await this.listRecords<BoardComment>(objectId ? `comment:${objectId}:` : 'comment:');
        return Response.json({
          comments: comments.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id)),
        });
      });
    }
    if (commentMatch && request.method === 'POST') {
      if (role === 'viewer') return new Response('Forbidden', { status: 403 });
      let value: unknown;
      try {
        const body = await readContentRequest(request);
        if (body.tooLarge) return new Response('Comment request exceeds 256 KiB', { status: 413 });
        value = body.value;
      } catch (error) {
        if (error instanceof SyntaxError) return new Response('Invalid JSON', { status: 400 });
        throw error;
      }
      if (!value || typeof value !== 'object' || !('text' in value) ||
        typeof value.text !== 'string' || !value.text.trim()) {
        return new Response('Invalid comment', { status: 400 });
      }
      const text = value.text.trim();
      const commentId = 'id' in value ? value.id : crypto.randomUUID();
      if (typeof commentId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(commentId)) {
        return new Response('Invalid comment ID', { status: 400 });
      }
      if (new TextEncoder().encode(text).byteLength > maxCommentBytes) {
        return new Response('Comment exceeds 4 KiB', { status: 413 });
      }
      return this.serialize(async () => {
        const currentRole = await this.ctx.storage.get<Role>(identity);
        if (currentRole !== 'owner' && currentRole !== 'editor' && currentRole !== 'commenter') {
          return new Response('Forbidden', { status: 403 });
        }
        const key = `comment:${commentMatch[1]}:${commentId}`;
        const existing = await this.ctx.storage.get<BoardComment>(key);
        if (existing) {
          return existing.author_id === identity && existing.text === text
            ? Response.json(existing)
            : new Response('Comment ID already used', { status: 409 });
        }
        if (!readObjects(this.doc).some((object) => object.id === commentMatch[1])) {
          return new Response('Object not found', { status: 404 });
        }
        const mentioned = mentionIds(text).filter((id) => id !== identity);
        const members = await this.listMembers();
        if (mentioned.some((id) => !members.some((member) => member.id === id))) {
          return new Response('Comment mentions an unknown board member', { status: 400 });
        }
        const commentCount = (await this.listRecords<BoardComment>('comment:')).length;
        if (commentCount >= maxBoardComments) {
          return new Response(commentLimitError, { status: 507 });
        }
        const notificationCount = (await this.listRecords<BoardNotification>('notification:')).length;
        if (notificationCount + mentioned.length > maxBoardNotifications) {
          return new Response(notificationLimitError, { status: 507 });
        }
        const comment: BoardComment = {
          id: commentId,
          object_id: commentMatch[1],
          text,
          author_id: identity,
          author_role: currentRole,
          created_at: Date.now(),
        };
        const records: Record<string, BoardComment | BoardNotification> = {
          [key]: comment,
        };
        for (const recipient of mentioned) {
          const id = crypto.randomUUID();
          records[`notification:${recipient}:${id}`] = {
            id,
            recipient_id: recipient,
            actor_id: identity,
            actor_role: currentRole,
            object_id: comment.object_id,
            comment_id: comment.id,
            created_at: comment.created_at,
          };
        }
        await this.ctx.storage.put(records);
        return Response.json(comment, { status: 201 });
      });
    }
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
        if (deleted) this.broadcast(JSON.stringify({ type: 'history-changed' }));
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
        this.broadcast(JSON.stringify({ type: 'history-changed' }));
        return Response.json({ id });
      });
    }
    const objectMatch = url.pathname.match(/^\/objects\/([a-f0-9-]{36})$/);
    const objectRestore = url.pathname.match(/^\/objects\/([a-f0-9-]{36})\/restore$/);
    if (url.pathname === '/objects' && request.method === 'GET') {
      return Response.json({ objects: readObjects(this.doc) });
    }
    if ((objectMatch && request.method === 'DELETE') || (objectRestore && request.method === 'POST')) {
      if (role !== 'owner' && role !== 'editor') return new Response('Forbidden', { status: 403 });
      let value: unknown;
      try {
        const body = await readContentRequest(request);
        if (body.tooLarge) return new Response('Object request exceeds 256 KiB', { status: 413 });
        value = body.value;
      } catch (error) {
        if (error instanceof SyntaxError) return new Response('Invalid JSON', { status: 400 });
        throw error;
      }
      if (!value || typeof value !== 'object' || !('operationId' in value) ||
        typeof value.operationId !== 'string' ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.operationId)) {
        return new Response('Invalid deletion operation', { status: 400 });
      }
      const expected = 'expected' in value ? value.expected : undefined;
      if (objectMatch && (!isObjectInput(expected) || !('id' in expected) || expected.id !== objectMatch[1])) {
        return new Response('Invalid object precondition', { status: 400 });
      }
      const id = (objectMatch ?? objectRestore)![1];
      const operationId = value.operationId;
      return this.serialize(() => this.setObjectDeleted(id, identity, operationId, !!objectMatch, expected));
    }
    if (
      !(url.pathname === '/objects' && request.method === 'POST') &&
      !(objectMatch && request.method === 'PATCH')
    ) return new Response('Not found', { status: 404 });
    if (role !== 'owner' && role !== 'editor') return new Response('Forbidden', { status: 403 });
    const intent = request.headers.get('idempotency-key');
    if (intent !== null && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(intent)) {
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
    let expected: Record<string, unknown> | undefined;
    const expectedHeader = request.headers.get('x-mirro-expected');
    if (expectedHeader) {
      try {
        expected = JSON.parse(expectedHeader);
      } catch (error) {
        if (error instanceof SyntaxError) return new Response('Invalid object precondition', { status: 400 });
        throw error;
      }
      if (!expected || typeof expected !== 'object' || Array.isArray(expected)) {
        return new Response('Invalid object precondition', { status: 400 });
      }
    }
    return this.serialize(() => this.mutate(
      id, Boolean(objectMatch), input, identity, intent, recovery === 'true', expected,
    ));
  }

  private async initializeBoard(request: Request): Promise<Response> {
    if (await this.ctx.storage.get('initialized')) return new Response('Already initialized', { status: 409 });
    let body: unknown;
    try {
      body = await request.json();
    } catch (error) {
      if (error instanceof SyntaxError) return new Response('Invalid JSON', { status: 400 });
      throw error;
    }
    if (!body || typeof body !== 'object' || !('owner_id' in body) ||
      typeof body.owner_id !== 'string' || !/^[a-f0-9-]{36}$/.test(body.owner_id) ||
      !('workspace_id' in body) || typeof body.workspace_id !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(body.workspace_id)) {
      return new Response('Invalid board initialization', { status: 400 });
    }
    await this.ctx.storage.put({
      initialized: true,
      workspace_id: body.workspace_id,
      [principalKey(body.owner_id)]: 'owner',
    });
    return new Response(null, { status: 204 });
  }

  private async invitationInfo(request: Request): Promise<Response> {
    const secret = request.headers.get('x-mirro-invitation-secret');
    if (!secret) return new Response('Invitation not found', { status: 404 });
    const hash = await tokenKey(secret);
    const invitation = (await this.listRecords<Invitation>('invitation:'))
      .find((item) => item.secret_hash === hash);
    if (!invitation || invitation.revoked_at !== undefined || invitation.expires_at <= Date.now()) {
      return new Response('Invitation not found', { status: 404 });
    }
    return Response.json({
      role: invitation.role, expires_at: invitation.expires_at,
    }, { headers: { 'cache-control': 'no-store' } });
  }

  private async redeemInvitation(request: Request): Promise<Response> {
    const userId = request.headers.get('x-mirro-user-id');
    let secretBody: { secret?: unknown };
    try {
      secretBody = await request.json<{ secret?: unknown }>();
    } catch (error) {
      if (error instanceof SyntaxError) return new Response('Invalid JSON', { status: 400 });
      throw error;
    }
    if (!userId || !/^[a-f0-9-]{36}$/.test(userId) ||
      typeof secretBody.secret !== 'string') {
      return new Response('Invalid invitation', { status: 400 });
    }
    const hash = await tokenKey(secretBody.secret);
    return this.serialize(async () => {
      const invitation = (await this.listRecords<Invitation>('invitation:'))
        .find((item) => item.secret_hash === hash);
      if (!invitation || invitation.revoked_at !== undefined || invitation.expires_at <= Date.now()) {
        return new Response('Invitation not found', { status: 404 });
      }
      const identity = principalKey(userId);
      const current = await this.ctx.storage.get<Role>(identity);
      const role = current && roleRank[current] >= roleRank[invitation.role] ? current : invitation.role;
      if (current !== role) await this.ctx.storage.put(identity, role);
      return Response.json({ role });
    });
  }

  private async handleMembers(
    request: Request, url: URL, identity: string, role: Role,
  ): Promise<Response> {
    if (role !== 'owner') return new Response('Forbidden', { status: 403 });
    const members = url.pathname.match(/^\/members\/([a-f0-9-]{36})$/);
    if (url.pathname === '/members' && request.method === 'GET') {
      const stored = await this.ctx.storage.list<Role>({ prefix: 'user:' });
      return Response.json({
        members: Array.from(stored, ([key, value]) => ({ user_id: key.slice(5), role: value }))
          .sort((a, b) => a.user_id.localeCompare(b.user_id)),
      });
    }
    if (!members || (request.method !== 'PUT' && request.method !== 'DELETE')) {
      return new Response('Not found', { status: 404 });
    }
    const targetIdentity = principalKey(members[1]);
    return this.serialize(async () => {
      if (await this.ctx.storage.get<Role>(identity) !== 'owner') {
        return new Response('Forbidden', { status: 403 });
      }
      const current = await this.ctx.storage.get<Role>(targetIdentity);
      if (request.method === 'DELETE') {
        if (!current) return new Response('Member not found', { status: 404 });
        if (current === 'owner' && await this.ownerCount() === 1) {
          return new Response('Board must retain at least one owner', { status: 409 });
        }
        await this.ctx.storage.delete(targetIdentity);
        this.closeMemberSockets(targetIdentity);
        return new Response(null, { status: 204 });
      }
      let body: { role?: unknown };
      try {
        body = await request.json<{ role?: unknown }>();
      } catch (error) {
        if (error instanceof SyntaxError) return new Response('Invalid JSON', { status: 400 });
        throw error;
      }
      if (!isRole(body.role)) return new Response('Invalid board role', { status: 400 });
      if (current === 'owner' && body.role !== 'owner' && await this.ownerCount() === 1) {
        return new Response('Board must retain at least one owner', { status: 409 });
      }
      await this.ctx.storage.put(targetIdentity, body.role);
      if (targetIdentity !== identity) this.closeMemberSockets(targetIdentity);
      return Response.json({ user_id: members[1], role: body.role });
    });
  }

  private async handleInvitations(
    request: Request, url: URL, role: Role,
  ): Promise<Response> {
    if (role !== 'owner') return new Response('Forbidden', { status: 403 });
    if (url.pathname === '/invitations' && request.method === 'GET') {
      const invitations = (await this.listRecords<Invitation>('invitation:'))
        .map(({ secret_hash: _secret, ...item }) => item)
        .sort((a, b) => b.created_at - a.created_at);
      return Response.json({ invitations });
    }
    if (url.pathname === '/invitations' && request.method === 'POST') {
      let body: { role?: unknown; lifetime_days?: unknown };
      try {
        body = await request.json<{ role?: unknown; lifetime_days?: unknown }>();
      } catch (error) {
        if (error instanceof SyntaxError) return new Response('Invalid JSON', { status: 400 });
        throw error;
      }
      if (body.role !== 'editor' && body.role !== 'commenter' && body.role !== 'viewer') {
        return new Response('Invitation role must be editor, commenter, or viewer', { status: 400 });
      }
      const days = body.lifetime_days === undefined ? 7 : body.lifetime_days;
      if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 30) {
        return new Response('Invitation lifetime must be between 1 and 30 days', { status: 400 });
      }
      const id = crypto.randomUUID();
      const secret = crypto.randomUUID() + crypto.randomUUID();
      const invitation: Invitation = {
        id, secret_hash: await tokenKey(secret), role: body.role,
        created_at: Date.now(),
        expires_at: Date.now() + days * 24 * 60 * 60 * 1000,
      };
      await this.ctx.storage.put(`invitation:${id}`, invitation);
      return Response.json({
        token: `${this.ctx.id.toString()}.${secret}`,
        id, role: body.role, expires_at: invitation.expires_at,
      }, { status: 201 });
    }
    const invitation = url.pathname.match(/^\/invitations\/([a-f0-9-]{36})$/);
    if (invitation && request.method === 'DELETE') {
      return this.serialize(async () => {
        const key = `invitation:${invitation[1]}`;
        const current = await this.ctx.storage.get<Invitation>(key);
        if (!current) return new Response('Invitation not found', { status: 404 });
        if (current.revoked_at === undefined) {
          await this.ctx.storage.put(key, { ...current, revoked_at: Date.now() });
        }
        return new Response(null, { status: 204 });
      });
    }
    return new Response('Not found', { status: 404 });
  }

  private async ownerCount(): Promise<number> {
    const roles = await this.ctx.storage.list<Role>();
    return Array.from(roles.values()).filter((role) => role === 'owner').length;
  }

  private closeMemberSockets(identity: string): void {
    for (const socket of this.ctx.getWebSockets()) {
      const presence: Presence = socket.deserializeAttachment();
      if (presence.identity === identity) socket.close(4403, 'Board access changed');
    }
  }

  private async handleAi(
    request: Request, url: URL, identity: string, role: Role,
  ): Promise<Response> {
    const jobMatch = url.pathname.match(/^\/ai\/([a-f0-9-]{36})(\/undo)?$/);
    if (url.pathname === '/ai' && request.method === 'POST') {
      if (role !== 'owner' && role !== 'editor') return new Response('Forbidden', { status: 403 });
      const id = request.headers.get('idempotency-key');
      if (!id || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) {
        return new Response('Invalid idempotency key', { status: 400 });
      }
      let body: unknown;
      try {
        const parsed = await readContentRequest(request);
        if (parsed.tooLarge) return new Response('AI request exceeds 256 KiB', { status: 413 });
        body = parsed.value;
      } catch (error) {
        if (error instanceof SyntaxError) return new Response('Invalid JSON', { status: 400 });
        throw error;
      }
      const input = validateAiCreateInput(body);
      if (!input) return new Response('Invalid AI request or missing provider disclosure consent', { status: 400 });
      return this.serialize(async () => {
        const existing = await this.ctx.storage.get<AiJob>(aiJobKey(id));
        const serializedRequest = JSON.stringify(input);
        if (existing) {
          if (existing.actor_id !== identity || JSON.stringify(existing.request) !== serializedRequest) {
            return new Response('Idempotency key already used', { status: 409 });
          }
          return Response.json(publicAiJob(existing), { status: 200 });
        }
        const objects = readObjects(this.doc);
        let source = objects;
        if (input.operation === 'cluster') {
          const selected = new Set(input.selected_ids);
          source = objects.filter((object) => selected.has(object.id));
          if (source.length !== selected.size || source.some((object) => object.type !== 'sticky')) {
            return new Response('All selected objects must exist and be stickies', { status: 409 });
          }
        }
        let prompts: string[];
        try {
          prompts = input.operation === 'summary'
            ? buildSummaryPrompts(source, input)
            : [buildPrompt(input.operation, source, input)];
        } catch (error) {
          if (error instanceof SummaryWorkLimitError) {
            return new Response(error.message, { status: 413 });
          }
          return new Response('Unable to bound AI input at 64 KiB', { status: 413 });
        }
        if (prompts.some((prompt) => new TextEncoder().encode(prompt).byteLength > maxAiInputBytes)) {
          return new Response('AI input exceeds 64 KiB', { status: 413 });
        }
        const now = Date.now();
        let sourceFingerprint: string;
        try {
          sourceFingerprint = boardFingerprint(
            this.doc, input.operation === 'cluster' ? input.selected_ids : undefined,
          );
        } catch (error) {
          if (error instanceof InvalidRevisionMetadata) {
            return new Response('Board revision metadata is uncertain; AI operation rejected', { status: 409 });
          }
          throw error;
        }
        const job: AiJob = {
          id, operation: input.operation, state: 'queued', actor_id: identity, actor_role: role,
          request: input, provider: aiProvider, created_at: now, updated_at: now, source_objects: source,
          source_fingerprint: sourceFingerprint,
          outbox_attempts: 0,
          next_delivery_at: now + aiOutboxRetryMs,
          processing_attempts: 0,
        };
        await this.armAiAlarm(job.next_delivery_at);
        await this.ctx.storage.put(aiJobKey(id), job);
        return Response.json(publicAiJob(job), { status: 202 });
      });
    }
    if (!jobMatch) return new Response('Not found', { status: 404 });
    if (request.method === 'GET' && !jobMatch[2]) {
      const job = await this.ctx.storage.get<AiJob>(aiJobKey(jobMatch[1]));
      return job ? Response.json(publicAiJob(job)) : new Response('AI job not found', { status: 404 });
    }
    if (request.method === 'POST' && jobMatch[2] === '/undo') {
      if (role !== 'owner' && role !== 'editor') return new Response('Forbidden', { status: 403 });
      return this.serialize(() => this.undoAi(jobMatch[1]));
    }
    return new Response('Not found', { status: 404 });
  }

  private async handleInternalAi(request: Request, url: URL): Promise<Response> {
    const match = url.pathname.match(/^\/internal\/ai\/(prepare|apply|fail)\/([a-f0-9-]{36})$/);
    if (!match || request.method !== 'POST') return new Response('Not found', { status: 404 });
    let body: unknown;
    try {
      body = request.body ? await request.json() : {};
    } catch (error) {
      if (error instanceof SyntaxError) return new Response('Invalid JSON', { status: 400 });
      throw error;
    }
    if (match[1] === 'prepare') return this.serialize(async () => {
      const job = await this.ctx.storage.get<AiJob>(aiJobKey(match[2]));
      if (!job) return new Response('AI job not found', { status: 404 });
      if (job.state === 'complete' || job.state === 'failed') return new Response(null, { status: 204 });
      if (job.state === 'running' || job.state === 'applying') return new Response(null, { status: 204 });
      if (job.processing_attempts >= maxAiProcessingAttempts) {
        return this.failAiJob(job, {
          code: 'processing_exhausted',
          message: 'AI processing exceeded the bounded retry budget',
        });
      }
      const currentRole = await this.ctx.storage.get<Role>(job.actor_id);
      if (currentRole !== 'owner' && currentRole !== 'editor') {
        return this.failAiJob(job, { code: 'permission_revoked', message: 'AI initiator no longer has edit access' });
      }
      const running: AiJob = {
        ...job, state: 'running', processing_attempts: job.processing_attempts + 1,
        processing_token: crypto.randomUUID(), next_delivery_at: Date.now() + aiProcessingLeaseMs,
        updated_at: Date.now(),
      };
      await this.armAiAlarm(running.next_delivery_at);
      await this.ctx.storage.put(aiJobKey(job.id), running);
      return Response.json({
        operation: job.operation,
        prompts: job.operation === 'summary'
          ? buildSummaryPrompts(job.source_objects, job.request)
          : [buildPrompt(job.operation, job.source_objects, job.request)],
        processing_token: running.processing_token,
        ...(job.request.operation === 'summary' ? { request_prompt: job.request.prompt } : {}),
      });
    });
    if (match[1] === 'fail') {
      if (!body || typeof body !== 'object' || !('code' in body) || typeof body.code !== 'string' ||
        !('message' in body) || typeof body.message !== 'string') {
        return new Response('Invalid AI failure', { status: 400 });
      }
      const failure = { code: body.code.slice(0, 80), message: body.message.slice(0, 500) };
      return this.serialize(async () => {
        const job = await this.ctx.storage.get<AiJob>(aiJobKey(match[2]));
        if (!job) return new Response('AI job not found', { status: 404 });
        if (job.state === 'complete' || job.state === 'failed') return new Response(null, { status: 204 });
        if (job.state !== 'running' || !('processing_token' in body) ||
          body.processing_token !== job.processing_token) {
          return new Response(null, { status: 204 });
        }
        return this.failAiJob(job, failure);
      });
    }
    return this.serialize(async () => {
      const job = await this.ctx.storage.get<AiJob>(aiJobKey(match[2]));
      if (!job) return new Response('AI job not found', { status: 404 });
      if (job.state === 'complete' || job.state === 'failed') return new Response(null, { status: 204 });
      if (job.state !== 'running' || !body || typeof body !== 'object' ||
        !('processing_token' in body) || !('result' in body) ||
        body.processing_token !== job.processing_token) {
        return new Response(null, { status: 204 });
      }
      const currentRole = await this.ctx.storage.get<Role>(job.actor_id);
      if (currentRole !== 'owner' && currentRole !== 'editor') {
        return this.failAiJob(job, { code: 'permission_revoked', message: 'AI initiator no longer has edit access' });
      }
      const selectedIds = job.request.operation === 'cluster' ? job.request.selected_ids : [];
      const result = parseAiResult(job.operation, body.result, selectedIds);
      if (!result) {
        return this.failAiJob(job, { code: 'invalid_output', message: 'Provider output did not match the required schema' });
      }
      const applying: AiJob = { ...job, state: 'applying', updated_at: Date.now() };
      await this.armAiAlarm(applying.next_delivery_at);
      await this.ctx.storage.put(aiJobKey(job.id), applying);
      return this.applyAi(applying, result);
    });
  }

  private async failAiJob(job: AiJob, failure: AiFailure): Promise<Response> {
    const failed: AiJob = { ...job, state: 'failed', failure, updated_at: Date.now() };
    await this.armAiAlarm(job.next_delivery_at);
    await this.ctx.storage.put(aiJobKey(job.id), failed);
    await this.armAiAlarmFromJobs();
    return new Response(null, { status: 204 });
  }

  private async armAiAlarm(deadline: number): Promise<void> {
    const scheduled = await this.ctx.storage.getAlarm();
    if (scheduled === null || deadline < scheduled) {
      await this.ctx.storage.setAlarm(Math.max(deadline, Date.now() + 1));
    }
  }

  private async armAiAlarmFromJobs(excludeId?: string): Promise<number | null> {
    const jobs = await this.listRecords<AiJob>('ai-job:');
    const pending = jobs.filter((job) => job.id !== excludeId &&
      (job.state === 'queued' || job.state === 'running' || job.state === 'applying'));
    if (!pending.length) return null;
    const deadline = Math.min(...pending.map((job) => job.next_delivery_at));
    await this.armAiAlarm(deadline);
    return deadline;
  }

  async alarm(): Promise<void> {
    const deliveries = await this.serialize(() => this.runAiAlarmTransitions());
    for (const delivery of deliveries) {
      if (!this.env.AI_QUEUE) {
        console.error('Queued AI job cannot be delivered because AI_QUEUE is unavailable', delivery.job_id);
        continue;
      }
      try {
        await this.env.AI_QUEUE.send(delivery);
      } catch (error) {
        console.error('AI outbox delivery failed; retry is durably scheduled', error);
      }
    }
  }

  private async runAiAlarmTransitions(): Promise<AiQueueMessage[]> {
    const jobs = await this.listRecords<AiJob>('ai-job:');
    const now = Date.now();
    const deliveries: AiQueueMessage[] = [];
    for (const job of jobs) {
      if ((job.state !== 'queued' && job.state !== 'running' && job.state !== 'applying') ||
        job.next_delivery_at > now) continue;
      if ((job.state === 'running' || job.state === 'applying') &&
        job.processing_attempts >= maxAiProcessingAttempts) {
        await this.failAiJob(job, {
          code: 'processing_exhausted',
          message: 'AI processing did not complete after the bounded retry budget',
        });
        continue;
      }
      if (job.state === 'queued' && job.outbox_attempts >= maxAiOutboxAttempts) {
        await this.failAiJob(job, {
          code: 'queue_delivery_exhausted',
          message: 'AI queue delivery did not begin processing after the bounded retry budget',
        });
        continue;
      }
      const attempts = job.outbox_attempts + 1;
      const delayed: AiJob = {
        ...job,
        state: job.state === 'running' || job.state === 'applying' ? 'queued' : job.state,
        outbox_attempts: attempts,
        next_delivery_at: now + Math.min(aiOutboxRetryMs * (2 ** Math.min(attempts - 1, 5)), maxAiOutboxRetryMs),
        updated_at: now,
      };
      const remainingDeadline = jobs
        .filter((candidate) => candidate.id !== job.id &&
          (candidate.state === 'queued' || candidate.state === 'running' || candidate.state === 'applying'))
        .map((candidate) => candidate.next_delivery_at);
      await this.armAiAlarm(Math.min(delayed.next_delivery_at, ...remainingDeadline));
      await this.ctx.storage.put(aiJobKey(job.id), delayed);
      deliveries.push({ board_id: this.ctx.id.toString(), job_id: job.id });
    }
    await this.armAiAlarmFromJobs();
    return deliveries;
  }

  private async applyAi(job: AiJob, result: AiResult): Promise<Response> {
    const ids = job.operation === 'cluster' ? job.source_objects.map((object) => object.id) : undefined;
    let currentFingerprint: string;
    try {
      currentFingerprint = boardFingerprint(this.doc, ids);
    } catch (error) {
      if (error instanceof InvalidRevisionMetadata) {
        return this.failAiJob(job, {
          code: 'uncertain_attribution', message: 'Board revision metadata is malformed',
        });
      }
      throw error;
    }
    if (currentFingerprint !== job.source_fingerprint) {
      return this.failAiJob(job, {
        code: 'stale_input', message: 'The source board content changed while the AI job was running',
      });
    }
    const candidate = new Y.Doc();
    Y.applyUpdate(candidate, Y.encodeStateAsUpdate(this.doc));
    const changes: AiChange[] = [];
    const candidateObjects = candidate.getMap<Y.Map<unknown>>('objects');
    const existing = readObjects(candidate);
    const left = existing.length ? Math.min(...existing.map((object) => object.x)) : 0;
    const top = existing.length ? Math.min(...existing.map((object) => object.y)) : 0;
    const right = existing.length ? Math.max(...existing.map((object) => object.x + object.w)) + 160 : 0;
    const addCreated = (id: string, input: ObjectInput): void => {
      addObject(candidate, id, input);
      const object = candidateObjects.get(id);
      if (!object) throw new Error('Created AI object disappeared');
      const revisions: Record<string, number> = {};
      for (const field of aiFields) revisions[field] = markObjectChanged(object, field);
      revisions.architectureKind = markObjectChanged(object, 'architectureKind');
      revisions.deleted = objectRevision(object, 'deleted');
      changes.push({ kind: 'created', id, revisions });
    };
    candidate.transact(() => {
      if (job.operation === 'cluster') {
        if (!('themes' in result)) throw new Error('AI operation result mismatch');
        const byId = new Map(job.source_objects.map((object) => [object.id, object]));
        let rowY = 0;
        (result as ClusterResult).themes.forEach((theme, themeIndex) => {
          const rowX = left;
          const groupY = top + rowY;
          addCreated(crypto.randomUUID(), {
            type: 'text', x: rowX, y: groupY - 56, w: 420, h: 44, text: theme.label,
          });
          let offset = 0;
          for (const id of theme.item_ids) {
            const before = byId.get(id);
            const object = candidateObjects.get(id);
            if (!before || !object || object.get('deleted') === true) {
              throw new Error('Cluster source object disappeared');
            }
            const x = rowX + offset;
            const y = groupY;
            const oldPosition = object.get('position');
            if (!oldPosition || typeof oldPosition !== 'object' ||
              !('x' in oldPosition) || !('y' in oldPosition) ||
              oldPosition.x !== before.x || oldPosition.y !== before.y) {
              throw new Error('Cluster source position changed');
            }
            object.set('position', { x, y });
            const afterRevision = markObjectChanged(object, 'position');
            changes.push({
              kind: 'field', id, field: 'position', before: { x: before.x, y: before.y },
              after_revision: afterRevision, lifecycle_revision: objectRevision(object, 'deleted'),
            });
            offset += before.w + 32;
          }
          rowY += 48 + Math.max(...theme.item_ids.map((id) => byId.get(id)?.h ?? 0)) + 64;
          void themeIndex;
        });
        return;
      }
      if (job.operation === 'diagram') {
        if ('objects' in result) {
          for (const object of result.objects) addCreated(crypto.randomUUID(), object);
          return;
        }
        if (!('nodes' in result)) throw new Error('AI operation result mismatch');
        const depth = new Map<string, number>();
        for (const node of result.nodes) {
          // Return edges must not pull a later component ahead of the request flow.
          const parents = result.edges.filter((edge) => edge.to === node.id && depth.has(edge.from));
          depth.set(node.id, parents.length ? Math.max(...parents.map((edge) => depth.get(edge.from)! + 1)) : 0);
        }
        const columns = new Map<number, typeof result.nodes>();
        for (const node of result.nodes) {
          const column = depth.get(node.id) ?? 0;
          columns.set(column, [...(columns.get(column) ?? []), node]);
        }
        const nodes = new Map<string, { id: string; x: number; y: number }>();
        for (const [column, group] of columns) {
          group.forEach((node, row) => {
            const x = right + column * 380;
            const y = top + (row - (group.length - 1) / 2) * 200;
            const id = crypto.randomUUID();
            nodes.set(node.id, { id, x, y });
            addCreated(id, { type: 'rect', x, y, w: 200, h: 80, text: node.label, architectureKind: node.kind });
          });
        }
        const connections = new Map<string, { from: string; to: string; labels: string[] }>();
        for (const edge of result.edges) {
          const key = `${edge.from}:${edge.to}`;
          const connection = connections.get(key) ?? { from: edge.from, to: edge.to, labels: [] };
          if (edge.label && !connection.labels.includes(edge.label)) connection.labels.push(edge.label);
          connections.set(key, connection);
        }
        for (const connection of connections.values()) {
          const from = nodes.get(connection.from)!;
          const to = nodes.get(connection.to)!;
          addCreated(crypto.randomUUID(), {
            type: 'connector', x: from.x + 100, y: from.y + 40,
            w: Math.max(1, Math.abs(to.x - from.x)), h: Math.max(1, Math.abs(to.y - from.y)),
            text: connection.labels.join('\n'), startId: from.id, endId: to.id,
          });
        }
        return;
      }
      if (!('summary' in result)) throw new Error('AI operation result mismatch');
      const textHeight = (text: string, charsPerLine: number) => 40 + 24 * text.split('\n')
        .reduce((lines, line) => lines + Math.max(1, Math.ceil(line.length / charsPerLine)), 0);
      const summaryHeight = Math.max(120, textHeight(result.summary, 45));
      addCreated(crypto.randomUUID(), {
        type: 'text', x: right, y: top, w: 800, h: summaryHeight, text: result.summary,
      });
      let actionY = top + summaryHeight + 40;
      for (let index = 0; index < result.action_items.length; index += 3) {
        const row = result.action_items.slice(index, index + 3);
        const height = Math.max(150, ...row.map((item) => textHeight(item, 16)));
        row.forEach((item, column) => addCreated(crypto.randomUUID(), {
          type: 'sticky', x: right + column * 280, y: actionY, w: 260, h: height, text: item,
        }));
        actionY += height + 40;
      }
    });
    const complete: AiJob = {
      ...job, state: 'complete', result, changes, updated_at: Date.now(),
    };
    const failure = await this.commit(candidate, { [aiJobKey(job.id)]: complete });
    if (failure) {
      return this.failAiJob(job, { code: 'board_limit', message: 'AI result exceeded board storage limits' });
    }
    return new Response(null, { status: 204 });
  }

  private async undoAi(id: string): Promise<Response> {
    const job = await this.ctx.storage.get<AiJob>(aiJobKey(id));
    if (!job) return new Response('AI job not found', { status: 404 });
    if (job.state !== 'complete' || !job.changes) return new Response('AI job is not complete', { status: 409 });
    const changes = job.changes;
    if (job.undone_at) return Response.json({ id, status: 'undone', skipped: job.skipped ?? [] });
    const candidate = new Y.Doc();
    Y.applyUpdate(candidate, Y.encodeStateAsUpdate(this.doc));
    const objects = candidate.getMap<Y.Map<unknown>>('objects');
    const skipped: string[] = [];
    candidate.transact(() => {
      for (const change of [...changes].reverse()) {
        const object = objects.get(change.id);
        if (!object || object.get('deleted') === true) {
          skipped.push(`${change.id}: object was deleted or is unavailable`);
          continue;
        }
        if (change.kind === 'field') {
          let currentRevision: number;
          let lifecycleRevision: number;
          try {
            currentRevision = objectRevision(object, change.field);
            lifecycleRevision = objectRevision(object, 'deleted');
          } catch (error) {
            if (!(error instanceof InvalidRevisionMetadata)) throw error;
            skipped.push(`${change.id}: revision metadata is uncertain`);
            continue;
          }
          if (lifecycleRevision !== change.lifecycle_revision) {
            skipped.push(`${change.id}: lifecycle changed after the AI operation`);
            continue;
          }
          if (currentRevision !== change.after_revision) {
            skipped.push(`${change.id}: position changed after the AI operation`);
            continue;
          }
          object.set('position', change.before);
          markObjectChanged(object, 'position');
          continue;
        }
        let untouched: boolean;
        try {
          untouched = aiFields.every((field) => objectRevision(object, field) === change.revisions[field]) &&
            objectRevision(object, 'architectureKind') === (change.revisions.architectureKind ?? 0) &&
            objectRevision(object, 'deleted') === change.revisions.deleted;
        } catch (error) {
          if (!(error instanceof InvalidRevisionMetadata)) throw error;
          skipped.push(`${change.id}: revision metadata is uncertain`);
          continue;
        }
        if (!untouched) {
          skipped.push(`${change.id}: created object was subsequently edited`);
          continue;
        }
        if ([...objects].some(([otherId, other]) => otherId !== change.id && other.get('deleted') !== true &&
          ['startId', 'endId', 'frameId'].some((field) => other.get(field) === change.id))) {
          skipped.push(`${change.id}: created object is referenced by another object`);
          continue;
        }
        object.set('deleted', true);
        object.set('deletion_origin', 'ai-undo');
        markObjectChanged(object, 'deleted');
      }
    });
    const undone: AiJob = { ...job, undone_at: Date.now(), skipped, updated_at: Date.now() };
    const failure = await this.commit(candidate, { [aiJobKey(id)]: undone });
    if (failure) return failure;
    return Response.json({ id, status: 'undone', skipped });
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

  private async listMembers(): Promise<BoardMember[]> {
    const members: BoardMember[] = [];
    for (const prefix of ['token:', 'user:']) {
      let startAfter: string | undefined;
      while (true) {
        const batch = await this.ctx.storage.list<Role>({
          prefix, limit: 1000, ...(startAfter ? { startAfter } : {}),
        });
        for (const [id, role] of batch) {
          if (role !== 'owner' && role !== 'editor' && role !== 'commenter' && role !== 'viewer') {
            throw new Error('Invalid stored board role');
          }
          members.push({ id, role });
        }
        if (batch.size < 1000) break;
        startAfter = Array.from(batch.keys()).at(-1);
      }
    }
    return members.sort((a, b) => a.role.localeCompare(b.role) || a.id.localeCompare(b.id));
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
            markObjectChanged(object, 'deleted');
          }
          continue;
        }
        remaining.delete(objectId);
        if (object.get('deleted') === true) {
          object.set('deleted', false);
          object.delete('deletion_origin');
          markObjectChanged(object, 'deleted');
        }
        if (object.get('type') !== target.type) {
          object.set('type', target.type);
          markObjectChanged(object, 'type');
        }
        const position = object.get('position');
        if (!position || typeof position !== 'object' || !('x' in position) || !('y' in position)) {
          throw new Error('Invalid stored board position');
        }
        if (position.x !== target.x || position.y !== target.y) {
          object.set('position', { x: target.x, y: target.y });
          markObjectChanged(object, 'position');
        }
        if (object.get('w') !== target.w) {
          object.set('w', target.w);
          markObjectChanged(object, 'w');
        }
        if (object.get('h') !== target.h) {
          object.set('h', target.h);
          markObjectChanged(object, 'h');
        }
        const text = object.get('text');
        if (!(text instanceof Y.Text)) throw new Error('Invalid stored board text');
        if (text.toString() !== target.text) {
          text.delete(0, text.length);
          text.insert(0, target.text);
          markObjectChanged(object, 'text');
        }
        for (const field of ['startId', 'endId', 'frameId', 'startPoint', 'endPoint'] as const) {
          if (target[field] === undefined) object.delete(field);
          else object.set(field, target[field]);
        }
        if (target.architectureKind === undefined && object.has('architectureKind')) {
          object.delete('architectureKind');
          markObjectChanged(object, 'architectureKind');
        } else if (target.architectureKind !== undefined &&
          object.get('architectureKind') !== target.architectureKind) {
          object.set('architectureKind', target.architectureKind);
          markObjectChanged(object, 'architectureKind');
        }
        for (const field of ['start_detached_by', 'end_detached_by', 'frame_detached_by']) object.delete(field);
      }
      for (const object of remaining.values()) addObject(candidate, object.id, object);
    });
    const restore: Restore = {
      id: crypto.randomUUID(), version_id: id, actor_id: actor, actor_role: role, created_at: Date.now(),
    };
    const failure = await this.commit(candidate, { [`restore:${restore.id}`]: restore });
    if (failure) return failure;
    this.broadcast(JSON.stringify({ type: 'history-changed' }));
    return Response.json({ id: restore.id });
  }

  private async setObjectDeleted(
    id: string, actor: string, operationId: string, deleted: boolean, expected: unknown,
  ): Promise<Response> {
    const role = await this.ctx.storage.get<Role>(actor);
    if (role !== 'owner' && role !== 'editor') return new Response('Forbidden', { status: 403 });
    const receiptKey = `lifecycle:${actor}:${operationId}:${deleted ? 'delete' : 'restore'}`;
    const receipt = { id, expected: JSON.stringify(expected ?? null) };
    const previous = await this.ctx.storage.get<typeof receipt>(receiptKey);
    if (previous) {
      return previous.id === receipt.id && previous.expected === receipt.expected
        ? Response.json({ id }) : new Response('Operation ID already used', { status: 409 });
    }
    const stored = this.doc.getMap<Y.Map<unknown>>('objects').get(id);
    const origin = `manual:${actor}:${operationId}`;
    if (!stored) return new Response('Object not found', { status: 404 });
    const visible = readObjects(this.doc);
    const current = visible.find((object) => object.id === id);
    if (deleted) {
      if (!current) return new Response('Object not found', { status: 404 });
      const fields = ['id', 'type', 'x', 'y', 'w', 'h', 'text', 'architectureKind',
        'startId', 'endId', 'frameId',
        'startPoint', 'endPoint'] as const;
      if (!expected || typeof expected !== 'object' ||
        fields.some((field) => JSON.stringify(current[field] ?? null) !==
          JSON.stringify((expected as Record<string, unknown>)[field] ?? null))) {
        return new Response('Object changed after selection', { status: 409 });
      }
    } else if (stored.get('deleted') !== true || stored.get('deletion_origin') !== origin) {
      return new Response('Deletion changed after the operation', { status: 409 });
    }
    const candidate = new Y.Doc();
    Y.applyUpdate(candidate, Y.encodeStateAsUpdate(this.doc));
    const all = candidate.getMap<Y.Map<unknown>>('objects');
    const target = all.get(id);
    if (!target) throw new Error('Stored board object disappeared');
    const byId = new Map(visible.map((object) => [object.id, object]));
    candidate.transact(() => {
      target.set('deleted', deleted);
      if (deleted) target.set('deletion_origin', origin);
      else target.delete('deletion_origin');
      markObjectChanged(target, 'deleted');
      for (const [otherId, other] of all) {
        if (otherId === id) continue;
        if (deleted) {
          const currentOther = byId.get(otherId);
          if (!currentOther) continue;
          if (currentOther.type === 'connector') {
            const [x1, y1, x2, y2] = connectorPoints(currentOther, byId);
            for (const [field, point, marker] of [
              ['startId', { x: x1, y: y1 }, 'start_detached_by'],
              ['endId', { x: x2, y: y2 }, 'end_detached_by'],
            ] as const) {
              if (other.get(field) !== id) continue;
              other.delete(field);
              other.set(field === 'startId' ? 'startPoint' : 'endPoint', point);
              other.set(marker, origin);
            }
          }
          if (other.get('frameId') === id) {
            other.delete('frameId');
            other.set('frame_detached_by', origin);
          }
        } else {
          for (const [field, marker, point] of [
            ['startId', 'start_detached_by', 'startPoint'],
            ['endId', 'end_detached_by', 'endPoint'],
            ['frameId', 'frame_detached_by', null],
          ] as const) {
            if (other.get(marker) !== origin) continue;
            if (!other.has(field) &&
              (field === 'frameId' ? target.get('type') === 'frame' : other.get('type') === 'connector')) {
              other.set(field, id);
              if (point) other.delete(point);
            }
            other.delete(marker);
          }
        }
      }
    });
    if (!hasValidReferences(candidate)) {
      candidate.destroy();
      return new Response('Object references changed after deletion', { status: 409 });
    }
    return (await this.commit(candidate, { [receiptKey]: receipt })) ?? Response.json({ id });
  }

  private async mutate(
    id: string, patch: boolean, input: unknown, actor: string, intentId: string | null, recover: boolean,
    expected?: Record<string, unknown>,
  ): Promise<Response> {
    const currentRole = await this.ctx.storage.get<Role>(actor);
    if (currentRole !== 'owner' && currentRole !== 'editor') {
      return new Response('Forbidden', { status: 403 });
    }
    let fields: string[] = [];
    let textBase: string | undefined;
    let patchInput: Record<string, unknown> | undefined;
    if (patch) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return new Response('Invalid object', { status: 400 });
      }
      patchInput = input as Record<string, unknown>;
      if ('text_base' in patchInput) {
        if (typeof patchInput.text_base !== 'string' || typeof patchInput.text !== 'string') {
          return new Response('Invalid text edit base', { status: 400 });
        }
        textBase = patchInput.text_base;
      }
      fields = Object.keys(patchInput).filter((key) => key !== 'text_base');
      if (!fields.length || fields.some((key) =>
        !['type', 'x', 'y', 'w', 'h', 'text', 'architectureKind',
          'startId', 'endId', 'frameId'].includes(key))) {
        return new Response('Invalid object', { status: 400 });
      }
    }
    if (!patch && input && typeof input === 'object' && 'text_base' in input) {
      return new Response('Text edit base is only valid on PATCH', { status: 400 });
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return new Response('Invalid object', { status: 400 });
    }
    if (!patch && !isObjectInput(input)) return new Response('Invalid object', { status: 400 });
    const intent: ObjectIntent | undefined = intentId ? {
      actor,
      input: objectIntentInput(input as Record<string, unknown>, patch),
      operation: patch ? 'edit' : 'create',
      target: patch ? id : undefined,
    } : undefined;
    if (intent && intentId) {
      const previous = await this.ctx.storage.get<ObjectIntent>(`intent:${intentId}`);
      if (previous) {
        const previousOperation = previous.operation ?? 'create';
        if (previous.actor !== intent.actor || previous.input !== intent.input ||
          previousOperation !== intent.operation || previous.target !== intent.target) {
          return new Response('Idempotency key already used', { status: 409 });
        }
        if (patch) return Response.json({ id });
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
            markObjectChanged(object, 'deleted');
          });
          const failure = await this.commit(candidate, {});
          if (failure) return failure;
        }
        return Response.json({ id });
      }
      if (!patch && this.doc.getMap('objects').has(id)) {
        return new Response('Object ID already used', { status: 409 });
      }
    }
    const current = patch ? readObjects(this.doc).find((object) => object.id === id) : undefined;
    if (patch && !current) {
      return recover
        ? Response.json({
          code: 'edit_target_unavailable',
          message: 'The edit target was removed by a board restore.',
        }, { status: 409 })
        : new Response('Not found', { status: 404 });
    }
    if (patch) {
      if (expected) {
        const expectedFields = Object.keys(expected);
        if (expectedFields.length !== fields.length || expectedFields.some((field) => {
          if (!fields.includes(field)) return true;
          const actual = current![field as keyof BoardObject];
          return expected[field] !== (actual ?? null);
        })) return new Response('Object changed after the operation', { status: 409 });
      }
      const merged: Record<string, unknown> = { ...current, ...patchInput };
      delete merged.text_base;
      for (const field of ['startId', 'endId', 'frameId'] as const) {
        if (merged[field] === null) delete merged[field];
      }
      if (merged.architectureKind === null) delete merged.architectureKind;
      if (fields.includes('type') && merged.type !== 'rect' && !fields.includes('architectureKind')) {
        delete merged.architectureKind;
      }
      if (textBase !== undefined) {
        const mergedText = mergeTextEdit(textBase, current!.text, patchInput!.text as string);
        if (mergedText === null) return new Response('Conflicting text edit', { status: 409 });
        merged.text = mergedText;
      }
      input = merged;
    }
    if (!isObjectInput(input)) return new Response('Invalid object', { status: 400 });
    const detachedPoints = patch && current?.type === 'connector' && input.type === 'connector' &&
      (fields.includes('startId') && !input.startId || fields.includes('endId') && !input.endId)
      ? connectorPoints(current, new Map(readObjects(this.doc).map((object) => [object.id, object])))
      : undefined;
    const candidate = new Y.Doc();
    Y.applyUpdate(candidate, Y.encodeStateAsUpdate(this.doc));
    candidate.transact(() => {
      if (!patch) {
        addObject(candidate, id, input);
        return;
      }
      const object = candidate.getMap<Y.Map<unknown>>('objects').get(id);
      if (!object) throw new Error('Stored board object disappeared');
      if (fields.includes('type')) {
        object.set('type', input.type);
        markObjectChanged(object, 'type');
        if (input.type !== 'rect' && object.has('architectureKind')) {
          object.delete('architectureKind');
          markObjectChanged(object, 'architectureKind');
        }
        if (input.type !== 'connector') {
          for (const field of ['startPoint', 'endPoint', 'start_detached_by', 'end_detached_by']) object.delete(field);
        }
      }
      if (fields.includes('x') || fields.includes('y')) {
        object.set('position', { x: input.x, y: input.y });
        markObjectChanged(object, 'position');
      }
      if (fields.includes('w')) {
        object.set('w', input.w);
        markObjectChanged(object, 'w');
      }
      if (fields.includes('h')) {
        object.set('h', input.h);
        markObjectChanged(object, 'h');
      }
      if (fields.includes('text')) {
        const text = object.get('text');
        if (!(text instanceof Y.Text)) throw new Error('Invalid stored board text');
        const stored = text.toString();
        if (stored !== input.text) {
          const change = textChange(stored, input.text);
          text.delete(change.start, change.end - change.start);
          if (change.insert) text.insert(change.start, change.insert);
          markObjectChanged(object, 'text');
        }
      }
      if (fields.includes('architectureKind')) {
        if (input.architectureKind === undefined) object.delete('architectureKind');
        else object.set('architectureKind', input.architectureKind);
        markObjectChanged(object, 'architectureKind');
      }
      for (const field of ['startId', 'endId', 'frameId'] as const) {
        if (!fields.includes(field)) continue;
        object.delete(field === 'startId' ? 'start_detached_by' : field === 'endId' ? 'end_detached_by' : 'frame_detached_by');
        if (field !== 'frameId' && input[field]) object.delete(field === 'startId' ? 'startPoint' : 'endPoint');
        if (input[field] === null || input[field] === undefined) {
          object.delete(field);
          if (detachedPoints && field !== 'frameId') {
            object.set(field === 'startId' ? 'startPoint' : 'endPoint', field === 'startId'
              ? { x: detachedPoints[0], y: detachedPoints[1] }
              : { x: detachedPoints[2], y: detachedPoints[3] });
          }
        } else object.set(field, input[field]);
      }
      if ((fields.includes('x') || fields.includes('y')) && input.type === 'frame') {
        const dx = input.x - current!.x;
        const dy = input.y - current!.y;
        if (dx || dy) {
          const queue = [id];
          const objects = candidate.getMap<Y.Map<unknown>>('objects');
          while (queue.length) {
            const parent = queue.shift()!;
            for (const [childId, child] of objects) {
              if (child.get('frameId') !== parent) continue;
              const position = child.get('position');
              if (!position || typeof position !== 'object' ||
                !('x' in position) || !('y' in position) ||
                typeof position.x !== 'number' || typeof position.y !== 'number') {
                throw new Error('Invalid stored board position');
              }
              child.set('position', { x: position.x + dx, y: position.y + dy });
              markObjectChanged(child, 'position');
              queue.push(childId);
            }
          }
        }
      }
    });
    if (!hasValidReferences(candidate)) {
      candidate.destroy();
      return new Response('Invalid connector or frame reference', { status: 400 });
    }
    return (await this.commit(candidate, intent && intentId ? { [`intent:${intentId}`]: intent } : {})) ??
      Response.json(patch && fields.includes('text') ? { id, text: input.text } : { id });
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
    if (!role) {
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

async function transcribeVoice(request: Request, env: Env, userId: string): Promise<Response> {
  const reply = (message: string, status: number) =>
    new Response(message, { status, headers: { 'cache-control': 'no-store' } });
  if (!env.AI || !env.VOICE_RATE_LIMITER) return reply('Voice transcription is not configured.', 503);
  if (!request.body || request.headers.get('content-type') !== 'audio/wav') {
    return reply('A WAV recording is required.', 415);
  }
  if (Number(request.headers.get('content-length')) > maxVoiceBytes) return reply('Record up to 30 seconds.', 413);
  const { success } = await env.VOICE_RATE_LIMITER.limit({ key: userId }).catch(() => {
    console.error('Voice transcription rate limiter unavailable');
    return { success: null };
  });
  if (success === null) return reply('Voice transcription is temporarily unavailable.', 503);
  if (!success) return reply('Too many recordings. Try again in a minute.', 429);
  const bytes = new Uint8Array(maxVoiceBytes);
  const reader = request.body.getReader();
  let length = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (length + chunk.value.length > bytes.length) {
      void reader.cancel().catch(() => console.error('Unable to cancel oversized voice upload'));
      return reply('Record up to 30 seconds.', 413);
    }
    bytes.set(chunk.value, length);
    length += chunk.value.length;
  }
  const audio = bytes.subarray(0, length);
  if (!isVoiceWav(audio)) return reply('Invalid voice recording.', 400);
  try {
    const result = await env.AI.run('@cf/openai/whisper-large-v3-turbo', {
      audio: audio.toBase64(), task: 'transcribe', vad_filter: true,
    });
    if (!result || typeof result !== 'object' || !('text' in result) || typeof result.text !== 'string' ||
      new TextEncoder().encode(result.text).length > maxContentRequestBytes) {
      console.error('Workers AI returned an invalid transcription');
      return reply('Workers AI returned an invalid transcript.', 502);
    }
    const text = result.text.trim();
    if (!text) return reply('No speech was detected. Try a new recording or type your note.', 422);
    return Response.json({ text }, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    const failure = workersAiFailure(error);
    return reply(failure.message, failure.code === 'provider_quota' ? 429 : 502);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const identityResponse = await handleIdentityRequest(request, env, url);
    if (identityResponse) return identityResponse;
    if (url.pathname === '/api/eval/status' && request.method === 'GET') {
      const enabled = env.EVAL_ENABLED === 'true';
      const headers = new Headers({ 'cache-control': 'no-store' });
      if (enabled && env.EVAL_VOICE_ENABLED === 'true') headers.set('x-mirro-eval-voice', 'true');
      return new Response(null, { status: enabled ? 204 : 404, headers });
    }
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
    const aiMatch = url.pathname.match(/^\/api\/boards\/([a-f0-9]{64})\/ai(?:\/([a-f0-9-]{36})(\/undo)?)?$/);
    if (aiMatch) {
      const id = boardId(env.BOARDS, aiMatch[1]);
      if (!id) return new Response('Not found', { status: 404 });
      const forwarded = new Request(
        `https://board.internal/ai${aiMatch[2] ? `/${aiMatch[2]}${aiMatch[3] ?? ''}` : ''}`,
        request,
      );
      forwarded.headers.delete('x-mirro-user-id');
      if (!forwarded.headers.has('authorization')) {
        const cookie = request.headers.get('cookie')?.split(';')
          .map((part) => part.trim())
          .find((part) => part.startsWith('mirro_eval='));
        const token = cookie?.slice('mirro_eval='.length);
        if (token) {
          if ((request.method !== 'GET') && request.headers.get('origin') !== url.origin) {
            return new Response('Invalid origin', { status: 403 });
          }
          forwarded.headers.set('authorization', `Bearer ${token}`);
        } else {
          const user = await sessionUser(request, env);
          if (!user) return new Response('Unauthorized', { status: 401 });
          if (request.method !== 'GET' && request.headers.get('origin') !== url.origin) {
            return new Response('Invalid origin', { status: 403 });
          }
          forwarded.headers.set('x-mirro-user-id', user.id);
        }
      }
      if (forwarded.headers.has('authorization') && env.EVAL_ENABLED !== 'true') {
        return new Response('Not found', { status: 404 });
      }
      if (request.method === 'POST' && !aiMatch[2]) {
        if (!env.AI_QUEUE || !env.AI || !env.AI_MODEL) {
          return new Response('Workers AI queue is not configured for this deployment', {
            status: 503, headers: { 'cache-control': 'no-store' },
          });
        }
        const created = await env.BOARDS.get(id).fetch(forwarded);
        if (created.status !== 202 && created.status !== 200) return created;
        const job = await created.json<PublicAiJob>();
        try {
          if (job.state === 'queued') {
            await env.AI_QUEUE.send({ board_id: aiMatch[1], job_id: job.id });
          }
        } catch (error) {
          console.error('Unable to enqueue AI job', error);
          return new Response('Unable to enqueue AI job', { status: 503, headers: { 'cache-control': 'no-store' } });
        }
        return Response.json(job, {
          status: created.status, headers: { 'cache-control': 'no-store' },
        });
      }
      const response = await env.BOARDS.get(id).fetch(forwarded);
      if (response.headers.has('cache-control')) return response;
      return new Response(response.body, {
        status: response.status, statusText: response.statusText,
        headers: { ...Object.fromEntries(response.headers), 'cache-control': 'no-store' },
      });
    }
    const match = url.pathname.match(/^\/api\/boards\/([a-f0-9]{64})\/(voice|sync|auth|comments|members(?:\/[a-f0-9-]{36})?|mention-members|invitations(?:\/[a-f0-9-]{36})?|notifications(?:\/[a-f0-9-]{36}\/read)?|objects(?:\/[a-f0-9-]{36}(?:\/(?:comments|restore))?)?|versions(?:\/[a-f0-9-]{36}(?:\/restore)?)?)$/);
    if (match) {
      const id = boardId(env.BOARDS, match[1]);
      if (!id) return new Response('Not found', { status: 404 });
      const forwarded = new Request(`https://board.internal/${match[2]}`, request);
      forwarded.headers.delete('x-mirro-user-id');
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
        } else {
          const user = await sessionUser(request, env);
          if (!user) return new Response('Unauthorized', { status: 401 });
          if ((request.method !== 'GET' || match[2] === 'sync') &&
            request.headers.get('origin') !== url.origin) {
            return new Response('Invalid origin', { status: 403 });
          }
          forwarded.headers.set('x-mirro-user-id', user.id);
        }
      }
      if (forwarded.headers.has('authorization') && env.EVAL_ENABLED !== 'true') {
        return new Response('Not found', { status: 404 });
      }
      if (match[2] === 'voice') {
        if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
        const evaluation = forwarded.headers.has('authorization');
        if (evaluation && env.EVAL_VOICE_ENABLED !== 'true') {
          return new Response('Voice transcription is disabled for evaluation access.', { status: 403 });
        }
        const headers = new Headers();
        for (const name of ['authorization', 'x-mirro-user-id', 'x-mirro-identity']) {
          const value = forwarded.headers.get(name);
          if (value !== null) headers.set(name, value);
        }
        const access = await env.BOARDS.get(id).fetch('https://board.internal/auth', { headers });
        if (!access.ok) return access;
        const { role, user_id } = await access.json<{ role: Role; user_id: string }>();
        if (role !== 'owner' && role !== 'editor') return new Response('Voice transcription requires editing access.', { status: 403 });
        return transcribeVoice(request, env, evaluation ? 'evaluation-voice' : user_id);
      }
      const response = await env.BOARDS.get(id).fetch(forwarded);
      if (response.status === 101) return response;
      const headers = new Headers(response.headers);
      headers.set('cache-control', 'no-store');
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    return new Response('Not found', { status: 404 });
  },
  async queue(batch: MessageBatch<AiQueueMessage>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      try {
        await processAiQueueMessage(env, message.body);
        message.ack();
      } catch (error) {
        console.error('AI queue message requires retry', error);
        message.retry();
      }
    }
  },
} satisfies ExportedHandler<Env, AiQueueMessage>;
