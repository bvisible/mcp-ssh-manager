import AxeBuilder from '@axe-core/playwright';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { test, expect, apiUrl } from './fixtures';

const link = `http://127.0.0.1:8722/?token=${'a'.repeat(48)}`;

test('outside the desktop application there is no Remote engine tab and no endpoint', async ({ page, app }) => {
  await page.goto(app.url);
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Options', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Appearance' })).toBeVisible();
  await expect(page.getByRole('tab', { name: /Remote engine/ })).toHaveCount(0);
  expect((await page.request.get(apiUrl(app, '/api/remote-engine'))).status()).toBe(404);
});

test.describe('the desktop application', () => {
  test.use({ appUpdates: true });

  test('follows an engine elsewhere, says why it could not, opens its window and leaves it', async ({ page, app }) => {
    expect((await page.request.post(apiUrl(app, '/api/servers'), { data: { name: 'nas', host: '127.0.0.1', port: 9, user: 'fixture', password: 'fixture-only' } })).ok()).toBe(true);
    await page.goto(app.url);
    const dialog = page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true });
    if (await dialog.isVisible().catch(() => false)) await dialog.click();
    await page.getByRole('button', { name: 'Options', exact: true }).click();
    await page.getByRole('tab', { name: 'Remote engine' }).click();

    const connect = page.getByRole('button', { name: 'Connect', exact: true });
    await expect(connect).toBeDisabled();
    await page.getByLabel('SSH server').selectOption('nas');
    await page.getByLabel('Link').fill('hello');
    await connect.click();
    await expect(page.getByRole('alert')).toContainText('That is not the link');
    await page.getByLabel('Link').fill(`${link}&old`);
    await connect.click();
    await expect(page.getByRole('alert')).toContainText('paste the new one');

    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
    const accessibility = await new AxeBuilder({ page }).include('[role="tabpanel"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(accessibility.violations).toEqual([]);

    await page.getByLabel('Link').fill(link);
    await connect.click();
    await expect(page.getByText('Connected to the engine on nas')).toBeVisible();
    await expect(page.getByText('2 commands are waiting for your decision there.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('tab', { name: /Remote engine/ }).getByRole('img', { name: 'remote engine connected' })).toBeVisible();

    await page.getByRole('button', { name: 'Open its window' }).click();
    await expect.poll(() => fs.access(path.join(app.home, 'remote-opened.flag')).then(() => true, () => false)).toBe(true);

    await page.getByRole('button', { name: 'Disconnect' }).click();
    await expect(connect).toBeVisible();
    await expect(page.getByLabel('Link')).toHaveValue('');
  });
});

test.describe('paired with an engine', () => {
  test.use({ appUpdates: true });

  test('connects again without a link, says when the engine cannot be found again, and forgets it', async ({ page, app }) => {
    expect((await page.request.post(apiUrl(app, '/api/servers'), { data: { name: 'nas', host: '127.0.0.1', port: 9, user: 'fixture', password: 'fixture-only' } })).ok()).toBe(true);
    await page.goto(app.url);
    const dialog = page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true });
    if (await dialog.isVisible().catch(() => false)) await dialog.click();
    await page.getByRole('button', { name: 'Options', exact: true }).click();
    await page.getByRole('tab', { name: 'Remote engine' }).click();
    page.on('dialog', question => void question.accept());

    const pair = page.getByLabel('Pair this application with the engine');
    await expect(pair).not.toBeChecked();
    await page.getByLabel('SSH server').selectOption('nas');
    await page.getByLabel('Link').fill(link);
    await pair.check();
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByText('Connected to the engine on nas')).toBeVisible();

    await page.getByRole('button', { name: 'Disconnect' }).click();
    await expect(page.getByText('Paired with the engine on nas')).toBeVisible();
    await expect(page.getByLabel('Link')).toHaveCount(0);
    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
    const accessibility = await new AxeBuilder({ page }).include('[role="tabpanel"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(accessibility.violations).toEqual([]);

    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByText('Connected to the engine on nas')).toBeVisible();
    await expect(page.getByText('another port each time')).toHaveCount(0);
    await page.getByRole('button', { name: 'Forget this engine' }).click();
    await expect(page.getByLabel('Link')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);

    await page.getByLabel('SSH server').selectOption('nas');
    await page.getByLabel('Link').fill(link.replace('8722', '50123'));
    await expect(pair).not.toBeChecked();
    await pair.check();
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByText('ssh-manager control --port 50123')).toBeVisible();
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await page.getByRole('button', { name: 'Forget this engine' }).click();
    await expect(page.getByRole('alert')).toContainText('nas could not be told');
  });
});

test('an engine shows the applications paired with it, and cuts one off', async ({ page, app }) => {
  await page.goto(app.url);
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Options', exact: true }).click();
  await expect(page.getByRole('tab', { name: /Remote engine/ })).toHaveCount(0);

  const publicKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  expect((await page.request.post(apiUrl(app, '/api/pairings'), { data: { name: 'Studio Mac', publicKey } })).ok()).toBe(true);
  await page.getByRole('tab', { name: /Remote engine/ }).click();
  await expect(page.getByText('Studio Mac')).toBeVisible();
  await expect(page.getByText('Not connected')).toBeVisible();
  await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
  const accessibility = await new AxeBuilder({ page }).include('[role="tabpanel"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(accessibility.violations).toEqual([]);

  page.once('dialog', question => void question.dismiss());
  await page.getByRole('button', { name: 'Remove Studio Mac' }).click();
  await expect(page.getByText('Studio Mac')).toBeVisible();
  page.once('dialog', question => void question.accept());
  await page.getByRole('button', { name: 'Remove Studio Mac' }).click();
  await expect(page.getByRole('tab', { name: /Remote engine/ })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Appearance' })).toHaveAttribute('data-state', 'active');
  expect((await (await page.request.get(apiUrl(app, '/api/pairings'))).json()).pairings).toEqual([]);
});

test('a request raised while the connection was down shows once it is back, on the page already open', async ({ page, app }) => {
  // What an SSH forward is to the page: a port that carries nothing for a while, then does again.
  const target = Number(new URL(app.url).port);
  const sockets = new Set<net.Socket>();
  let up = true;
  const relay = net.createServer(socket => {
    if (!up) { socket.destroy(); return; }
    const upstream = net.connect(target, '127.0.0.1');
    for (const end of [socket, upstream]) {
      sockets.add(end);
      end.on('error', () => {});
      end.on('close', () => { socket.destroy(); upstream.destroy(); sockets.delete(end); });
    }
    socket.pipe(upstream).pipe(socket);
  });
  await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve));
  const engine = net.connect(app.approvalSocket);
  try {
    const through = new URL(app.url);
    through.port = String((relay.address() as net.AddressInfo).port);
    await page.goto(through.href);
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'Waiting', exact: true }).click();
    await expect(page.getByText('Nothing is waiting')).toBeVisible();

    up = false;
    for (const socket of sockets) socket.destroy();
    engine.write(`${JSON.stringify({ id: 'missed-1', ts: new Date().toISOString(), server: 'prod', host: 'h', user: 'u', mode: 'unrestricted', tool: 'ssh_execute', command: 'df -h /missed', destructive: false, args: {} })}\n`);
    await expect.poll(async () => (await (await page.request.get(apiUrl(app, '/api/state'))).json()).pending.length).toBe(1);
    up = true;
    await expect(page.getByText('df -h /missed')).toBeVisible({ timeout: 15_000 });
  } finally {
    engine.destroy();
    for (const socket of sockets) socket.destroy();
    relay.close();
  }
});
