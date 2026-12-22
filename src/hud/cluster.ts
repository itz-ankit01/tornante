/**
 * Speed cluster: a round glass dial with a thin 270° rev arc, a large digital speed, the gear in
 * the opening at the bottom of the arc, and a status ledge docked to the dial's left carrying the
 * drive-mode chip and the ABS and autopilot tell-tales. A damage indicator rises above the ledge
 * only when the car is damaged.
 *
 * The static dial face (track, redline zone, ticks) is SVG and is painted once. The parts that
 * move every frame — the arc's fill and the needle — are drawn on a small canvas over it, so a
 * frame in which only the revs change costs no style, layout or paint work at all.
 * Every setter is change-gated; the arc is quantised to quarter degrees.
 */
import { watchCanvasSize } from './canvas';
import { dataSetter, el, styleSetter, svg, textSetter } from './dom';
import { ARC_START_DEG, ARC_SWEEP_DEG, DIAL, REDLINE_START, REV_STEPS, arcPath, revStep, stepSweepDeg, tickMarks } from './gauge-math';

export interface Cluster {
  readonly el: HTMLElement;
  setSpeed(text: string): void;
  setUnit(label: string): void;
  setGear(text: string): void;
  /** revs 0..1 (smooth it before calling; the arc redraws only when it moves a quarter degree) */
  setRev(rpm01: number): void;
  setMode(text: string): void;
  setAbs(on: boolean): void;
  setAutopilot(on: boolean): void;
  /** level 0 hides the indicator */
  setDamage(level: 0 | 1 | 2 | 3, percent: number): void;
  /** Number of arc redraws so far (for measurements and tests). */
  readonly draws: number;
  dispose(): void;
}

const DEG = Math.PI / 180;
const GOLD = '240, 180, 80';
const RED = '255, 92, 61';
// every colour the needle uses, built once (the arc redraws up to 60 times a second)
const GOLD_SOLID = `rgba(${GOLD}, 1)`;
const NEEDLE_HALO = `rgba(${GOLD}, 0.12)`;
const NEEDLE_GLOW = `rgba(${GOLD}, 0.3)`;
const NEEDLE_HALO_HOT = `rgba(${RED}, 0.16)`;
const NEEDLE_GLOW_HOT = `rgba(${RED}, 0.5)`;
const NEEDLE_CORE = '#fffaf0';
const NEEDLE_CORE_HOT = '#ffe1d8';
const DAMAGE_LEVELS = ['0', '1', '2', '3'] as const;

export function createCluster(doc: Document): Cluster {
  const root = el(doc, 'div', 'hud2-cluster');
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', 'Speed and status');

  // --- status ledge ------------------------------------------------------------------------
  const ledge = el(doc, 'div', 'hud2-ledge hud2-glass');
  const mode = el(doc, 'div', 'hud2-mode');
  mode.appendChild(el(doc, 'i', 'hud2-mode__mark'));
  const modeText = el(doc, 'span', 'hud2-mode__text', '');
  mode.appendChild(modeText);
  const rule = el(doc, 'i', 'hud2-ledge__rule');
  const abs = el(doc, 'span', 'hud2-tell', 'ABS');
  abs.setAttribute('aria-label', 'Anti-lock brakes');
  const auto = el(doc, 'span', 'hud2-tell', 'AUTOPILOT');
  auto.setAttribute('aria-label', 'Autopilot');
  ledge.append(mode, rule, abs, auto);

  // --- damage indicator --------------------------------------------------------------------
  const damage = el(doc, 'div', 'hud2-damage hud2-glass');
  damage.setAttribute('role', 'status');
  const damageLabel = el(doc, 'span', 'hud2-damage__label', 'Damage');
  const damageBar = el(doc, 'span', 'hud2-damage__bar');
  const damageFill = el(doc, 'i', 'hud2-damage__fill');
  damageBar.appendChild(damageFill);
  const damageValue = el(doc, 'span', 'hud2-damage__value', '0%');
  damage.append(damageLabel, damageBar, damageValue);

  // --- dial --------------------------------------------------------------------------------
  const dial = el(doc, 'div', 'hud2-dial hud2-glass');
  const c = DIAL.centre;
  const r = DIAL.radius;
  const end = ARC_START_DEG + ARC_SWEEP_DEG;

  // static face
  const art = svg(doc, 'svg', { viewBox: `0 0 ${DIAL.size} ${DIAL.size}`, 'aria-hidden': 'true', focusable: 'false' });
  art.setAttribute('class', 'hud2-dial__art');
  art.append(
    svg(doc, 'path', { d: arcPath(c, c, r, ARC_START_DEG, end), class: 'hud2-dial__track' }),
    svg(doc, 'path', { d: arcPath(c, c, r, ARC_START_DEG + ARC_SWEEP_DEG * REDLINE_START, end), class: 'hud2-dial__red' }),
  );
  const ticks = svg(doc, 'g', { class: 'hud2-dial__ticks' });
  for (const tick of tickMarks(8, 1)) {
    ticks.appendChild(
      svg(doc, 'line', {
        x1: tick.inner.x.toFixed(2),
        y1: tick.inner.y.toFixed(2),
        x2: tick.outer.x.toFixed(2),
        y2: tick.outer.y.toFixed(2),
        class: `hud2-dial__tick${tick.major ? ' hud2-dial__tick--major' : ''}${tick.redline ? ' hud2-dial__tick--red' : ''}`,
      }),
    );
  }
  art.appendChild(ticks);

  // moving parts
  const live = el(doc, 'canvas', 'hud2-dial__live');
  live.setAttribute('aria-hidden', 'true');
  const ctx = live.getContext('2d');

  const speed = el(doc, 'div', 'hud2-speed', '0');
  speed.setAttribute('aria-label', 'Speed');
  const unit = el(doc, 'div', 'hud2-unit', 'km/h');
  const gear = el(doc, 'div', 'hud2-gear');
  gear.setAttribute('aria-label', 'Gear');
  const gearText = el(doc, 'span', 'hud2-gear__text', 'N');
  gear.appendChild(gearText);
  dial.append(art, live, speed, unit, gear);

  root.append(ledge, damage, dial);

  // --- the arc and the needle ----------------------------------------------------------------
  const redlineStep = Math.round(REDLINE_START * REV_STEPS);
  let step = 0;
  let drawnStep = -1;
  let draws = 0;
  let fillStyle: CanvasGradient | string = GOLD_SOLID;
  // device pixels per dial unit, made when the dial is sized (a fresh number per redraw would be boxed)
  let scaleX = 1;
  let scaleY = 1;

  const draw = (): void => {
    if (ctx === null) return;
    if (sizer.apply()) {
      scaleX = sizer.box.pxW / DIAL.size;
      scaleY = sizer.box.pxH / DIAL.size;
      // along-the-arc gradient: soft white at idle warming to gold at the limit
      fillStyle = GOLD_SOLID;
      if (typeof ctx.createConicGradient === 'function') {
        // the gradient starts a few degrees before the arc, so its seam is never sampled
        const lead = 6 / 360;
        const g = ctx.createConicGradient((ARC_START_DEG - 6) * DEG, c, c);
        g.addColorStop(0, 'rgba(246, 242, 233, 0.5)');
        g.addColorStop(lead + 0.3, 'rgba(248, 236, 212, 0.96)');
        g.addColorStop(lead + 0.75, GOLD_SOLID);
        g.addColorStop(1, GOLD_SOLID);
        fillStyle = g;
      }
    }
    if (sizer.box.pxW < 2 || sizer.box.pxH < 2) return;
    draws++;
    drawnStep = step;
    const sweep = stepSweepDeg(step);
    const hot = step >= redlineStep;
    ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
    ctx.clearRect(0, 0, DIAL.size, DIAL.size);

    if (sweep > 0) {
      ctx.beginPath();
      ctx.arc(c, c, r, ARC_START_DEG * DEG, (ARC_START_DEG + sweep) * DEG);
      ctx.lineCap = 'butt';
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = fillStyle;
      ctx.stroke();
    }

    // the needle: a short radial stroke across the track with a soft glow, drawn pointing along +X
    ctx.save();
    ctx.translate(c, c);
    ctx.rotate((ARC_START_DEG + sweep) * DEG);
    ctx.globalAlpha = step === 0 ? 0.6 : 1;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(r - 6, 0);
    ctx.lineTo(r + 9, 0);
    ctx.lineWidth = 10;
    ctx.strokeStyle = hot ? NEEDLE_HALO_HOT : NEEDLE_HALO;
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(r - 9, 0);
    ctx.lineTo(r + 12, 0);
    ctx.lineWidth = 5;
    ctx.strokeStyle = hot ? NEEDLE_GLOW_HOT : NEEDLE_GLOW;
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(r - 11, 0);
    ctx.lineTo(r + 14, 0);
    ctx.lineWidth = 1.75;
    ctx.strokeStyle = hot ? NEEDLE_CORE_HOT : NEEDLE_CORE;
    ctx.stroke();
    ctx.restore();
  };

  // a size change (first layout, window resize, new display) redraws at the new resolution
  const sizer = watchCanvasSize(live, draw);

  // --- setters -----------------------------------------------------------------------------
  const writeMode = textSetter(modeText, '');
  const writeModeShown = dataSetter(ledge, 'mode', 'off');
  const writeAbs = dataSetter(abs, 'on', 'false');
  const writeAuto = dataSetter(auto, 'on', 'false');
  const writeRedline = dataSetter(dial, 'redline', 'false');
  const writeDamageLevel = dataSetter(root, 'damage', '0');
  const writeDamageValue = textSetter(damageValue, '0%');
  const writeDamageFill = styleSetter(damageFill, 'transform');
  const writeGear = textSetter(gearText, 'N');
  const writeShift = dataSetter(gear, 'shift');
  let lastPercent = -1;
  let lastLevel = 0;
  let lastGear = 'N';
  let shiftFlip = false;

  return {
    el: root,
    get draws(): number {
      return draws;
    },
    setSpeed: textSetter(speed, '0'),
    setUnit: textSetter(unit, 'km/h'),
    setGear(text: string): void {
      if (text === lastGear) return;
      lastGear = text;
      writeGear(text);
      // a short pulse on the gear well marks the shift; alternating the value restarts it
      shiftFlip = !shiftFlip;
      writeShift(shiftFlip ? 'a' : 'b');
    },
    setRev(rpm01: number): void {
      step = revStep(rpm01);
      if (step === drawnStep && !sizer.dirty) return;
      writeRedline(step >= redlineStep ? 'true' : 'false');
      draw();
    },
    setMode(text: string): void {
      writeMode(text);
      writeModeShown(text === '' ? 'off' : 'on');
    },
    setAbs(on: boolean): void {
      writeAbs(on ? 'true' : 'false');
    },
    setAutopilot(on: boolean): void {
      writeAuto(on ? 'true' : 'false');
    },
    setDamage(level: 0 | 1 | 2 | 3, percent: number): void {
      if (level !== lastLevel) {
        lastLevel = level;
        writeDamageLevel(DAMAGE_LEVELS[level]);
      }
      if (percent === lastPercent) return;
      lastPercent = percent;
      writeDamageValue(`${percent}%`);
      writeDamageFill(`scaleX(${(percent / 100).toFixed(2)})`);
    },
    dispose(): void {
      sizer.dispose();
    },
  };
}
