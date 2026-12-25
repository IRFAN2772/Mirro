import { connectorPoints, type BoardObject } from '../shared/board';

type Viewport = { x: number; y: number; scale: number };

export function arrowLayout([x1, y1, x2, y2]: [number, number, number, number], bend = 24) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = Math.hypot(dx, dy) || 1;
  const ox = -dy / length * bend;
  const oy = dx / length * bend;
  return {
    points: [x1, y1, x1 + dx / 3 + ox, y1 + dy / 3 + oy,
      x1 + 2 * dx / 3 + ox, y1 + 2 * dy / 3 + oy, x2, y2],
    labelX: (x1 + x2) / 2 + ox * 0.75 - 60,
    labelY: (y1 + y2) / 2 + oy * 0.75 - 24,
  };
}

export function objectsInViewport(
  objects: BoardObject[],
  viewport: Viewport,
  width: number,
  height: number,
): BoardObject[] {
  const margin = 16 / viewport.scale;
  const left = -viewport.x / viewport.scale - margin;
  const top = -viewport.y / viewport.scale - margin;
  const right = (width - viewport.x) / viewport.scale + margin;
  const bottom = (height - viewport.y) / viewport.scale + margin;
  const byId = new Map(objects.map((object) => [object.id, object]));
  return objects.filter((object) => {
    if (object.type === 'connector') {
      const [x1, y1, x2, y2] = connectorPoints(object, byId);
      return Math.max(x1, x2) + 70 >= left && Math.max(y1, y2) + 70 >= top &&
        Math.min(x1, x2) - 70 <= right && Math.min(y1, y2) - 70 <= bottom;
    }
    return object.x + object.w >= left && object.y + object.h >= top &&
      object.x <= right && object.y <= bottom;
  });
}
