/**
 * Turns a metrics.json document (written by capture.mjs) into the summary.md that sits beside it:
 * the same numbers as tables, for people and agents who do not want to read JSON.
 *
 * Pure and tolerant: every field may be missing (a partial run, an older file), in which case the
 * cell shows a dash. Erasable TypeScript only (Node runs this file by type stripping), no imports.
 */

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

const DASH = '–';

/** `12.3`, or a dash for a missing value */
export function fixed(value: unknown, digits = 1): string {
  const n = num(value);
  return n === null ? DASH : n.toFixed(digits);
}

/** `15.42 M` */
export function millions(value: unknown): string {
  const n = num(value);
  return n === null ? DASH : `${(n / 1e6).toFixed(2)} M`;
}

/** `651 MB` */
function megabytes(value: unknown): string {
  const n = num(value);
  return n === null ? DASH : `${Math.round(n / 2 ** 20)} MB`;
}

function whole(value: unknown): string {
  const n = num(value);
  return n === null ? DASH : String(Math.round(n));
}

/** `50.0 / 50.1` from a { p50, p95 } summary */
function p50p95(summary: unknown, digits = 1): string {
  const s = obj(summary);
  return num(s.p50) === null ? DASH : `${fixed(s.p50, digits)} / ${fixed(s.p95, digits)}`;
}

function table(header: string[], rows: string[][]): string {
  if (rows.length === 0) return '';
  const line = (cells: string[]): string => `| ${cells.join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

const TIER_ORDER = ['low', 'medium', 'high', 'ultra'];

function tierNames(doc: Json): string[] {
  const names = Object.keys(obj(doc.tiers));
  return names.sort((a, b) => TIER_ORDER.indexOf(a) - TIER_ORDER.indexOf(b));
}

export function renderSummary(document: unknown): string {
  const doc = obj(document);
  const tiers = obj(doc.tiers);
  const names = tierNames(doc);
  const runs = list(doc.runs).map(obj);
  const last = runs.length > 0 ? obj(runs[runs.length - 1]) : {};
  const machine = obj(last.machine);
  const backend = text(doc.backend) === 'webgl2' ? 'WebGL2' : 'WebGPU';
  const out: string[] = [];

  out.push(`# Look round \`${text(doc.tag) ?? 'untagged'}\` (${backend})`);
  out.push('');
  out.push('Written by `dev/look/capture.mjs` from `' + (backend === 'WebGL2' ? 'metrics-webgl2.json' : 'metrics.json') + '` in this folder; do not edit by hand. How to read it: `dev/look/README.md`.');
  out.push('');
  const facts = [
    text(doc.updated) === null ? null : `updated ${text(doc.updated)}`,
    text(last.browser),
    text(machine.cpu) === null ? null : `${text(machine.cpu)}, ${whole(machine.cores)} cores, ${whole(machine.memoryGB)} GB`,
    text(last.source) === null ? null : `built from ${text(last.source)}`,
  ].filter((part): part is string => part !== null);
  if (facts.length > 0) out.push(facts.join(' · '));
  out.push('');

  // --- speed ---------------------------------------------------------------------------------
  out.push(`## Speed${text(last.metricsViewport) === null ? '' : ` (${text(last.metricsViewport)})`}`);
  out.push('');
  const speedRows: string[][] = [];
  for (const name of names) {
    const tier = obj(tiers[name]);
    const live = obj(tier.live);
    const burst = obj(tier.burst);
    if (Object.keys(live).length === 0 && Object.keys(burst).length === 0) continue;
    const full = obj(burst.scale1);
    const floor = obj(burst.floor);
    speedRows.push([
      `**${name}**`,
      fixed(live.fps),
      p50p95(live.frameMs),
      p50p95(live.gpuMs),
      fixed(obj(live.renderScale).p50, 2),
      num(full.msPerFrame) === null ? DASH : `${fixed(full.msPerFrame)} (${text(full.buffer) ?? '?'})`,
      num(floor.msPerFrame) === null ? DASH : `${fixed(floor.msPerFrame)} at ${fixed(burst.floorScale, 2)} (${text(floor.buffer) ?? '?'})`,
      `${fixed(list(live.loadAverage)[0])} / ${fixed(list(burst.loadAverage)[0])}`,
    ]);
  }
  if (speedRows.length > 0) {
    out.push(table(['Tier', 'fps', 'Frame ms p50 / p95', 'GPU ms p50 / p95', 'Render scale p50', 'Burst ms at 1.0', 'Burst ms at the floor', 'Load (live / burst)'], speedRows));
    out.push('');
    out.push('Live columns: 10 s of the autopilot in the chase camera with the dynamic render scale on (frames are vsync-paced, so frame ms sits on 16.7, 33.3, 50 …). Burst: frames rendered back to back at a locked render scale in a still view, then a wait for the GPU; throughput, independent of vsync. Load is the 1-minute load average when each was taken: the machine is shared, so compare counters and bursts before frame rates.');
  } else {
    out.push('No measurements in this folder (captures only).');
  }
  out.push('');
  const auto = obj(doc.auto);
  if (text(auto.tier) !== null) {
    out.push(
      `Automatic choice on a first visit: **${text(auto.tier)}** (world built at ${text(auto.worldTier) ?? '?'}), then ${fixed(auto.fps)} fps at render scale ${fixed(obj(auto.renderScale).p50, 2)}; load ${fixed(list(auto.loadAverage)[0])}.`,
    );
    out.push('');
  }

  // --- counters ------------------------------------------------------------------------------
  const counterRows: string[][] = [];
  let counterView: string | null = null;
  for (const name of names) {
    const c = obj(obj(tiers[name]).counters);
    if (num(c.drawCalls) === null) continue;
    counterView ??= text(c.view);
    const memory = obj(c.memory);
    counterRows.push([`**${name}**`, whole(c.drawCalls), millions(c.triangles), whole(c.renderCalls), `${whole(memory.textures)} (${megabytes(memory.texturesSize)})`, `${whole(memory.geometries)} (${megabytes((num(memory.attributesSize) ?? 0) + (num(memory.indexAttributesSize) ?? 0))})`, whole(memory.programs)]);
  }
  if (counterRows.length > 0) {
    out.push(`## Counters, all passes of one frame${counterView === null ? '' : ` (${counterView})`}`);
    out.push('');
    out.push(table(['Tier', 'Draw calls', 'Triangles', 'Render calls', 'Textures', 'Geometries', 'Programs'], counterRows));
    out.push('');
    for (const name of names) {
      const c = obj(obj(tiers[name]).counters);
      const passes = list(c.passes).map(obj);
      if (passes.length === 0) continue;
      out.push(`### Passes: ${name}`);
      out.push('');
      out.push(
        table(
          ['Pass', 'Draw calls', 'Triangles', 'Target'],
          passes.map((p) => [`\`${text(p.label) ?? '?'}\`${(num(p.calls) ?? 1) > 1 ? ` × ${whole(p.calls)}` : ''}`, whole(p.drawCalls), millions(p.triangles), `${whole(p.width)}x${whole(p.height)}`]),
        ),
      );
      out.push('');
    }
    out.push('`scene:output+velocity` is the normal and velocity prepass, `scene:output` the lit scene pass, `shadow:cascadeN` a sun shadow cascade, `shadow:ShaftShadowLight` the sun-shaft shadow map and `post` the full-screen quads of the post chain.');
    out.push('');
  }

  // --- world ---------------------------------------------------------------------------------
  const worldRows: string[][] = [];
  for (const name of names) {
    const world = obj(obj(tiers[name]).world);
    const forest = obj(world.forest);
    if (Object.keys(world).length === 0) continue;
    const drawn = obj(forest.drawn);
    worldRows.push([`**${name}**`, whole(world.trees), `${whole(drawn.lod0)} / ${whole(drawn.lod1)} / ${whole(drawn.impostor)}`, millions(forest.triangles), whole(world.leafCards), whole(world.ferns), whole(world.grass)]);
  }
  if (worldRows.length > 0) {
    out.push('## World (as the world lane reports it)');
    out.push('');
    out.push(table(['Tier', 'Trees', 'Drawn LOD0 / LOD1 / impostor', 'Forest triangles, main pass', 'Leaf cards', 'Ferns', 'Grass'], worldRows));
    out.push('');
  }

  // --- boot ----------------------------------------------------------------------------------
  const bootRows: string[][] = [];
  for (const name of names) {
    const boot = obj(obj(tiers[name]).boot);
    const stages = obj(boot.stages);
    if (num(boot.wallMs) === null) continue;
    bootRows.push([`**${name}**`, whole(boot.wallMs), whole(stages.total), whole(stages.renderer), whole(stages.world), whole(stages.car), whole(stages.compile), whole(boot.pageLoad)]);
  }
  if (num(obj(auto.boot).wallMs) !== null) {
    const boot = obj(auto.boot);
    const stages = obj(boot.stages);
    bootRows.push(['automatic', whole(boot.wallMs), whole(stages.total), whole(stages.renderer), whole(stages.world), whole(stages.car), whole(stages.compile), whole(boot.pageLoad)]);
  }
  if (bootRows.length > 0) {
    out.push('## Boot time (ms)');
    out.push('');
    out.push(table(['Tier', 'Navigation to ready', 'Game total', 'Renderer', 'World', 'Car', 'Compile', 'Page load no.'], bootRows));
    out.push('');
    out.push('"Page load no." is the order of the page loads in the browser session: the first one compiles its pipelines with nothing cached in the GPU process. The automatic row includes the warm-up benchmark and the rebuild at the chosen tier.');
    out.push('');
  }

  // --- captures ------------------------------------------------------------------------------
  const viewNames: string[] = [];
  for (const name of names) for (const view of Object.keys(obj(obj(tiers[name]).views))) if (!viewNames.includes(view)) viewNames.push(view);
  if (viewNames.length > 0) {
    const withViews = names.filter((name) => Object.keys(obj(obj(tiers[name]).views)).length > 0);
    out.push('## Captures');
    out.push('');
    const captures = obj(last.captures);
    out.push(`Device pixel ratio ${fixed(captures.devicePixelRatio, 0)}, render scale ${num(captures.renderScale) === null ? (text(captures.renderScale) ?? '?') : `locked at ${fixed(captures.renderScale, 2)}`}, ${whole(captures.settleFrames)} frames of settling before each still. Each cell: file, draw calls, triangles (all passes), mean luma 0–255 (top third).`);
    out.push('');
    out.push(
      table(
        ['View', ...withViews],
        viewNames.map((view) => [
          view,
          ...withViews.map((name) => {
            const v = obj(obj(obj(tiers[name]).views)[view]);
            if (text(v.file) === null) return DASH;
            const image = obj(v.image);
            const key = num(image.mean) === null ? '' : ` · luma ${whole(image.mean)} (${whole(list(image.thirds)[0])})`;
            return `\`${text(v.file)}\` · ${whole(v.drawCalls)} · ${millions(v.triangles)}${key}`;
          }),
        ]),
      ),
    );
    out.push('');
    const problems: string[] = [];
    for (const name of names) {
      for (const view of viewNames) {
        for (const problem of list(obj(obj(obj(tiers[name]).views)[view]).problems)) problems.push(`- \`${name}-${view}\`: ${String(problem)}`);
      }
    }
    out.push(problems.length === 0 ? 'The harness flagged no capture (black, white or flat frame, wrong size, car out of frame, wrong render scale).' : ['Flagged by the harness:', ...problems].join('\n'));
    out.push('');
  }

  // --- console and failures --------------------------------------------------------------------
  const notes: string[] = [];
  for (const name of names) {
    const tier = obj(tiers[name]);
    for (const [where, key] of [['metrics', 'console'], ['captures', 'captureConsole']] as const) {
      const errors = list(obj(tier[key]).errors);
      if (errors.length > 0) notes.push(`- ${name} (${where}): ${errors.length} console error(s), first: ${String(errors[0]).slice(0, 200)}`);
    }
  }
  for (const failure of list(last.failures)) notes.push(`- failed: ${String(failure).slice(0, 300)}`);
  if (notes.length > 0) {
    out.push('## Errors');
    out.push('');
    out.push(notes.join('\n'));
    out.push('');
  }

  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}
