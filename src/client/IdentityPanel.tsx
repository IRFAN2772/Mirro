import { useEffect, useState, type FormEvent } from 'react';
import type { Role } from '../shared/identity';

type User = { id: string; github_login: string; display_name: string | null };
type Workspace = { id: string; name: string };
type Board = { id: string; name: string; workspace_id: string; role: Role; user_id?: string };

export function IdentityPanel({
  onOpen,
}: {
  onOpen: (board: string, role: Role, userId: string) => void;
}) {
  const [user, setUser] = useState<User | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspace, setWorkspace] = useState('');
  const [workspaceName, setWorkspaceName] = useState('');
  const [boards, setBoards] = useState<Board[]>([]);
  const [boardName, setBoardName] = useState('');
  const [invite, setInvite] = useState('');
  const [inviteRole, setInviteRole] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function loadBoards(workspaceId: string, signal?: AbortSignal) {
    const response = await fetch(`/api/workspaces/${workspaceId}/boards`, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const value = await response.json() as { boards: Board[] };
    setBoards(value.boards);
  }

  useEffect(() => {
    const controller = new AbortController();
    const pendingInvite = sessionStorage.getItem('mirro:invitation');
    if (pendingInvite) setInvite(pendingInvite);
    else {
      const fromUrl = new URLSearchParams(window.location.search).get('invite');
      if (fromUrl) {
        setInvite(fromUrl);
        sessionStorage.setItem('mirro:invitation', fromUrl);
      }
    }
    void fetch('/api/auth/session', { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 401) return;
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const value = await response.json() as { user: User };
        setUser(value.user);
        const list = await fetch('/api/workspaces', { signal: controller.signal });
        if (!list.ok) throw new Error(`HTTP ${list.status}`);
        const result = await list.json() as { workspaces: Workspace[] };
        setWorkspaces(result.workspaces);
        const first = result.workspaces[0];
        if (first) {
          setWorkspace(first.id);
          await loadBoards(first.id, controller.signal);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError('Unable to load your account.');
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!invite) return;
    const controller = new AbortController();
    void fetch(`/api/invitations/${encodeURIComponent(invite)}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const value = await response.json() as { role: Role };
        setInviteRole(value.role);
      })
      .catch(() => { if (!controller.signal.aborted) setError('This invitation is invalid or expired.'); });
    return () => controller.abort();
  }, [invite]);

  async function createWorkspace(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      const response = await fetch('/api/workspaces', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: workspaceName }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const created = await response.json() as Workspace;
      setWorkspaces((current) => [...current, created]);
      setWorkspace(created.id);
      setBoards([]);
      setWorkspaceName('');
    } catch {
      setError('Unable to create the workspace.');
    } finally {
      setBusy(false);
    }
  }

  async function createBoard(event: FormEvent) {
    event.preventDefault();
    if (!workspace) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/workspaces/${workspace}/boards`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: boardName }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const created = await response.json() as Board;
      setBoards((current) => [...current, created]);
      setBoardName('');
      if (user) onOpen(created.id, 'owner', `user:${user.id}`);
    } catch {
      setError('Unable to create the board.');
    } finally {
      setBusy(false);
    }
  }

  async function chooseWorkspace(id: string) {
    setWorkspace(id);
    setBusy(true);
    try {
      await loadBoards(id);
      setError('');
    } catch {
      setError('Unable to load workspace boards.');
    } finally {
      setBusy(false);
    }
  }

  async function acceptInvite() {
    if (!invite || !user) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/invitations/${encodeURIComponent(invite)}`, { method: 'POST' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const value = await response.json() as { role: Role };
      onOpen(invite.slice(0, 64), value.role, `user:${user.id}`);
      sessionStorage.removeItem('mirro:invitation');
      window.history.replaceState({}, '', window.location.pathname);
    } catch {
      setError('Unable to accept this invitation.');
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    await fetch('/api/auth/logout', { method: 'POST' });
    window.location.reload();
  }

  return (
    <section className="form">
      <h2>{user ? 'Your workspaces' : 'Welcome to Mirro'}</h2>
      {invite && inviteRole && (
        <p className="invite">
          Invitation: {inviteRole} access
          {user
            ? <button type="button" disabled={busy} onClick={acceptInvite}>Accept invitation</button>
            : <span>Sign in to accept.</span>}
        </p>
      )}
      {!user ? (
        <>
          <p>Use GitHub sign-in to create workspaces and private boards.</p>
          <a className="button" href="/api/auth/github">Sign in with GitHub</a>
        </>
      ) : (
        <>
          <p className="meta">Signed in as {user.display_name || user.github_login}</p>
          <button type="button" className="text-button" onClick={logout}>Sign out</button>
          {!workspaces.length && <p>First, create a workspace for your boards.</p>}
          <form onSubmit={createWorkspace} className="form compact">
            <label>New workspace
              <input value={workspaceName} onChange={(event) => setWorkspaceName(event.target.value)} maxLength={100} required />
            </label>
            <button disabled={busy}>Create workspace</button>
          </form>
          {workspaces.length > 0 && (
            <>
              <label>Workspace
                <select value={workspace} onChange={(event) => void chooseWorkspace(event.target.value)}>
                  {workspaces.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
              <form onSubmit={createBoard} className="form compact">
                <label>New board
                  <input value={boardName} onChange={(event) => setBoardName(event.target.value)} maxLength={100} required />
                </label>
                <button disabled={busy}>Create board</button>
              </form>
              {!boards.length && <p>Create a board to start designing.</p>}
              <ul className="object-list">
                {boards.map((board) => (
                  <li key={board.id}>
                    <button
                      type="button"
                      className="object-item"
                      onClick={async () => {
                        const response = await fetch(`/api/boards/${board.id}`);
                        if (!response.ok) { setError('Unable to open this board.'); return; }
                        const details = await response.json() as Board;
                        if (details.user_id) onOpen(board.id, details.role, details.user_id);
                      }}
                    >{board.name} · {board.role}</button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
      {error && <p role="alert" className="error">{error}</p>}
    </section>
  );
}
