import { describe, expect, it, vi } from 'vitest';
import {
  applySteering,
  DEFAULT_STEERING,
  type GameStore,
  loadSteering,
  normaliseSteering,
  sameSteering,
  saveSteering,
  STEERING_STORAGE_KEY,
  steeringStep,
} from '../../src/game';

function memoryStore(): GameStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}

describe('steering settings', () => {
  it('default to the middle of both scales with the assist off', () => {
    expect(DEFAULT_STEERING).toEqual({ sensitivity: 5, returnSpeed: 5, assist: false });
    expect(normaliseSteering(undefined)).toEqual(DEFAULT_STEERING);
  });

  it('clamp every step to a whole number from 1 to 10', () => {
    expect(steeringStep(0, 5)).toBe(1);
    expect(steeringStep(11, 5)).toBe(10);
    expect(steeringStep(6.6, 5)).toBe(7);
    expect(steeringStep('8', 5)).toBe(8);
    expect(steeringStep(Number.NaN, 4)).toBe(4);
    expect(steeringStep('fast', 4)).toBe(4);
    expect(steeringStep(null, 3)).toBe(3);
  });

  it('take what is valid from a partial object and keep the rest', () => {
    expect(normaliseSteering({ sensitivity: 9 })).toEqual({ sensitivity: 9, returnSpeed: 5, assist: false });
    expect(normaliseSteering({ assist: 'yes', returnSpeed: -3 })).toEqual({ sensitivity: 5, returnSpeed: 1, assist: false });
    expect(normaliseSteering({ assist: true }, { sensitivity: 2, returnSpeed: 8, assist: false })).toEqual({ sensitivity: 2, returnSpeed: 8, assist: true });
  });

  it('survive a round trip through storage, and fall back to the defaults on a bad record', () => {
    const store = memoryStore();
    expect(loadSteering(store)).toEqual(DEFAULT_STEERING);
    expect(saveSteering(store, { sensitivity: 8, returnSpeed: 3, assist: true })).toBe(true);
    expect(JSON.parse(store.data.get(STEERING_STORAGE_KEY) ?? '')).toEqual({ sensitivity: 8, returnSpeed: 3, assist: true });
    expect(loadSteering(store)).toEqual({ sensitivity: 8, returnSpeed: 3, assist: true });
    store.data.set(STEERING_STORAGE_KEY, '{oops');
    expect(loadSteering(store)).toEqual(DEFAULT_STEERING);
    expect(loadSteering(null)).toEqual(DEFAULT_STEERING);
    const blocked: GameStore = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(loadSteering(blocked)).toEqual(DEFAULT_STEERING);
    expect(saveSteering(blocked, DEFAULT_STEERING)).toBe(false);
  });

  it('compare by value', () => {
    expect(sameSteering(DEFAULT_STEERING, { sensitivity: 5, returnSpeed: 5, assist: false })).toBe(true);
    expect(sameSteering(DEFAULT_STEERING, { sensitivity: 5, returnSpeed: 6, assist: false })).toBe(false);
  });

  it('reach every target that has setSteering, and skip the rest', () => {
    const input = { setSteering: vi.fn() };
    const car = { setSteering: vi.fn() };
    const settings = normaliseSteering({ sensitivity: 7 });
    expect(applySteering(settings, [input, {}, null, undefined, car])).toBe(2);
    expect(input.setSteering).toHaveBeenCalledWith(settings);
    expect(car.setSteering).toHaveBeenCalledWith(settings);
    // a target that throws is reported and skipped, never thrown into the game
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const broken = {
      setSteering: () => {
        throw new Error('nope');
      },
    };
    expect(applySteering(settings, [broken, input])).toBe(1);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
