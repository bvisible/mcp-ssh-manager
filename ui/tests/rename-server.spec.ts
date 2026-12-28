import fs from 'node:fs/promises';
import path from 'node:path';
import { test, expect, apiUrl } from './fixtures';
import type { Page } from '@playwright/test';

// The name of a server is what an agent sends to choose it, so the form could not change it. It can now
// (#257): the server keeps its settings, and its old name.

const servers = async (page: Page, app: { url: string }) =>
  (await (await page.request.get(apiUrl(app, '/api/servers'))).json()).servers as Record<string, any>[];

test('a server is renamed in its form, and keeps its password, its approval and its old name', async ({ page, app }) => {
  const add = (data: object) => page.request.post(apiUrl(app, '/api/servers'), { data: { host: '127.0.0.1', port: 9, user: 'u', ...data } });
  await add({ name: 'web', password: 'secret', approval: 'always', mode: 'readonly' });
  await add({ name: 'web_backup', proxyJump: 'web' });
  await page.request.post(apiUrl(app, '/api/groups'), { data: { name: 'fleet', servers: ['web', 'web_backup'] } });

  await page.goto(app.url);
  await page.getByRole('button', { name: 'Toggle edit mode' }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
  const form = page.getByRole('dialog', { name: 'Edit web', exact: true });
  const name = form.getByLabel('Name', { exact: true });
  await expect(form.getByRole('status')).toHaveCount(0);

  // A name that is taken is refused, and the form stays open with what was typed.
  await name.fill('web_backup');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form.getByRole('alert')).toHaveText('A server named web_backup already exists');
  expect((await servers(page, app)).map(server => server.name)).toEqual(['web', 'web_backup']);

  await name.fill('Pilot');
  await expect(name).toHaveValue('pilot');
  await expect(form.getByRole('status')).toContainText('web still leads to this server');
  await expect(form.getByRole('status')).toContainText('update the engine first');
  await form.getByLabel('Port', { exact: true }).fill('2222');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form).toBeHidden();
  await expect(page.getByRole('main')).toContainText('pilot');

  const [pilot, backup] = await servers(page, app);
  expect(pilot).toMatchObject({ name: 'pilot', port: 2222, hasPassword: true, approval: 'always', mode: 'readonly', formerNames: ['web'] });
  expect(backup.proxyJump).toBe('pilot');
  const groups = JSON.parse(await fs.readFile(path.join(app.home, 'groups.json'), 'utf8'));
  expect(groups.fleet.servers).toEqual(['pilot', 'web_backup']);

  // Later, the form still says which names lead here.
  await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
  const again = page.getByRole('dialog', { name: 'Edit pilot', exact: true });
  await expect(again.getByText('Its former names still lead here: web')).toBeVisible();
  await expect(again.getByRole('status')).toHaveCount(0);
});
