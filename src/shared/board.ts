import * as Y from 'yjs';

export const objectTypes = ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame'] as const;
export const maxContentRequestBytes = 256 * 1024;
export const maxNamedVersions = 10;
export const versionLimitError = `Board has reached the ${maxNamedVersions}-version limit`;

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
