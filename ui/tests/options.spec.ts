/**
 * Options: the order of its tabs, and About.
 */
import AxeBuilder from '@axe-core/playwright';
import fs from 'node:fs';
import { test, expect } from './fixtures';

const REPOSITORY = 'https://github.com/bvisible/mcp-ssh-manager';
const { version } = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const SETTINGS = ['Appearance', 'Vault', 'AI tools', 'Alerts', 'Groups', 'Tunnels', 'Known hosts'];

async function openOptions(page: import('@playwright/test').Page, url: string) {
  await page.goto(url);
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Options', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Appearance' })).toBeVisible();
}

test('in a browser tab, About closes the list of tabs', async ({ page, app }) => {
  await openOptions(page, app.url);
  await expect(page.getByRole('tab')).toHaveText([...SETTINGS, 'About']);
});

test('About says which version this is and where to go for help', async ({ page, app }) => {
  await openOptions(page, app.url);
  await page.getByRole('tab', { name: 'About' }).click();
  const panel = page.getByRole('tabpanel');
  await expect(panel.getByRole('heading', { name: `SSH Manager ${version}` })).toBeVisible();

  const links: [RegExp, string][] = [
    [/^Documentation/, `${REPOSITORY}#readme`],
    [/^Release notes/, `${REPOSITORY}/releases/tag/v${version}`],
    [/^Ask a question/, `${REPOSITORY}/discussions`],
    [/^Report a problem/, `${REPOSITORY}/issues/new?template=bug_report.yml&version=${version}`],
    [/^Report a security flaw/, `${REPOSITORY}/security/advisories/new`],
    [/^Source code/, REPOSITORY],
  ];
  for (const [name, href] of links) {
    const link = panel.getByRole('link', { name });
    await expect(link).toHaveAttribute('href', href);
    // Out of the window: in the desktop application this is what opens the system's browser.
    await expect(link).toHaveAttribute('target', '_blank');
  }
  await expect(panel.getByText('MIT licence')).toBeVisible();

  await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
  const accessibility = await new AxeBuilder({ page }).include('[role="tabpanel"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(accessibility.violations).toEqual([]);
});

test('every setting says what it is for', async ({ page, app }) => {
  await openOptions(page, app.url);
  const headings: [string, RegExp, string][] = [
    ['Appearance', /^Appearance$/, 'How this window looks and behaves on this machine.'],
    ['Alerts', /^Alert thresholds$/, 'The levels the Health screen warns you about.'],
    ['Groups', /^Groups/, 'Run one command on every server of a group, from here or from your AI tools.'],
    ['Tunnels', /^Tunnels$/, 'Port forwards your AI tools opened over SSH.'],
    ['Known hosts', /^Known hosts/, 'Your SSH known_hosts file. A machine whose key has changed is refused until you forget its entry.'],
  ];
  for (const [tab, heading, hint] of headings) {
    await page.getByRole('tab', { name: tab, exact: true }).click();
    const panel = page.getByRole('tabpanel');
    await expect(panel.getByRole('heading', { name: heading })).toBeVisible();
    await expect(panel.getByText(hint, { exact: true })).toBeVisible();
    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
    const accessibility = await new AxeBuilder({ page }).include('[role="tabpanel"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(accessibility.violations).toEqual([]);
  }
});

test.describe('the desktop application', () => {
  test.use({ appUpdates: true });

  test('keeps Updates after every setting, just before About', async ({ page, app }) => {
    await openOptions(page, `${app.url}&shell=macos`);
    await expect(page.getByRole('tab')).toHaveText([...SETTINGS, 'Remote engine', 'Updates', 'About']);
    await page.getByRole('tab', { name: 'About' }).click();
    // The version of the application that is installed, as Updates says it.
    await expect(page.getByRole('tabpanel').getByRole('heading', { name: 'SSH Manager 4.0.0-beta.3' })).toBeVisible();
  });
});
