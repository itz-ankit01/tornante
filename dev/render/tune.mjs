#!/usr/bin/env node
/**
 * Look development on the live game: boots the lake once (the car capture's helpers), then for
 * each variant sets the grade, the visible dome, the haze colour and the sun through the render
 * context's diagnostics and photographs a few views. Nothing is rebuilt between variants, so a
 * dozen looks take a minute instead of a dozen boots.
 *
 *   node dev/render/tune.mjs --mood day --tier medium --port 5202 --out test-results/render/tune-day \
 *     --variants '[{"name":"base"},{"name":"cool","warmth":-0.1,"saturation":0.85}]'
 *   node dev/render/tune.mjs ... --variants-file work/render/tune/day.json
 *
 * A variant's fields (all optional; omitted = what the game booted with):
 *   ev            SceneData.grade.exposure, stops
 *   curveExposure GradeLook.curveExposure
 *   contrast      SceneData.grade.contrast × GradeLook.contrast (the product)
 *   saturation, punch, vibrance, vignette
 *   warmth        SceneData.grade.warmth; sets the white balance to warmth alone (no automatic part)
 *   domeStops     SceneData.skyDome.exposure + GradeLook.domeStops
 *   fogColor      '#rrggbb', the haze colour (SceneData.fog.color)
 *   fogDensity    SceneData.fog.density (the route lane's number; for trying values only)
 *   sunLux, sunColor   SceneData.sun.illuminance (against DOME_SKY_LUX) and colour
 *   cabin         { exposure } stops added while the camera is in the cabin (render context's interior look)
 *   env           the sky's light on the land, times what the game booted with (and the haze's ambient part with it)
 *   beams         the dipped beams' strength (1 = the default lamp output)
 *   rain          0 … 1, how hard it rains (a mood with rain only)
 *
 * Views: chase (the game's chase camera), top34 (a free camera above and behind on the hill side),
 * cockpit (the game's cockpit camera), vista (a free camera across the lake). Writes
 * <out>/<variant>-<view>.png and <out>/stats.json (mean luma and the colour of the lower half).
 */
import { chromium } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CHROME_ARGS, imageStats, parseArgs } from '../look/lib.ts';
import { decodePng } from '../look/png.ts';
import { carFrame, inCar, look, openGame, readOptions, startServer, waitFrames } from '../cargame/capture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const log = (...parts) => console.log(`[tune ${new Date().toTimeString().slice(0, 8)}]`, ...parts);

const args = parseArgs(process.argv.slice(2), { values: ['mood', 'tier', 'port', 'out', 'variants', 'variants-file', 'views', 'spot', 'settle', 'renderer'], flags: ['headed'] });
const variants = JSON.parse(args.values['variants-file'] ? readFileSync(path.resolve(ROOT, args.values['variants-file']), 'utf8') : (args.values.variants ?? '[{"name":"base"}]'));
const views = (args.values.views ?? 'chase,top34,cockpit').split(',');
const settle = Number(args.values.settle ?? 40);
const out = path.resolve(ROOT, args.values.out ?? 'test-results/render/tune');
mkdirSync(out, { recursive: true });

// the car capture's options, served from the working tree (no bundle)
const opts = readOptions([
  '--car', 'm4', '--scene', 'lake', '--tier', args.values.tier ?? 'medium', '--port', args.values.port ?? '5202', '--dev', '--no-checks',
  '--tag', `tune-${path.basename(out)}`, '--out', out, ...(args.values.mood ? ['--mood', args.values.mood] : []), ...(args.values.spot ? ['--spot', args.values.spot] : []),
  ...(args.values.renderer ? ['--renderer', args.values.renderer] : []), ...(args.flags.headed ? ['--headed'] : []),
]);

/** Applies a variant in the page. */
function apply(page, variant) {
  return page.evaluate((v) => {
    const render = window.__stradaTest.game.render;
    const d = render.diagnostics;
    const g = d.gradeUniforms;
    const base = (window.__tuneBase ??= {
      exposure: g.exposure.value,
      contrast: g.contrast.value,
      saturation: g.saturation.value,
      punch: g.punch.value,
      vibrance: g.vibrance.value,
      vignette: g.vignette.value,
      balance: g.balance.value.toArray(),
      ambient: d.fog.uniforms.ambient.value.toArray(),
      sunIntensity: d.rig.sun.intensity,
      sunColor: d.rig.sun.color.toArray(),
      domeScale: d.dome?.uniforms.radianceScale.value ?? 0,
      fogDensity: d.fog.uniforms.density.value,
      envIntensity: render.scene.environmentIntensity,
      rain: d.rain?.uniforms.intensity.value ?? 0,
    });
    d.fog.uniforms.density.value = v.fogDensity ?? base.fogDensity;
    const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const hex = (h) => [1, 3, 5].map((i) => srgbToLinear(parseInt(h.slice(i, i + 2), 16) / 255));
    const curve = v.curveExposure ?? null;
    g.exposure.value = v.ev !== undefined || curve !== null ? 2 ** (v.ev ?? 0) * (curve ?? 0.56) : base.exposure;
    g.contrast.value = v.contrast ?? base.contrast;
    g.saturation.value = v.saturation ?? base.saturation;
    g.punch.value = v.punch ?? base.punch;
    g.vibrance.value = v.vibrance ?? base.vibrance;
    g.vignette.value = v.vignette ?? base.vignette;
    if (v.warmth !== undefined) {
      const w = Math.min(1, Math.max(-1, v.warmth));
      const r = 1 + 0.1 * w;
      const gg = 1 + 0.012 * w;
      const b = 1 - 0.16 * w;
      const lum = 0.2126 * r + 0.7152 * gg + 0.0722 * b;
      g.balance.value.set(r / lum, gg / lum, b / lum);
    } else g.balance.value.fromArray(base.balance);
    if (d.dome !== null) {
      if (v.domeStops !== undefined) d.dome.setExposure(v.domeStops);
      else d.dome.uniforms.radianceScale.value = base.domeScale;
    }
    // the haze's ambient part: fog colour × the sky's radiance on an upward card (0.5 in dome scenes)
    if (v.fogColor !== undefined) d.fog.uniforms.ambient.value.fromArray(hex(v.fogColor).map((c) => c * 0.5));
    else d.fog.uniforms.ambient.value.fromArray(base.ambient);
    render.scene.environmentIntensity = base.envIntensity * (v.env ?? 1);
    d.fog.uniforms.ambient.value.multiplyScalar(v.env ?? 1);
    d.rig.setHeadlightStrength(v.beams ?? 1);
    if (d.rain) d.rain.uniforms.intensity.value = v.rain ?? base.rain;
    const sun = d.rig.sun;
    const intensity = v.sunLux !== undefined ? (v.sunLux / 10000) * Math.PI * 0.5 : base.sunIntensity;
    const color = v.sunColor !== undefined ? hex(v.sunColor) : base.sunColor;
    sun.intensity = intensity;
    sun.color.fromArray(color);
    d.rig.sunUniforms.radiance.value.fromArray(color).multiplyScalar(intensity);
    if (typeof render.setInteriorLook === 'function' && v.cabin !== undefined) render.setInteriorLook(v.cabin);
    return true;
  }, variant);
}

const VIEWS = {
  async chase(page) {
    await look(page, 'setFreeCamera', null);
    await look(page, 'setCameraMode', 'tpv');
  },
  async cockpit(page) {
    await look(page, 'setFreeCamera', null);
    await look(page, 'setCameraMode', 'fpv');
  },
  async top34(page, frame) {
    const L = frame.spec.lengthM;
    await look(page, 'setFreeCamera', { position: inCar(frame, -(L * 0.5 + L * 0.8), 2.8, -L * 0.5), target: inCar(frame, L * 0.36, 0.55, 0.1), fovDeg: 42, near: 0.1, focus: frame.position });
  },
  async vista(page, frame) {
    await look(page, 'setFreeCamera', { position: inCar(frame, -2, 1.6, -1.5), target: inCar(frame, 60, 4, 140), fovDeg: 55, near: 0.1, focus: frame.position });
  },
};

const server = await startServer(opts);
process.on('exit', () => server.kill('SIGKILL')); // never leave the server behind
const browser = await chromium.launch({ channel: 'chrome', headless: !args.flags.headed, args: [...CHROME_ARGS] });
const stats = {};
try {
  const game = await openGame(browser, server, opts);
  const page = game.page;
  await look(page, 'placeCar', opts.spot);
  await look(page, 'setSimulationPaused', true);
  await waitFrames(page, 60);
  const frame = await carFrame(page);
  for (const variant of variants) {
    await apply(page, variant);
    for (const view of views) {
      await VIEWS[view](page, frame);
      await waitFrames(page, settle);
      const file = path.join(out, `${variant.name}-${view}.png`);
      const png = await page.screenshot({ path: file });
      const decoded = decodePng(png);
      const s = imageStats(decoded.data ?? decoded.pixels ?? decoded.rgba, decoded.width, decoded.height);
      stats[`${variant.name}-${view}`] = s;
      log(`${variant.name}-${view}.png mean ${s.mean.toFixed(1)} rgb ${s.rgb.map((c) => Math.round(c)).join(',')} saturation ${s.saturation.toFixed(2)}`);
    }
  }
  if (game.consoleLog.errors.length > 0) log(`console errors: ${game.consoleLog.errors.slice(0, 5).join(' | ')}`);
  await game.context.close();
} finally {
  await browser.close().catch(() => undefined);
  await server.stop();
  writeFileSync(path.join(out, 'stats.json'), `${JSON.stringify(stats, null, 2)}\n`);
}
log(`wrote ${path.relative(ROOT, out)}`);
process.exit(0);
