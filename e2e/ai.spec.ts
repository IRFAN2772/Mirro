import { expect, type Page, test } from '@playwright/test';

type EvalSession = {
  board_id: string;
  owner_token: string;
  editor_token: string;
};

const completeJob = (id: string) => ({
  id,
  state: 'complete',
  provider: 'cloudflare-workers-ai',
  disclosure: 'Mock disclosure for this UI test.',
  change_count: 1,
  created_at: 1,
  updated_at: 1,
});

async function openAiControls(page: Page) {
  const drawer = page.getByRole('button', { name: 'AI facilitator', exact: true });
  if (await drawer.getAttribute('aria-pressed') !== 'true') await drawer.click();
  const openAi = page.getByRole('button', { name: 'Open AI controls' });
  if (await openAi.isVisible()) await openAi.click();
}

async function openBoard(page: Page, session: EvalSession, token = session.owner_token) {
  await page.goto('/');
  await page.getByText('Evaluation access', { exact: true }).click();
  await page.getByLabel('Board ID').fill(session.board_id);
  await page.getByLabel('Access token').fill(token);
  await page.getByRole('button', { name: 'Open board' }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await openAiControls(page);
}

test('AI content is sent only after explicit consent', async ({ page, request }) => {
  const response = await request.post('/api/eval/session');
  expect(response.ok()).toBe(true);
  const session: EvalSession = await response.json();
  const object = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: { type: 'sticky', x: 10, y: 10, w: 180, h: 90, text: 'Consent note' },
  });
  expect(object.ok()).toBe(true);
  const submissions: Array<{ headers: Record<string, string>; body: unknown }> = [];
  await page.route(`**/api/boards/${session.board_id}/ai`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    submissions.push({
      headers: await route.request().allHeaders(),
      body: route.request().postDataJSON(),
    });
    const jobId = route.request().headers()['idempotency-key'];
    await route.fulfill({ status: 202, json: completeJob(jobId) });
  });

  await openBoard(page, session);
  await page.getByRole('checkbox', { name: 'Consent note', exact: true }).check();
  expect(submissions).toHaveLength(0);
  await expect(page.getByRole('button', { name: 'Run cluster' })).toBeDisabled();
  await page.getByRole('checkbox', { name: /I consent to send the text and metadata/ }).check();
  await page.getByRole('button', { name: 'Run cluster' }).click();

  await expect.poll(() => submissions.length).toBe(1);
  expect(submissions[0].headers['x-mirro-identity']).toBeTruthy();
  expect(submissions[0].headers['idempotency-key']).toMatch(/^[a-f0-9-]{36}$/);
  expect(submissions[0].body).toMatchObject({
    operation: 'cluster',
    selected_ids: [expect.any(String)],
    consent: true,
  });
  await expect(page.getByLabel('AI attempt ID')).toHaveText(submissions[0].headers['idempotency-key']);
});

test('a completed summary remains readable after reopening the board', async ({ page, request }) => {
  const response = await request.post('/api/eval/session');
  const session: EvalSession = await response.json();
  await page.route(`**/api/boards/${session.board_id}/ai`, async (route) => {
    const id = route.request().headers()['idempotency-key'];
    await route.fulfill({ json: {
      ...completeJob(id),
      summary: { summary: 'The API checks Redis before the database.', action_items: ['Add cache expiry'] },
    } });
  });
  await openBoard(page, session);
  await page.getByLabel('Action').selectOption('summary');
  await page.getByLabel('Summary request').fill('Summarize');
  await page.getByRole('checkbox', { name: /I consent to send the prompt and current board content/ }).check();
  await page.getByRole('button', { name: 'Run summary' }).click();
  await expect(page.getByText('The API checks Redis before the database.')).toBeVisible();
  await expect(page.getByText('Add cache expiry')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await openAiControls(page);
  await expect(page.getByText('The API checks Redis before the database.')).toBeVisible();
  await expect(page.getByText('Add cache expiry')).toBeVisible();
  await expect(page.getByText(/status is being checked/)).toHaveCount(0);
});

test('ambiguous submission survives reload and retries with the same key and body', async ({ page, request }) => {
  const response = await request.post('/api/eval/session');
  const session: EvalSession = await response.json();
  const submissions: Array<{ key: string; body: unknown }> = [];
  await page.route(`**/api/boards/${session.board_id}/ai`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const item = {
      key: route.request().headers()['idempotency-key'],
      body: route.request().postDataJSON(),
    };
    submissions.push(item);
    if (submissions.length === 1) {
      await route.abort('connectionfailed');
      return;
    }
    await route.fulfill({ status: 202, json: completeJob(item.key) });
  });

  await openBoard(page, session);
  await page.getByLabel('Action').selectOption('summary');
  await page.getByLabel('Summary request').fill('Keep my prompt after the network fails');
  await page.getByRole('checkbox', { name: /I consent to send the prompt and current board content/ }).check();
  await page.getByRole('button', { name: 'Run summary' }).click();
  await expect(page.getByRole('button', { name: 'Retry safely with the same request' })).toBeVisible();
  expect(submissions).toHaveLength(1);

  await page.reload();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await openAiControls(page);
  await expect(page.getByLabel('Summary request')).toHaveValue('Keep my prompt after the network fails');
  await expect(page.getByText(/submission is uncertain/)).toBeVisible();
  await expect(page.getByRole('checkbox', { name: /I consent to send the prompt and current board content/ }))
    .not.toBeChecked();
  await expect.poll(() => submissions.length).toBe(1);
  await expect(page.getByRole('button', { name: 'Load AI job' })).toBeDisabled();

  await page.getByRole('checkbox', { name: /I consent to send the prompt and current board content/ }).check();
  await page.getByRole('button', { name: 'Retry safely with the same request' }).click();
  await expect.poll(() => submissions.length).toBe(2);
  expect(submissions[1]).toEqual(submissions[0]);
  await expect(page.getByLabel('AI job ID', { exact: true })).toHaveText(submissions[0].key);
  await expect(page.getByLabel('AI attempt ID')).toHaveText(submissions[0].key);
});

test('cluster recovery preserves selected IDs while board objects arrive later', async ({ page, request }) => {
  const response = await request.post('/api/eval/session');
  const session: EvalSession = await response.json();
  const headers = { authorization: `Bearer ${session.owner_token}` };
  const emptyVersion = await request.post(`/api/boards/${session.board_id}/versions`, {
    headers, data: { name: 'Before note' },
  });
  expect(emptyVersion.ok()).toBe(true);
  const empty: { id: string } = await emptyVersion.json();
  const created = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers,
    data: { type: 'sticky', x: 10, y: 10, w: 180, h: 90, text: 'Recover this cluster note' },
  });
  expect(created.ok()).toBe(true);
  const object: { id: string } = await created.json();
  const fullVersion = await request.post(`/api/boards/${session.board_id}/versions`, {
    headers, data: { name: 'With note' },
  });
  expect(fullVersion.ok()).toBe(true);
  const full: { id: string } = await fullVersion.json();
  const submissions: unknown[] = [];
  await page.route(`**/api/boards/${session.board_id}/ai`, async (route) => {
    submissions.push(route.request().postDataJSON());
    await route.abort('connectionfailed');
  });

  await openBoard(page, session);
  await expect(page.getByRole('checkbox', { name: 'Recover this cluster note', exact: true })).toBeVisible();
  await page.getByRole('checkbox', { name: 'Recover this cluster note', exact: true }).check();
  await page.getByRole('checkbox', { name: /I consent to send the text and metadata/ }).check();
  await page.getByRole('button', { name: 'Run cluster' }).click();
  await expect(page.getByRole('button', { name: 'Retry safely with the same request' })).toBeVisible();

  const remove = await request.post(`/api/boards/${session.board_id}/versions/${empty.id}/restore`, { headers });
  expect(remove.ok()).toBe(true);
  await expect(page.getByText(`Unavailable selected note (${object.id})`)).toBeVisible();
  await page.reload();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await openAiControls(page);
  await expect(page.getByText(/original IDs remain in the saved request/)).toBeVisible();
  await expect(page.getByText(`Unavailable selected note (${object.id})`)).toBeVisible();
  const restore = await request.post(`/api/boards/${session.board_id}/versions/${full.id}/restore`, { headers });
  expect(restore.ok()).toBe(true);
  await expect(page.getByRole('checkbox', { name: 'Recover this cluster note', exact: true })).toBeChecked();
  await expect(page.getByText('Unavailable selected note', { exact: false })).toHaveCount(0);

  await page.getByRole('checkbox', { name: /I consent to send the text and metadata/ }).check();
  await page.getByRole('button', { name: 'Retry safely with the same request' }).click();
  await expect.poll(() => submissions.length).toBe(2);
  expect(submissions[1]).toEqual(submissions[0]);
  await expect(page.getByText('This prompt/request is stored on this device until you choose', { exact: false }))
    .toBeVisible();
});

test('an uncertain 503 attempt can be explicitly abandoned without overwriting it', async ({ page, request }) => {
  const response = await request.post('/api/eval/session');
  const session: EvalSession = await response.json();
  let submittedId = '';
  await page.route(`**/api/boards/${session.board_id}/ai`, async (route) => {
    submittedId = route.request().headers()['idempotency-key'];
    await route.fulfill({ status: 503, body: 'Workers AI queue is not configured' });
  });

  await openBoard(page, session);
  await page.getByLabel('Action').selectOption('summary');
  await page.getByLabel('Summary request').fill('Potentially queued despite 503');
  await page.getByRole('checkbox', { name: /I consent to send the prompt and current board content/ }).check();
  await page.getByRole('button', { name: 'Run summary' }).click();
  await expect(page.getByLabel('AI attempt ID')).toHaveText(submittedId);
  await expect(page.getByText(/AI is unavailable \(503\)/)).toBeVisible();

  page.once('dialog', async (dialog) => {
    expect(dialog.message()).toContain('may still complete');
    await dialog.dismiss();
  });
  await page.getByRole('button', { name: 'Clear uncertain attempt' }).click();
  await expect(page.getByLabel('AI attempt ID')).toHaveText(submittedId);
  page.once('dialog', async (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Clear uncertain attempt' }).click();
  await expect(page.getByLabel('AI attempt ID')).toHaveCount(0);
  await expect(page.getByLabel('Summary request')).toHaveValue('Potentially queued despite 503');
});

test('another editor can load and undo a known completed AI job', async ({ page, request }) => {
  const response = await request.post('/api/eval/session');
  const session: EvalSession = await response.json();
  const jobId = crypto.randomUUID();
  let undoCalls = 0;
  await page.route(`**/api/boards/${session.board_id}/ai/${jobId}`, async (route) => {
    expect(route.request().method()).toBe('GET');
    expect(route.request().headers()['x-mirro-identity']).toBeTruthy();
    await route.fulfill({ status: 200, json: completeJob(jobId) });
  });
  await page.route(`**/api/boards/${session.board_id}/ai/${jobId}/undo`, async (route) => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().headers()['x-mirro-identity']).toBeTruthy();
    undoCalls += 1;
    await route.fulfill({
      status: 200,
      json: { id: jobId, status: 'undone', skipped: ['object was edited after AI'] },
    });
  });

  await openBoard(page, session, session.editor_token);
  await page.getByLabel('Load an AI job ID').fill(jobId);
  await page.getByRole('button', { name: 'Load AI job' }).click();
  await expect(page.getByLabel('AI job ID', { exact: true })).toHaveText(jobId);
  await page.getByRole('button', { name: 'Undo AI changes' }).click();

  await expect(page.getByText('Undo completed. 1 change skipped.')).toBeVisible();
  await expect(page.getByText('object was edited after AI')).toBeVisible();
  expect(undoCalls).toBe(1);
});
