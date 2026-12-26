import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

async function openEvaluationAccess(page: Page, url = '/') {
  await page.goto(url);
  await page.getByText('Evaluation access', { exact: true }).click();
}

for (const [template, titles] of [
  ['retro', ['What went well', 'What could improve', 'Actions to take']],
  ['user journey', ['Discover', 'Get started', 'Reach the goal', 'Follow up']],
] as const) {
  test(`creates editable frames and stickies from the ${template} template`, async ({ page, request }) => {
    const sessionResponse = await request.post('/api/eval/session');
    const { board_id, owner_token } = await sessionResponse.json<{ board_id: string; owner_token: string }>();
    if (template === 'user journey') await page.setViewportSize({ width: 390, height: 640 });
    await openEvaluationAccess(page);
    await expect(page.getByRole('dialog', { name: 'Open evaluation board' })).toBeInViewport();
    await page.getByLabel('Board ID').fill(board_id);
    await page.getByLabel('Access token').fill(owner_token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: `Use ${template} template` }).click();
    await expect(page.getByText('All changes saved', { exact: true })).toBeVisible({ timeout: 15_000 });
    const response = await request.get(`/api/boards/${board_id}/objects`, {
      headers: { authorization: `Bearer ${owner_token}` },
    });
    const { objects } = await response.json<{ objects: { id: string; text: string; type: string; x: number; frameId?: string }[] }>();
    const frames = objects.filter((object) => object.type === 'frame').sort((a, b) => a.x - b.x);
    expect(frames.map((object) => object.text)).toEqual([...titles]);
    expect(objects.filter((object) => object.type === 'sticky').sort((a, b) => a.x - b.x).map((object) => object.frameId))
      .toEqual(frames.map((object) => object.id));
  });
}

test('downloads all synced objects as SVG, PNG and PDF', async ({ page, request }) => {
  const sessionResponse = await request.post('/api/eval/session');
  const { board_id, owner_token } = await sessionResponse.json<{ board_id: string; owner_token: string }>();
  const text = 'Offscreen <API> & cache';
  const object = await request.post(`/api/boards/${board_id}/objects`, {
    headers: { authorization: `Bearer ${owner_token}` },
    data: { type: 'sticky', x: 2000, y: -300, w: 260, h: 140, text },
  });
  expect(object.ok()).toBe(true);
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(board_id);
  await page.getByLabel('Access token').fill(owner_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  for (const [format, magic] of [
    ['SVG', '<svg'], ['PNG', '\x89PNG\r\n\x1a\n'], ['PDF', '%PDF-'],
  ] as const) {
    await page.getByRole('button', { name: 'Export board' }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'), page.getByRole('button', { name: `Download ${format}` }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(new RegExp(`\\.${format.toLowerCase()}$`));
    const contents = await readFile(await download.path());
    expect(contents.subarray(0, magic.length).toString('latin1')).toBe(magic);
    if (format === 'SVG') expect(contents.toString()).toContain('Offscreen &lt;API&gt; &amp; cache');
  }
});

test('create and connect a request diagram directly on the canvas', async ({ browser, request }) => {
  test.slow();
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string; viewer_token: string } = await response.json();
  const editor = await browser.newPage();
  const viewer = await browser.newPage();
  for (const [page, token] of [[editor, session.editor_token], [viewer, session.viewer_token]] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  }
  await expect(viewer.getByRole('toolbar', { name: 'Canvas tools' })).toHaveCount(0);
  const canvas = editor.locator('canvas').first();
  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error('Canvas is not visible');
  for (const [x, text] of [[260, 'Web app'], [620, 'API']] as const) {
    await editor.getByRole('button', { name: text === 'API' ? 'Database' : 'Service', exact: true }).click();
    await editor.mouse.click(bounds.x + x, bounds.y + 250);
    await expect(editor.getByRole('button', { name: 'Select Untitled rect' })).toBeVisible();
    await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible();
    await editor.mouse.dblclick(bounds.x + x, bounds.y + 250);
    await editor.getByLabel('Canvas object text').fill(text);
    await expect(editor.getByText('Text in input is not saved', { exact: true })).toBeVisible();
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(viewer.getByRole('button', { name: `Select ${text}` })).toBeVisible();
    await expect(editor.getByRole('button', { name: 'Delete selected object' })).toBeEnabled();
  }
  await editor.mouse.dblclick(bounds.x + 260, bounds.y + 250);
  await editor.getByLabel('Canvas object text').fill('Unsaved draft');
  await editor.mouse.dblclick(bounds.x + 620, bounds.y + 250);
  await expect(editor.getByLabel('Canvas object text')).toHaveValue('Unsaved draft');
  await expect(editor.getByRole('alert')).toContainText('Save or cancel the current text edit first.');
  await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
  await editor.getByRole('button', { name: 'Connect', exact: true }).click();
  await editor.mouse.click(bounds.x + 260, bounds.y + 250);
  await expect(editor.getByText('Choose the shape the arrow points to.')).toBeVisible();
  await editor.mouse.click(bounds.x + 620, bounds.y + 250);
  await expect(viewer.getByRole('button', { name: 'Select Untitled connector' })).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Delete selected object' })).toBeEnabled();
  await editor.mouse.dblclick(bounds.x + 440, bounds.y + 250);
  await expect(editor.getByLabel('Canvas object text')).toBeVisible({ timeout: 5000 });
  await editor.getByLabel('Canvas object text').fill('POST /api/login');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(viewer.getByRole('button', { name: 'Select POST /api/login' })).toBeVisible();
  await editor.getByRole('button', { name: 'Connect', exact: true }).click();
  await editor.mouse.move(bounds.x + 620, bounds.y + 250);
  await editor.mouse.down();
  await editor.mouse.move(bounds.x + 260, bounds.y + 250, { steps: 8 });
  await editor.mouse.up();
  await expect(viewer.getByRole('button', { name: 'Select Untitled connector' })).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Delete selected object' })).toBeEnabled();
  await editor.mouse.dblclick(bounds.x + 440, bounds.y + 232);
  await expect(editor.getByLabel('Canvas object text')).toBeVisible({ timeout: 5000 });
  await editor.getByLabel('Canvas object text').fill('200 OK');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(viewer.getByRole('button', { name: 'Select 200 OK' })).toBeVisible();
  const list = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  const { objects } = await list.json<{ objects: { id: string; text: string; startId?: string; endId?: string }[] }>();
  const web = objects.find((object) => object.text === 'Web app');
  const api = objects.find((object) => object.text === 'API');
  expect(web).toMatchObject({ architectureKind: 'service', w: 140, h: 76 });
  expect(api).toMatchObject({ architectureKind: 'database', w: 140, h: 76 });
  expect(objects.find((object) => object.text === 'POST /api/login'))
    .toMatchObject({ startId: web?.id, endId: api?.id });
  expect(objects.find((object) => object.text === '200 OK'))
    .toMatchObject({ startId: api?.id, endId: web?.id });
  if (!web) throw new Error('Web shape was not created');
  const getWeb = async () => {
    const result = await request.get(`/api/boards/${session.board_id}/objects`, {
      headers: { authorization: `Bearer ${session.editor_token}` },
    });
    const value = await result.json<{ objects: { id: string; x: number; y: number }[] }>();
    return value.objects.find((object) => object.id === web.id);
  };
  await editor.mouse.click(bounds.x + 260, bounds.y + 250);
  await editor.mouse.move(bounds.x + 260, bounds.y + 250);
  await editor.mouse.down();
  await editor.mouse.move(bounds.x + 300, bounds.y + 330, { steps: 8 });
  await editor.mouse.up();
  await expect.poll(async () => (await getWeb())?.x).toBe(230);
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(async () => (await getWeb())?.x).toBe(190);
  await editor.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect.poll(async () => (await getWeb())?.x).toBe(230);
  await editor.getByRole('button', { name: 'Delete selected object' }).click();
  await expect(viewer.getByRole('button', { name: 'Select Web app' })).toHaveCount(0);
  await expect(viewer.getByRole('button', { name: 'Select POST /api/login' })).toBeVisible();
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(viewer.getByRole('button', { name: 'Select Web app' })).toBeVisible();
  await expect.poll(async () => {
    const result = await request.get(`/api/boards/${session.board_id}/objects`, {
      headers: { authorization: `Bearer ${session.editor_token}` },
    });
    const value = await result.json<{ objects: { text: string; startId?: string; endId?: string }[] }>();
    return value.objects.find((object) => object.text === 'POST /api/login')?.startId;
  }).toBe(web.id);
  await editor.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect(viewer.getByRole('button', { name: 'Select Web app' })).toHaveCount(0);
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(viewer.getByRole('button', { name: 'Select Web app' })).toBeVisible();
  await editor.reload();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByRole('button', { name: 'Select POST /api/login' })).toBeVisible();
  await editor.close();
  await viewer.close();
});

test('creating a canvas object can be undone and redone', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string; viewer_token: string } = await response.json();
  const editor = await browser.newPage();
  const viewer = await browser.newPage();
  for (const [page, token] of [[editor, session.editor_token], [viewer, session.viewer_token]] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  }
  const bounds = await editor.locator('canvas').first().boundingBox();
  if (!bounds) throw new Error('Canvas is not visible');
  await editor.getByRole('button', { name: 'Service', exact: true }).click();
  await editor.mouse.click(bounds.x + 260, bounds.y + 250);
  await expect(viewer.getByRole('button', { name: 'Select Untitled rect' })).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled();
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(viewer.getByRole('button', { name: 'Select Untitled rect' })).toHaveCount(0);
  await editor.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect(viewer.getByRole('button', { name: 'Select Untitled rect' })).toBeVisible();
  await editor.close();
  await viewer.close();
});

test('creating a board opens it immediately', async ({ page }) => {
  await page.route('**/api/auth/session', (route) => route.fulfill({
    json: { user: { id: '00000000-0000-4000-8000-000000000001', github_login: 'designer', display_name: null } },
  }));
  await page.route('**/api/workspaces', (route) => route.fulfill({
    json: { workspaces: [{ id: 'workspace', name: 'My workspace' }] },
  }));
  await page.route('**/api/workspaces/workspace/boards', (route) => route.fulfill({
    json: route.request().method() === 'POST'
      ? { id: 'a'.repeat(64), workspace_id: 'workspace', name: 'My diagram' }
      : { boards: [] },
  }));
  await page.goto('/');
  await page.getByRole('button', { name: 'My workspace Workspace' }).click();
  const workspace = page.getByRole('dialog', { name: 'Workspace', exact: true });
  await expect(workspace.getByText('My workspace', { exact: true })).toBeVisible();
  await workspace.getByRole('button', { name: 'New workspace', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'New workspace' }).getByRole('textbox', { name: 'Workspace name' }))
    .toBeVisible();
  await page.getByRole('button', { name: 'Close workspace dialog' }).click();
  await page.getByRole('button', { name: 'New board', exact: true }).click();
  await page.getByRole('textbox', { name: 'New board', exact: true }).fill('My diagram');
  await page.getByRole('button', { name: 'Create board' }).click();
  await expect(page.getByRole('heading', { name: 'My diagram' })).toBeVisible();
  await expect(page.getByRole('toolbar', { name: 'Canvas tools' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Boards' }).getByRole('button', { name: /My diagram/ }))
    .toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.side-bottom').getByText('designer', { exact: true })).toBeVisible();
  await expect(page.locator('.side-bottom').getByRole('button', { name: /account|sign out/i })).toHaveCount(0);
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await expect(page.getByRole('navigation', { name: 'Boards' })).toBeHidden();
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Sign out' })).toBeVisible();
});

for (const existingWorkspace of [false, true]) test(`signing in through an invitation opens its board and workspace (existing workspace: ${existingWorkspace})`, async ({ page }) => {
  const boardId = 'a'.repeat(64);
  const token = `${boardId}.00000000-0000-4000-8000-000000000002`;
  let accepted = false;
  let signedIn = false;
  await page.route('**/api/auth/session', (route) => route.fulfill(signedIn
    ? { json: { user: { id: '00000000-0000-4000-8000-000000000001', github_login: 'guest', display_name: null } } }
    : { status: 401 }));
  await page.route('**/api/invitations/*', (route) => {
    if (route.request().method() === 'POST') accepted = true;
    return route.fulfill({ json: { role: 'editor' } });
  });
  await page.route('**/api/workspaces', (route) => route.fulfill({
    json: { workspaces: [
      ...(existingWorkspace ? [{ id: 'existing', name: 'Existing workspace' }] : []),
      ...(accepted ? [{ id: 'shared', name: 'Shared workspace' }] : []),
    ] },
  }));
  await page.route('**/api/workspaces/existing/boards', (route) => route.fulfill({ json: { boards: [] } }));
  await page.route('**/api/workspaces/shared/boards', (route) => route.fulfill({
    json: { boards: [{ id: boardId, workspace_id: 'shared', name: 'Shared board', role: 'editor' }] },
  }));
  await page.route(`**/api/boards/${boardId}`, (route) => route.fulfill({
    json: { id: boardId, workspace_id: 'shared', name: 'Shared board', role: 'editor' },
  }));
  await page.goto(`/?invite=${token}`);
  await expect(page.getByText('Sign in to accept.')).toBeVisible();
  signedIn = true;
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Shared board' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Shared workspace Workspace' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Boards' }).getByRole('button', { name: /Shared board/ }))
    .toBeVisible();
  await expect(page.getByText('Invitation: editor access')).toHaveCount(0);
  expect(accepted).toBe(true);
});

test('a board created on another device appears without reloading', async ({ browser }) => {
  const boards: Array<{ id: string; workspace_id: string; name: string; role: string }> = [];
  const workspaces = [{ id: 'workspace', name: 'My workspace' }];
  const pages = [await browser.newPage(), await browser.newPage()];
  for (const page of pages) {
    await page.route('**/api/auth/session', (route) => route.fulfill({
      json: { user: { id: '00000000-0000-4000-8000-000000000001', github_login: 'designer', display_name: null } },
    }));
    await page.route('**/api/workspaces', (route) => {
      if (route.request().method() === 'POST') {
        const { name } = route.request().postDataJSON() as { name: string };
        const created = { id: 'second', name };
        workspaces.push(created);
        return route.fulfill({ json: created });
      }
      return route.fulfill({ json: { workspaces } });
    });
    await page.route('**/api/workspaces/workspace/boards', async (route) => {
      if (route.request().method() === 'POST') {
        const { name } = route.request().postDataJSON() as { name: string };
        const board = { id: 'a'.repeat(64), workspace_id: 'workspace', name, role: 'owner' };
        boards.push(board);
        await route.fulfill({ json: board });
      } else {
        await route.fulfill({ json: { boards } });
      }
    });
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'My workspace Workspace' })).toBeVisible();
  }
  await pages[0].getByRole('button', { name: 'New board', exact: true }).click();
  await pages[0].getByRole('textbox', { name: 'New board', exact: true }).fill('Another device board');
  await pages[0].getByRole('button', { name: 'Create board' }).click();
  await expect(pages[1].getByRole('navigation', { name: 'Boards' })
    .getByRole('button', { name: /Another device board/ })).toBeVisible({ timeout: 8000 });
  await pages[0].getByRole('button', { name: 'My workspace Workspace' }).click();
  await pages[0].getByRole('button', { name: 'New workspace', exact: true }).click();
  await pages[0].getByRole('textbox', { name: 'Workspace name' }).fill('Another workspace');
  await pages[0].getByRole('button', { name: 'Create workspace' }).click();
  await pages[1].getByRole('button', { name: 'My workspace Workspace' }).click();
  await expect(pages[1].getByLabel('Switch workspace').getByRole('option', { name: 'Another workspace' }))
    .toHaveCount(1, { timeout: 8000 });
  await Promise.all(pages.map((page) => page.close()));
});

test('the API example creates real connected objects and opens the outline', async ({ page, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string } = await response.json();
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.owner_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await page.getByRole('button', { name: 'Use API example' }).click();
  await expect(page.getByText('All changes saved', { exact: true })).toBeVisible();
  const objects = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
  });
  const result: { objects: { id: string; text: string; startId?: string; endId?: string }[] } = await objects.json();
  const ids = new Map(result.objects.map((object) => [object.text, object.id]));
  expect(result.objects).toHaveLength(5);
  expect(result.objects).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: 'HTTPS', startId: ids.get('Browser'), endId: ids.get('API') }),
    expect.objectContaining({ text: 'SQL', startId: ids.get('API'), endId: ids.get('Database') }),
  ]));
  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Outline' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Select Database' })).toBeVisible();
});

test('evaluator and browser edits appear live for another viewer', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  expect(response.ok()).toBe(true);
  const session: { board_id: string; editor_token: string; viewer_token: string } = await response.json();
  const editor = await browser.newPage();
  const viewer = await browser.newPage();

  for (const [page, token] of [[editor, session.editor_token], [viewer, session.viewer_token]] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  }

  const create = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { type: 'sticky', x: 10, y: 20, w: 200, h: 100, text: 'From the API' },
  });
  expect(create.ok()).toBe(true);
  await expect(viewer.getByText('From the API', { exact: true })).toBeVisible();

  await editor.getByLabel('New sticky').fill('From the browser');
  await editor.getByRole('button', { name: 'Add sticky' }).click();
  await expect(viewer.getByText('From the browser', { exact: true })).toBeVisible();

  await editor.close();
  await viewer.close();
});

test('ten browser sessions see concurrent editor additions', async ({ browser, request }) => {
  test.slow();
  const response = await request.post('/api/eval/session');
  expect(response.ok()).toBe(true);
  const session: { board_id: string; owner_token: string; editor_token: string } = await response.json();
  const pages = await Promise.all(Array.from({ length: 10 }, () => browser.newPage()));
  await Promise.all(pages.map(async (page, index) => {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(index % 2 ? session.editor_token : session.owner_token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible({ timeout: 20_000 });
    await page.getByLabel('New sticky').fill(`Editor note ${index}`);
  }));
  await Promise.all(pages.map((page) => page.getByRole('button', { name: 'Add sticky' }).click()));
  const expected = Array.from({ length: 10 }, (_, index) => `Editor note ${index}`);
  await Promise.all(pages.map(async (page) => {
    const items = page.locator('.object-list').getByRole('listitem');
    await expect(items).toHaveCount(10, { timeout: 20_000 });
    expect((await items.allTextContents()).sort()).toEqual(expected);
    await page.close();
  }));
});

test('a disconnected browser reconnects and catches up on missed edits', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const page = await browser.newPage();
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.editor_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await page.context().setOffline(true);
  await expect(page.getByText('Offline', { exact: true })).toBeVisible();

  const create = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { type: 'sticky', x: 10, y: 20, w: 200, h: 100, text: 'While disconnected' },
  });
  expect(create.ok()).toBe(true);
  await page.context().setOffline(false);
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(page.getByText('While disconnected', { exact: true })).toBeVisible();
  await page.close();
});

test('a sticky created offline stays pending and reaches another viewer after reconnect', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string; viewer_token: string } = await response.json();
  const editor = await browser.newPage();
  const viewer = await browser.newPage();
  for (const [page, token] of [[editor, session.editor_token], [viewer, session.viewer_token]] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  }
  await editor.context().setOffline(true);
  await expect(editor.getByText('Offline', { exact: true })).toBeVisible();
  await editor.getByLabel('New sticky').fill('Offline idea');
  await editor.getByRole('button', { name: 'Add sticky' }).click();
  await expect(editor.getByText('Offline idea', { exact: true })).toBeVisible();
  await expect(editor.getByText('1 change saved locally', { exact: true })).toBeVisible();
  await expect(viewer.getByText('Offline idea', { exact: true })).toHaveCount(0);

  await expect(editor.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled({ timeout: 3000 });
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(editor.getByText('Offline idea', { exact: true })).toHaveCount(0);
  await editor.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect(editor.getByText('Offline idea', { exact: true })).toBeVisible();
  await editor.context().setOffline(false);
  await expect(viewer.getByText('Offline idea', { exact: true })).toBeVisible();
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible();
  await editor.close();
  await viewer.close();
});

test('an offline creation undone before reconnect does not remain pending', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const editor = await browser.newPage();
  await openEvaluationAccess(editor);
  await editor.getByLabel('Board ID').fill(session.board_id);
  await editor.getByLabel('Access token').fill(session.editor_token);
  await editor.getByRole('button', { name: 'Open board' }).click();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByText('Offline ready', { exact: true })).toBeVisible();
  await editor.context().setOffline(true);
  await expect(editor.getByText('Offline', { exact: true })).toBeVisible();
  await editor.getByLabel('New sticky').fill('Reverted creation');
  await editor.getByRole('button', { name: 'Add sticky' }).click();
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await editor.context().setOffline(false);
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible();
  const list = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  expect((await list.json()).objects).toHaveLength(0);
  await editor.close();
});

test('offline changes and the cached board survive a refresh before syncing', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const editor = await browser.newPage();
  await openEvaluationAccess(editor);
  await editor.getByLabel('Board ID').fill(session.board_id);
  await editor.getByLabel('Access token').fill(session.editor_token);
  await editor.getByRole('button', { name: 'Open board' }).click();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByText('Connected', { exact: true })).toBeVisible();
  const existing = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { type: 'sticky', x: 10, y: 20, w: 200, h: 100, text: 'Already on board' },
  });
  expect(existing.ok()).toBe(true);
  await expect(editor.getByText('Already on board', { exact: true })).toBeVisible();
  await expect(editor.getByText('Offline ready', { exact: true })).toBeVisible();
  await editor.context().setOffline(true);
  await editor.getByLabel('New sticky').fill('Keep across refresh');
  await editor.getByRole('button', { name: 'Add sticky' }).click();
  await expect(editor.getByText('1 change saved locally', { exact: true })).toBeVisible();
  await editor.reload();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByText('Already on board', { exact: true })).toBeVisible();
  await expect(editor.getByText('Keep across refresh', { exact: true })).toBeVisible();
  await expect(editor.getByText('1 change saved locally', { exact: true })).toBeVisible();
  await editor.context().setOffline(false);
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible();
  const list = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  expect((await list.json()).objects.map((object: { text: string }) => object.text).sort())
    .toEqual(['Already on board', 'Keep across refresh']);
  await editor.close();
});

test('pending changes stay isolated when the signed-in identity changes', async ({ browser, request, baseURL }) => {
  if (!baseURL) throw new Error('The test server URL is not configured');
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string; viewer_token: string } = await response.json();
  const context = await browser.newContext({ baseURL });
  const editor = await context.newPage();
  const viewer = await context.newPage();
  for (const [page, token] of [[editor, session.editor_token], [viewer, session.viewer_token]] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  }
  await context.setOffline(true);
  await editor.getByLabel('New sticky').fill('Only the editor can sync this');
  await editor.getByRole('button', { name: 'Add sticky' }).click();
  await expect(editor.getByText('1 change saved locally', { exact: true })).toBeVisible();
  await context.setOffline(false);
  await expect(editor.getByRole('alert')).toContainText('access changed or was denied');
  await expect(viewer.getByText('Only the editor can sync this', { exact: true })).toHaveCount(0);

  const restore = await context.request.post('/api/eval/bootstrap', {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { board_id: session.board_id },
  });
  expect(restore.ok()).toBe(true);
  await expect(viewer.getByText('Only the editor can sync this', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible();
  await expect(editor.getByRole('alert')).toHaveCount(0);
  await context.close();
});

test('a lost acknowledgement retries without duplicating a committed sticky', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const editor = await browser.newPage();
  await openEvaluationAccess(editor);
  await editor.getByLabel('Board ID').fill(session.board_id);
  await editor.getByLabel('Access token').fill(session.editor_token);
  await editor.getByRole('button', { name: 'Open board' }).click();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByText('Connected', { exact: true })).toBeVisible();
  let first = true;
  await editor.route(`**/api/boards/${session.board_id}/objects`, async (route) => {
    if (first && route.request().method() === 'POST') {
      first = false;
      const saved = await route.fetch();
      expect(saved.ok()).toBe(true);
      await route.abort('failed');
    } else {
      await route.continue();
    }
  });
  await editor.getByLabel('New sticky').fill('Retry safely');
  await editor.getByRole('button', { name: 'Add sticky' }).click();
  await expect(editor.getByRole('alert')).toContainText('Unable to sync pending changes');
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible({ timeout: 15_000 });
  const list = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  const result: { objects: { text: string }[] } = await list.json();
  expect(result.objects.map((object) => object.text)).toEqual(['Retry safely']);
  await editor.close();
});

test('a malformed success response does not discard a pending sticky', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const editor = await browser.newPage();
  await openEvaluationAccess(editor);
  await editor.getByLabel('Board ID').fill(session.board_id);
  await editor.getByLabel('Access token').fill(session.editor_token);
  await editor.getByRole('button', { name: 'Open board' }).click();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByText('Connected', { exact: true })).toBeVisible();
  let first = true;
  await editor.route(`**/api/boards/${session.board_id}/objects`, async (route) => {
    if (first && route.request().method() === 'POST') {
      first = false;
      await route.fulfill({ status: 200, json: {} });
    } else {
      await route.continue();
    }
  });
  await editor.getByLabel('New sticky').fill('Still pending');
  await editor.getByRole('button', { name: 'Add sticky' }).click();
  await expect(editor.getByRole('alert')).toContainText('Unable to sync pending changes');
  await expect(editor.getByText('1 change saved locally', { exact: true })).toBeVisible();
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible({ timeout: 15_000 });
  const list = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  const result: { objects: { text: string }[] } = await list.json();
  expect(result.objects.map((object) => object.text)).toEqual(['Still pending']);
  await editor.close();
});

test('a user can zoom and pan the canvas without changing board objects', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const endpoint = `/api/boards/${session.board_id}/objects`;
  const create = await request.post(endpoint, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { type: 'sticky', x: 80, y: 80, w: 200, h: 120, text: 'Canvas note' },
  });
  expect(create.ok()).toBe(true);
  const page = await browser.newPage();
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.editor_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.getByText('Canvas note', { exact: true })).toBeVisible();
  const canvas = page.locator('canvas').first();
  const before = await canvas.screenshot();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect(page.getByLabel('Zoom level')).toHaveText('125%');
  const zoomed = await canvas.screenshot();
  expect(zoomed.equals(before)).toBe(false);
  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error('Canvas is not visible');
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.wheel(0, -100);
  await expect(page.getByLabel('Zoom level')).toHaveText('138%');
  const wheelZoomed = await canvas.screenshot();
  expect(wheelZoomed.equals(zoomed)).toBe(false);
  await page.mouse.move(bounds.x + bounds.width - 80, bounds.y + bounds.height - 80);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width - 180, bounds.y + bounds.height - 130, { steps: 5 });
  await page.mouse.up();
  const panned = await canvas.screenshot();
  expect(panned.equals(wheelZoomed)).toBe(false);
  const list = await request.get(endpoint, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  expect(await list.json()).toMatchObject({ objects: [{ x: 80, y: 80 }] });
  await page.close();
});

test('collaborators see live cursors that disappear when a user leaves', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string; viewer_token: string } = await response.json();
  const editor = await browser.newPage();
  const viewer = await browser.newPage();
  for (const [page, token] of [[editor, session.editor_token], [viewer, session.viewer_token]] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  }
  await editor.locator('canvas').first().hover({ position: { x: 180, y: 120 } });
  await expect(viewer.getByLabel('editor cursor')).toBeVisible();
  await editor.close();
  await expect(viewer.getByLabel('editor cursor')).toHaveCount(0);
  const list = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.viewer_token}` },
  });
  expect(await list.json()).toEqual({ objects: [] });
  await viewer.close();
});

test('an editor can create different object types while offline', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const page = await browser.newPage();
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.editor_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await page.context().setOffline(true);
  const types = ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame'];
  for (const type of types) {
    await page.getByLabel('Object type').selectOption(type);
    await page.getByLabel(`New ${type}`).fill(`Offline ${type}`);
    await page.getByRole('button', { name: `Add ${type}` }).click();
  }
  await expect(page.getByText('6 changes saved locally', { exact: true })).toBeVisible();
  await page.context().setOffline(false);
  await expect(page.getByText('All changes saved', { exact: true })).toBeVisible();
  const list = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  const result: { objects: { type: string; text: string }[] } = await list.json();
  expect(result.objects.map(({ type, text }) => `${type}:${text}`).sort())
    .toEqual(types.map((type) => `${type}:Offline ${type}`).sort());
  await page.close();
});

test('a local storage failure keeps the unsaved text visible', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const page = await browser.newPage();
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.editor_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await page.context().setOffline(true);
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('mirro:pending:')) throw new DOMException('Storage full', 'QuotaExceededError');
      return original.call(this, key, value);
    };
  });
  await page.getByLabel('New sticky').fill('Do not lose this');
  await page.getByRole('button', { name: 'Add sticky' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Unable to save this change locally' })).toBeVisible();
  await expect(page.getByLabel('New sticky')).toHaveValue('Do not lose this');
  await page.close();
});

test('an oversized offline object stays in the input instead of entering the sync queue', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const page = await browser.newPage();
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.editor_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await page.context().setOffline(true);
  await page.getByLabel('New sticky').fill('é'.repeat(131_072));
  await page.getByRole('button', { name: 'Add sticky' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'exceeds the 256 KiB limit' })).toBeVisible();
  await expect(page.getByLabel('New sticky')).toHaveValue('é'.repeat(131_072));
  await expect(page.getByText('Text in input is not saved', { exact: true })).toBeVisible();
  await page.close();
});

for (const [status, message] of [
  [413, 'exceeds the server size limit'],
  [507, "would exceed the board's 7 MiB limit"],
] as const) test(`a ${status}-rejected pending object remains local without blocking later objects`, async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const page = await browser.newPage();
  let rejectedAttempts = 0;
  let reject = true;
  await page.route(`**/api/boards/${session.board_id}/objects`, async (route) => {
    if (reject && route.request().method() === 'POST' && route.request().postDataJSON().text === 'Rejected change') {
      rejectedAttempts++;
      await route.fulfill({ status, body: 'Rejected' });
    } else {
      await route.continue();
    }
  });
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.editor_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(page.getByText('Offline ready', { exact: true })).toBeVisible();
  await page.getByLabel('New sticky').fill('Rejected change');
  await page.getByRole('button', { name: 'Add sticky' }).click();
  await expect(page.getByRole('alert')).toContainText(message);
  await page.waitForTimeout(5500);
  expect(rejectedAttempts).toBe(1);
  await page.getByLabel('New sticky').fill('Valid later change');
  await expect(page.getByText('Text in input is not saved', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Add sticky' }).click();
  await expect(page.getByText('1 change saved locally', { exact: true })).toBeVisible();
  await expect.poll(async () => {
    const list = await request.get(`/api/boards/${session.board_id}/objects`, {
      headers: { authorization: `Bearer ${session.editor_token}` },
    });
    const value: { objects: { text: string }[] } = await list.json();
    return value.objects.map((object) => object.text);
  }).toEqual(['Valid later change']);
  await expect(page.getByRole('alert')).toContainText(message);
  await page.context().setOffline(true);
  await page.reload();
  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.getByText('Rejected change', { exact: true })).toBeVisible();
  await expect(page.getByText('1 change saved locally', { exact: true })).toBeVisible();
  reject = false;
  await page.context().setOffline(false);
  await expect(page.getByText('All changes saved', { exact: true })).toBeVisible({ timeout: 15_000 });
  const list = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  const value: { objects: { text: string }[] } = await list.json();
  expect(value.objects.map((object) => object.text).sort()).toEqual(['Rejected change', 'Valid later change']);
  await page.close();
});

test('a capacity-rejected restore reports that it was not applied', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string } = await response.json();
  const page = await browser.newPage();
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.owner_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await page.getByLabel('Version name').fill('Baseline');
  await page.getByRole('button', { name: 'Save version' }).click();
  await expect(page.getByRole('button', { name: 'Restore Baseline' })).toBeVisible();
  await page.route(`**/api/boards/${session.board_id}/versions/*/restore`, (route) =>
    route.fulfill({ status: 507, body: 'Board state exceeds 7 MiB' }));
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Restore Baseline' }).click();
  await expect(page.getByText("Restore was not applied: it would exceed the board's 7 MiB limit.")).toBeVisible();
  await page.close();
});

test('closing a board warns before discarding unsaved input', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const page = await browser.newPage();
  await openEvaluationAccess(page);
  async function open() {
    if (!await page.getByLabel('Board ID').isVisible()) {
      await page.getByText('Evaluation access', { exact: true }).click();
    }
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(session.editor_token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  }
  await open();
  await page.getByLabel('New sticky').fill('Unsaved draft');
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.getByRole('button', { name: 'Close board' }).click();
  await expect(page.getByLabel('New sticky')).toHaveValue('Unsaved draft');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Close board' }).click();
  await open();
  await expect(page.getByLabel('New sticky')).toHaveValue('');
  await page.close();
});

test('closing a board preserves pending edits for the same identity only', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string; viewer_token: string } = await response.json();
  const page = await browser.newPage();
  await openEvaluationAccess(page);
  async function open(token: string) {
    if (!await page.getByLabel('Board ID').isVisible()) {
      await page.getByText('Evaluation access', { exact: true }).click();
    }
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  }
  await open(session.editor_token);
  await page.context().setOffline(true);
  await page.getByLabel('New sticky').fill('Pending for editor');
  await page.getByRole('button', { name: 'Add sticky' }).click();
  await expect(page.getByText('1 change saved locally', { exact: true })).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Close board' }).click();
  await page.context().setOffline(false);
  await open(session.viewer_token);
  await expect(page.getByText('Pending for editor', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close board' }).click();
  await open(session.editor_token);
  await expect(page.getByText('Pending for editor', { exact: true })).toBeVisible();
  await expect(page.getByText('All changes saved', { exact: true })).toBeVisible();
  await page.close();
});

test('an oversized version name stays in the input and can be shortened', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string } = await response.json();
  const page = await browser.newPage();
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.owner_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  const name = 'é'.repeat(131_072);
  await page.getByLabel('Version name').fill(name);
  await page.getByRole('button', { name: 'Save version' }).click();
  await expect(page.getByText('Version request exceeds 256 KiB. Your name remains in the input.')).toBeVisible();
  await expect(page.getByLabel('Version name')).toHaveValue(name);
  const history = await request.get(`/api/boards/${session.board_id}/versions`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
  });
  expect((await history.json()).versions).toHaveLength(0);
  await page.getByLabel('Version name').fill('Short name');
  await page.getByRole('button', { name: 'Save version' }).click();
  await expect(page.getByRole('button', { name: 'Restore Short name' })).toBeVisible();
  await page.close();
});

test('a full version history explains how to save after deleting a version', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string } = await response.json();
  for (let index = 0; index < 10; index++) {
    const saved = await request.post(`/api/boards/${session.board_id}/versions`, {
      headers: { authorization: `Bearer ${session.owner_token}` }, data: { name: `Version ${index}` },
    });
    expect(saved.ok()).toBe(true);
  }
  const page = await browser.newPage();
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.owner_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Delete Version 0' })).toBeVisible();
  await page.getByLabel('Version name').fill('New version');
  await page.getByRole('button', { name: 'Save version' }).click();
  await expect(page.getByText('Board has reached the 10-version limit. Delete a version before saving another.')).toBeVisible();
  await expect(page.getByLabel('Version name')).toHaveValue('New version');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete Version 0' }).click();
  await expect(page.getByRole('button', { name: 'Delete Version 0' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Save version' }).click();
  await expect(page.getByRole('button', { name: 'Restore New version' })).toBeVisible();
  await page.close();
});

test('version history updates for other collaborators without refreshing', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string; editor_token: string; viewer_token: string } =
    await response.json();
  const owner = await browser.newPage();
  const editor = await browser.newPage();
  const viewer = await browser.newPage();
  for (const [page, token] of [
    [owner, session.owner_token], [editor, session.editor_token], [viewer, session.viewer_token],
  ] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  }
  await owner.getByLabel('New sticky').fill('Before restore');
  await owner.getByRole('button', { name: 'Add sticky' }).click();
  await expect(owner.getByText('All changes saved', { exact: true })).toBeVisible();
  await owner.getByRole('button', { name: 'History', exact: true }).click();
  await owner.getByLabel('Version name').fill('Shared baseline');
  await owner.getByRole('button', { name: 'Save version' }).click();
  await editor.getByRole('button', { name: 'History', exact: true }).click();
  await viewer.getByRole('button', { name: 'History', exact: true }).click();
  await expect(editor.getByRole('button', { name: 'Restore Shared baseline' })).toBeVisible();
  await expect(viewer.getByRole('region', { name: 'Version history' }).getByText('Shared baseline')).toBeVisible();
  await expect(viewer.getByRole('button', { name: 'Restore Shared baseline' })).toHaveCount(0);

  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await editor.getByLabel('New sticky').fill('After baseline');
  await editor.getByRole('button', { name: 'Add sticky' }).click();
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible();
  editor.once('dialog', (dialog) => dialog.accept());
  await editor.getByRole('button', { name: 'History', exact: true }).click();
  await editor.getByRole('button', { name: 'Restore Shared baseline' }).click();
  await expect(owner.getByText('After baseline', { exact: true })).toHaveCount(0);
  await expect(owner.getByText('editor restored Shared baseline', { exact: true })).toBeVisible();
  await expect(viewer.getByText('editor restored Shared baseline', { exact: true })).toBeVisible();
  owner.once('dialog', (dialog) => dialog.accept());
  await owner.getByRole('button', { name: 'Delete Shared baseline' }).click();
  await expect(editor.getByRole('button', { name: 'Restore Shared baseline' })).toHaveCount(0);
  await expect(viewer.getByText('editor restored a removed version', { exact: true })).toBeVisible();
  await Promise.all([owner.close(), editor.close(), viewer.close()]);
});

test('a shared restore preserves an offline editor later creation', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string; editor_token: string } = await response.json();
  const owner = await browser.newPage();
  const editor = await browser.newPage();
  for (const [page, token] of [[owner, session.owner_token], [editor, session.editor_token]] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  }
  await owner.getByLabel('New sticky').fill('Before version');
  await owner.getByRole('button', { name: 'Add sticky' }).click();
  await expect(owner.getByText('All changes saved', { exact: true })).toBeVisible();
  await owner.getByRole('button', { name: 'History', exact: true }).click();
  await owner.getByLabel('Version name').fill('Baseline');
  await owner.getByRole('button', { name: 'Save version' }).click();
  await expect(owner.getByRole('button', { name: 'Restore Baseline' })).toBeVisible();

  await editor.context().setOffline(true);
  await editor.getByLabel('New sticky').fill('Offline creation');
  await editor.getByRole('button', { name: 'Add sticky' }).click();
  await expect(editor.getByText('1 change saved locally', { exact: true })).toBeVisible();
  await owner.getByRole('button', { name: 'Outline', exact: true }).click();
  await owner.getByLabel('New sticky').fill('After version');
  await owner.getByRole('button', { name: 'Add sticky' }).click();
  await expect(owner.getByText('All changes saved', { exact: true })).toBeVisible();
  owner.once('dialog', (dialog) => dialog.accept());
  await owner.getByRole('button', { name: 'History', exact: true }).click();
  await owner.getByRole('button', { name: 'Restore Baseline' }).click();
  await expect(owner.getByText('owner restored Baseline', { exact: true })).toBeVisible();

  await editor.context().setOffline(false);
  await owner.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(owner.getByText('Offline creation', { exact: true })).toBeVisible();
  await expect(owner.getByText('After version', { exact: true })).toHaveCount(0);
  await expect(owner.getByText('Before version', { exact: true })).toBeVisible();
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible();
  await owner.getByRole('button', { name: 'History', exact: true }).click();
  await expect(owner.getByText('owner restored Baseline', { exact: true })).toBeVisible();
  owner.once('dialog', (dialog) => dialog.accept());
  await owner.getByRole('button', { name: 'Delete Baseline' }).click();
  await expect(owner.getByRole('button', { name: 'Restore Baseline' })).toHaveCount(0);
  await expect(owner.getByText('owner restored a removed version', { exact: true })).toBeVisible();
  await owner.close();
  await editor.close();
});

test('a lost create acknowledgement can recover after a restore', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string; editor_token: string } = await response.json();
  const owner = await browser.newPage();
  const editor = await browser.newPage();
  for (const [page, token] of [[owner, session.owner_token], [editor, session.editor_token]] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  }
  await owner.getByRole('button', { name: 'History', exact: true }).click();
  await owner.getByLabel('Version name').fill('Empty');
  await owner.getByRole('button', { name: 'Save version' }).click();
  await expect(owner.getByRole('button', { name: 'Restore Empty' })).toBeVisible();
  await owner.getByRole('button', { name: 'Outline', exact: true }).click();
  let first = true;
  await editor.route(`**/api/boards/${session.board_id}/objects`, async (route) => {
    if (first && route.request().method() === 'POST') {
      first = false;
      const saved = await route.fetch();
      expect(saved.ok()).toBe(true);
      await route.abort('failed');
    } else {
      await route.continue();
    }
  });
  await editor.getByLabel('New sticky').fill('Recover after restore');
  await editor.getByRole('button', { name: 'Add sticky' }).click();
  await expect(editor.getByRole('alert')).toContainText('Unable to sync pending changes');
  await expect(owner.getByText('Recover after restore', { exact: true })).toBeVisible();
  await editor.context().setOffline(true);
  await expect(editor.getByText('Offline', { exact: true })).toBeVisible();
  await owner.getByRole('button', { name: 'History', exact: true }).click();
  owner.once('dialog', (dialog) => dialog.accept());
  await owner.getByRole('button', { name: 'Restore Empty' }).click();
  await expect(owner.getByText('owner restored Empty', { exact: true })).toBeVisible();
  await owner.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(owner.getByText('Recover after restore', { exact: true })).toHaveCount(0);
  await editor.context().setOffline(false);
  await expect(owner.getByText('Recover after restore', { exact: true })).toBeVisible();
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible();
  await owner.close();
  await editor.close();
});

test('a confirmed create missing from the reconnect snapshot recovers after restore', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string; editor_token: string } = await response.json();
  const owner = await browser.newPage();
  const editor = await browser.newPage();
  let dropUpdates = true;
  await editor.routeWebSocket(`**/api/boards/${session.board_id}/sync`, (socket) => {
    const server = socket.connectToServer();
    let first = true;
    server.onMessage((message) => {
      if (typeof message !== 'string') {
        if (!first && dropUpdates) return;
        first = false;
      }
      socket.send(message);
    });
  });
  for (const [page, token] of [[owner, session.owner_token], [editor, session.editor_token]] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  }
  await owner.getByRole('button', { name: 'History', exact: true }).click();
  await owner.getByLabel('Version name').fill('Empty');
  await owner.getByRole('button', { name: 'Save version' }).click();
  await expect(owner.getByRole('button', { name: 'Restore Empty' })).toBeVisible();
  await owner.getByRole('button', { name: 'Outline', exact: true }).click();
  await editor.getByLabel('New sticky').fill('Awaiting observation');
  await editor.getByRole('button', { name: 'Add sticky' }).click();
  await expect(editor.getByText('Waiting for board confirmation', { exact: true })).toBeVisible();
  await expect(owner.getByText('Awaiting observation', { exact: true })).toBeVisible();
  await editor.context().setOffline(true);
  await owner.getByRole('button', { name: 'History', exact: true }).click();
  owner.once('dialog', (dialog) => dialog.accept());
  await owner.getByRole('button', { name: 'Restore Empty' }).click();
  await expect(owner.getByText('owner restored Empty', { exact: true })).toBeVisible();
  await owner.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(owner.getByText('Awaiting observation', { exact: true })).toHaveCount(0);
  dropUpdates = false;
  await editor.context().setOffline(false);
  await expect(owner.getByText('Awaiting observation', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible();
  await owner.close();
  await editor.close();
});

test('an offline tab does not confirm another tab change from a stale board', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string; editor_token: string } = await response.json();
  const context = await browser.newContext();
  const observer = await context.newPage();
  const editor = await context.newPage();
  const owner = await browser.newPage();
  await editor.routeWebSocket(`**/api/boards/${session.board_id}/sync`, (socket) => {
    const server = socket.connectToServer();
    let first = true;
    server.onMessage((message) => {
      if (typeof message !== 'string') {
        if (!first) return;
        first = false;
      }
      socket.send(message);
    });
  });
  for (const [page, token] of [[observer, session.editor_token], [editor, session.editor_token], [owner, session.owner_token]] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  }
  await owner.getByRole('button', { name: 'History', exact: true }).click();
  await owner.getByLabel('Version name').fill('Empty');
  await owner.getByRole('button', { name: 'Save version' }).click();
  await expect(owner.getByRole('button', { name: 'Restore Empty' })).toBeVisible();
  await owner.getByRole('button', { name: 'Outline', exact: true }).click();

  await observer.route(`**/api/boards/${session.board_id}/objects`, (route) => route.abort());
  let releaseResponse!: () => void;
  const responseGate = new Promise<void>((resolve) => { releaseResponse = resolve; });
  await editor.route(`**/api/boards/${session.board_id}/objects`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const saved = await route.fetch();
    await responseGate;
    await route.fulfill({ response: saved });
  });
  await editor.getByLabel('New sticky').fill('Recover from stale cache');
  await editor.getByRole('button', { name: 'Add sticky' }).click();
  await expect(owner.getByText('Recover from stale cache', { exact: true })).toBeVisible();
  const list = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
  });
  const { objects }: { objects: { id: string }[] } = await list.json();
  const update = await request.patch(`/api/boards/${session.board_id}/objects/${objects[0].id}`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: { text: 'Confirmed on server' },
  });
  expect(update.ok()).toBe(true);
  await expect(observer.getByText('Confirmed on server', { exact: true })).toBeVisible();
  await expect(observer.getByText('Offline ready', { exact: true })).toBeVisible();
  await observer.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));
  });
  await expect(observer.getByText('Offline', { exact: true })).toBeVisible();
  await owner.getByRole('button', { name: 'History', exact: true }).click();
  owner.once('dialog', (dialog) => dialog.accept());
  await owner.getByRole('button', { name: 'Restore Empty' }).click();
  await expect(owner.getByText('owner restored Empty', { exact: true })).toBeVisible();
  await owner.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(owner.getByText('Confirmed on server', { exact: true })).toHaveCount(0);
  releaseResponse();
  await expect(editor.getByText('Waiting for board confirmation', { exact: true })).toBeVisible();
  await observer.waitForTimeout(1000);
  await expect(observer.getByText('Waiting for board confirmation', { exact: true })).toBeVisible();
  await observer.unroute(`**/api/boards/${session.board_id}/objects`);
  await observer.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    window.dispatchEvent(new Event('online'));
  });
  await expect(owner.getByText('Confirmed on server', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(observer.getByText('All changes saved', { exact: true })).toBeVisible();
  await editor.unrouteAll({ behavior: 'wait' });
  await context.close();
  await owner.close();
});

test('an editor can move and an owner can resize an object for a live viewer', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: {
    board_id: string;
    owner_token: string;
    editor_token: string;
    viewer_token: string;
  } = await response.json();
  const create = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { type: 'rect', x: 80, y: 80, w: 200, h: 120, text: 'Shared object' },
  });
  expect(create.ok()).toBe(true);
  const editor = await browser.newPage();
  const owner = await browser.newPage();
  const viewer = await browser.newPage();
  const editorPatches: Record<string, unknown>[] = [];
  const ownerPatches: Record<string, unknown>[] = [];
  await editor.route(`**/api/boards/${session.board_id}/objects/*`, async (route) => {
    if (route.request().method() === 'PATCH') editorPatches.push(route.request().postDataJSON());
    await route.continue();
  });
  await owner.route(`**/api/boards/${session.board_id}/objects/*`, async (route) => {
    if (route.request().method() === 'PATCH') ownerPatches.push(route.request().postDataJSON());
    await route.continue();
  });
  for (const [page, token] of [
    [editor, session.editor_token],
    [owner, session.owner_token],
    [viewer, session.viewer_token],
  ] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Select Shared object' }).click();
    await expect(page.getByLabel('Selected object geometry')).toContainText('x 80, y 80, 200 × 120');
  }

  const editorCanvas = editor.locator('canvas').first();
  const editorBounds = await editorCanvas.boundingBox();
  if (!editorBounds) throw new Error('Editor canvas is not visible');
  await editor.mouse.move(editorBounds.x + 150, editorBounds.y + 140);
  await editor.mouse.down();
  await editor.mouse.move(editorBounds.x + 210, editorBounds.y + 180, { steps: 5 });
  await editor.mouse.up();
  await expect(editor.getByLabel('Selected object geometry')).toContainText('x 140, y 120, 200 × 120');
  await expect(viewer.getByLabel('Selected object geometry')).toContainText('x 140, y 120, 200 × 120');
  expect(editorPatches).toHaveLength(1);
  expect(Object.keys(editorPatches[0]).sort()).toEqual(['x', 'y']);

  const ownerCanvas = owner.locator('canvas').first();
  const ownerBounds = await ownerCanvas.boundingBox();
  if (!ownerBounds) throw new Error('Owner canvas is not visible');
  await owner.mouse.move(ownerBounds.x + 340, ownerBounds.y + 240);
  await owner.mouse.down();
  await owner.mouse.move(ownerBounds.x + 410, ownerBounds.y + 270, { steps: 5 });
  await owner.mouse.up();
  await expect(owner.getByLabel('Selected object geometry')).toContainText('x 140, y 120');
  await expect(owner.getByLabel('Selected object geometry')).not.toContainText('200 × 120');
  const ownerGeometry = await owner.getByLabel('Selected object geometry').textContent();
  if (!ownerGeometry) throw new Error('Owner geometry is unavailable');
  expect(ownerPatches).toHaveLength(1);
  expect(Object.keys(ownerPatches[0]).sort()).toEqual(['h', 'w']);
  await expect(viewer.getByLabel('Selected object geometry')).toHaveText(ownerGeometry);

  const list = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.viewer_token}` },
  });
  const result: { objects: { x: number; y: number; w: number; h: number }[] } = await list.json();
  expect(result.objects[0].x).toBeCloseTo(140, 0);
  expect(result.objects[0].y).toBeCloseTo(120, 0);
  expect(result.objects[0].w).toBeGreaterThan(260);
  expect(result.objects[0].h).toBeGreaterThan(145);
  await editor.close();
  await owner.close();
  await viewer.close();
});

test('offline geometry edits remain local and replay on reconnect', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string; viewer_token: string } = await response.json();
  const create = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { type: 'sticky', x: 80, y: 80, w: 200, h: 120, text: 'Offline move' },
  });
  expect(create.ok()).toBe(true);
  const editor = await browser.newPage();
  const viewer = await browser.newPage();
  for (const [page, token] of [[editor, session.editor_token], [viewer, session.viewer_token]] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Select Offline move' }).click();
  }
  const bounds = await editor.locator('canvas').first().boundingBox();
  if (!bounds) throw new Error('Editor canvas is not visible');
  await editor.context().setOffline(true);
  await expect(editor.getByText('Offline', { exact: true })).toBeVisible();
  await expect(editor.getByText(
    'Move and resize changes are saved on this device until reconnect.', { exact: true },
  )).toBeVisible();
  await editor.mouse.move(bounds.x + 150, bounds.y + 140);
  await editor.mouse.down();
  await editor.mouse.move(bounds.x + 200, bounds.y + 180, { steps: 4 });
  await editor.mouse.up();
  await expect(editor.getByLabel('Selected object geometry')).toContainText('x 130, y 120, 200 × 120');
  await expect(editor.getByText('1 change saved locally', { exact: true })).toBeVisible();
  await expect(viewer.getByLabel('Selected object geometry')).toContainText('x 80, y 80, 200 × 120');

  await expect(editor.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled({ timeout: 3000 });
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(editor.getByLabel('Selected object geometry')).toContainText('x 80, y 80, 200 × 120');
  await editor.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect(editor.getByLabel('Selected object geometry')).toContainText('x 130, y 120, 200 × 120');
  await editor.reload();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByText('Offline', { exact: true })).toBeVisible();
  await expect(editor.getByText('3 changes saved locally', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: 'Select Offline move' }).click();
  await expect(editor.getByLabel('Selected object geometry')).toContainText('x 130, y 120, 200 × 120');
  await editor.context().setOffline(false);
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible();
  await expect(viewer.getByLabel('Selected object geometry')).toContainText('x 130, y 120, 200 × 120');
  const result = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.viewer_token}` },
  });
  expect(await result.json()).toMatchObject({
    objects: [{ x: 130, y: 120, w: 200, h: 120, text: 'Offline move' }],
  });
  await editor.close();
  await viewer.close();
});

test('an evaluator queues a comment offline and retries a lost acknowledgement without duplication', async ({ page, request }) => {
  const response = await request.post('/api/eval/session');
  expect(response.ok()).toBe(true);
  const { board_id, commenter_token, owner_token } = await response.json();
  const root = `/api/boards/${board_id}`;
  const headers = { authorization: `Bearer ${commenter_token}` };
  const object = await request.post(`${root}/objects`, {
    headers: { authorization: `Bearer ${owner_token}` },
    data: { type: 'sticky', x: 80, y: 80, w: 200, h: 120, text: 'Offline target' },
  });
  expect(object.ok()).toBe(true);
  const { id } = await object.json();
  const endpoint = `${root}/objects/${id}/comments`;
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(board_id);
  await page.getByLabel('Access token').fill(commenter_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await expect(page.getByLabel('Object comments')).toBeVisible();
  await expect(page.getByRole('heading', { name: /Board objects|Version history|Unread notifications|Add using a form/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'AI facilitator' }).click();
  await expect(page.getByText('Voice recording requires an owner or editor token.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start recording' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Comments' }).click();
  await expect(page.getByText('Offline ready', { exact: true })).toBeVisible();
  const bounds = await page.locator('canvas').first().boundingBox();
  if (!bounds) throw new Error('Canvas is not visible');
  await page.mouse.click(bounds.x + 105, bounds.y + 105);
  await page.context().setOffline(true);
  await page.getByRole('textbox', { name: 'Comment' }).fill('Keep this comment');
  await page.getByRole('button', { name: 'Queue comment' }).click();
  await expect(page.getByText('1 comment saved locally')).toBeVisible();
  expect(await (await request.get(endpoint, { headers })).json()).toEqual({ comments: [] });
  await page.reload();
  await expect(page.getByText('1 comment saved locally')).toBeVisible();
  await page.route(`**${endpoint}`, async (route) => {
    const saved = await route.fetch();
    expect(saved.status()).toBe(201);
    await route.abort();
  }, { times: 1 });
  await page.context().setOffline(false);
  await expect(page.getByRole('alert').filter({ hasText: 'Comment not confirmed' })).toBeVisible();
  await page.getByText('1 comment saved locally').click();
  await page.getByRole('button', { name: 'Retry comment' }).click();
  await expect(page.getByLabel('Object comments')).toContainText('Keep this comment');
  await expect(page.getByText('1 comment saved locally')).toHaveCount(0);
  const result = await (await request.get(endpoint, { headers })).json();
  expect(result.comments.map(({ text }: { text: string }) => text)).toEqual(['Keep this comment']);
});

test('a commenter can mention a viewer who opens the notified object thread', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string; commenter_token: string; viewer_token: string } =
    await response.json();
  const created = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: { type: 'sticky', x: 80, y: 80, w: 200, h: 120, text: 'Comment target' },
  });
  expect(created.ok()).toBe(true);
  const other = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: { type: 'sticky', x: 360, y: 180, w: 200, h: 120, text: 'Other object' },
  });
  expect(other.ok()).toBe(true);
  const { id: otherId } = await other.json<{ id: string }>();
  const secondComment = await request.post(`/api/boards/${session.board_id}/objects/${otherId}/comments`, {
    headers: { authorization: `Bearer ${session.owner_token}` }, data: { text: 'Already on the board' },
  });
  expect(secondComment.ok()).toBe(true);
  expect((await request.get(`/api/boards/${session.board_id}/comments`)).status()).toBe(401);

  const commenter = await browser.newPage();
  const viewer = await browser.newPage();
  for (const [page, token] of [
    [commenter, session.commenter_token],
    [viewer, session.viewer_token],
  ] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Object comments')).toContainText('Already on the board');
  }

  const input = commenter.getByRole('textbox', { name: 'Comment' });
  await expect(input).toBeDisabled();
  const bounds = await commenter.locator('canvas').first().boundingBox();
  if (!bounds) throw new Error('Canvas is not visible');
  await commenter.mouse.click(bounds.x + 105, bounds.y + 105);
  await commenter.getByText('Mention someone', { exact: true }).click();
  await expect(commenter.getByRole('button', { name: /^Mention viewer/ })).toBeVisible();
  await commenter.getByRole('button', { name: /^Mention viewer/ }).click();
  await input.fill(`${await input.inputValue()}Please review this decision`);
  await commenter.getByRole('button', { name: 'Send comment' }).click();
  await expect(commenter.getByLabel('Object comments')).toContainText('Please review this decision');
  await expect(viewer.getByRole('button', { name: 'View 1 comment on Comment target' })).toBeVisible({ timeout: 15_000 });
  const threads = viewer.getByLabel('Object comments');
  await viewer.getByRole('button', { name: 'View 1 comment on Other object' }).click();
  await expect(threads.getByRole('button', { name: 'Other object' })).toHaveAttribute('aria-pressed', 'true');
  await expect(threads.getByText('Please review this decision')).toBeVisible();

  const notifications = viewer.getByRole('button', { name: 'Notifications', exact: true });
  await notifications.click();
  await viewer.getByRole('button', { name: 'Refresh notifications' }).click();
  await expect(viewer.getByText('commenter mentioned you on an object.')).toBeVisible();
  const notificationsUrl = `/api/boards/${session.board_id}/notifications`;
  const unreadResponse = await request.get(notificationsUrl, {
    headers: { authorization: `Bearer ${session.viewer_token}` },
  });
  expect(unreadResponse.ok()).toBe(true);
  const unreadSnapshot = await unreadResponse.json();
  await viewer.getByRole('button', { name: 'Open thread' }).click();
  await expect(viewer.getByLabel('Object comments')).toContainText('Please review this decision');
  await expect(threads.getByRole('button', { name: 'Comment target' })).toHaveAttribute('aria-pressed', 'true');
  await expect(viewer.getByText('Viewer access is read only.', { exact: true })).toBeVisible();
  await notifications.click();
  await expect(viewer.getByText('No unread notifications.', { exact: true })).toBeVisible();
  await viewer.route(`**${notificationsUrl}`, (route) => route.fulfill({ json: unreadSnapshot }));
  const [staleResponse] = await Promise.all([
    viewer.waitForResponse((response) => response.url().endsWith(notificationsUrl)),
    viewer.getByRole('button', { name: 'Refresh notifications' }).click(),
  ]);
  await staleResponse.finished();
  await expect(viewer.getByText('No unread notifications.', { exact: true })).toBeVisible();
  await viewer.getByRole('button', { name: 'Workspace members' }).click();
  const members = viewer.getByRole('dialog', { name: 'Workspace members' });
  await expect(members.getByText('Members with access to this board.')).toBeVisible();
  await expect(members.getByText('You', { exact: true })).toBeVisible();
  await viewer.keyboard.press('Escape');
  await expect(members).toBeHidden();
  await commenter.close();
  await viewer.close();
});

test('a delayed move does not overwrite a concurrent resize', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string; editor_token: string } = await response.json();
  const create = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: { type: 'rect', x: 80, y: 80, w: 200, h: 120, text: 'Concurrent object' },
  });
  expect(create.ok()).toBe(true);
  const editor = await browser.newPage();
  const owner = await browser.newPage();
  let releaseMove!: () => void;
  const moveGate = new Promise<void>((resolve) => { releaseMove = resolve; });
  let moveStarted!: () => void;
  const moveRequest = new Promise<void>((resolve) => { moveStarted = resolve; });
  await editor.route(`**/api/boards/${session.board_id}/objects/*`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    moveStarted();
    await moveGate;
    await route.continue();
  });
  for (const [page, token] of [[editor, session.editor_token], [owner, session.owner_token]] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await page.getByRole('button', { name: 'Select Concurrent object' }).click();
  }

  const editorBounds = await editor.locator('canvas').first().boundingBox();
  if (!editorBounds) throw new Error('Editor canvas is not visible');
  await editor.mouse.move(editorBounds.x + 150, editorBounds.y + 140);
  await editor.mouse.down();
  await editor.mouse.move(editorBounds.x + 210, editorBounds.y + 180, { steps: 5 });
  await editor.mouse.up();
  await moveRequest;

  const ownerBounds = await owner.locator('canvas').first().boundingBox();
  if (!ownerBounds) throw new Error('Owner canvas is not visible');
  await owner.mouse.move(ownerBounds.x + 280, ownerBounds.y + 200);
  await owner.mouse.down();
  await owner.mouse.move(ownerBounds.x + 350, ownerBounds.y + 230, { steps: 5 });
  await owner.mouse.up();
  await expect(owner.getByLabel('Selected object geometry')).not.toContainText('200 × 120');
  releaseMove();

  await expect(editor.getByLabel('Selected object geometry')).toContainText('x 140, y 120');
  await expect.poll(async () => {
    const list = await request.get(`/api/boards/${session.board_id}/objects`, {
      headers: { authorization: `Bearer ${session.editor_token}` },
    });
    const { objects }: { objects: { x: number; y: number; w: number; h: number }[] } = await list.json();
    return objects[0];
  }).toMatchObject({ x: expect.closeTo(140, 0), y: expect.closeTo(120, 0), w: expect.any(Number), h: expect.any(Number) });
  const final = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  const value: { objects: { w: number; h: number }[] } = await final.json();
  expect(value.objects[0].w).toBeGreaterThan(260);
  expect(value.objects[0].h).toBeGreaterThan(145);
  await editor.close();
  await owner.close();
});

test('a concurrent resize releases a durably acknowledged move', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const create = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { type: 'rect', x: 80, y: 80, w: 200, h: 120, text: 'Observed move' },
  });
  expect(create.ok()).toBe(true);
  const page = await browser.newPage();
  let dropNextUpdate = false;
  await page.routeWebSocket(`**/api/boards/${session.board_id}/sync`, (socket) => {
    const server = socket.connectToServer();
    let first = true;
    server.onMessage((message) => {
      if (typeof message !== 'string') {
        if (first) first = false;
        else if (dropNextUpdate) {
          dropNextUpdate = false;
          return;
        }
      }
      socket.send(message);
    });
  });
  let releaseResponse!: () => void;
  const responseGate = new Promise<void>((resolve) => { releaseResponse = resolve; });
  let committed!: () => void;
  const commitGate = new Promise<void>((resolve) => { committed = resolve; });
  await page.route(`**/api/boards/${session.board_id}/objects/*`, async (route) => {
    const saved = await route.fetch();
    committed();
    await responseGate;
    await route.fulfill({ response: saved });
  });
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.editor_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await page.getByRole('button', { name: 'Select Observed move' }).click();
  dropNextUpdate = true;
  const bounds = await page.locator('canvas').first().boundingBox();
  if (!bounds) throw new Error('Canvas is not visible');
  await page.mouse.move(bounds.x + 150, bounds.y + 140);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 200, bounds.y + 170, { steps: 5 });
  await page.mouse.up();
  await commitGate;
  await expect(page.getByText('1 change saved locally', { exact: true })).toBeVisible();
  releaseResponse();
  await expect(page.getByText('All changes saved', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Close board' })).toBeEnabled();

  const list = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  const object = (await list.json()).objects[0] as { id: string };
  const resize = await request.patch(`/api/boards/${session.board_id}/objects/${object.id}`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { w: 260, h: 170 },
  });
  expect(resize.ok()).toBe(true);
  await expect(page.getByText('All changes saved', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Close board' })).toBeEnabled();
  const final = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  expect(await final.json()).toMatchObject({ objects: [{ x: 130, y: 110, w: 260, h: 170 }] });
  await page.close();
});

test('an uncertain move acknowledgement stays pending and retries safely', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const create = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { type: 'sticky', x: 80, y: 80, w: 200, h: 120, text: 'Uncertain move' },
  });
  expect(create.ok()).toBe(true);
  const page = await browser.newPage();
  await page.route(`**/api/boards/${session.board_id}/objects/*`, async (route) =>
    route.fulfill({ status: 200, json: {} }));
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.editor_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await page.getByRole('button', { name: 'Select Uncertain move' }).click();
  const bounds = await page.locator('canvas').first().boundingBox();
  if (!bounds) throw new Error('Canvas is not visible');
  await page.mouse.move(bounds.x + 150, bounds.y + 140);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 190, bounds.y + 170, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByRole('alert')).toContainText('Unable to sync pending changes');
  await expect(page.getByText('1 change saved locally', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Close board' })).toBeEnabled();
  await page.unroute(`**/api/boards/${session.board_id}/objects/*`);
  await expect(page.getByText('All changes saved', { exact: true })).toBeVisible({ timeout: 15_000 });
  const final = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  expect(await final.json()).toMatchObject({ objects: [{ x: 120, y: 110 }] });
  await page.close();
});

test('viewers and commenters can select and pan but cannot mutate objects', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: {
    board_id: string;
    editor_token: string;
    commenter_token: string;
    viewer_token: string;
  } = await response.json();
  const create = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { type: 'sticky', x: 100, y: 100, w: 200, h: 120, text: 'Read only object' },
  });
  expect(create.ok()).toBe(true);

  for (const token of [session.viewer_token, session.commenter_token]) {
    const page = await browser.newPage();
    let patches = 0;
    await page.route(`**/api/boards/${session.board_id}/objects/*`, async (route) => {
      if (route.request().method() === 'PATCH') patches++;
      await route.continue();
    });
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Select Read only object' }).click();
    await expect(page.getByText('Read only', { exact: true })).toBeVisible();
    const canvas = page.locator('canvas').first();
    const bounds = await canvas.boundingBox();
    if (!bounds) throw new Error('Canvas is not visible');
    await page.mouse.move(bounds.x + 170, bounds.y + 150);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 250, bounds.y + 190, { steps: 5 });
    await page.mouse.up();
    await expect(page.getByLabel('Selected object geometry')).toContainText('x 100, y 100, 200 × 120');
    expect(patches).toBe(0);
    await page.close();
  }

  const list = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  expect(await list.json()).toMatchObject({ objects: [{ x: 100, y: 100, w: 200, h: 120 }] });
});

test('an editor can edit text and undo and redo the edit', async ({ browser, request }) => {
  test.slow();
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const created = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { type: 'sticky', x: 80, y: 80, w: 200, h: 120, text: 'Before' },
  });
  expect(created.ok()).toBe(true);
  const page = await browser.newPage();
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.editor_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Select Before' }).click();
  await page.getByLabel('Selected object text').fill('After');
  await page.getByRole('button', { name: 'Save text' }).click();
  await expect(page.getByRole('button', { name: 'Select After' })).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('button', { name: 'Select Before' })).toBeVisible();
  await page.getByRole('button', { name: 'Redo' }).click();
  await expect(page.getByRole('button', { name: 'Select After' })).toBeVisible();
  const concurrent = await request.patch(`/api/boards/${session.board_id}/objects/${(await created.json<{ id: string }>()).id}`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { text: 'Another editor change' },
  });
  expect(concurrent.ok()).toBe(true);
  await expect(page.getByRole('button', { name: 'Select Another editor change' })).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('alert')).toContainText('overlaps another editor');
  await expect(page.getByRole('button', { name: 'Select Another editor change' })).toBeVisible();
  await page.close();
});

test('an offline deletion survives reload and syncs after reconnect', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { type: 'sticky', x: 80, y: 80, w: 200, h: 120, text: 'Delete offline' },
  });
  const editor = await browser.newPage();
  await openEvaluationAccess(editor);
  await editor.getByLabel('Board ID').fill(session.board_id);
  await editor.getByLabel('Access token').fill(session.editor_token);
  await editor.getByRole('button', { name: 'Open board' }).click();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByText('Offline ready', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: 'Select Delete offline' }).click();
  await editor.context().setOffline(true);
  await expect(editor.getByText('Offline', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: 'Delete selected object' }).click();
  await expect(editor.getByRole('button', { name: 'Select Delete offline' })).toHaveCount(0);
  await expect(editor.getByText('1 change saved locally', { exact: true })).toBeVisible();
  await editor.reload();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByRole('button', { name: 'Select Delete offline' })).toHaveCount(0);
  await expect(editor.getByText('1 change saved locally', { exact: true })).toBeVisible();
  await editor.context().setOffline(false);
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible();
  const list = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  expect((await list.json()).objects).toHaveLength(0);
  await editor.close();
});

test('offline delete undo and redo survive a lost acknowledgement', async ({ browser, request }) => {
  test.slow();
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { type: 'sticky', x: 80, y: 80, w: 200, h: 120, text: 'Undo offline' },
  });
  const editor = await browser.newPage();
  let dropped = false;
  await editor.route(`**/api/boards/${session.board_id}/objects/*`, async (route) => {
    if (route.request().method() === 'DELETE' && !dropped) {
      dropped = true;
      const committed = await route.fetch();
      expect(committed.ok()).toBe(true);
      await route.abort('connectionfailed');
    } else await route.fallback();
  });
  await openEvaluationAccess(editor);
  await editor.getByLabel('Board ID').fill(session.board_id);
  await editor.getByLabel('Access token').fill(session.editor_token);
  await editor.getByRole('button', { name: 'Open board' }).click();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByText('Offline ready', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: 'Select Undo offline' }).click();
  await editor.context().setOffline(true);
  await expect(editor.getByText('Offline', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: 'Delete selected object' }).click();
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(editor.getByRole('button', { name: 'Select Undo offline' })).toBeVisible();
  await editor.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect(editor.getByRole('button', { name: 'Select Undo offline' })).toHaveCount(0);
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await editor.context().setOffline(false);
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible({ timeout: 20_000 });
  expect(dropped).toBe(true);
  const list = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
  });
  expect((await list.json()).objects.map((object: { text: string }) => object.text)).toEqual(['Undo offline']);
  await editor.close();
});

test('a conflicting offline deletion stays local until discarded', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string; editor_token: string } = await response.json();
  const created = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: { type: 'sticky', x: 80, y: 80, w: 200, h: 120, text: 'Original' },
  });
  const { id } = await created.json<{ id: string }>();
  const editor = await browser.newPage();
  await openEvaluationAccess(editor);
  await editor.getByLabel('Board ID').fill(session.board_id);
  await editor.getByLabel('Access token').fill(session.editor_token);
  await editor.getByRole('button', { name: 'Open board' }).click();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByText('Offline ready', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: 'Select Original' }).click();
  await editor.context().setOffline(true);
  await expect(editor.getByText('Offline', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: 'Delete selected object' }).click();
  const remote = await request.patch(`/api/boards/${session.board_id}/objects/${id}`, {
    headers: { authorization: `Bearer ${session.owner_token}` }, data: { text: 'Remote update' },
  });
  expect(remote.ok()).toBe(true);
  await editor.context().setOffline(false);
  await expect(editor.getByRole('alert')).toContainText('conflicts with the board');
  await editor.getByRole('button', { name: 'Discard saved change' }).click();
  await expect(editor.getByRole('button', { name: 'Select Remote update' })).toBeVisible();
  await editor.close();
});

test('connected objects deleted offline replay in order', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const endpoint = `/api/boards/${session.board_id}/objects`;
  const headers = { authorization: `Bearer ${session.editor_token}` };
  const create = async (data: object) => (await (await request.post(endpoint, { headers, data })).json<{ id: string }>()).id;
  const source = await create({ type: 'rect', x: 80, y: 80, w: 200, h: 120, text: 'Source' });
  const target = await create({ type: 'rect', x: 400, y: 80, w: 200, h: 120, text: 'Target' });
  await create({ type: 'connector', x: 180, y: 140, w: 320, h: 1, text: 'Link', startId: source, endId: target });
  const editor = await browser.newPage();
  await openEvaluationAccess(editor);
  await editor.getByLabel('Board ID').fill(session.board_id);
  await editor.getByLabel('Access token').fill(session.editor_token);
  await editor.getByRole('button', { name: 'Open board' }).click();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByText('Offline ready', { exact: true })).toBeVisible();
  await editor.context().setOffline(true);
  await expect(editor.getByText('Offline', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: 'Select Source' }).click();
  await editor.getByRole('button', { name: 'Delete selected object' }).click();
  await editor.getByRole('button', { name: 'Select Link' }).click();
  await editor.getByRole('button', { name: 'Delete selected object' }).click();
  await editor.context().setOffline(false);
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible();
  const list = await request.get(endpoint, { headers });
  expect((await list.json()).objects.map((object: { text: string }) => object.text)).toEqual(['Target']);
  await editor.close();
});

test('an offline text edit survives reload and merges with a disjoint remote edit', async ({ browser, request }) => {
  test.slow();
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string; editor_token: string } = await response.json();
  const created = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: { type: 'text', x: 80, y: 80, w: 240, h: 120, text: 'hello world' },
  });
  const { id } = await created.json<{ id: string }>();
  const editor = await browser.newPage();
  await openEvaluationAccess(editor);
  await editor.getByLabel('Board ID').fill(session.board_id);
  await editor.getByLabel('Access token').fill(session.editor_token);
  await editor.getByRole('button', { name: 'Open board' }).click();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByText('Offline ready', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: 'Select hello world' }).click();
  await editor.context().setOffline(true);
  await expect(editor.getByText('Offline', { exact: true })).toBeVisible();
  await editor.getByLabel('Selected object text').fill('hello brave world');
  await expect(editor.getByRole('button', { name: 'Save text' })).toBeEnabled({ timeout: 3000 });
  await editor.getByRole('button', { name: 'Save text' }).click();
  await expect(editor.getByText('1 change saved locally', { exact: true })).toBeVisible();
  await editor.getByLabel('Selected object text').fill('hello brave new world');
  await editor.getByRole('button', { name: 'Save text' }).click();
  await expect(editor.getByText('2 changes saved locally', { exact: true })).toBeVisible();
  await editor.reload();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByRole('button', { name: 'Select hello brave new world' })).toBeVisible();
  const remote = await request.patch(`/api/boards/${session.board_id}/objects/${id}`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: { text: 'hello world!' },
  });
  expect(remote.ok()).toBe(true);
  await editor.context().setOffline(false);
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Select hello brave new world!' })).toBeVisible();
  await editor.close();
});

test('an overlapping offline text edit remains local without overwriting a remote edit', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string; editor_token: string } = await response.json();
  const created = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: { type: 'text', x: 80, y: 80, w: 240, h: 120, text: 'hello world' },
  });
  const { id } = await created.json<{ id: string }>();
  const editor = await browser.newPage();
  let attempts = 0;
  await editor.route(`**/api/boards/${session.board_id}/objects/${id}`, async (route) => {
    if (route.request().method() === 'PATCH') attempts++;
    await route.fallback();
  });
  await openEvaluationAccess(editor);
  await editor.getByLabel('Board ID').fill(session.board_id);
  await editor.getByLabel('Access token').fill(session.editor_token);
  await editor.getByRole('button', { name: 'Open board' }).click();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByText('Offline ready', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: 'Select hello world' }).click();
  await editor.context().setOffline(true);
  await expect(editor.getByText('Offline', { exact: true })).toBeVisible();
  await editor.getByLabel('Selected object text').fill('hello local');
  await editor.getByRole('button', { name: 'Save text' }).click();
  await editor.getByLabel('Selected object text').fill('hello local again');
  await editor.getByRole('button', { name: 'Save text' }).click();
  const remote = await request.patch(`/api/boards/${session.board_id}/objects/${id}`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: { text: 'hello remote' },
  });
  expect(remote.ok()).toBe(true);
  await editor.context().setOffline(false);
  await expect(editor.getByRole('alert')).toContainText('overlaps another editor');
  await expect(editor.getByRole('button', { name: 'Select hello local again' })).toBeVisible();
  await editor.waitForTimeout(500);
  expect(attempts).toBe(1);
  const list = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
  });
  expect((await list.json()).objects[0].text).toBe('hello remote');
  await editor.reload();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByRole('button', { name: 'Select hello local again' })).toBeVisible();
  await expect(editor.getByText('2 changes saved locally', { exact: true })).toBeVisible();
  await editor.close();
});

test('an offline text edit can be undone after merging a disjoint remote edit', async ({ browser, request }) => {
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string; editor_token: string } = await response.json();
  const created = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: { type: 'text', x: 80, y: 80, w: 240, h: 120, text: 'hello world' },
  });
  const { id } = await created.json<{ id: string }>();
  const editor = await browser.newPage();
  await openEvaluationAccess(editor);
  await editor.getByLabel('Board ID').fill(session.board_id);
  await editor.getByLabel('Access token').fill(session.editor_token);
  await editor.getByRole('button', { name: 'Open board' }).click();
  await editor.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(editor.getByText('Offline ready', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: 'Select hello world' }).click();
  await editor.context().setOffline(true);
  await expect(editor.getByText('Offline', { exact: true })).toBeVisible();
  await editor.getByLabel('Selected object text').fill('hello brave world');
  await editor.getByRole('button', { name: 'Save text' }).click();
  await expect(editor.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled({ timeout: 3000 });
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(editor.getByRole('button', { name: 'Select hello world' })).toBeVisible();
  await editor.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect(editor.getByRole('button', { name: 'Select hello brave world' })).toBeVisible();
  const remote = await request.patch(`/api/boards/${session.board_id}/objects/${id}`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: { text: 'hello world!' },
  });
  expect(remote.ok()).toBe(true);
  await editor.context().setOffline(false);
  await expect(editor.getByText('All changes saved', { exact: true })).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Select hello brave world!' })).toBeVisible();
  await editor.getByRole('button', { name: 'Undo' }).click();
  await expect(editor.getByRole('button', { name: 'Select hello world!' })).toBeVisible();
  await editor.getByRole('button', { name: 'Redo' }).click();
  await expect(editor.getByRole('button', { name: 'Select hello brave world!' })).toBeVisible();
  await editor.close();
});

test('disjoint text edits from two browser editors merge', async ({ browser, request }) => {
  test.slow();
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; owner_token: string; editor_token: string } = await response.json();
  const created = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: { type: 'text', x: 80, y: 80, w: 240, h: 120, text: 'hello world' },
  });
  expect(created.ok()).toBe(true);
  const owner = await browser.newPage();
  const editor = await browser.newPage();
  for (const [page, token] of [
    [owner, session.owner_token], [editor, session.editor_token],
  ] as const) {
    await openEvaluationAccess(page);
    await page.getByLabel('Board ID').fill(session.board_id);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Open board' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Select hello world' }).click();
  }
  await owner.getByLabel('Selected object text').fill('hello brave world');
  await editor.getByLabel('Selected object text').fill('hello world!');
  await Promise.all([
    owner.getByRole('button', { name: 'Save text' }).click(),
    editor.getByRole('button', { name: 'Save text' }).click(),
  ]);
  await expect(owner.getByRole('button', { name: 'Select hello brave world!' })).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Select hello brave world!' })).toBeVisible();
  await expect(owner.getByLabel('Selected object text')).toHaveValue('hello brave world!');
  await expect(editor.getByLabel('Selected object text')).toHaveValue('hello brave world!');
  await owner.close();
  await editor.close();
});

test('a delayed text acknowledgement cannot replace another selection draft', async ({ browser, request }) => {
  test.slow();
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const endpoint = `/api/boards/${session.board_id}/objects`;
  for (const text of ['First draft', 'Second draft']) {
    const created = await request.post(endpoint, {
      headers: { authorization: `Bearer ${session.editor_token}` },
      data: { type: 'text', x: 80, y: 80, w: 240, h: 120, text },
    });
    expect(created.ok()).toBe(true);
  }
  const page = await browser.newPage();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**${endpoint}/*`, async (route) => {
    if (route.request().method() === 'PATCH') {
      await gate;
    }
    await route.continue();
  });
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.editor_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Select First draft' }).click();
  await page.getByLabel('Selected object text').fill('First changed');
  await page.getByRole('button', { name: 'Save text' }).click();
  await page.getByRole('button', { name: 'Select Second draft' }).click();
  await page.getByLabel('Selected object text').fill('Second unsaved');
  release();
  await expect(page.getByLabel('Selected object text')).toHaveValue('Second unsaved');
  await expect(page.getByRole('button', { name: 'Select First changed' })).toBeVisible();

  let releaseSame!: () => void;
  const sameGate = new Promise<void>((resolve) => { releaseSame = resolve; });
  await page.route(`**${endpoint}/*`, async (route) => {
    if (route.request().method() === 'PATCH') await sameGate;
    await route.continue();
  });
  await page.getByRole('button', { name: 'Select First changed' }).click();
  await page.getByLabel('Selected object text').fill('First pending');
  await page.getByRole('button', { name: 'Save text' }).click();
  await page.getByLabel('Selected object text').fill('First newer typing');
  releaseSame();
  await expect(page.getByLabel('Selected object text')).toHaveValue('First newer typing');
  await expect(page.getByRole('button', { name: 'Select First pending' })).toBeVisible();
  await page.close();
});

test('connectors attach and moving a frame moves its grouped contents', async ({ browser, request }) => {
  test.slow();
  const response = await request.post('/api/eval/session');
  const session: { board_id: string; editor_token: string } = await response.json();
  const create = (data: object) => request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` }, data,
  });
  const frame = await create({ type: 'frame', x: 40, y: 40, w: 320, h: 220, text: 'Grouping frame' });
  const first = await create({ type: 'sticky', x: 90, y: 90, w: 160, h: 100, text: 'First endpoint' });
  const second = await create({ type: 'rect', x: 500, y: 100, w: 160, h: 100, text: 'Second endpoint' });
  const connector = await create({ type: 'connector', x: 250, y: 140, w: 250, h: 10, text: 'Relationship' });
  expect(frame.ok() && first.ok() && second.ok() && connector.ok()).toBe(true);
  const frameId = (await frame.json<{ id: string }>()).id;
  const firstId = (await first.json<{ id: string }>()).id;
  const secondId = (await second.json<{ id: string }>()).id;
  const connectorId = (await connector.json<{ id: string }>()).id;

  const page = await browser.newPage();
  await openEvaluationAccess(page);
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(session.editor_token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Select Relationship' }).click();
  await page.getByLabel('Connector start').selectOption(firstId);
  await expect.poll(async () => {
    const list = await request.get(`/api/boards/${session.board_id}/objects`, {
      headers: { authorization: `Bearer ${session.editor_token}` },
    });
    const result = await list.json<{ objects: { id: string; startId?: string }[] }>();
    return result.objects.find((object) => object.id === connectorId)?.startId;
  }).toBe(firstId);
  await page.getByLabel('Connector end').selectOption(secondId);
  await page.getByRole('button', { name: 'Select First endpoint' }).click();
  await page.getByLabel('Parent frame').selectOption(frameId);
  await expect.poll(async () => {
    const list = await request.get(`/api/boards/${session.board_id}/objects`, {
      headers: { authorization: `Bearer ${session.editor_token}` },
    });
    const result = await list.json<{ objects: { id: string; frameId?: string }[] }>();
    return result.objects.find((object) => object.id === firstId)?.frameId;
  }).toBe(frameId);
  await expect(page.getByText('Saving object change…')).toHaveCount(0);

  await page.getByRole('button', { name: 'Select Grouping frame' }).click();
  const moveFrame = await request.patch(`/api/boards/${session.board_id}/objects/${frameId}`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { x: 80, y: 65 },
  });
  expect(moveFrame.ok()).toBe(true);
  await expect.poll(async () => {
    const list = await request.get(`/api/boards/${session.board_id}/objects`, {
      headers: { authorization: `Bearer ${session.editor_token}` },
    });
    const result = await list.json<{ objects: { id: string; x: number; y: number }[] }>();
    const note = result.objects.find((object) => object.id === firstId);
    return note && [Math.round(note.x), Math.round(note.y)];
  }).toEqual([130, 115]);
  const cyclic = await request.patch(`/api/boards/${session.board_id}/objects/${frameId}`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { frameId },
  });
  expect(cyclic.status()).toBe(400);
  await page.close();
});
