import { isObjectInput, type ObjectInput } from '../shared/board';

export type PendingGeometry = Partial<Pick<ObjectInput, 'x' | 'y' | 'w' | 'h'>>;
type PendingCreate = {
  kind: 'create';
  id: string;
  input: ObjectInput;
  sent: boolean;
  createdAt: number;
};
type PendingEdit = {
  kind: 'edit';
  id: string;
  objectId: string;
  input: PendingGeometry;
  sent: boolean;
  createdAt: number;
};
export type PendingObject = PendingCreate | PendingEdit;
type Identity = { board: string; userId: string };

function prefix({ board, userId }: Identity): string {
  return `mirro:pending:${board}:${userId}:`;
}

export function readPending(identity: Identity): PendingObject[] {
  const start = prefix(identity);
  const items: PendingObject[] = [];
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (!key?.startsWith(start)) continue;
    const raw = localStorage.getItem(key);
    if (raw === null) continue;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' ||
      !('id' in value) || typeof value.id !== 'string' || key !== start + value.id ||
      !('sent' in value) || typeof value.sent !== 'boolean') {
      throw new Error('Invalid locally saved change');
    }
    const createdAt = 'createdAt' in value && typeof value.createdAt === 'number' &&
      Number.isFinite(value.createdAt) ? value.createdAt : 0;
    if (!('kind' in value) || value.kind === 'create') {
      if (!('input' in value) || !isObjectInput(value.input)) throw new Error('Invalid locally saved change');
      items.push({ kind: 'create', id: value.id, input: value.input, sent: value.sent, createdAt });
    } else if (value.kind === 'edit' &&
      'objectId' in value && typeof value.objectId === 'string' &&
      'input' in value && isPendingGeometry(value.input)) {
      items.push({
        kind: 'edit', id: value.id, objectId: value.objectId, input: value.input,
        sent: value.sent, createdAt,
      });
    } else {
      throw new Error('Invalid locally saved change');
    }
  }
  return items.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
}

export function savePending(identity: Identity, item: PendingObject): void {
  localStorage.setItem(prefix(identity) + item.id, JSON.stringify(item));
}

export function removePending(identity: Identity, id: string): void {
  localStorage.removeItem(prefix(identity) + id);
}

function isPendingGeometry(value: unknown): value is PendingGeometry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = Object.entries(value);
  return fields.length > 0 && fields.every(([key, field]) =>
    ['x', 'y', 'w', 'h'].includes(key) &&
    typeof field === 'number' && Number.isFinite(field) &&
    ((key !== 'w' && key !== 'h') || field > 0));
}
