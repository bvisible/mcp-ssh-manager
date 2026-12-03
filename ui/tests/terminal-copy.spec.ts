import fs from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { reportCommand } from './engine';

// Copying what a shell printed.
//
// xterm turns Ctrl+C into ^C and does not handle Ctrl+Shift+C, so on Windows
// there was no key to copy a selection with, and on Linux none either. Which
// keys copy depends on the platform the page runs on, which these tests set;
// the clipboard is the machine's own, so they run one at a time.
test.describe.configure({ mode: 'serial' });
test.use({ localShell: true, permissions: ['clipboard-read', 'clipboard-write'] });

async function open(page: Page, url: string, platform: string) {
  await page.addInitScript(
    value => Object.defineProperty(navigator, 'platform', { get: () => value }),
    platform,
  );
  await page.goto(url);
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
}

async function openShell(page: Page, url: string, platform: string) {
  await open(page, url, platform);
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await page.getByRole('button', { name: /This machine/ }).click();
  await expect(page.locator('.xterm')).toContainText('fixture %');
  await page.locator('.xterm').click();
  await page.evaluate(() => navigator.clipboard.writeText('untouched'));
}

/** Double-click the first word on the screen: "fixture". */
const selectFirstWord = (page: Page) =>
  page.locator('.xterm-screen').dblclick({ position: { x: 20, y: 8 } });

const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

/** Everything the shell has been sent. */
const sent = (home: string) => fs.readFile(path.join(home, 'typed.txt'), 'utf8').catch(() => '');

/** Press a key and wait for the shell to receive `expected` in total. */
async function pressAndExpectSent(page: Page, home: string, key: string, expected: string) {
  await page.keyboard.press(key);
  await expect.poll(() => sent(home), { timeout: 10_000 }).toBe(expected);
}

test('on Windows, Ctrl+C copies a selection and interrupts without one', async ({ page, app }) => {
  await openShell(page, app.url, 'Win32');
  await selectFirstWord(page);
  await page.keyboard.press('Control+c');
  await expect.poll(() => clipboard(page)).toBe('fixture');
  // The copy dropped the selection, so the same key now reaches the shell, and
  // only this one did.
  await pressAndExpectSent(page, app.home, 'Control+c', '\x03');
});

test('on Windows, Ctrl+Shift+C copies a selection', async ({ page, app }) => {
  await openShell(page, app.url, 'Win32');
  await selectFirstWord(page);
  await page.keyboard.press('Control+Shift+C');
  await expect.poll(() => clipboard(page)).toBe('fixture');
  // Nothing went to the shell: what it receives starts with the next key.
  await pressAndExpectSent(page, app.home, 'a', 'a');
});

test('on Linux, Ctrl+Shift+C copies and Ctrl+C still interrupts', async ({ page, app }) => {
  await openShell(page, app.url, 'Linux x86_64');
  await selectFirstWord(page);
  await page.keyboard.press('Control+Shift+C');
  await expect.poll(() => clipboard(page)).toBe('fixture');
  await page.evaluate(() => navigator.clipboard.writeText('untouched'));
  await selectFirstWord(page);
  await pressAndExpectSent(page, app.home, 'Control+c', '\x03');
  expect(await clipboard(page)).toBe('untouched');
});

test('on macOS, Ctrl+C still interrupts with a selection', async ({ page, app }) => {
  await openShell(page, app.url, 'MacIntel');
  await selectFirstWord(page);
  await pressAndExpectSent(page, app.home, 'Control+c', '\x03');
  expect(await clipboard(page)).toBe('untouched');
});

test('in command output, which cannot be interrupted, Ctrl+C copies', async ({ page, app }) => {
  await reportCommand(app.approvalSocket, 'uptime', 'fixture output\r\n');
  await open(page, app.url, 'Linux x86_64');
  await page.getByRole('button', { name: 'Live', exact: true }).click();
  await page.getByRole('button', { name: /uptime/ }).click();
  await expect(page.locator('.xterm')).toContainText('fixture output');
  await page.evaluate(() => navigator.clipboard.writeText('untouched'));
  await selectFirstWord(page);
  await page.keyboard.press('Control+c');
  await expect.poll(() => clipboard(page)).toBe('fixture');
});

// The browser's own keys, which xterm leaves alone. macOS has no such keys.
test('Ctrl+Insert copies, Shift+Insert and Ctrl+Shift+V paste', async ({ page, app }) => {
  test.skip(process.platform === 'darwin', 'These keys do not exist on macOS');
  await openShell(page, app.url, process.platform === 'win32' ? 'Win32' : 'Linux x86_64');
  await selectFirstWord(page);
  await page.keyboard.press('Control+Insert');
  await expect.poll(() => clipboard(page)).toBe('fixture');
  await page.evaluate(() => navigator.clipboard.writeText('one'));
  await pressAndExpectSent(page, app.home, 'Shift+Insert', 'one');
  await page.evaluate(() => navigator.clipboard.writeText('two'));
  await pressAndExpectSent(page, app.home, 'Control+Shift+V', 'onetwo');
});
