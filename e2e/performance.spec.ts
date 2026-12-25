import { expect, test } from '@playwright/test';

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
        data: {
          type: 'sticky', x: (index % 40) * 220, y: Math.floor(index / 40) * 140,
          w: 180, h: 90, text: `Note ${index}`,
        },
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
  await expect(page.getByRole('heading', { name: 'Board objects 2000' })).toBeVisible();
  await expect(page.locator('canvas').first()).toBeVisible();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const elapsed = Date.now() - start;
  console.log(`Board open to canvas paint: ${elapsed} ms`);
  expect(elapsed).toBeLessThan(2_000);

  const outline = page.locator('.object-list').getByRole('button');
  await expect(outline).toHaveCount(100);
  await page.getByRole('button', { name: 'Show more objects' }).click();
  await expect(outline).toHaveCount(200);
  const lastObject = outline.last();
  await lastObject.scrollIntoViewIfNeeded();
  await expect(lastObject).toBeInViewport();
});
