import { test, expect, apiUrl } from './fixtures';

// The choice between "Destructive requests" and "Every request": what is known to read runs, the rest waits.
const HINT = 'Commands recognized as reads run without asking';

test('everything but reads can be chosen on a server, is kept, and shows on its card', async ({ page, app }) => {
  await page.request.post(apiUrl(app, '/api/servers'), { data: { name: 'web', host: '127.0.0.1', port: 9, user: 'u' } });
  await page.goto(app.url);
  await expect(page.getByText('Approval off', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
  const form = page.getByRole('dialog', { name: 'Edit web', exact: true });
  const approval = form.getByLabel('Approval', { exact: true });
  await expect(approval).toHaveValue('never');
  await expect(approval.locator('option')).toHaveText(['Off', 'Destructive requests', 'Everything but reads', 'Every request']);
  await expect(form.getByText(HINT)).toHaveCount(0);

  await approval.selectOption('except-reads');
  await expect(form.getByText(HINT)).toBeVisible();
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form).toBeHidden();
  await expect(page.getByText('Approval: all but reads', { exact: true })).toBeVisible();
  const { servers } = await (await page.request.get(apiUrl(app, '/api/servers'))).json();
  expect(servers[0]).toMatchObject({ name: 'web', approval: 'except-reads' });

  await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
  await expect(approval).toHaveValue('except-reads');
});
