import { Boxes, ChevronDown, Frame, LogIn, LogOut, Plus, Search, X } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Role } from '../shared/identity';
import './identity-design.css';

type User = {
  id: string;
  github_login: string;
  display_name: string | null;
  avatar_url: string | null;
};
type Workspace = { id: string; name: string };
type Board = { id: string; name: string; workspace_id: string; role: Role; user_id?: string };

type IdentityPanelProps = {
  activeBoard?: string;
  activeRole?: Role;
  accountTrigger?: HTMLElement | null;
  footer?: ReactNode;
  onOpen: (board: string, role: Role, userId: string, name?: string) => void;
  onSignOut?: () => boolean;
};

export function IdentityPanel({
  activeBoard,
  activeRole,
  accountTrigger,
  footer,
  onOpen,
  onSignOut,
}: IdentityPanelProps) {
  const [user, setUser] = useState<User | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspace, setWorkspace] = useState('');
  const [boards, setBoards] = useState<Board[]>([]);
  const [boardName, setBoardName] = useState('');
  const [workspaceName, setWorkspaceName] = useState('');
  const [search, setSearch] = useState('');
  const [invite, setInvite] = useState('');
  const [inviteRole, setInviteRole] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [creatingBoard, setCreatingBoard] = useState(false);
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [accountReady, setAccountReady] = useState(false);
  const handledActiveBoard = useRef<string | undefined>(undefined);
  const attemptedInvite = useRef('');
  const workspaceDialog = useRef<HTMLDialogElement>(null);
  const topAccountButtonRef = useRef<HTMLButtonElement>(null);
  const accountMenuRef = useRef<HTMLDivElement>(null);
  const [accountMenuPosition, setAccountMenuPosition] = useState({ top: 0, left: 0 });

  async function readBoards(workspaceId: string, signal?: AbortSignal) {
    const response = await fetch(`/api/workspaces/${workspaceId}/boards`, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const value = await response.json() as { boards: Board[] };
    return value.boards;
  }

  useEffect(() => {
    const controller = new AbortController();
    const fromUrl = new URLSearchParams(window.location.search).get('invite');
    try {
      const pendingInvite = fromUrl || sessionStorage.getItem('mirro:invitation');
      if (pendingInvite) {
        setInvite(pendingInvite);
        if (fromUrl) sessionStorage.setItem('mirro:invitation', fromUrl);
      }
    } catch (cause) {
      console.error('Unable to save the invitation for sign-in', cause);
      setError('Unable to remember your invitation. Reopen the invitation link after signing in.');
      if (fromUrl) setInvite(fromUrl);
    }
    let loaded = false;
    let loading = false;
    function loadAccount() {
      if (loaded || loading || !navigator.onLine) return;
      loading = true;
      void fetch('/api/auth/session', { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 401) { loaded = true; return; }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const value = await response.json() as { user: User };
        setUser(value.user);
        const list = await fetch('/api/workspaces', { signal: controller.signal });
        if (!list.ok) throw new Error(`HTTP ${list.status}`);
        const result = await list.json() as { workspaces: Workspace[] };
        const selected = result.workspaces[0];
        if (selected) {
          const initialBoards = await readBoards(selected.id, controller.signal);
          setWorkspace(selected.id);
          setBoards(initialBoards);
        }
        setWorkspaces(result.workspaces);
        setAccountReady(true);
        loaded = true;
        setError((current) => current === 'Unable to load your account.' ? '' : current);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        console.error('Unable to load workspaces and boards', cause);
        setError('Unable to load your account.');
      }).finally(() => { loading = false; });
    }
    loadAccount();
    window.addEventListener('online', loadAccount);
    return () => {
      window.removeEventListener('online', loadAccount);
      controller.abort();
    };
  }, []);

  useEffect(() => {
    if (!user || !accountReady || busy) return;
    const controller = new AbortController();
    let refreshing = false;
    async function refresh() {
      if (refreshing || !navigator.onLine || document.hidden) return;
      refreshing = true;
      try {
        const response = await fetch('/api/workspaces', { signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const { workspaces: nextWorkspaces } = await response.json() as { workspaces: Workspace[] };
        const selected = nextWorkspaces.find((item) => item.id === workspace) ?? nextWorkspaces[0];
        const nextBoards = selected ? await readBoards(selected.id, controller.signal) : [];
        if (controller.signal.aborted) return;
        setWorkspaces(nextWorkspaces);
        setWorkspace(selected?.id ?? '');
        setBoards(nextBoards);
        setError((current) => current === 'Unable to refresh your workspaces and boards.' ? '' : current);
      } catch (cause) {
        if (controller.signal.aborted) return;
        console.error('Unable to refresh workspaces and boards', cause);
        setError('Unable to refresh your workspaces and boards.');
      } finally {
        refreshing = false;
      }
    }
    const timer = window.setInterval(() => void refresh(), 5000);
    const resume = () => void refresh();
    window.addEventListener('focus', resume);
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', resume);
      window.removeEventListener('online', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [user, accountReady, workspace, busy]);

  useEffect(() => {
    if (!activeBoard) { handledActiveBoard.current = undefined; return; }
    if (!workspaces.length || handledActiveBoard.current === activeBoard) return;
    if (boards.some((board) => board.id === activeBoard)) {
      handledActiveBoard.current = activeBoard;
      return;
    }
    const controller = new AbortController();
    void (async () => {
      const response = await fetch(`/api/boards/${activeBoard}`, { signal: controller.signal });
      if (response.status === 403 || response.status === 404) return;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { workspace_id: target } = await response.json() as Board;
      if (target === workspace || !workspaces.some((item) => item.id === target)) return;
      const nextBoards = await readBoards(target, controller.signal);
      handledActiveBoard.current = activeBoard;
      setWorkspace(target);
      setBoards(nextBoards);
    })().catch((cause) => {
      if (controller.signal.aborted) return;
      console.error('Unable to find the active board workspace', cause);
      setError('Unable to find the active board workspace.');
    });
    return () => controller.abort();
  }, [activeBoard, boards, workspace, workspaces]);

  useEffect(() => {
    if (!invite) {
      setInviteRole('');
      return;
    }
    const controller = new AbortController();
    void fetch(`/api/invitations/${encodeURIComponent(invite)}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const value = await response.json() as { role: Role };
        setInviteRole(value.role);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('This invitation is invalid or expired.');
      });
    return () => controller.abort();
  }, [invite]);

  useEffect(() => {
    if (!user || !accountReady || !invite || !inviteRole || activeBoard || attemptedInvite.current === invite) return;
    attemptedInvite.current = invite;
    void acceptInvite();
  }, [user, accountReady, invite, inviteRole, activeBoard]);

  useEffect(() => {
    if (!accountOpen) return;
    const closeOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        topAccountButtonRef.current?.contains(target) ||
        accountMenuRef.current?.contains(target)
      ) return;
      setAccountOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAccountOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [accountOpen]);

  function toggleAccount(event: MouseEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const estimatedHeight = 96;
    const below = rect.bottom + 8;
    setAccountMenuPosition({
      top: below + estimatedHeight <= window.innerHeight
        ? below
        : Math.max(8, rect.top - estimatedHeight - 8),
      left: Math.max(12, Math.min(rect.right - 240, window.innerWidth - 252)),
    });
    setAccountOpen((current) => !current);
  }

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
      setCreatingWorkspace(false);
      workspaceDialog.current?.close();
      setError('');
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
      const created = await response.json() as Omit<Board, 'role'>;
      setBoards((current) => [...current, { ...created, role: 'owner' }]);
      setBoardName('');
      setCreatingBoard(false);
      setError('');
      if (user) onOpen(created.id, 'owner', `user:${user.id}`, created.name);
    } catch {
      setError('Unable to create the board.');
    } finally {
      setBusy(false);
    }
  }

  async function chooseWorkspace(id: string) {
    setBusy(true);
    try {
      const nextBoards = await readBoards(id);
      setWorkspace(id);
      setBoards(nextBoards);
      setCreatingBoard(false);
      setError('');
      workspaceDialog.current?.close();
    } catch {
      setError('Unable to load workspace boards.');
    } finally {
      setBusy(false);
    }
  }

  async function openBoard(board: Board) {
    setBusy(true);
    try {
      const response = await fetch(`/api/boards/${board.id}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const details = await response.json() as Board;
      if (details.user_id) onOpen(board.id, details.role, details.user_id, details.name || board.name);
      setError('');
    } catch {
      setError('Unable to open this board.');
    } finally {
      setBusy(false);
    }
  }

  async function acceptInvite() {
    if (!invite || !user) return;
    if (onSignOut && !onSignOut()) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/invitations/${encodeURIComponent(invite)}`, { method: 'POST' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const value = await response.json() as { role: Role };
      const boardId = invite.slice(0, 64);
      const detailsResponse = await fetch(`/api/boards/${boardId}`);
      if (!detailsResponse.ok) throw new Error(`HTTP ${detailsResponse.status}`);
      const details = await detailsResponse.json() as Board;
      const workspaceResponse = await fetch('/api/workspaces');
      if (!workspaceResponse.ok) throw new Error(`HTTP ${workspaceResponse.status}`);
      const { workspaces: nextWorkspaces } = await workspaceResponse.json() as { workspaces: Workspace[] };
      const nextBoards = await readBoards(details.workspace_id);
      setWorkspaces(nextWorkspaces);
      setWorkspace(details.workspace_id);
      setBoards(nextBoards);
      handledActiveBoard.current = boardId;
      onOpen(boardId, value.role, `user:${user.id}`, details.name);
      sessionStorage.removeItem('mirro:invitation');
      window.history.replaceState({}, '', window.location.pathname);
      setInvite('');
      setInviteRole('');
      setError('');
    } catch {
      setError('Unable to accept this invitation.');
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    if (onSignOut && !onSignOut()) return;
    setBusy(true);
    try {
      const response = await fetch('/api/auth/logout', { method: 'POST' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      window.location.reload();
    } catch {
      setError('Unable to sign out.');
      setBusy(false);
    }
  }

  const visibleBoards = boards.filter((board) =>
    board.name.toLowerCase().includes(search.toLowerCase()));
  const selectedWorkspace = workspaces.find((item) => item.id === workspace);
  const displayName = user?.display_name || user?.github_login || '';
  const initials = displayName.split(/\s+/).map((part) => part[0]).join('').slice(0, 2).toUpperCase();
  const profileRole = activeRole || 'Signed in';
  const topAccountButton = accountTrigger ? createPortal(
    user ? <button
      ref={topAccountButtonRef}
      type="button"
      className="avatar account identity-top-account"
      aria-label="Account"
      aria-expanded={accountOpen}
      onClick={toggleAccount}
    >
      {user.avatar_url
        ? <img className="avatar" src={user.avatar_url} alt="" />
        : initials || 'M'}
    </button> : <a className="primary" href="/api/auth/github"><LogIn size={16} /> Sign in with GitHub</a>,
    accountTrigger,
  ) : null;
  const accountMenu = accountOpen && user ? (
    <div
      ref={accountMenuRef}
      className="identity-account-menu identity-account-menu-portal"
      style={accountMenuPosition}
      role="menu"
      aria-label="Account"
    >
      <div className="identity-account-summary">
        <strong>{displayName}</strong>
        <small>{activeRole ? activeRole : `@${user.github_login}`}</small>
      </div>
      <button type="button" role="menuitem" disabled={busy} onClick={() => void logout()}>
        <LogOut size={15} />
        Sign out
      </button>
    </div>
  ) : null;

  return (
    <section className="identity-panel">
      {invite && inviteRole && (
        <div className="identity-invite">
          <span>Invitation: {inviteRole} access</span>
          {user
            ? <button type="button" disabled={busy} onClick={acceptInvite}>Accept invitation</button>
            : <small>Sign in to accept.</small>}
        </div>
      )}

      {!user ? (
        <div className="identity-signin">
          <h2>Welcome to Mirro</h2>
          <p>Use GitHub sign-in to create workspaces and private boards.</p>
        </div>
      ) : (
        <>
          <h2 className="identity-sr-only">Your workspaces</h2>
          <button type="button" className="workspace-name workspace-trigger" aria-haspopup="dialog" onClick={() => {
            setCreatingWorkspace(!selectedWorkspace);
            setError('');
            workspaceDialog.current?.showModal();
          }}>
            <span className="workspace-icon"><Boxes size={17} /></span>
            <span className="workspace-copy"><strong>{selectedWorkspace?.name || 'Your workspaces'}</strong><small>Workspace</small></span>
            <ChevronDown size={14} />
          </button>
          <dialog ref={workspaceDialog} aria-labelledby="workspace-dialog-title">
            <div className="panel-title">
              <h2 id="workspace-dialog-title">{creatingWorkspace ? 'New workspace' : 'Workspace'}</h2>
              <button type="button" className="icon" aria-label="Close workspace dialog" onClick={() => workspaceDialog.current?.close()}><X size={17} /></button>
            </div>
            <div className="dialog-body">
              {creatingWorkspace ? <form onSubmit={createWorkspace} className="form">
                <label>Workspace name
                  <input value={workspaceName} onChange={(event) => setWorkspaceName(event.target.value)} maxLength={100} required />
                </label>
                <button className="primary" disabled={busy}>Create workspace</button>
              </form> : <>
                <p>{selectedWorkspace?.name}{activeRole && ` · ${activeRole}`}</p>
                {workspaces.length > 1 && <label>Switch workspace
                  <select value={workspace} disabled={busy} onChange={(event) => void chooseWorkspace(event.target.value)}>
                    {workspaces.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select>
                </label>}
                <button type="button" className="action" onClick={() => setCreatingWorkspace(true)}>New workspace</button>
              </>}
              {error && <p role="alert" className="error">{error}</p>}
            </div>
          </dialog>

          {workspaces.length > 0 && (
            <>
              <div className="side-label">
                <span>BOARDS</span>
                <button
                  type="button"
                  className="icon"
                  aria-label="New board"
                  title="New board"
                  onClick={() => setCreatingBoard((current) => !current)}
                ><Plus size={15} /></button>
              </div>

              {creatingBoard && (
                <form onSubmit={createBoard} className="identity-create-form">
                  <label>New board
                    <input
                      value={boardName}
                      onChange={(event) => setBoardName(event.target.value)}
                      maxLength={100}
                      autoFocus
                      required
                    />
                  </label>
                  <button disabled={busy}>Create board</button>
                </form>
              )}

              <label className="search">
                <Search size={15} />
                <input
                  aria-label="Search boards"
                  placeholder="Search boards…"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
              <nav aria-label="Boards">
                {visibleBoards.map((board) => (
                  <button
                    key={board.id}
                    type="button"
                    className={activeBoard === board.id ? 'current' : ''}
                    aria-label={`${board.name} · ${board.role}`}
                    aria-current={activeBoard === board.id ? 'page' : undefined}
                    disabled={busy}
                    onClick={() => void openBoard(board)}
                  >
                    <Frame size={16} />
                    <span>{board.name}</span>
                  </button>
                ))}
                {!visibleBoards.length && (
                  <p className="muted">{boards.length ? 'No matching boards.' : 'Create a board to start designing.'}</p>
                )}
              </nav>
            </>
          )}

          <div className="side-bottom">
            {footer}
            <p className="identity-sr-only">Signed in as {displayName}</p>
            <div className="side-profile">
              {user.avatar_url
                ? <img className="avatar" src={user.avatar_url} alt="" />
                : <span className="avatar">{initials || 'M'}</span>}
              <span className="identity-profile-copy">
                <strong>{displayName}</strong>
                <small>{profileRole}</small>
              </span>
            </div>
          </div>
          {accountMenu ? createPortal(accountMenu, document.body) : null}
        </>
      )}
      {!user && footer && <div className="side-bottom">{footer}</div>}
      {topAccountButton}
      {error && <p aria-live="polite" className="error identity-error">{error}</p>}
    </section>
  );
}
