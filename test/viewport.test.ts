import { expect, it } from 'vitest';
import { objectsInViewport } from '../src/client/viewport';
import type { BoardObject } from '../src/shared/board';

function object(id: string, x: number, y: number): BoardObject {
  return { id, type: 'sticky', x, y, w: 100, h: 50, text: id };
}

it('keeps objects that intersect a transformed viewport with a small render margin', () => {
  const objects = [
    object('visible', 100, 100),
    object('left-edge', -50, 100),
    object('offscreen', 200, 100),
  ];
  expect(objectsInViewport(objects, { x: -100, y: -100, scale: 2 }, 200, 100)
    .map(({ id }) => id)).toEqual(['visible', 'left-edge']);
});

it('limits canvas candidates for a 2,000-object board', () => {
  const objects = Array.from({ length: 2_000 }, (_, index) =>
    object(String(index), (index % 40) * 200, Math.floor(index / 40) * 100));
  const visible = objectsInViewport(objects, { x: 0, y: 0, scale: 1 }, 1_200, 800);
  expect(visible.length).toBe(63);
  expect(visible.length / objects.length).toBeLessThan(0.032);
});
