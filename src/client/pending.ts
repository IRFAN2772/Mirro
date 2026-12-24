import { isObjectInput, type ObjectInput } from '../shared/board';

export type PendingObject = { id: string; input: ObjectInput; sent: boolean };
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
      !('input' in value) || !isObjectInput(value.input) ||
      !('sent' in value) || typeof value.sent !== 'boolean') {
      throw new Error('Invalid locally saved change');
    }
    items.push({ id: value.id, input: value.input, sent: value.sent });
  }
  return items;
}

export function savePending(identity: Identity, item: PendingObject): void {
  localStorage.setItem(prefix(identity) + item.id, JSON.stringify(item));
}

export function removePending(identity: Identity, id: string): void {
  localStorage.removeItem(prefix(identity) + id);
}
