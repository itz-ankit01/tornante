#!/usr/bin/env node
// Captures of the road and its edges in the integrated game (lake route), for the verge lane:
// the chase camera at speed, the bonnet camera, a low shot along the verge and a close look at the
// asphalt, in each mood asked for. Traffic is off (the road is what is being judged).
//
//   node dev/dressing/verge-shots.mjs --port 5211 --out test-results/verge/before [--moods day,dusk]
//        [--tier medium] [--shots chase-drive:520,bonnet:640,low:640:1,surface:640] [--plan]
//
// A shot is `<kind>:<road distance>[:<side, -1 left / 1 right>]`. Kinds:
//   chase-drive  the autopilot at --kmh from 160 m before the spot; taken in motion at the spot
//   chase        the chase camera, car at rest at the spot
//   bonnet       the bonnet camera, car at rest at the spot
//   low          a camera 0.45 m above the verge just off the paved edge, looking along the road
//   surface      a camera 1.25 m above the lane, looking down at the asphalt 2.5 m ahead
//   mid          a camera 1.6 m above the lane, looking 25 m ahead (the road from 2 to 60 m)
//   top          13 m above the centre line, looking steeply down 9 m ahead (repairs, seals, covers)
// --repeat N takes N screenshots of each still view, 4 frames apart (dev/dressing/flicker.py reads them).
// --plan writes the kit's plan (kerbs, rails, signs, drains, delineators) to plan.json.
// Starts its own dev server (dev/look/vite.dev.config.ts: no hot reload) and stops it again.
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CHROME_ARGS } from '../look/lib.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; };
const port = Number(arg('port', '0'));
if (!(port > 1024) || port === 4173) throw new Error('--port <your port> is required (never 4173)');
const out = path.resolve(ROOT, arg('out', 'test-results/verge/shots'));
const tier = arg('tier', 'medium');
const moods = arg('moods', 'day,dusk').split(',');
const kmh = Number(arg('kmh', '75'));
const extra = arg('query', '');
const [W, H] = arg('size', '1600x900').split('x').map(Number);
const shots = arg('shots', 'chase-drive:520,bonnet:640,low:640:1,surface:640').split(',').map((s) => {
  const [kind, d, side] = s.split(':');
  return { kind, d: Number(d), side: side === undefined ? 1 : Number(side), name: `${kind}-${d}${side !== undefined ? (Number(side) < 0 ? 'L' : 'R') : ''}` };
});
const wantPlan = process.argv.includes('--plan');
/** still views only: this many screenshots, 4 frames apart (flicker shows as change between them) */
const repeat = Math.max(1, Number(arg('repeat', '1')));
/** still views: also count what the kit's gravel bucket (shoulders, verge strips, aprons) adds to the frame */
const counters = process.argv.includes('--counters');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

mkdirSync(out, { recursive: true });
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--config', 'dev/look/vite.dev.config.ts', '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--logLevel', 'warn', '--bypass-lock'], { cwd: ROOT, stdio: 'ignore' });
let browser = null;
const stop = async () => { await browser?.close().catch(() => undefined); server.kill('SIGTERM'); };
process.on('SIGINT', () => void stop().finally(() => process.exit(130)));
process.on('SIGTERM', () => void stop().finally(() => process.exit(143)));
const record = { started: new Date().toISOString(), tier, size: [W, H], load: loadavg().map((v) => +v.toFixed(2)), shots: [] };
try {
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    const ok = await fetch(`${base}/index.html`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok).catch(() => false);
    if (ok) break;
    if (i > 300) throw new Error('the dev server did not start');
    await sleep(200);
  }
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: [...CHROME_ARGS] });
  for (const mood of moods) {
    const page = await browser.newPage({ viewport: { width: W, height: H } });
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
    page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
    const t0 = Date.now();
    await page.goto(`${base}/index.html?scene=lake&mood=${mood}&tier=${tier}&hud=0&traffic=0${extra ? `&${extra}` : ''}`, { waitUntil: 'domcontentloaded' });
    try {
      await page.waitForFunction(() => window.__strada?.ready === true || (window.__strada?.error ?? null) !== null, undefined, { timeout: Number(arg('boot-timeout', '600000')), polling: 250 });
    } catch (error) {
      const state = await page.evaluate(() => ({ ready: window.__strada?.ready, error: window.__strada?.error, frames: window.__strada?.frames, backend: window.__strada?.backend, boot: window.__strada?.bootMs })).catch(() => null);
      console.log(`${mood}: did not boot: ${JSON.stringify(state)}\n  console errors:\n    ${errors.slice(0, 12).join('\n    ')}`);
      throw error;
    }
    const failed = await page.evaluate(() => window.__strada.error);
    if (failed) throw new Error(`the game failed to start (${mood}): ${failed}`);
    console.log(`${mood}: ready in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    const g = { call: (method, ...args) => page.evaluate(([m, a]) => window.__stradaTest.look[m](...a), [method, args]) };
    const frames = async (n) => { const start = await page.evaluate(() => window.__strada.frames); await page.waitForFunction((t) => window.__strada.frames >= t, start + n, { timeout: 240_000, polling: 100 }); };
    await page.evaluate(() => { const s = document.createElement('style'); s.textContent = 'body * { visibility: hidden !important; } canvas { visibility: visible !important; }'; document.head.appendChild(s); });
    await g.call('lockRenderScale', 1).catch(() => undefined);
    await g.call('streamingDone').catch(() => undefined);
    await frames(30);
    if (wantPlan && mood === moods[0]) {
      const plan = await page.evaluate(() => {
        const p = window.__stradaTest.game.world.dressing?.plan;
        if (!p) return null;
        const runs = (list) => list.map((r) => ({ side: r.side, from: Math.round(r.from), to: Math.round(r.to), offset: r.offset, kind: r.kind, channel: r.channel, width: r.width }));
        return {
          length: p.length, halfWidth: p.halfWidth,
          kerbs: runs(p.kerbs), guardrails: runs(p.guardrails), shoulders: runs(p.shoulders), rockFaces: runs(p.rockFaces), walls: runs(p.walls),
          drains: p.drains.map((d) => ({ side: d.side, d: Math.round(d.distance) })),
          signs: p.signs.map((s) => ({ side: s.side, d: Math.round(s.distance), plates: s.plates.map((q) => q.kind ?? q.type ?? JSON.stringify(q).slice(0, 40)) })),
          delineators: p.delineators.length,
          leafDrifts: p.clutter.leafDrifts.length, grassTufts: p.clutter.grassTufts.length, branches: p.clutter.branches.length,
        };
      });
      writeFileSync(path.join(out, 'plan.json'), `${JSON.stringify(plan, null, 1)}\n`);
      console.log(`  plan: ${plan ? `${plan.kerbs.length} kerb runs, ${plan.guardrails.length} rails, ${plan.signs.length} signs, ${plan.drains.length} drains` : 'none'}`);
    }
    for (const s of shots) {
      await g.call('setSimulationPaused', false);
      await page.evaluate(() => { const a = window.__stradaTest.game.autopilot; a.engaged = false; });
      await g.call('setFreeCamera', null);
      await page.evaluate(() => window.__stradaTest.game.cameras.setView('chase'));
      let note = '';
      if (s.kind === 'chase-drive') {
        await g.call('placeCar', s.d - 160, null);
        await frames(5);
        await page.evaluate((v) => { const a = window.__stradaTest.game.autopilot; try { a.cruiseSpeed = v / 3.6; } catch { /* read-only */ } }, kmh);
        for (let i = 0; i < 100 && (await g.call('setAutopilot', true)) !== true; i++) await sleep(100);
        const reached = await page.waitForFunction((at) => { const r = window.__strada.road; return r && r.distance >= at ? { d: r.distance, kmh: window.__strada.speedKmh } : false; }, s.d, { timeout: 240_000, polling: 16 }).then((h) => h.jsonValue()).catch(() => null);
        note = reached ? `${reached.kmh.toFixed(0)} km/h at ${reached.d.toFixed(0)} m` : 'did not reach the spot';
      } else {
        // the free cameras stand where the car would: it waits 30 m further on
        await g.call('placeCar', s.kind === 'chase' || s.kind === 'bonnet' ? s.d : s.d + 30, null);
        if (s.kind === 'chase') { /* chase */ }
        else if (s.kind === 'bonnet') await page.evaluate(() => window.__stradaTest.game.cameras.setView('bonnet'));
        else {
          const pose = await page.evaluate(([kind, d, side]) => {
            const look = window.__stradaTest.look;
            const hw = look.roadPoint(d, 0).halfWidth;
            if (kind === 'low') {
              const a = look.roadPoint(d, side * (hw + 0.35)), b = look.roadPoint(d + 16, side * (hw - 0.9));
              return { position: { x: a.position.x, y: Math.max(a.groundY, a.position.y) + 0.45, z: a.position.z }, target: { x: b.position.x, y: b.position.y + 0.15, z: b.position.z }, fovDeg: 55 };
            }
            if (kind === 'surface') {
              const a = look.roadPoint(d, side * 1.6), b = look.roadPoint(d + 2.5, side * 1.9);
              return { position: { x: a.position.x, y: a.position.y + 1.25, z: a.position.z }, target: b.position, fovDeg: 60 };
            }
            if (kind === 'top') {
              const a = look.roadPoint(d, 0), b = look.roadPoint(d + 9, 0);
              return { position: { x: a.position.x, y: a.position.y + 13, z: a.position.z }, target: b.position, fovDeg: 60 };
            }
            if (kind === 'mid') {
              const a = look.roadPoint(d, side * 1.2), b = look.roadPoint(d + 25, side * 1.6);
              return { position: { x: a.position.x, y: a.position.y + 1.6, z: a.position.z }, target: b.position, fovDeg: 60 };
            }
            return null;
          }, [s.kind, s.d, s.side]);
          if (pose === null) { console.log(`  ${s.name}: unknown kind`); continue; }
          await g.call('setFreeCamera', pose);
        }
        await g.call('setSimulationPaused', true);
        await frames(45);
      }
      const file = `${mood}-${s.name}.png`;
      try {
        await page.screenshot({ path: path.join(out, file), timeout: 120_000 });
        if (s.kind !== 'chase-drive') {
          for (let k = 1; k < repeat; k++) {
            await frames(4);
            await page.screenshot({ path: path.join(out, file.replace(/\.png$/, `-r${k}.png`)), timeout: 120_000 });
          }
        }
      } catch (error) {
        console.log(`  ${s.name}: screenshot failed (${String(error).slice(0, 120)})`);
        record.shots.push({ mood, view: s.name, file: null, failed: String(error).slice(0, 300) });
        continue;
      }
      const st = await g.call('frameStats').catch(() => null);
      const shot = { mood, view: s.name, file, note, drawCalls: st?.drawCalls ?? null, triangles: st?.triangles ?? null };
      if (counters && s.kind !== 'chase-drive') {
        const setGravel = (on) => page.evaluate((show) => {
          const kit = window.__stradaTest.game.world.dressing;
          let meshes = 0, triangles = 0;
          kit.root.traverse((o) => {
            if (!o.isMesh || !o.name.endsWith('/gravel')) return;
            if (show === null) { if (o.visible && o.parent.visible) { meshes++; triangles += (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) / 3; } return; }
            // (the material, not the mesh: the kit's level-of-detail update sets mesh.visible every frame)
            o.material.visible = show;
          });
          return { meshes, triangles };
        }, on);
        const shown = await setGravel(null);
        await setGravel(false);
        await frames(3);
        const without = await g.call('frameStats').catch(() => null);
        await setGravel(true);
        await frames(3);
        const withIt = await g.call('frameStats').catch(() => null);
        shot.gravel = { meshes: shown.meshes, triangles: shown.triangles, drawsWith: withIt?.drawCalls ?? null, drawsWithout: without?.drawCalls ?? null, trianglesWith: withIt?.triangles ?? null, trianglesWithout: without?.triangles ?? null };
        console.log(`    gravel bucket: ${shown.meshes} meshes, ${shown.triangles} triangles; frame ${without?.drawCalls} → ${withIt?.drawCalls} draws, ${without?.triangles} → ${withIt?.triangles} triangles`);
      }
      record.shots.push(shot);
      console.log(`  ${s.name}: ${note} ${shot.drawCalls} draws, ${shot.triangles === null ? '?' : (shot.triangles / 1e6).toFixed(2)} M tri`);
    }
    if (errors.length > 0) console.log(`  console errors (${mood}):\n    ${errors.slice(0, 8).join('\n    ')}`);
    record[`errors-${mood}`] = errors.slice(0, 20);
    await page.close();
  }
} finally {
  record.ended = new Date().toISOString();
  writeFileSync(path.join(out, 'shots.json'), `${JSON.stringify(record, null, 2)}\n`);
  await stop();
}
