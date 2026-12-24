import * as Y from 'yjs';

export const objectTypes = ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame'] as const;
export const maxContentRequestBytes = 256 * 1024;
export const maxNamedVersions = 10;
export const maxCommentBytes = 4 * 1024;
export const maxBoardComments = 500;
export const versionLimitError = `Board has reached the ${maxNamedVersions}-version limit`;
export const commentLimitError = `Board has reached the ${maxBoardComments}-comment limit`;

export type BoardObject = {
  id: string;
  type: (typeof objectTypes)[number];
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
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
    typeof object.text === 'string'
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
    };
    if (!isObjectInput(value)) throw new Error('Invalid stored board object');
    result.push({ ...value, id });
  }
  return result;
}
