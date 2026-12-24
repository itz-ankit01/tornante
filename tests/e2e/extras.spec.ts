/**
 * What there is to win and to share, in the real game: the garage and its paint, a photo, medals
 * that stay, and a friend's lap from a link raced as a ghost.
 */
import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { bootGame, diagnostics, gameUrl, imageStats, waitFrames, watchConsole } from './helpers';

interface Hooks {
  __stradaTest: { game: { car: { materials: { paintColor: string } }; traffic: { enabled: boolean } | null; ghost: unknown; render: { scene: { getObjectByName(name: string): { visible: boolean } | undefined } } } };
}
const paint = (page: Page): Promise<string> => page.evaluate(() => (window as unknown as Hooks).__stradaTest.game.car.materials.paintColor);
const ghostSeen = (page: Page): Promise<boolean> => page.evaluate(() => (window as unknown as Hooks).__stradaTest.game.render.scene.getObjectByName('ghost_car')?.visible ?? false);

async function start(page: Page): Promise<void> {
  await page.keyboard.press('Enter');
  await expect(page.locator('.hud2')).toHaveAttribute('data-screen', 'drive');
}

test('the garage changes the paint, photo mode saves a picture and wins a medal; both are kept', async ({ page }, testInfo) => {
  const log = watchConsole(page);
  await bootGame(page, gameUrl(testInfo, { tier: 'low', scene: 'lake' }));
  await start(page);
  const before = await paint(page);

  await page.keyboard.press('j');
  await expect(page.locator('.gx-garage')).toBeVisible();
  await expect(page.locator('.gx-row')).toHaveCount(8);
  const held = await diagnostics(page);
  await page.locator('[data-paint=aurum]').click({ force: true }); // still locked
  expect(await paint(page)).toBe(before);
  await page.locator('[data-paint=chalk]').click();
  expect(await paint(page)).toBe('#d8d9d6');
  expect((await diagnostics(page)).physicsSteps, 'the game stands still behind the garage').toBe(held.physicsSteps);
  await page.keyboard.press('Escape');
  await expect(page.locator('.gx-garage')).toBeHidden();
  await expect(page.locator('.hud2')).toHaveAttribute('data-screen', 'drive');

  // from the pause menu this time
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /^Photo/ }).click();
  await expect(page.locator('.gx-photo')).toBeVisible();
  await page.waitForTimeout(800);
  const saved = page.waitForEvent('download');
  await page.keyboard.press('Enter');
  const file = await saved;
  expect(file.suggestedFilename()).toMatch(/\.png$/);
  const stats = await imageStats(page, await readFile(await file.path()));
  expect(stats.nonBlack, 'the photo shows the scene').toBeGreaterThan(0.3);
  await expect(page.locator('.gx-bar__hint')).toContainText('new medal');
  await page.keyboard.press('f');
  await expect(page.locator('.gx-photo')).toBeHidden();
  const steps = (await diagnostics(page)).physicsSteps;
  await waitFrames(page, 10);
  expect((await diagnostics(page)).physicsSteps, 'the drive goes on').toBeGreaterThan(steps);

  await page.reload();
  await expect.poll(async () => (await diagnostics(page)).ready, { timeout: 5 * 60_000 }).toBe(true);
  expect(await paint(page)).toBe('#d8d9d6');
  await start(page);
  await page.keyboard.press('j');
  await expect(page.locator('.gx-head__count')).toHaveText('1 of 24 medals');
  expect(log.errors, log.errors.join('\n')).toEqual([]);
});

test('a link with a friend’s lap starts a race against its ghost on an empty road', async ({ page }, testInfo) => {
  const log = watchConsole(page);
  await page.goto('about:blank');
  // a lap at a steady 95 m/s: 5348 m of road, a point about every 40 m
  const bytes = [1];
  for (let i = 0; i < 135; i++) bytes.push(0, i === 0 ? 20 : 42, 160);
  const race = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  await bootGame(page, gameUrl(testInfo, { tier: 'low', scene: 'lake', race }));
  await start(page);
  await expect(page.locator('.gs-chip')).toContainText('Time trial');
  await expect.poll(() => ghostSeen(page), { message: 'the ghost drives away from the grid' }).toBe(true);
  expect(await page.evaluate(() => (window as unknown as Hooks).__stradaTest.game.traffic?.enabled ?? false)).toBe(false);
  expect(log.errors, log.errors.join('\n')).toEqual([]);
});
