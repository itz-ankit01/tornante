import { describe, expect, it } from 'vitest';
import { arc, createLapProgress, GRID_ZONE, PROGRESS_WINDOW } from '../../src/game';

const LENGTH = 1000;
const START = 64;

/** drives the pointer along the route in small steps, returning the last step's result */
function drive(progress: ReturnType<typeof createLapProgress>, from: number, metres: number, step = 2): { finished: boolean; at: number } {
  let finished = false;
  let at = from;
  const count = Math.round(Math.abs(metres) / step);
  for (let i = 0; i < count; i++) {
    at += Math.sign(metres) * step;
    if (progress.update(((at % LENGTH) + LENGTH) % LENGTH).finished) finished = true;
  }
  return { finished, at: ((at % LENGTH) + LENGTH) % LENGTH };
}

describe('arc', () => {
  it('is the signed shortest way round the loop', () => {
    expect(arc(10, 30, LENGTH)).toBe(20);
    expect(arc(30, 10, LENGTH)).toBe(-20);
    expect(arc(990, 10, LENGTH)).toBe(20);
    expect(arc(10, 990, LENGTH)).toBe(-20);
    expect(arc(0, 500, LENGTH)).toBe(500);
  });
});

describe('lap progress', () => {
  it('starts below zero for a car on the grid behind the line', () => {
    const progress = createLapProgress(LENGTH, START);
    progress.begin(START - 4);
    expect(progress.offset).toBeCloseTo(-4, 9);
    expect(progress.covered).toBe(0);
    expect(progress.distance).toBeCloseTo(START - 4, 9);
  });

  it('starts part of the way round for a car that joins away from the line', () => {
    const progress = createLapProgress(LENGTH, START);
    progress.begin(START + 300);
    expect(progress.offset).toBeCloseTo(300, 9);
    progress.begin(START - GRID_ZONE - 5);
    expect(progress.offset).toBeCloseTo(LENGTH - GRID_ZONE - 5, 9);
  });

  it('finishes the lap exactly when the pointer comes round to the line', () => {
    const progress = createLapProgress(LENGTH, START);
    progress.begin(START - 4);
    const most = drive(progress, START - 4, LENGTH - 2);
    expect(most.finished).toBe(false);
    expect(progress.offset).toBeCloseTo(LENGTH - 6, 6);
    const step = progress.update(START + 1);
    expect(step.finished).toBe(true);
    expect(step.from).toBeCloseTo(LENGTH - 6, 6);
    expect(step.to).toBeCloseTo(LENGTH + 1, 6);
    expect(progress.covered).toBeCloseTo(LENGTH + 5, 6);
    progress.nextLap();
    expect(progress.offset).toBeCloseTo(1, 6);
    expect(progress.covered).toBeCloseTo(1, 6);
  });

  it('does not move when the car reverses, and resumes where it left off', () => {
    const progress = createLapProgress(LENGTH, START);
    progress.begin(START);
    drive(progress, START, 200);
    expect(progress.offset).toBeCloseTo(200, 6);
    const back = progress.update(START + 150);
    expect(back.advanced).toBe(0);
    expect(back.behind).toBeCloseTo(50, 6);
    expect(progress.offset).toBeCloseTo(200, 6);
    // forward again, still behind the pointer: nothing; past it: counts from the pointer on
    expect(progress.update(START + 190).advanced).toBe(0);
    expect(progress.update(START + 205).advanced).toBeCloseTo(5, 6);
    expect(progress.offset).toBeCloseTo(205, 6);
  });

  it('gains nothing from crossing the line backwards and forwards again', () => {
    const progress = createLapProgress(LENGTH, START);
    progress.begin(START + 10);
    drive(progress, START + 10, -40); // reverse over the line
    expect(progress.offset).toBeCloseTo(10, 6);
    const again = drive(progress, START - 30, 44); // and forward over it
    expect(again.finished).toBe(false);
    expect(progress.offset).toBeCloseTo(14, 6);
    expect(progress.covered).toBeCloseTo(4, 6);
  });

  it('ignores a jump ahead: the car must come back to where it left the route', () => {
    const progress = createLapProgress(LENGTH, START);
    progress.begin(START);
    drive(progress, START, 100);
    const jump = progress.update(START + 100 + PROGRESS_WINDOW + 200);
    expect(jump.advanced).toBe(0);
    expect(jump.ahead).toBeCloseTo(PROGRESS_WINDOW + 200, 6);
    expect(progress.offset).toBeCloseTo(100, 6);
    // driving on from the far point gains nothing either
    const on = drive(progress, START + 100 + PROGRESS_WINDOW + 200, 300);
    expect(on.finished).toBe(false);
    expect(progress.offset).toBeCloseTo(100, 6);
    // back at the pointer, progress resumes
    expect(progress.update(START + 102).advanced).toBeCloseTo(2, 6);
  });

  it('cannot be finished by a jump over the line', () => {
    const progress = createLapProgress(LENGTH, START);
    progress.begin(START);
    drive(progress, START, 100);
    expect(progress.update(START - 10).finished).toBe(false); // just before the line: nowhere near the pointer
    expect(progress.update(START + 5).finished).toBe(false);
    expect(progress.offset).toBeCloseTo(100, 6);
  });

  it('lets a reset go back or stay, but never ahead of the pointer', () => {
    const progress = createLapProgress(LENGTH, START);
    progress.begin(START);
    drive(progress, START, 300);
    expect(progress.resetTarget(START + 250)).toBeCloseTo(START + 250, 6);
    expect(progress.resetTarget(START + 300 + PROGRESS_WINDOW - 5)).toBeCloseTo(START + 300 + PROGRESS_WINDOW - 5, 6);
    expect(progress.resetTarget(START + 300 + PROGRESS_WINDOW + 60)).toBeCloseTo(START + 300, 6);
    expect(progress.resetTarget(Number.NaN)).toBeCloseTo(START + 300, 6);
  });

  it('ignores positions that are not numbers', () => {
    const progress = createLapProgress(LENGTH, START);
    progress.begin(START);
    expect(progress.update(Number.NaN).advanced).toBe(0);
    expect(progress.offset).toBe(0);
  });
});
