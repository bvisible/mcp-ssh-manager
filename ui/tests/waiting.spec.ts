import AxeBuilder from '@axe-core/playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect, apiUrl } from './fixtures';
import { requestApproval } from './engine';

const seconds = (text: string | null, before: RegExp) => {
  const [, minutes, rest] = before.exec(text ?? '') ?? [];
  return Number(minutes ?? 0) * 60 + Number(rest ?? NaN);
};
const waited = (text: string | null) => seconds(text, /waiting (?:(\d+)m )?(\d+)s/);
const left = (text: string | null) => seconds(text, /expires in (?:(\d+)m )?(\d+)s/);

async function openWaiting(page: Page, url: string) {
  await page.goto(url);
  const dialog = page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true });
  await dialog.click({ timeout: 3000 }).catch(() => { /* not a first run */ });
  await page.getByRole('button', { name: /^Waiting/ }).click();
}

test('the wait and the time left move by themselves, second after second', async ({ page, app }) => {
  const request = requestApproval(app.approvalSocket, 'df -h', { timeoutMs: 95_000 });
  await openWaiting(page, app.url);
  const card = page.locator('article');
  await expect(card).toContainText(/waiting \d+s · expires in 1m \d+s/);
  const [since, until] = [waited(await card.textContent()), left(await card.textContent())];
  // Nothing happens on the queue meanwhile: only the clock can change what is written.
  await expect.poll(async () => waited(await card.textContent())).toBeGreaterThanOrEqual(since + 3);
  expect(left(await card.textContent())).toBeLessThanOrEqual(until - 2);
  await card.getByRole('button', { name: 'Refuse' }).click();
  expect((await request.decision).decision).toBe('deny');
});

test('an engine that does not say when it gives up shows the wait alone', async ({ page, app }) => {
  const request = requestApproval(app.approvalSocket, 'df -h');
  await openWaiting(page, app.url);
  const card = page.locator('article');
  await expect(card).toContainText(/waiting \d+s/);
  await expect(card).not.toContainText('expires');
  await card.getByRole('button', { name: 'Refuse' }).click();
  await request.decision;
});

test('a decision that comes too late says so', async ({ page, app }) => {
  const request = requestApproval(app.approvalSocket, 'df -h');
  await openWaiting(page, app.url);
  await expect(page.locator('article')).toHaveCount(1);
  await page.route('**/api/decide*', async route => {
    // Answered elsewhere between the look and the click.
    await page.request.post(apiUrl(app, '/api/decide'), { data: { id: request.id, decision: 'deny' } });
    await route.continue();
  });
  await page.locator('article').getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('no longer waiting');
  await expect(page.locator('article')).toHaveCount(0);
  expect((await request.decision).decision).toBe('deny');
});

test.describe('with an engine followed on another machine', () => {
  test.use({ appUpdates: true });

  const common = { host: '10.0.0.5', user: 'root', mode: 'unrestricted', tool: 'ssh_execute', destructive: false, whole: true, waitingMs: 42_000 };
  const follow = async (page: Page, app: { url: string; home: string }, requests: object[]) => {
    await fs.writeFile(path.join(app.home, 'remote-requests.json'), JSON.stringify(requests));
    expect((await page.request.post(apiUrl(app, '/api/remote-engine/connect'), {
      data: { server: 'nas', link: `http://127.0.0.1:8722/?token=${'a'.repeat(48)}` },
    })).ok()).toBe(true);
  };
  const decisions = async (home: string) => JSON.parse(await fs.readFile(path.join(home, 'remote-decisions.json'), 'utf8').catch(() => '[]'));

  test('its requests wait in the same list, named after it, and are answered there', async ({ page, app }) => {
    const request = requestApproval(app.approvalSocket, 'uptime');
    await follow(page, app, [
      { ...common, id: 'one', server: 'prod', command: 'systemctl restart nginx', expiresInMs: 78_000 },
      // The id of a request of this machine: the answer must not go to that one.
      { ...common, id: request.id, server: 'prod', command: 'df -h /srv' },
      { ...common, id: 'deploy', server: 'prod', mode: 'constructor', tool: 'ssh_deploy', command: '', args: { server: 'prod', files: [{ local: '/a', remote: '/srv/a' }] } },
    ]);
    await openWaiting(page, app.url);

    const cards = page.locator('article');
    await expect(cards).toHaveCount(4);
    // The rail counts them all.
    await expect(page.getByRole('navigation').getByRole('button', { name: /^Waiting/ })).toContainText('4');
    const restart = cards.filter({ hasText: 'systemctl restart nginx' });
    await expect(restart).toContainText('engine on nas');
    await expect(restart).toContainText('root@10.0.0.5');
    await expect(restart).toContainText(/waiting \d+s · expires in 1m \d+s/);
    await expect(cards.filter({ hasText: 'ssh_deploy' })).toContainText('/srv/a');
    // A mode this version does not know is shown as it is, whatever it is called.
    await expect(cards.filter({ hasText: 'ssh_deploy' })).toContainText('constructor');
    await expect(cards.filter({ hasText: 'uptime' })).not.toContainText('engine on');

    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
    const accessibility = await new AxeBuilder({ page }).include('main').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(accessibility.violations).toEqual([]);

    await restart.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(restart).toHaveCount(0);
    await cards.filter({ hasText: 'df -h /srv' }).getByRole('button', { name: 'Refuse' }).click();
    await expect(cards).toHaveCount(2);
    expect(await decisions(app.home)).toEqual([{ id: 'one', decision: 'allow' }, { id: request.id, decision: 'deny' }]);

    // The one of this machine, with the same id, has waited through all this.
    const local = cards.filter({ hasText: 'uptime' });
    await expect(local).toHaveCount(1);
    await local.getByRole('button', { name: 'Approve', exact: true }).click();
    expect((await request.decision).decision).toBe('allow');
    expect(await decisions(app.home)).toHaveLength(2);
  });

  test('a request too long to be shown whole is read in that engine\'s window, not approved here', async ({ page, app }) => {
    await follow(page, app, [{ ...common, id: 'long', server: 'prod', command: 'cat <<E', whole: false }]);
    await openWaiting(page, app.url);
    const card = page.locator('article');
    await expect(card).toContainText('too long');
    await expect(card.getByRole('button', { name: /^Approve/ })).toHaveCount(0);
    await card.getByRole('button', { name: 'Open its window' }).click();
    await expect.poll(() => fs.access(path.join(app.home, 'remote-opened.flag')).then(() => true, () => false)).toBe(true);
    await card.getByRole('button', { name: 'Refuse' }).click();
    await expect(card).toHaveCount(0);
    expect(await decisions(app.home)).toEqual([{ id: 'long', decision: 'deny' }]);
  });

  test('a decision that is late, or that may be lost, is not passed off as made', async ({ page, app }) => {
    await follow(page, app, [
      { ...common, id: 'gone-1', server: 'prod', command: 'first' },
      { ...common, id: 'lost-1', server: 'prod', command: 'second' },
      { ...common, id: 'drop', server: 'prod', command: 'third' },
    ]);
    await openWaiting(page, app.url);
    const cards = page.locator('article');
    await expect(cards).toHaveCount(3);
    await cards.filter({ hasText: 'first' }).getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('no longer waiting');
    await expect(cards).toHaveCount(2);

    const lost = cards.filter({ hasText: 'second' });
    await lost.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('may not have arrived');
    await expect(lost).toHaveCount(1);

    // Without the connection the queue is empty, which is not the same as nothing waiting.
    await cards.filter({ hasText: 'third' }).getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(cards).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: 'Reconnecting to nas' })).toBeVisible();
  });
});
