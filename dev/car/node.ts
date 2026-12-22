/**
 * Node-only helpers for the car lane's unit tests and lab runs: reading the car spec files that
 * the browser fetches. Uses `process.getBuiltinModule` so the project needs no @types/node.
 */
import { type CarSpec, parseCarSpec } from '../../src/car/spec';

interface NodeFs {
  readFileSync(path: URL, encoding: 'utf8'): string;
  existsSync(path: URL): boolean;
}

function nodeFs(): NodeFs {
  const proc = (globalThis as unknown as { process?: { getBuiltinModule?(id: string): unknown } }).process;
  const fs = proc?.getBuiltinModule?.('node:fs');
  if (!fs) throw new Error('dev/car/node.ts only works in Node 22 or newer');
  return fs as NodeFs;
}

/** URL of a file under public/, for example `publicFile('assets/car/coupe/spec.json')`. */
export function publicFile(path: string): URL {
  return new URL(`../../public/${path}`, import.meta.url);
}

/** Reads a text file under public/. */
export function readPublicText(path: string): string {
  return nodeFs().readFileSync(publicFile(path), 'utf8');
}

/** Path of the GT coupe's spec file, relative to public/. */
export const COUPE_SPEC_PATH = 'assets/car/coupe/spec.json';

/** The GT coupe's spec as the car modeller last wrote it (public/assets/car/coupe/spec.json). */
export function readCoupeSpec(): CarSpec {
  return parseCarSpec(readPublicText(COUPE_SPEC_PATH), COUPE_SPEC_PATH);
}

/** Path of the player's car's spec file (the BMW M4 Competition), relative to public/. */
export const M4_SPEC_PATH = 'assets/car/m4/spec.json';

/** The player's car's spec as the car pipeline last wrote it (public/assets/car/m4/spec.json). */
export function readM4Spec(): CarSpec {
  return parseCarSpec(readPublicText(M4_SPEC_PATH), M4_SPEC_PATH);
}
