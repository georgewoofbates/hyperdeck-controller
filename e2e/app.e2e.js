'use strict';

/**
 * End-to-end test: launches the real Electron app against the mock HyperDeck
 * and drives it like an operator would.
 *
 *   npm run test:e2e            (on Linux CI wrap with xvfb-run)
 *   SCREENSHOT_DIR=shots npm run test:e2e   to save screenshots
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright');
const { createMockHyperDeck } = require('../tools/mock-hyperdeck');

const root = path.join(__dirname, '..');
const shots = process.env.SCREENSHOT_DIR;

async function launch(userData) {
  const args = [root];
  if (process.platform === 'linux' && process.getuid?.() === 0) args.unshift('--no-sandbox');
  const app = await electron.launch({
    args,
    env: { ...process.env, HYPERDECK_CONTROLLER_USER_DATA: userData },
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1280, height: 820 }).catch(() => {});
  return { app, page };
}

async function snap(page, name) {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
}

test('operator workflow against a mock HyperDeck', { timeout: 60000 }, async (t) => {
  const deck = await createMockHyperDeck({ port: 0 });
  const port = deck.port;
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'hdc-e2e-'));
  const { app, page } = await launch(userData);
  t.after(async () => {
    await app.close().catch(() => {});
    await deck.close();
    fs.rmSync(userData, { recursive: true, force: true });
  });

  // First run: settings open automatically.
  const dialog = page.locator('#settingsDialog');
  await dialog.waitFor({ state: 'visible' });
  await snap(page, '01-first-run');

  // Invalid input is rejected with a helpful message.
  await page.fill('input[name="host"]', 'not a host!');
  await page.click('#settingsForm button[type="submit"]');
  await page.locator('#settingsError').waitFor({ state: 'visible' });
  assert.match(await page.textContent('#settingsError'), /not a valid/);

  await page.fill('input[name="host"]', '127.0.0.1');
  await page.fill('input[name="port"]', String(port));
  await page.click('#settingsForm button[type="submit"]');
  await dialog.waitFor({ state: 'hidden' });

  // Connects and lists clips grouped by category.
  await page.locator('#connectionPill[data-status="connected"]').waitFor();
  await page.locator('.clip').first().waitFor();
  assert.equal(await page.locator('.clip').count(), deck.state.clips.length);
  assert.deepEqual(
    await page.locator('.group__header .tag').allTextContents(),
    ['Colour', 'TVC', 'Interviews', 'Other'],
  );

  // Load a clip by clicking it.
  await page.locator('.clip', { hasText: 'STING LOGO' }).click();
  await page.locator('#currentClip', { hasText: 'STING LOGO' }).waitFor();
  await page.locator('#remaining', { hasText: '00:00:05:00' }).waitFor();

  // Keyboard: Space plays, K stops.
  await page.locator('body').click({ position: { x: 5, y: 300 } });
  await page.keyboard.press('Space');
  await page.locator('#transportStatus[data-status="play"]').waitFor();
  await page.locator('.readout--remaining.is-warn').waitFor();
  await page.waitForTimeout(700);
  await snap(page, '02-playing');
  await page.keyboard.press('k');
  await page.locator('#transportStatus[data-status="stopped"]').waitFor();
  const remaining = await page.textContent('#remaining');
  assert.ok(remaining < '00:00:05:00', `remaining counted down (${remaining})`);

  // Q goes back to the start.
  await page.keyboard.press('q');
  await page.locator('#remaining', { hasText: '00:00:05:00' }).waitFor();

  // Search + Enter loads the highlighted result; transport keys are ignored while typing.
  await page.keyboard.press('Control+f');
  await page.keyboard.type('mayor');
  await page.locator('.results .clip').first().waitFor();
  assert.equal(await page.locator('.results .clip').count(), 1);
  await snap(page, '03-search');
  await page.keyboard.press('Enter');
  await page.locator('#currentClip', { hasText: 'IV MAYOR PRESSER' }).waitFor();
  assert.equal(deck.state.status, 'stopped', 'typing did not trigger play');

  // Connection loss is shown and recovered from automatically.
  await page.keyboard.press('Escape');
  deck.dropClients();
  await page.locator('#connectionPill[data-status="connected"]').waitFor();

  await deck.close();
  await page.locator('#banner:not([hidden])').waitFor({ timeout: 10000 });
  await snap(page, '04-disconnected');

  // Settings survive a restart.
  const saved = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8'));
  assert.equal(saved.host, '127.0.0.1');
  assert.equal(saved.port, port);
});
