import { expect, test } from '@playwright/test';
import * as Y from 'yjs';

const note = (index: number) => ({
  type: 'sticky', x: (index % 40) * 220, y: Math.floor(index / 40) * 140,
  w: 180, h: 90, text: `Note ${index}`,
});

test('a 2,000-object board opens and paints within two seconds', async ({ page, request }) => {
  test.skip(process.env.MIRRO_PERF !== '1', 'Set MIRRO_PERF=1 to run the large-board benchmark.');
  test.setTimeout(360_000);
  const response = await request.post('/api/eval/session');
  expect(response.ok()).toBe(true);
  const session: { board_id: string; owner_token: string } = await response.json();
  let next = 0;
  await Promise.all(Array.from({ length: 10 }, async () => {
    while (next < 2_000) {
      const index = next++;
      const created = await request.post(`/api/boards/${session.board_id}/objects`, {
        headers: { authorization: `Bearer ${session.owner_token}` },
        data: note(index),
      });
      expect(created.ok()).toBe(true);
    }
  }));
  await page.goto('/');
  await page.getByText('Evaluation access', { exact: true }).click();
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.owner_token);
  const start = Date.now();
  await page.getByRole('button', { name: 'Open board' }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Export board' })).toBeEnabled();
  await expect(page.locator('canvas').first()).toBeVisible();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const elapsed = Date.now() - start;
  console.log(`Board open to canvas paint: ${elapsed} ms`);
  expect(elapsed).toBeLessThan(2_000);

  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Board objects 2000' })).toBeVisible();
  const outline = page.locator('.object-list').getByRole('button');
  await expect(outline).toHaveCount(100);
  await page.getByRole('button', { name: 'Show more objects' }).click();
  await expect(outline).toHaveCount(200);
  const lastObject = outline.last();
  await lastObject.scrollIntoViewIfNeeded();
  await expect(lastObject).toBeInViewport();
});

test('a 2,000-object board paints newly visible notes during a drag', async ({ page }) => {
  const board = 'b'.repeat(64);
  await page.addInitScript((id) => sessionStorage.setItem('mirro:active-board',
    JSON.stringify({ board: id, userId: `token:${'c'.repeat(64)}`, role: 'owner' })), board);
  const doc = new Y.Doc();
  const objects = doc.getMap('objects');
  doc.transact(() => {
    for (let index = 0; index < 2_000; index++) {
      const { x, y, text, ...shape } = note(index);
      objects.set(String(index), new Y.Map(Object.entries({
        ...shape, position: { x, y }, text: new Y.Text(text),
      })));
    }
  });
  const update = Buffer.from(Y.encodeStateAsUpdate(doc));
  doc.destroy();
  await page.routeWebSocket(`**/api/boards/${board}/sync`, (socket) => { socket.send(update); });
  await page.goto('/');
  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Board objects 2000' })).toBeVisible();
  await page.getByRole('button', { name: 'Outline', exact: true }).click();

  const canvas = page.locator('canvas').first();
  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error('Canvas is not visible');
  const travel = 250;
  const x = Math.ceil((bounds.width + 16) / 220) * 220 + 12 - travel;
  const pixel = () => canvas.evaluate((element: HTMLCanvasElement, position) => {
    const rect = element.getBoundingClientRect();
    return Array.from(element.getContext('2d')!.getImageData(
      Math.floor(position * element.width / rect.width), Math.floor(40 * element.height / rect.height), 1, 1,
    ).data);
  }, x);
  // A note just outside the original culling margin must appear before pointer release.
  await expect.poll(pixel).toEqual([0, 0, 0, 0]);
  await page.getByRole('button', { name: 'Pan', exact: true }).click();
  await page.mouse.move(bounds.x + bounds.width - 30, bounds.y + 108);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width - 30 - travel, bounds.y + 108, { steps: 24 });
  await expect.poll(pixel).toEqual([255, 241, 170, 255]);
  await page.mouse.up();
});
