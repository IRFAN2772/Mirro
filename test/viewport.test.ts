import { expect, it } from 'vitest';
import { arrowLayout, objectsInViewport } from '../src/client/viewport';
import { connectorPoints, type BoardObject } from '../src/shared/board';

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

it('draws attached arrows at shape edges and keeps moved connectors in view', () => {
  const start = object('start', 100, 100);
  const end = object('end', 400, 100);
  const arrow: BoardObject = {
    id: 'arrow', type: 'connector', x: -1000, y: -1000, w: 1, h: 1, text: '',
    startId: start.id, endId: end.id,
  };
  const objects = [start, end, arrow];
  expect(connectorPoints(arrow, new Map(objects.map((item) => [item.id, item]))))
    .toEqual([200, 125, 400, 125]);
  expect(objectsInViewport(objects, { x: -250, y: -100, scale: 1 }, 100, 100))
    .toContain(arrow);
  expect(connectorPoints({ ...arrow, startId: end.id, endId: start.id },
    new Map(objects.map((item) => [item.id, item]))))
    .toEqual([400, 125, 200, 125]);
  expect(arrowLayout([200, 125, 400, 125]).labelY)
    .toBeGreaterThan(arrowLayout([400, 125, 200, 125]).labelY);
});
