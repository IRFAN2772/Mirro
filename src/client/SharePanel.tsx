import { useEffect, useState, type FormEvent } from 'react';
import type { Role } from '../shared/identity';

type Invitation = { id: string; role: Exclude<Role, 'owner'>; expires_at: number; revoked_at?: number };

export function SharePanel({ board }: { board: string }) {
  const [role, setRole] = useState<Exclude<Role, 'owner'>>('editor');
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [link, setLink] = useState('');
  const [error, setError] = useState('');

  async function load() {
    const response = await fetch(`/api/boards/${board}/invitations`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const value = await response.json() as { invitations: Invitation[] };
    setInvitations(value.invitations);
  }

  useEffect(() => {
    void load().catch(() => setError('Unable to load invitations.'));
  }, [board]);

  async function create(event: FormEvent) {
    event.preventDefault();
    setError('');
    try {
      const response = await fetch(`/api/boards/${board}/invitations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const value = await response.json() as { token: string };
      setLink(`${window.location.origin}/?invite=${encodeURIComponent(value.token)}`);
      await load();
    } catch {
      setError('Unable to create invitation.');
    }
  }

  async function revoke(id: string) {
    const response = await fetch(`/api/boards/${board}/invitations/${id}`, { method: 'DELETE' });
    if (response.ok) await load();
    else setError('Unable to revoke invitation.');
  }

  return (
    <section className="share">
      <h2>Sharing</h2>
      <form onSubmit={create} className="form compact">
        <label>Invitation role
          <select value={role} onChange={(event) => setRole(event.target.value as Exclude<Role, 'owner'>)}>
            <option value="editor">Editor</option>
            <option value="commenter">Commenter</option>
            <option value="viewer">Viewer</option>
          </select>
        </label>
        <button>Create link</button>
      </form>
      {link && <label>New invitation<input readOnly value={link} onFocus={(event) => event.target.select()} /></label>}
      <ul className="object-list">
        {invitations.map((invitation) => (
          <li key={invitation.id}>
            <span>{invitation.role}{invitation.revoked_at ? ' · revoked' : ''}</span>
            {!invitation.revoked_at && <button type="button" className="text-button" onClick={() => void revoke(invitation.id)}>Revoke</button>}
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="error">{error}</p>}
    </section>
  );
}
