// Plan-view corner of the collision body against the unit tests' own impact cases
// (car.vehicle.test.ts: the glancing corner post at 60 km/h, the wall and rail-beam scrapes at
// 50 and 100 km/h), for the coupe, the hypercar and the M4.   dev/car/lab/run.sh cornerpick
import { beforeAll, it } from 'vitest';
import type { ColliderTuning } from '../../../src/car/setup';
import { init } from './rig';
import { CARS, deg, longBox, postHit, scrape, shaped } from './scrape';

beforeAll(init);

it('cornerpick', () => {
  const variants: [string, Partial<ColliderTuning>][] = [
    ['0.34/3 (as found)', { cornerRadius: 0.34, cornerShare: 0.38, cornerSegments: 3 }],
    ['0.5/4', { cornerRadius: 0.5, cornerShare: 0.55, cornerSegments: 4 }],
    ['0.55/5', { cornerRadius: 0.55, cornerShare: 0.6, cornerSegments: 5 }],
    ['0.6/4', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 4 }],
    ['0.6/5', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 5 }],
    ['0.6/7', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 7 }],
    ['0.7/6', { cornerRadius: 0.7, cornerShare: 0.75, cornerSegments: 6 }],
    ['0.6/5 skin 5 mm', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 5, skin: 0.005 }],
    ['0.6/5 skin 10 mm', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 5, skin: 0.01 }],
    ['0.6/5 bow 2 cm', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 5, tuck: 0.02, sideSegments: 4 }],
    ['0.6/7 skin 5 mm', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 7, skin: 0.005 }],
    ['0.6/7 bow 2 cm', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 7, tuck: 0.02, sideSegments: 4 }],
    ['0.6/5 round 1 cm', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 5, skin: 0, radius: 0.01 }],
    ['0.6/5 round 2 cm', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 5, skin: 0, radius: 0.02 }],
    ['0.6/5 round 3 cm', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 5, skin: 0, radius: 0.03 }],
  ];
  const only = (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process?.env?.CP;
  if (only) variants.splice(0, variants.length, ...variants.filter(([n]) => only.split('|').some((o) => n.includes(o))));
  const rows: string[] = [];
  for (const [name, tuning] of variants) {
    let fails = 0;
    const notes: string[] = [];
    let worstTilt = 0;
    let worstHeading = 0;
    for (const [carName, make] of CARS) {
      const spec = make();
      const g = postHit(spec, 60, spec.widthM / 2 - 0.1, 0.2, shaped(tuning));
      if (!(g.ratio < 0.95 && g.ratio > 0.06 && g.nz < -0.2 && g.nx < -0.2 && g.upY > 0.98)) { fails++; notes.push(`${carName} post ${g.ratio.toFixed(2)}`); }
      for (const [bottom, height, thick] of [[0, 1, 0.5], [0.45, 0.3, 0.1]] as const) {
        for (const speed of [50, 100]) {
          const r = scrape(spec, speed, longBox(bottom, height, thick), { collider: shaped(tuning) });
          worstTilt = Math.max(worstTilt, deg(r.tilt));
          worstHeading = Math.max(worstHeading, Math.abs(deg(r.heading)));
          const first = r.events[0];
          const ok = first !== undefined && first.localNormal.z < -0.5 && first.pan > 0.3 && first.speedChange < 0.5 * (speed / 3.6) && r.rise < 0.1 && deg(r.tilt) < 6 && Math.abs(deg(r.heading)) < 12 && Math.abs(r.yawRate) < 0.3 && r.wheels === 4 && r.endSpeed * 3.6 > 0.5 * speed;
          if (!ok) { fails++; notes.push(`${carName} ${height} m ${speed}: tilt ${deg(r.tilt).toFixed(1)} heading ${deg(r.heading).toFixed(1)} yaw ${r.yawRate.toFixed(2)} end ${(r.endSpeed * 3.6).toFixed(0)}`); }
        }
      }
    }
    rows.push(`${name.padEnd(18)} unit-test cases failed ${fails} of 15; worst tilt ${worstTilt.toFixed(1)}°, worst end heading ${worstHeading.toFixed(1)}°${notes.length ? ` | ${notes.join('; ')}` : ''}`);
  }
  console.log(rows.join('\n'));
});
