import path from 'node:path';
import { test, expect, apiUrl } from './fixtures';
import { languages } from './languages';
import type { Page } from '@playwright/test';

// Edit and Delete were behind a pencil without a word, and Delete acted on the first click (#261).

const add = (page: Page, app: { url: string }, data: object) =>
  page.request.post(apiUrl(app, '/api/servers'), { data: { host: '127.0.0.1', port: 9, user: 'u', ...data } });
const names = async (page: Page, app: { url: string }) =>
  (await (await page.request.get(apiUrl(app, '/api/servers'))).json()).servers.map((server: { name: string }) => server.name).sort();
const card = (page: Page, name: string) => page.getByRole('article').filter({ hasText: name });

test('a server is deleted after a question that names it, and stays when the answer is no', async ({ page, app }) => {
  await add(page, app, { name: 'web' });
  await add(page, app, { name: 'db' });
  await page.goto(app.url);

  await card(page, 'web').getByRole('button', { name: 'Delete', exact: true }).click();
  const question = page.getByRole('alertdialog', { name: 'Delete web?', exact: true });
  await expect(question).toBeVisible();
  await expect(question.getByRole('status')).toHaveCount(0);
  expect(await names(page, app)).toEqual(['db', 'web']);

  // Enter, on a question that has just appeared, must not be the answer that destroys.
  await expect(question.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(question).toBeHidden();
  expect(await names(page, app)).toEqual(['db', 'web']);

  await card(page, 'web').getByRole('button', { name: 'Delete', exact: true }).click();
  await question.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(question).toBeHidden();
  await expect(card(page, 'web')).toHaveCount(0);
  await expect(card(page, 'db')).toBeVisible();
  expect(await names(page, app)).toEqual(['db']);
});

test('a deletion that fails says so, and the question stays', async ({ page, app }) => {
  await add(page, app, { name: 'web' });
  await page.goto(app.url);
  await page.route('**/api/servers?*', route => (route.request().method() === 'DELETE'
    ? route.fulfill({ status: 500, json: { error: 'The vault is locked' } }) : route.continue()));
  await card(page, 'web').getByRole('button', { name: 'Delete', exact: true }).click();
  const question = page.getByRole('alertdialog');
  await question.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(question.getByRole('alert')).toHaveText('The vault is locked');
  await expect(question.getByRole('button', { name: 'Delete', exact: true })).toBeEnabled();
});

test.describe('a server that a file still declares', () => {
  test.use({ legacy: true });

  test('the question says that agents keep reaching it, and through which file', async ({ page, app }) => {
    await add(page, app, { name: 'legacy', approval: 'always', mode: 'readonly' });
    await add(page, app, { name: 'web' });
    await page.goto(app.url);
    await card(page, 'legacy').getByRole('button', { name: 'Delete', exact: true }).click();
    const warning = page.getByRole('alertdialog').getByRole('status');
    await expect(warning).toContainText(`${path.join(app.home, '.env')} still declares this server`);
    await expect(warning).toContainText('without approval');
    await page.keyboard.press('Escape');

    await card(page, 'web').getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByRole('alertdialog', { name: 'Delete web?' }).getByRole('button', { name: 'Delete', exact: true })).toBeEnabled();
    await expect(warning).toHaveCount(0);
    await page.keyboard.press('Escape');

    // Renamed since: the file speaks about it under its former name.
    await page.request.post(apiUrl(app, '/api/servers'), { data: { name: 'pilot', renamedFrom: 'legacy', host: '127.0.0.1' } });
    await card(page, 'pilot').getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(warning).toContainText('still declares this server');
  });

  test('when the files cannot be checked, the question says that too', async ({ page, app }) => {
    await add(page, app, { name: 'legacy' });
    await page.goto(app.url);
    await page.route('**/api/migration?*', route => route.fulfill({ json: { pending: [], inVault: 0, error: 'unreadable' } }));
    await card(page, 'legacy').getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByRole('alertdialog').getByRole('status')).toContainText('Could not check');
  });
});

for (const { code } of languages) {
  test.describe(`in ${code}`, () => {
    test.use({ language: code });
    test('Edit and Delete are on every server, in both layouts, down to the smallest window', async ({ page, app }) => {
      const label = (action: string) => `[data-action="${action}"]`;
      for (const name of ['web', 'a_server_with_a_rather_long_name', 'db']) {
        await add(page, app, { name, host: 'a-long-host-name.example.com', defaultDir: '/srv/www/application/current', mode: 'readonly', approval: 'destructive' });
      }
      await page.goto(app.url);
      // A session open on one of them: its label takes room in the row too.
      await page.locator('[data-server^="a_server"] [data-action="shell"]').click();
      await page.locator('nav button, aside button').filter({ has: page.locator('.lucide-server') }).first().click();
      for (const width of [1280, 900]) {
        await page.setViewportSize({ width, height: 600 });
        for (const layout of ['grid', 'list']) {
          await page.getByRole('group').locator('button').filter({ has: page.locator(layout === 'grid' ? '.lucide-layout-grid' : '.lucide-list') }).click();
          // What protects a server stays on one line, inside its own colour.
          await expect(page.locator('[data-protection]')).toHaveCount(6);
          expect(await page.locator('[data-protection]').evaluateAll(chips => chips
            .filter(chip => chip.scrollHeight > chip.clientHeight + 1 || [...chip.children].some(child => child.getClientRects().length > 1 || child.getBoundingClientRect().height > 20))
            .map(chip => chip.textContent)), `${layout} ${width}px protection`).toEqual([]);
          for (const action of ['files', 'shell', 'edit', 'delete']) {
            const buttons = page.locator(label(action));
            await expect(buttons, `${layout} ${width}px ${action}`).toHaveCount(3);
            for (const button of await buttons.all()) {
              await expect(button).toBeVisible();
              // Inside its card or its row, not cut by it, and not waiting for the pointer.
              const cut = await button.evaluate(element => {
                const box = element.getBoundingClientRect(), frame = element.closest('[data-server]')!.getBoundingClientRect();
                let opacity = 1;
                for (let node: Element | null = element; node; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity);
                return { left: box.left < frame.left, right: box.right > frame.right + 0.5, window: box.right > window.innerWidth, opacity };
              });
              expect(cut, `${layout} ${width}px ${action}`).toEqual({ left: false, right: false, window: false, opacity: 1 });
            }
          }
        }
      }
    });
  });
}
