import type { Board, Env, Role } from './index';

const sessionCookie = 'mirro_session';
const stateCookie = 'mirro_oauth_state';
const sessionLifetimeSeconds = 14 * 24 * 60 * 60;

export type SessionUser = {
  id: string;
  github_login: string;
  display_name: string | null;
  avatar_url: string | null;
};

type Workspace = { id: string; name: string };
type BoardRecord = { id: string; workspace_id: string; name: string };

function textResponse(message: string, status: number): Response {
  return new Response(message, { status, headers: { 'cache-control': 'no-store' } });
}

function json(value: unknown, status = 200, headers?: HeadersInit): Response {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store', ...headers } });
}

function cookieValue(request: Request, name: string): string | null {
  const cookie = request.headers.get('cookie')?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));
  return cookie ? cookie.slice(name.length + 1) : null;
}

function secureCookie(request: Request, name: string, value: string, maxAge?: number): string {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax${secure}${
    maxAge === undefined ? '' : `; Max-Age=${maxAge}`
  }`;
}

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function readJson(request: Request): Promise<unknown | null> {
  try {
    return await request.json();
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function validName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name.length > 0 && name.length <= 100 ? name : null;
}

function sameOrigin(request: Request, url: URL): boolean {
  return request.headers.get('origin') === url.origin;
}

export async function sessionUser(request: Request, env: Env): Promise<SessionUser | null> {
  const token = cookieValue(request, sessionCookie);
  if (!token) return null;
  return await env.DB.prepare(
    `SELECT users.id, users.github_login, users.display_name, users.avatar_url
     FROM sessions JOIN users ON users.id = sessions.user_id
     WHERE sessions.token_hash = ? AND sessions.expires_at > ?`,
  ).bind(await digest(token), Date.now()).first<SessionUser>();
}

async function requireUser(request: Request, env: Env): Promise<SessionUser | Response> {
  return await sessionUser(request, env) ?? textResponse('Unauthorized', 401);
}

function boardStub(env: Env, id: string): DurableObjectStub<Board> | null {
  try {
    return env.BOARDS.get(env.BOARDS.idFromString(id));
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

function authorityUnavailable(): Response {
  return new Response('Board authorization authority unavailable', {
    status: 503,
    headers: { 'cache-control': 'no-store', 'retry-after': '60' },
  });
}

async function roleForBoard(env: Env, boardId: string, userId: string): Promise<Role | null | Response> {
  const board = boardStub(env, boardId);
  if (!board) return authorityUnavailable();
  let response: Response;
  try {
    response = await board.fetch('https://board.internal/access', {
      headers: { 'x-mirro-user-id': userId },
    });
  } catch (error) {
    console.error('Board authorization authority unavailable', error);
    return authorityUnavailable();
  }
  if (response.status === 403) return null;
  if (!response.ok) return authorityUnavailable();
  let value: unknown;
  try {
    value = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) return authorityUnavailable();
    throw error;
  }
  if (!value || typeof value !== 'object' || !('role' in value) ||
    (value.role !== 'owner' && value.role !== 'editor' &&
      value.role !== 'commenter' && value.role !== 'viewer')) {
    return authorityUnavailable();
  }
  return value.role;
}

async function createWorkspace(request: Request, env: Env, user: SessionUser): Promise<Response> {
  const body = await readJson(request);
  if (!body || typeof body !== 'object' || !('name' in body)) return textResponse('Invalid workspace', 400);
  const name = validName(body.name);
  if (!name) return textResponse('Invalid workspace name', 400);
  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO workspaces (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)')
      .bind(id, name, user.id, Date.now()),
    env.DB.prepare(
      'INSERT INTO workspace_members (workspace_id, user_id, access_kind, created_at) VALUES (?, ?, ?, ?)',
    ).bind(id, user.id, 'member', Date.now()),
  ]);
  return json({ id, name }, 201);
}

async function listWorkspaces(env: Env, user: SessionUser): Promise<Response> {
  const result = await env.DB.prepare(
    `SELECT workspaces.id, workspaces.name
     FROM workspaces JOIN workspace_members ON workspace_members.workspace_id = workspaces.id
     WHERE workspace_members.user_id = ?
     GROUP BY workspaces.id, workspaces.name
     ORDER BY workspaces.created_at`,
  ).bind(user.id).all<Workspace>();
  return json({ workspaces: result.results });
}

async function createBoard(
  request: Request, env: Env, user: SessionUser, workspaceId: string,
): Promise<Response> {
  const workspace = await env.DB.prepare(
    'SELECT 1 AS found FROM workspace_members WHERE workspace_id = ? AND user_id = ? AND access_kind = ?',
  ).bind(workspaceId, user.id, 'member').first<{ found: number }>();
  if (!workspace) return textResponse('Workspace not found', 404);
  const body = await readJson(request);
  if (!body || typeof body !== 'object' || !('name' in body)) return textResponse('Invalid board', 400);
  const name = validName(body.name);
  if (!name) return textResponse('Invalid board name', 400);
  const durableId = env.BOARDS.newUniqueId();
  const id = durableId.toString();
  await env.DB.prepare(
    'INSERT INTO boards (id, workspace_id, name, owner_id, created_at) VALUES (?, ?, ?, ?, ?)',
  ).bind(id, workspaceId, name, user.id, Date.now()).run();
  const initialized = await env.BOARDS.get(durableId).fetch('https://board.internal/initialize', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ owner_id: user.id, workspace_id: workspaceId }),
  });
  if (!initialized.ok) {
    await env.DB.prepare('DELETE FROM boards WHERE id = ?').bind(id).run();
    return textResponse('Unable to create board', 503);
  }
  return json({ id, workspace_id: workspaceId, name }, 201);
}

async function listBoards(env: Env, user: SessionUser, workspaceId: string): Promise<Response> {
  const member = await env.DB.prepare(
    'SELECT 1 AS found FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
  ).bind(workspaceId, user.id).first<{ found: number }>();
  if (!member) return textResponse('Workspace not found', 404);
  const result = await env.DB.prepare(
    'SELECT id, workspace_id, name FROM boards WHERE workspace_id = ? ORDER BY created_at',
  ).bind(workspaceId).all<BoardRecord>();
  const boards = [];
  for (const board of result.results) {
    const role = await roleForBoard(env, board.id, user.id);
    if (role instanceof Response) return role;
    if (role) boards.push({ ...board, role });
  }
  return json({ boards });
}

async function boardDetails(env: Env, user: SessionUser, boardId: string): Promise<Response> {
  const board = await env.DB.prepare(
    'SELECT id, workspace_id, name FROM boards WHERE id = ?',
  ).bind(boardId).first<BoardRecord>();
  if (!board) return textResponse('Board not found', 404);
  const role = await roleForBoard(env, board.id, user.id);
  if (role instanceof Response) return role;
  if (!role) return textResponse('Forbidden', 403);
  return json({ ...board, role, user_id: `user:${user.id}` });
}

async function beginGithub(request: Request, env: Env): Promise<Response> {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.OAUTH_REDIRECT_URI) {
    return textResponse('GitHub sign-in is not configured', 503);
  }
  const state = crypto.randomUUID() + crypto.randomUUID();
  const url = new URL('https://github.com/login/oauth/authorize');
  url.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: env.OAUTH_REDIRECT_URI,
    state,
    scope: 'read:user',
  }).toString();
  return new Response(null, {
    status: 302,
    headers: {
      location: url.toString(),
      'set-cookie': secureCookie(request, stateCookie, state, 600),
      'cache-control': 'no-store',
    },
  });
}

async function finishGithub(request: Request, env: Env, url: URL): Promise<Response> {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.OAUTH_REDIRECT_URI) {
    return textResponse('GitHub sign-in is not configured', 503);
  }
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state || state !== cookieValue(request, stateCookie)) {
    return textResponse('Invalid GitHub OAuth response', 400);
  }
  const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: env.OAUTH_REDIRECT_URI,
    }),
  });
  if (!tokenResponse.ok) return textResponse('GitHub sign-in failed', 502);
  const token = await tokenResponse.json<{ access_token?: string; token_type?: string }>();
  if (typeof token.access_token !== 'string') return textResponse('GitHub sign-in failed', 502);
  const profileResponse = await fetch('https://api.github.com/user', {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token.access_token}`,
      'user-agent': 'Mirro',
    },
  });
  if (!profileResponse.ok) return textResponse('Unable to verify GitHub account', 502);
  const profile = await profileResponse.json<{
    id?: number; login?: string; name?: string | null; avatar_url?: string | null;
  }>();
  if (!Number.isSafeInteger(profile.id) || !profile.login) {
    return textResponse('Invalid GitHub account response', 502);
  }
  const existing = await env.DB.prepare('SELECT id FROM users WHERE github_id = ?')
    .bind(String(profile.id)).first<{ id: string }>();
  const userId = existing?.id ?? crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO users (id, github_id, github_login, display_name, avatar_url, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(github_id) DO UPDATE SET
       github_login = excluded.github_login,
       display_name = excluded.display_name,
       avatar_url = excluded.avatar_url`,
  ).bind(
    userId, String(profile.id), profile.login, profile.name ?? null, profile.avatar_url ?? null, Date.now(),
  ).run();
  const session = crypto.randomUUID() + crypto.randomUUID();
  const expiresAt = Date.now() + sessionLifetimeSeconds * 1000;
  await env.DB.prepare(
    'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
  ).bind(await digest(session), userId, expiresAt).run();
  return new Response(null, {
    status: 302,
    headers: [
      ['location', new URL('/', request.url).toString()],
      ['set-cookie', secureCookie(request, sessionCookie, session, sessionLifetimeSeconds)],
      ['set-cookie', `${stateCookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`],
      ['cache-control', 'no-store'],
    ],
  });
}

async function redeemInvitation(
  request: Request, env: Env, user: SessionUser, token: string,
): Promise<Response> {
  const separator = token.indexOf('.');
  if (separator !== 64) return textResponse('Invalid invitation', 404);
  const boardId = token.slice(0, separator);
  const secret = token.slice(separator + 1);
  const board = boardStub(env, boardId);
  const record = board && await env.DB.prepare(
    'SELECT workspace_id FROM boards WHERE id = ?',
  ).bind(boardId).first<{ workspace_id: string }>();
  if (!board || !record || !/^[a-f0-9-]{36,72}$/i.test(secret)) {
    return textResponse('Invalid invitation', 404);
  }
  const response = await board.fetch('https://board.internal/invitations/redeem', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-mirro-user-id': user.id },
    body: JSON.stringify({ secret }),
  });
  if (!response.ok) return response;
  await env.DB.prepare(
    `INSERT INTO workspace_members (workspace_id, user_id, access_kind, created_at)
     VALUES (?, ?, 'limited', ?) ON CONFLICT(workspace_id, user_id) DO NOTHING`,
  ).bind(record.workspace_id, user.id, Date.now()).run();
  return json(await response.json());
}

export async function handleIdentityRequest(
  request: Request, env: Env, url: URL,
): Promise<Response | null> {
  if (url.pathname === '/api/auth/github' && request.method === 'GET') return beginGithub(request, env);
  if (url.pathname === '/api/auth/github/callback' && request.method === 'GET') {
    return finishGithub(request, env, url);
  }
  if (url.pathname === '/api/auth/session') {
    if (request.method !== 'GET') return textResponse('Method not allowed', 405);
    const user = await sessionUser(request, env);
    return user ? json({ user }) : textResponse('Unauthorized', 401);
  }
  if (url.pathname === '/api/auth/logout') {
    if (request.method !== 'POST') return textResponse('Method not allowed', 405);
    if (!sameOrigin(request, url)) return textResponse('Invalid origin', 403);
    const token = cookieValue(request, sessionCookie);
    if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await digest(token)).run();
    return new Response(null, {
      status: 204,
      headers: { 'set-cookie': `${sessionCookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`, 'cache-control': 'no-store' },
    });
  }
  if (url.pathname === '/api/workspaces') {
    if (request.method === 'POST' && !sameOrigin(request, url)) {
      return textResponse('Invalid origin', 403);
    }
    const user = await requireUser(request, env);
    if (user instanceof Response) return user;
    if (request.method === 'GET') return listWorkspaces(env, user);
    if (request.method === 'POST') return createWorkspace(request, env, user);
    return textResponse('Method not allowed', 405);
  }
  const workspaceBoards = url.pathname.match(/^\/api\/workspaces\/([a-f0-9-]{36})\/boards$/);
  if (workspaceBoards) {
    if (request.method === 'POST' && !sameOrigin(request, url)) {
      return textResponse('Invalid origin', 403);
    }
    const user = await requireUser(request, env);
    if (user instanceof Response) return user;
    if (request.method === 'GET') return listBoards(env, user, workspaceBoards[1]);
    if (request.method === 'POST') return createBoard(request, env, user, workspaceBoards[1]);
    return textResponse('Method not allowed', 405);
  }
  const details = url.pathname.match(/^\/api\/boards\/([a-f0-9]{64})$/);
  if (details) {
    if (request.method !== 'GET') return textResponse('Method not allowed', 405);
    const user = await requireUser(request, env);
    if (user instanceof Response) return user;
    return boardDetails(env, user, details[1]);
  }
  const invitation = url.pathname.match(/^\/api\/invitations\/([^.]+\..+)$/);
  if (invitation) {
    const token = invitation[1];
    if (request.method === 'GET') {
      const separator = token.indexOf('.');
      const board = separator === 64 ? boardStub(env, token.slice(0, separator)) : null;
      if (!board || !/^[a-f0-9-]{36,72}$/i.test(token.slice(separator + 1))) {
        return textResponse('Invalid invitation', 404);
      }
      const response = await board.fetch('https://board.internal/invitations/info', {
        headers: { 'x-mirro-invitation-secret': token.slice(separator + 1) },
      });
      return response;
    }
    if (request.method === 'POST') {
      if (!sameOrigin(request, url)) return textResponse('Invalid origin', 403);
      const user = await requireUser(request, env);
      if (user instanceof Response) return user;
      return redeemInvitation(request, env, user, token);
    }
    return textResponse('Method not allowed', 405);
  }
  return null;
}
