/**
 * Loading-screen artwork: a mountain road drawn as a double centre line that climbs through a run
 * of hairpins and disappears into the distance. It draws itself as loading progresses, with a
 * small marker travelling along it. Original line art, generated from the leg list below.
 */
import { svg } from './dom';

/** Straight legs of the climb as [x1, y1, x2, y2] in a 800 × 900 box, bottom to top. */
const LEGS: readonly (readonly [number, number, number, number])[] = [
  [660, 838, 262, 792],
  [256, 716, 640, 668],
  [634, 600, 300, 562],
  [305, 506, 664, 462],
  [660, 410, 380, 380],
  [384, 340, 640, 310],
];

export const ART_WIDTH = 800;
export const ART_HEIGHT = 900;

const r1 = (value: number): number => Math.round(value * 10) / 10;

/** The road as one SVG path: legs joined by hairpins, entering bottom left and leaving top right. */
export function switchbackPath(): string {
  const first = LEGS[0]!;
  const d0 = unit(first[2] - first[0], first[3] - first[1]);
  let d = `M 792 934 C 792 884 ${r1(first[0] - d0[0] * 64)} ${r1(first[1] - d0[1] * 64)} ${first[0]} ${first[1]}`;
  for (let i = 0; i < LEGS.length; i++) {
    const leg = LEGS[i]!;
    d += ` L ${leg[2]} ${leg[3]}`;
    const next = LEGS[i + 1];
    if (next === undefined) continue;
    // hairpin: a cubic leaving along this leg and arriving along the next one
    const out = unit(leg[2] - leg[0], leg[3] - leg[1]);
    const into = unit(next[2] - next[0], next[3] - next[1]);
    const k = (4 / 3) * (Math.hypot(next[0] - leg[2], next[1] - leg[3]) / 2);
    d += ` C ${r1(leg[2] + out[0] * k)} ${r1(leg[3] + out[1] * k)} ${r1(next[0] - into[0] * k)} ${r1(next[1] - into[1] * k)} ${next[0]} ${next[1]}`;
  }
  const last = LEGS[LEGS.length - 1]!;
  const dl = unit(last[2] - last[0], last[3] - last[1]);
  d += ` C ${r1(last[2] + dl[0] * 56)} ${r1(last[3] + dl[1] * 56)} 742 284 748 242 S 700 176 752 128 S 800 70 772 24`;
  return d;
}

function unit(x: number, y: number): [number, number] {
  const length = Math.hypot(x, y) || 1;
  return [x / length, y / length];
}

export interface SwitchbackArt {
  readonly el: SVGSVGElement;
  /** 0..1: how much of the road is drawn */
  setProgress(progress01: number): void;
}

let serial = 0;

export function createSwitchbackArt(doc: Document): SwitchbackArt {
  const id = ++serial;
  const d = switchbackPath();
  const root = svg(doc, 'svg', {
    viewBox: `0 0 ${ART_WIDTH} ${ART_HEIGHT}`,
    preserveAspectRatio: 'xMaxYMid meet',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  root.setAttribute('class', 'hud2-sketch');

  const defs = svg(doc, 'defs');
  // a double line is the road's outline: a wide stroke with a narrower stroke knocked out of it
  const doubleLine = (maskId: string, className: string): SVGPathElement[] => {
    const mask = svg(doc, 'mask', { id: maskId, maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: ART_WIDTH, height: ART_HEIGHT });
    const outer = svg(doc, 'path', { d, class: `hud2-sketch__outer ${className}`, pathLength: 1 });
    const inner = svg(doc, 'path', { d, class: `hud2-sketch__inner ${className}`, pathLength: 1 });
    mask.append(outer, inner);
    defs.appendChild(mask);
    return [outer, inner];
  };
  doubleLine(`hud2-sketch-track-${id}`, 'hud2-sketch__static');
  const drawn = doubleLine(`hud2-sketch-fill-${id}`, 'hud2-sketch__drawn');
  const fade = svg(doc, 'linearGradient', { id: `hud2-sketch-fade-${id}`, gradientUnits: 'userSpaceOnUse', x1: 0, y1: ART_HEIGHT, x2: 0, y2: 0 });
  fade.append(
    svg(doc, 'stop', { offset: 0, 'stop-color': '#f0b450', 'stop-opacity': 0.2 }),
    svg(doc, 'stop', { offset: 0.1, 'stop-color': '#f0b450', 'stop-opacity': 0.9 }),
    svg(doc, 'stop', { offset: 0.62, 'stop-color': '#f0b450', 'stop-opacity': 0.62 }),
    svg(doc, 'stop', { offset: 0.94, 'stop-color': '#f0b450', 'stop-opacity': 0 }),
  );
  const ghost = svg(doc, 'linearGradient', { id: `hud2-sketch-ghost-${id}`, gradientUnits: 'userSpaceOnUse', x1: 0, y1: ART_HEIGHT, x2: 0, y2: 0 });
  ghost.append(
    svg(doc, 'stop', { offset: 0, 'stop-color': '#ffffff', 'stop-opacity': 0.03 }),
    svg(doc, 'stop', { offset: 0.12, 'stop-color': '#ffffff', 'stop-opacity': 0.11 }),
    svg(doc, 'stop', { offset: 0.94, 'stop-color': '#ffffff', 'stop-opacity': 0 }),
  );
  defs.append(fade, ghost);
  root.appendChild(defs);

  root.append(
    svg(doc, 'rect', { x: 0, y: 0, width: ART_WIDTH, height: ART_HEIGHT, fill: `url(#hud2-sketch-ghost-${id})`, mask: `url(#hud2-sketch-track-${id})` }),
    svg(doc, 'rect', { x: 0, y: 0, width: ART_WIDTH, height: ART_HEIGHT, fill: `url(#hud2-sketch-fade-${id})`, mask: `url(#hud2-sketch-fill-${id})` }),
  );

  // the marker: the same dart that marks the car on the route card
  const marker = svg(doc, 'g', { class: 'hud2-sketch__marker' });
  marker.appendChild(svg(doc, 'path', { d: 'M 11 0 L -7 6.6 L -3.4 0 L -7 -6.6 Z' }));
  root.appendChild(marker);

  // measuring path (never painted)
  const probe = svg(doc, 'path', { d, fill: 'none', stroke: 'none' });
  root.appendChild(probe);
  let total = 0;
  let last = -1;

  return {
    el: root,
    setProgress(progress01: number): void {
      const p = Math.min(1, Math.max(0, progress01));
      const step = Math.round(p * 400);
      if (step === last) return;
      last = step;
      const dash = `${(step / 400).toFixed(4)} 2`;
      for (const path of drawn) path.style.strokeDasharray = dash;
      try {
        if (total === 0) total = probe.getTotalLength();
        const at = probe.getPointAtLength(total * (step / 400));
        const ahead = probe.getPointAtLength(Math.min(total, total * (step / 400) + 2));
        const angle = (Math.atan2(ahead.y - at.y, ahead.x - at.x) * 180) / Math.PI;
        marker.style.transform = `translate(${at.x.toFixed(1)}px, ${at.y.toFixed(1)}px) rotate(${angle.toFixed(1)}deg)`;
        marker.style.opacity = p > 0.985 || p < 0.002 ? '0' : '1';
      } catch {
        marker.style.opacity = '0';
      }
    },
  };
}
