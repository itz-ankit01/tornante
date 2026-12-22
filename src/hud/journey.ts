/**
 * Journey chip: the next landmark and the distance to it, over a thin line showing progress along
 * the whole route with a mark for every landmark.
 */
import { quantizeSteps } from './change';
import { dataSetter, el, styleSetter, textSetter } from './dom';
import type { RouteInfo } from './landmarks';
import type { HudLandmark } from './types';

export interface JourneyChip {
  readonly el: HTMLElement;
  /** Rebuilds the landmark marks on the progress line. `null` hides the chip. */
  setRoute(route: RouteInfo | null, landmarks: readonly HudLandmark[]): void;
  /** `label` is the small overline ("Next"), `name` the place, then the distance readout. */
  setNext(label: string, name: string, value: string, unit: string): void;
  /** Overall progress, 0..1, and the index of the next landmark mark to highlight (-1 for none). */
  setProgress(progress01: number, nextIndex: number): void;
}

/** resolution of the progress line: about a pixel of it per step, so it never moves in visible jumps */
const PROGRESS_STEPS = 320;

export function createJourneyChip(doc: Document): JourneyChip {
  const root = el(doc, 'div', 'hud2-journey hud2-glass');
  root.setAttribute('role', 'status');
  root.setAttribute('aria-live', 'off');
  root.dataset.ready = 'false';

  const head = el(doc, 'div', 'hud2-journey__head');
  const label = el(doc, 'span', 'hud2-journey__label', 'Next');
  head.appendChild(label);

  const row = el(doc, 'div', 'hud2-journey__row');
  const name = el(doc, 'span', 'hud2-journey__name', '');
  const dist = el(doc, 'span', 'hud2-journey__dist');
  const distValue = el(doc, 'span', 'hud2-journey__value', '');
  const distUnit = el(doc, 'span', 'hud2-journey__unit', '');
  dist.append(distValue, distUnit);
  row.append(name, dist);

  // the fill scales and the rail slides: both are transforms on their own layers, so progress
  // never causes layout or paint
  const line = el(doc, 'div', 'hud2-journey__line');
  const fill = el(doc, 'i', 'hud2-journey__fill');
  const marks = el(doc, 'div', 'hud2-journey__marks');
  const rail = el(doc, 'div', 'hud2-journey__rail');
  rail.appendChild(el(doc, 'i', 'hud2-journey__head-dot'));
  line.append(fill, marks, rail);

  root.append(head, row, line);

  const writeLabel = textSetter(label, 'Next');
  const writeName = textSetter(name, '');
  const writeValue = textSetter(distValue, '');
  const writeUnit = textSetter(distUnit, '');
  const writeFill = styleSetter(fill, 'transform', 'scaleX(0)');
  const writeRail = styleSetter(rail, 'transform', 'translateX(0%)');
  const writeReady = dataSetter(root, 'ready', 'false');
  let markNodes: HTMLElement[] = [];
  let markAt: number[] = [];
  let lastStep = -1;
  let lastNext = -2;
  let lastPassedCount = -1;

  return {
    el: root,

    setRoute(route: RouteInfo | null, landmarks: readonly HudLandmark[]): void {
      marks.textContent = '';
      markNodes = [];
      markAt = [];
      lastStep = -1;
      lastNext = -2;
      lastPassedCount = -1;
      if (route === null || !(route.length > 0)) {
        writeReady('false');
        return;
      }
      for (const lm of landmarks) {
        const at = Math.min(1, Math.max(0, lm.distance / route.length));
        const mark = el(doc, 'i', 'hud2-journey__mark');
        mark.style.left = `${(at * 100).toFixed(2)}%`;
        mark.dataset.state = 'ahead';
        marks.appendChild(mark);
        markNodes.push(mark);
        markAt.push(at);
      }
      writeReady('true');
    },

    setNext(overline: string, place: string, value: string, unit: string): void {
      writeLabel(overline);
      writeName(place);
      writeValue(value);
      writeUnit(unit);
    },

    setProgress(progress01: number, nextIndex: number): void {
      const step = quantizeSteps(progress01, PROGRESS_STEPS);
      if (step !== lastStep) {
        lastStep = step;
        const p = step / PROGRESS_STEPS;
        writeFill(`scaleX(${p})`);
        writeRail(`translateX(${(p * 100).toFixed(1)}%)`);
      }
      // marks behind the car are "passed"; the next one is highlighted
      const passedCount = nextIndex < 0 ? markNodes.length : nextIndex;
      if (nextIndex !== lastNext || passedCount !== lastPassedCount) {
        lastNext = nextIndex;
        lastPassedCount = passedCount;
        const p = lastStep / PROGRESS_STEPS;
        for (let i = 0; i < markNodes.length; i++) {
          const state = i === nextIndex ? 'next' : (markAt[i] ?? 0) <= p ? 'passed' : 'ahead';
          markNodes[i]!.dataset.state = state;
        }
      }
    },
  };
}
