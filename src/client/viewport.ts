import type { BoardObject } from '../shared/board';

type Viewport = { x: number; y: number; scale: number };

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
  return objects.filter((object) =>
    object.x + object.w >= left &&
    object.y + object.h >= top &&
    object.x <= right &&
    object.y <= bottom);
}
