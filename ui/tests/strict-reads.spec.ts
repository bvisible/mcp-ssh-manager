import { test, expect, apiUrl } from './fixtures';

// A switch on top of "Read only" and "Restricted": only what is known to read runs.
const GUARD_RAIL = 'It is a guard rail, not a guarantee';
const HINT = 'Only commands known to read run';

test('strict reads can be turned on for a server, is kept, and shows on its card', async ({ page, app }) => {
  const saved = async () => (await (await page.request.get(apiUrl(app, '/api/servers'))).json()).servers[0];
  await page.request.post(apiUrl(app, '/api/servers'), { data: { name: 'web', host: '127.0.0.1', port: 9, user: 'u' } });
  await page.goto(app.url);
  const edit = () => page.getByRole('button', { name: 'Edit', exact: true }).first().click();
  const form = page.getByRole('dialog', { name: 'Edit web', exact: true });
  const mode = form.getByLabel('Mode', { exact: true });
  const strict = form.getByRole('checkbox', { name: 'Strict reads', exact: true });
  const save = async () => { await form.getByRole('button', { name: 'Save', exact: true }).click(); await expect(form).toBeHidden(); };

  await edit();
  await expect(strict).toHaveCount(0);
  await save();
  expect(await saved(), 'a server saved without touching it gets no new setting').not.toHaveProperty('strictReads');

  await edit();
  await mode.selectOption('readonly');
  await expect(strict).not.toBeChecked();
  await expect(form.getByText(GUARD_RAIL)).toBeVisible();
  await strict.check();
  await expect(form.getByText(GUARD_RAIL)).toHaveCount(0);
  await expect(form.getByText(HINT)).toBeVisible();
  await save();
  await expect(page.getByText('Strict read only', { exact: true })).toBeVisible();
  expect(await saved()).toMatchObject({ mode: 'readonly', strictReads: true });

  await edit();
  await expect(strict).toBeChecked();
  await mode.selectOption('restricted');
  await expect(strict).toBeChecked();
  await save();
  await expect(page.getByText('Restricted to reads', { exact: true })).toBeVisible();

  // "Unrestricted" means it: the switch must not stay on behind a form that no longer shows it.
  await edit();
  await mode.selectOption('unrestricted');
  await expect(strict).toHaveCount(0);
  await save();
  await expect(page.getByText('Unrestricted', { exact: true })).toBeVisible();
  expect(await saved()).toMatchObject({ mode: 'unrestricted', strictReads: false });
});

test('a server that only carries the switch is shown as what it is: read only', async ({ page, app }) => {
  await page.request.post(apiUrl(app, '/api/servers'), { data: { name: 'web', host: '127.0.0.1', port: 9, user: 'u', strictReads: true } });
  await page.goto(app.url);
  await expect(page.getByText('Strict read only', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
  const form = page.getByRole('dialog', { name: 'Edit web', exact: true });
  await expect(form.getByLabel('Mode', { exact: true })).toHaveValue('readonly');
  await expect(form.getByRole('checkbox', { name: 'Strict reads', exact: true })).toBeChecked();

  const refused = await page.request.post(apiUrl(app, '/api/servers'), { data: { name: 'web', host: '127.0.0.1', port: 9, user: 'u', strictReads: 'no' } });
  expect(refused.status()).toBe(400);
});
