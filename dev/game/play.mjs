/**
 * The game as a player meets it, in Chrome, with numbers and screenshots (one browser, closed at
 * the end; nothing else of ours should render while it runs).
 *
 *   node dev/game/play.mjs --port 5205 --out test-results/game/play [--tier medium] [--shots docs/screens]
 *                          [--part all|title,sound,steer,views,pause,autopilot,trial,summary,lap]
 *
 * Parts:
 *   title      boot, the title screen ("press any key"), the first key starts the drive
 *   sound      the AudioContext runs after that key; the engine level follows the revs (measured)
 *   steer      autopilot off and no key: the wheels stay straight; a tap of A turns them and they come back
 *   views      keys 1..8 and B held (look back), a screenshot of each
 *   pause      Esc holds the game (no simulation, sound held), the steering sliders change and persist
 *   autopilot  P turns it on (the chip says so), a steering key or the brake hands control back at once
 *   trial      T: the car on the grid, held through 3-2-1, then the clock runs
 *   summary    a tour joined 200 m before the line, on autopilot: the lap summary at the line
 *   lap        a whole tour lap on autopilot from the start (about five minutes), then its summary
 */
import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import process from 'node:process';

const argv = process.argv.slice(2);
const args = {};
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith('--')) continue;
  const next = argv[i + 1];
  args[argv[i].slice(2)] = next !== undefined && !next.startsWith('--') ? next : '1';
}
const port = Number(args.port ?? 5205);
if (port === 4173) throw new Error('4173 is the owner\u2019s game');
const out = args.out ?? 'test-results/game/play';
const shots = args.shots ?? out;
const tier = args.tier ?? 'medium';
const scene = args.scene ?? 'lake';
const parts = new Set((args.part ?? 'title,sound,steer,views,pause,autopilot,trial').split(','));
const all = parts.has('all');
const want = (name) => all || parts.has(name);
mkdirSync(out, { recursive: true });
mkdirSync(shots, { recursive: true });

const report = { started: new Date().toISOString(), port, tier, scene, checks: [], notes: [] };
const check = (name, ok, detail) => {
  report.checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${JSON.stringify(detail)}`);
};
const note = (label, value) => {
  report.notes.push({ label, value });
  console.log(`      ${label} ${JSON.stringify(value)}`);
};

const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-gpu'] });
const errors = [];

async function open(params) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
  const query = new URLSearchParams({ scene, tier, ...params });
  const t0 = Date.now();
  await page.goto(`http://127.0.0.1:${port}/?${query}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__strada?.ready === true || (window.__strada?.error ?? null) !== null, undefined, { timeout: 6 * 60_000, polling: 500 });
  note('boot seconds', (Date.now() - t0) / 1000);
  return page;
}

const S = (page) =>
  page.evaluate(() => {
    const d = window.__strada;
    return { ...d.play, speedKmh: d.speedKmh, fps: d.fps, frames: d.frames, physicsSteps: d.physicsSteps, camera: d.camera, road: d.road, autopilot: d.autopilot, error: d.error };
  });
const level = (page) => page.evaluate(() => window.__stradaTest?.soundLevels?.() ?? null);
const wait = (page, ms) => page.waitForTimeout(ms);
const frames = async (page, n) => {
  const start = await page.evaluate(() => window.__strada.frames);
  await page.waitForFunction((target) => window.__strada.frames >= target, start + n, { timeout: 120_000, polling: 100 });
};
/** a screenshot once the flash message has gone */
const shoot = async (page, name) => {
  await page.waitForFunction(() => document.querySelector('.hud2-flash')?.getAttribute('data-visible') !== 'true', undefined, { timeout: 8000 }).catch(() => undefined);
  await wait(page, 350);
  await page.screenshot({ path: `${shots}/${name}.png`, timeout: 120_000 });
  note('screenshot', `${shots}/${name}.png`);
};

function pearson(xs, ys) {
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  return sxy / Math.sqrt(sxx * syy);
}

try {
  if (want('title') || want('sound') || want('steer') || want('views') || want('pause') || want('autopilot') || want('trial')) {
    const page = await open({});
    // ---- title -------------------------------------------------------------------------------
    let s = await S(page);
    check('title screen waits for a key', s.screen === 'title' && s.game.started === false && s.view === 'chase', { screen: s.screen, started: s.game.started });
    await frames(page, 60);
    const before = (await S(page)).road.distance;
    await wait(page, 1500);
    s = await S(page);
    check('the car stands still under the title', Math.abs(s.road.distance - before) < 0.05 && Math.abs(s.speedKmh) < 1, { moved: s.road.distance - before, speedKmh: s.speedKmh });
    check('no sound before the first key (browser rule)', s.sound.state === 'idle', s.sound);
    if (want('title')) await shoot(page, 'game-title');
    await page.keyboard.press('Space');
    await wait(page, 800);
    s = await S(page);
    check('any key starts the drive: tour running, map briefing up', s.screen === 'drive' && s.game.started && s.game.phase === 'running' && s.game.mapVisible, { screen: s.screen, phase: s.game.phase, map: s.game.mapVisible });
    if (want('title')) await shoot(page, 'game-drive-briefing');

    // ---- sound -------------------------------------------------------------------------------
    if (want('sound')) {
      await wait(page, 600);
      const idle = await level(page);
      check('AudioContext running after the first key, worklet engine, M4 voice', idle?.context === 'running' && idle.engine === 'worklet' && (await S(page)).sound.voice === 'i6-turbo', { ...idle, voice: (await S(page)).sound.voice });
      const rpm = [];
      const db = [];
      await page.keyboard.down('KeyW');
      for (let i = 0; i < 14; i++) {
        await wait(page, 250);
        const st = await S(page);
        const l = await level(page);
        rpm.push(st.car.rpm);
        db.push(l.engineDb);
      }
      await page.keyboard.up('KeyW');
      await page.keyboard.down('KeyS');
      for (let i = 0; i < 10; i++) {
        await wait(page, 250);
        const st = await S(page);
        const l = await level(page);
        rpm.push(st.car.rpm);
        db.push(l.engineDb);
      }
      await page.keyboard.up('KeyS');
      const r = pearson(rpm, db);
      note('engine rpm', rpm.map((v) => Math.round(v)));
      note('engine level dB', db.map((v) => Math.round(v * 10) / 10));
      check('engine level follows the revs (Pearson r between rpm and stem level)', r > 0.6, { r: Math.round(r * 1000) / 1000, minDb: Math.min(...db), maxDb: Math.max(...db) });
      await wait(page, 2500);
    }

    // ---- steer -------------------------------------------------------------------------------
    if (want('steer')) {
      await page.keyboard.press('KeyR'); // back on the lane at rest
      await wait(page, 600);
      await page.keyboard.down('KeyW');
      await wait(page, 2500);
      await page.keyboard.up('KeyW');
      const angles = [];
      const inputs = [];
      for (let i = 0; i < 12; i++) {
        await wait(page, 150);
        const st = await S(page);
        angles.push(st.steer.wheelAngle);
        inputs.push(st.steer.input);
      }
      const maxAngle = Math.max(...angles.map(Math.abs));
      check('autopilot off, no key: the front wheels stay straight', maxAngle < 0.01 && Math.max(...inputs.map(Math.abs)) < 1e-6, { maxWheelAngleRad: maxAngle, assist: (await S(page)).steer.assist, autopilot: (await S(page)).autopilot });
      await page.keyboard.down('KeyA');
      await wait(page, 150);
      const tapped = (await S(page)).steer;
      await page.keyboard.up('KeyA');
      await wait(page, 700);
      const after = (await S(page)).steer;
      check('a 150 ms tap of A turns the wheels left, and they return to centre', tapped.input > 0.05 && tapped.wheelAngle > 0.005 && Math.abs(after.wheelAngle) < 0.01, { tapInput: tapped.input, tapAngle: tapped.wheelAngle, afterAngle: after.wheelAngle });
      await page.keyboard.down('KeyS');
      await wait(page, 2500);
      await page.keyboard.up('KeyS');
      // the pause menu's Sensitivity, live through the physics lane's setSteering: a 150 ms tap at rest
      const tapAt = async () => {
        await wait(page, 600);
        await page.keyboard.down('KeyA');
        await wait(page, 150);
        const t = (await S(page)).steer;
        await page.keyboard.up('KeyA');
        await wait(page, 900);
        return t;
      };
      const setSensitivity = async (presses, key) => {
        await page.keyboard.press('Escape');
        await wait(page, 300);
        for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowDown');
        for (let i = 0; i < presses; i++) await page.keyboard.press(key);
        const value = (await S(page)).steering.sensitivity;
        await page.keyboard.press('Escape');
        await wait(page, 300);
        return value;
      };
      const at5 = await tapAt();
      const ten = await setSensitivity(5, 'ArrowRight');
      const at10 = await tapAt();
      const one = await setSensitivity(9, 'ArrowLeft');
      const at1 = await tapAt();
      await setSensitivity(4, 'ArrowRight'); // back to 5
      check(
        'sensitivity 1, 5 and 10 from the pause menu turn the wheels less and more for the same tap',
        ten === 10 && one === 1 && at10.wheelAngle > at5.wheelAngle && at5.wheelAngle > at1.wheelAngle,
        { at1: { input: at1.input, angle: at1.wheelAngle }, at5: { input: at5.input, angle: at5.wheelAngle }, at10: { input: at10.input, angle: at10.wheelAngle }, connected: (await S(page)).steering.connected },
      );
      await page.evaluate(() => localStorage.removeItem('game.steering'));
    }

    // ---- views -------------------------------------------------------------------------------
    if (want('views')) {
      await page.keyboard.press('KeyR');
      await wait(page, 400);
      if ((await S(page)).game.mapVisible) await page.keyboard.press('KeyN'); // the map away for clean pictures
      await page.keyboard.down('KeyW');
      await wait(page, 1800);
      await page.keyboard.up('KeyW');
      const names = ['chase', 'cockpit', 'bonnet', 'left', 'right', 'front', 'top', 'roadside'];
      for (const [i, name] of names.entries()) {
        await page.keyboard.press(`Digit${i + 1}`);
        await frames(page, 30);
        const st = await S(page);
        check(`key ${i + 1} selects the ${name} view`, st.view === name, { view: st.view, camera: st.camera });
        await shoot(page, `game-view-${name}`);
      }
      await page.keyboard.press('Digit1');
      await frames(page, 20);
      await page.keyboard.down('KeyB');
      await frames(page, 20);
      let st = await S(page);
      check('holding B looks back', st.lookBack === true, { lookBack: st.lookBack });
      await shoot(page, 'game-view-chase-lookback');
      await page.keyboard.up('KeyB');
      await frames(page, 5);
      st = await S(page);
      check('letting B go looks ahead again', st.lookBack === false, { lookBack: st.lookBack });
      await page.keyboard.press('KeyC');
      await frames(page, 5);
      st = await S(page);
      check('C goes on to the next view (chase to cockpit)', st.view === 'cockpit', { view: st.view });
      await page.keyboard.press('Digit1');
      await page.keyboard.down('KeyS');
      await wait(page, 2000);
      await page.keyboard.up('KeyS');
    }

    // ---- pause -------------------------------------------------------------------------------
    if (want('pause')) {
      await page.keyboard.down('KeyW');
      await wait(page, 1500);
      await page.keyboard.up('KeyW');
      await page.keyboard.press('Escape');
      await wait(page, 400);
      const a = await S(page);
      await wait(page, 1500);
      const b = await S(page);
      check('Esc holds the game: no physics steps, no frames, sound held', a.screen === 'paused' && a.held && b.physicsSteps === a.physicsSteps && b.frames === a.frames && b.sound.paused, {
        screen: a.screen,
        stepsDuringPause: b.physicsSteps - a.physicsSteps,
        framesDuringPause: b.frames - a.frames,
        soundPaused: b.sound.paused,
      });
      await shoot(page, 'game-pause');
      // steering sliders: Down to Sensitivity (row 7), Right twice; Return speed Left once; assist stays off
      for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowLeft');
      const c = await S(page);
      const stored = await page.evaluate(() => localStorage.getItem('game.steering'));
      check('steering sliders change the settings and keep them in the browser', c.steering.sensitivity === 7 && c.steering.returnSpeed === 4 && c.steering.assist === false && stored === JSON.stringify({ sensitivity: 7, returnSpeed: 4, assist: false }), { steering: c.steering, stored });
      await shoot(page, 'game-pause-steering');
      await page.keyboard.press('Escape');
      await wait(page, 600);
      const d = await S(page);
      check('Esc again resumes', d.screen === 'drive' && !d.held && d.physicsSteps > c.physicsSteps, { screen: d.screen, held: d.held });
      // put the defaults back for the rest of the run
      await page.evaluate(() => localStorage.removeItem('game.steering'));
    }

    // ---- autopilot ---------------------------------------------------------------------------
    if (want('autopilot')) {
      await page.keyboard.press('KeyR');
      await wait(page, 500);
      await page.keyboard.press('KeyP');
      await wait(page, 600);
      let st = await S(page);
      const chip = await page.evaluate(() => {
        const tell = [...document.querySelectorAll('.hud2-tell')].find((n) => n.getAttribute('aria-label') === 'Autopilot');
        return { text: tell?.textContent ?? null, on: tell?.getAttribute('data-on') ?? null };
      });
      check('P: autopilot on, the chip reads AUTOPILOT and lights up', st.autopilot === true && chip.text === 'AUTOPILOT' && chip.on === 'true', { autopilot: st.autopilot, chip });
      await wait(page, 4000);
      await shoot(page, 'game-autopilot');
      st = await S(page);
      note('autopilot speed', st.speedKmh);
      await page.keyboard.down('KeyD');
      await wait(page, 60);
      st = await S(page);
      await page.keyboard.up('KeyD');
      check('a steering key hands control back at once', st.autopilot === false, { autopilot: st.autopilot });
      await page.keyboard.press('KeyP');
      await wait(page, 1500);
      await page.keyboard.down('KeyS');
      await wait(page, 60);
      st = await S(page);
      await page.keyboard.up('KeyS');
      check('the brake hands control back at once', st.autopilot === false, { autopilot: st.autopilot });
      await page.keyboard.down('KeyS');
      await wait(page, 2500);
      await page.keyboard.up('KeyS');
    }

    // ---- time trial --------------------------------------------------------------------------
    if (want('trial')) {
      await page.keyboard.press('KeyT');
      await wait(page, 300);
      let st = await S(page);
      check('T starts a time trial: car on the grid, countdown, held', st.game.mode === 'trial' && st.game.phase === 'countdown' && st.game.holdCar, { mode: st.game.mode, phase: st.game.phase, distance: st.road.distance });
      await page.keyboard.down('KeyW'); // held on the grid however hard the pedal is pressed
      await wait(page, 700);
      await page.screenshot({ path: `${shots}/game-trial-countdown.png`, timeout: 120_000 });
      note('screenshot', `${shots}/game-trial-countdown.png`);
      st = await S(page);
      check('the car stays on the grid through the countdown, W held', Math.abs(st.speedKmh) < 1 && st.game.phase === 'countdown', { speedKmh: st.speedKmh, phase: st.game.phase });
      await page.waitForFunction(() => window.__strada.play.game?.phase === 'running', undefined, { timeout: 15_000, polling: 100 });
      await wait(page, 1500);
      st = await S(page);
      await page.keyboard.up('KeyW');
      check('Go: the clock runs and the car launches', st.game.phase === 'running' && st.game.lapTime > 0.5 && st.speedKmh > 10, { lapTime: st.game.lapTime, speedKmh: st.speedKmh });
      await page.keyboard.press('KeyP'); // the autopilot drives on (such a lap is not recorded as a best)
      await wait(page, 3000);
      await shoot(page, 'game-trial-running');
    }
    await page.close();
  }

  // ---- lap summary (a tour joined 200 m before the line, on autopilot) ------------------------
  if (want('summary')) {
    // ?autopilot=1 drives at once (no title); the lap is joined 230 m before the line
    const page = await open({ d: 64 - 230, autopilot: 1 });
    await page.waitForFunction(() => window.__strada.play.game?.summaryOpen === true, undefined, { timeout: 4 * 60_000, polling: 250 });
    const st = await S(page);
    check('crossing the line shows the lap summary and holds the game', st.game.summaryOpen && st.held, { lap: st.game.laps, held: st.held });
    await wait(page, 500);
    await page.screenshot({ path: `${shots}/game-lap-summary.png`, timeout: 120_000 });
    note('screenshot', `${shots}/game-lap-summary.png`);
    const text = await page.evaluate(() => document.querySelector('.gs-summary__panel')?.textContent ?? '');
    note('summary text', text);
    await page.keyboard.press('Enter');
    await wait(page, 500);
    const after = await S(page);
    check('Enter drives on: lap 2 running', !after.game.summaryOpen && !after.held && after.game.lap === 2 && after.game.phase === 'running', { lap: after.game.lap, phase: after.game.phase });
    await page.close();
  }

  // ---- a whole lap on autopilot ---------------------------------------------------------------
  if (want('lap')) {
    const page = await open({ autopilot: 1 });
    const t0 = Date.now();
    let last = 0;
    while (true) {
      await wait(page, 5000);
      const st = await S(page);
      if (Date.now() - last > 30_000) {
        last = Date.now();
        note('lap progress', { offset: Math.round(st.game.offset), lapTime: Math.round(st.game.lapTime), speedKmh: Math.round(st.speedKmh), autopilot: st.autopilot, fps: Math.round(st.fps) });
      }
      if (st.game.summaryOpen) break;
      if (!st.autopilot) await page.keyboard.press('KeyP');
      if (Date.now() - t0 > 14 * 60_000) throw new Error('no lap summary within 14 minutes');
    }
    const st = await S(page);
    const text = await page.evaluate(() => document.querySelector('.gs-summary__panel')?.textContent ?? '');
    check('a whole tour lap on autopilot ends with the summary', st.game.summaryOpen, { realSeconds: (Date.now() - t0) / 1000, text });
    await page.screenshot({ path: `${shots}/game-lap-summary-full.png`, timeout: 120_000 });
    note('screenshot', `${shots}/game-lap-summary-full.png`);
    await page.close();
  }
  check('no console errors', errors.length === 0, errors.slice(0, 10));
} finally {
  report.finished = new Date().toISOString();
  writeFileSync(`${out}/report.json`, JSON.stringify(report, null, 1));
  await browser.close();
}
