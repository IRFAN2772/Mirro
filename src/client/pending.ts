import { isObjectInput, type BoardObject, type ObjectInput } from '../shared/board';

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
  expected?: PendingGeometry;
  sent: boolean;
  createdAt: number;
};
type PendingText = {
  kind: 'text';
  id: string;
  objectId: string;
  input: { text: string; text_base: string };
  sent: boolean;
  createdAt: number;
};
type PendingLifecycle = {
  id: string;
  objectId: string;
  object: BoardObject;
  operationId: string;
  sent: boolean;
  createdAt: number;
} & ({ kind: 'delete' } | { kind: 'restore' });
export type PendingObject = PendingCreate | PendingEdit | PendingText | PendingLifecycle;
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
      const input = value.input;
      let expected: PendingGeometry | undefined;
      if ('expected' in value && value.expected !== undefined) {
        if (!isPendingGeometry(value.expected) ||
          Object.keys(value.expected).length !== Object.keys(input).length ||
          Object.keys(value.expected).some((key) => !(key in input))) {
          throw new Error('Invalid locally saved change');
        }
        expected = value.expected;
      }
      items.push({
        kind: 'edit', id: value.id, objectId: value.objectId, input,
        ...(expected ? { expected } : {}),
        sent: value.sent, createdAt,
      });
    } else if (value.kind === 'text' &&
      'objectId' in value && typeof value.objectId === 'string' &&
      'input' in value && value.input && typeof value.input === 'object' &&
      'text' in value.input && typeof value.input.text === 'string' &&
      'text_base' in value.input && typeof value.input.text_base === 'string') {
      items.push({
        kind: 'text', id: value.id, objectId: value.objectId,
        input: { text: value.input.text, text_base: value.input.text_base },
        sent: value.sent, createdAt,
      });
    } else if ((value.kind === 'delete' || value.kind === 'restore') &&
      'objectId' in value && typeof value.objectId === 'string' &&
      'operationId' in value && typeof value.operationId === 'string' &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.operationId) &&
      'object' in value && isObjectInput(value.object) && 'id' in value.object &&
      value.object.id === value.objectId) {
      items.push({
        kind: value.kind, id: value.id, objectId: value.objectId,
        object: { ...value.object, id: value.objectId }, operationId: value.operationId,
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
