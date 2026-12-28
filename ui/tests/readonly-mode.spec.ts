import { test, expect, apiUrl } from './fixtures';

// The form says what "Read only" is worth, and where the denied patterns it offers are applied.
const GUARD_RAIL = 'It is a guard rail, not a guarantee';

test('the form says what Read only refuses, and where denied patterns apply', async ({ page, app }) => {
  await page.request.post(apiUrl(app, '/api/servers'), { data: { name: 'web', host: '127.0.0.1', port: 9, user: 'u' } });
  await page.goto(app.url);
  await page.getByRole('button', { name: 'Toggle edit mode' }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
  const form = page.getByRole('dialog', { name: 'Edit web', exact: true });
  const mode = form.getByLabel('Mode', { exact: true });
  const denied = form.getByLabel('Denied command patterns', { exact: true });
  await expect(form.getByText(GUARD_RAIL)).toHaveCount(0);
  await expect(denied).toHaveCount(0);

  await mode.selectOption('readonly');
  await expect(form.getByText(GUARD_RAIL)).toBeVisible();
  await denied.fill('^cat /etc/shadow');
  await denied.blur();
  await expect(form.getByText('A command that matches one is refused.')).toBeVisible();

  await mode.selectOption('restricted');
  await expect(form.getByText(GUARD_RAIL)).toHaveCount(0);
  await mode.selectOption('unrestricted');
  await expect(form.getByText('They are not applied in Unrestricted mode.')).toBeVisible();

  await mode.selectOption('readonly');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form).toBeHidden();
  const { servers } = await (await page.request.get(apiUrl(app, '/api/servers'))).json();
  expect(servers[0]).toMatchObject({ mode: 'readonly', denyPatterns: ['^cat /etc/shadow'] });
});
