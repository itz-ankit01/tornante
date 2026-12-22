// A shallow-angle meeting with a barrier on the right, as when the car brushes a wall or a guard
// rail. Answers "does a brush against the rail turn the car aside, or catch it and spin it?".
//   dev/car/lab/run.sh scrape.lab                   summary of every car on every barrier
//   SCRAPE_SHAPES=1 dev/car/lab/run.sh scrape.lab   compares collision-body shapes on the M4 (=all: every car)
// One traced run: see scrape1.lab.ts.
import { beforeAll, it } from 'vitest';
import type { ColliderTuning } from '../../../src/car/setup';
import { init } from './rig';
import { lowHits } from './lowhit';
import { BARRIERS, CARS, deg, env, failed, postHit, type Scrape, scrape, shaped } from './scrape';

beforeAll(init);

const row = (r: Scrape, speed: number): string => {
  const first = r.events[0];
  return `end heading ${deg(r.heading).toFixed(1).padStart(6)}° (most away ${deg(r.maxAway).toFixed(1)}°) yaw end ${r.yawRate.toFixed(2)} max ${deg(r.maxYawRate).toFixed(0)}°/s rise ${r.rise.toFixed(3)} tilt ${deg(r.tilt).toFixed(1)}° speed min ${(r.minSpeed * 3.6).toFixed(0)} end ${(r.endSpeed * 3.6).toFixed(0)} km/h, worst step ${r.worstStepLoss.toFixed(2)} m/s, gap ${r.endGap.toFixed(2)} m, events ${r.events.length}${first ? ` first Δv ${first.speedChange.toFixed(1)} n(${first.localNormal.x.toFixed(2)},${first.localNormal.z.toFixed(2)})` : ''}${failed(r, speed) ? '  FAIL' : ''}`;
};

const shapes = (): [string, Partial<ColliderTuning>][] => {
  const picked = env('SHAPES');
  const all: [string, Partial<ColliderTuning>][] = [
    ['sharp flat', { radius: 0, skin: 0, cornerSegments: 3 }],
    ['round 0.07 flat', { radius: 0.07, skin: 0, cornerSegments: 3 }],
    ['sharp bow 4', { radius: 0, tuck: 0.04, sideSegments: 6, cornerSegments: 5 }],
    ['sharp bow 6', { radius: 0, tuck: 0.06, sideSegments: 6, cornerSegments: 5 }],
    ['round 0.05 bow 4', { radius: 0.05, tuck: 0.04, sideSegments: 6, cornerSegments: 4 }],
    ['round 0.05 bow 6', { radius: 0.05, tuck: 0.06, sideSegments: 6, cornerSegments: 4 }],
    ['round 0.02 bow 6', { radius: 0.02, tuck: 0.06, sideSegments: 6, cornerSegments: 5 }],
    ['skin 0.02 bow 6', { skin: 0.02, tuck: 0.06, sideSegments: 6, cornerSegments: 5 }],
    ['apron 0.2 sill 0.05', { apron: 0.2, sill: 0.05, chamferRise: 0.07 }],
    ['apron 0.3 sill 0.08', { apron: 0.3, sill: 0.08, chamferRise: 0.1 }],
    ['apron 0.3 sill 0.08 bow 4', { apron: 0.3, sill: 0.08, chamferRise: 0.1, tuck: 0.04, sideSegments: 6, cornerSegments: 5 }],
    ['corner 0.5', { cornerRadius: 0.5, cornerShare: 0.55, cornerSegments: 4 }],
    ['corner 0.6', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 5 }],
    ['corner 0.5 bow 4', { cornerRadius: 0.5, cornerShare: 0.55, cornerSegments: 4, tuck: 0.04, sideSegments: 6 }],
    ['corner 0.6 bow 4', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 5, tuck: 0.04, sideSegments: 6 }],
    ['bow 4', { tuck: 0.04, sideSegments: 6, cornerSegments: 5 }],
    ['corner 0.6/5 skin 10 mm', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 5, skin: 0.01 }],
    ['corner 0.6/7 skin 5 mm', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 7, skin: 0.005 }],
    ['corner 0.6/5 round 1 cm', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 5, skin: 0, radius: 0.01 }],
    ['corner 0.6/5 round 2 cm', { cornerRadius: 0.6, cornerShare: 0.65, cornerSegments: 5, skin: 0, radius: 0.02 }],
  ];
  return picked ? all.filter((s) => picked.split(',').some((p) => s[0].includes(p))) : all;
};

if (env('SCRAPE_SHAPES')) {
  it('scrape: collision-body shapes compared', () => {
    const rows: string[] = [];
    const cars = (env('SCRAPE_SHAPES') === 'all' ? CARS : CARS.slice(0, 1));
    for (const [shapeName, tuning] of shapes()) {
      let fails = 0;
      let runs = 0;
      let worstLoss = 0;
      let worstHeading = 0;
      let worstAway = 0;
      const bad: string[] = [];
      for (const [carName, make] of cars) {
        for (const [barrierName, barrier] of BARRIERS) {
          for (const speed of [50, 80, 100, 140]) {
            for (const steer of [-0.3, -0.6]) {
              const r = scrape(make(), speed, barrier, { collider: shaped(tuning), steer });
              runs++;
              worstLoss = Math.max(worstLoss, r.worstStepLoss);
              worstHeading = Math.max(worstHeading, Math.abs(deg(r.heading)));
              worstAway = Math.max(worstAway, deg(r.maxAway));
              if (failed(r, speed)) {
                fails++;
                if (bad.length < Number(env('BAD') ?? 4)) bad.push(`      ${carName} ${barrierName} ${speed} km/h steer ${steer}: ${row(r, speed)}`);
              }
            }
          }
        }
      }
      for (const [carName, make] of cars) {
        const g = postHit(make(), 60, make().widthM / 2 - 0.1, 0.2, shaped(tuning));
        const h = postHit(make(), 50, 0, 0.2, shaped(tuning));
        const okG = g.ratio < 0.95 && g.ratio > 0.06 && g.nz < -0.2 && g.nx < -0.2 && g.upY > 0.98;
        const okH = h.ratio > 0.95 && h.ratio < 1.25 && h.nx < -0.97 && h.deepest < 0.03;
        rows.push(`${shapeName.padEnd(20)} posts, ${carName}: corner post at 60 km/h Δv/v ${g.ratio.toFixed(2)} n(${g.nx.toFixed(2)},${g.nz.toFixed(2)}) end z ${g.endZ.toFixed(2)}${okG ? '' : ' FAIL'}; head-on at 50 Δv/v ${h.ratio.toFixed(2)} n.x ${h.nx.toFixed(2)} deepest ${h.deepest.toFixed(3)}${okH ? '' : ' FAIL'}`);
      }
      rows.push(`${shapeName.padEnd(20)} scrape: ${fails} of ${runs} fail; worst end heading ${worstHeading.toFixed(1)}°, most away ${worstAway.toFixed(1)}°, worst speed lost in one step ${worstLoss.toFixed(2)} m/s`);
      rows.push(...bad);
      if (env('LOW') !== '0') for (const [carName, make] of cars) rows.push(...lowHits(`${shapeName.padEnd(20)} low obstacles, ${carName}`, make(), shaped(tuning)(make()), false).rows.slice(-7));
    }
    console.log(rows.join('\n'));
  });
} else {
  it('scrape: barrier met at a shallow angle', () => {
    const traceCar = env('SCRAPE_TRACE');
    const rows: string[] = [];
    let fails = 0;
    let runs = 0;
    for (const [name, make] of CARS) {
      const spec = make();
      for (const [label, barrier] of BARRIERS) {
        for (const speed of [50, 100, 140]) {
          const r = scrape(spec, speed, barrier, { trace: traceCar === name && speed === 100 && label === BARRIERS[0]![0] });
          runs++;
          if (failed(r, speed)) fails++;
          rows.push(`${name.padEnd(8)} ${label.padEnd(28)} ${String(speed).padStart(3)} km/h: ${row(r, speed)}`);
          if (r.log.length > 0) rows.push(...r.log.map((l) => `    ${l}`));
        }
      }
    }
    rows.push(`${fails} of ${runs} outside the unit test's limits`);
    console.log(rows.join('\n'));
  });
}
