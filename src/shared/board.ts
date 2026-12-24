import * as Y from 'yjs';

export const objectTypes = ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame'] as const;
export const maxContentRequestBytes = 256 * 1024;
export const maxNamedVersions = 10;
export const maxCommentBytes = 4 * 1024;
export const maxBoardComments = 500;
export const maxBoardNotifications = 2_000;
export const versionLimitError = `Board has reached the ${maxNamedVersions}-version limit`;
export const commentLimitError = `Board has reached the ${maxBoardComments}-comment limit`;
export const notificationLimitError =
  `Board has reached the ${maxBoardNotifications}-notification limit`;

export type BoardRole = 'owner' | 'editor' | 'commenter' | 'viewer';
export type BoardMember = { id: string; role: BoardRole };

export type BoardObject = {
  id: string;
  type: (typeof objectTypes)[number];
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  startId?: string;
  endId?: string;
  frameId?: string;
};

export type ObjectInput = Omit<BoardObject, 'id'>;

export type BoardComment = {
  id: string;
  object_id: string;
  text: string;
  author_id: string;
  author_role: 'owner' | 'editor' | 'commenter';
  created_at: number;
};

export type BoardNotification = {
  id: string;
  recipient_id: string;
  actor_id: string;
  actor_role: 'owner' | 'editor' | 'commenter';
  object_id: string;
  comment_id: string;
  created_at: number;
  read_at?: number;
};

export function mentionIds(text: string): string[] {
  return [...new Set(Array.from(
    text.matchAll(/@(token:[a-f0-9]{64}|user:[a-f0-9-]{36})\b/gi),
    (match) => match[1].toLowerCase(),
  ))];
}

export function isBoardMember(value: unknown): value is BoardMember {
  return !!value && typeof value === 'object' &&
    'id' in value && typeof value.id === 'string' &&
    (/^token:[a-f0-9]{64}$/.test(value.id) || /^user:[a-f0-9-]{36}$/.test(value.id)) &&
    'role' in value && (value.role === 'owner' || value.role === 'editor' ||
      value.role === 'commenter' || value.role === 'viewer');
}

export function isBoardComment(value: unknown): value is BoardComment {
  return !!value && typeof value === 'object' &&
    'id' in value && typeof value.id === 'string' &&
    'object_id' in value && typeof value.object_id === 'string' &&
    'text' in value && typeof value.text === 'string' &&
    'author_id' in value && typeof value.author_id === 'string' &&
    'author_role' in value &&
    (value.author_role === 'owner' || value.author_role === 'editor' || value.author_role === 'commenter') &&
    'created_at' in value && typeof value.created_at === 'number' && Number.isFinite(value.created_at);
}

export function isBoardNotification(value: unknown): value is BoardNotification {
  return !!value && typeof value === 'object' &&
    'id' in value && typeof value.id === 'string' &&
    'recipient_id' in value && typeof value.recipient_id === 'string' &&
    'actor_id' in value && typeof value.actor_id === 'string' &&
    'actor_role' in value &&
    (value.actor_role === 'owner' || value.actor_role === 'editor' || value.actor_role === 'commenter') &&
    'object_id' in value && typeof value.object_id === 'string' &&
    'comment_id' in value && typeof value.comment_id === 'string' &&
    'created_at' in value && typeof value.created_at === 'number' && Number.isFinite(value.created_at) &&
    (!('read_at' in value) || (typeof value.read_at === 'number' && Number.isFinite(value.read_at)));
}

export function isObjectInput(value: unknown): value is ObjectInput {
  if (!value || typeof value !== 'object') return false;
  const object: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  return (
    typeof object.type === 'string' &&
    objectTypes.some((type) => type === object.type) &&
    typeof object.x === 'number' && Number.isFinite(object.x) &&
    typeof object.y === 'number' && Number.isFinite(object.y) &&
    typeof object.w === 'number' && Number.isFinite(object.w) &&
    typeof object.h === 'number' && Number.isFinite(object.h) &&
    object.w > 0 &&
    object.h > 0 &&
    typeof object.text === 'string' &&
    ['startId', 'endId', 'frameId'].every((key) =>
      object[key] === undefined || typeof object[key] === 'string')
  );
}

export function readObjects(doc: Y.Doc): BoardObject[] {
  const result: BoardObject[] = [];
  for (const [id, object] of doc.getMap<Y.Map<unknown>>('objects')) {
    const deleted = object.get('deleted');
    if (deleted !== undefined && typeof deleted !== 'boolean') throw new Error('Invalid stored board object');
    if (deleted) continue;
    const position = object.get('position');
    const text = object.get('text');
    if (
      !position || typeof position !== 'object' ||
      !('x' in position) || !('y' in position) ||
      typeof position.x !== 'number' || typeof position.y !== 'number' ||
      typeof object.get('type') !== 'string' ||
      typeof object.get('w') !== 'number' || typeof object.get('h') !== 'number' ||
      !(text instanceof Y.Text)
    ) throw new Error('Invalid stored board object');
    const value = {
      id,
      type: object.get('type'),
      x: position.x,
      y: position.y,
      w: object.get('w'),
      h: object.get('h'),
      text: text.toString(),
      ...(typeof object.get('startId') === 'string' ? { startId: object.get('startId') as string } : {}),
      ...(typeof object.get('endId') === 'string' ? { endId: object.get('endId') as string } : {}),
      ...(typeof object.get('frameId') === 'string' ? { frameId: object.get('frameId') as string } : {}),
    };
    if (!isObjectInput(value)) throw new Error('Invalid stored board object');
    result.push({ ...value, id });
  }
  return result;
}
